// Seeds N days of historical telemetry + predictions straight into the database (for Analytics and Reports demos).
import { loadConfig } from "../src/config.js";
import { createDb, migrate, seedBase, getThresholds } from "../src/db.js";
import { derive } from "@pv/shared";
const cfg = loadConfig();
const db = createDb(cfg.DATABASE_URL);
await migrate(db);
await seedBase(db, cfg);
const th = await getThresholds(db);
const days = Number(process.argv[2] ?? 3),
  device = process.argv[3] ?? "esp32-01",
  stepS = 30;
await db.query("INSERT INTO devices (id, site_id, name, online, last_seen) VALUES ($1,'site-1',$1,false, now()) ON CONFLICT DO NOTHING", [device]);
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296 - 0.5) * 2;
const end = Math.floor(Date.now() / 1000 / stepS) * stepS - 3600,
  startTs = end - days * 86400;
let n = 0;
for (let chunk = startTs; chunk < end; chunk += 3600) {
  const T: unknown[][] = [[], [], [], [], [], [], [], [], [], [], []],
    P: unknown[][] = [[], [], [], [], [], [], [], [], []];
  for (let ts = chunk; ts < Math.min(end, chunk + 3600); ts += stepS) {
    const h = ((ts + 3600) % 86400) / 3600,
      dayIdx = Math.floor((ts - startTs) / 86400);
    const cloud = 0.8 + 0.2 * Math.sin(ts / 1700 + dayIdx);
    const g = Math.max(0, 1000 * Math.sin((Math.PI * (h - 6)) / 12)) * cloud;
    const t = 24 + 6 * Math.sin((Math.PI * (h - 9)) / 12) + 0.028 * g + rnd() * 0.3;
    const dusty = dayIdx === 1 && h > 10 && h < 15; // one soiled afternoon in the history
    const i = Math.max(0, (120 / 18.4) * (g / 1000) * (dusty ? 0.83 : 1) + rnd() * 0.02),
      v = g > 20 ? 18.4 * (1 - 0.004 * (t - 25)) * (0.92 + 0.08 * Math.min(1, g / 300)) + rnd() * 0.05 : 0;
    const d = derive({ v, i, g, t }, th),
      iso = new Date(ts * 1000).toISOString();
    [device, iso, v, i, g, t, d.p, 1012, d.efficiency, d.pr, d.p_tcorr].forEach((x, k) => T[k]!.push(x));
    const pPred = Math.max(0, 120 * (g / 1000) * (1 - 0.004 * (t - 25))),
      res = d.p - pPred;
    [device, iso, dusty && g > 100 ? "dust" : "normal", 0.9, pPred, res, res / Math.max(pPred, 6), "seed", "ok"].forEach((x, k) => P[k]!.push(x));
    n++;
  }
  await db.query(
    "INSERT INTO telemetry SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::float8[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[], $10::float8[], $11::float8[]) ON CONFLICT DO NOTHING",
    T,
  );
  await db.query(
    "INSERT INTO predictions SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::text[], $9::text[]) ON CONFLICT DO NOTHING",
    P,
  );
}
console.log(`seeded ${n} samples over ${days} day(s) for ${device}`);
await db.end();
