import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import jwt from "@fastify/jwt";
import websocket from "@fastify/websocket";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import mqtt, { type MqttClient } from "mqtt";
import client from "prom-client";
import cron from "node-cron";
import { createGzip } from "node:zlib";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";
import { DEFAULT_THRESHOLDS, isCritical, type Thresholds, type WsEvent } from "@pv/shared";
import type { Config } from "./config.js";
import { getThresholds, hasTimescale, type Db } from "./db.js";
import { AuditLogger, pgSink } from "./audit.js";
import { AlertService, Notifier } from "./alerts.js";
import { MlClient } from "./ml.js";
import { Ingestor } from "./ingest.js";
import { HttpError, registerApi } from "./api.js";
import { generateReport } from "./reports.js";

export async function buildServer(cfg: Config, db: Db, opts: { mqtt?: boolean; jobs?: boolean; fetchImpl?: typeof fetch } = {}) {
  const app = Fastify({
    logger:
      cfg.NODE_ENV === "test" ? false : { level: cfg.LOG_LEVEL, redact: ["req.headers.authorization", "*.password", "*.refresh_token", "*.access_token"] },
    genReqId: () => crypto.randomUUID(),
    trustProxy: true,
  });
  const log = app.log;
  client.register.clear();
  client.collectDefaultMetrics();
  const { metrics } = await import("./ingest.js");
  Object.values(metrics).forEach((m) => {
    try {
      client.register.registerMetric(m as never);
    } catch {
      /* already registered */
    }
  });

  // ---- realtime hub -------------------------------------------------------
  const sockets = new Set<{ send: (s: string) => void; bufferedAmount: number; readyState: number }>();
  let overloadWarned = 0;
  const broadcast = (e: WsEvent) => {
    const msg = JSON.stringify(e);
    for (const s of sockets) {
      if (s.readyState !== 1) continue;
      if (s.bufferedAmount > 1_000_000) {
        if (Date.now() - overloadWarned > 30_000) {
          overloadWarned = Date.now();
          log.warn("websocket client overloaded: dropping realtime frames");
        }
        continue;
      }
      s.send(msg);
    }
  };

  // ---- core services ------------------------------------------------------
  let thresholds: Thresholds = await getThresholds(db).catch(() => DEFAULT_THRESHOLDS);
  const reloadThresholds = async () => {
    thresholds = await getThresholds(db);
  };
  const audit = new AuditLogger(pgSink(db), cfg.DATA_DIR, (e) => log.error({ err: e }, "audit sink failed: buffering to file"));
  await audit.init(db).catch((e) => log.error({ err: e }, "audit init failed"));
  audit.on("record", (r) => {
    log[r.level === "fatal" ? "fatal" : r.level === "error" ? "error" : r.level === "warn" ? "warn" : "info"](
      { audit: r.event_code, phase: r.phase, device: r.device_id, correlationId: r.correlation_id },
      r.message,
    );
    if (isCritical(r.level)) broadcast({ type: "log", data: r });
  });
  const notifier = new Notifier(cfg.NOTIFY_WEBHOOK_URL);
  const alerts = new AlertService(db, broadcast, notifier);
  const late: { ingestor?: Ingestor } = {}; // the breaker callback needs the ingestor created just below
  const ml = new MlClient(
    cfg.ML_URL,
    cfg.ML_TIMEOUT_MS,
    (s) => {
      if (s !== "half_open") late.ingestor?.setGlobal("ML_UNAVAILABLE", s === "open", { breaker: s, ml_url: cfg.ML_URL });
    },
    opts.fetchImpl,
  );
  const ingestor = new Ingestor({ db, audit, ml, alerts, broadcast, thresholds: () => thresholds, log });
  late.ingestor = ingestor;
  const restored = await ingestor.restore().catch((e) => {
    log.error({ err: e }, "incident restore failed");
    return 0;
  });
  if (restored) log.info({ restored }, "open incidents re-attached after restart");

  // ---- MQTT ---------------------------------------------------------------
  let mq: MqttClient | undefined;
  let mqttConnected = false;
  if (opts.mqtt !== false) {
    mq = mqtt.connect(cfg.MQTT_URL, {
      username: cfg.MQTT_USERNAME,
      password: cfg.MQTT_PASSWORD,
      reconnectPeriod: 2000,
      clientId: `pv-backend-${process.pid}`,
      clean: false,
    });
    mq.on("connect", () => {
      mqttConnected = true;
      mq!.subscribe(["pv/+/+/telemetry", "pv/+/+/status"], { qos: 1 });
      if (ingestor.tracker.isOpen("*|MQTT_DISCONNECTED")) ingestor.setGlobal("MQTT_DISCONNECTED", false, { url: cfg.MQTT_URL });
      else audit.log({ code: "MQTT_CONNECTED", context: { url: cfg.MQTT_URL } });
    });
    mq.on("close", () => {
      if (mqttConnected || !ingestor.tracker.isOpen("*|MQTT_DISCONNECTED")) ingestor.setGlobal("MQTT_DISCONNECTED", true, { url: cfg.MQTT_URL });
      mqttConnected = false;
    });
    mq.on("error", (e) => log.warn({ err: e.message }, "mqtt error"));
    mq.on("message", (topic, payload) => void ingestor.handle(topic, payload));
  }
  ingestor.start();

  // ---- HTTP ---------------------------------------------------------------
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: cfg.CORS_ORIGIN.split(","), credentials: true });
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute" });
  await app.register(jwt, { secret: cfg.JWT_SECRET });
  await app.register(websocket);
  await app.register(swagger, {
    openapi: {
      info: { title: "PV Monitor API", version: "1.0.0" },
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      security: [{ bearer: [] }],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof HttpError)
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details ?? null, request_id: req.id } });
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      log.error({ err }, "unhandled error");
      if (/ECONNREFUSED|terminat|timeout|connection/i.test(err.message))
        audit.log({ code: "DB_ERROR", correlation_id: req.id, context: { error: err.message, path: req.url } });
    }
    return reply.status(status).send({
      error: {
        code: status === 429 ? "rate_limited" : status >= 500 ? "internal_error" : "bad_request",
        message: status >= 500 ? "Erreur interne" : err.message,
        details: null,
        request_id: req.id,
      },
    });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: "Route inconnue", details: null, request_id: req.id } }),
  );

  app.get("/health", { schema: { hide: true } }, async () => ({ ok: true }));
  app.get("/metrics", { schema: { hide: true } }, async (_req, reply) =>
    reply.header("content-type", client.register.contentType).send(await client.register.metrics()),
  );
  app.get("/ws", { websocket: true, schema: { hide: true } }, (socket, req) => {
    try {
      const u = app.jwt.verify<{ type: string }>(String((req.query as { token?: string }).token ?? ""));
      if (u.type !== "access") throw new Error("type");
    } catch {
      socket.close(4401, "unauthorized");
      return;
    }
    sockets.add(socket as never);
    socket.on("close", () => sockets.delete(socket as never));
  });

  const startedAt = Date.now();
  await registerApi(app, {
    db,
    cfg,
    audit,
    alerts,
    ml,
    reloadThresholds,
    publish: (topic, payload) => {
      if (!mq?.connected) return false;
      mq.publish(topic, payload, { qos: 1 });
      return true;
    },
    status: () => ({
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      mqtt: { connected: mqttConnected, url: cfg.MQTT_URL.replace(/\/\/.*@/, "//") },
      ml: { breaker: ml.breaker.state, url: cfg.ML_URL },
      audit: { db_down: audit.dbDown, ...audit.stats },
      ws_clients: sockets.size,
      devices: ingestor.deviceIds(),
      open_conditions: ingestor.tracker.keys(),
      notifications: notifier.sent.slice(-5),
    }),
  });

  // ---- scheduled jobs -----------------------------------------------------
  const tasks: { stop: () => void }[] = [];
  const job = (name: string, fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (e) {
      audit.log({ code: "JOB_FAILED", context: { job: name, error: e instanceof Error ? e.message : String(e) } });
    }
  };
  const snapshotForecast = job("forecast_snapshot", async () => {
    for (const d of (await db.query("SELECT id FROM devices")).rows) {
      const f = await ml.forecast(d.id, 24);
      if (!f) continue;
      for (const p of f.points)
        await db.query(
          "INSERT INTO forecasts (device_id, made_at, target_ts, p_forecast, p_low, p_high, model_version) VALUES ($1, date_trunc('hour', now()), to_timestamp($2), $3, $4, $5, $6) ON CONFLICT DO NOTHING",
          [d.id, p.ts, p.p, p.p_low, p.p_high, f.model_version],
        );
    }
  });
  const retention = job("retention", async () => {
    const dir = path.join(cfg.DATA_DIR, "archive");
    mkdirSync(dir, { recursive: true });
    const cond = "(level IN ('debug','info') AND ts < now() - INTERVAL '30 days') OR ts < now() - INTERVAL '2 years'";
    const old = (await db.query(`SELECT * FROM audit_logs WHERE ${cond} ORDER BY id`)).rows;
    if (old.length) {
      // Archive (compressed JSONL) before deleting; the delete must opt in to bypass the append-only trigger.
      await new Promise<void>((res, rej) => {
        const gz = createGzip();
        const out = createWriteStream(path.join(dir, `audit-${new Date().toISOString().slice(0, 10)}-${Date.now()}.jsonl.gz`));
        gz.pipe(out);
        out.on("finish", () => res());
        out.on("error", rej);
        for (const r of old) gz.write(JSON.stringify(r) + "\n");
        gz.end();
      });
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL pv.allow_retention = 'on'");
        await c.query(`DELETE FROM audit_logs WHERE ${cond}`);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    }
    if (!(await hasTimescale(db))) await db.query("DELETE FROM telemetry WHERE ts < now() - INTERVAL '90 days'"); // TimescaleDB does this with its own policy
    await db.query("DELETE FROM rejected_messages WHERE ts < now() - INTERVAL '90 days'");
  });
  if (opts.jobs !== false) {
    tasks.push(
      cron.schedule(
        "* * * * *",
        job("escalation", () => alerts.escalate(thresholds.escalate_after_min)),
      ),
    );
    tasks.push(cron.schedule("5 * * * *", snapshotForecast));
    tasks.push(cron.schedule(cfg.RETENTION_CRON, retention));
    tasks.push(
      cron.schedule(
        cfg.REPORT_CRON,
        job("daily_report", async () => {
          for (const d of (await db.query("SELECT id FROM devices")).rows) {
            const to = new Date(),
              r = await generateReport(db, cfg.DATA_DIR, {
                deviceId: d.id,
                kind: "daily",
                from: new Date(to.getTime() - 86400_000),
                to,
                lang: "fr",
                by: "system",
              });
            audit.log({ code: "REPORT_GENERATED", device_id: d.id, context: { report_id: r.id, kind: "daily", scheduled: true } });
          }
        }),
      ),
    );
    setTimeout(() => void snapshotForecast(), 15_000).unref();
  }

  const close = async () => {
    tasks.forEach((t) => t.stop());
    await ingestor.stop();
    await audit.flush();
    audit.stop();
    mq?.end(true);
    await app.close();
  };
  return { app, ingestor, audit, alerts, ml, notifier, close, jobs: { retention, snapshotForecast }, reloadThresholds };
}
