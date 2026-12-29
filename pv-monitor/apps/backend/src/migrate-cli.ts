import { loadConfig } from "./config.js";
import { createDb, migrate, seedBase } from "./db.js";
const cfg = loadConfig();
const db = createDb(cfg.DATABASE_URL);
await migrate(db);
await seedBase(db, cfg);
await db.end();
console.log("migrations applied");
