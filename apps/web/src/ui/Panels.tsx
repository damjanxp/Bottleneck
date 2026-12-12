import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentState, type LaneLayout, type LaneLive, type LaneReport } from "@bottleneck/engine";
import type { CrowdMetrics, ElementReport, LanePeriod } from "@bottleneck/schema";
import { formatCount, formatDuration, formatPercent, formatRelativeClock, formatWallClock } from "../sim/format.ts";
import type { Headline, HeadlineKind } from "../sim/headline.ts";
import type { ParameterRow } from "../sim/parameters.ts";
import type { EventPhase } from "../sim/parking.ts";
import { strings } from "../strings.ts";
import { IconChevron, InfoTip } from "./icons.tsx";
import { CrowdSummary, PressureMeter, Readout, StoryChip, levelWord } from "./kit.tsx";
import { ShapeIcon, stateShape } from "./Legend.tsx";
import { btnGhost, btnSmall, cardTitle, chip, chipBad, chipWarn, details, detailsSummary, num, panel, pressureBg, pressureLevel, pressureStyle, pressureText, th } from "./styles.ts";

// ---- Shared pieces of the inspector (redesign 2: a quiet control room, numbers first).

/** The inspector's card surface. */
export const cardBase = "rounded-xl border border-line bg-surface/80";

/** Queue length that counts as "jammed" on the pressure ramp (lanes and the worst-lane stripe). */
const JAMMED_QUEUE = 30;
/** Pressure (0..1) of a lane queue of `q` people. */
export const queuePressure = (q: number) => Math.min(1, q / JAMMED_QUEUE);

/** A big number: the digits large, units and words small (e.g. "2 min 1 s", "4,000 people", "88%"). */
export function KpiValue({ text, level, small = false }: { text: string; level?: number; small?: boolean }) {
  const parts = text.split(/(\d[\d,.]*)/).filter((p) => p !== "");
  const color = level === undefined ? "text-fg" : (pressureText[level] ?? "text-fg");
  // A status in words ("not empty yet"): quieter than a number.
  if (!/\d/.test(text)) return <span className="font-display text-base leading-tight font-medium text-muted">{text}</span>;
  return (
    <span className={`font-display ${small ? "text-xl" : "text-[28px]"} leading-none font-semibold tracking-tight tabular ${color}`}>
      {parts.map((p, k) =>
        /^\d/.test(p) ? (
          <span key={k}>{p}</span>
        ) : (
          <span key={k} className="font-sans text-sm font-medium text-muted">
            {p}
          </span>
        ),
      )}
    </span>
  );
}

/**
 * A card in the inspector: a title, an optional ⓘ hint, and its content. Collapsible ones use
 * <details>, so they work without JavaScript and keyboard users get the native disclosure.
 */
export function Section({
  id,
  title,
  hint,
  right,
  collapsible = false,
  defaultOpen = true,
  className = "",
  children,
  ...rest
}: {
  id: string;
  title: ReactNode;
  /** One line of explanation, shown as an ⓘ tooltip next to the title. */
  hint?: string;
  right?: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  className?: string;
  children?: ReactNode;
} & Record<`data-${string}`, unknown>) {
  const heading = (
    <h2 id={id} className={cardTitle}>
      {title}
    </h2>
  );
  // The ⓘ inside a <summary> must not toggle the disclosure when clicked.
  const tip = hint ? (
    <span className="inline-flex" onClick={(e) => e.preventDefault()}>
      <InfoTip text={hint} />
    </span>
  ) : null;
  if (!collapsible)
    return (
      <section className={`${cardBase} p-3.5 ${className}`} aria-labelledby={id} {...rest}>
        <div className="mb-2.5 flex items-center gap-1.5">
          {heading}
          {tip}
          {right && <div className="ml-auto">{right}</div>}
        </div>
        {children}
      </section>
    );
  return (
    <section className={`${cardBase} ${className}`} aria-labelledby={id} {...rest}>
      <details open={defaultOpen} className="group">
        <summary className="flex cursor-pointer items-center gap-2 rounded-xl px-3.5 py-2.5 select-none hover:bg-sunken/50">
          <IconChevron className="chevron text-subtle transition-transform duration-200" />
          {heading}
          {tip}
          {right && <div className="ml-auto">{right}</div>}
        </summary>
        <div className="px-3.5 pb-3.5">{children}</div>
      </details>
    </section>
  );
}

export interface ClockInfo {
  anchor: number;
  fixedStart: boolean;
  referenceClock: string;
}

/** A headline value as text: people, a duration or a percentage. */
export function formatHeadlineValue(kind: HeadlineKind, value: number): string {
  switch (kind) {
    case "stillOutside":
      return `${formatCount(value)} ${strings.headline.people}`;
    case "p95PeakWait":
      return formatDuration(value);
    case "shareInside":
      return formatPercent(value);
  }
}

function headlineText(h: Headline, clock: ClockInfo): { label: string; value: string } {
  const H = strings.headline;
  const value = formatHeadlineValue(h.kind, h.value);
  switch (h.kind) {
    case "stillOutside":
      return { label: h.final ? H.stillOutsideFinal : `${H.stillOutsideSoFar} ${formatWallClock(clock.referenceClock, h.at ?? 0)}`, value };
    case "p95PeakWait":
      return { label: H.p95PeakWait, value };
    case "shareInside":
      return { label: `${H.shareInside} ${formatWallClock(clock.referenceClock, h.at ?? 0)}`, value };
  }
}

/**
 * How jammed a headline number is, on the pressure ramp (presentation only): the share of the crowd
 * still outside, the peak-hour p95 wait against 25 minutes, the share not inside yet.
 */
function headlinePressure(h: Headline, total: number): number {
  switch (h.kind) {
    case "stillOutside":
      return total > 0 ? (5 * h.value) / total : 0;
    case "p95PeakWait":
      return h.value / 1500;
    case "shareInside":
      return 4 * (1 - h.value);
  }
}

/**
 * The pressure colour of a headline. Counts of people outside or inside only take a colour once they
 * are final: before the start most people have not arrived yet, which is not a jam.
 */
function kpiLevel(h: Headline, total: number): number | undefined {
  if (h.kind !== "p95PeakWait" && !h.final) return undefined;
  return pressureLevel(headlinePressure(h, total));
}

/** Headline numbers as KPI tiles. The visible numbers update live; the screen-reader copy at most every 15 s. */
export function Headlines({ items, clock, total }: { items: Headline[]; clock: ClockInfo; total: number }) {
  const H = strings.headline;
  const texts = items.map((h) => headlineText(h, clock));
  const spoken = texts.map((t, k) => `${t.label}${items[k]?.final ? "" : ` (${H.soFar})`}: ${t.value}`).join(". ");
  const latest = useRef(spoken);
  useEffect(() => {
    latest.current = spoken;
  }, [spoken]);
  const [announced, setAnnounced] = useState(spoken);
  useEffect(() => {
    const id = setInterval(() => setAnnounced((prev) => (prev === latest.current ? prev : latest.current)), 15000);
    return () => clearInterval(id);
  }, []);
  return (
    <section className={`${panel} p-4`} aria-labelledby="headline-heading">
      <h2 id="headline-heading" className="sr-only">
        {H.heading}
      </h2>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
        {texts.map((t, k) => {
          const h = items[k] as Headline;
          return (
            <div key={h.kind} className="flex min-w-0 flex-col gap-1.5" data-kpi={h.kind}>
              <dt className="eyebrow leading-snug" title={h.kind === "p95PeakWait" ? H.p95PeakWaitHint : undefined}>
                {t.label}
                {!h.final && <span className="tracking-normal normal-case"> · {H.soFar}</span>}
              </dt>
              <dd>
                <KpiValue text={t.value} level={kpiLevel(h, total)} />
              </dd>
              {h.split && (
                <dd className="text-[11px] text-muted">
                  <span className={num}>{formatCount(h.split.onSite)}</span> {H.onSite} · <span className={num}>{formatCount(h.split.notArrived)}</span> {H.notArrived}
                </dd>
              )}
            </div>
          );
        })}
      </dl>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announced}
      </p>
    </section>
  );
}

/** Crowd comfort of the run so far (level of service, minutes at E or worse, waiting outside). Absent for runs without the metric. */
export function CrowdCard({ crowd, clock }: { crowd: CrowdMetrics; clock: ClockInfo }) {
  return (
    <Section id="crowd-heading" title={strings.crowd.heading} hint={strings.crowd.hint} collapsible>
      <CrowdSummary crowd={crowd} formatAt={(t) => formatRelativeClock(t, clock.anchor, clock.fixedStart)} />
    </Section>
  );
}

/** The worst lane right now: one line with a pressure stripe, and "+1 lane". */
export function WorstLane({ name, queue, onAddLane, addDisabled }: { name: string | null; queue: number; onAddLane?: () => void; addDisabled?: boolean }) {
  const W = strings.worstLane;
  const calm = name === null;
  const level = calm ? 0 : pressureLevel(queuePressure(queue));
  return (
    <section className={`${cardBase} relative flex items-center gap-3 overflow-hidden py-2.5 pr-2.5 pl-4`} aria-labelledby="worst-lane-heading">
      <span className={`absolute inset-y-0 left-0 w-1 ${pressureBg[level]}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <h2 id="worst-lane-heading">
          <span className="eyebrow">{W.heading}</span>
        </h2>
        <p className="mt-0.5 truncate text-sm font-medium">
          {calm ? (
            <span className="text-muted">{W.none}</span>
          ) : (
            <>
              {name}
              <span className="text-subtle"> · </span>
              <span className={`${num} font-semibold ${pressureText[level]}`}>{formatCount(queue)}</span> <span className="font-normal text-muted">{W.queue}</span>
            </>
          )}
        </p>
        <PressureMeter className="mt-1.5" u={calm ? 0 : queuePressure(queue)} level={level} />
      </div>
      {!calm && onAddLane && (
        <button type="button" className={btnSmall} onClick={onAddLane} disabled={addDisabled} title={W.addLaneHint}>
          {W.addLane}
        </button>
      )}
    </section>
  );
}

const SHOWN_STATES = [AgentState.Pending, AgentState.Walking, AgentState.Queuing, AgentState.InService, AgentState.Inside, AgentState.TurnedAway] as const;
/** With cars or departures, people can also be in a car on the way out, or gone. */
const SHOWN_STATES_LEAVING = [AgentState.Pending, AgentState.Walking, AgentState.Queuing, AgentState.InService, AgentState.Inside, AgentState.Driving, AgentState.Departed, AgentState.TurnedAway] as const;
const STATE_KEYS = { 0: "Pending", 1: "Walking", 2: "Queuing", 3: "InService", 4: "Inside", 5: "Driving", 7: "Departed", 8: "TurnedAway" } as const;

/**
 * People per state, as a compact two-column grid whose shapes double as the map key for people.
 * `time` (scenario s of these counts) is exposed as data-time for the end-to-end tests.
 */
export function StateCounts({ counts, time, cars = false, leaving = false }: { counts: number[]; time: number; cars?: boolean; leaving?: boolean }) {
  return (
    <Section id="states-heading" title={strings.states.heading} collapsible data-time={time}>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
        {(cars || leaving ? SHOWN_STATES_LEAVING : SHOWN_STATES).map((s) => {
          const shape = stateShape(s);
          const label = s === AgentState.Pending && cars ? strings.states.PendingWithCars : strings.states[STATE_KEYS[s]];
          return (
            <div key={s} className={`flex min-w-0 items-center gap-2 ${s === AgentState.Pending ? "col-span-2" : ""}`}>
              <span className="flex w-3 shrink-0 justify-center">{shape && <ShapeIcon shape={shape.shape} color={shape.css} size={10} />}</span>
              <dt className="min-w-0 flex-1 truncate text-xs text-muted" title={label}>
                {label}
              </dt>
              <dd className={`${num} text-sm text-fg`}>{formatCount(counts[s] ?? 0)}</dd>
            </div>
          );
        })}
      </dl>
    </Section>
  );
}

/** How many lanes the collapsed list shows (the longest queues). */
const TOP_LANES = 5;

export function LaneTable({ lanes, states, names, selected, onSelect }: { lanes: LaneLayout[]; states: LaneLive[]; names: Map<number, string>; selected: number | null; onSelect: (laneId: number) => void }) {
  const T = strings.lanes;
  const [all, setAll] = useState(false);
  const q = (l: LaneLayout) => states[l.laneId]?.queueLength ?? 0;
  const many = lanes.length > TOP_LANES;
  // Collapsed: the longest queues first (ties in lane order); expanded: every lane in lane order.
  const shown = !many || all ? lanes : [...lanes].sort((a, b) => q(b) - q(a) || a.laneId - b.laneId).slice(0, TOP_LANES);
  return (
    <Section id="lanes-heading" title={T.heading} hint={T.clickHint} collapsible right={<span className={`${num} text-xs text-subtle`}>{lanes.length}</span>}>
      <table className="w-full text-sm">
        <thead className="sr-only">
          <tr>
            <th>{T.laneColumn}</th>
            <th>{T.queueColumn}</th>
            <th>{T.statusColumn}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((lane) => {
            const s = states[lane.laneId];
            const n = s?.queueLength ?? 0;
            const isSel = selected === lane.laneId;
            const level = pressureLevel(queuePressure(n));
            return (
              <tr key={lane.laneId} className={isSel ? "bg-accent-soft" : ""}>
                <td className="max-w-0 py-1 pr-2 pl-1">
                  <button type="button" aria-pressed={isSel} onClick={() => onSelect(lane.laneId)} className={`block w-full truncate text-left text-[13px] hover:text-accent ${isSel ? "text-accent" : "text-fg"}`}>
                    {names.get(lane.laneId)}
                  </button>
                </td>
                <td className="w-[42%] py-1">
                  <div className="flex items-center gap-2">
                    <div className="pressure-bar flex-1" style={pressureStyle(queuePressure(n))} />
                    <span className={`${num} w-7 text-right text-[13px] ${n > 0 ? pressureText[level] : "text-subtle"}`}>{n}</span>
                  </div>
                </td>
                <td className="w-0 py-1 pr-1 pl-1.5 text-right whitespace-nowrap">
                  {lane.manual && <ManualBadge />}
                  {s?.failed ? <span className={chipBad}>✕ {T.failed}</span> : s && !s.open ? <span className={chip}>{T.closed}</span> : <span className="sr-only">{T.open}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {many && (
        <button type="button" className={`${btnGhost} mt-1 h-7 px-1.5 text-xs`} aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? T.showTop(TOP_LANES) : T.showAll(lanes.length)}
        </button>
      )}
    </Section>
  );
}

export function ParametersList({ rows }: { rows: ParameterRow[] }) {
  const P = strings.parameters;
  return (
    <Section id="parameters-heading" title={P.heading} hint={P.intro} collapsible defaultOpen={false}>
      <dl className="grid gap-1.5 text-xs">
        {rows.map((r) => (
          <div key={r.key} className="flex flex-wrap items-center justify-between gap-x-2">
            <dt className="text-muted">{r.label}</dt>
            <dd className="flex items-center gap-1.5 font-mono text-fg">
              {r.value}
              {r.assumed && <span className={`${chipWarn} font-sans`}>{P.assumed}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

export function ClockDisplay({ time, clock, phase, live = false }: { time: number; clock: ClockInfo; phase?: EventPhase; live?: boolean }) {
  const C = strings.clock;
  return (
    <Readout clock={formatRelativeClock(time, clock.anchor, clock.fixedStart)} secondary={formatWallClock(clock.referenceClock, time, true)} live={live} label={C.eventClock}>
      {phase && (
        <span aria-label={C.phaseLabel} data-phase={phase}>
          <StoryChip tone={phase === "departures" ? "accent" : undefined}>{C.phases[phase]}</StoryChip>
        </span>
      )}
    </Readout>
  );
}

export function ManualBadge() {
  return (
    <span className={`${chip} ml-1 px-1.5 py-0 text-[10px] uppercase`} title={strings.lanes.manualHint}>
      {strings.lanes.manualBadge}
    </span>
  );
}

/** Capacity in people per hour next to peak demand per hour, and when the crunch ends (review E1): one row per stage. */
export function CapacityTable({
  elements,
  names,
  clock,
  onAddLane,
  addDisabled,
}: {
  elements: readonly ElementReport[];
  names: (id: string) => string;
  clock: ClockInfo;
  onAddLane: (elementId: string) => void;
  addDisabled: boolean;
}) {
  const C = strings.capacity;
  const below = (e: ElementReport) => (e.below85At !== null ? formatRelativeClock(e.below85At, clock.anchor, clock.fixedStart) : e.peakUtilisation < 0.85 ? C.neverAbove : C.notYet);
  return (
    <Section id="capacity-heading" title={C.heading} hint={C.intro} collapsible>
      <table className="w-full text-sm">
        <thead className="sr-only">
          <tr>
            <th>{C.element}</th>
            <th>{C.peakUtilisation}</th>
            <th>{C.addLane}</th>
          </tr>
        </thead>
        <tbody>
          {elements.map((e) => {
            const over = e.peakDemandPerHour > e.capacityPerHour;
            const level = over ? 4 : pressureLevel(e.peakUtilisation);
            return (
              <tr
                key={e.elementId}
                className="border-t border-line/60 first:border-t-0"
                title={`${C.capacity} ${formatCount(e.capacityPerHour)}${C.perHour} · ${C.peakDemand} ${formatCount(e.peakDemandPerHour)}${C.perHour} · ${C.below85}: ${below(e)}`}
              >
                <td className="max-w-0 py-2 pr-3">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium">{names(e.elementId)}</span>
                    <span className={`${chip} shrink-0 px-1.5 py-0`}>
                      <span className={num}>{e.laneCount}</span> {C.lanes.toLowerCase()}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <div className="pressure-bar flex-1" style={pressureStyle(e.peakUtilisation)} />
                    <span className={`${num} w-9 text-right text-xs ${pressureText[level]}`}>{formatPercent(e.peakUtilisation)}</span>
                    <span className={`w-16 font-mono text-[10.5px] ${pressureText[level]}`}>{levelWord(level)}</span>
                    {over && (
                      <span className={`${chipBad} px-1.5 py-0`} title={C.overHint}>
                        {C.over}
                      </span>
                    )}
                  </div>
                </td>
                <td className="w-0 py-2 text-right align-middle">
                  <button type="button" className={btnSmall} onClick={() => onAddLane(e.elementId)} disabled={addDisabled} aria-label={`${C.addLaneLabel} ${names(e.elementId)}`} title={strings.worstLane.addLaneHint}>
                    {C.addLane}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <details className={`${details} mt-2`}>
        <summary className={detailsSummary}>
          <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
          {C.numbers}
        </summary>
        <div className="overflow-x-auto px-3 pb-2">
          <table className="w-full text-xs tabular">
            <thead>
              <tr>
                <th className={th}>{C.element}</th>
                <th className={`${th} text-right`}>{C.capacity}</th>
                <th className={`${th} text-right`}>{C.peakDemand}</th>
                <th className={`${th} pr-0 text-right`}>&lt;85%</th>
              </tr>
            </thead>
            <tbody>
              {elements.map((e) => (
                <tr key={e.elementId} className="border-t border-line/60">
                  <td className="max-w-[7rem] truncate py-1 pr-2">{names(e.elementId)}</td>
                  <td className={`${num} py-1 pr-2 text-right`}>{formatCount(e.capacityPerHour)}</td>
                  <td className={`${num} py-1 pr-2 text-right ${e.peakDemandPerHour > e.capacityPerHour ? "font-semibold text-bad" : ""}`}>{formatCount(e.peakDemandPerHour)}</td>
                  <td className={`${num} py-1 text-right text-muted`}>{below(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Section>
  );
}

interface PeriodRow {
  started: number;
  meanWait: number;
  p95Wait: number;
  queueWait: { mean: number; p95: number };
  utilisation: number;
}

function PeriodCells({ p }: { p: PeriodRow }) {
  return (
    <>
      <td className="py-1 pr-2 text-right">{formatCount(p.started)}</td>
      <td className="py-1 pr-2 text-right">
        {formatDuration(p.meanWait)} / {formatDuration(p.p95Wait)}
      </td>
      <td className="py-1 pr-2 text-right">
        {formatDuration(p.queueWait.mean)} / {formatDuration(p.queueWait.p95)}
      </td>
      <td className="py-1 text-right">{formatPercent(p.utilisation)}</td>
    </>
  );
}

/** Waits at a lane (spec 4.5): three KPIs for the whole run, the split before/after the start in a disclosure. */
export function LaneWaits({ report }: { report: LaneReport }) {
  const W = strings.laneWaits;
  const m = report.metrics;
  const periods: { label: string; p: LanePeriod }[] = [];
  if (report.beforeStart) periods.push({ label: W.beforeStart, p: report.beforeStart });
  if (report.afterStart) periods.push({ label: W.afterStart, p: report.afterStart });
  return (
    <div className="mt-3">
      <dl className="grid grid-cols-3 gap-2">
        <div className="flex flex-col gap-1">
          <dt className="eyebrow">{W.started}</dt>
          <dd>
            <KpiValue text={formatCount(m.started)} small />
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="eyebrow">{W.p95}</dt>
          <dd>
            <KpiValue text={formatDuration(m.p95Wait)} small level={pressureLevel(m.p95Wait / 1500)} />
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="eyebrow">{W.utilisation}</dt>
          <dd>
            <KpiValue text={formatPercent(m.utilisation)} small level={pressureLevel(m.utilisation)} />
          </dd>
        </div>
      </dl>
      <details className={`${details} mt-3`}>
        <summary className={detailsSummary}>
          <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
          {W.byPeriod}
          <span className="ml-auto inline-flex" onClick={(e) => e.preventDefault()}>
            <InfoTip text={W.note} />
          </span>
        </summary>
        <div className="overflow-x-auto px-3 pb-2">
          <table className="w-full text-left font-mono text-xs tabular-nums">
            <caption className="sr-only">{W.heading}</caption>
            <thead>
              <tr>
                <th className={th}>{W.period}</th>
                <th className={`${th} text-right`}>{W.started}</th>
                <th className={`${th} text-right`}>{W.wait}</th>
                <th className={`${th} text-right`}>{W.queueWait}</th>
                <th className={`${th} pr-0 text-right`}>{W.utilisation}</th>
              </tr>
            </thead>
            <tbody>
              {periods.map(({ label, p }) => (
                <tr key={label} className="border-t border-line/60">
                  <td className="py-1 pr-2 font-sans">{label}</td>
                  <PeriodCells p={p} />
                </tr>
              ))}
              <tr className="border-t border-line">
                <td className="py-1 pr-2 font-sans">{W.wholeRun}</td>
                <PeriodCells p={{ started: m.started, meanWait: m.meanWait, p95Wait: m.p95Wait, queueWait: report.queueWait, utilisation: m.utilisation }} />
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
