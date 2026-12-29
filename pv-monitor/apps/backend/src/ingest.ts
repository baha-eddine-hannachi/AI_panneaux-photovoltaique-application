import { randomUUID } from "node:crypto";
import client from "prom-client";
import {
  EVENT_CODES,
  PHYSICAL_RANGE,
  StatusPayload,
  TelemetryPayload,
  derive,
  type EventCode,
  type PredictionRow,
  type TelemetryRow,
  type Thresholds,
} from "@pv/shared";
import type { Db } from "./db.js";
import type { AuditLogger } from "./audit.js";
import type { MlClient } from "./ml.js";
import type { AlertService, Broadcast } from "./alerts.js";
import { ConditionTracker, Cooldown, type PhaseEvent } from "./conditions.js";
import { evaluate, residuals, suddenDrop, type RuleSample } from "./rules.js";

export const metrics = {
  messages: new client.Counter({ name: "pv_mqtt_messages_total", help: "MQTT telemetry messages by result", labelNames: ["result"] }),
  inserted: new client.Counter({ name: "pv_telemetry_rows_inserted_total", help: "Telemetry rows written" }),
  buffer: new client.Gauge({ name: "pv_ingest_buffer_rows", help: "Rows waiting for the next batch insert" }),
  ml: new client.Counter({ name: "pv_ml_requests_total", help: "ML predictions by result", labelNames: ["result"] }),
  latency: new client.Histogram({
    name: "pv_ingest_processing_seconds",
    help: "Message receive to broadcast",
    buckets: [0.005, 0.02, 0.05, 0.1, 0.25, 0.5, 1],
  }),
};

interface DeviceState {
  site: string;
  fw?: string;
  lastSeenMs: number;
  lastTs: number;
  lwtOffline: boolean;
  lastStatusOnline: boolean | null;
  ring: RuleSample[];
  pending: number;
  chain: Promise<void>;
  lastClass: string | null;
}
export interface IngestDeps {
  db: Db;
  audit: AuditLogger;
  ml: MlClient;
  alerts: AlertService;
  broadcast: Broadcast;
  thresholds: () => Thresholds;
  log: { warn: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };
}

const RING = 120; // samples kept per device (pre-event window + stuck detection)
const MAX_BUFFER = 50_000;

export class Ingestor {
  readonly tracker = new ConditionTracker();
  private cooldown = new Cooldown();
  private devices = new Map<string, DeviceState>();
  private tele: TelemetryRow[] = [];
  private preds: PredictionRow[] = [];
  private timers: NodeJS.Timeout[] = [];
  private flushing: Promise<void> | null = null;

  constructor(private d: IngestDeps) {}

  start() {
    this.timers.push(
      setInterval(() => void this.flush(), 1000),
      setInterval(() => this.watchdog(Date.now()), 1000),
    );
  }
  async stop() {
    this.timers.forEach(clearInterval);
    await this.flush();
  }

  deviceIds() {
    return [...this.devices.keys()];
  }
  window(deviceId: string, seconds = 60) {
    const st = this.devices.get(deviceId);
    if (!st?.ring.length) return [];
    const last = st.ring.at(-1)!.ts;
    return st.ring.filter((s) => last - s.ts <= seconds);
  }

  /** Entry point for every MQTT message. Never throws. */
  async handle(topic: string, payload: Buffer, now = Date.now()): Promise<void> {
    const m = /^pv\/([^/]+)\/([^/]+)\/(telemetry|status)$/.exec(topic);
    if (!m) return;
    const [, site, deviceId, kind] = m as unknown as [string, string, string, "telemetry" | "status"];
    const correlationId = randomUUID();
    let json: unknown;
    try {
      json = JSON.parse(payload.toString("utf8"));
    } catch {
      return this.reject(topic, site, deviceId, "invalid_json", payload, correlationId, now);
    }

    if (kind === "status") {
      const s = StatusPayload.safeParse(json);
      if (!s.success) return this.reject(topic, site, deviceId, "invalid_status", payload, correlationId, now);
      const st = this.device(site, deviceId, now, false);
      st.lwtOffline = !s.data.online;
      if (s.data.online) st.lastSeenMs = now;
      if (st.lastStatusOnline !== s.data.online) {
        st.lastStatusOnline = s.data.online;
        this.d.broadcast({ type: "device_status", data: { device_id: deviceId, online: s.data.online } });
        void this.d.db.query("UPDATE devices SET online = $2 WHERE id = $1", [deviceId, s.data.online]).catch(() => {});
      }
      this.watchdog(now);
      return;
    }

    const parsed = TelemetryPayload.safeParse(json);
    if (!parsed.success)
      return this.reject(topic, site, deviceId, "schema:" + (parsed.error.issues[0]?.path.join(".") || "payload"), payload, correlationId, now);
    const t = parsed.data;
    for (const k of ["v", "i", "g", "t", "pressure"] as const) {
      const val = t[k];
      const [lo, hi] = PHYSICAL_RANGE[k];
      if (val !== undefined && (val < lo || val > hi)) return this.reject(topic, site, deviceId, `range:${k}`, payload, correlationId, now);
    }
    const tsMs = t.ts > 1e12 ? t.ts : t.ts * 1000;
    const st = this.device(site, deviceId, now, true);
    if (tsMs === st.lastTs) return this.reject(topic, site, deviceId, "duplicate", payload, correlationId, now);
    if (tsMs < st.lastTs) return this.reject(topic, site, deviceId, "out_of_order", payload, correlationId, now);

    metrics.messages.inc({ result: "accepted" });
    const end = metrics.latency.startTimer();
    const th = this.d.thresholds();
    if (Math.abs(tsMs - now) > 120_000 && this.cooldown.ready(`${deviceId}|CLOCK_DRIFT`, now, 600_000))
      this.d.audit.log({
        code: "CLOCK_DRIFT",
        device_id: deviceId,
        site_id: site,
        correlation_id: correlationId,
        context: { device_ts: new Date(tsMs).toISOString(), drift_s: Math.round((tsMs - now) / 1000) },
      });
    if (st.lastTs && tsMs - st.lastTs > Math.max(10_000, th.offline_after_s * 1000) && this.cooldown.ready(`${deviceId}|GAP`, now, 30_000))
      this.d.audit.log({
        code: "TELEMETRY_GAP",
        device_id: deviceId,
        site_id: site,
        correlation_id: correlationId,
        context: { from: new Date(st.lastTs).toISOString(), to: new Date(tsMs).toISOString(), gap_s: Math.round((tsMs - st.lastTs) / 1000) },
      });
    if (t.fw && st.fw && t.fw !== st.fw)
      this.d.audit.log({
        code: "FIRMWARE_CHANGED",
        device_id: deviceId,
        site_id: site,
        correlation_id: correlationId,
        context: { before: st.fw, after: t.fw },
      });
    if (t.fw) st.fw = t.fw;
    st.lastTs = tsMs;
    st.lastSeenMs = now;
    st.lwtOffline = false;

    // A valid message closes any open "payload rejected" incident for this device.
    for (const key of this.tracker.keys())
      if (key.startsWith(`${deviceId}|PAYLOAD_REJECTED|`)) {
        const ev = this.tracker.observe(key, false, now, { reminderMs: th.reminder_s * 1000, clearSamples: 5 });
        if (ev) void this.emit(deviceId, site, "PAYLOAD_REJECTED", ev, { reason: key.split("|")[2] }, correlationId);
      }

    const dv = derive(t, th);
    const row: TelemetryRow = {
      device_id: deviceId,
      ts: new Date(tsMs).toISOString(),
      v: t.v,
      i: t.i,
      g: t.g,
      t: t.t,
      p: dv.p,
      pressure: t.pressure ?? null,
      efficiency: dv.efficiency,
      pr: dv.pr,
      p_tcorr: dv.p_tcorr,
    };
    const sample: RuleSample = { ts: tsMs / 1000, v: t.v, i: t.i, g: t.g, t: t.t, p: dv.p };
    const history = st.ring.slice();
    st.ring.push(sample);
    if (st.ring.length > RING) st.ring.shift();
    this.tele.push(row);
    if (this.tele.length > MAX_BUFFER) this.tele.splice(0, this.tele.length - MAX_BUFFER);
    metrics.buffer.set(this.tele.length);
    this.d.broadcast({ type: "telemetry", data: row });
    this.watchdog(now);
    if (this.tele.length >= 100) void this.flush();

    // Predictions and rules run in order per device, off the insert path. Under backpressure the ML call is skipped.
    const skipMl = st.pending > 100;
    st.pending++;
    st.chain = st.chain
      .then(() => this.analyse(deviceId, site, row, sample, history, th, correlationId, now, skipMl))
      .catch((e) => this.d.log.error(e, "analyse failed"))
      .finally(() => {
        st.pending--;
        end();
      });
    return st.chain;
  }

  private async analyse(
    deviceId: string,
    site: string,
    row: TelemetryRow,
    s: RuleSample,
    history: RuleSample[],
    th: Thresholds,
    correlationId: string,
    now: number,
    skipMl: boolean,
  ) {
    const res = skipMl
      ? ({ ok: false, reason: "backpressure" } as const)
      : await this.d.ml.predict({
          device_id: deviceId,
          ts: row.ts,
          v: s.v,
          i: s.i,
          g: s.g,
          t: s.t,
          p: s.p,
          history: history.map((x) => ({ ts: new Date(x.ts * 1000).toISOString(), v: x.v, i: x.i, g: x.g, t: x.t, p: x.p })),
        });
    metrics.ml.inc({ result: res.ok ? "ok" : "unavailable" });
    const pred: PredictionRow = res.ok
      ? {
          device_id: deviceId,
          ts: row.ts,
          class: res.class,
          confidence: res.confidence,
          p_pred: res.p_pred,
          ...residuals(s.p, res.p_pred, th.p_nominal_w),
          model_version: res.model_version,
          irradiance_source: res.irradiance_source,
          reason: null,
          status: "ok",
        }
      : {
          device_id: deviceId,
          ts: row.ts,
          class: null,
          confidence: null,
          p_pred: null,
          residual: null,
          residual_rel: null,
          model_version: null,
          irradiance_source: res.irradiance_source ?? (s.g > 0 ? "sensor" : "unknown"),
          reason: res.reason,
          status: "unavailable",
        };
    this.preds.push(pred);
    this.d.broadcast({ type: "prediction", data: pred });

    const st = this.devices.get(deviceId)!;
    const base = { reminderMs: th.reminder_s * 1000 };
    for (const f of evaluate(s, history, pred, th)) {
      const ev = this.tracker.observe(`${deviceId}|${f.code}`, f.active, now, { ...base, onsetSamples: f.onsetSamples, clearSamples: f.clearSamples });
      if (ev)
        await this.emit(
          deviceId,
          site,
          f.code,
          ev,
          { ...f.detail, telemetry: s, prediction: res.ok ? pred : { status: "unavailable" }, previous_state: st.lastClass },
          correlationId,
        );
    }
    const drop = suddenDrop(s, history, th);
    if (drop && this.cooldown.ready(`${deviceId}|DROP`, now, 60_000)) {
      const alert = await this.d.alerts.open("SUDDEN_POWER_DROP", deviceId, `Chute de puissance de ${drop.drop_pct.toFixed(0)} % en ${th.p_drop_window_s} s`);
      this.d.audit.log({
        code: "SUDDEN_POWER_DROP",
        device_id: deviceId,
        site_id: site,
        correlation_id: correlationId,
        alert_id: alert?.id,
        context: { ...drop, telemetry: s, thresholds: th, window: this.window(deviceId) },
      });
    }
    if (res.ok) st.lastClass = res.class;
  }

  /**
   * Writes the audit record (and opens / closes the alert) for one incident phase.
   * Phases of one incident are chained so they always reach the log in order (onset awaits the alert insert).
   */
  emit(deviceId: string | null, site: string | null, code: EventCode, ev: PhaseEvent, detail: Record<string, unknown>, correlationId: string): Promise<void> {
    const def = EVENT_CODES[code];
    const st = ev.state as PhaseEvent["state"] & { chain?: Promise<void> };
    const ts = new Date(ev.at); // observation time, captured before any await
    const window = ev.phase === "onset" && deviceId ? this.window(deviceId) : [];
    const run = async () => {
      if (ev.phase === "onset") {
        st.correlationId = correlationId;
        if (def.alert) st.alertId = (await this.d.alerts.open(code, deviceId))?.id;
        this.d.audit.log({
          code,
          phase: "onset",
          ts,
          device_id: deviceId,
          site_id: site,
          correlation_id: correlationId,
          alert_id: st.alertId,
          context: { ...detail, thresholds: this.d.thresholds(), window },
        });
      } else if (ev.phase === "reminder") {
        this.d.audit.log({
          code,
          phase: "reminder",
          ts,
          device_id: deviceId,
          site_id: site,
          correlation_id: st.correlationId,
          alert_id: st.alertId,
          message: `${def.fr} — toujours actif (${Math.round(ev.durationMs / 1000)} s)`,
          context: { ...detail, duration_s: Math.round(ev.durationMs / 1000), reminder_n: st.reminders },
        });
      } else {
        this.d.audit.log({
          code,
          phase: "recovered",
          level: "info",
          ts,
          device_id: deviceId,
          site_id: site,
          correlation_id: st.correlationId,
          alert_id: st.alertId,
          message: `${def.fr} — rétabli après ${Math.round(ev.durationMs / 1000)} s`,
          context: { ...detail, duration_s: Math.round(ev.durationMs / 1000), started_at: new Date(st.since).toISOString() },
        });
        if (st.alertId) await this.d.alerts.transition(st.alertId, "resolved", "system").catch(() => null);
      }
    };
    st.chain = (st.chain ?? Promise.resolve()).then(run).catch((e) => this.d.log.error(e, "emit failed"));
    return st.chain;
  }

  /**
   * After a restart the in-memory incident state is gone. Open alerts are re-attached to their incident
   * (same alert, same correlation id), so an ongoing fault continues and later recovers, instead of a duplicate.
   */
  async restore(now = Date.now()): Promise<number> {
    const r = await this.d.db.query(
      `SELECT a.id, a.device_id, a.type, a.opened_at, l.correlation_id
       FROM alerts a LEFT JOIN LATERAL (SELECT correlation_id FROM audit_logs WHERE alert_id = a.id AND phase = 'onset' ORDER BY id LIMIT 1) l ON true
       WHERE a.status <> 'resolved' AND a.type <> 'SUDDEN_POWER_DROP'`,
    );
    for (const a of r.rows) {
      const since = new Date(a.opened_at).getTime();
      this.tracker.restore(`${a.device_id ?? "*"}|${a.type}`, {
        since,
        lastEmit: now,
        clear: 0,
        reminders: 0,
        alertId: a.id,
        correlationId: a.correlation_id ?? undefined,
      });
    }
    return r.rowCount ?? 0;
  }

  /** Global (non-device) conditions such as the ML circuit breaker. */
  setGlobal(code: EventCode, active: boolean, detail: Record<string, unknown> = {}, now = Date.now()) {
    const ev = this.tracker.observe(`*|${code}`, active, now, { reminderMs: this.d.thresholds().reminder_s * 1000 });
    if (ev) void this.emit(null, null, code, ev, detail, randomUUID());
  }

  private device(site: string, deviceId: string, now: number, telemetry: boolean): DeviceState {
    let st = this.devices.get(deviceId);
    if (!st) {
      st = { site, lastSeenMs: telemetry ? now : 0, lastTs: 0, lwtOffline: false, lastStatusOnline: null, ring: [], pending: 0, chain: Promise.resolve(), lastClass: null };
      this.devices.set(deviceId, st);
      void this.d.db
        .query("INSERT INTO devices (id, site_id, name, online, last_seen) VALUES ($1,$2,$1,true, now()) ON CONFLICT (id) DO NOTHING RETURNING id", [
          deviceId,
          site,
        ])
        .then((r) => {
          if (r.rowCount) this.d.audit.log({ code: "DEVICE_REGISTERED", device_id: deviceId, site_id: site });
        })
        .catch((e) => this.d.log.warn(e, "device upsert failed"));
    }
    return st;
  }

  /** Offline detection: LWT says offline, or no telemetry for more than N seconds. */
  watchdog(now: number) {
    const th = this.d.thresholds();
    for (const [id, st] of this.devices) {
      if (!st.lastSeenMs && !st.lwtOffline) continue;
      const silent = now - st.lastSeenMs > th.offline_after_s * 1000;
      const ev = this.tracker.observe(`${id}|DEVICE_OFFLINE`, st.lwtOffline || silent, now, { reminderMs: th.reminder_s * 1000 });
      if (!ev) continue;
      const online = ev.phase === "recovered";
      if (ev.phase !== "reminder") {
        this.d.broadcast({ type: "device_status", data: { device_id: id, online } });
        void this.d.db.query("UPDATE devices SET online = $2 WHERE id = $1", [id, online]).catch(() => {});
      }
      void this.emit(
        id,
        st.site,
        "DEVICE_OFFLINE",
        ev,
        {
          reason: st.lwtOffline ? "lwt" : "no_telemetry",
          silent_s: Math.round((now - st.lastSeenMs) / 1000),
          last_seen: st.lastSeenMs ? new Date(st.lastSeenMs).toISOString() : null,
        },
        randomUUID(),
      );
    }
  }

  private reject(topic: string, site: string, deviceId: string, reason: string, payload: Buffer, correlationId: string, now: number) {
    metrics.messages.inc({ result: "rejected" });
    const raw = payload.toString("utf8").slice(0, 2000);
    void this.d.db.query("INSERT INTO rejected_messages (topic, reason, payload) VALUES ($1,$2,$3)", [topic, reason, raw]).catch(() => {});
    const key = `${deviceId}|PAYLOAD_REJECTED|${reason}`;
    const ev = this.tracker.observe(key, true, now, { reminderMs: this.d.thresholds().reminder_s * 1000 });
    if (ev) void this.emit(deviceId, site, "PAYLOAD_REJECTED", ev, { reason, topic, payload: raw }, correlationId);
  }

  /** Batch insert (every 1 s or 100 messages). Idempotent thanks to the (device_id, ts) primary key. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing; // wait for an in-flight write, then write what is left
    if (!this.tele.length && !this.preds.length) return;
    this.flushing = this.writeBatch().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async writeBatch(): Promise<void> {
    const tele = this.tele.splice(0),
      preds = this.preds.splice(0);
    try {
      if (tele.length) {
        const r = await this.d.db.query(
          `INSERT INTO telemetry (device_id, ts, v, i, g, t, p, pressure, efficiency, pr, p_tcorr)
           SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::float8[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[], $10::float8[], $11::float8[])
           ON CONFLICT (device_id, ts) DO NOTHING`,
          [
            tele.map((x) => x.device_id),
            tele.map((x) => x.ts),
            tele.map((x) => x.v),
            tele.map((x) => x.i),
            tele.map((x) => x.g),
            tele.map((x) => x.t),
            tele.map((x) => x.p),
            tele.map((x) => x.pressure),
            tele.map((x) => x.efficiency),
            tele.map((x) => x.pr),
            tele.map((x) => x.p_tcorr),
          ],
        );
        metrics.inserted.inc(r.rowCount ?? 0);
        const seen = new Map<string, string>();
        for (const x of tele) seen.set(x.device_id, x.ts);
        await this.d.db.query(
          "UPDATE devices d SET last_seen = s.ts, fw = COALESCE(s.fw, d.fw) FROM unnest($1::text[], $2::timestamptz[], $3::text[]) AS s(id, ts, fw) WHERE d.id = s.id",
          [[...seen.keys()], [...seen.values()], [...seen.keys()].map((id) => this.devices.get(id)?.fw ?? null)],
        );
      }
      if (preds.length) {
        await this.d.db.query(
          `INSERT INTO predictions (device_id, ts, class, confidence, p_pred, residual, residual_rel, model_version, status, irradiance_source, reason)
           SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::text[], $9::text[], $10::text[], $11::text[])
           ON CONFLICT (device_id, ts) DO NOTHING`,
          [
            preds.map((x) => x.device_id),
            preds.map((x) => x.ts),
            preds.map((x) => x.class),
            preds.map((x) => x.confidence),
            preds.map((x) => x.p_pred),
            preds.map((x) => x.residual),
            preds.map((x) => x.residual_rel),
            preds.map((x) => x.model_version),
            preds.map((x) => x.status),
            preds.map((x) => x.irradiance_source),
            preds.map((x) => x.reason),
          ],
        );
      }
    } catch (e) {
      // Keep the rows for the next attempt: nothing is dropped silently.
      this.tele.unshift(...tele);
      this.preds.unshift(...preds);
      if (this.cooldown.ready("BATCH_INSERT_FAILED", Date.now(), 30_000))
        this.d.audit.log({
          code: "BATCH_INSERT_FAILED",
          context: { error: e instanceof Error ? e.message : String(e), telemetry_rows: tele.length, prediction_rows: preds.length },
        });
      this.d.log.error(e, "batch insert failed");
    } finally {
      metrics.buffer.set(this.tele.length);
    }
  }
}
