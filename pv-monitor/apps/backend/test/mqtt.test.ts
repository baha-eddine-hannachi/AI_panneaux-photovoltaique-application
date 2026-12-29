// MQTT integration test against a real broker over TCP. In CI it uses the Mosquitto service container
// (MQTT_TEST_URL); locally, without Docker, it starts an in-process broker (aedes) on a free port.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import Aedes from "aedes";
import mqtt from "mqtt";
import { buildServer } from "../src/server.js";
import type { Db } from "../src/db.js";
import { fakeMl, closeDb, freshDb, sample, sleep, testConfig } from "./helpers.js";

let db: Db,
  srv: Awaited<ReturnType<typeof buildServer>>,
  broker: Server | undefined,
  url = process.env.MQTT_TEST_URL ?? "";
beforeAll(async () => {
  if (!url) {
    const aedes = new Aedes();
    broker = createServer(aedes.handle);
    await new Promise<void>((r) => broker!.listen(0, r));
    url = `mqtt://127.0.0.1:${(broker.address() as AddressInfo).port}`;
  }
  db = await freshDb();
  srv = await buildServer({ ...testConfig(), MQTT_URL: url }, db, { jobs: false, fetchImpl: fakeMl().fetchImpl });
  for (let k = 0; k < 50 && !(await db.query("SELECT 1 FROM audit_logs WHERE event_code = 'MQTT_CONNECTED'")).rowCount; k++) {
    await srv.audit.flush();
    await sleep(100);
  }
});
afterAll(async () => {
  await srv.close();
  await closeDb(db);
  broker?.close();
});

// Unique ids: a long-running broker keeps retained status messages from earlier runs.
const DEV = `dev-it-${Date.now()}`,
  SITE = "site-it";

describe("MQTT end to end", () => {
  it("ingests QoS 1 telemetry, rejects bad payloads and follows the LWT status", async () => {
    const dev = mqtt.connect(url, {
      clientId: DEV,
      will: { topic: `pv/${SITE}/${DEV}/status`, payload: Buffer.from('{"online":false}'), qos: 1, retain: true },
    });
    await new Promise((r) => dev.on("connect", r));
    dev.publish(`pv/${SITE}/${DEV}/status`, '{"online":true}', { qos: 1, retain: true });
    const now = Math.floor(Date.now() / 1000);
    for (let k = 0; k < 20; k++) await dev.publishAsync(`pv/${SITE}/${DEV}/telemetry`, sample(now - 20 + k), { qos: 1 });
    await dev.publishAsync(`pv/${SITE}/${DEV}/telemetry`, "garbage", { qos: 1 });
    for (let k = 0; k < 40; k++) {
      await srv.ingestor.flush();
      const { ok } = (
        await db.query("SELECT (SELECT count(*) FROM telemetry WHERE device_id = $1) = 20 AND (SELECT count(*) FROM rejected_messages) = 1 AS ok", [DEV])
      ).rows[0];
      if (ok) break;
      await sleep(100);
    }
    expect((await db.query("SELECT count(*)::int n FROM telemetry WHERE device_id = $1", [DEV])).rows[0].n).toBe(20);
    expect((await db.query("SELECT reason FROM rejected_messages")).rows).toEqual([{ reason: "invalid_json" }]);
    dev.stream.destroy(); // ungraceful disconnect -> broker publishes the LWT
    for (let k = 0; k < 40; k++) {
      await srv.audit.flush();
      if ((await db.query("SELECT 1 FROM audit_logs WHERE event_code = 'DEVICE_OFFLINE' AND device_id = $1", [DEV])).rowCount) break;
      await sleep(100);
    }
    const off = (await db.query("SELECT context FROM audit_logs WHERE event_code = 'DEVICE_OFFLINE' AND device_id = $1", [DEV])).rows;
    expect(off).toHaveLength(1);
    expect(off[0].context.reason).toBe("lwt");
  });
});
