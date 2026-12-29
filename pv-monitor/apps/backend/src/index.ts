import { loadConfig } from "./config.js";
import { createDb, migrate, seedBase } from "./db.js";
import { buildServer } from "./server.js";

const cfg = loadConfig();
const db = createDb(cfg.DATABASE_URL);
db.on("error", (e) => console.error("pg pool error:", e.message));

// Wait for the database (it may still be starting under docker compose), then migrate.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate(db);
    await seedBase(db, cfg);
    break;
  } catch (e) {
    if (attempt >= 30) throw e;
    console.error(`database not ready (${(e as Error).message}); retry ${attempt}/30`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}
const srv = await buildServer(cfg, db);
await srv.app.listen({ port: cfg.PORT, host: cfg.HOST });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(
    sig,
    () =>
      void srv
        .close()
        .then(() => db.end())
        .then(() => process.exit(0)),
  );
