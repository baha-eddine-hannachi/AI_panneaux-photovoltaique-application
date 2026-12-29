import type { PanelState } from "@pv/shared";

const TINT: Record<PanelState, string> = {
  normal: "#22C55E",
  dust: "#F59E0B",
  partial_shading: "#F59E0B",
  short_circuit: "#EF4444",
  offline: "#64748B",
  unknown: "#64748B",
};

/** 2D fallback when WebGL is unavailable: same states, drawn as an SVG panel. */
export function Panel2D({ state, lossPct, ariaLabel }: { state: PanelState; lossPct: number; ariaLabel: string }) {
  const off = state === "offline" || state === "unknown";
  const cells = [];
  for (let r = 0; r < 10; r++)
    for (let c = 0; c < 6; c++) {
      const shaded = state === "partial_shading" && c <= 1 && r >= 3;
      cells.push(
        <rect key={`${r}-${c}`} x={14 + c * 34} y={14 + r * 34} width={31} height={31} rx={2} fill={off ? "#4B5563" : shaded ? "#05070D" : "#1B2E5E"} />,
      );
    }
  return (
    <svg viewBox="0 0 232 372" className="mx-auto h-full max-h-full" role="img" aria-label={ariaLabel}>
      <rect x="4" y="4" width="224" height="364" rx="6" fill="#E5E7EB" stroke={TINT[state]} strokeWidth={state === "normal" ? 3 : 6} />
      {cells}
      {state === "dust" && <rect x="10" y="10" width="212" height="352" fill="#967850" opacity={Math.min(0.6, 0.2 + lossPct / 60)} />}
      {state === "partial_shading" && <rect x="12" y="114" width="70" height="250" fill="none" stroke="#FBBF24" strokeWidth="3" strokeDasharray="6 4" />}
      {state === "short_circuit" && (
        <g>
          <circle cx="116" cy="40" r="16" fill="#EF4444" opacity="0.85" />
          <path d="M110 30 l10 0 -6 10 8 0 -14 16 4 -12 -7 0z" fill="#FDE68A" />
        </g>
      )}
    </svg>
  );
}
