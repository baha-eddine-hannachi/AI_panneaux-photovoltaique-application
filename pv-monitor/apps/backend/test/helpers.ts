import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { createDb, migrate, seedBase, type Db } from "../src/db.js";

export const TEST_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/pv_test";
export const testConfig = () =>
  loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: TEST_URL,
    DATA_DIR: mkdtempSync(path.join(tmpdir(), "pv-test-")),
    MQTT_URL: "mqtt://localhost:1",
    ML_URL: "http://ml.test",
  } as NodeJS.ProcessEnv);

/** A brand-new database per test file (safe with the TimescaleDB extension), dropped by closeDb(). */
let counter = 0;
const adminUrl = () => {
  const u = new URL(TEST_URL);
  u.pathname = "/postgres";
  return u.toString();
};
export async function freshDb(): Promise<Db> {
  const name = `${new URL(TEST_URL).pathname.slice(1)}_${process.pid}_${++counter}`;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const u = new URL(TEST_URL);
  u.pathname = `/${name}`;
  const db = createDb(u.toString());
  (db as Db & { dbName?: string }).dbName = name;
  await migrate(db);
  await seedBase(db, testConfig());
  return db;
}
export async function closeDb(db: Db) {
  const name = (db as Db & { dbName?: string }).dbName;
  await db.end();
  if (!name) return;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}

/** Fake ML service: same rules as the stub, with a switch to simulate an outage. */
export function fakeMl() {
  const state = { down: false, calls: 0 };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    state.calls++;
    if (state.down) throw new Error("ECONNREFUSED");
    const s = JSON.parse(String(init?.body ?? "{}"));
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    const pExp = Math.max(0, 120 * (s.g / 1000) * (1 - 0.004 * (s.t - 25)));
    if (String(url).endsWith("/predict/power")) return json({ p_pred: pExp, model_version: "fake" });
    if (String(url).endsWith("/forecast"))
      return json({ model_version: "fake", points: [{ ts: Math.floor(Date.now() / 1000) + 3600, p: 50, p_low: 40, p_high: 60 }] });
    const ratio = pExp > 0 ? s.p / pExp : 1;
    const cls = s.g < 50 ? "normal" : s.v < 5 ? "short_circuit" : ratio < 0.7 ? "partial_shading" : ratio < 0.9 ? "dust" : "normal";
    return json({ class: cls, confidence: s.conf ?? 0.95, model_version: "fake" });
  }) as unknown as typeof fetch;
  return { state, fetchImpl };
}

/** A healthy noon sample; override fields to inject a fault. */
export const sample = (ts: number, o: Partial<{ v: number; i: number; g: number; t: number }> = {}) => {
  const g = o.g ?? 900,
    t = o.t ?? 45,
    i = o.i ?? (120 / 18.4) * (g / 1000),
    v = o.v ?? 18.4 * (1 - 0.004 * (t - 25));
  return Buffer.from(JSON.stringify({ ts, v, i, g, t, fw: "1.0.0" }));
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
