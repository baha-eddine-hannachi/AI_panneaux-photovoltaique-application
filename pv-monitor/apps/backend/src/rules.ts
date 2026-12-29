import type { EventCode, PredictionRow, Thresholds } from "@pv/shared";

export interface RuleSample {
  ts: number;
  v: number;
  i: number;
  g: number;
  t: number;
  p: number;
}
export interface Finding {
  code: EventCode;
  active: boolean;
  detail?: Record<string, unknown>;
  onsetSamples?: number;
  clearSamples?: number;
}

const CLASS_EVENT = { short_circuit: "PV_SHORT_CIRCUIT_DETECTED", partial_shading: "PV_PARTIAL_SHADING_DETECTED", dust: "PV_DUST_DETECTED" } as const;

/** Residual relative to predicted power, with a floor on the denominator (5 % of nominal) so dawn/dusk do not explode. */
export function residuals(p: number, pPred: number, pNominal: number) {
  const residual = p - pPred;
  return { residual, residual_rel: residual / Math.max(pPred, 0.05 * pNominal) };
}

/** Pure rule evaluation for one sample: every condition is reported with its current active flag. */
export function evaluate(s: RuleSample, history: RuleSample[], pred: PredictionRow | null, th: Thresholds): Finding[] {
  const f: Finding[] = [
    { code: "OVER_VOLTAGE", active: s.v > th.v_max, detail: { v: s.v, limit: th.v_max }, clearSamples: 3 },
    { code: "OVER_CURRENT", active: s.i > th.i_max, detail: { i: s.i, limit: th.i_max }, clearSamples: 3 },
    { code: "OVER_TEMPERATURE", active: s.t > th.t_max, detail: { t: s.t, limit: th.t_max }, clearSamples: 3 },
    { code: "REVERSE_CURRENT", active: s.i < -0.1, detail: { i: s.i }, clearSamples: 3 },
  ];
  const last = history.slice(-th.stuck_samples);
  const stuck = last.length >= th.stuck_samples && s.g > 50 && last.every((h) => h.v === s.v && h.i === s.i && h.g === s.g && h.t === s.t);
  f.push({ code: "SENSOR_STUCK", active: stuck, detail: { samples: last.length, v: s.v, i: s.i, g: s.g, t: s.t } });

  if (pred && pred.status === "ok") {
    for (const [cls, code] of Object.entries(CLASS_EVENT) as [keyof typeof CLASS_EVENT, EventCode][]) {
      f.push({
        code,
        active: pred.class === cls,
        detail: { class: pred.class, confidence: pred.confidence, model_version: pred.model_version },
        onsetSamples: 2,
        clearSamples: 3,
      });
    }
    const lit = s.g >= 50;
    f.push({
      code: "RESIDUAL_ANOMALY",
      active: lit && pred.residual_rel !== null && Math.abs(pred.residual_rel) > th.residual_rel,
      detail: { p: s.p, p_pred: pred.p_pred, residual: pred.residual, residual_rel: pred.residual_rel, limit: th.residual_rel },
      onsetSamples: 2,
      clearSamples: 3,
    });
    f.push({
      code: "LOW_MODEL_CONFIDENCE",
      active: lit && pred.confidence !== null && pred.confidence < th.confidence_min,
      detail: { confidence: pred.confidence, limit: th.confidence_min, class: pred.class },
      onsetSamples: 3,
      clearSamples: 3,
    });
  }
  return f;
}

/** Sudden drop: power fell by more than X % within Y seconds while irradiance did not fall by half as much. */
export function suddenDrop(s: RuleSample, history: RuleSample[], th: Thresholds) {
  const win = history.filter((h) => s.ts - h.ts <= th.p_drop_window_s && s.ts - h.ts > 0);
  if (!win.length) return null;
  const ref = win.reduce((a, b) => (b.p > a.p ? b : a));
  if (ref.p < 0.1 * th.p_nominal_w) return null;
  const drop = ((ref.p - s.p) / ref.p) * 100;
  const gDrop = ref.g > 0 ? ((ref.g - s.g) / ref.g) * 100 : 0;
  return drop > th.p_drop_pct && gDrop < th.p_drop_pct / 2
    ? { drop_pct: drop, from_p: ref.p, to_p: s.p, g_drop_pct: gDrop, window_s: th.p_drop_window_s }
    : null;
}
