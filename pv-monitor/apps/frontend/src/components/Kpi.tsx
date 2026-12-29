import { useEffect, useRef, useState } from "react";
import { clsx } from "clsx";
import { num } from "../lib/format";

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Number that tweens to its new value (skipped under reduced motion) and pulses subtly on new data. */
function useTween(target: number | null, ms = 400) {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    if (target === null || from.current === null || reduced()) {
      from.current = target;
      setV(target);
      return;
    }
    const a = from.current,
      t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms),
        e = 1 - (1 - k) ** 3;
      setV(a + (target - a) * e);
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      from.current = target;
    };
  }, [target, ms]);
  return v;
}

export function Kpi({
  label,
  value,
  unit,
  digits = 1,
  hint,
  tick,
}: {
  label: string;
  value: number | null | undefined;
  unit: string;
  digits?: number;
  hint?: string;
  tick?: number;
}) {
  const v = useTween(value ?? null);
  return (
    <div key={tick} className={clsx("flex min-w-0 flex-col gap-0.5 rounded-lg border border-border bg-card px-3 py-2.5", tick !== undefined && "pulse-new")}>
      <span className="truncate text-xs font-medium text-fg-muted">{label}</span>
      <span className="num truncate text-[22px] font-semibold leading-tight text-fg" aria-live="off">
        {num(v, digits)}
        <span className="ml-1 text-xs font-normal text-fg-muted">{unit}</span>
      </span>
      {hint && <span className="truncate text-xs text-fg-muted">{hint}</span>}
    </div>
  );
}
