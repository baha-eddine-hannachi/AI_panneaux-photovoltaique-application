/**
 * PV telemetry simulator. Publishes realistic telemetry on pv/{site}/{device}/telemetry.
 *   npm run simulate -- --device esp32-01 --fault dust --fault-after 20 --fault-duration 60
 *   --speed 600   one simulated day in 2.4 minutes (the irradiance curve is accelerated, timestamps stay real time)
 *   --noon        start at solar noon (useful for demos at night)
 */
import mqtt from "mqtt";

const arg = (name: string, def?: string) => {
  const k = process.argv.indexOf(`--${name}`);
  return k > -1 ? (process.argv[k + 1] ?? "true") : def;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const site = arg("site", "site-1")!,
  device = arg("device", "esp32-01")!,
  url = arg("url", process.env.MQTT_URL ?? "mqtt://localhost:1883")!;
const intervalMs = Number(arg("interval", "1000")),
  speed = Number(arg("speed", "1")),
  count = Number(arg("count", "0"));
const fault = arg("fault") as "shading" | "dust" | "short" | "overtemp" | "sensor_stuck" | "offline" | "bad_payload" | undefined;
const faultAfter = Number(arg("fault-after", "0")),
  faultDuration = Number(arg("fault-duration", "0"));
const P_NOM = 120,
  V_MP = 18.4,
  I_MP = P_NOM / V_MP,
  I_SC = I_MP * 1.08;

const base = `pv/${site}/${device}`;
const client = mqtt.connect(url, {
  clientId: `sim-${device}-${process.pid}`,
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  will: { topic: `${base}/status`, payload: Buffer.from(JSON.stringify({ online: false })), qos: 1, retain: true },
});
const noise = (s: number) => (Math.random() - 0.5) * 2 * s;
const start = Date.now();
const t0 = flag("noon") ? 12 * 3600 : (start / 1000) % 86400;
let sent = 0,
  stuck: Record<string, number> | null = null,
  cloud = 1;

function sample() {
  const el = (Date.now() - start) / 1000;
  const dayS = (t0 + el * speed) % 86400,
    h = dayS / 3600;
  // Clear-sky irradiance between 06:00 and 18:00, with slow cloud modulation.
  cloud = Math.min(1, Math.max(0.55, cloud + noise(0.01)));
  const g = Math.max(0, 1000 * Math.sin((Math.PI * (h - 6)) / 12)) * (h > 6 && h < 18 ? cloud : 0) + Math.abs(noise(2));
  const ambient = 24 + 6 * Math.sin((Math.PI * (h - 9)) / 12);
  let t = ambient + 0.028 * g + noise(0.3);
  const k = 1 - 0.004 * (t - 25);
  let i = I_MP * (g / 1000) + noise(0.02),
    v = g > 20 ? V_MP * k * (0.92 + 0.08 * Math.min(1, g / 300)) + noise(0.05) : Math.max(0, (g / 20) * 6);
  const active = fault && el >= faultAfter && (!faultDuration || el < faultAfter + faultDuration);
  if (active) {
    if (fault === "shading") {
      i *= 0.5 + noise(0.04);
      v *= 0.93;
    } // bypass diodes: a string drops out
    if (fault === "dust") {
      i *= 0.83 + noise(0.01);
    } // uniform soiling loss
    if (fault === "short") {
      v = 0.8 + Math.abs(noise(0.2));
      i = I_SC * (g / 1000) + noise(0.02);
    }
    if (fault === "overtemp") {
      t = 86 + noise(0.5);
    }
  }
  const payload: Record<string, unknown> = {
    ts: Math.floor(Date.now() / 1000),
    v: +v.toFixed(3),
    i: +Math.max(0, i).toFixed(3),
    g: +g.toFixed(1),
    t: +t.toFixed(2),
    pressure: +(1012 + noise(0.4)).toFixed(1),
    fw: arg("fw", "1.0.3"),
  };
  payload.p = +((payload.v as number) * (payload.i as number)).toFixed(2);
  if (active && fault === "sensor_stuck") {
    stuck ??= { v: payload.v as number, i: payload.i as number, g: payload.g as number, t: payload.t as number };
    Object.assign(payload, stuck, { p: +(stuck.v! * stuck.i!).toFixed(2) });
  } else stuck = null;
  if (active && fault === "bad_payload") payload.v = 9999;
  return { payload, active, fault };
}

client.on("connect", () => {
  console.log(
    `simulator connected to ${url} as ${device}${fault ? ` (fault: ${fault} after ${faultAfter}s${faultDuration ? ` for ${faultDuration}s` : ""})` : ""}`,
  );
  client.publish(`${base}/status`, JSON.stringify({ online: true }), { qos: 1, retain: true });
  client.subscribe(`${base}/cmd/#`);
  const timer = setInterval(() => {
    const s = sample();
    if (s.active && s.fault === "offline") return; // device goes silent
    client.publish(`${base}/telemetry`, JSON.stringify(s.payload), { qos: 1 });
    if (++sent % 10 === 0) console.log(`[${sent}] ${JSON.stringify(s.payload)}${s.active ? "  <- " + s.fault : ""}`);
    if (count && sent >= count) {
      clearInterval(timer);
      client.end(false, {}, () => process.exit(0));
    }
  }, intervalMs);
});
client.on("message", (topic, msg) => console.log("command received:", topic, msg.toString()));
client.on("error", (e) => console.error("mqtt error:", e.message));
