import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { AuditRecord, PanelState, PredictionRow, TelemetryRow } from "@pv/shared";
import { Wifi, WifiOff } from "lucide-react";
import { api, qs } from "../lib/api";
import { useLive, useUi, type LivePoint } from "../lib/store";
import { useDevices } from "../lib/hooks";
import { useT } from "../lib/i18n";
import { ago, num, pct, time } from "../lib/format";
import { LEVEL_META, STATE_META } from "../lib/status";
import { Badge, Card, Empty, ErrorBox, Segmented, Skeleton } from "../components/ui";
import { Kpi } from "../components/Kpi";
import { Chart, baseOption, css } from "../components/Chart";
import { Panel3D, sceneDataFrom } from "../three/Panel3D";

interface Latest {
  device: { online: boolean; last_seen: string | null };
  telemetry: TelemetryRow | null;
  prediction: PredictionRow | null;
  open_alerts: number;
  energy_today_wh: number;
}
const STALE_MS = 30_000;

export function LivePage() {
  const t = useT();
  const { deviceId, isLoading: devLoading, data: devices } = useDevices();
  const [win, setWin] = useState<"5" | "15" | "60">("15");
  const live = useLive();
  const theme = useUi((s) => s.theme);

  const latest = useQuery({
    queryKey: ["latest", deviceId],
    enabled: !!deviceId,
    queryFn: () => api<Latest>(`/devices/${deviceId}/latest`),
    refetchInterval: 10000,
  });
  // History to seed the live chart; the WebSocket appends to it afterwards.
  const history = useQuery({
    queryKey: ["live-history", deviceId, win],
    enabled: !!deviceId,
    queryFn: async () => {
      const from = new Date(Date.now() - Number(win) * 60_000).toISOString();
      const [tel, pred] = await Promise.all([
        api<TelemetryRow[]>(`/telemetry${qs({ deviceId, from, bucket: "raw" })}`),
        api<PredictionRow[]>(`/predictions${qs({ deviceId, from, limit: 5000 })}`),
      ]);
      const byTs = new Map(pred.map((p) => [Date.parse(p.ts), p]));
      return tel.map<LivePoint>((r) => {
        const p = byTs.get(Date.parse(r.ts));
        return { ts: Date.parse(r.ts), p: r.p, p_pred: p?.p_pred ?? null, anomaly: !!p && p.residual_rel !== null && Math.abs(p.residual_rel) > 0.2 };
      });
    },
  });
  const critical = useQuery({
    queryKey: ["critical-feed"],
    queryFn: () => api<{ items: AuditRecord[] }>("/logs?level=error,fatal&limit=8"),
    refetchInterval: 30000,
  });

  const tel = (deviceId && live.telemetry[deviceId]) || latest.data?.telemetry || null;
  const pred = (deviceId && live.prediction[deviceId]) || latest.data?.prediction || null;
  const fresh = !!tel && Date.now() - Date.parse(tel.ts) < STALE_MS;
  const connected = deviceId ? (live.online[deviceId] ?? latest.data?.device.online ?? false) : false;
  const state: PanelState = !connected ? "offline" : !tel || !fresh ? "unknown" : pred?.status === "ok" && pred.class ? pred.class : "unknown";
  const replay = live.replay && live.replay.deviceId === deviceId ? live.replay : null;
  const sceneData = replay ? sceneDataFrom(replay.state, replay.telemetry, null) : sceneDataFrom(state, tel, pred?.p_pred);
  const meta = STATE_META[state];

  const points = useMemo(() => {
    const cutoff = Date.now() - Number(win) * 60_000;
    const seed = history.data ?? [],
      liveArr = (deviceId && live.series[deviceId]) || [];
    const last = seed.at(-1)?.ts ?? 0;
    return seed.concat(liveArr.filter((p) => p.ts > last)).filter((p) => p.ts >= cutoff);
  }, [history.data, live.series, deviceId, win]);

  const option = useMemo(() => {
    const b = baseOption();
    return {
      ...b,
      legend: { ...(b.legend as object), data: [t("measured"), t("predicted"), t("anomaly")] },
      xAxis: { ...(b.xAxis as object), type: "time" },
      yAxis: { ...(b.yAxis as object), type: "value", name: "W", min: 0 },
      series: [
        {
          name: t("measured"),
          type: "line",
          showSymbol: false,
          lineStyle: { width: 2, color: css("--chart-measured") },
          itemStyle: { color: css("--chart-measured") },
          data: points.map((p) => [p.ts, +p.p.toFixed(2)]),
        },
        {
          name: t("predicted"),
          type: "line",
          showSymbol: false,
          lineStyle: { width: 2, type: "dashed", color: css("--chart-predicted") },
          itemStyle: { color: css("--chart-predicted") },
          data: points.filter((p) => p.p_pred !== null).map((p) => [p.ts, +p.p_pred!.toFixed(2)]),
        },
        {
          name: t("anomaly"),
          type: "scatter",
          symbol: "triangle",
          symbolSize: 9,
          itemStyle: { color: css("--critical") },
          data: points.filter((p) => p.anomaly).map((p) => [p.ts, +p.p.toFixed(2)]),
        },
      ],
    };
  }, [points, t, theme]); // eslint-disable-line react-hooks/exhaustive-deps

  if (devLoading)
    return (
      <div className="grid gap-3">
        <Skeleton className="h-24" />
        <Skeleton className="h-[460px]" />
      </div>
    );
  if (!devices?.length)
    return (
      <Card>
        <Empty text={t("noDevice")} hint={t("startSimulator")} />
      </Card>
    );

  const feed = [...live.critical.filter((c) => !critical.data?.items.some((x) => x.id === c.id)), ...(critical.data?.items ?? [])].slice(0, 8);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">{t("live")}</h1>
        <Badge tone={meta.tone} icon={meta.icon}>
          {t(meta.label)}
          {pred?.status === "ok" && pred.confidence !== null && state !== "offline" ? ` · ${t("confidence")} ${pct(pred.confidence, 0)}` : ""}
        </Badge>
        {pred?.status === "unavailable" && <Badge tone="warning">{t("mlUnavailable")}</Badge>}
        <Badge tone={connected ? "normal" : "offline"} icon={connected ? Wifi : WifiOff}>
          {connected ? t("online") : t("offline")}
        </Badge>
        {tel && (
          <span className="text-xs text-fg-muted">
            {t("lastUpdate")} : <span className="num">{time(tel.ts)}</span> ({ago(tel.ts)}){!fresh && ` · ${t("stale")}`}
          </span>
        )}
      </div>
      {latest.error && <ErrorBox error={latest.error} onRetry={() => latest.refetch()} />}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8" aria-label="Indicateurs">
        <Kpi label={t("voltage")} value={tel?.v} unit="V" tick={tel ? Date.parse(tel.ts) : undefined} />
        <Kpi label={t("current")} value={tel?.i} unit="A" digits={2} />
        <Kpi label={t("power")} value={tel?.p} unit="W" hint={pred?.p_pred != null ? `${t("predicted")} ${num(pred.p_pred)} W` : undefined} />
        <Kpi label={t("irradiance")} value={tel?.g} unit="W/m²" digits={0} />
        <Kpi label={t("temperature")} value={tel?.t} unit="°C" />
        <Kpi label={t("efficiency")} value={tel?.efficiency != null ? tel.efficiency * 100 : null} unit="%" />
        <Kpi label={t("pr")} value={tel?.pr} unit="" digits={2} />
        <Kpi label={t("energyToday")} value={latest.data ? latest.data.energy_today_wh / 1000 : null} unit="kWh" digits={3} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel3D data={sceneData} replayLabel={replay?.label} onStopReplay={() => live.setReplay(null)} />
        <Card
          title={t("criticalFeed")}
          actions={
            <Link to="/logs" className="text-xs font-medium text-info hover:underline">
              {t("seeAll")}
            </Link>
          }
          bodyClass="p-0"
        >
          {critical.isLoading ? (
            <div className="grid gap-2 p-4">
              {[0, 1, 2].map((k) => (
                <Skeleton key={k} className="h-10" />
              ))}
            </div>
          ) : feed.length === 0 ? (
            <Empty text={t("none")} />
          ) : (
            <ul className="divide-y divide-border" aria-live="polite">
              {feed.map((r) => {
                const m = LEVEL_META[r.level];
                return (
                  <li key={r.id} className="flex items-start gap-3 px-4 py-2.5">
                    <Badge tone={m.tone} icon={m.icon}>
                      {r.level}
                    </Badge>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{r.message}</p>
                      <p className="num truncate text-xs text-fg-muted">
                        {r.event_code} · {r.device_id ?? "système"} · {time(r.ts)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <Card
        title={`${t("measured")} / ${t("predicted")} (W)`}
        actions={
          <Segmented
            label={t("window")}
            value={win}
            onChange={setWin}
            options={[
              { value: "5", label: "5 min" },
              { value: "15", label: "15 min" },
              { value: "60", label: "60 min" },
            ]}
          />
        }
      >
        {history.isLoading ? (
          <Skeleton className="h-[280px]" />
        ) : history.error ? (
          <ErrorBox error={history.error} onRetry={() => history.refetch()} />
        ) : points.length ? (
          <Chart option={option} label={`${t("power")} : ${t("measured")} et ${t("predicted")}, ${win} min`} />
        ) : (
          <Empty hint={t("startSimulator")} />
        )}
      </Card>
    </div>
  );
}
