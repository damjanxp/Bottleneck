import type { BarrierLaneReport, LotReport } from "@bottleneck/schema";
import { chartTheme } from "./theme.ts";
import { formatRelativeClock } from "../sim/format.ts";
import { barrierQueueSeries, lotOccupancySeries } from "../sim/parking.ts";
import type { ChartSeries } from "../sim/series.ts";
import { strings } from "../strings.ts";
import { Chart, TableDisclosure } from "./LaneCharts.tsx";
import { cardBase } from "./Panels.tsx";
import { cardTitle, th } from "./styles.ts";

/** Table alternative to a chart (review C6): one row every `every` samples. */
function SeriesTable({ series, every, anchor, fixedStart, unit }: { series: ChartSeries; every: number; anchor: number; fixedStart: boolean; unit: string }) {
  const rows: { t: number; v: number }[] = [];
  for (let k = every - 1; k < series.x.length; k += every) rows.push({ t: series.x[k] as number, v: series.y[k] as number });
  return (
    <TableDisclosure>
      <table className="w-full text-left font-mono text-xs tabular-nums">
        <thead>
          <tr>
            <th className={th}>{strings.charts.time}</th>
            <th className={`${th} pr-0 text-right`}>{unit}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.t} className="border-t border-line/60">
              <td className="py-0.5">{formatRelativeClock(r.t, anchor, fixedStart)}</td>
              <td className="py-0.5 text-right">{r.v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableDisclosure>
  );
}

export function LotChart({ name, report, startTime, binSeconds, anchor, fixedStart }: { name: string; report: LotReport; startTime: number; binSeconds: number; anchor: number; fixedStart: boolean }) {
  const series = lotOccupancySeries(report, startTime, binSeconds);
  return (
    <section aria-label={`${name}: ${strings.lots.occupancyTitle}`} className={`${cardBase} p-3.5`}>
      <h3 className={cardTitle}>{name}</h3>
      <Chart title={`${strings.lots.occupancyTitle} (${report.stalls} ${strings.parameters.labels.stalls})`} series={series} anchor={anchor} fixedStart={fixedStart} color={chartTheme.secondary} unit={strings.lots.cars} />
      <SeriesTable series={series} every={Math.max(1, Math.round(300 / binSeconds))} anchor={anchor} fixedStart={fixedStart} unit={strings.lots.cars} />
    </section>
  );
}

export function BarrierChart({ name, barrierId, lanes, startTime, queueInterval, anchor, fixedStart }: { name: string; barrierId: string; lanes: readonly BarrierLaneReport[]; startTime: number; queueInterval: number; anchor: number; fixedStart: boolean }) {
  const series = barrierQueueSeries(lanes, barrierId, startTime, queueInterval);
  return (
    <section aria-label={`${name}: ${strings.barriers.queueTitle}`} className={`${cardBase} p-3.5`}>
      <h3 className={cardTitle}>{name}</h3>
      <Chart title={strings.barriers.queueTitle} series={series} anchor={anchor} fixedStart={fixedStart} color={chartTheme.queue} unit={strings.barriers.cars} />
      <SeriesTable series={series} every={Math.max(1, Math.round(300 / queueInterval))} anchor={anchor} fixedStart={fixedStart} unit={strings.barriers.cars} />
    </section>
  );
}
