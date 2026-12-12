import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { Scenario } from "@bottleneck/schema";
import type { ComparePreset } from "../App.tsx";
import type { RunResult } from "../batchProtocol.ts";
import { MAX_ENTRIES, MAX_SEEDS, planJobs, venueIds, type CompareEntry, type Job } from "../compare/plan.ts";
import { RunPool, poolSize } from "../compare/runPool.ts";
import { capacityRows, endNotes, measureRows } from "../compare/table.ts";
import { formatValue, VERDICT_WORDS, type Difference } from "../compare/measures.ts";
import { builtInChoices, knownVenues, userChoices, venueById } from "../library/catalog.ts";
import { useRemoteVenues } from "../library/remoteVenues.ts";
import type { LibraryEntry } from "../library/storage.ts";
import { formatCount, formatPercent } from "../sim/format.ts";
import { elementName } from "../sim/parameters.ts";
import { strings } from "../strings.ts";
import { GateOpeningCard } from "./GateOpeningCard.tsx";
import { IconChevron, InfoTip, QueueLoader } from "./icons.tsx";
import { btnGhost, btnIcon, btnPrimary, btnSmall, card, cardTitle, chipAccent, chipBad, chipWarn, details, detailsSummary, input, kpi, kpiLabel, kpiUnit, labelText, noticeWarn, panel, pressureLevel, pressureStyle, pressureText, td, th, verdictClass, verdictSymbol } from "./styles.ts";

const CompareCharts = lazy(() => import("./CompareCharts.tsx").then((m) => ({ default: m.CompareCharts })));

const C = strings.compare;

interface RunState {
  status: "running" | "done" | "cancelled";
  entries: CompareEntry[];
  jobs: Job[];
  paired: boolean;
  results: Record<number, RunResult>;
  progress: Record<number, number>;
  errors: string[];
  startedAt: number;
  finishedAt: number | null;
  workers: number;
}

/** Comparison of up to four scenarios, and multi-seed batches (spec 6.3). */
/** E6: the answer of a finished server gate-opening sweep for this venue, shown first. */
export interface CompareLeadLine {
  main: string;
  detail: string;
}

export function CompareView({ venueId, entries: libraryEntries, preset, onSave, leadLine = null }: { venueId: string; entries: readonly LibraryEntry[]; preset: ComparePreset | null; onSave: (s: Scenario) => void; leadLine?: CompareLeadLine | null }) {
  const [adhoc, setAdhoc] = useState<CompareEntry[]>([]);
  const [slots, setSlots] = useState<string[]>(() => builtInChoices(venueId).slice(0, 2).map((c) => c.key));
  const [seeds, setSeeds] = useState(1);
  const [sameSeeds, setSameSeeds] = useState(true);
  const [run, setRun] = useState<RunState | null>(null);
  const [lastPreset, setLastPreset] = useState<number | null>(null);
  const [autoRun, setAutoRun] = useState(false);
  const poolRef = useRef<RunPool | null>(null);
  const remote = useRemoteVenues();

  // A request from another section ("+1 lane", "Batch: 5 seeds", "Compare"): set it up and run it.
  if (preset && preset.nonce !== lastPreset) {
    setLastPreset(preset.nonce);
    const extra = preset.entries.filter((e) => e.key.startsWith("adhoc:"));
    setAdhoc((cur) => [...cur.filter((a) => !extra.some((x) => x.key === a.key)), ...extra]);
    setSlots(preset.entries.slice(0, MAX_ENTRIES).map((e) => e.key));
    setSeeds(Math.min(MAX_SEEDS, Math.max(1, preset.seeds)));
    setAutoRun(true);
  }

  const options: (CompareEntry & { venueId: string })[] = useMemo(() => {
    const fromChoices = [...builtInChoices(), ...userChoices(libraryEntries)].map((c) => ({ key: c.key, label: c.label, scenario: c.scenario, venueId: c.venueId }));
    return [...adhoc.map((a) => ({ ...a, venueId: a.scenario.venueId })), ...fromChoices];
    // `remote`: a shared venue's scenarios come from builtInChoices() via the remote-venue store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adhoc, libraryEntries, remote]);
  const chosen = slots.map((k) => options.find((o) => o.key === k)).filter((o): o is (typeof options)[number] => o !== undefined);
  const venuesDiffer = venueIds(chosen).length > 1;
  const unknownVenues = venueIds(chosen).filter((id) => !venueById(id));

  const start = () => {
    poolRef.current?.dispose();
    if (chosen.length === 0 || unknownVenues.length > 0) return;
    const ents: CompareEntry[] = chosen.map((o) => ({ key: o.key, label: o.label, scenario: o.scenario }));
    const jobs = planJobs(ents, seeds, sameSeeds);
    const state: RunState = { status: "running", entries: ents, jobs, paired: sameSeeds, results: {}, progress: {}, errors: [], startedAt: performance.now(), finishedAt: null, workers: poolSize(jobs.length) };
    setRun(state);
    poolRef.current = new RunPool(jobs, (job) => venueById(job.scenario.venueId) as NonNullable<ReturnType<typeof venueById>>, {
      onProgress: (jobId, fraction) => setRun((r) => (r && r.jobs === jobs ? { ...r, progress: { ...r.progress, [jobId]: fraction } } : r)),
      onResult: (result) => setRun((r) => (r && r.jobs === jobs ? { ...r, results: { ...r.results, [result.jobId]: result }, progress: { ...r.progress, [result.jobId]: 1 } } : r)),
      onError: (jobId, message) => setRun((r) => (r && r.jobs === jobs ? { ...r, errors: [...r.errors, `${ents[jobs[jobId]?.entryIndex ?? 0]?.label ?? ""} (seed ${jobs[jobId]?.seed}): ${message}`] } : r)),
      onDone: (cancelled) => setRun((r) => (r && r.jobs === jobs ? { ...r, status: cancelled ? "cancelled" : "done", finishedAt: performance.now() } : r)),
    });
  };

  useEffect(() => {
    if (!autoRun) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot start requested by another section
    setAutoRun(false);
    start();
    // `start` reads the state this render set up; it is not a dependency on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun]);

  useEffect(() => () => poolRef.current?.dispose(), []);

  const done = run ? Object.keys(run.results).length : 0;
  const total = run?.jobs.length ?? 0;
  const fraction = run && total > 0 ? run.jobs.reduce((s, j) => s + (run.progress[j.jobId] ?? 0), 0) / total : 0;

  const setSlot = (k: number, key: string) => setSlots((s) => s.map((x, i) => (i === k ? key : x)));
  const optionGroups: { label: string; items: typeof options }[] = [
    { label: C.fromSimulation, items: options.filter((o) => o.key.startsWith("adhoc:")) },
    ...knownVenues().map((v) => ({ label: `${v.title}: ${v.remote ? strings.share.serverScenarios : strings.library.builtIn}`, items: options.filter((o) => (o.key.startsWith("builtin:") || o.key.startsWith("server:")) && o.venueId === v.id) })),
    ...knownVenues().map((v) => ({ label: `${v.title}: ${strings.library.mine}`, items: options.filter((o) => o.key.startsWith("user:") && o.venueId === v.id) })),
  ].filter((g) => g.items.length > 0);

  const slotLabel = (k: number) => C.slot(k + 1);
  return (
    <div className="flex flex-col gap-4">
      {leadLine && (
        <section className="rounded-xl border border-ok/30 bg-ok-soft px-4 py-3" aria-label={strings.share.jobs.leadLineLabel} data-testid="gate-sweep-lead">
          <p className="font-display text-base font-semibold">{leadLine.main}</p>
          <p className="text-xs text-muted">{leadLine.detail}</p>
        </section>
      )}
      <section className={card} aria-labelledby="compare-heading">
        <div className="flex items-center gap-2">
          <h2 id="compare-heading" className={cardTitle}>
            {C.heading}
          </h2>
          <InfoTip text={C.intro} />
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {slots.map((key, k) => (
            <div key={k} className="flex items-end gap-1.5">
              <label className={`${labelText} min-w-0 flex-1`}>
                <span className="flex h-5 items-center gap-1.5">
                  <span className="eyebrow">{slotLabel(k)}</span>
                  {k === 0 && <span className={chipAccent}>{C.baseline}</span>}
                </span>
                <select className={`${input} w-full`} value={key} onChange={(e) => setSlot(k, e.target.value)} aria-label={slotLabel(k)}>
                  {optionGroups.map((g) => (
                    <optgroup key={g.label} label={g.label}>
                      {g.items.map((o) => (
                        <option key={o.key} value={o.key}>
                          {o.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              {key.startsWith("adhoc:") && (
                <button type="button" className={btnSmall} onClick={() => { const o = options.find((x) => x.key === key); if (o) onSave(o.scenario); }}>
                  {strings.working.saveNew}
                </button>
              )}
              {slots.length > 1 && (
                <button type="button" className={btnIcon} aria-label={C.removeSlot(k + 1)} title={C.remove} onClick={() => setSlots((s) => s.filter((_, i) => i !== k))}>
                  <span aria-hidden="true" className="text-base leading-none">×</span>
                </button>
              )}
            </div>
          ))}
          {slots.length < MAX_ENTRIES && (
            <div className="flex items-end">
              <button type="button" className={btnGhost} onClick={() => setSlots((s) => [...s, builtInChoices(venueId)[0]?.key ?? options[0]?.key ?? ""])}>
                {C.add}
              </button>
            </div>
          )}
        </div>

        <details className={`${details} mt-3`}>
          <summary className={detailsSummary}>
            <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
            {C.options}
            <span className="ml-1 font-normal text-subtle">
              {seeds} {seeds === 1 ? "seed" : "seeds"}
              {sameSeeds ? " · CRN" : ""}
            </span>
          </summary>
          <div className="flex flex-wrap items-center gap-4 px-3 pb-3">
            <label className="flex items-center gap-2 text-xs font-medium text-muted">
              {C.seeds}
              <select className={input} value={seeds} onChange={(e) => setSeeds(Number(e.target.value))} aria-label={C.seeds}>
                {Array.from({ length: MAX_SEEDS }, (_, k) => k + 1).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <InfoTip text={C.seedsHint} />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={sameSeeds} onChange={(e) => setSameSeeds(e.target.checked)} />
              {C.sameSeeds}
              <InfoTip text={C.sameSeedsHint} />
            </label>
          </div>
        </details>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className={btnPrimary} onClick={start} disabled={run?.status === "running" || chosen.length === 0 || unknownVenues.length > 0}>
            {chosen.length === 1 && seeds > 1 ? C.runBatch : C.run}
          </button>
          {run?.status === "running" && (
            <>
              <QueueLoader label={C.running(done, total)} />
              <div className="h-1.5 min-w-24 max-w-64 flex-1 overflow-hidden rounded-full bg-sunken" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
                <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.round(fraction * 100)}%` }} />
              </div>
              <span className="text-xs text-muted tabular">{C.running(done, total)}</span>
              <button type="button" className={btnGhost} onClick={() => poolRef.current?.cancel()}>
                {C.cancel}
              </button>
            </>
          )}
          {run?.status === "cancelled" && <span className={chipWarn} role="status">{C.cancelled}</span>}
          {run?.status === "done" && run.finishedAt !== null && (
            <span className="text-xs text-muted" role="status">
              {C.finished(done, ((run.finishedAt - run.startedAt) / 1000).toFixed(1), run.workers)}
              <InfoTip className="ml-1 align-middle" text={strings.share.computedInBrowser} />
            </span>
          )}
        </div>
        {venuesDiffer && (
          <p className={`${noticeWarn} mt-3`} role="alert">
            ⚠ {C.venuesDiffer}
          </p>
        )}
        {unknownVenues.map((id) => (
          <p key={id} className="mt-2 text-sm text-bad" role="alert">
            {C.unknownVenue(id)}
          </p>
        ))}
      </section>

      {run?.status === "done" && <Results run={run} />}
    </div>
  );
}

/** A big measure value and its difference to the baseline, coloured by verdict (never colour alone). */
function Tile({ measure, label, cell, diff }: { measure: string; label: string; cell: string; diff: Difference | null | undefined }) {
  const [main, ci] = cell.split(" ± ");
  const tone = !diff ? "" : diff.verdict === "better" ? pressureText[0] : diff.verdict === "worse" ? pressureText[4] : "text-muted";
  return (
    <div className="min-w-0" data-tile data-measure={measure} data-verdict={diff?.verdict}>
      <p className={kpiLabel}>{label}</p>
      <p className={`${kpi} mt-1.5 break-words`}>
        <span className={tone}>{main}</span>
        {ci && <span className={kpiUnit}>± {ci}</span>}
      </p>
      {diff && (
        <p className={`mt-1.5 text-xs ${verdictClass[diff.verdict]}`}>
          <span aria-hidden="true">{verdictSymbol[diff.verdict]} </span>
          <span className="font-mono">{diff.verdict === "same" ? "" : `${diff.delta} `}</span>
          {C[diff.verdict]}
          <span className="text-subtle"> · {diff.from}</span>
        </p>
      )}
    </div>
  );
}

function Results({ run }: { run: RunState }) {
  const runs = run.entries.map((_, i) =>
    run.jobs
      .filter((j) => j.entryIndex === i)
      .sort((a, b) => a.seedIndex - b.seedIndex)
      .map((j) => run.results[j.jobId])
      .filter((r): r is RunResult => r !== undefined),
  );
  const labels = run.entries.map((e) => e.label);
  const base = run.entries[0]?.scenario;
  const venue = base ? venueById(base.venueId) : undefined;
  const names = (id: string) => (venue ? elementName(venue, id) : id);
  const fixedStart = base?.timeline.eventStart !== null;
  // Without gates or screening (a car park on its own) the pedestrian queue measures say nothing; only the car rows ("parking.", "lot.", "barrier.") stay.
  const hasGates = !venue || venue.gateGroups.length + venue.screeningStages.length > 0;
  const rows = measureRows(runs, fixedStart, run.paired, names).filter((r) => hasGates || r.measure.key.includes("."));
  const topRows = rows.filter((r) => !r.measure.sub);
  // The verdict counts the headline measures only; crowd comfort rows are shown in the table.
  const verdictRows = topRows.filter((r) => !r.measure.key.startsWith("crowd."));
  const tileRows = topRows.slice(0, 4);
  const seedsPerEntry = Math.max(...runs.map((r) => r.length));
  const firstRuns = runs.map((r) => r[0] ?? null);
  const capacity = capacityRows(firstRuns);
  const notes = endNotes(runs, labels);
  const clock = base ? { anchor: base.timeline.eventStart ?? base.timeline.gatesOpen, fixedStart, referenceClock: base.timeline.referenceClock } : null;

  const verdictLine = (i: number): string => {
    const ds = verdictRows.map((r) => r.differences[i]).filter((d): d is Difference => !!d);
    const better = ds.filter((d) => d.verdict === "better").length;
    const worse = ds.filter((d) => d.verdict === "worse").length;
    const label = labels[i] ?? "";
    if (better > 0 && worse === 0) return C.verdictBetter(label, better, ds.length);
    if (worse > 0 && better === 0) return C.verdictWorse(label, worse, ds.length);
    if (better > 0 && worse > 0) return C.verdictMixed(label, better, worse);
    return C.verdictSame(label);
  };
  const heroEntries = labels.length > 1 ? labels.map((_, i) => i).slice(1) : [0];

  return (
    <>
      {run.errors.length > 0 && (
        <section className={`${noticeWarn} border-bad/40 bg-bad-soft`} role="alert">
          <p className="font-medium">{C.errors}</p>
          <ul className="ml-5 list-disc text-xs">
            {run.errors.map((e, k) => (
              <li key={k}>{e}</li>
            ))}
          </ul>
        </section>
      )}

      {/* D-076: "When must the gates open?" leads the comparison. */}
      <GateOpeningCard entries={run.entries} />

      <section className={`${panel} flex flex-col gap-6`} aria-labelledby="compare-headline-heading" data-testid="compare-verdict">
        <h2 id="compare-headline-heading" className="sr-only">
          {C.headline}
        </h2>
        {heroEntries.map((i) => (
          <div key={i}>
            <div className="flex flex-wrap items-center gap-2">
              <p className={kpiLabel}>{labels.length > 1 ? C.versus(labels[0] ?? "") : C.verdictSingle(seedsPerEntry)}</p>
              {seedsPerEntry > 1 && <InfoTip text={`${C.batchNote(seedsPerEntry)}${run.paired && labels.length > 1 ? ` ${C.pairedNote}` : ""}`} />}
            </div>
            <h2 className="mt-1 font-display text-xl font-semibold tracking-tight">{labels.length > 1 ? verdictLine(i) : (labels[0] ?? "")}</h2>
            <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
              {tileRows.map((r) => (
                <Tile key={r.measure.key} measure={r.measure.key} label={r.measure.label} cell={r.cells[i] ?? "–"} diff={r.differences[i]} />
              ))}
            </div>
          </div>
        ))}
        {notes.map((n, k) => (
          <p key={k} className="text-xs text-bad">
            {n}
          </p>
        ))}
      </section>

      {clock && (
        <section className={card} aria-labelledby="compare-charts-heading">
          <div className="flex items-center gap-2">
            <h2 id="compare-charts-heading" className={cardTitle}>
              {C.charts}
            </h2>
            {seedsPerEntry > 1 && <InfoTip text={C.chartsFirstSeed} />}
          </div>
          <Suspense fallback={<div className="py-6 text-center"><QueueLoader label={strings.charts2.loading} /></div>}>
            <CompareCharts results={firstRuns} labels={labels} names={names} anchor={clock.anchor} fixedStart={clock.fixedStart} />
          </Suspense>
        </section>
      )}

      {capacity.length > 0 && (
        <section className={card} aria-labelledby="compare-capacity-heading">
          <div className="flex items-center gap-2">
            <h2 id="compare-capacity-heading" className={cardTitle}>
              {C.capacity}
            </h2>
            <InfoTip text={C.capacityIntro} />
          </div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr>
                  <th className={th}>{strings.capacity.element}</th>
                  {labels.map((l, i) => (
                    <th key={i} className={`${th} min-w-36`}>
                      {l}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {capacity.map((row) => (
                  <tr key={row.elementId} className="align-middle">
                    <td className={`${td} pr-3 text-sm`}>{names(row.elementId)}</td>
                    {row.cells.map((c, i) => {
                      const level = c ? pressureLevel(c.peakUtilisation) : 0;
                      return (
                        <td key={i} className={`${td} pr-4`}>
                          {c ? (
                            <div title={`${formatCount(c.capacityPerHour)} ${strings.capacity.capacity.toLowerCase()}/h · ${formatCount(c.peakDemandPerHour)} ${strings.capacity.peakDemand.toLowerCase()}/h`}>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-muted">
                                  {c.laneCount} {strings.library.lanes}
                                </span>
                                <span className={`font-mono tabular ${pressureText[level]}`}>{formatPercent(c.peakUtilisation)}</span>
                              </div>
                              <div className="pressure-bar mt-1" style={pressureStyle(c.peakUtilisation)} />
                              {c.overloaded && <span className={`${chipBad} mt-1`}>▲ {C.overloaded}</span>}
                            </div>
                          ) : (
                            "–"
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}


      <details className={card}>
        <summary className="flex cursor-pointer select-none items-center gap-1.5 text-sm font-semibold hover:text-accent">
          <IconChevron className="chevron transition-transform duration-200" width={14} height={14} />
          {C.allNumbers}
        </summary>
        <div className="mt-3 flex flex-col gap-5">
          <div className="overflow-x-auto">
            <h2 className="sr-only">{C.headline}</h2>
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  <th className={th}>{C.measure}</th>
                  {labels.map((l, i) => (
                    <th key={i} className={`${th} text-right`}>
                      {l}
                      {i === 0 && labels.length > 1 ? ` (${C.baseline})` : ""}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.measure.key} className="align-top" data-measure={r.measure.key}>
                    <th scope="row" className={`${td} pr-3 font-normal ${r.measure.sub ? "pl-4 text-xs text-muted" : ""}`}>
                      {r.measure.label}
                    </th>
                    {r.cells.map((cell, i) => {
                      const d = r.differences[i];
                      return (
                        <td key={i} className={`${td} pr-3 text-right`}>
                          <div className="font-mono">{cell}</div>
                          {d && (
                            <div className={`text-xs font-semibold ${verdictClass[d.verdict]}`} data-verdict={d.verdict}>
                              <span aria-hidden="true">{verdictSymbol[d.verdict]} </span>
                              {d.delta}, {C[d.verdict]}
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {labels.length > 1 && (
            <div>
              <h3 className={kpiLabel}>{C.differences}</h3>
              {labels.slice(1).map((l, k) => (
                <div key={k} className="mt-2">
                  <h4 className="text-sm font-medium">
                    {l} {C.against} {labels[0]}
                  </h4>
                  <ul className="mt-1 flex flex-col gap-1 text-sm" aria-label={`${l} ${C.against} ${labels[0]}`}>
                    {topRows.map((r) => {
                      const d = r.differences[k + 1];
                      if (!d) return null;
                      return (
                        <li key={r.measure.key} className={`rounded px-2 py-1 ${d.verdict === "better" ? "bg-ok-soft" : d.verdict === "worse" ? "bg-bad-soft" : ""}`} data-measure={r.measure.key} data-verdict={d.verdict}>
                          <span className={`font-semibold ${verdictClass[d.verdict]}`}>
                            <span aria-hidden="true">{verdictSymbol[d.verdict]}</span> {VERDICT_WORDS[d.verdict]}:
                          </span>{" "}
                          {d.sentence}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {seedsPerEntry > 1 && (
            <details className={details}>
              <summary className={detailsSummary}>
                <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
                {C.perSeed}
              </summary>
              <div className="overflow-x-auto px-3 pb-3">
                <table className="w-full text-left font-mono text-xs tabular-nums">
                  <thead>
                    <tr>
                      <th className={th}>{C.scenarioColumn}</th>
                      <th className={th}>{C.seed}</th>
                      {rows.map((r) => (
                        <th key={r.measure.key} className={`${th} text-right`}>
                          {r.measure.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {runs.flatMap((rs, i) =>
                      rs.map((res) => (
                        <tr key={`${i}-${res.seed}`}>
                          <td className={`${td} font-sans`}>{labels[i]}</td>
                          <td className={td}>{res.seed}</td>
                          {rows.map((r) => {
                            const v = r.measure.read(res.metrics);
                            return (
                              <td key={r.measure.key} className={`${td} text-right`}>
                                {v === null ? "–" : formatValue(r.measure.unit, v)}
                              </td>
                            );
                          })}
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>
      </details>
    </>
  );
}
