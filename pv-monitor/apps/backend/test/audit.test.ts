import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditLogger, hashRecord, pgSink, type AuditSink } from "../src/audit.js";
import type { Db } from "../src/db.js";
import { closeDb, freshDb } from "./helpers.js";

let db: Db;
beforeAll(async () => {
  db = await freshDb();
});
afterAll(async () => {
  await closeDb(db);
});
const dir = () => mkdtempSync(path.join(tmpdir(), "pv-audit-"));

describe("audit log durability", () => {
  it("loses no critical event while the database is down, and replays them in order", async () => {
    let down = false;
    const real = pgSink(db);
    const sink: AuditSink = async (rows) => {
      if (down) throw new Error("connection refused");
      return real(rows);
    };
    const audit = new AuditLogger(sink, dir());
    await audit.init(db);
    audit.log({ code: "OVER_VOLTAGE", device_id: "dev-a", context: { n: 1 } });
    await audit.flush();
    down = true;
    for (let n = 2; n <= 6; n++) audit.log({ code: "PV_SHORT_CIRCUIT_DETECTED", device_id: "dev-a", context: { n } });
    await audit.flush();
    expect(audit.dbDown).toBe(true);
    expect(existsSync(audit.bufferFile)).toBe(true);
    expect(await audit.replay()).toBe(0); // still down: file kept
    expect((await db.query("SELECT count(*)::int n FROM audit_logs WHERE device_id = 'dev-a'")).rows[0].n).toBe(1);
    audit.log({ code: "OVER_CURRENT", device_id: "dev-a", context: { n: 7 } }); // logged during the outage, after a failed replay
    await audit.flush();
    down = false;
    expect(await audit.replay()).toBe(6);
    await audit.flush();
    const rows = (await db.query("SELECT context->>'n' AS n, event_code FROM audit_logs WHERE device_id = 'dev-a' ORDER BY id")).rows;
    expect(rows.map((r) => Number(r.n))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(existsSync(audit.bufferFile)).toBe(false);
    expect((await db.query("SELECT count(*)::int n FROM audit_logs WHERE event_code = 'AUDIT_REPLAYED'")).rows[0].n).toBe(1);
    audit.stop();
  });

  it("log() never throws and never blocks, even with a sink that hangs", async () => {
    const audit = new AuditLogger(() => new Promise(() => {}), dir());
    const t0 = Date.now();
    for (let k = 0; k < 1000; k++) audit.log({ code: "PAYLOAD_REJECTED", context: { k } });
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe("audit table is append-only and tamper-evident", () => {
  it("rejects UPDATE, DELETE and TRUNCATE", async () => {
    const audit = new AuditLogger(pgSink(db), dir());
    await audit.init(db);
    audit.log({ code: "LOGIN_FAILED", actor: "mallory" });
    await audit.flush();
    audit.stop();
    await expect(db.query("UPDATE audit_logs SET message = 'edited'")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM audit_logs")).rejects.toThrow(/append-only/);
    await expect(db.query("TRUNCATE audit_logs")).rejects.toThrow(/append-only/);
    expect((await db.query("SELECT count(*)::int n FROM audit_logs WHERE actor = 'mallory'")).rows[0].n).toBe(1);
  });
  it("keeps a valid hash chain", async () => {
    const rows = (await db.query("SELECT * FROM audit_logs ORDER BY id")).rows;
    expect(rows.length).toBeGreaterThan(5);
    let prev: string | null = null;
    for (const r of rows) {
      expect(r.prev_hash).toBe(prev);
      expect(hashRecord(prev, { ...r, ts: r.ts.toISOString() })).toBe(r.hash);
      prev = r.hash;
    }
  });
});
