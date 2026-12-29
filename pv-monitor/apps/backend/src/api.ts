import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { createReadStream, existsSync } from "node:fs";
import { z } from "zod";
import { CATEGORIES, EVENT_CODES, LEVELS, Thresholds } from "@pv/shared";
import type { Db } from "./db.js";
import { getThresholds, hasTimescale } from "./db.js";
import type { AuditLogger } from "./audit.js";
import type { AlertService } from "./alerts.js";
import type { MlClient } from "./ml.js";
import type { Config } from "./config.js";
import { generateReport } from "./reports.js";

export interface ApiDeps {
  db: Db;
  cfg: Config;
  audit: AuditLogger;
  alerts: AlertService;
  ml: MlClient;
  reloadThresholds: () => Promise<void>;
  publish: (topic: string, payload: string) => boolean;
  status: () => Record<string, unknown>;
}
interface JwtUser {
  sub: number;
  email: string;
  role: "admin" | "viewer";
  type: "access" | "refresh";
  tv?: number;
}
declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: JwtUser;
    user: JwtUser;
  }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
const bad = (msg: string, details?: unknown) => new HttpError(400, "bad_request", msg, details);
const parse = <S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> => {
  const r = schema.safeParse(data);
  if (!r.success)
    throw bad(
      "Paramètres invalides",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  return r.data;
};
const iso = z.string().datetime({ offset: true });
const Range = z.object({ deviceId: z.string().min(1).max(64), from: iso.optional(), to: iso.optional() });
const BUCKETS = { raw: null, "1m": "1 minute", "1h": "1 hour", "1d": "1 day" } as const;
const toCsv = (rows: Record<string, unknown>[]) => {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]!);
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
};

export async function registerApi(app: FastifyInstance, d: ApiDeps) {
  const { db, audit } = d;
  const timescale = await hasTimescale(db).catch(() => false);
  const reqCtx = (req: FastifyRequest) => ({ ip: req.ip, ua: req.headers["user-agent"], path: req.url, method: req.method });

  const auth = (role?: "admin") => async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new HttpError(401, "unauthorized", "Authentification requise");
    }
    if (req.user.type !== "access") throw new HttpError(401, "unauthorized", "Jeton invalide");
    if (role && req.user.role !== role) {
      audit.log({ code: "PERMISSION_DENIED", actor: req.user.email, correlation_id: req.id, context: { ...reqCtx(req), required: role, role: req.user.role } });
      throw new HttpError(403, "forbidden", "Droits insuffisants");
    }
  };
  const tokens = (u: { id: number; email: string; role: "admin" | "viewer"; token_version: number }) => ({
    access_token: app.jwt.sign({ sub: u.id, email: u.email, role: u.role, type: "access" }, { expiresIn: d.cfg.JWT_ACCESS_TTL }),
    refresh_token: app.jwt.sign({ sub: u.id, email: u.email, role: u.role, type: "refresh", tv: u.token_version }, { expiresIn: d.cfg.JWT_REFRESH_TTL }),
    user: { id: u.id, email: u.email, role: u.role },
  });

  await app.register(
    async (api) => {
      // ---- auth -------------------------------------------------------------
      api.post("/auth/login", { schema: { tags: ["auth"], summary: "Login" }, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
        const b = parse(z.object({ email: z.string().email(), password: z.string().min(1).max(200) }), req.body);
        const u = (await db.query("SELECT * FROM users WHERE email = $1", [b.email.toLowerCase()])).rows[0];
        if (!u || !bcrypt.compareSync(b.password, u.password_hash)) {
          audit.log({ code: "LOGIN_FAILED", actor: b.email, correlation_id: req.id, context: reqCtx(req) });
          throw new HttpError(401, "invalid_credentials", "E-mail ou mot de passe incorrect");
        }
        audit.log({ code: "LOGIN_SUCCESS", actor: u.email, correlation_id: req.id, context: reqCtx(req) });
        return tokens(u);
      });
      api.post("/auth/refresh", { schema: { tags: ["auth"], summary: "Rotate tokens" } }, async (req) => {
        const b = parse(z.object({ refresh_token: z.string().min(10) }), req.body);
        const fail = (why: string): never => {
          audit.log({ code: "TOKEN_REFRESH_FAILED", correlation_id: req.id, context: { ...reqCtx(req), why } });
          throw new HttpError(401, "invalid_refresh", "Session expirée");
        };
        let p: JwtUser;
        try {
          p = app.jwt.verify<JwtUser>(b.refresh_token);
        } catch {
          return fail("verify");
        }
        if (p.type !== "refresh") return fail("type");
        // Rotation: bumping token_version invalidates the refresh token that was just used.
        const u = (await db.query("UPDATE users SET token_version = token_version + 1 WHERE id = $1 AND token_version = $2 RETURNING *", [p.sub, p.tv]))
          .rows[0];
        if (!u) return fail("reused_or_revoked");
        return tokens(u);
      });
      api.get("/auth/me", { preHandler: auth(), schema: { tags: ["auth"] } }, async (req) => ({
        id: req.user.sub,
        email: req.user.email,
        role: req.user.role,
      }));

      // ---- devices ----------------------------------------------------------
      api.get("/devices", { preHandler: auth(), schema: { tags: ["devices"] } }, async () => (await db.query("SELECT * FROM devices ORDER BY id")).rows);
      api.get("/devices/:id/latest", { preHandler: auth(), schema: { tags: ["devices"] } }, async (req) => {
        const { id } = parse(z.object({ id: z.string().max(64) }), req.params);
        const [dev, tel, pred, al, en] = await Promise.all([
          db.query("SELECT * FROM devices WHERE id = $1", [id]),
          db.query("SELECT * FROM telemetry WHERE device_id = $1 ORDER BY ts DESC LIMIT 1", [id]),
          db.query("SELECT * FROM predictions WHERE device_id = $1 ORDER BY ts DESC LIMIT 1", [id]),
          db.query("SELECT count(*)::int AS n FROM alerts WHERE device_id = $1 AND status <> 'resolved'", [id]),
          db.query(
            `SELECT COALESCE(sum(p * LEAST(dt, 60)) / 3600, 0) AS wh FROM (
                    SELECT p, EXTRACT(EPOCH FROM ts - lag(ts) OVER (ORDER BY ts)) AS dt FROM telemetry
                    WHERE device_id = $1 AND ts >= date_trunc('day', now())) x WHERE dt IS NOT NULL`,
            [id],
          ),
        ]);
        if (!dev.rows[0]) throw new HttpError(404, "not_found", "Appareil inconnu");
        return {
          device: dev.rows[0],
          telemetry: tel.rows[0] ?? null,
          prediction: pred.rows[0] ?? null,
          open_alerts: al.rows[0].n,
          energy_today_wh: en.rows[0].wh,
        };
      });
      api.post("/devices/:id/cmd", { preHandler: auth("admin"), schema: { tags: ["devices"], summary: "Send a command to a device" } }, async (req) => {
        const { id } = parse(z.object({ id: z.string().max(64) }), req.params);
        const b = parse(z.object({ command: z.enum(["set_interval", "reboot"]), value: z.number().int().min(1).max(3600).optional() }), req.body);
        const dev = (await db.query("SELECT site_id FROM devices WHERE id = $1", [id])).rows[0];
        if (!dev) throw new HttpError(404, "not_found", "Appareil inconnu");
        const sent = d.publish(`pv/${dev.site_id}/${id}/cmd/${b.command}`, JSON.stringify({ value: b.value ?? null, ts: Math.floor(Date.now() / 1000) }));
        audit.log({ code: "DEVICE_COMMAND_SENT", actor: req.user.email, device_id: id, site_id: dev.site_id, correlation_id: req.id, context: { ...b, sent } });
        return { sent };
      });

      // ---- telemetry / predictions / forecast -------------------------------
      const telemetry = async (q: unknown, max: number) => {
        const p = parse(Range.extend({ bucket: z.enum(["raw", "1m", "1h", "1d"]).default("raw") }), q);
        const to = p.to ?? new Date().toISOString(),
          from = p.from ?? new Date(Date.parse(to) - 15 * 60_000).toISOString();
        if (p.bucket === "raw")
          return (
            await db.query(
              `SELECT * FROM (SELECT * FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3 ORDER BY ts DESC LIMIT ${max}) x ORDER BY ts`,
              [p.deviceId, from, to],
            )
          ).rows;
        if (timescale)
          // continuous aggregates maintained by TimescaleDB
          return (
            await db.query(`SELECT * FROM telemetry_${p.bucket} WHERE device_id = $1 AND ts BETWEEN $2 AND $3 ORDER BY ts LIMIT ${max}`, [p.deviceId, from, to])
          ).rows;
        return (
          await db.query(
            `SELECT device_id, date_bin($4::interval, ts, TIMESTAMPTZ '2000-01-01') AS ts, avg(v) v, avg(i) i, avg(g) g, avg(t) t, avg(p) p, avg(efficiency) efficiency, avg(pr) pr, count(*)::int n
         FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3 GROUP BY 1, 2 ORDER BY 2 LIMIT ${max}`,
            [p.deviceId, from, to, BUCKETS[p.bucket]],
          )
        ).rows;
      };
      api.get("/telemetry", { preHandler: auth(), schema: { tags: ["telemetry"], summary: "Telemetry (raw or 1m/1h/1d buckets)" } }, async (req) =>
        telemetry(req.query, 5000),
      );
      api.get("/export/csv", { preHandler: auth(), schema: { tags: ["telemetry"], summary: "Telemetry export (CSV)" } }, async (req, reply) => {
        const rows = await telemetry(req.query, 200_000);
        return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="telemetry.csv"').send(toCsv(rows));
      });
      api.get("/predictions", { preHandler: auth(), schema: { tags: ["ml"] } }, async (req) => {
        const p = parse(Range.extend({ limit: z.coerce.number().int().min(1).max(5000).default(1000) }), req.query);
        const to = p.to ?? new Date().toISOString(),
          from = p.from ?? new Date(Date.parse(to) - 15 * 60_000).toISOString();
        return (
          await db.query("SELECT * FROM (SELECT * FROM predictions WHERE device_id = $1 AND ts BETWEEN $2 AND $3 ORDER BY ts DESC LIMIT $4) x ORDER BY ts", [
            p.deviceId,
            from,
            to,
            p.limit,
          ])
        ).rows;
      });
      api.get("/ml/info", { preHandler: auth(), schema: { tags: ["ml"], summary: "Model metadata and capabilities" } }, async () => {
        const info = await d.ml.info();
        return info ?? { available: false };
      });
      api.get("/forecast", { preHandler: auth(), schema: { tags: ["ml"], summary: "24 h production forecast with actual overlay" } }, async (req) => {
        const p = parse(
          z.object({
            deviceId: z.string().max(64),
            horizon: z
              .string()
              .regex(/^\d{1,2}h$/)
              .default("24h"),
          }),
          req.query,
        );
        const history = await db.query(
          `SELECT ts, avg(p) p, avg(g) g, avg(t) t FROM telemetry WHERE device_id = $1 AND ts >= now() - INTERVAL '72 hours' GROUP BY 1 ORDER BY 1`,
          [p.deviceId],
        );
        const f = await d.ml.forecast(p.deviceId, parseInt(p.horizon), history.rows);
        const actual = (
          await db.query(
            `SELECT date_bin('1 hour', ts, TIMESTAMPTZ '2000-01-01') AS ts, avg(p) p FROM telemetry WHERE device_id = $1 AND ts >= now() - INTERVAL '24 hours' GROUP BY 1 ORDER BY 1`,
            [p.deviceId],
          )
        ).rows;
        const past = (
          await db.query(
            `SELECT DISTINCT ON (target_ts) target_ts AS ts, p_forecast AS p, p_low, p_high FROM forecasts WHERE device_id = $1 AND target_ts >= now() - INTERVAL '24 hours' AND target_ts <= now() AND made_at <= target_ts - INTERVAL '1 hour'
         ORDER BY target_ts, made_at DESC`,
            [p.deviceId],
          )
        ).rows;
        return {
          status: f ? "ok" : "unavailable",
          model_version: f?.model_version ?? null,
          points: f?.points.map((x) => ({ ...x, ts: new Date(x.ts * 1000).toISOString() })) ?? [],
          actual,
          past_forecast: past,
        };
      });

      // ---- alerts -----------------------------------------------------------
      api.get("/alerts", { preHandler: auth(), schema: { tags: ["alerts"] } }, async (req) => {
        const p = parse(
          z.object({
            status: z.enum(["open", "ack", "resolved", "active"]).optional(),
            deviceId: z.string().max(64).optional(),
            limit: z.coerce.number().int().min(1).max(500).default(200),
          }),
          req.query,
        );
        const w: string[] = [],
          a: unknown[] = [];
        if (p.status === "active") w.push("status <> 'resolved'");
        else if (p.status) {
          a.push(p.status);
          w.push(`status = $${a.length}`);
        }
        if (p.deviceId) {
          a.push(p.deviceId);
          w.push(`device_id = $${a.length}`);
        }
        a.push(p.limit);
        return (await db.query(`SELECT * FROM alerts ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY opened_at DESC LIMIT $${a.length}`, a)).rows;
      });
      api.patch("/alerts/:id", { preHandler: auth("admin"), schema: { tags: ["alerts"], summary: "Acknowledge or resolve" } }, async (req) => {
        const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
        const { action } = parse(z.object({ action: z.enum(["ack", "resolve"]) }), req.body);
        const r = await d.alerts.transition(id, action === "ack" ? "ack" : "resolved", req.user.email);
        if (!r) throw new HttpError(409, "conflict", "Alerte introuvable ou déjà dans cet état");
        audit.log({
          code: action === "ack" ? "ALERT_ACKNOWLEDGED" : "ALERT_RESOLVED",
          actor: req.user.email,
          device_id: r.after.device_id,
          alert_id: id,
          correlation_id: req.id,
          context: { alert_type: r.after.type, before: r.before.status, after: r.after.status },
        });
        return r.after;
      });

      // ---- settings ---------------------------------------------------------
      api.get("/settings/thresholds", { preHandler: auth(), schema: { tags: ["settings"] } }, async () => getThresholds(db));
      api.put("/settings/thresholds", { preHandler: auth("admin"), schema: { tags: ["settings"] } }, async (req) => {
        const next = parse(Thresholds, req.body);
        const before = await getThresholds(db);
        await db.query(
          "INSERT INTO settings (key, value, updated_by) VALUES ('thresholds', $1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by",
          [JSON.stringify(next), req.user.email],
        );
        await d.reloadThresholds();
        const changed = Object.fromEntries(
          Object.keys(next)
            .filter((k) => (before as Record<string, number>)[k] !== (next as Record<string, number>)[k])
            .map((k) => [k, { before: (before as Record<string, number>)[k], after: (next as Record<string, number>)[k] }]),
        );
        audit.log({ code: "THRESHOLDS_CHANGED", actor: req.user.email, correlation_id: req.id, context: { changed } });
        return next;
      });

      // ---- logs & incidents -------------------------------------------------
      const LogFilter = z.object({
        level: z.string().optional(),
        category: z.string().optional(),
        deviceId: z.string().max(64).optional(),
        from: iso.optional(),
        to: iso.optional(),
        search: z.string().max(100).optional(),
        correlationId: z.string().max(64).optional(),
        alertId: z.coerce.number().int().optional(),
        code: z.string().max(64).optional(),
      });
      const logWhere = (p: z.infer<typeof LogFilter>) => {
        const w: string[] = [],
          a: unknown[] = [];
        const add = (sql: string, v: unknown) => {
          a.push(v);
          w.push(sql.replace("?", `$${a.length}`));
        };
        if (p.level)
          add(
            "level = ANY(?)",
            p.level.split(",").filter((l) => (LEVELS as readonly string[]).includes(l)),
          );
        if (p.category)
          add(
            "category = ANY(?)",
            p.category.split(",").filter((c) => (CATEGORIES as readonly string[]).includes(c)),
          );
        if (p.deviceId) add("device_id = ?", p.deviceId);
        if (p.from) add("ts >= ?", p.from);
        if (p.to) add("ts <= ?", p.to);
        if (p.correlationId) add("correlation_id = ?", p.correlationId);
        if (p.alertId) add("alert_id = ?", p.alertId);
        if (p.code) add("event_code = ?", p.code);
        if (p.search) {
          a.push(`%${p.search.replace(/[%_\\]/g, "\\$&")}%`);
          w.push(`(message ILIKE $${a.length} OR event_code ILIKE $${a.length})`);
        }
        return { where: w.length ? "WHERE " + w.join(" AND ") : "", args: a };
      };
      const LIST_COLS = "id, ts, level, category, event_code, phase, message, device_id, site_id, actor, correlation_id, alert_id";
      api.get("/logs", { preHandler: auth(), schema: { tags: ["logs"], summary: "Audit log (cursor pagination)" } }, async (req) => {
        const p = parse(
          LogFilter.extend({ cursor: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }),
          req.query,
        );
        const { where, args } = logWhere(p);
        const cur = p.cursor ? `${where ? where + " AND" : "WHERE"} id < $${args.push(p.cursor)}` : where;
        const rows = (await db.query(`SELECT ${LIST_COLS} FROM audit_logs ${cur} ORDER BY id DESC LIMIT $${args.push(p.limit)}`, args)).rows;
        return { items: rows, next_cursor: rows.length === p.limit ? rows.at(-1).id : null };
      });
      api.get("/logs/stats", { preHandler: auth(), schema: { tags: ["logs"] } }, async (req) => {
        const p = parse(z.object({ from: iso.optional(), to: iso.optional(), bucket: z.enum(["1h", "1d"]).default("1h") }), req.query);
        const to = p.to ?? new Date().toISOString(),
          from = p.from ?? new Date(Date.parse(to) - 24 * 3600_000).toISOString();
        return (
          await db.query(
            `SELECT date_bin($3::interval, ts, TIMESTAMPTZ '2000-01-01') AS ts, category, level, count(*)::int AS n FROM audit_logs WHERE ts BETWEEN $1 AND $2 GROUP BY 1,2,3 ORDER BY 1`,
            [from, to, BUCKETS[p.bucket]],
          )
        ).rows;
      });
      api.get("/logs/incidents", { preHandler: auth(), schema: { tags: ["logs"], summary: "Incident timeline (grouped by correlation id)" } }, async (req) => {
        const p = parse(z.object({ deviceId: z.string().max(64).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
        return (
          await db.query(
            `SELECT correlation_id, min(event_code) AS event_code, min(device_id) AS device_id, max(alert_id) AS alert_id,
                min(ts) AS started_at, max(ts) FILTER (WHERE phase = 'recovered') AS recovered_at,
                count(*) FILTER (WHERE phase = 'reminder')::int AS reminders,
                (array_agg(level ORDER BY id))[1] AS level, (array_agg(message ORDER BY id))[1] AS message, min(id) AS first_id
         FROM audit_logs WHERE phase <> 'single' AND ($1::text IS NULL OR device_id = $1) GROUP BY correlation_id ORDER BY min(id) DESC LIMIT $2`,
            [p.deviceId ?? null, p.limit],
          )
        ).rows;
      });
      api.get(
        "/logs/export",
        { preHandler: auth("admin"), schema: { tags: ["logs"], summary: "Export the current filter (CSV or JSON)" } },
        async (req, reply) => {
          const p = parse(LogFilter.extend({ format: z.enum(["csv", "json"]).default("csv") }), req.query);
          const { where, args } = logWhere(p);
          const rows = (await db.query(`SELECT ${LIST_COLS}, context FROM audit_logs ${where} ORDER BY id DESC LIMIT 50000`, args)).rows;
          audit.log({ code: "LOGS_EXPORTED", actor: req.user.email, correlation_id: req.id, context: { format: p.format, rows: rows.length, filter: p } });
          if (p.format === "json") return reply.header("content-disposition", 'attachment; filename="audit-logs.json"').send(rows);
          return reply
            .header("content-type", "text/csv; charset=utf-8")
            .header("content-disposition", 'attachment; filename="audit-logs.csv"')
            .send(toCsv(rows));
        },
      );
      api.get("/logs/:id", { preHandler: auth(), schema: { tags: ["logs"], summary: "Full event with context and telemetry window" } }, async (req) => {
        const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
        const rec = (await db.query("SELECT * FROM audit_logs WHERE id = $1", [id])).rows[0];
        if (!rec) throw new HttpError(404, "not_found", "Événement inconnu");
        const devTs = rec.context?.telemetry?.ts; // device clock (s), robust to clock drift
        const centre = typeof devTs === "number" ? new Date(devTs * 1000).toISOString() : rec.ts;
        const [tel, pred, alert, related] = await Promise.all([
          rec.device_id
            ? db.query(
                "SELECT ts, v, i, g, t, p FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2::timestamptz - INTERVAL '90 seconds' AND $2::timestamptz + INTERVAL '90 seconds' ORDER BY ts",
                [rec.device_id, centre],
              )
            : { rows: [] },
          rec.device_id
            ? db.query(
                "SELECT ts, class, confidence, p_pred, residual_rel, status FROM predictions WHERE device_id = $1 AND ts BETWEEN $2::timestamptz - INTERVAL '90 seconds' AND $2::timestamptz + INTERVAL '90 seconds' ORDER BY ts",
                [rec.device_id, centre],
              )
            : { rows: [] },
          rec.alert_id ? db.query("SELECT * FROM alerts WHERE id = $1", [rec.alert_id]) : { rows: [] },
          rec.correlation_id ? db.query(`SELECT ${LIST_COLS} FROM audit_logs WHERE correlation_id = $1 ORDER BY id`, [rec.correlation_id]) : { rows: [] },
        ]);
        return { ...rec, telemetry_window: tel.rows, prediction_window: pred.rows, alert: alert.rows[0] ?? null, related: related.rows };
      });

      // ---- reports ----------------------------------------------------------
      api.get(
        "/reports",
        { preHandler: auth(), schema: { tags: ["reports"] } },
        async () => (await db.query("SELECT * FROM reports ORDER BY id DESC LIMIT 200")).rows,
      );
      api.post(
        "/reports",
        {
          preHandler: auth("admin"),
          schema: { tags: ["reports"], summary: "Generate a PDF report" },
          config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
        },
        async (req) => {
          const b = parse(
            z.object({
              deviceId: z.string().max(64),
              kind: z.enum(["daily", "weekly", "monthly", "custom"]).default("daily"),
              from: iso.optional(),
              to: iso.optional(),
              lang: z.enum(["fr", "en"]).default("fr"),
            }),
            req.body,
          );
          const to = b.to ? new Date(b.to) : new Date();
          const span = { daily: 1, weekly: 7, monthly: 30, custom: 1 }[b.kind] * 86400_000;
          const from = b.from ? new Date(b.from) : new Date(to.getTime() - span);
          if (from >= to) throw bad("Période invalide");
          const row = await generateReport(db, d.cfg.DATA_DIR, { deviceId: b.deviceId, kind: b.kind, from, to, lang: b.lang, by: req.user.email });
          audit.log({
            code: "REPORT_GENERATED",
            actor: req.user.email,
            device_id: b.deviceId,
            correlation_id: req.id,
            context: { report_id: row.id, kind: b.kind, from, to, size_bytes: row.size_bytes },
          });
          return row;
        },
      );
      api.get("/reports/:id/download", { preHandler: auth(), schema: { tags: ["reports"] } }, async (req, reply: FastifyReply) => {
        const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
        const r = (await db.query("SELECT * FROM reports WHERE id = $1", [id])).rows[0];
        if (!r || !existsSync(r.path)) throw new HttpError(404, "not_found", "Rapport introuvable");
        audit.log({ code: "REPORT_DOWNLOADED", actor: req.user.email, device_id: r.device_id, correlation_id: req.id, context: { report_id: id } });
        return reply
          .header("content-type", "application/pdf")
          .header("content-disposition", `inline; filename="rapport-${r.device_id}-${id}.pdf"`)
          .send(createReadStream(r.path));
      });

      // ---- system / users ---------------------------------------------------
      api.get("/system/status", { preHandler: auth(), schema: { tags: ["system"] } }, async () => ({ ...d.status(), timescaledb: timescale }));
      api.get("/system/event-codes", { preHandler: auth(), schema: { tags: ["system"] } }, async () => EVENT_CODES);
      api.get(
        "/users",
        { preHandler: auth("admin"), schema: { tags: ["users"] } },
        async () => (await db.query("SELECT id, email, role, created_at FROM users ORDER BY id")).rows,
      );
      api.post("/users", { preHandler: auth("admin"), schema: { tags: ["users"] } }, async (req) => {
        const b = parse(z.object({ email: z.string().email(), password: z.string().min(8).max(200), role: z.enum(["admin", "viewer"]) }), req.body);
        const r = await db.query("INSERT INTO users (email, password_hash, role) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id, email, role", [
          b.email.toLowerCase(),
          bcrypt.hashSync(b.password, 10),
          b.role,
        ]);
        if (!r.rows[0]) throw new HttpError(409, "conflict", "Cet e-mail existe déjà");
        audit.log({ code: "USER_CREATED", actor: req.user.email, correlation_id: req.id, context: { user: r.rows[0] } });
        return r.rows[0];
      });
    },
    { prefix: "/api/v1" },
  );
}
