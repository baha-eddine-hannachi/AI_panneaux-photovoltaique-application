import { describe, expect, it } from "vitest";
import { ConditionTracker, Cooldown } from "../src/conditions.js";
import { evaluate, residuals, suddenDrop } from "../src/rules.js";
import { CircuitBreaker } from "../src/ml.js";
import { redact } from "../src/audit.js";
import { DEFAULT_THRESHOLDS as th, derive } from "@pv/shared";

describe("ConditionTracker", () => {
  it("emits one onset, throttled reminders and one recovery for a 1 msg/s condition", () => {
    const t = new ConditionTracker(),
      phases: string[] = [];
    for (let s = 0; s < 700; s++) {
      const e = t.observe("d|OVER_TEMPERATURE", true, s * 1000, { reminderMs: 300_000 });
      if (e) phases.push(e.phase);
    }
    const end = t.observe("d|OVER_TEMPERATURE", false, 700_000, { reminderMs: 300_000 });
    expect(phases).toEqual(["onset", "reminder", "reminder"]);
    expect(end?.phase).toBe("recovered");
    expect(end?.durationMs).toBe(700_000);
    expect(t.observe("d|OVER_TEMPERATURE", false, 701_000, { reminderMs: 300_000 })).toBeNull();
  });
  it("debounces onset and recovery", () => {
    const t = new ConditionTracker(),
      o = { reminderMs: 1e9, onsetSamples: 2, clearSamples: 3 };
    expect(t.observe("k", true, 0, o)).toBeNull();
    expect(t.observe("k", false, 1, o)).toBeNull(); // a single blip never opens an incident
    expect(t.observe("k", true, 2, o)).toBeNull();
    expect(t.observe("k", true, 3, o)?.phase).toBe("onset");
    expect(t.observe("k", false, 4, o)).toBeNull();
    expect(t.observe("k", true, 5, o)).toBeNull(); // flapping does not close it
    expect([6, 7, 8].map((n) => t.observe("k", false, n, o)?.phase)).toEqual([undefined, undefined, "recovered"]);
  });
  it("cooldown lets one event through per window", () => {
    const c = new Cooldown();
    expect([c.ready("a", 0, 100), c.ready("a", 50, 100), c.ready("a", 150, 100)]).toEqual([true, false, true]);
  });
});

describe("rules", () => {
  const s = { ts: 100, v: 17, i: 6, g: 900, t: 45, p: 102 };
  const active = (f: ReturnType<typeof evaluate>) => f.filter((x) => x.active).map((x) => x.code);
  it("flags electrical limits", () => {
    expect(active(evaluate({ ...s, v: 31, i: 11, t: 80 }, [], null, th))).toEqual(["OVER_VOLTAGE", "OVER_CURRENT", "OVER_TEMPERATURE"]);
    expect(active(evaluate({ ...s, i: -0.5 }, [], null, th))).toEqual(["REVERSE_CURRENT"]);
    expect(active(evaluate(s, [], null, th))).toEqual([]);
  });
  it("flags a stuck sensor only in daylight", () => {
    const hist = Array.from({ length: 30 }, (_, k) => ({ ...s, ts: 70 + k }));
    expect(active(evaluate(s, hist, null, th))).toEqual(["SENSOR_STUCK"]);
    expect(
      active(
        evaluate(
          { ...s, g: 0 },
          hist.map((h) => ({ ...h, g: 0 })),
          null,
          th,
        ),
      ),
    ).toEqual([]);
  });
  it("maps predictions to fault events, residual anomaly and low confidence", () => {
    const pred = (o: object) =>
      ({
        device_id: "d",
        ts: "",
        class: "normal",
        confidence: 0.9,
        p_pred: 100,
        residual: 0,
        residual_rel: 0,
        model_version: "m",
        status: "ok",
        ...o,
      }) as never;
    expect(active(evaluate(s, [], pred({ class: "short_circuit" }), th))).toEqual(["PV_SHORT_CIRCUIT_DETECTED"]);
    expect(active(evaluate(s, [], pred({ residual_rel: -0.35 }), th))).toEqual(["RESIDUAL_ANOMALY"]);
    expect(active(evaluate(s, [], pred({ confidence: 0.4 }), th))).toEqual(["LOW_MODEL_CONFIDENCE"]);
    expect(active(evaluate({ ...s, g: 10 }, [], pred({ residual_rel: -0.9 }), th))).toEqual([]); // night: no residual alarm
    expect(active(evaluate(s, [], pred({ status: "unavailable", class: null }), th))).toEqual([]);
  });
  it("residual uses a floor on the denominator", () => {
    expect(residuals(1, 0.5, 120).residual_rel).toBeCloseTo(0.5 / 6);
    expect(residuals(80, 100, 120).residual_rel).toBeCloseTo(-0.2);
  });
  it("detects a sudden power drop but not a cloud", () => {
    const hist = [
      { ...s, ts: 95 },
      { ...s, ts: 98 },
    ];
    expect(suddenDrop({ ...s, p: 40 }, hist, th)?.drop_pct).toBeCloseTo(60.8, 0);
    expect(suddenDrop({ ...s, p: 40, g: 350 }, hist, th)).toBeNull(); // irradiance fell too: not a fault
    expect(suddenDrop({ ...s, p: 95 }, hist, th)).toBeNull();
  });
  it("derives power, efficiency and performance ratio", () => {
    const d = derive({ v: 18, i: 5, g: 800, t: 45 }, th);
    expect(d.p).toBe(90);
    expect(d.pr).toBeCloseTo(0.9375);
    expect(d.efficiency).toBeCloseTo(90 / (800 * 0.65));
    expect(derive({ v: 1, i: 0.1, g: 10, t: 20 }, th).efficiency).toBeNull();
  });
});

describe("CircuitBreaker", () => {
  it("opens after consecutive failures, half-opens after the cooldown, closes on success", () => {
    const states: string[] = [],
      b = new CircuitBreaker(3, 1000, (s) => states.push(s));
    for (let k = 0; k < 3; k++) b.failure(0);
    expect(b.canCall(500)).toBe(false);
    expect(b.canCall(1500)).toBe(true);
    b.failure(1500);
    expect(b.canCall(1600)).toBe(false);
    expect(b.canCall(2600)).toBe(true);
    b.success();
    expect(states).toEqual(["open", "half_open", "open", "half_open", "closed"]);
  });
});

describe("redaction", () => {
  it("removes secrets from audit context", () => {
    expect(redact({ user: "a", password: "x", nested: { refresh_token: "y", ok: 1 }, list: [{ Authorization: "z" }] })).toEqual({
      user: "a",
      password: "[redacted]",
      nested: { refresh_token: "[redacted]", ok: 1 },
      list: [{ Authorization: "[redacted]" }],
    });
  });
});
