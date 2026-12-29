import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { EVENT_CODES, type AuditRecord, type EventCode, type Level } from "@pv/shared";
import type { Db } from "./db.js";

export interface AuditInput {
  code: EventCode;
  phase?: AuditRecord["phase"];
  message?: string;
  level?: Level;
  device_id?: string | null;
  site_id?: string | null;
  actor?: string;
  correlation_id?: string | null;
  context?: Record<string, unknown>;
  alert_id?: number | null;
  ts?: Date;
}
export type Prepared = Omit<AuditRecord, "id">;
/** Writes rows in order and returns them with ids. Must throw if nothing was written. */
export type AuditSink = (rows: (Prepared & { prev_hash: string | null; hash: string })[]) => Promise<number[]>;

const SECRET_KEYS = /pass(word)?|token|secret|authorization|cookie/i;
export function redact(v: unknown, depth = 0): unknown {
  if (v instanceof Date) return v.toISOString();
  if (depth > 8 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.test(k) ? "[redacted]" : redact(x, depth + 1)]));
}

/** Stable JSON (sorted keys): PostgreSQL jsonb does not preserve key order, the hash must not depend on it. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k]))
      .join(",") +
    "}"
  );
}
export const hashRecord = (prev: string | null, r: Prepared) =>
  createHash("sha256")
    .update(prev ?? "")
    .update(canonical([r.ts, r.level, r.category, r.event_code, r.phase, r.message, r.device_id, r.actor, r.correlation_id, r.context, r.alert_id]))
    .digest("hex");

export function pgSink(db: Db): AuditSink {
  return async (rows) => {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const ids: number[] = [];
      for (const r of rows) {
        const res = await c.query(
          `INSERT INTO audit_logs (ts, level, category, event_code, phase, message, device_id, site_id, actor, correlation_id, context, alert_id, prev_hash, hash)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [
            r.ts,
            r.level,
            r.category,
            r.event_code,
            r.phase,
            r.message,
            r.device_id,
            r.site_id,
            r.actor,
            r.correlation_id,
            JSON.stringify(r.context),
            r.alert_id,
            r.prev_hash,
            r.hash,
          ],
        );
        ids.push(res.rows[0].id);
      }
      await c.query("COMMIT");
      return ids;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };
}

/**
 * Durable audit logger. `log()` is synchronous and never throws: records go to an in-memory queue,
 * a single writer drains it to the database, and if the database is down they are appended to a
 * local JSONL file and replayed (in order, with their original timestamps) once it is back.
 */
export class AuditLogger extends EventEmitter {
  private queue: Prepared[] = [];
  private draining = false;
  private lastHash: string | null = null;
  private timer?: NodeJS.Timeout;
  readonly bufferFile: string;
  dbDown = false;
  stats = { written: 0, buffered: 0, replayed: 0 };

  constructor(
    private sink: AuditSink,
    dataDir: string,
    private onError: (e: unknown) => void = () => {},
  ) {
    super();
    mkdirSync(dataDir, { recursive: true });
    this.bufferFile = path.join(dataDir, "audit-buffer.jsonl");
  }

  async init(db?: Db) {
    if (db) this.lastHash = (await db.query("SELECT hash FROM audit_logs ORDER BY id DESC LIMIT 1")).rows[0]?.hash ?? null;
    this.timer = setInterval(() => void this.replay(), 2000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  log(input: AuditInput): Prepared {
    const def = EVENT_CODES[input.code];
    const rec: Prepared = {
      ts: (input.ts ?? new Date()).toISOString(),
      level: input.level ?? def.level,
      category: def.category,
      event_code: input.code,
      phase: input.phase ?? "single",
      message: input.message ?? def.fr,
      device_id: input.device_id ?? null,
      site_id: input.site_id ?? null,
      actor: input.actor ?? "system",
      correlation_id: input.correlation_id ?? randomUUID(),
      context: JSON.parse(JSON.stringify(redact(input.context ?? {}))) as Record<string, unknown>, // JSON-normalised: what is hashed is what is stored
      alert_id: input.alert_id ?? null,
    };
    this.queue.push(rec);
    queueMicrotask(() => void this.drain());
    return rec;
  }

  private async write(batch: Prepared[]) {
    let prev = this.lastHash;
    const rows = batch.map((r) => {
      const hash = hashRecord(prev, r);
      const row = { ...r, prev_hash: prev, hash };
      prev = hash;
      return row;
    });
    const ids = await this.sink(rows);
    this.lastHash = prev;
    this.stats.written += rows.length;
    rows.forEach((r, k) => this.emit("record", { ...r, id: ids[k] } as AuditRecord));
  }

  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0, 200);
        // While a file buffer exists, new records go behind it so that replay keeps the original order.
        if (this.dbDown || existsSync(this.bufferFile)) {
          this.toFile(batch);
          continue;
        }
        try {
          await this.write(batch);
        } catch (e) {
          this.dbDown = true;
          this.onError(e);
          this.toFile(batch);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private toFile(batch: Prepared[]) {
    appendFileSync(this.bufferFile, batch.map((r) => JSON.stringify(r)).join("\n") + "\n");
    this.stats.buffered += batch.length;
  }

  /** Replays the file buffer. Safe to call at any time; a failed attempt leaves the file untouched. */
  async replay(): Promise<number> {
    if (this.draining || !existsSync(this.bufferFile)) return 0;
    this.draining = true;
    const tmp = this.bufferFile + ".replaying";
    try {
      renameSync(this.bufferFile, tmp);
      const rows = readFileSync(tmp, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Prepared);
      let done = 0;
      try {
        for (; done < rows.length; done += 200) await this.write(rows.slice(done, done + 200));
      } catch (e) {
        // Keep what is still unwritten, in order, ahead of anything buffered meanwhile.
        const rest =
          rows
            .slice(done)
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n";
        const newer = existsSync(this.bufferFile) ? readFileSync(this.bufferFile, "utf8") : "";
        writeFileSync(this.bufferFile, rest + newer);
        unlinkSync(tmp);
        this.dbDown = true;
        this.onError(e);
        return 0;
      }
      unlinkSync(tmp);
      this.dbDown = false;
      this.stats.replayed += rows.length;
      this.draining = false;
      this.log({ code: "AUDIT_REPLAYED", context: { count: rows.length, first_ts: rows[0]?.ts, last_ts: rows.at(-1)?.ts } });
      return rows.length;
    } finally {
      this.draining = false;
      if (this.queue.length) queueMicrotask(() => void this.drain());
    }
  }

  async flush() {
    await this.drain();
    while (this.draining) await new Promise((r) => setTimeout(r, 5));
    await this.drain();
  }
}
