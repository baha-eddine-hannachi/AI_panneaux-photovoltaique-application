import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import type { TelemetryRow } from "@pv/shared";
import { api, download, qs } from "../lib/api";
import { useDevices } from "../lib/hooks";
import { useUi } from "../lib/store";
import { useT } from "../lib/i18n";
import { toLocalInput } from "../lib/format";
import { Button, Card, Empty, ErrorBox, Field, Input, Segmented, Skeleton } from "../components/ui";
import { Chart, baseOption, css } from "../components/Chart";

type Bucket = "raw" | "1m" | "1h" | "1d";
type Row = Pick<TelemetryRow, "ts" | "v" | "i" | "g" | "t" | "p" | "efficiency" | "pr">;

export default function AnalyticsPage() {
  const t = useT(),
    theme = useUi((s) => s.theme);
  const { deviceId } = useDevices();
  const [from, setFrom] = useState(() => toLocalInput(new Date(Date.now() - 24 * 3600_000)));
  const [to, setTo] = useState(() => toLocalInput(new Date()));
  const [bucket, setBucket] = useState<Bucket>("1m");
  const [compare, setCompare] = useState(false);
  const range = useMemo(
    () => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), span: new Date(to).getTime() - new Date(from).getTime() }),
    [from, to],
  );
  const valid = range.span > 0;

  const q = useQuery({
    queryKey: ["telemetry", deviceId, range.from, range.to, bucket],
    enabled: !!deviceId && valid,
    queryFn: () => api<Row[]>(`/telemetry${qs({ deviceId, from: range.from, to: range.to, bucket })}`),
  });
  const prev = useQuery({
    queryKey: ["telemetry-prev", deviceId, range.from, range.to, bucket],
    enabled: !!deviceId && valid && compare,
    queryFn: () => api<Row[]>(`/telemetry${qs({ deviceId, from: new Date(Date.parse(range.from) - range.span).toISOString(), to: range.from, bucket })}`),
  });

  const rows = useMemo(() => q.data ?? [], [q.data]);
  const history = useMemo(() => {
    const b = baseOption();
    return {
      ...b,
      dataZoom: [{ type: "inside" }],
      grid: { ...(b.grid as object), right: 64, top: 44 },
      xAxis: { ...(b.xAxis as object), type: "time" },
      yAxis: [
        { ...(b.yAxis as object), type: "value", name: "W", min: 0 },
        { ...(b.yAxis as object), type: "value", name: "W/m²", min: 0, splitLine: { show: false } },
      ],
      legend: { ...(b.legend as object), right: undefined, left: 56 },
      series: [
        {
          name: t("power"),
          type: "line",
          showSymbol: false,
          lineStyle: { width: 2, color: css("--chart-measured") },
          itemStyle: { color: css("--chart-measured") },
          data: rows.map((r) => [r.ts, r.p]),
        },
        ...(compare && prev.data
          ? [
              {
                name: t("previousPeriod"),
                type: "line",
                showSymbol: false,
                lineStyle: { width: 1.5, type: "dashed", color: css("--fg-muted") },
                itemStyle: { color: css("--fg-muted") },
                data: prev.data.map((r) => [Date.parse(r.ts) + range.span, r.p]),
              },
            ]
          : []),
        {
          name: t("irradiance"),
          type: "line",
          yAxisIndex: 1,
          showSymbol: false,
          lineStyle: { width: 1.5, color: css("--warning") },
          itemStyle: { color: css("--warning") },
          data: rows.map((r) => [r.ts, r.g]),
        },
      ],
    };
  }, [rows, prev.data, compare, range.span, t, theme]); // eslint-disable-line react-hooks/exhaustive-deps
  const cMeasured = css("--chart-measured"),
    cNormal = css("--normal"); // theme colours, read on each render
  const gp = useMemo(
    () =>
      scatterOption(
        rows,
        (r) => r.g,
        (r) => r.p,
        "W/m²",
        "W",
        cMeasured,
      ),
    [rows, cMeasured],
  );
  const te = useMemo(
    () =>
      scatterOption(
        rows,
        (r) => r.t,
        (r) => (r.efficiency === null ? null : +(r.efficiency * 100).toFixed(2)),
        "°C",
        "%",
        cNormal,
      ),
    [rows, cNormal],
  );

  return (
    <div className="grid gap-4">
      <h1 className="text-lg font-semibold">{t("analytics")}</h1>
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t("from")}>
            <Input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t("to")}>
            <Input type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Field label={t("bucket")}>
            <Segmented
              label={t("bucket")}
              value={bucket}
              onChange={setBucket}
              options={[
                { value: "raw", label: t("raw") },
                { value: "1m", label: "1 min" },
                { value: "1h", label: "1 h" },
                { value: "1d", label: "1 j" },
              ]}
            />
          </Field>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} className="h-4 w-4 accent-[var(--accent)]" />
            {t("comparePrev")}
          </label>
          <Button
            className="ml-auto"
            disabled={!deviceId || !valid}
            onClick={() => void download(`/export/csv${qs({ deviceId, from: range.from, to: range.to, bucket })}`, `telemetrie-${deviceId}.csv`)}
          >
            <Download className="h-4 w-4" aria-hidden />
            {t("exportCsv")}
          </Button>
        </div>
        {!valid && (
          <p role="alert" className="mt-2 text-sm text-critical">
            La date de fin doit être après la date de début.
          </p>
        )}
      </Card>
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      <Card title={`${t("history")} · ${t("power")} (W) / ${t("irradiance")} (W/m²)`}>
        {q.isLoading ? <Skeleton className="h-[320px]" /> : rows.length ? <Chart option={history} height={320} label={t("history")} /> : <Empty />}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={t("gVsP")}>{q.isLoading ? <Skeleton className="h-[280px]" /> : rows.length ? <Chart option={gp} label={t("gVsP")} /> : <Empty />}</Card>
        <Card title={t("tVsEff")}>
          {q.isLoading ? <Skeleton className="h-[280px]" /> : rows.length ? <Chart option={te} label={t("tVsEff")} /> : <Empty />}
        </Card>
      </div>
    </div>
  );
}

/** Scatter of lit samples (G >= 50 W/m²), capped at 3000 points. */
function scatterOption(rows: Row[], x: (r: Row) => number | null, y: (r: Row) => number | null, xName: string, yName: string, color: string) {
  const b = baseOption();
  const pts = rows
    .filter((r) => r.g >= 50)
    .map((r) => [x(r), y(r)])
    .filter(([a, c]) => a !== null && c !== null)
    .slice(-3000);
  return {
    ...b,
    tooltip: { ...(b.tooltip as object), trigger: "item" },
    legend: { show: false },
    xAxis: { ...(b.xAxis as object), type: "value", name: xName, nameLocation: "middle", nameGap: 24, scale: true },
    yAxis: { ...(b.yAxis as object), type: "value", name: yName, scale: true },
    series: [{ type: "scatter", symbolSize: 4, itemStyle: { color, opacity: 0.6 }, data: pts }],
  };
}
