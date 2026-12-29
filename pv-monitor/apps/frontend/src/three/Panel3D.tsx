import { Component, Fragment, lazy, Suspense, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Camera, History, RotateCw, X } from "lucide-react";
import type { PanelState } from "@pv/shared";
import type { Preset, SceneData, SceneHandle, Selection } from "./PanelScene";
import { Badge, Button, Skeleton } from "../components/ui";
import { STATE_META } from "../lib/status";
import { useT } from "../lib/i18n";
import { num } from "../lib/format";
import { Panel2D } from "./Panel2D";

const PanelScene = lazy(() => import("./PanelScene")); // three.js stays out of the main bundle

function hasWebGL() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}
class SceneBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function Panel3D({
  data,
  replayLabel,
  onStopReplay,
  height = 460,
}: {
  data: SceneData;
  replayLabel?: string | null;
  onStopReplay?: () => void;
  height?: number;
}) {
  const t = useT();
  const scene = useRef<SceneHandle>(null);
  const labelLayer = useRef<HTMLDivElement>(null);
  const reduced = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  const [autoRotate, setAutoRotate] = useState(false);
  const [selected, setSelected] = useState<Selection>(null);
  const webgl = useMemo(hasWebGL, []);
  const meta = STATE_META[data.state];
  const aria = `${t("state")} : ${t(meta.label)}. ${t("voltage")} ${num(data.v)} V, ${t("current")} ${num(data.i, 2)} A, ${t("power")} ${num(data.p)} W, ${t("temperature")} ${num(data.t)} °C.`;
  const fallback = <Panel2D state={data.state} lossPct={data.lossPct} ariaLabel={aria} />;

  return (
    <div className="relative overflow-hidden rounded-lg border border-border bg-bg" style={{ height }}>
      {webgl ? (
        <SceneBoundary fallback={fallback}>
          <Suspense fallback={<Skeleton className="h-full w-full rounded-none" />}>
            <PanelScene
              ref={scene}
              data={data}
              autoRotate={autoRotate}
              selected={selected}
              onSelect={setSelected}
              fmt={num}
              ariaLabel={aria}
              labelLayer={labelLayer}
            />
          </Suspense>
        </SceneBoundary>
      ) : (
        fallback
      )}
      <div ref={labelLayer} className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden />

      <div className="pointer-events-none absolute inset-x-3 top-3 flex items-start justify-between gap-2">
        <span className="pointer-events-auto rounded-full bg-card shadow-md">
          <Badge tone={meta.tone} icon={meta.icon} className="text-sm">
            {t(meta.label)}
          </Badge>
        </span>
        {replayLabel && (
          <div className="pointer-events-auto flex items-center gap-2 rounded-md border border-info/40 bg-card px-2 py-1 shadow-md text-xs font-semibold text-info">
            <History className="h-3.5 w-3.5" aria-hidden />
            {t("replaying")} · <span className="num">{replayLabel}</span>
            {onStopReplay && (
              <button onClick={onStopReplay} aria-label={t("stopReplay")} className="rounded p-0.5 hover:bg-muted">
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            )}
          </div>
        )}
      </div>

      {webgl && (
        <div className="absolute bottom-3 left-3 flex flex-wrap gap-1.5" role="toolbar" aria-label="Caméra">
          {(["front", "side", "top"] as Preset[]).map((p) => (
            <Button key={p} size="sm" variant="secondary" className="bg-card/90" onClick={() => scene.current?.goTo(p)}>
              <Camera className="h-3.5 w-3.5" aria-hidden />
              {t(p)}
            </Button>
          ))}
          {!reduced && (
            <Button size="sm" variant="secondary" className="bg-card/90" aria-pressed={autoRotate} onClick={() => setAutoRotate((v) => !v)}>
              <RotateCw className="h-3.5 w-3.5" aria-hidden />
              {t("autoRotate")}
              {autoRotate ? " ✓" : ""}
            </Button>
          )}
        </div>
      )}

      {selected && <SelectionPanel selected={selected} data={data} onClose={() => setSelected(null)} />}
    </div>
  );
}

function SelectionPanel({ selected, data, onClose }: { selected: NonNullable<Selection>; data: SceneData; onClose: () => void }) {
  const t = useT();
  const shadedString = data.state === "partial_shading" && selected.kind === "string" && selected.index === 0;
  const rows: [string, string][] =
    selected.kind === "junction"
      ? [
          ["Composant", "Boîte de jonction (3 diodes bypass)"],
          [t("voltage"), `${num(data.v)} V`],
          [t("current"), `${num(data.i, 2)} A`],
          [t("state"), t(STATE_META[data.state].label)],
          ["Diagnostic", data.state === "short_circuit" ? "Tension effondrée : court-circuit probable en aval" : "Aucune anomalie électrique"],
        ]
      : [
          ["Composant", `Chaîne ${selected.index + 1} / 3 (20 cellules, 1 diode bypass)`],
          ["Cellules", `colonnes ${selected.index * 2 + 1}–${selected.index * 2 + 2}`],
          ["Contribution estimée", `${num(data.p / 3)} W`],
          ["Ombrage", shadedString ? "Oui : diode bypass probablement passante" : "Non détecté"],
        ];
  return (
    <aside className="absolute right-3 top-12 w-72 rounded-lg border border-border bg-card/95 p-3 shadow-xl" aria-label="Détail du composant">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Box className="h-4 w-4 text-info" aria-hidden />
          {selected.kind === "junction" ? "Boîte de jonction" : `Chaîne ${selected.index + 1}`}
        </h3>
        <button onClick={onClose} aria-label="Fermer" className="rounded p-1 text-fg-muted hover:bg-muted hover:text-fg">
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <dt className="text-fg-muted">{k}</dt>
            <dd className="num text-fg">{v}</dd>
          </Fragment>
        ))}
      </dl>
    </aside>
  );
}

export function sceneDataFrom(
  state: PanelState,
  tel: { v: number; i: number; g: number; t: number; p: number } | null | undefined,
  pPred: number | null | undefined,
): SceneData {
  const p = tel?.p ?? 0;
  const lossPct = pPred && pPred > 1 ? Math.max(0, (1 - p / pPred) * 100) : 0;
  return { state, v: tel?.v ?? 0, i: tel?.i ?? 0, g: tel?.g ?? 0, t: tel?.t ?? 0, p, lossPct };
}
