import { useEffect, useRef, type ReactNode } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { chartTheme } from "./theme.ts";
import type { LaneReport } from "@bottleneck/engine";
import { formatRelativeClock } from "../sim/format.ts";
import { laneSeries, type ChartSeries } from "../sim/series.ts";
import { strings } from "../strings.ts";
import { IconChevron } from "./icons.tsx";
import { LaneWaits } from "./Panels.tsx";
import { details, detailsSummary, th } from "./styles.ts";

export function Chart({ title, series, anchor, fixedStart, color, bars, unit }: { title: string; series: ChartSeries; anchor: number; fixedStart: boolean; color: string; bars?: boolean; unit: string }) {
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const axisColor = chartTheme.axis;
    const grid = { stroke: chartTheme.grid, width: 1 };
    const opts: uPlot.Options = {
      width: Math.max(200, el.clientWidth),
      height: 150,
      legend: { show: false },
      cursor: { drag: { x: false, y: false } },
      scales: { x: { time: false }, y: { range: (_u, _min, max) => [0, Math.max(1, max * 1.1)] } },
      axes: [
        { stroke: axisColor, grid, values: (_u, splits) => splits.map((s) => formatRelativeClock(s, anchor, fixedStart)), space: 70 },
        { stroke: axisColor, grid, size: 40 },
      ],
      series: [
        {},
        {
          label: unit,
          stroke: color,
          width: 1.5,
          fill: `${color}33`,
          ...(bars ? { paths: uPlot.paths.bars?.({ size: [0.9, 40] }) } : {}),
        },
      ],
    };
    const p = new uPlot(opts, [[], []], el);
    plot.current = p;
    const ro = new ResizeObserver(() => p.setSize({ width: Math.max(200, el.clientWidth), height: 150 }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      p.destroy();
      plot.current = null;
    };
  }, [anchor, fixedStart, color, bars, unit]);

  useEffect(() => {
    plot.current?.setData([series.x, series.y]);
  }, [series]);

  return (
    <figure className="mt-4">
      <figcaption className="eyebrow mb-1">{title}</figcaption>
      <div ref={host} className="w-full" />
    </figure>
  );
}

/** A shared disclosure with the numbers behind a chart, as a table (review C6). */
export function TableDisclosure({ children }: { children: ReactNode }) {
  return (
    <details className={`${details} mt-3`}>
      <summary className={detailsSummary}>
        <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
        {strings.charts.tableSummary}
      </summary>
      <div className="max-h-64 overflow-y-auto px-3 pb-2 scroll-thin">{children}</div>
    </details>
  );
}

/** The selected lane's waits and charts; the heading and the lane actions are drawn by the caller. */
export function LaneCharts({ report, startTime, queueInterval, binSeconds, anchor, fixedStart }: { report: LaneReport; startTime: number; queueInterval: number; binSeconds: number; anchor: number; fixedStart: boolean }) {
  const C = strings.charts;
  const { queue, throughput } = laneSeries(report, startTime, queueInterval, binSeconds);
  // Table alternative (review C6): one row per 5 minutes.
  const rows: { t: number; q: number; th: number }[] = [];
  const stepQ = Math.max(1, Math.round(300 / queueInterval));
  for (let k = stepQ - 1; k < queue.y.length; k += stepQ) {
    const t = queue.x[k] as number;
    const bin = Math.floor((t - startTime) / binSeconds) - 1;
    rows.push({ t, q: queue.y[k] as number, th: bin >= 0 ? ((throughput.y[bin] as number | undefined) ?? 0) : 0 });
  }
  return (
    <div>
      <LaneWaits report={report} />
      <Chart title={C.queueTitle} series={queue} anchor={anchor} fixedStart={fixedStart} color={chartTheme.queue} unit={C.people} />
      <Chart title={C.throughputTitle} series={throughput} anchor={anchor} fixedStart={fixedStart} color={chartTheme.primary} bars unit={C.perMinute} />
      <TableDisclosure>
        <table className="w-full text-left font-mono text-xs tabular-nums">
          <thead>
            <tr>
              <th className={th}>{C.time}</th>
              <th className={`${th} text-right`}>{C.queue}</th>
              <th className={`${th} pr-0 text-right`}>{C.throughput}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.t} className="border-t border-line/60">
                <td className="py-0.5">{formatRelativeClock(r.t, anchor, fixedStart)}</td>
                <td className="py-0.5 text-right">{r.q}</td>
                <td className="py-0.5 text-right">{r.th}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableDisclosure>
    </div>
  );
}
