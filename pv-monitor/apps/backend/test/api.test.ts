import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import type { Db } from "../src/db.js";
import { fakeMl, closeDb, freshDb, sample, testConfig } from "./helpers.js";

let db: Db, srv: Awaited<ReturnType<typeof buildServer>>;
let admin = "",
  viewer = "",
  refresh = "";
const T0 = Math.floor(Date.now() / 1000) - 600;
const inject = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, token?: string, payload?: unknown) =>
  srv.app.inject({ method, url, payload: payload as never, headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeAll(async () => {
  db = await freshDb();
  srv = await buildServer(testConfig(), db, { mqtt: false, jobs: false, fetchImpl: fakeMl().fetchImpl });
  await srv.app.ready();
  // 3 min of normal production, then 2 min of partial shading.
  for (let k = 0; k < 300; k++) await srv.ingestor.handle("pv/site-1/esp32-01/telemetry", sample(T0 + k, k >= 180 ? { i: 3 } : {}), (T0 + k) * 1000);
  await srv.ingestor.flush();
  await srv.audit.flush();
});
afterAll(async () => {
  await srv.close();
  await closeDb(db);
});

describe("auth", () => {
  it("logs in, refuses bad credentials and logs both", async () => {
    expect((await inject("POST", "/api/v1/auth/login", undefined, { email: "admin@pv.local", password: "nope" })).statusCode).toBe(401);
    const a = (await inject("POST", "/api/v1/auth/login", undefined, { email: "admin@pv.local", password: "admin1234" })).json();
    const v = (await inject("POST", "/api/v1/auth/login", undefined, { email: "viewer@pv.local", password: "viewer1234" })).json();
    admin = a.access_token;
    viewer = v.access_token;
    refresh = a.refresh_token;
    expect(a.user.role).toBe("admin");
    await srv.audit.flush();
    const codes = (await db.query("SELECT event_code FROM audit_logs WHERE category = 'security' ORDER BY id")).rows.map((r) => r.event_code);
    expect(codes).toEqual(["LOGIN_FAILED", "LOGIN_SUCCESS", "LOGIN_SUCCESS"]);
  });
  it("rotates refresh tokens: a used refresh token cannot be reused", async () => {
    const r1 = await inject("POST", "/api/v1/auth/refresh", undefined, { refresh_token: refresh });
    expect(r1.statusCode).toBe(200);
    expect((await inject("POST", "/api/v1/auth/refresh", undefined, { refresh_token: refresh })).statusCode).toBe(401);
    expect((await inject("POST", "/api/v1/auth/refresh", undefined, { refresh_token: r1.json().refresh_token })).statusCode).toBe(200);
  });
  it("requires a token and enforces roles", async () => {
    expect((await inject("GET", "/api/v1/devices")).statusCode).toBe(401);
    const denied = await inject("PUT", "/api/v1/settings/thresholds", viewer, {});
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("forbidden");
    await srv.audit.flush();
    expect((await db.query("SELECT count(*)::int n FROM audit_logs WHERE event_code = 'PERMISSION_DENIED'")).rows[0].n).toBe(1);
  });
});

describe("data endpoints", () => {
  it("returns devices, latest values and telemetry buckets", async () => {
    expect((await inject("GET", "/api/v1/devices", viewer)).json().map((d: { id: string }) => d.id)).toEqual(["esp32-01"]);
    const latest = (await inject("GET", "/api/v1/devices/esp32-01/latest", viewer)).json();
    expect(latest.telemetry.device_id).toBe("esp32-01");
    expect(latest.prediction.class).toBe("partial_shading");
    const from = new Date((T0 - 10) * 1000).toISOString(),
      to = new Date((T0 + 400) * 1000).toISOString();
    const raw = (await inject("GET", `/api/v1/telemetry?deviceId=esp32-01&from=${from}&to=${to}`, viewer)).json();
    const m1 = (await inject("GET", `/api/v1/telemetry?deviceId=esp32-01&from=${from}&to=${to}&bucket=1m`, viewer)).json();
    expect(raw).toHaveLength(300);
    expect(m1.length).toBeGreaterThanOrEqual(5);
    expect(m1.length).toBeLessThanOrEqual(7);
    const csv = await inject("GET", `/api/v1/export/csv?deviceId=esp32-01&from=${from}&to=${to}`, viewer);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body.split("\n")[0]).toContain("device_id,ts,v,i,g,t,p");
  });
  it("validates input with a consistent error format", async () => {
    const r = await inject("GET", "/api/v1/telemetry?deviceId=esp32-01&bucket=5m", viewer);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatchObject({ code: "bad_request", details: [{ path: "bucket" }] });
    expect((await inject("GET", "/api/v1/nope", viewer)).json().error.code).toBe("not_found");
  });
});

describe("alerts, logs, settings, reports", () => {
  it("lists the shading alert and lets an admin acknowledge it (audited, before/after)", async () => {
    const alerts = (await inject("GET", "/api/v1/alerts?status=open", viewer)).json();
    const shade = alerts.find((a: { type: string }) => a.type === "PV_PARTIAL_SHADING_DETECTED");
    expect(shade).toBeTruthy();
    expect((await inject("PATCH", `/api/v1/alerts/${shade.id}`, viewer, { action: "ack" })).statusCode).toBe(403);
    expect((await inject("PATCH", `/api/v1/alerts/${shade.id}`, admin, { action: "ack" })).json()).toMatchObject({ status: "ack", ack_by: "admin@pv.local" });
    expect((await inject("PATCH", `/api/v1/alerts/${shade.id}`, admin, { action: "ack" })).statusCode).toBe(409);
    await srv.audit.flush();
    const rec = (await db.query("SELECT actor, context FROM audit_logs WHERE event_code = 'ALERT_ACKNOWLEDGED'")).rows[0];
    expect(rec).toMatchObject({ actor: "admin@pv.local", context: { before: "open", after: "ack" } });
  });
  it("filters and pages the audit log, returns details with the telemetry window", async () => {
    const p1 = (await inject("GET", "/api/v1/logs?category=fault&limit=1", viewer)).json();
    expect(p1.items).toHaveLength(1);
    expect(p1.next_cursor).toBe(p1.items[0].id);
    const all = (await inject("GET", "/api/v1/logs?category=fault", viewer)).json().items;
    expect(all.map((r: { event_code: string }) => r.event_code)).toContain("PV_PARTIAL_SHADING_DETECTED");
    expect((await inject("GET", "/api/v1/logs?search=ombrage", viewer)).json().items.length).toBeGreaterThan(0);
    const onset = all.find((r: { event_code: string; phase: string }) => r.event_code === "PV_PARTIAL_SHADING_DETECTED" && r.phase === "onset");
    const detail = (await inject("GET", `/api/v1/logs/${onset.id}`, viewer)).json();
    expect(detail.context.window.length).toBeGreaterThan(30);
    expect(detail.telemetry_window.length).toBeGreaterThan(60);
    expect(detail.alert.type).toBe("PV_PARTIAL_SHADING_DETECTED");
    const inc = (await inject("GET", "/api/v1/logs/incidents", viewer)).json();
    expect(inc.some((i: { event_code: string }) => i.event_code === "PV_PARTIAL_SHADING_DETECTED")).toBe(true);
    expect((await inject("GET", "/api/v1/logs/stats", viewer)).json().length).toBeGreaterThan(0);
    expect((await inject("GET", "/api/v1/logs/export?format=csv", viewer)).statusCode).toBe(403);
    expect((await inject("GET", "/api/v1/logs/export?format=json&category=fault", admin)).json().length).toBe(all.length);
  });
  it("changes thresholds and logs before/after values", async () => {
    const th = (await inject("GET", "/api/v1/settings/thresholds", viewer)).json();
    expect((await inject("PUT", "/api/v1/settings/thresholds", admin, { ...th, t_max: 999 })).statusCode).toBe(400);
    expect((await inject("PUT", "/api/v1/settings/thresholds", admin, { ...th, t_max: 70 })).json().t_max).toBe(70);
    await srv.audit.flush();
    const rec = (await db.query("SELECT context FROM audit_logs WHERE event_code = 'THRESHOLDS_CHANGED'")).rows[0];
    expect(rec.context.changed).toEqual({ t_max: { before: 75, after: 70 } });
  });
  it("generates and downloads a PDF report", async () => {
    const r = await inject("POST", "/api/v1/reports", admin, {
      deviceId: "esp32-01",
      kind: "custom",
      from: new Date((T0 - 60) * 1000).toISOString(),
      to: new Date((T0 + 400) * 1000).toISOString(),
    });
    expect(r.statusCode).toBe(200);
    const dl = await inject("GET", `/api/v1/reports/${r.json().id}/download`, viewer);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    expect(dl.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect(dl.rawPayload.length).toBeGreaterThan(5000);
    await srv.audit.flush();
    expect((await db.query("SELECT event_code FROM audit_logs WHERE event_code LIKE 'REPORT_%' ORDER BY id")).rows.map((x) => x.event_code)).toEqual([
      "REPORT_GENERATED",
      "REPORT_DOWNLOADED",
    ]);
  });
  it("exposes Prometheus metrics, OpenAPI and system status", async () => {
    expect((await inject("GET", "/metrics")).body).toContain("pv_mqtt_messages_total");
    const spec = (await inject("GET", "/docs/json")).json();
    expect(Object.keys(spec.paths)).toContain("/api/v1/logs/{id}");
    expect((await inject("GET", "/api/v1/system/status", viewer)).json().ml.breaker).toBe("closed");
  });
});
