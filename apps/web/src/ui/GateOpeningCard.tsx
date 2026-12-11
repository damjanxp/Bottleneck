import { useEffect, useRef, useState } from "react";
import { GATE_CANDIDATES, GATE_TARGETS, formatMinutes, gateRound, hasFixedStart, latestOpening, onTimeInside, searchable, type GatePoint } from "../compare/gateOpening.ts";
import type { CompareEntry } from "../compare/plan.ts";
import { RunPool } from "../compare/runPool.ts";
import { venueById } from "../library/catalog.ts";
import { formatPercent, formatWallClock } from "../sim/format.ts";
import { strings } from "../strings.ts";
import { IconChevron, InfoTip, QueueLoader } from "./icons.tsx";
import { btn, cardTitle, details, detailsSummary, panel, select, th } from "./styles.ts";

const G = strings.compare.gate;

interface Search {
  target: number;
  points: Record<number, GatePoint[]>;
  /** Share of everyone arriving after the start, per entry (the same for every opening). */
  late: Record<number, number>;
  running: boolean;
  runs: number;
}

/** E6 (D-076): the latest gate opening per scenario, computed in this browser; shown first in the comparison. */
export function GateOpeningCard({ entries }: { entries: readonly CompareEntry[] }) {
  const [target, setTarget] = useState<number>(0.95);
  const [search, setSearch] = useState<Search | null>(null);
  const pool = useRef<RunPool | null>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
      pool.current?.dispose();
    },
    [],
  );
  // A new comparison (other entries) clears the old answer.
  const key = entries.map((e) => e.key).join("|");
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setSearch(null);
  }

  if (!entries.some((e) => hasFixedStart(e.scenario))) return null;

  const start = () => {
    pool.current?.dispose();
    const gen = ++generation.current;
    const t = target;
    const points: Record<number, GatePoint[]> = {};
    const late: Record<number, number> = {};
    let runs = 0;
    setSearch({ target: t, points: {}, late: {}, running: true, runs: 0 });
    const round = (r: number, searching: Set<number>) => {
      const jobs = gateRound(entries, searching, r);
      if (jobs.length === 0 || gen !== generation.current) {
        if (gen === generation.current) setSearch({ target: t, points: { ...points }, late: { ...late }, running: false, runs });
        return;
      }
      const next = new Set(searching);
      pool.current = new RunPool(jobs, (job) => venueById(job.scenario.venueId) as NonNullable<ReturnType<typeof venueById>>, {
        onProgress: () => {},
        onResult: (res) => {
          const job = jobs[res.jobId];
          if (!job || gen !== generation.current) return;
          const share = onTimeInside(res.metrics);
          points[job.entryIndex] = [...(points[job.entryIndex] ?? []), { minutes: job.minutes, share }];
          late[job.entryIndex] = (res.metrics.notYetArrivedAtStart ?? 0) / Math.max(1, res.metrics.agentCount);
          if (share < t) next.delete(job.entryIndex);
          runs++;
          setSearch({ target: t, points: { ...points }, late: { ...late }, running: true, runs });
        },
        onError: (jobId) => {
          const job = jobs[jobId];
          if (job) next.delete(job.entryIndex);
        },
        onDone: (cancelled) => {
          if (gen !== generation.current) return;
          if (cancelled) setSearch({ target: t, points: { ...points }, late: { ...late }, running: false, runs });
          else round(r + 1, next);
        },
      });
    };
    round(0, searchable(entries));
  };

  const finished = search !== null && !search.running;
  const shown = entries.map((e, i) => ({ entry: e, points: search?.points[i] ?? [], late: search?.late[i] ?? 0 })).filter((x) => x.points.length > 0);
  const lateShare = shown[0]?.late ?? 0;

  return (
    <section className={panel} aria-labelledby="gate-opening-heading" data-testid="gate-opening">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="gate-opening-heading" className={`${cardTitle} flex items-center gap-1.5 text-base`}>
          {G.heading}
          <InfoTip text={G.intro} />
        </h2>
        <label className="ml-auto flex items-center gap-2 text-xs text-muted">
          {G.target}
          <select className={`${select} h-7 font-mono text-xs`} value={target} onChange={(e) => setTarget(Number(e.target.value))} aria-label={G.target}>
            {GATE_TARGETS.map((t) => (
              <option key={t} value={t}>
                {formatPercent(t)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={btn} onClick={start} disabled={search?.running === true}>
          {G.find}
        </button>
      </div>
      {search?.running && (
        <div className="mt-3 flex items-center gap-3 text-sm text-muted" role="status">
          <QueueLoader />
          {G.running(search.runs)}
        </div>
      )}
      {finished && search && (
        <div className="mt-3 flex flex-col gap-2">
          <ul className="flex flex-col gap-1" aria-live="polite">
            {shown.map(({ entry, points }) => {
              const latest = latestOpening(points, search.target);
              const s = entry.scenario;
              if (latest === null) {
                const best = Math.max(...points.map((p) => p.share));
                return (
                  <li key={entry.key} className="rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-sm font-medium" data-testid="gate-answer">
                    {G.never(entry.label, formatPercent(best, 1))}
                  </li>
                );
              }
              const clock = formatWallClock(s.timeline.referenceClock, (s.timeline.eventStart as number) - latest * 60);
              return (
                <li key={entry.key} className="rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 font-display text-[15px] font-semibold" data-testid="gate-answer">
                  {G.answer(entry.label, formatMinutes(latest), clock)}
                </li>
              );
            })}
          </ul>
          {lateShare > 0 && <p className="text-xs text-muted">{G.latecomers(formatPercent(lateShare, 1))}</p>}
          <details className={details}>
            <summary className={detailsSummary}>
              <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
              {G.tableLabel}
              <span className="ml-auto inline-flex" onClick={(e) => e.preventDefault()}>
                <InfoTip text={G.stopNote} />
              </span>
            </summary>
            <table className="mx-3 mb-2 w-[calc(100%-1.5rem)] text-left text-xs tabular-nums" aria-label={G.tableLabel}>
              <thead>
                <tr>
                  <th className={th}>{G.opening}</th>
                  {shown.map(({ entry }) => (
                    <th key={entry.key} className={`${th} text-right`}>
                      {entry.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {GATE_CANDIDATES.map((m) => (
                  <tr key={m} className="border-t border-line/60">
                    <td className="py-0.5 pr-2">{formatMinutes(m)}</td>
                    {shown.map(({ entry, points }) => {
                      const p = points.find((q) => q.minutes === m);
                      return (
                        <td key={entry.key} className={`py-0.5 pr-2 text-right font-mono ${p ? (p.share >= search.target ? "text-ok" : "text-bad") : "text-subtle"}`}>
                          {p ? formatPercent(p.share, 1) : "·"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </div>
      )}
    </section>
  );
}
