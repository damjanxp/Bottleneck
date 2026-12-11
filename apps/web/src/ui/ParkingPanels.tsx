import { AgentState } from "@bottleneck/engine";
import { CAR_STYLES, type CarShape } from "../render/palette.ts";
import { formatCount, formatDuration, formatPercent, formatRelativeClock } from "../sim/format.ts";
import { CAR_STATES, carsOnSite, type BarrierRow, type LotRow, type ParkingHeadlines } from "../sim/parking.ts";
import { strings } from "../strings.ts";
import { KpiValue, Section, type ClockInfo } from "./Panels.tsx";
import { btnSmall, card, chip, chipBad, num, panel, pressureLevel, pressureStyle, pressureText } from "./styles.ts";

/** Small SVG of a car marker, matching the renderer's shapes (nose to the right). */
export function CarIcon({ shape, color }: { shape: CarShape; color: string }) {
  let el;
  switch (shape) {
    case "arrow":
      el = <polygon points="1,2 12,2 17,6 12,10 1,10" fill={color} />;
      break;
    case "stopped":
      el = (
        <>
          <rect x="1" y="2" width="16" height="8" fill={color} />
          <rect x="6" y="3.5" width="1.6" height="5" fill="#fff" />
          <rect x="10" y="3.5" width="1.6" height="5" fill="#fff" />
        </>
      );
      break;
    case "parked":
      el = <rect x="1" y="2" width="16" height="8" rx="1.5" fill={color} opacity="0.85" />;
      break;
    case "striped":
      el = (
        <>
          <polygon points="1,2 12,2 17,6 12,10 1,10" fill={color} />
          <rect x="2.5" y="5.2" width="9" height="1.6" fill="#fff" />
        </>
      );
      break;
  }
  return (
    <svg aria-hidden="true" width="18" height="12" viewBox="0 0 18 12" className="inline-block shrink-0">
      {el}
    </svg>
  );
}

const carStyle = (key: string) => CAR_STYLES.find((s) => s.key === key);

function carIconFor(state: number) {
  const key = state === AgentState.Driving ? "CarDriving" : state === AgentState.Parked ? "CarParked" : state === AgentState.Diverted ? "CarDiverted" : null;
  const s = key ? carStyle(key) : undefined;
  return s ? <CarIcon shape={s.shape} color={s.css} /> : null;
}

const CAR_STATE_KEYS = { [AgentState.Pending]: "Pending", [AgentState.Driving]: "Driving", [AgentState.Diverted]: "Diverted", [AgentState.Parked]: "Parked", [AgentState.Departed]: "Departed", [AgentState.TurnedAway]: "TurnedAway" } as const;

/** Cars per state, as a compact grid like people per state. The rows carry data-car-state for the end-to-end tests. */
export function CarCounts({ counts }: { counts: number[] }) {
  const C = strings.cars;
  const onSite = carsOnSite(counts);
  return (
    <Section
      id="cars-heading"
      title={C.heading}
      collapsible
      right={
        <span className="text-xs text-subtle" data-cars-on-site={onSite}>
          <span className={`${num} text-fg`}>{formatCount(onSite)}</span> {C.onSite}
        </span>
      }
    >
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
        {CAR_STATES.map((s) => (
          <div key={s} className={`flex min-w-0 items-center gap-2 ${s === AgentState.Pending ? "col-span-2" : ""}`} data-car-state={CAR_STATE_KEYS[s]}>
            <span className="flex w-[18px] shrink-0 justify-center">{carIconFor(s)}</span>
            <dt className="min-w-0 flex-1 truncate text-xs text-muted" title={C[CAR_STATE_KEYS[s]]}>
              {C[CAR_STATE_KEYS[s]]}
            </dt>
            <dd className={`${num} text-sm text-fg`}>{formatCount(counts[s] ?? 0)}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

/** Queue length (m) that counts as jammed for a car queue on the pressure ramp (presentation only). */
const JAMMED_METRES = 200;

/** The parking headline numbers (spec 4.4, 4.5) as KPI tiles: time until empty, exit and entry queues, cars turned away. */
export function ParkingHeadlineCard({ h, names, clock, hero = false }: { h: ParkingHeadlines; names: (id: string) => string; clock: ClockInfo; hero?: boolean }) {
  const H = strings.parkingHeadline;
  const t = h.timeToEmpty;
  const empty = t.status === "empty" && t.seconds !== null ? formatDuration(t.seconds) : t.status === "notYet" ? H.notYet : t.status === "notEmpty" ? H.notEmpty : H.noDepartures;
  const when = (at: number) => formatRelativeClock(at, clock.anchor, clock.fixedStart);
  const tile = "flex min-w-0 flex-col gap-1.5";
  const sub = "truncate text-[11px] text-muted";
  return (
    <section className={hero ? `${panel} p-4` : card} aria-labelledby="parking-headline-heading">
      <h2 id="parking-headline-heading" className="sr-only">
        {strings.lots.heading}
      </h2>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
        <div className={tile} data-headline="timeToEmpty" data-status={t.status}>
          <dt className="eyebrow leading-snug">{H.timeToEmpty}</dt>
          <dd>
            <KpiValue text={empty} />
          </dd>
          {t.lotId && t.status === "empty" && <dd className={sub}>{names(t.lotId)}</dd>}
        </div>
        <div className={tile} data-headline="turnedAway">
          <dt className="eyebrow leading-snug">{H.turnedAway}</dt>
          <dd>
            <KpiValue text={`${formatCount(h.turnedAwayCars)} / ${formatCount(h.divertedCars)}`} level={h.turnedAwayCars > 0 ? 4 : h.divertedCars > 0 ? 2 : 0} />
          </dd>
          <dd className={sub}>{H.cars}</dd>
        </div>
        {h.longestExitQueue && (
          <div className={tile} data-headline="longestExitQueue">
            <dt className="eyebrow leading-snug">{H.longestExitQueue}</dt>
            <dd>
              <KpiValue text={`${formatCount(h.longestExitQueue.metres)} m`} small level={pressureLevel(h.longestExitQueue.metres / JAMMED_METRES)} />
              <span className="ml-1.5 text-xs text-muted">
                <span className={num}>{formatCount(h.longestExitQueue.cars)}</span> {H.cars}
              </span>
            </dd>
            <dd className={sub}>
              {names(h.longestExitQueue.barrierId)}
              {h.longestExitQueue.at !== null && h.longestExitQueue.cars > 0 ? `, ${when(h.longestExitQueue.at)}` : ""}
            </dd>
          </div>
        )}
        {h.longestEntryQueue && (
          <div className={tile} data-headline="longestEntryQueue">
            <dt className="eyebrow leading-snug">{H.longestEntryQueue}</dt>
            <dd>
              <KpiValue text={`${formatCount(h.longestEntryQueue.metres)} m`} small level={h.entryReachedPublicRoad ? 4 : pressureLevel(h.longestEntryQueue.metres / JAMMED_METRES)} />
              <span className="ml-1.5 text-xs text-muted">
                <span className={num}>{formatCount(h.longestEntryQueue.cars)}</span> {H.cars}
              </span>
            </dd>
            <dd className={h.entryReachedPublicRoad ? "text-[11px] font-semibold text-p4" : sub}>
              {h.entryReachedPublicRoad ? `▲ ${names(h.entryReachedPublicRoad.barrierId)}: ${H.reachedPublicRoad} ${when(h.entryReachedPublicRoad.at)}` : H.stayedOnSite}
            </dd>
          </div>
        )}
      </dl>
    </section>
  );
}

export function LotTable({ rows, onClose, closeDisabled, onCharts, chartsFor }: { rows: LotRow[]; onClose: (lotId: string) => void; closeDisabled: boolean; onCharts: (lotId: string) => void; chartsFor: string | null }) {
  const T = strings.lots;
  return (
    <Section id="lots-heading" title={T.heading} hint={T.closeHint} collapsible>
      <ul className="flex flex-col">
        {rows.map((r) => (
          <li key={r.lotId} className="border-t border-line/60 py-2 first:border-t-0 first:pt-0" data-lot={r.lotId}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{r.name}</span>
              {r.closed && <span className={chipBad}>✕ {T.closed}</span>}
              <span className={`${num} text-[13px]`} data-lot-used={r.occupied}>
                {formatCount(r.occupied)}
                <span className="text-subtle"> / {formatCount(r.stalls)}</span>
              </span>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <div className="pressure-bar flex-1" style={pressureStyle(r.share)} />
              <span className={`${num} w-9 text-right text-xs ${pressureText[pressureLevel(r.share)]}`}>{formatPercent(r.share)}</span>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
                <span className={num}>{formatCount(r.free)}</span> {T.free}
                {r.maxOccupancy !== null && (
                  <>
                    {" · "}
                    <span className={num}>{formatCount(r.maxOccupancy)}</span> {T.maxOccupancy}
                  </>
                )}
                {r.turnedAway !== null && r.turnedAway > 0 && (
                  <>
                    {" · "}
                    <span className={`${num} text-p4`}>{formatCount(r.turnedAway)}</span> {T.turnedAway}
                  </>
                )}
              </span>
              <button type="button" className={btnSmall} onClick={() => onClose(r.lotId)} disabled={closeDisabled || r.closed} title={T.closeHint}>
                {T.closeNow}
              </button>
              <button type="button" className={btnSmall} aria-pressed={chartsFor === r.lotId} onClick={() => onCharts(r.lotId)}>
                {chartsFor === r.lotId ? T.hideCharts : T.charts}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export function BarrierTable({ rows, clock, onCharts, chartsFor }: { rows: BarrierRow[]; clock: ClockInfo; onCharts: (barrierId: string) => void; chartsFor: string | null }) {
  const T = strings.barriers;
  return (
    <Section id="barriers-heading" title={T.heading} hint={T.note} collapsible defaultOpen={false}>
      <ul className="flex flex-col">
        {rows.map((r) => {
          const level = r.reachedPublicRoadAt !== null ? 4 : pressureLevel((r.maxQueueMetres ?? 0) / JAMMED_METRES);
          return (
            <li key={r.barrierId} className="border-t border-line/60 py-2 first:border-t-0 first:pt-0" data-barrier={r.barrierId}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{r.name}</span>
                <span className={`${chip} px-1.5 py-0`}>{r.kind === "entry" ? T.entry : T.exit}</span>
                <span className="text-xs text-muted" title={T.waiting}>
                  <span className={`${num} text-[13px] text-fg`} data-barrier-waiting={r.waiting}>
                    {formatCount(r.waiting)}
                  </span>{" "}
                  {T.cars}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-[11px] text-muted">
                <span className="min-w-0 flex-1 truncate">
                  <span className={num}>
                    {r.busyLanes}/{r.laneCount}
                  </span>{" "}
                  {T.busy}
                  {r.maxQueueMetres !== null && (
                    <>
                      {" · "}
                      {T.maxQueue.toLowerCase()} <span className={`${num} ${pressureText[level]}`}>{formatCount(r.maxQueueMetres)} {T.metres}</span>
                      {r.maxQueueCars !== null && (
                        <>
                          {" "}
                          (<span className={num}>{formatCount(r.maxQueueCars)}</span> {T.cars})
                        </>
                      )}
                    </>
                  )}
                </span>
                <button type="button" className={btnSmall} aria-pressed={chartsFor === r.barrierId} onClick={() => onCharts(r.barrierId)}>
                  {chartsFor === r.barrierId ? strings.lots.hideCharts : strings.lots.charts}
                </button>
              </div>
              {r.reachedPublicRoadAt !== null && (
                <span className={`${chipBad} mt-1.5`}>
                  ▲ {T.reachedPublicRoad} {formatRelativeClock(r.reachedPublicRoadAt, clock.anchor, clock.fixedStart)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
