import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, qs } from "../lib/api";
import { useDevices } from "../lib/hooks";
import { useUi } from "../lib/store";
import { useT } from "../lib/i18n";
import { Badge, Card, Empty, ErrorBox, Skeleton } from "../components/ui";
import { Chart, baseOption, css } from "../components/Chart";

interface Pt {
  ts: string;
  p: number;
  p_low?: number;
  p_high?: number;
}
interface Forecast {
  status: "ok" | "unavailable";
  model_version: string | null;
  points: Required<Pt>[];
  actual: Pt[];
  past_forecast: Required<Pt>[];
}

export default function ForecastPage() {
  const t = useT(),
    theme = useUi((s) => s.theme);
  const { deviceId } = useDevices();
  const q = useQuery({
    queryKey: ["forecast", deviceId],
    enabled: !!deviceId,
    queryFn: () => api<Forecast>(`/forecast${qs({ deviceId, horizon: "24h" })}`),
    refetchInterval: 300_000,
  });
  const option = useMemo(() => {
    const d = q.data;
    if (!d) return null;
    const b = baseOption(),
      band = [...d.past_forecast, ...d.points];
    return {
      ...b,
      xAxis: { ...(b.xAxis as object), type: "time" },
      yAxis: { ...(b.yAxis as object), type: "value", name: "W", min: 0 },
      legend: { ...(b.legend as object), data: [t("forecast"), t("band"), t("actual"), t("pastForecast")] },
      series: [
        // confidence band = stacked low + (high - low)
        { name: t("band"), type: "line", stack: "band", symbol: "none", lineStyle: { opacity: 0 }, data: band.map((p) => [p.ts, p.p_low]) },
        {
          name: t("band"),
          type: "line",
          stack: "band",
          symbol: "none",
          lineStyle: { opacity: 0 },
          areaStyle: { color: css("--chart-predicted"), opacity: 0.18 },
          data: band.map((p) => [p.ts, +(p.p_high - p.p_low).toFixed(2)]),
        },
        {
          name: t("forecast"),
          type: "line",
          symbol: "circle",
          symbolSize: 5,
          lineStyle: { width: 2, color: css("--chart-predicted") },
          itemStyle: { color: css("--chart-predicted") },
          data: d.points.map((p) => [p.ts, p.p]),
        },
        {
          name: t("pastForecast"),
          type: "line",
          symbol: "none",
          lineStyle: { width: 1.5, type: "dashed", color: css("--chart-predicted") },
          itemStyle: { color: css("--chart-predicted") },
          data: d.past_forecast.map((p) => [p.ts, p.p]),
        },
        {
          name: t("actual"),
          type: "line",
          symbol: "circle",
          symbolSize: 4,
          lineStyle: { width: 2, color: css("--chart-measured") },
          itemStyle: { color: css("--chart-measured") },
          data: d.actual.map((p) => [p.ts, +p.p.toFixed(2)]),
          markLine: {
            symbol: "none",
            label: { formatter: "maintenant", color: css("--fg-muted") },
            lineStyle: { color: css("--border-strong"), type: "dotted" },
            data: [{ xAxis: new Date().toISOString() }],
          },
        },
      ],
      tooltip: { ...(b.tooltip as object), valueFormatter: (v: number) => `${v} W` },
    };
  }, [q.data, t, theme]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">{t("forecast")}</h1>
        {q.data && (q.data.status === "ok" ? <Badge tone="info">modèle {q.data.model_version}</Badge> : <Badge tone="warning">{t("mlUnavailable")}</Badge>)}
      </div>
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      <Card title={`${t("forecast24")} (W)`}>
        {q.isLoading ? (
          <Skeleton className="h-[380px]" />
        ) : option && (q.data!.points.length || q.data!.actual.length) ? (
          <Chart option={option} height={380} label={t("forecast24")} />
        ) : (
          <Empty />
        )}
        <p className="mt-2 text-xs text-fg-muted">
          La prévision passée (pointillés) est la dernière prévision faite au moins une heure avant chaque instant ; elle se superpose au réalisé dès que les
          mesures arrivent.
        </p>
      </Card>
    </div>
  );
}
