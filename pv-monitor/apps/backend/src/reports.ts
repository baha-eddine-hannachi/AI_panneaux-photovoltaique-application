import PDFDocument from "pdfkit";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { Db } from "./db.js";
import { getThresholds } from "./db.js";

export interface ReportInput {
  deviceId: string;
  kind: string;
  from: Date;
  to: Date;
  lang: "fr" | "en";
  by: string;
}
type Doc = PDFKit.PDFDocument;

// Fira Sans (OFL), the dashboard's typeface: covers accents and symbols such as "²" and "→" that the PDF standard fonts lack.
const require_ = createRequire(import.meta.url);
const FONT_DIR = path.join(path.dirname(require_.resolve("@fontsource/fira-sans/package.json")), "files");
const FONTS = { regular: path.join(FONT_DIR, "fira-sans-latin-400-normal.woff"), bold: path.join(FONT_DIR, "fira-sans-latin-600-normal.woff") };

const T = {
  fr: {
    title: "Rapport de supervision photovoltaïque",
    site: "Site",
    device: "Appareil",
    period: "Période",
    generated: "Généré le",
    by: "par",
    summary: "1. Synthèse",
    energy: "Énergie produite",
    eff: "Rendement moyen",
    pr: "Indice de performance (PR)",
    avail: "Disponibilité des données",
    anomalies: "Anomalies détectées",
    critical: "Événements critiques",
    charts: "2. Courbes",
    power: "Puissance mesurée et prédite (W)",
    gp: "Puissance (W) en fonction de l'irradiance (W/m²)",
    te: "Rendement (%) en fonction de la température (°C)",
    daily: "Énergie par jour (Wh)",
    faults: "3. Analyse des défauts",
    type: "Type",
    start: "Début",
    duration: "Durée",
    loss: "Perte estimée",
    classDist: "Répartition des états prédits (échantillons éclairés)",
    log: "4. Journal des événements critiques",
    time: "Heure",
    code: "Code",
    sev: "Sévérité",
    ack: "Acquitté par",
    incident: "Incident",
    model: "5. Modèle",
    modelTxt:
      "Puissance prédite contre mesurée, sur les échantillons éclairés classés « normal » (en défaut, l’écart est le signal recherché, pas une erreur du modèle)",
    version: "Version du modèle",
    noLabels: "Matrice de confusion : non disponible (aucune étiquette de vérité terrain sur la période).",
    forecast: "6. Prévision contre réalisé",
    noForecast: "Données insuffisantes : aucune prévision antérieure d'au moins une heure ne recouvre la période.",
    fcTxt: "heures comparées",
    reco: "7. Recommandations",
    noReco: "Aucune recommandation : fonctionnement nominal sur la période.",
    appendix: "8. Annexes",
    thresholds: "Seuils en vigueur",
    quality: "Qualité des données",
    missing: "Données manquantes",
    rejected: "Messages rejetés",
    sysInc: "Incidents système (MQTT, base, ML)",
    none: "Aucun",
    ongoing: "en cours",
    noData: "Pas de données sur la période.",
    measured: "mesurée",
    predicted: "prédite",
    page: "Page",
  },
  en: {
    title: "Photovoltaic monitoring report",
    site: "Site",
    device: "Device",
    period: "Period",
    generated: "Generated on",
    by: "by",
    summary: "1. Executive summary",
    energy: "Energy produced",
    eff: "Average efficiency",
    pr: "Performance ratio (PR)",
    avail: "Data availability",
    anomalies: "Anomalies detected",
    critical: "Critical events",
    charts: "2. Charts",
    power: "Measured and predicted power (W)",
    gp: "Power (W) vs irradiance (W/m²)",
    te: "Efficiency (%) vs temperature (°C)",
    daily: "Energy per day (Wh)",
    faults: "3. Fault analysis",
    type: "Type",
    start: "Start",
    duration: "Duration",
    loss: "Estimated loss",
    classDist: "Predicted state distribution (lit samples)",
    log: "4. Critical events log",
    time: "Time",
    code: "Code",
    sev: "Severity",
    ack: "Acknowledged by",
    incident: "Incident",
    model: "5. Model",
    modelTxt: "Predicted vs measured power on lit samples classified as normal (during faults the gap is the signal, not a model error)",
    version: "Model version",
    noLabels: "Confusion matrix: not available (no ground-truth labels in the period).",
    forecast: "6. Forecast vs actual",
    noForecast: "Not enough data: no forecast made at least one hour ahead overlaps the period.",
    fcTxt: "hours compared",
    reco: "7. Recommendations",
    noReco: "No recommendation: nominal operation over the period.",
    appendix: "8. Appendix",
    thresholds: "Thresholds in force",
    quality: "Data quality",
    missing: "Missing data",
    rejected: "Rejected messages",
    sysInc: "System incidents (MQTT, database, ML)",
    none: "None",
    ongoing: "ongoing",
    noData: "No data in the period.",
    measured: "measured",
    predicted: "predicted",
    page: "Page",
  },
} as const;

const C = {
  ink: "#0F172A",
  mute: "#475569",
  line: "#CBD5E1",
  blue: "#1D4ED8",
  orange: "#C2410C",
  green: "#15803D",
  red: "#B91C1C",
  amber: "#B45309",
  band: "#F1F5F9",
};
const fmt = (n: number | null | undefined, d = 1) =>
  n === null || n === undefined || !Number.isFinite(n) ? "—" : n.toLocaleString("fr-FR", { maximumFractionDigits: d, minimumFractionDigits: d });
const dt = (v: unknown) => new Date(v as string).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const dur = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

function h1(doc: Doc, text: string) {
  if (doc.y > 690) doc.addPage();
  doc.moveDown(0.8).font("bold").fontSize(14).fillColor(C.ink).text(text, 50);
  doc
    .moveTo(50, doc.y + 2)
    .lineTo(545, doc.y + 2)
    .strokeColor(C.line)
    .lineWidth(1)
    .stroke();
  doc.moveDown(0.6).font("regular").fontSize(10).fillColor(C.ink);
}
function para(doc: Doc, text: string, color = C.ink) {
  doc.font("regular").fontSize(10).fillColor(color).text(text, 50, doc.y, { width: 495 });
  doc.fillColor(C.ink);
}

function table(doc: Doc, cols: { h: string; w: number }[], rows: string[][]) {
  const x0 = 50,
    rowH = 16;
  const drawRow = (cells: string[], y: number, shade: boolean) => {
    if (shade) doc.rect(x0, y, 495, rowH).fill(C.band);
    let x = x0;
    doc.fillColor(C.ink).font("regular").fontSize(8);
    cells.forEach((v, k) => {
      doc.text(v, x + 4, y + 4, { width: cols[k]!.w - 8, height: rowH - 4, lineBreak: false, ellipsis: true });
      x += cols[k]!.w;
    });
  };
  let y = doc.y;
  const head = (yy: number) => {
    doc.rect(x0, yy, 495, rowH).fill(C.ink);
    let x = x0;
    doc.font("bold").fontSize(8).fillColor("#FFFFFF");
    for (const c of cols) {
      doc.text(c.h, x + 4, yy + 4, { width: c.w - 8, lineBreak: false });
      x += c.w;
    }
  };
  head(y);
  y += rowH;
  rows.forEach((r, k) => {
    if (y > 770) {
      doc.addPage();
      y = 50;
      head(y);
      y += rowH;
    }
    drawRow(r, y, k % 2 === 1);
    y += rowH;
  });
  doc.y = y + 6;
  doc.x = 50;
}

interface Series {
  pts: [number, number][];
  color: string;
  label?: string;
  mode: "line" | "dots" | "bars";
}
function chart(doc: Doc, title: string, series: Series[], o: { xTime?: boolean; h?: number; xLabels?: string[] } = {}) {
  const h = o.h ?? 150,
    w = 495,
    x0 = 50;
  if (doc.y + h + 40 > 800) doc.addPage();
  doc.font("bold").fontSize(9).fillColor(C.ink).text(title, x0, doc.y);
  const top = doc.y + 4,
    pl = 42,
    pb = 18,
    pw = w - pl - 6,
    ph = h - pb;
  const all = series.flatMap((s) => s.pts);
  if (!all.length) {
    doc
      .font("regular")
      .fontSize(9)
      .fillColor(C.mute)
      .text("—", x0 + pl, top + ph / 2);
    doc.y = top + h + 8;
    return;
  }
  let xmin = Math.min(...all.map((p) => p[0])),
    xmax = Math.max(...all.map((p) => p[0]));
  const ymin = 0,
    ymax = Math.max(...all.map((p) => p[1])) * 1.08 || 1;
  if (xmax === xmin) {
    xmax += 1;
    xmin -= 1;
  }
  if (series[0]!.mode === "bars") {
    xmin -= 0.6;
    xmax += 0.6;
  }
  const sx = (x: number) => x0 + pl + ((x - xmin) / (xmax - xmin)) * pw,
    sy = (y: number) => top + ph - ((y - ymin) / (ymax - ymin)) * ph;
  doc.lineWidth(0.5).strokeColor(C.line).font("regular").fontSize(7).fillColor(C.mute);
  for (let k = 0; k <= 4; k++) {
    const yv = ymin + ((ymax - ymin) * k) / 4,
      yy = sy(yv);
    doc
      .moveTo(x0 + pl, yy)
      .lineTo(x0 + pl + pw, yy)
      .stroke();
    doc.text(fmt(yv, ymax < 10 ? 1 : 0), x0, yy - 3, { width: pl - 4, align: "right" });
  }
  if (o.xLabels) o.xLabels.forEach((l, k) => doc.text(l, sx(k) - 20, top + ph + 4, { width: 40, align: "center" }));
  else
    for (let k = 0; k <= 5; k++) {
      const xv = xmin + ((xmax - xmin) * k) / 5;
      doc.text(o.xTime ? new Date(xv).toISOString().slice(5, 16).replace("T", " ") : fmt(xv, 0), sx(xv) - 30, top + ph + 4, { width: 60, align: "center" });
    }
  for (const s of series) {
    doc.strokeColor(s.color).fillColor(s.color);
    if (s.mode === "line") {
      doc.lineWidth(1.2);
      s.pts.forEach((p, k) => (k ? doc.lineTo(sx(p[0]), sy(p[1])) : doc.moveTo(sx(p[0]), sy(p[1]))));
      doc.stroke();
    } else if (s.mode === "dots") s.pts.forEach((p) => doc.circle(sx(p[0]), sy(p[1]), 1.1).fill());
    else {
      const bw = Math.min(28, (pw / s.pts.length) * 0.7);
      s.pts.forEach((p) => doc.rect(sx(p[0]) - bw / 2, sy(p[1]), bw, sy(0) - sy(p[1])).fill());
    }
  }
  let lx = x0 + pl + 6;
  for (const s of series.filter((s) => s.label)) {
    doc.rect(lx, top + 3, 8, 3).fill(s.color);
    doc
      .fillColor(C.ink)
      .fontSize(7)
      .text(s.label!, lx + 11, top, { lineBreak: false });
    lx += 70;
  }
  doc.y = top + h + 10;
  doc.x = 50;
  doc.fillColor(C.ink);
}

export async function generateReport(db: Db, dataDir: string, input: ReportInput) {
  const L = T[input.lang];
  const a = [input.deviceId, input.from, input.to] as const;
  const th = await getThresholds(db);
  const spanH = (input.to.getTime() - input.from.getTime()) / 3600_000;
  const bucket = spanH <= 6 ? "1 minute" : spanH <= 72 ? "10 minutes" : "1 hour";
  const q = (sql: string, args: readonly unknown[] = a) => db.query(sql, args as unknown[]).then((r) => r.rows);
  const [dev, sum, energy, curve, scatter, daily, classes, alerts, crit, model, fc, rejected, sysInc, covered] = await Promise.all([
    q("SELECT * FROM devices WHERE id = $1", [input.deviceId]),
    q("SELECT count(*)::int n, avg(efficiency) eff, avg(pr) pr, max(t) tmax FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3"),
    q(
      `SELECT COALESCE(sum(p * LEAST(dt, 60)) / 3600, 0) wh FROM (SELECT p, EXTRACT(EPOCH FROM ts - lag(ts) OVER (ORDER BY ts)) dt FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3) x WHERE dt IS NOT NULL`,
    ),
    q(
      `SELECT date_bin('${bucket}', t.ts, TIMESTAMPTZ '2000-01-01') ts, avg(t.p) p, avg(pr.p_pred) p_pred FROM telemetry t LEFT JOIN predictions pr USING (device_id, ts) WHERE t.device_id = $1 AND t.ts BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 1`,
    ),
    q("SELECT g, p, t, efficiency FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3 AND g >= 50 ORDER BY md5(ts::text) LIMIT 700"),
    q(
      `SELECT day, to_char(day, 'MM-DD') AS label, COALESCE(sum(p * LEAST(dt, 60)) / 3600, 0) wh FROM (SELECT date_trunc('day', ts AT TIME ZONE 'UTC') AS day, p, EXTRACT(EPOCH FROM ts - lag(ts) OVER (ORDER BY ts)) dt FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3) x WHERE dt IS NOT NULL GROUP BY 1 ORDER BY 1`,
    ),
    q(
      "SELECT p.class, count(*)::int n FROM predictions p JOIN telemetry t USING (device_id, ts) WHERE p.device_id = $1 AND p.ts BETWEEN $2 AND $3 AND p.status = 'ok' AND t.g >= 50 GROUP BY 1 ORDER BY 2 DESC",
    ),
    q("SELECT * FROM alerts WHERE device_id = $1 AND opened_at BETWEEN $2 AND $3 ORDER BY opened_at"),
    q(
      "SELECT id, ts, level, event_code, phase, message, correlation_id, alert_id, context FROM audit_logs WHERE (device_id = $1 OR device_id IS NULL) AND ts BETWEEN $2 AND $3 AND level IN ('error','fatal') ORDER BY id",
    ),
    // Regression quality on normal operation only: during faults the gap is the signal, not a model error.
    q(`WITH s AS (SELECT t.p, p.p_pred, p.model_version FROM predictions p JOIN telemetry t USING (device_id, ts)
                WHERE p.device_id = $1 AND p.ts BETWEEN $2 AND $3 AND p.status = 'ok' AND p.class = 'normal' AND t.g >= 50)
       SELECT count(*)::int n, avg(abs(p - p_pred)) mae, avg(abs(p - p_pred) / NULLIF(p, 0)) FILTER (WHERE p > 5) mape,
              1 - sum((p - p_pred)^2) / NULLIF(sum((p - (SELECT avg(p) FROM s))^2), 0) r2, max(model_version) version FROM s`),
    q(`WITH f AS (SELECT DISTINCT ON (target_ts) target_ts, p_forecast FROM forecasts WHERE device_id = $1 AND target_ts BETWEEN $2 AND $3 AND made_at <= target_ts - INTERVAL '1 hour' ORDER BY target_ts, made_at DESC),
            act AS (SELECT date_bin('1 hour', ts, TIMESTAMPTZ '2000-01-01') ts, avg(p) p FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3 GROUP BY 1)
       SELECT f.target_ts ts, f.p_forecast, act.p FROM f JOIN act ON act.ts = f.target_ts ORDER BY 1`),
    q("SELECT reason, count(*)::int n FROM rejected_messages WHERE topic LIKE '%/' || $1 || '/%' AND ts BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC"),
    q("SELECT ts, event_code, phase, message FROM audit_logs WHERE category = 'system' AND ts BETWEEN $1 AND $2 ORDER BY id LIMIT 40", [input.from, input.to]),
    q(
      `WITH d AS (SELECT EXTRACT(EPOCH FROM ts - lag(ts) OVER (ORDER BY ts))::float8 dt FROM telemetry WHERE device_id = $1 AND ts BETWEEN $2 AND $3),
            lim AS (SELECT GREATEST($4::float8, 2 * COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY dt), 0)) l FROM d WHERE dt IS NOT NULL)
       SELECT COALESCE(sum(LEAST(dt, (SELECT l FROM lim))), 0) s FROM d WHERE dt IS NOT NULL`,
      [...a, th.offline_after_s],
    ),
  ]);
  const availability = Math.min(1, covered[0].s / ((input.to.getTime() - input.from.getTime()) / 1000));
  const faultAlerts = alerts.filter((x) => String(x.type).startsWith("PV_") || x.type === "RESIDUAL_ANOMALY" || x.type === "SUDDEN_POWER_DROP");
  const litTotal = classes.reduce((s, c) => s + c.n, 0);

  const dir = path.join(dataDir, "reports");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `report-${input.deviceId}-${Date.now()}.pdf`);
  const doc = new PDFDocument({ size: "A4", margin: 50, bufferPages: true, info: { Title: L.title, Author: "PV Monitor" } });
  doc.registerFont("regular", FONTS.regular);
  doc.registerFont("bold", FONTS.bold);
  doc.font("regular");
  const out = createWriteStream(file);
  doc.pipe(out);

  // 1. Cover
  doc.rect(0, 0, 595, 250).fill(C.ink);
  doc.rect(50, 150, 60, 5).fill("#F2B705");
  doc.fillColor("#FFFFFF").font("bold").fontSize(24).text(L.title, 50, 80, { width: 495 });
  doc.font("regular").fontSize(11).fillColor("#CBD5E1").text("PV Monitor", 50, 170);
  doc.fillColor(C.ink).fontSize(11);
  let y = 290;
  for (const [k, v] of [
    [L.site, dev[0]?.site_id ?? "—"],
    [L.device, input.deviceId],
    [L.period, `${dt(input.from)}  →  ${dt(input.to)}`],
    [L.generated, `${dt(new Date())} ${L.by} ${input.by}`],
  ] as const) {
    doc.font("bold").text(k, 50, y, { width: 120 });
    doc.font("regular").text(String(v), 180, y, { width: 365 });
    y += 22;
  }

  // 2. Summary
  doc.addPage();
  h1(doc, L.summary);
  table(
    doc,
    [
      { h: "", w: 300 },
      { h: "", w: 195 },
    ],
    [
      [L.energy, `${fmt(energy[0].wh / 1000, 3)} kWh`],
      [L.eff, sum[0].eff === null ? "—" : `${fmt(sum[0].eff * 100)} %`],
      [L.pr, fmt(sum[0].pr, 2)],
      [L.avail, `${fmt(availability * 100)} %`],
      [L.anomalies, String(faultAlerts.length)],
      [L.critical, String(crit.length)],
    ],
  );
  if (!sum[0].n) para(doc, L.noData, C.red);

  // 3. Charts
  h1(doc, L.charts);
  chart(
    doc,
    L.power,
    [
      { pts: curve.map((r) => [new Date(r.ts).getTime(), r.p]), color: C.blue, label: L.measured, mode: "line" },
      { pts: curve.filter((r) => r.p_pred !== null).map((r) => [new Date(r.ts).getTime(), r.p_pred]), color: C.orange, label: L.predicted, mode: "line" },
    ],
    { xTime: true },
  );
  chart(doc, L.gp, [{ pts: scatter.map((r) => [r.g, r.p]), color: C.blue, mode: "dots" }]);
  chart(doc, L.te, [{ pts: scatter.filter((r) => r.efficiency !== null).map((r) => [r.t, r.efficiency * 100]), color: C.green, mode: "dots" }]);
  chart(doc, L.daily, [{ pts: daily.map((r, k) => [k, r.wh]), color: C.blue, mode: "bars" }], {
    xLabels: daily.map((r, k) => (daily.length <= 12 || k % Math.ceil(daily.length / 10) === 0 ? String(r.label) : "")),
  });

  // 4. Faults
  h1(doc, L.faults);
  if (faultAlerts.length)
    table(
      doc,
      [
        { h: L.type, w: 190 },
        { h: L.start, w: 135 },
        { h: L.duration, w: 80 },
        { h: L.loss, w: 90 },
      ],
      faultAlerts.map((x) => {
        const end = x.resolved_at ? new Date(x.resolved_at) : input.to,
          s = (end.getTime() - new Date(x.opened_at).getTime()) / 1000;
        // Energy lost = sum of (predicted - measured) while the alert was open, when predictions exist.
        const lossWh = curve
          .filter((r) => r.p_pred !== null && new Date(r.ts) >= new Date(x.opened_at) && new Date(r.ts) <= end)
          .reduce((acc, r) => acc + (Math.max(0, r.p_pred - r.p) * (bucket === "1 minute" ? 60 : bucket === "10 minutes" ? 600 : 3600)) / 3600, 0);
        return [String(x.type), dt(x.opened_at), x.resolved_at ? dur(s) : `${dur(s)} (${L.ongoing})`, `${fmt(lossWh, 2)} Wh`];
      }),
    );
  else para(doc, L.none, C.mute);
  doc.moveDown(0.5).font("bold").fontSize(9).text(L.classDist, 50);
  doc.moveDown(0.3);
  const colors: Record<string, string> = { normal: C.green, dust: C.amber, partial_shading: C.orange, short_circuit: C.red };
  for (const c of classes) {
    const yy = doc.y,
      w = (c.n / Math.max(1, litTotal)) * 300;
    doc
      .font("regular")
      .fontSize(8)
      .fillColor(C.ink)
      .text(String(c.class), 50, yy + 1, { width: 95 });
    doc.rect(150, yy, Math.max(1, w), 9).fill(colors[c.class] ?? C.mute);
    doc.fillColor(C.ink).text(`${fmt((c.n / litTotal) * 100)} %  (${c.n})`, 150 + w + 6, yy + 1);
    doc.y = yy + 14;
  }
  if (!classes.length) para(doc, L.none, C.mute);

  // 5. Critical events log, grouped by incident (correlation id)
  h1(doc, L.log);
  if (crit.length) {
    const ackBy = new Map(alerts.map((x) => [x.id, x.ack_by ?? (x.resolved_by === "system" ? "system" : x.resolved_by) ?? "—"]));
    const groups = new Map<string, number>();
    table(
      doc,
      [
        { h: L.incident, w: 45 },
        { h: L.time, w: 115 },
        { h: L.code, w: 150 },
        { h: L.sev, w: 50 },
        { h: L.duration, w: 55 },
        { h: L.ack, w: 80 },
      ],
      crit.map((r) => {
        if (!groups.has(r.correlation_id)) groups.set(r.correlation_id, groups.size + 1);
        return [
          `#${groups.get(r.correlation_id)}`,
          dt(r.ts),
          `${r.event_code}${r.phase === "single" ? "" : " · " + r.phase}`,
          String(r.level),
          r.context?.duration_s !== undefined ? dur(r.context.duration_s) : "—",
          r.alert_id ? String(ackBy.get(r.alert_id) ?? "—") : "—",
        ];
      }),
    );
  } else para(doc, L.none, C.mute);

  // 6. Model
  h1(doc, L.model);
  para(doc, L.modelTxt, C.mute);
  doc.moveDown(0.3);
  table(
    doc,
    [
      { h: "", w: 300 },
      { h: "", w: 195 },
    ],
    [
      ["R²", fmt(model[0].r2, 3)],
      ["MAE", `${fmt(model[0].mae, 2)} W`],
      ["MAPE", model[0].mape === null ? "—" : `${fmt(model[0].mape * 100)} %`],
      ["n", String(model[0].n)],
      [L.version, model[0].version ?? "—"],
    ],
  );
  para(doc, L.noLabels, C.mute);

  // 7. Forecast vs actual
  h1(doc, L.forecast);
  if (fc.length >= 2) {
    const mape = fc.filter((r) => r.p > 5).reduce((s, r, _k, arr) => s + Math.abs(r.p - r.p_forecast) / r.p / arr.length, 0);
    chart(
      doc,
      `${fc.length} ${L.fcTxt} — MAPE ${fmt(mape * 100)} %`,
      [
        { pts: fc.map((r) => [new Date(r.ts).getTime(), r.p]), color: C.blue, label: L.measured, mode: "line" },
        { pts: fc.map((r) => [new Date(r.ts).getTime(), r.p_forecast]), color: C.orange, label: L.predicted, mode: "line" },
      ],
      { xTime: true, h: 130 },
    );
  } else para(doc, L.noForecast, C.mute);

  // 8. Recommendations (rules)
  h1(doc, L.reco);
  const share = (c: string) => (classes.find((x) => x.class === c)?.n ?? 0) / Math.max(1, litTotal);
  const fr = input.lang === "fr";
  const reco: string[] = [];
  if (crit.some((r) => r.event_code === "PV_SHORT_CIRCUIT_DETECTED"))
    reco.push(
      fr
        ? "Court-circuit détecté : couper le panneau et inspecter le câblage et la boîte de jonction avant remise en service."
        : "Short circuit detected: isolate the panel and inspect wiring and junction box before restart.",
    );
  if (share("dust") > 0.2)
    reco.push(
      fr
        ? `Encrassement prédit sur ${fmt(share("dust") * 100, 0)} % des échantillons éclairés : nettoyage recommandé.`
        : `Soiling predicted on ${fmt(share("dust") * 100, 0)} % of lit samples: cleaning recommended.`,
    );
  if (share("partial_shading") > 0.1)
    reco.push(
      fr
        ? `Ombrage partiel prédit sur ${fmt(share("partial_shading") * 100, 0)} % des échantillons éclairés : vérifier les obstacles (végétation, bâtiments).`
        : `Partial shading predicted on ${fmt(share("partial_shading") * 100, 0)} % of lit samples: check for obstacles.`,
    );
  if (sum[0].tmax !== null && sum[0].tmax > th.t_max)
    reco.push(
      fr
        ? `Température maximale ${fmt(sum[0].tmax)} °C au-dessus du seuil (${th.t_max} °C) : vérifier la ventilation arrière.`
        : `Peak temperature ${fmt(sum[0].tmax)} °C above threshold (${th.t_max} °C): check rear ventilation.`,
    );
  if (sum[0].n && availability < 0.95)
    reco.push(
      fr
        ? `Disponibilité des données de ${fmt(availability * 100)} % : vérifier l'alimentation et le Wi-Fi de l'ESP32.`
        : `Data availability ${fmt(availability * 100)} %: check ESP32 power and Wi-Fi.`,
    );
  if (sum[0].pr !== null && sum[0].pr < 0.75)
    reco.push(
      fr
        ? `Indice de performance moyen de ${fmt(sum[0].pr, 2)} (inférieur à 0,75) : contrôler le panneau et l'étalonnage des capteurs.`
        : `Average performance ratio ${fmt(sum[0].pr, 2)} (below 0.75): check the panel and sensor calibration.`,
    );
  if (sysInc.some((r) => r.event_code === "ML_UNAVAILABLE"))
    reco.push(
      fr
        ? "Le service ML a été indisponible : des prédictions manquent sur la période."
        : "The ML service was unavailable: predictions are missing in the period.",
    );
  if (reco.length) reco.forEach((r) => para(doc, "• " + r));
  else para(doc, L.noReco, C.mute);

  // 9. Appendix
  h1(doc, L.appendix);
  doc.font("bold").fontSize(9).text(L.thresholds, 50);
  doc.moveDown(0.2);
  table(
    doc,
    [
      { h: "", w: 300 },
      { h: "", w: 195 },
    ],
    Object.entries(th).map(([k, v]) => [k, String(v)]),
  );
  doc.font("bold").fontSize(9).text(L.quality, 50);
  doc.moveDown(0.2);
  table(
    doc,
    [
      { h: "", w: 300 },
      { h: "", w: 195 },
    ],
    [
      [L.missing, `${fmt((1 - availability) * 100)} %`],
      [L.rejected, rejected.length ? rejected.map((r) => `${r.reason}: ${r.n}`).join(", ") : "0"],
    ],
  );
  doc.font("bold").fontSize(9).text(L.sysInc, 50);
  doc.moveDown(0.2);
  if (sysInc.length)
    table(
      doc,
      [
        { h: L.time, w: 125 },
        { h: L.code, w: 150 },
        { h: "", w: 220 },
      ],
      sysInc.map((r) => [dt(r.ts), `${r.event_code}${r.phase === "single" ? "" : " · " + r.phase}`, String(r.message)]),
    );
  else para(doc, L.none, C.mute);

  const range = doc.bufferedPageRange();
  for (let k = 1; k < range.count; k++) {
    doc.switchToPage(k);
    doc.page.margins.bottom = 0;
    doc
      .font("regular")
      .fontSize(8)
      .fillColor(C.mute)
      .text(`PV Monitor · ${input.deviceId} · ${L.page} ${k + 1}/${range.count}`, 50, 810, { width: 495, align: "center", lineBreak: false });
  }
  doc.end();
  await new Promise<void>((res, rej) => {
    out.on("finish", () => res());
    out.on("error", rej);
  });
  const size = statSync(file).size;
  return (
    await db.query(
      "INSERT INTO reports (device_id, kind, lang, period_from, period_to, path, size_bytes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
      [input.deviceId, input.kind, input.lang, input.from, input.to, file, size, input.by],
    )
  ).rows[0] as { id: number; path: string; size_bytes: number };
}
