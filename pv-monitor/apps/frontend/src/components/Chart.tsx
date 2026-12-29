import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { LineChart, ScatterChart, BarChart, CustomChart } from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkPointComponent,
  MarkLineComponent,
  MarkAreaComponent,
  DataZoomComponent,
  DatasetComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";
import { useUi } from "../lib/store";

echarts.use([
  LineChart,
  ScatterChart,
  BarChart,
  CustomChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkPointComponent,
  MarkLineComponent,
  MarkAreaComponent,
  DataZoomComponent,
  DatasetComponent,
  CanvasRenderer,
]);

const FONT = "'Fira Sans', system-ui, -apple-system, 'Segoe UI', sans-serif";
export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Shared axis / tooltip styling from the design tokens, so both themes stay consistent. */
export function baseOption(): EChartsCoreOption {
  const fg = css("--fg-muted"),
    grid = css("--chart-grid"),
    card = css("--card"),
    border = css("--border");
  const axis = {
    axisLine: { lineStyle: { color: grid } },
    axisTick: { show: false },
    axisLabel: { color: fg, fontSize: 12, fontFamily: FONT },
    splitLine: { lineStyle: { color: grid } },
    nameTextStyle: { color: fg, fontSize: 12, fontFamily: FONT },
  };
  return {
    animation: !matchMedia("(prefers-reduced-motion: reduce)").matches,
    animationDuration: 300,
    textStyle: { fontFamily: FONT },
    grid: { left: 56, right: 20, top: 36, bottom: 36, containLabel: false },
    tooltip: {
      trigger: "axis",
      backgroundColor: card,
      borderColor: border,
      textStyle: { color: css("--fg"), fontSize: 12, fontFamily: FONT },
      axisPointer: { lineStyle: { color: css("--border-strong") } },
    },
    legend: { top: 4, right: 8, textStyle: { color: fg, fontSize: 12, fontFamily: FONT }, itemWidth: 14, itemHeight: 3 },
    xAxis: axis,
    yAxis: axis,
  };
}

export function Chart({ option, height = 280, label, onClick }: { option: EChartsCoreOption; height?: number; label: string; onClick?: (p: unknown) => void }) {
  const el = useRef<HTMLDivElement>(null),
    inst = useRef<echarts.ECharts | null>(null);
  const theme = useUi((s) => s.theme);
  useEffect(() => {
    if (!el.current) return;
    const c = echarts.init(el.current, undefined, { renderer: "canvas" });
    inst.current = c;
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      c.dispose();
      inst.current = null;
    };
  }, []);
  useEffect(() => {
    inst.current?.setOption(option, { notMerge: false, lazyUpdate: true });
  }, [option, theme]);
  useEffect(() => {
    const c = inst.current;
    if (!c || !onClick) return;
    c.on("click", onClick);
    return () => {
      c.off("click", onClick);
    };
  }, [onClick]);
  return <div ref={el} role="img" aria-label={label} style={{ height }} className="w-full" />;
}
