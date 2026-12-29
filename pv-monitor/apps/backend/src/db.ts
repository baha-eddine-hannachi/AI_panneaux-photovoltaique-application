import pg from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import bcrypt from "bcryptjs";
import { DEFAULT_THRESHOLDS, Thresholds } from "@pv/shared";
import type { Config } from "./config.js";

export type Db = pg.Pool;
// Return numerics/bigints as JS numbers (ids and counts stay well below 2^53 here).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const createDb = (url: string): Db => new pg.Pool({ connectionString: url, max: 10 });

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export async function migrate(db: Db) {
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const done = new Set((await db.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    if (done.has(f)) continue;
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await c.query(readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"));
      await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
}

/**
 * TimescaleDB features, when the extension is available. Each statement runs on its own (autocommit) and is
 * idempotent: continuous aggregates cannot be created inside a transaction or a DO block.
 */
const BUCKETS = [
  ["1m", "1 minute"],
  ["1h", "1 hour"],
  ["1d", "1 day"],
] as const;
export async function applyTimescale(db: Db): Promise<boolean> {
  const available = (await db.query("SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'")).rowCount === 1;
  if (!available) return false;
  if ((await db.query("SELECT 1 FROM schema_migrations WHERE name = 'timescale_v1'")).rowCount) return true;
  const steps = [
    "CREATE EXTENSION IF NOT EXISTS timescaledb",
    "SELECT create_hypertable('telemetry', 'ts', if_not_exists => TRUE, migrate_data => TRUE)",
    "SELECT add_retention_policy('telemetry', INTERVAL '90 days', if_not_exists => TRUE)",
    ...BUCKETS.flatMap(([name, width]) => [
      // `bucket`, not `ts`: in GROUP BY, PostgreSQL resolves a name to the input column first.
      `CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_${name}
         WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT device_id, time_bucket(INTERVAL '${width}', ts) AS bucket,
              avg(v) AS v, avg(i) AS i, avg(g) AS g, avg(t) AS t, avg(p) AS p, avg(efficiency) AS efficiency, avg(pr) AS pr, count(*) AS n
       FROM telemetry GROUP BY device_id, bucket WITH NO DATA`,
      `SELECT add_continuous_aggregate_policy('telemetry_${name}', start_offset => INTERVAL '3 days', end_offset => INTERVAL '${width}',
         schedule_interval => INTERVAL '${width}', if_not_exists => TRUE)`,
      `SELECT add_retention_policy('telemetry_${name}', INTERVAL '2 years', if_not_exists => TRUE)`,
    ]),
  ];
  for (const sql of steps) await db.query(sql);
  await db.query("INSERT INTO schema_migrations (name) VALUES ('timescale_v1') ON CONFLICT DO NOTHING");
  return true;
}

export async function seedBase(db: Db, cfg: Config) {
  for (const [email, pw, role] of [
    [cfg.ADMIN_EMAIL, cfg.ADMIN_PASSWORD, "admin"],
    [cfg.VIEWER_EMAIL, cfg.VIEWER_PASSWORD, "viewer"],
  ] as const) {
    await db.query("INSERT INTO users (email, password_hash, role) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING", [email, bcrypt.hashSync(pw, 10), role]);
  }
  await db.query("INSERT INTO settings (key, value, updated_by) VALUES ('thresholds', $1, 'system') ON CONFLICT (key) DO NOTHING", [
    JSON.stringify(DEFAULT_THRESHOLDS),
  ]);
}

export async function getThresholds(db: Db): Promise<Thresholds> {
  const r = await db.query("SELECT value FROM settings WHERE key = 'thresholds'");
  const parsed = Thresholds.safeParse({ ...DEFAULT_THRESHOLDS, ...(r.rows[0]?.value ?? {}) });
  return parsed.success ? parsed.data : DEFAULT_THRESHOLDS;
}

export async function hasTimescale(db: Db) {
  return (await db.query("SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'")).rowCount === 1;
}
