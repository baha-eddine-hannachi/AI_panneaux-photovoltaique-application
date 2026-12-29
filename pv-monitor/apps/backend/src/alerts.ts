import { EVENT_CODES, type AlertRow, type EventCode, type WsEvent } from "@pv/shared";
import type { Db } from "./db.js";

export type Broadcast = (e: WsEvent) => void;

/** Outgoing notifications (generic JSON webhook, Slack/Discord compatible), rate limited. */
export class Notifier {
  private lastSent = 0;
  sent: { at: number; text: string }[] = [];
  constructor(
    private webhookUrl?: string,
    private minIntervalMs = 5000,
    private fetchImpl: typeof fetch = fetch,
  ) {}
  async notify(text: string): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastSent < this.minIntervalMs) return false; // rate limit: drop bursts, alerts stay visible in the UI
    this.lastSent = now;
    this.sent.push({ at: now, text });
    if (this.sent.length > 100) this.sent.shift();
    if (!this.webhookUrl) return true;
    try {
      await this.fetchImpl(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, content: text }),
        signal: AbortSignal.timeout(3000),
      });
      return true;
    } catch {
      return false;
    }
  }
}

export class AlertService {
  constructor(
    private db: Db,
    private broadcast: Broadcast,
    private notifier: Notifier,
  ) {}

  async open(code: EventCode, deviceId: string | null, message?: string): Promise<AlertRow | null> {
    const def = EVENT_CODES[code];
    try {
      const r = await this.db.query("INSERT INTO alerts (device_id, type, severity, message, last_notified_at) VALUES ($1,$2,$3,$4, now()) RETURNING *", [
        deviceId,
        code,
        def.level,
        message ?? def.fr,
      ]);
      const row = r.rows[0] as AlertRow;
      this.broadcast({ type: "alert", data: row });
      if (def.level === "error" || def.level === "fatal") void this.notifier.notify(`[${def.level.toUpperCase()}] ${code} ${deviceId ?? ""} : ${row.message}`);
      return row;
    } catch {
      return null;
    } // the audit record still exists; never block ingestion
  }

  async transition(id: number, status: "ack" | "resolved", by: string): Promise<{ before: AlertRow; after: AlertRow } | null> {
    const before = (await this.db.query("SELECT * FROM alerts WHERE id = $1", [id])).rows[0] as AlertRow | undefined;
    if (!before || before.status === "resolved" || before.status === status) return null;
    const sql =
      status === "ack"
        ? "UPDATE alerts SET status = 'ack', ack_at = now(), ack_by = $2 WHERE id = $1 RETURNING *"
        : "UPDATE alerts SET status = 'resolved', resolved_at = now(), resolved_by = $2 WHERE id = $1 RETURNING *";
    const after = (await this.db.query(sql, [id, by])).rows[0] as AlertRow;
    this.broadcast({ type: "alert", data: after });
    return { before, after };
  }

  /** Re-notify critical alerts nobody acknowledged after N minutes. */
  async escalate(afterMin: number): Promise<number> {
    const r = await this.db.query(
      `UPDATE alerts SET last_notified_at = now()
       WHERE status = 'open' AND severity IN ('error','fatal') AND last_notified_at < now() - ($1 || ' minutes')::interval RETURNING *`,
      [afterMin],
    );
    for (const a of r.rows as AlertRow[]) void this.notifier.notify(`[RAPPEL] alerte #${a.id} ${a.type} non acquittée depuis ${afterMin} min`);
    return r.rowCount ?? 0;
  }
}
