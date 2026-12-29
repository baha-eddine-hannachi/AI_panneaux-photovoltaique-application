import { z } from "zod";
import { PV_CLASSES } from "@pv/shared";

const ClassRes = z.union([
  z.object({ class: z.enum(PV_CLASSES), confidence: z.number().min(0).max(1), model_version: z.string(), data_status: z.string().optional(), irradiance_source: z.string().optional() }),
  z.object({ status: z.literal("warming_up"), reason: z.string(), model_version: z.string(), data_status: z.string().optional(), irradiance_source: z.string().optional() }),
]);
const PowerRes = z.union([
  z.object({ p_pred: z.number().finite(), model_version: z.string(), data_status: z.string().optional(), irradiance_source: z.string().optional() }),
  z.object({ status: z.literal("warming_up"), reason: z.string(), model_version: z.string(), data_status: z.string().optional(), irradiance_source: z.string().optional() }),
]);
const ForecastRes = z.object({
  model_version: z.string(),
  points: z.array(z.object({ ts: z.number(), p: z.number(), p_low: z.number(), p_high: z.number() })),
});
export type Forecast = z.infer<typeof ForecastRes>;
const ModelInfoRes = z.object({
  service_version: z.string(), data_status: z.string(), window_s: z.number(), minimum_irradiance_w_m2: z.number(),
  classifier_classes: z.array(z.string()), classifier_features: z.array(z.string()), power_features: z.array(z.string()), forecast_horizons_h: z.array(z.number()),
});
export type ModelInfo = z.infer<typeof ModelInfoRes>;
export interface Sample {
  device_id: string;
  ts: string;
  v: number;
  i: number;
  g: number;
  t: number;
  p: number;
  history: Array<{ ts: string; v: number; i: number; g: number; t: number; p: number }>;
}
export type MlResult =
  { ok: true; class: (typeof PV_CLASSES)[number]; confidence: number; p_pred: number; model_version: string; irradiance_source: string } | { ok: false; reason: string; irradiance_source?: string };

export type BreakerState = "closed" | "open" | "half_open";

/** Minimal circuit breaker: opens after `threshold` consecutive failures, retries one call after `cooldownMs`. */
export class CircuitBreaker {
  state: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  constructor(
    private threshold = 5,
    private cooldownMs = 10_000,
    private onChange: (s: BreakerState) => void = () => {},
  ) {}
  canCall(now = Date.now()) {
    if (this.state === "open" && now - this.openedAt >= this.cooldownMs) this.set("half_open");
    return this.state !== "open";
  }
  success() {
    this.failures = 0;
    if (this.state !== "closed") this.set("closed");
  }
  failure(now = Date.now()) {
    this.failures++;
    if (this.state === "half_open" || this.failures >= this.threshold) {
      this.openedAt = now;
      if (this.state !== "open") this.set("open");
    }
  }
  private set(s: BreakerState) {
    this.state = s;
    this.onChange(s);
  }
}

export class MlClient {
  readonly breaker: CircuitBreaker;
  constructor(
    private baseUrl: string,
    private timeoutMs = 800,
    onBreaker: (s: BreakerState) => void = () => {},
    private fetchImpl: typeof fetch = fetch,
  ) {
    this.breaker = new CircuitBreaker(5, 10_000, onBreaker);
  }

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T>, retries = 1): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.fetchImpl(this.baseUrl + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`ML ${path} -> HTTP ${res.status}`);
        return schema.parse(await res.json());
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  /** Classification + expected power for one sample. Never throws: degrades to `{ok:false}`. */
  async predict(s: Sample): Promise<MlResult> {
    if (!this.breaker.canCall()) return { ok: false, reason: "circuit_open" };
    try {
      const [c, p] = await Promise.all([this.post("/predict/class", s, ClassRes), this.post("/predict/power", s, PowerRes)]);
      this.breaker.success();
      if ("status" in c) return { ok: false, reason: c.reason, irradiance_source: c.irradiance_source };
      if ("status" in p) return { ok: false, reason: p.reason, irradiance_source: p.irradiance_source };
      return { ok: true, class: c.class, confidence: c.confidence, p_pred: p.p_pred, model_version: c.model_version,
        irradiance_source: c.irradiance_source ?? p.irradiance_source ?? (s.g > 0 ? "sensor" : "unavailable") };
    } catch (e) {
      this.breaker.failure();
      return { ok: false, reason: e instanceof Error ? e.message : String(e), irradiance_source: s.g > 0 ? "sensor" : "unknown" };
    }
  }

  async info(): Promise<ModelInfo | null> {
    try {
      const res = await this.fetchImpl(this.baseUrl + "/model-info", { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) return null;
      return ModelInfoRes.parse(await res.json());
    } catch {
      return null;
    }
  }

  async forecast(deviceId: string, horizonH = 24, history?: Array<{ ts: string; p: number; g: number; t: number }>): Promise<Forecast | null> {
    if (!this.breaker.canCall()) return null;
    try {
      const f = await this.post("/forecast", { device_id: deviceId, horizon_h: horizonH, history: history ?? [] }, ForecastRes, 0);
      this.breaker.success();
      return f;
    } catch {
      this.breaker.failure();
      return null;
    }
  }
}
