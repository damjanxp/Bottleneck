import { useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { chartTheme } from "./theme.ts";
import type { RunResult } from "../batchProtocol.ts";
import { alignSeries, chartElements, queueSamples, type OverlaySeries } from "../compare/chartData.ts";
import { formatRelativeClock } from "../sim/format.ts";
import { strings } from "../strings.ts";
import { input, labelText } from "./styles.ts";
import { IconChevron } from "./icons.tsx";

/** Theme colours plus a dash pattern each, so the series differ without colour too. */
const SERIES_STYLE = chartTheme.series;

/** Overlaid lines on a shared time axis (uPlot). Generic: also used for the scan-log arrival curve. */
export function OverlayChart({ data, labels, anchor, fixedStart, height = 220, unit, legend = true }: { data: OverlaySeries; labels: string[]; anchor: number; fixedStart: boolean; height?: number; unit: string; legend?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const labelKey = labels.join("\n");

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const axisColor = chartTheme.axis;
    const grid = { stroke: chartTheme.grid, width: 1 };
    const ticks = { show: false };
    const opts: uPlot.Options = {
      width: Math.max(240, el.clientWidth),
      height,
      legend: { show: legend },
      cursor: { drag: { x: false, y: false } },
      scales: { x: { time: false }, y: { range: (_u, _min, max) => [0, Math.max(1, max * 1.1)] } },
      axes: [
        { stroke: axisColor, grid: { show: false }, ticks, values: (_u, splits) => splits.map((s) => formatRelativeClock(s, anchor, fixedStart)), space: 70 },
        { stroke: axisColor, grid, ticks, size: 50, label: unit },
      ],
      series: [{ label: strings.charts2.time, value: (_u, v) => (v === null ? "–" : formatRelativeClock(v, anchor, fixedStart)) }, ...labelKey.split("\n").map((l, k) => ({ label: l, stroke: SERIES_STYLE[k % 4]?.stroke, width: 2, dash: SERIES_STYLE[k % 4]?.dash, spanGaps: false }))],
    };
    const p = new uPlot(opts, [[], ...labelKey.split("\n").map(() => [])], el);
    plot.current = p;
    const ro = new ResizeObserver(() => p.setSize({ width: Math.max(240, el.clientWidth), height }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      p.destroy();
      plot.current = null;
    };
  }, [anchor, fixedStart, height, labelKey, unit, legend]);

  useEffect(() => {
    plot.current?.setData([data.x, ...data.ys] as uPlot.AlignedData);
  }, [data]);

  return <div ref={host} className="chart-host w-full" />;
}

/** Queue length over time per element (or one lane), one line per scenario, with a table alternative. */
export function CompareCharts({ results, labels, names, anchor, fixedStart }: { results: (RunResult | null)[]; labels: string[]; names: (id: string) => string; anchor: number; fixedStart: boolean }) {
  const present = results.filter((r): r is RunResult => r !== null);
  const elements = useMemo(() => chartElements(present), [present]);
  const [elementId, setElementId] = useState<string | null>(null);
  const [lane, setLane] = useState<number | null>(null);
  const el = elements.find((e) => e.elementId === elementId) ?? elements.find((e) => e.kind === "gate") ?? elements[0];
  const data = useMemo(() => (el ? alignSeries(results.map((r) => (r ? queueSamples(r, el.elementId, lane) : { x: [], y: [] }))) : { x: [], ys: [] }), [results, el, lane]);
  if (!el) return null;

  // Table alternative (review C6): every 5 minutes.
  const step = Math.max(1, Math.round(300 / (present[0]?.queueSampleInterval ?? 10)));
  const rows: number[] = [];
  for (let k = step - 1; k < data.x.length; k += step) rows.push(k);

  return (
    <div className="mt-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted" aria-label={strings.compare.charts}>
          {labels.map((l, k) => (
            <li key={k} className="flex items-center gap-1.5">
              <svg width="26" height="8" aria-hidden="true">
                <line x1="1" y1="4" x2="25" y2="4" stroke={SERIES_STYLE[k % 4]?.stroke} strokeWidth="2" strokeDasharray={SERIES_STYLE[k % 4]?.dash?.join(" ")} />
              </svg>
              {l}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <label className={labelText}>
            <span className="sr-only">{strings.charts2.element}</span>
            <select
              aria-label={strings.charts2.element}
              className={input}
              value={el.elementId}
              onChange={(e) => {
                setElementId(e.target.value);
                setLane(null);
              }}
            >
              {elements.map((e) => (
                <option key={e.elementId} value={e.elementId}>
                  {names(e.elementId)}
                </option>
              ))}
            </select>
          </label>
          <label className={labelText}>
            <span className="sr-only">{strings.charts2.lane}</span>
            <select aria-label={strings.charts2.lane} className={input} value={lane ?? ""} onChange={(e) => setLane(e.target.value === "" ? null : Number(e.target.value))}>
              <option value="">{strings.charts2.allLanes}</option>
              {Array.from({ length: el.maxLanes }, (_, k) => (
                <option key={k} value={k}>
                  {strings.lanes.lane} {k + 1}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <OverlayChart data={data} labels={labels} anchor={anchor} fixedStart={fixedStart} unit={strings.charts.people} legend={false} />
      <details className="group text-xs">
        <summary className="flex cursor-pointer items-center gap-1 text-muted hover:text-fg">
          <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
          {strings.charts2.tableSummary}
        </summary>
        <table className="mt-1 w-full text-left font-mono tabular-nums">
          <thead>
            <tr className="text-subtle">
              <th className="font-normal">{strings.charts2.time}</th>
              {labels.map((l, k) => (
                <th key={k} className="text-right font-normal">
                  {l}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((k) => (
              <tr key={k}>
                <td>{formatRelativeClock(data.x[k] as number, anchor, fixedStart)}</td>
                {data.ys.map((y, i) => (
                  <td key={i} className="text-right">
                    {y[k] ?? "–"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
