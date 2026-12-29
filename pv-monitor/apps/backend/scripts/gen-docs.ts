// Regenerates docs/openapi.json and the event-code catalogue (docs/event-codes.md + README section) from the code.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { EVENT_CODES } from "@pv/shared";
import { loadConfig } from "../src/config.js";
import { createDb, migrate, seedBase } from "../src/db.js";
import { buildServer } from "../src/server.js";

const root = path.resolve(import.meta.dirname, "../../..");
mkdirSync(path.join(root, "docs"), { recursive: true });

const rows = Object.entries(EVENT_CODES).map(([code, d]) => `| \`${code}\` | ${d.category} | ${d.level} | ${d.alert ? "oui" : "non"} | ${d.fr} |`);
const table = ["| Code | Catégorie | Niveau | Ouvre une alerte | Signification |", "| --- | --- | --- | --- | --- |", ...rows].join("\n");
writeFileSync(
  path.join(root, "docs/event-codes.md"),
  `# Catalogue des codes d'événements\n\nGénéré depuis \`packages/shared/src/index.ts\` (\`npm run docs -w @pv/backend\`).\n\n${table}\n`,
);
const readme = path.join(root, "README.md");
const r = readFileSync(readme, "utf8");
writeFileSync(readme, r.replace(/<!-- EVENT_CODES:START -->[\s\S]*<!-- EVENT_CODES:END -->/, `<!-- EVENT_CODES:START -->\n${table}\n<!-- EVENT_CODES:END -->`));

const cfg = loadConfig({ ...process.env, NODE_ENV: "test" });
const db = createDb(cfg.DATABASE_URL);
await migrate(db);
await seedBase(db, cfg);
const srv = await buildServer(cfg, db, { mqtt: false, jobs: false });
await srv.app.ready();
writeFileSync(path.join(root, "docs/openapi.json"), JSON.stringify(srv.app.swagger(), null, 2) + "\n");
await srv.close();
await db.end();
console.log(`docs: ${rows.length} event codes, openapi.json written`);
