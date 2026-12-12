import { Suspense, lazy, useRef, useState } from "react";
import { fitScanLog, parseScanLogCsv, type ScanLogFit } from "@bottleneck/analysis";
import type { Scenario } from "@bottleneck/schema";
import { allChoices, venueById } from "../library/catalog.ts";
import { useRemoteVenues } from "../library/remoteVenues.ts";
import { newScenarioId } from "../library/scenarios.ts";
import type { LibraryEntry } from "../library/storage.ts";
import { applyFit } from "../scanlog/applyFit.ts";
import { formatCount, formatDuration } from "../sim/format.ts";
import { elementName } from "../sim/parameters.ts";
import { strings } from "../strings.ts";
import { readPickedFile } from "./browserFiles.ts";
import { IconChevron, InfoTip, QueueLoader } from "./icons.tsx";
import { btn, btnPrimary, card, cardTitle, chip, chipBad, details, detailsSummary, input, kpi, kpiLabel, kpiUnit, labelText, num, panel, table, td, th } from "./styles.ts";

const OverlayChart = lazy(() => import("./CompareCharts.tsx").then((m) => ({ default: m.OverlayChart })));

const S = strings.scanLog;

interface Imported {
  fileName: string;
  rows: number;
  errors: string[];
  fit: ScanLogFit | null;
}

/** Scan-log import: parse, fit service times and the arrival curve, apply to a new scenario (spec 6.3). */
export function ScanLogView({ venueId, entries, onApply }: { venueId: string; entries: readonly LibraryEntry[]; onApply: (s: Scenario) => void }) {
  const [imported, setImported] = useState<Imported | null>(null);
  const [baseKey, setBaseKey] = useState<string>("");
  const [note, setNote] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useRemoteVenues(); // re-render when a shared venue loads or changes
  const venue = venueById(venueId);
  const choices = allChoices(entries, venueId);
  const base = choices.find((c) => c.key === baseKey) ?? choices[0];

  const onFile = async () => {
    const input = fileRef.current;
    if (!input) return;
    const picked = await readPickedFile(input);
    if (!picked) return;
    const parsed = parseScanLogCsv(picked.text);
    setNote(null);
    setImported({ fileName: picked.name, rows: parsed.rows.length, errors: parsed.errors, fit: parsed.rows.length > 0 ? fitScanLog(parsed.rows) : null });
  };

  const apply = () => {
    if (!imported?.fit || !venue || !base) return;
    const r = applyFit(imported.fit, base.scenario, venue, newScenarioId(), `${base.label}, fitted from ${imported.fileName}`);
    setNote(r.unmatched.length > 0 ? S.unmatched(r.unmatched) : null);
    onApply(r.scenario);
  };

  const fit = imported?.fit ?? null;
  const tl = base?.scenario.timeline;
  const name = (group: string) => (venue ? elementName(venue, group.replace(/#manual$/, "")) + (group.endsWith("#manual") ? ` (${strings.lanes.manual})` : "") : group);

  return (
    <div className="flex flex-col gap-4">
      {/* The hero: what this page does, the import, and the CSV format behind a disclosure. */}
      <section className={`${panel} bg-flow relative overflow-hidden`} aria-labelledby="scanlog-heading">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1">
            <h2 id="scanlog-heading" className="font-display text-2xl font-semibold tracking-tight">
              {S.heading}
            </h2>
            <p className="mt-1 text-sm text-muted">{S.intro}</p>
          </div>
          <button type="button" className={fit ? btn : btnPrimary} onClick={() => fileRef.current?.click()}>
            {fit ? S.importAnother : S.import}
          </button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" aria-label={S.import} onChange={() => void onFile()} />
        </div>
        {imported ? (
          <div className="mt-3 flex flex-col gap-1.5 text-sm" role="status">
            <p className="flex flex-wrap items-center gap-1.5">
              <span className={chip}>{imported.fileName}</span>
              <span className={chip}>{S.rows(imported.rows)}</span>
              {imported.errors.length > 0 && <span className={chipBad}>{S.errors(imported.errors.length)}</span>}
            </p>
            {imported.errors.length > 0 && (
              <ul className="ml-5 list-disc text-xs text-muted">
                {imported.errors.slice(0, 10).map((e, k) => (
                  <li key={k}>{e}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <QueueLoader className="mt-4 opacity-80" />
        )}
        <details className={`${details} mt-4 max-w-2xl bg-sunken/70`}>
          <summary className={detailsSummary}>
            <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
            {S.formatHeading}
          </summary>
          <div className="flex flex-col gap-1.5 px-3 pb-3 text-xs text-muted">
            <p>{S.format}</p>
            <p>{S.exportIntro}</p>
          </div>
        </details>
      </section>

      {fit && (
        <>
          <section className={card} aria-labelledby="scanlog-groups-heading">
            <div className="flex items-center gap-1.5">
              <h2 id="scanlog-groups-heading" className={cardTitle}>
                {S.groups}
              </h2>
              <InfoTip text={S.groupsHint} />
            </div>
            <ul className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {fit.groups.map((g) => (
                <li key={g.group} className="rounded-lg border border-line bg-sunken/50 p-3">
                  <p className={`${kpiLabel} truncate`} title={name(g.group)}>
                    {name(g.group)}
                  </p>
                  <p className="mt-1.5">
                    {g.meanServiceTime === null ? (
                      <span className="text-sm text-subtle">{S.noEstimate}</span>
                    ) : (
                      <>
                        <span className={kpi}>{g.meanServiceTime.toFixed(2)}</span>
                        <span className={kpiUnit}>s</span>
                        <span className="sr-only"> {S.meanService}</span>
                      </>
                    )}
                  </p>
                  <p className="mt-1 text-xs text-subtle">{S.intervals(formatCount(g.busyIntervals))}</p>
                </li>
              ))}
            </ul>
            <details className={`${details} mt-3`}>
              <summary className={detailsSummary}>
                <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
                {S.lanes}
                <span className="ml-1 tabular text-subtle">{fit.lanes.length}</span>
              </summary>
              <div className="px-3 pb-3">
                <table className={table}>
                  <thead>
                    <tr>
                      <th className={th}>{strings.charts2.lane}</th>
                      <th className={`${th} text-right`}>{S.passes}</th>
                      <th className={`${th} text-right`}>{S.meanService}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fit.lanes.map((l) => (
                      <tr key={l.lane}>
                        <td className={`${td} ${num}`}>{l.lane}</td>
                        <td className={`${td} ${num} text-right`}>{formatCount(l.passes)}</td>
                        <td className={`${td} ${num} text-right`}>{l.meanServiceTime === null ? "–" : `${l.meanServiceTime.toFixed(2)} s`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </section>

          {fit.arrivals.length >= 2 && tl && (
            <section className={card} aria-labelledby="scanlog-arrivals-heading">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 id="scanlog-arrivals-heading" className={cardTitle}>
                  {S.arrivals}
                </h2>
                <InfoTip text={S.arrivalsHint} />
                <span className={`${chip} ml-auto`}>{formatDuration(fit.lastTime - fit.firstTime)}</span>
                <span className={chip}>{S.points(fit.arrivals.length)}</span>
              </div>
              <Suspense fallback={<QueueLoader className="my-6" label={strings.charts2.loading} />}>
                <OverlayChart data={{ x: fit.arrivals.map((p) => p.t), ys: [fit.arrivals.map((p) => p.weight)] }} labels={[S.arrivals]} anchor={tl.eventStart ?? tl.gatesOpen} fixedStart={tl.eventStart !== null} unit="" height={180} />
              </Suspense>
            </section>
          )}

          <section className={card} aria-labelledby="scanlog-apply-heading">
            <div className="flex items-center gap-1.5">
              <h2 id="scanlog-apply-heading" className={cardTitle}>
                {S.applyHeading}
              </h2>
              <InfoTip text={`${S.applyHint} ${S.applyNote}`} />
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className={labelText}>
                {S.applyBase}
                <select className={input} value={base?.key ?? ""} onChange={(e) => setBaseKey(e.target.value)}>
                  {choices.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className={btnPrimary} onClick={apply} disabled={!base}>
                {S.apply}
              </button>
            </div>
            {note && <p className="mt-2 text-xs text-bad">{note}</p>}
          </section>
        </>
      )}
    </div>
  );
}
