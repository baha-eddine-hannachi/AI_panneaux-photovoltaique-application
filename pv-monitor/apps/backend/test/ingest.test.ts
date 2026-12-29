import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger, pgSink } from "../src/audit.js";
import { AlertService, Notifier } from "../src/alerts.js";
import { MlClient } from "../src/ml.js";
import { Ingestor } from "../src/ingest.js";
import { DEFAULT_THRESHOLDS } from "@pv/shared";
import type { Db } from "../src/db.js";
import { fakeMl, closeDb, freshDb, sample, testConfig } from "./helpers.js";

let db: Db, audit: AuditLogger, ing: Ingestor, ml: ReturnType<typeof fakeMl>, notifier: Notifier;
const events: { type: string; data?: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
const th = { ...DEFAULT_THRESHOLDS, reminder_s: 60, offline_after_s: 10 };
const T0 = 1_800_000_000; // device clock (s); `now` is passed explicitly so tests are deterministic
const topic = (d: string) => `pv/site-1/${d}/telemetry`;
const logs = async (device: string | null, code: string) =>
  (
    await db.query(
      "SELECT phase, level, alert_id, context, correlation_id FROM audit_logs WHERE event_code = $2 AND device_id IS NOT DISTINCT FROM $1 ORDER BY id",
      [device, code],
    )
  ).rows;
const settle = async () => {
  await ing.flush();
  await audit.flush();
  await new Promise((r) => setTimeout(r, 30));
  await audit.flush();
};
/** Sends `n` samples one second apart. */
const feed = async (device: string, from: number, n: number, o: Parameters<typeof sample>[1] = {}) => {
  for (let k = 0; k < n; k++) await ing.handle(topic(device), sample(T0 + from + k, o), (T0 + from + k) * 1000);
};

beforeAll(async () => {
  db = await freshDb();
  ml = fakeMl();
  audit = new AuditLogger(pgSink(db), testConfig().DATA_DIR);
  await audit.init(db);
  notifier = new Notifier(undefined, 0);
  const alerts = new AlertService(db, (e) => events.push(e), notifier);
  ing = new Ingestor({
    db,
    audit,
    alerts,
    broadcast: (e) => events.push(e),
    thresholds: () => th,
    log: { warn() {}, error() {} },
    ml: new MlClient(
      "http://ml.test",
      200,
      (s) => {
        if (s !== "half_open") ing.setGlobal("ML_UNAVAILABLE", s === "open", {}, T0 * 1000);
      },
      ml.fetchImpl,
    ),
  });
});
afterAll(async () => {
  audit.stop();
  await closeDb(db);
});

describe("ingestion", () => {
  it("stores valid telemetry with derived values, idempotently", async () => {
    await feed("dev-ok", 0, 5);
    await ing.handle(topic("dev-ok"), sample(T0 + 4), (T0 + 5) * 1000); // duplicate timestamp
    await settle();
    const rows = (await db.query("SELECT * FROM telemetry WHERE device_id = 'dev-ok' ORDER BY ts")).rows;
    expect(rows).toHaveLength(5);
    expect(rows[0].p).toBeCloseTo(rows[0].v * rows[0].i);
    expect(rows[0].pr).toBeGreaterThan(0.8);
    expect((await db.query("SELECT count(*)::int n FROM predictions WHERE device_id = 'dev-ok' AND class = 'normal'")).rows[0].n).toBe(5);
    expect((await db.query("SELECT reason FROM rejected_messages")).rows.map((r) => r.reason)).toEqual(["duplicate"]);
    expect(await logs("dev-ok", "DEVICE_REGISTERED")).toHaveLength(1);
  });

  it("rejects invalid payloads and logs each kind once (data integrity)", async () => {
    const bad = [
      Buffer.from("{not json"),
      Buffer.from(JSON.stringify({ ts: T0 + 20, v: "NaN", i: 1, g: 1, t: 1 })),
      sample(T0 + 21, { v: 9999 }),
      sample(T0 + 1),
    ];
    for (let rep = 0; rep < 4; rep++) for (const b of bad) await ing.handle(topic("dev-ok"), b, (T0 + 22 + rep) * 1000);
    await settle();
    const rej = await logs("dev-ok", "PAYLOAD_REJECTED");
    expect(
      rej
        .filter((r) => r.phase === "onset")
        .map((r) => r.context.reason)
        .sort(),
    ).toEqual(["duplicate", "invalid_json", "out_of_order", "range:v", "schema:v"]);
    expect((await db.query("SELECT count(*)::int n FROM rejected_messages")).rows[0].n).toBe(17); // every rejected message is kept
    await feed("dev-ok", 30, 6); // valid traffic closes the incidents
    await settle();
    expect((await logs("dev-ok", "PAYLOAD_REJECTED")).filter((r) => r.phase === "recovered")).toHaveLength(5);
    expect((await db.query("SELECT count(*)::int n FROM telemetry WHERE device_id = 'dev-ok'")).rows[0].n).toBe(11);
  });
});

describe("one onset, throttled reminders, one recovery per incident", () => {
  it("fault category: dust for 150 s", async () => {
    await feed("dev-dust", 0, 5);
    await feed("dev-dust", 5, 150, { i: (120 / 18.4) * 0.9 * 0.83 });
    await feed("dev-dust", 155, 5);
    await settle();
    const l = await logs("dev-dust", "PV_DUST_DETECTED");
    expect(l.map((r) => r.phase)).toEqual(["onset", "reminder", "reminder", "recovered"]);
    expect(new Set(l.map((r) => r.correlation_id)).size).toBe(1);
    expect(l[0].context.window.length).toBeGreaterThan(3); // pre-event telemetry window is stored
    expect(l[0].context.thresholds.residual_rel).toBe(0.2);
    expect(l[0].context.prediction.class).toBe("dust");
    expect(l[3].context.duration_s).toBeGreaterThan(140);
    const alert = (await db.query("SELECT * FROM alerts WHERE id = $1", [l[0].alert_id])).rows[0];
    expect(alert).toMatchObject({ type: "PV_DUST_DETECTED", status: "resolved", resolved_by: "system" });
  });

  it("fault category: short circuit raises a fatal alert and a notification", async () => {
    await feed("dev-short", 0, 3);
    await feed("dev-short", 3, 10, { v: 0.8, i: 7 });
    await feed("dev-short", 13, 5);
    await settle();
    const l = await logs("dev-short", "PV_SHORT_CIRCUIT_DETECTED");
    expect(l.map((r) => [r.phase, r.level])).toEqual([
      ["onset", "fatal"],
      ["recovered", "info"],
    ]);
    expect(notifier.sent.some((n) => n.text.includes("PV_SHORT_CIRCUIT_DETECTED"))).toBe(true);
    expect((await logs("dev-short", "RESIDUAL_ANOMALY")).map((r) => r.phase)).toEqual(["onset", "recovered"]);
    expect(await logs("dev-short", "SUDDEN_POWER_DROP")).toHaveLength(1);
    expect(events.some((e) => e.type === "alert")).toBe(true);
  });

  it("electrical category: over-temperature at 1 msg/s for 200 s", async () => {
    await feed("dev-hot", 0, 200, { t: 86, i: (120 / 18.4) * 0.9 });
    await feed("dev-hot", 200, 4, { t: 50 });
    await settle();
    expect((await logs("dev-hot", "OVER_TEMPERATURE")).map((r) => r.phase)).toEqual(["onset", "reminder", "reminder", "reminder", "recovered"]);
  });

  it("device category: offline after silence, back online on new telemetry", async () => {
    await feed("dev-off", 0, 3);
    for (const s of [5, 14, 30, 80, 100]) ing.watchdog((T0 + s) * 1000);
    await feed("dev-off", 120, 2);
    await settle();
    expect((await logs("dev-off", "DEVICE_OFFLINE")).map((r) => r.phase)).toEqual(["onset", "reminder", "recovered"]);
    expect(await logs("dev-off", "TELEMETRY_GAP")).toHaveLength(1);
    expect(events.filter((e) => e.type === "device_status" && e.data.device_id === "dev-off").map((e) => e.data.online)).toEqual([false, true]);
  });

  it("device category: stuck sensor", async () => {
    for (let k = 0; k < 40; k++)
      await ing.handle(topic("dev-stuck"), Buffer.from(JSON.stringify({ ts: T0 + k, v: 17, i: 5.9, g: 900, t: 45 })), (T0 + k) * 1000);
    await feed("dev-stuck", 40, 2);
    await settle();
    expect((await logs("dev-stuck", "SENSOR_STUCK")).map((r) => r.phase)).toEqual(["onset", "recovered"]);
  });

  it("system category: ML outage degrades gracefully and is logged once", async () => {
    ml.state.down = true;
    await feed("dev-ml", 0, 12);
    await settle();
    expect((await db.query("SELECT count(*)::int n FROM telemetry WHERE device_id = 'dev-ml'")).rows[0].n).toBe(12); // ingestion continues
    expect((await db.query("SELECT DISTINCT status FROM predictions WHERE device_id = 'dev-ml'")).rows).toEqual([{ status: "unavailable" }]);
    expect((await logs(null, "ML_UNAVAILABLE")).map((r) => r.phase)).toEqual(["onset"]);
    const calls = ml.state.calls;
    await feed("dev-ml", 12, 5);
    expect(ml.state.calls).toBe(calls); // circuit open: the service is not hammered
    ml.state.down = false;
  });
});

describe("restart", () => {
  it("re-attaches an ongoing incident instead of opening a duplicate", async () => {
    const make = () =>
      new Ingestor({
        db,
        audit,
        alerts: new AlertService(db, () => {}, notifier),
        broadcast: () => {},
        thresholds: () => th,
        log: { warn() {}, error() {} },
        ml: new MlClient("http://ml.test", 200, () => {}, fakeMl().fetchImpl),
      });
    const first = make();
    for (let k = 0; k < 3; k++) await first.handle(topic("dev-restart"), sample(T0 + k), (T0 + k) * 1000);
    for (let k = 3; k < 8; k++) await first.handle(topic("dev-restart"), sample(T0 + k, { v: 0.8, i: 7 }), (T0 + k) * 1000); // short circuit starts
    await first.flush();
    await settle();
    const alertsBefore = (await db.query("SELECT id FROM alerts WHERE device_id = 'dev-restart' AND type = 'PV_SHORT_CIRCUIT_DETECTED'")).rows;
    expect(alertsBefore).toHaveLength(1);
    const fresh = make(); // a brand-new ingestor, as after a process restart
    expect(await fresh.restore((T0 + 100) * 1000)).toBeGreaterThan(0);
    for (let k = 0; k < 4; k++) await fresh.handle(topic("dev-restart"), sample(T0 + 100 + k, { v: 0.8, i: 7 }), (T0 + 100 + k) * 1000); // still in fault
    for (let k = 0; k < 5; k++) await fresh.handle(topic("dev-restart"), sample(T0 + 104 + k), (T0 + 104 + k) * 1000); // recovers
    await fresh.flush();
    await settle();
    expect((await db.query("SELECT count(*)::int n FROM alerts WHERE device_id = 'dev-restart' AND type = 'PV_SHORT_CIRCUIT_DETECTED'")).rows[0].n).toBe(1);
    const l = await logs("dev-restart", "PV_SHORT_CIRCUIT_DETECTED");
    expect(l.map((r) => r.phase)).toEqual(["onset", "recovered"]);
    expect(l[1].correlation_id).toBe(l[0].correlation_id);
    expect((await db.query("SELECT status FROM alerts WHERE id = $1", [alertsBefore[0].id])).rows[0].status).toBe("resolved");
  });
});
