import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Download, Pause, Play, RotateCcw, Search } from "lucide-react";
import { CATEGORIES, EVENT_CODES, LEVELS, type AuditRecord, type PanelState, type PvClass } from "@pv/shared";
import { api, download, qs } from "../lib/api";
import { useAuth, useUi } from "../lib/store";
import { useDevices } from "../lib/hooks";
import { useT } from "../lib/i18n";
import { dateTime, duration, num, time } from "../lib/format";
import { LEVEL_META } from "../lib/status";
import { Badge, Button, Card, Drawer, Empty, ErrorBox, Field, Input, Json, Segmented, Select, Skeleton } from "../components/ui";
import { Chart, baseOption, css } from "../components/Chart";
import { Panel3D, sceneDataFrom } from "../three/Panel3D";

interface Page {
  items: AuditRecord[];
  next_cursor: number | null;
}
interface Detail extends AuditRecord {
  telemetry_window: { ts: string; v: number; i: number; g: number; t: number; p: number }[];
  prediction_window: { ts: string; class: PvClass | null; confidence: number | null; p_pred: number | null; residual_rel: number | null; status: string }[];
  alert: { id: number; type: string; status: string } | null;
  related: AuditRecord[];
}
interface Incident {
  correlation_id: string;
  event_code: string;
  device_id: string | null;
  alert_id: number | null;
  started_at: string;
  recovered_at: string | null;
  reminders: number;
  level: AuditRecord["level"];
  message: string;
  first_id: number;
}

const ROW_H = 44;
export default function LogsPage() {
  const t = useT();
  const isAdmin = useAuth((s) => s.user?.role === "admin");
  const { data: devices } = useDevices();
  const [f, setF] = useState({ level: "", category: "", deviceId: "", from: "", to: "", search: "" });
  const [search, setSearch] = useState("");
  const [tail, setTail] = useState(true);
  const [view, setView] = useState<"events" | "incidents">("events");
  const [openId, setOpenId] = useState<number | null>(null);
  useEffect(() => {
    const h = setTimeout(() => setF((x) => ({ ...x, search })), 300);
    return () => clearTimeout(h);
  }, [search]);
  const params = {
    level: f.level,
    category: f.category,
    deviceId: f.deviceId,
    search: f.search,
    from: f.from ? new Date(f.from).toISOString() : "",
    to: f.to ? new Date(f.to).toISOString() : "",
  };

  const q = useInfiniteQuery({
    queryKey: ["logs", params],
    initialPageParam: 0 as number,
    queryFn: ({ pageParam }) => api<Page>(`/logs${qs({ ...params, limit: 100, cursor: pageParam || undefined })}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    refetchInterval: tail && view === "events" && !params.to ? 3000 : false,
  });
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const incidents = useQuery({
    queryKey: ["incidents", f.deviceId],
    enabled: view === "incidents",
    queryFn: () => api<Incident[]>(`/logs/incidents${qs({ deviceId: f.deviceId, limit: 100 })}`),
    refetchInterval: 10000,
  });

  const parent = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => parent.current, estimateSize: () => ROW_H, overscan: 12 });
  const items = virt.getVirtualItems();
  useEffect(() => {
    const last = items.at(-1);
    if (last && last.index >= rows.length - 10 && q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage();
  }, [items, rows.length, q]);

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const exportAs = (format: "csv" | "json") => void download(`/logs/export${qs({ ...params, format })}`, `journal.${format}`);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">{t("logs")}</h1>
        <Segmented
          label="Vue"
          value={view}
          onChange={setView}
          options={[
            { value: "events", label: t("events") },
            { value: "incidents", label: t("incidents") },
          ]}
        />
        {view === "events" && (
          <Button size="sm" variant={tail ? "primary" : "secondary"} aria-pressed={tail} onClick={() => setTail((v) => !v)}>
            {tail ? <Pause className="h-3.5 w-3.5" aria-hidden /> : <Play className="h-3.5 w-3.5" aria-hidden />}
            {tail ? t("liveTail") : t("paused")}
          </Button>
        )}
        {isAdmin && (
          <div className="ml-auto flex gap-2">
            <Button size="sm" onClick={() => exportAs("csv")}>
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t("exportCsv")}
            </Button>
            <Button size="sm" onClick={() => exportAs("json")}>
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t("exportJson")}
            </Button>
          </div>
        )}
      </div>
      <Card>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Field label={t("search")}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-fg-muted" aria-hidden />
              <Input className="w-full pl-8" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ombrage, OVER_…" />
            </div>
          </Field>
          <Field label={t("level")}>
            <Select value={f.level} onChange={set("level")}>
              <option value="">{t("all")}</option>
              <option value="error,fatal">error + fatal</option>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("category")}>
            <Select value={f.category} onChange={set("category")}>
              <option value="">{t("all")}</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("device")}>
            <Select value={f.deviceId} onChange={set("deviceId")}>
              <option value="">{t("all")}</option>
              {devices?.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("from")}>
            <Input type="datetime-local" value={f.from} onChange={set("from")} />
          </Field>
          <Field label={t("to")}>
            <Input type="datetime-local" value={f.to} onChange={set("to")} />
          </Field>
        </div>
      </Card>
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}

      {view === "events" ? (
        <Card bodyClass="p-0">
          <div role="table" aria-label={t("events")} aria-rowcount={rows.length} className="text-sm">
            <div
              role="row"
              className="grid grid-cols-[9rem_6rem_7rem_15rem_8rem_1fr] gap-3 border-b border-border px-4 py-2 text-xs font-medium uppercase tracking-wide text-fg-muted max-md:grid-cols-[6rem_6rem_1fr]"
            >
              {["Heure", t("level"), t("category"), "Code", t("device"), "Message"].map((h, k) => (
                <span role="columnheader" key={h} className={k > 1 && k < 5 ? "max-md:hidden" : ""}>
                  {h}
                </span>
              ))}
            </div>
            {q.isLoading ? (
              <div className="grid gap-2 p-4">
                {[0, 1, 2, 3, 4].map((k) => (
                  <Skeleton key={k} className="h-8" />
                ))}
              </div>
            ) : !rows.length ? (
              <Empty />
            ) : (
              <div ref={parent} className="h-[560px] overflow-y-auto" role="rowgroup">
                <div style={{ height: virt.getTotalSize(), position: "relative" }}>
                  {items.map((v) => {
                    const r = rows[v.index]!,
                      m = LEVEL_META[r.level];
                    return (
                      <div
                        key={r.id}
                        role="row"
                        tabIndex={0}
                        onClick={() => setOpenId(r.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setOpenId(r.id);
                          }
                        }}
                        className="absolute inset-x-0 grid grid-cols-[9rem_6rem_7rem_15rem_8rem_1fr] items-center gap-3 border-b border-border px-4 hover:bg-muted/60 focus-visible:bg-muted max-md:grid-cols-[6rem_6rem_1fr]"
                        style={{ height: ROW_H, transform: `translateY(${v.start}px)` }}
                      >
                        <span role="cell" className="num text-xs">
                          {dateTime(r.ts)}
                        </span>
                        <span role="cell">
                          <Badge tone={m.tone} icon={m.icon}>
                            {r.level}
                          </Badge>
                        </span>
                        <span role="cell" className="text-xs text-fg-muted max-md:hidden">
                          {r.category}
                        </span>
                        <span role="cell" className="num truncate text-xs max-md:hidden" title={r.event_code}>
                          {r.event_code}
                          {r.phase !== "single" && <span className="text-fg-muted"> · {r.phase}</span>}
                        </span>
                        <span role="cell" className="num truncate text-xs max-md:hidden">
                          {r.device_id ?? "système"}
                        </span>
                        <span role="cell" className="truncate" title={r.message}>
                          {r.message}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </Card>
      ) : (
        <Card bodyClass="p-0">
          {incidents.isLoading ? (
            <div className="grid gap-2 p-4">
              {[0, 1, 2].map((k) => (
                <Skeleton key={k} className="h-12" />
              ))}
            </div>
          ) : !incidents.data?.length ? (
            <Empty />
          ) : (
            <ol className="divide-y divide-border" aria-label={t("incidents")}>
              {incidents.data.map((i) => {
                const m = LEVEL_META[i.level];
                const end = i.recovered_at ? Date.parse(i.recovered_at) : Date.now();
                return (
                  <li key={i.correlation_id}>
                    <button
                      onClick={() => setOpenId(i.first_id)}
                      className="grid w-full grid-cols-[auto_1fr_auto] items-center gap-4 px-4 py-3 text-left hover:bg-muted/60"
                    >
                      <Badge tone={m.tone} icon={m.icon}>
                        {i.level}
                      </Badge>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">
                          {EVENT_CODES[i.event_code as keyof typeof EVENT_CODES]?.fr ?? i.event_code}{" "}
                          <span className="num text-xs text-fg-muted">· {i.device_id ?? "système"}</span>
                        </p>
                        {/* start -> escalation (reminders) -> recovery */}
                        <p className="num text-xs text-fg-muted">
                          début {dateTime(i.started_at)} · {i.reminders} rappel(s) · {i.recovered_at ? `rétabli ${time(i.recovered_at)}` : t("ongoing")}
                        </p>
                      </div>
                      <span className={`num text-xs font-semibold ${i.recovered_at ? "text-normal" : "text-critical"}`}>
                        {duration((end - Date.parse(i.started_at)) / 1000)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </Card>
      )}
      <LogDrawer id={openId} onClose={() => setOpenId(null)} onOpenOther={setOpenId} />
    </div>
  );
}

const CODE_STATE: Partial<Record<string, PanelState>> = {
  PV_SHORT_CIRCUIT_DETECTED: "short_circuit",
  PV_PARTIAL_SHADING_DETECTED: "partial_shading",
  PV_DUST_DETECTED: "dust",
  DEVICE_OFFLINE: "offline",
};

function LogDrawer({ id, onClose, onOpenOther }: { id: number | null; onClose: () => void; onOpenOther: (id: number) => void }) {
  const t = useT(),
    theme = useUi((s) => s.theme);
  const q = useQuery({ queryKey: ["log", id], enabled: id !== null, queryFn: () => api<Detail>(`/logs/${id}`) });
  const [replay, setReplay] = useState<number | null>(null);
  useEffect(() => setReplay(null), [id]);
  const d = q.data;

  // Replay frames: the stored pre-event window, then the telemetry around the event, each with its predicted state.
  const frames = useMemo(() => {
    if (!d) return [];
    const preds = new Map(d.prediction_window.map((p) => [Date.parse(p.ts), p]));
    const src = d.telemetry_window.length
      ? d.telemetry_window.map((s) => ({ ...s, ms: Date.parse(s.ts) }))
      : ((d.context.window as { ts: number; v: number; i: number; g: number; t: number; p: number }[] | undefined) ?? []).map((s) => ({
          ...s,
          ms: s.ts * 1000,
        }));
    const evMs =
      typeof (d.context.telemetry as { ts?: number } | undefined)?.ts === "number" ? (d.context.telemetry as { ts: number }).ts * 1000 : Date.parse(d.ts);
    return src.map((s) => {
      const p = preds.get(s.ms);
      const state: PanelState =
        d.event_code === "DEVICE_OFFLINE" && s.ms >= evMs
          ? "offline"
          : p?.status === "ok" && p.class
            ? p.class
            : s.ms >= evMs
              ? (CODE_STATE[d.event_code] ?? "normal")
              : "normal";
      return { ms: s.ms, state, tel: s, pPred: p?.p_pred ?? null };
    });
  }, [d]);
  useEffect(() => {
    if (replay === null || !frames.length) return;
    if (replay >= frames.length - 1) return;
    const h = setTimeout(() => setReplay((k) => (k === null ? null : k + 1)), matchMedia("(prefers-reduced-motion: reduce)").matches ? 400 : 120);
    return () => clearTimeout(h);
  }, [replay, frames.length]);

  const chart = useMemo(() => {
    if (!d?.telemetry_window.length) return null;
    const b = baseOption(),
      ev = typeof (d.context.telemetry as { ts?: number } | undefined)?.ts === "number" ? (d.context.telemetry as { ts: number }).ts * 1000 : Date.parse(d.ts);
    return {
      ...b,
      xAxis: { ...(b.xAxis as object), type: "time" },
      yAxis: { ...(b.yAxis as object), type: "value", name: "W", min: 0 },
      series: [
        {
          name: t("measured"),
          type: "line",
          showSymbol: false,
          lineStyle: { color: css("--chart-measured"), width: 2 },
          itemStyle: { color: css("--chart-measured") },
          data: d.telemetry_window.map((s) => [s.ts, s.p]),
          markLine: {
            symbol: "none",
            label: { formatter: "événement", color: css("--fg-muted") },
            lineStyle: { color: css("--critical"), type: "dashed" },
            data: [
              { xAxis: ev },
              ...(replay !== null && frames[replay]
                ? [{ xAxis: frames[replay]!.ms, lineStyle: { color: css("--info"), type: "solid" }, label: { formatter: "relecture" } }]
                : []),
            ],
          },
        },
        {
          name: t("predicted"),
          type: "line",
          showSymbol: false,
          lineStyle: { color: css("--chart-predicted"), width: 2, type: "dashed" },
          itemStyle: { color: css("--chart-predicted") },
          data: d.prediction_window.filter((p) => p.p_pred !== null).map((p) => [p.ts, p.p_pred]),
        },
      ],
    };
  }, [d, t, theme, replay, frames]); // eslint-disable-line react-hooks/exhaustive-deps

  const m = d ? LEVEL_META[d.level] : null,
    frame = replay !== null ? frames[replay] : null;
  return (
    <Drawer
      open={id !== null}
      onOpenChange={(o) => !o && onClose()}
      title={
        d ? (
          <span className="num">
            {d.event_code} · #{d.id}
          </span>
        ) : (
          t("loading")
        )
      }
      width="max-w-3xl"
    >
      {q.isLoading ? (
        <div className="grid gap-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-60" />
        </div>
      ) : q.error ? (
        <ErrorBox error={q.error} onRetry={() => q.refetch()} />
      ) : (
        d &&
        m && (
          <div className="grid gap-5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={m.tone} icon={m.icon}>
                {d.level}
              </Badge>
              <Badge tone="info">{d.category}</Badge>
              <Badge tone="offline">
                {t("phase")} : {d.phase}
              </Badge>
              <span className="num text-xs text-fg-muted">
                {dateTime(d.ts)} · {t("actor")} {d.actor} · {d.device_id ?? "système"}
              </span>
            </div>
            <p className="text-sm">{d.message}</p>
            {d.alert && (
              <p className="text-sm">
                {t("relatedAlert")} :{" "}
                <Link to="/alerts" className="num font-medium text-info hover:underline">
                  #{d.alert.id} {d.alert.type} ({d.alert.status})
                </Link>
              </p>
            )}

            {frames.length > 1 && (
              <section className="grid gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold">{t("replay")}</h3>
                  <Button
                    size="sm"
                    variant={replay === null ? "primary" : "secondary"}
                    onClick={() => setReplay(replay === null || replay >= frames.length - 1 ? 0 : null)}
                  >
                    {replay === null ? <Play className="h-3.5 w-3.5" aria-hidden /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
                    {replay === null ? t("replay") : t("stopReplay")}
                  </Button>
                  {frame && (
                    <span className="num text-xs text-fg-muted">
                      {time(frame.ms)} · {num(frame.tel.p)} W
                    </span>
                  )}
                </div>
                {replay !== null && frame && (
                  <>
                    <Panel3D
                      height={320}
                      data={sceneDataFrom(frame.state, frame.tel, frame.pPred)}
                      replayLabel={`${replay + 1}/${frames.length}`}
                      onStopReplay={() => setReplay(null)}
                    />
                    <input
                      type="range"
                      min={0}
                      max={frames.length - 1}
                      value={replay}
                      onChange={(e) => setReplay(Number(e.target.value))}
                      aria-label="Position de relecture"
                      className="w-full accent-[var(--info)]"
                    />
                  </>
                )}
              </section>
            )}
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{t("telemetryWindow")}</h3>
              {chart ? <Chart option={chart} height={220} label={t("telemetryWindow")} /> : <Empty />}
            </section>
            {d.related.length > 1 && (
              <section className="grid gap-2">
                <h3 className="text-sm font-semibold">{t("related")}</h3>
                <ul className="divide-y divide-border rounded-md border border-border">
                  {d.related.map((r) => (
                    <li key={r.id}>
                      <button
                        onClick={() => onOpenOther(r.id)}
                        className={`flex w-full items-center gap-3 px-3 py-2 text-left text-xs hover:bg-muted ${r.id === d.id ? "bg-muted" : ""}`}
                      >
                        <span className="num">{dateTime(r.ts)}</span>
                        <span className="num">{r.phase}</span>
                        <span className="truncate">{r.message}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{t("context")}</h3>
              <Json value={d.context} />
            </section>
          </div>
        )
      )}
    </Drawer>
  );
}
