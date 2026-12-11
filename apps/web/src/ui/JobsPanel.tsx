import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Scenario } from "@bottleneck/schema";
import { ApiError, READ_ONLY_MESSAGE, type JobResponse, type JobSummary, type RunSummary } from "../api/client.ts";
import {
  KIND_LABEL,
  METRIC_LABEL,
  STATUS_LABEL,
  SWEEP_METRICS,
  batchRequest,
  batchRows,
  gateSweepHeadline,
  gateSweepRequest,
  gateSweepRows,
  jobResult,
  jobStatusText,
  laneSweepRequest,
  laneSweepSentences,
  newRequestId,
  parseGateCandidates,
  progressFraction,
  sweepElements,
  type JobScenario,
  type SweepMetric,
  type SweepRule,
} from "../api/jobs.ts";
import { isTerminal } from "../api/poll.ts";
import { userChoices } from "../library/catalog.ts";
import { formatDuration, formatPercent } from "../sim/format.ts";
import { elementName } from "../sim/parameters.ts";
import { strings } from "../strings.ts";
import { IconChevron, InfoTip, QueueLoader } from "./icons.tsx";
import { btnPrimary, btnSmall, card, cardTitle, chip, chipAccent, chipBad, chipOk, chipWarn, details, detailsSummary, input, labelText, segment, segmentOn, segmented, td, th } from "./styles.ts";
import type { Library } from "./useLibrary.ts";
import type { Jobs } from "./useJobs.ts";
import type { Server, SharedVenue } from "./useServer.ts";

const SweepChart = lazy(() => import("./SweepChart.tsx").then((m) => ({ default: m.SweepChart })));
const J = strings.share.jobs;

type Kind = "batch" | "laneSweep" | "gateOpeningSweep";

interface Option {
  key: string;
  label: string;
  scenario: Scenario;
  on: JobScenario;
}

/** Server jobs for the shared venue (spec 6.4): submit, follow, cancel, delete, and the results. */
export function JobsPanel({ venue, jobs, canEdit, library, server }: { venue: SharedVenue; jobs: Jobs; canEdit: boolean; library: Library; server: Server }) {
  const options: Option[] = [
    ...venue.scenarios.map((r) => ({ key: `server:${r.id}`, label: `${r.scenario.name} (${J.onServer})`, scenario: r.scenario, on: { scenarioId: r.id } })),
    ...userChoices(library.entries, venue.id).map((c) => ({ key: c.key, label: `${c.label} (${J.mine})`, scenario: c.scenario, on: { scenario: c.scenario } })),
  ];
  const [key, setKey] = useState("");
  const option = options.find((o) => o.key === key) ?? options[0];
  const [kind, setKind] = useState<Kind>("batch");
  const [seeds, setSeeds] = useState(20);
  const elements = option ? sweepElements(venue.venue, option.scenario) : [];
  const [elementId, setElementId] = useState("");
  const element = elements.find((e) => e.id === elementId) ?? elements[0];
  const [minLanes, setMinLanes] = useState<number | null>(null);
  const [maxLanes, setMaxLanes] = useState<number | null>(null);
  const [seedsPerPoint, setSeedsPerPoint] = useState(5);
  const [targetMinutes, setTargetMinutes] = useState(10);
  const [metric, setMetric] = useState<SweepMetric>("peakHourP95Wait");
  const [rule, setRule] = useState<SweepRule>("mean");
  const [candidates, setCandidates] = useState("150, 135, 120, 105, 90, 75, 60");
  const [targetShare, setTargetShare] = useState(95);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; lines: string[] } | null>(null);
  // One request id per submission: reused while it is in flight or retried, replaced after success.
  const requestId = useRef<string>(newRequestId());

  const lo = minLanes ?? Math.max(1, (element?.laneCount ?? 1) - 2);
  const hi = maxLanes ?? Math.min(64, Math.max(lo, (element?.laneCount ?? 1) + 4));
  const eventStart = option?.scenario.timeline.eventStart ?? null;

  const submit = async () => {
    if (!option || busy) return;
    setMessage(null);
    let body: Record<string, unknown> & { requestId: string };
    if (kind === "batch") body = batchRequest(requestId.current, option.on, { seeds });
    else if (kind === "laneSweep") {
      if (!element) return;
      body = laneSweepRequest(requestId.current, option.on, { elementId: element.id, minLanes: lo, maxLanes: hi, seedsPerPoint, targetWait: Math.round(targetMinutes * 60), metric, rule });
    } else {
      if (eventStart === null) {
        setMessage({ ok: false, lines: [J.needsStart] });
        return;
      }
      const parsed = parseGateCandidates(candidates, eventStart);
      if ("error" in parsed) {
        setMessage({ ok: false, lines: [parsed.error] });
        return;
      }
      body = gateSweepRequest(requestId.current, option.on, { gatesOpen: parsed.values, targetShareInside: targetShare / 100, seedsPerPoint, rule });
    }
    setBusy(true);
    try {
      const r = await jobs.submit(body);
      requestId.current = newRequestId();
      setMessage({ ok: true, lines: [r.created ? J.submitted : J.alreadySubmitted] });
    } catch (e) {
      setMessage({ ok: false, lines: [e instanceof Error ? e.message : String(e), ...(e instanceof ApiError ? e.fieldErrors.slice(0, 8) : [])] });
    } finally {
      setBusy(false);
    }
  };

  // Each control gets aria-label: a control inside a <label> would otherwise be named with its own
  // value too ("Seeds 20"), which is noisy for screen readers and for tests.
  const numberField = (label: string, value: number, set: (n: number) => void, min: number, max: number, step = 1) => (
    <label className={labelText}>
      {label}
      <input aria-label={label} className={`${input} w-24`} type="number" min={min} max={max} step={step} value={value} onChange={(e) => set(Number(e.target.value))} />
    </label>
  );

  return (
    <>
      <section className={card} aria-labelledby="jobs-heading">
        <div className="flex items-center gap-2">
          <h2 id="jobs-heading" className={cardTitle}>
            {J.heading}
          </h2>
          <InfoTip text={J.introMore} />
          {!canEdit && <span className={chipWarn}>{J.readOnly}</span>}
        </div>
        <p className="mt-1 text-xs text-muted">{J.intro}</p>
        {options.length === 0 ? (
          <p className="mt-3 text-sm text-subtle">{J.noScenarios}</p>
        ) : (
          <fieldset disabled={!canEdit} className="mt-3 flex flex-col gap-3" title={canEdit ? undefined : READ_ONLY_MESSAGE}>
            <div className="flex flex-wrap items-end gap-3">
              <label className={labelText}>
                {J.scenario}
                <select aria-label={J.scenario} className={`${input} min-w-[16rem]`} value={option?.key} onChange={(e) => setKey(e.target.value)}>
                  {options.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className={segmented} role="group" aria-label={J.kind}>
                {(["batch", "laneSweep", "gateOpeningSweep"] as const).map((k) => (
                  <button key={k} type="button" className={`${segment} ${kind === k ? segmentOn : ""}`} aria-pressed={kind === k} title={J.kindHints[k]} onClick={() => setKind(k)}>
                    {J.kinds[k]}
                  </button>
                ))}
              </div>
            </div>
            {kind === "batch" && <div className="flex flex-wrap items-end gap-3">{numberField(J.seeds, seeds, setSeeds, 1, 100)}</div>}
            {kind === "laneSweep" && (
              <>
                <div className="flex flex-wrap items-end gap-3">
                  <label className={labelText}>
                    {J.element}
                    <select
                      aria-label={J.element}
                      className={input}
                      value={element?.id ?? ""}
                      onChange={(e) => {
                        setElementId(e.target.value);
                        setMinLanes(null);
                        setMaxLanes(null);
                      }}
                    >
                      {elements.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name} ({J.elementKinds[e.kind]}, {J.lanesNow(e.laneCount)})
                        </option>
                      ))}
                    </select>
                  </label>
                  {numberField(J.minLanes, lo, setMinLanes, 1, 64)}
                  {numberField(J.maxLanes, hi, setMaxLanes, 1, 64)}
                  {numberField(J.targetMinutes, targetMinutes, setTargetMinutes, 0, 600, 0.5)}
                </div>
                <Advanced>
                  {numberField(J.seedsPerPoint, seedsPerPoint, setSeedsPerPoint, 1, 30)}
                  <label className={labelText}>
                    {J.metric}
                    <select aria-label={J.metric} className={input} value={metric} onChange={(e) => setMetric(e.target.value as SweepMetric)}>
                      {SWEEP_METRICS.map((m) => (
                        <option key={m} value={m}>
                          {METRIC_LABEL[m]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <RuleField rule={rule} setRule={setRule} />
                </Advanced>
              </>
            )}
            {kind === "gateOpeningSweep" && (
              <>
                <div className="flex flex-wrap items-end gap-3">
                  {numberField(J.targetShare, targetShare, setTargetShare, 1, 100)}
                  {eventStart === null && <p className="text-sm text-bad">{J.needsStart}</p>}
                </div>
                <Advanced>
                  <label className={labelText}>
                    {J.candidates}
                    <input aria-label={J.candidates} className={`${input} min-w-[18rem]`} value={candidates} onChange={(e) => setCandidates(e.target.value)} />
                  </label>
                  {numberField(J.seedsPerPoint, seedsPerPoint, setSeedsPerPoint, 1, 30)}
                  <RuleField rule={rule} setRule={setRule} />
                </Advanced>
              </>
            )}
            <div className="flex items-center gap-2">
              <button type="button" className={btnPrimary} onClick={() => void submit()} disabled={busy || !canEdit}>
                {busy ? J.submitting : J.submit}
              </button>
              <InfoTip text={J.budget} />
            </div>
          </fieldset>
        )}
        {message && (
          <p className={`mt-2 text-sm ${message.ok ? "text-ok" : "text-bad"}`} role={message.ok ? "status" : "alert"}>
            {message.lines.join(" ")}
          </p>
        )}
      </section>

      <section className={card} aria-labelledby="joblist-heading">
        <div className="flex items-center justify-between gap-2">
          <h2 id="joblist-heading" className={cardTitle}>
            {J.listHeading}
          </h2>
          <button type="button" className={btnSmall} onClick={() => void jobs.refresh()}>
            {J.refresh}
          </button>
        </div>
        {jobs.error && (
          <p className="mt-1 text-sm text-bad" role="alert">
            {jobs.error}
          </p>
        )}
        {jobs.list.length === 0 ? <p className="mt-2 text-sm text-subtle">{J.none}</p> : <ul className="mt-2 flex flex-col gap-2">{jobs.list.map((j) => <JobRow key={j.id} job={j} detail={jobs.details[j.id]} jobs={jobs} venue={venue} canEdit={canEdit} />)}</ul>}
      </section>

      <RunsPanel venue={venue} server={server} canEdit={canEdit} />
    </>
  );
}

/** Rarely changed job fields, closed by default. */
function Advanced({ children }: { children: ReactNode }) {
  return (
    <details className={details}>
      <summary className={detailsSummary}>
        <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
        {J.advanced}
      </summary>
      <div className="flex flex-wrap items-end gap-3 px-3 pb-3">{children}</div>
    </details>
  );
}

function RuleField({ rule, setRule }: { rule: SweepRule; setRule: (r: SweepRule) => void }) {
  return (
    <label className={labelText}>
      <span className="flex items-center gap-1.5">
        {J.rule}
        <InfoTip text={J.ruleHint} />
      </span>
      <select aria-label={J.rule} className={input} value={rule} onChange={(e) => setRule(e.target.value as SweepRule)}>
        <option value="mean">{J.rules.mean}</option>
        <option value="ci">{J.rules.ci}</option>
      </select>
    </label>
  );
}

const STATUS_CHIP: Record<JobSummary["status"], string> = { queued: chip, running: chipAccent, succeeded: chipOk, failed: chipBad, cancelled: chipWarn };

function JobRow({ job, detail, jobs, venue, canEdit }: { job: JobSummary | JobResponse; detail: JobResponse | undefined; jobs: Jobs; venue: SharedVenue; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = !isTerminal(job.status);
  const request = (detail ?? (job as Partial<JobResponse>)).request;
  const scenarioName = (request?.scenario as Scenario | undefined)?.name ?? "";
  const act = (f: () => Promise<void>) => {
    setError(null);
    f().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(() => {
    if (open && job.status === "succeeded") void jobs.open(job.id);
    // `jobs.open` changes identity with every result; opening once per status is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, job.status, job.id]);

  return (
    <li className="rounded-lg border border-line bg-sunken/40 px-3 py-2" data-testid="job-row" data-status={job.status}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={STATUS_CHIP[job.status]}>{STATUS_LABEL[job.status]}</span>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {KIND_LABEL[job.kind]}
              {scenarioName && <span className="font-normal text-muted"> · {scenarioName}</span>}
            </p>
            <p className="text-xs text-subtle" role="status">
              {job.status === "succeeded" ? J.runs(job.progress.totalRuns) : jobStatusText(job)} · {new Date(job.createdAt).toLocaleString("en-GB")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          {active && <QueueLoader dots={5} />}
          {job.status === "succeeded" && (
            <button type="button" className={btnSmall} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              {open ? J.hideResult : J.showResult}
            </button>
          )}
          {active ? (
            <button type="button" className={btnSmall} disabled={!canEdit || (job as JobResponse).cancelRequested} onClick={() => act(() => jobs.cancel(job.id))}>
              {J.cancel}
            </button>
          ) : (
            <button type="button" className={btnSmall} disabled={!canEdit} onClick={() => act(() => jobs.remove(job.id))}>
              {J.delete}
            </button>
          )}
        </div>
      </div>
      {active && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-sunken" role="progressbar" aria-label={J.progress} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progressFraction(job) * 100)}>
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.round(progressFraction(job) * 100)}%` }} />
        </div>
      )}
      {error && (
        <p className="mt-1 text-sm text-bad" role="alert">
          {error}
        </p>
      )}
      {open && detail && <JobResultView job={detail} venue={venue} />}
    </li>
  );
}

function TrustedNote({ job }: { job: JobResponse }) {
  const r = jobResult(job);
  return (
    <p className="flex flex-wrap items-center gap-1.5">
      <span className={chipOk}>✓ {J.trusted}</span>
      <span className="text-xs text-subtle">
        {J.engine(job.engineVersion ?? "?")} · {J.runs(r?.runs ?? job.progress.totalRuns)} · {J.seedsUsed(r?.seeds.length ?? 0)}
      </span>
    </p>
  );
}

export function JobResultView({ job, venue }: { job: JobResponse; venue: SharedVenue }) {
  const r = jobResult(job);
  if (!r) return <p className="mt-2 text-sm text-subtle">{J.noResult}</p>;
  const names = (id: string) => elementName(venue.venue, id);
  const scenario = job.request.scenario as Scenario | undefined;
  const timeline = scenario?.timeline ?? { eventStart: 0, referenceClock: "00:00" };

  if (r.kind === "batch") {
    const rows = batchRows(r, names);
    return (
      <div className="mt-2" data-testid="batch-result">
        <TrustedNote job={job} />
        <table className="mt-2 w-full text-left text-sm">
          <thead>
            <tr>
              <th className={th}>{J.measure}</th>
              <th className={`${th} text-right`}>{J.meanCi}</th>
              <th className={`${th} text-right`}>n</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="">
                <th scope="row" className={`${td} font-normal`}>
                  {row.label}
                </th>
                <td className={`${td} text-right tabular-nums`}>{row.value}</td>
                <td className={`${td} text-right tabular-nums`}>{row.n}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (r.kind === "laneSweep") {
    const s = laneSweepSentences(r, names(r.elementId));
    return (
      <div className="mt-2" data-testid="lane-sweep-result">
        <TrustedNote job={job} />
        <p className="mt-2 font-display text-base font-semibold">{s.main}</p>
        <p className="text-xs text-muted">{s.byMean}</p>
        <p className="text-xs text-muted">{s.byCi}</p>
        <Suspense fallback={null}>
          <SweepChart result={r} />
        </Suspense>
        <table className="mt-2 w-full text-left text-sm">
          <caption className="pb-1 text-left text-xs text-subtle">{J.sweepTable(METRIC_LABEL[r.metric], formatDuration(r.targetWait))}</caption>
          <thead>
            <tr>
              <th className={th}>{J.laneCount}</th>
              <th className={`${th} text-right`}>{J.meanCi}</th>
              <th className={`${th} text-right`}>{J.meets}</th>
            </tr>
          </thead>
          <tbody>
            {r.points.map((p) => (
              <tr key={p.laneCount} className={`${p.laneCount === r.answer ? "font-semibold" : ""}`}>
                <th scope="row" className={`${td} font-normal`}>
                  {p.laneCount}
                  {p.laneCount === r.answer ? ` ← ${J.answer}` : ""}
                </th>
                <td className={`${td} text-right tabular-nums`}>{p.target.mean === null ? "–" : `${formatDuration(p.target.mean)}${p.target.ci95HalfWidth !== null && Number.isFinite(p.target.ci95HalfWidth) ? ` ± ${formatDuration(p.target.ci95HalfWidth)}` : ""}`}</td>
                <td className={`${td} text-right`}>{p.meetsByCi ? J.meetsCi : p.meetsByMean ? J.meetsMean : J.meetsNo}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  const h = gateSweepHeadline(r, timeline);
  return (
    <div className="mt-2" data-testid="gate-sweep-result">
      <TrustedNote job={job} />
      <p className="mt-2 font-display text-base font-semibold">{h.main}</p>
      <p className="text-xs text-muted">{h.byMean}</p>
      <p className="text-xs text-muted">{h.byCi}</p>
      <table className="mt-2 w-full text-left text-sm">
        <caption className="pb-1 text-left text-xs text-subtle">{J.gateTable(formatPercent(r.targetShareInside))}</caption>
        <thead>
          <tr>
            <th className={th}>{J.gatesOpen}</th>
            <th className={`${th} text-right`}>{J.shareInside}</th>
            <th className={`${th} text-right`}>{J.meets}</th>
          </tr>
        </thead>
        <tbody>
          {gateSweepRows(r, timeline).map((row) => (
            <tr key={row.gatesOpen} className={`${row.gatesOpen === r.answer ? "font-semibold" : ""}`}>
              <th scope="row" className={`${td} font-normal`}>
                {row.time}
              </th>
              <td className={`${td} text-right tabular-nums`}>{row.share}</td>
              <td className={`${td} text-right`}>{row.meets}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Runs stored with the venue: computed by server jobs (trusted) or reported by a browser. */
function RunsPanel({ venue, server, canEdit }: { venue: SharedVenue; server: Server; canEdit: boolean }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const access = server.access;
  const load = useCallback(() => {
    if (!access) return Promise.resolve();
    return server.client
      .listRuns(venue.id, access, { limit: 50 })
      .then((list) => {
        setRuns(list);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [server.client, venue.id, access]);
  useEffect(() => {
    void load();
  }, [load]);
  const name = (id: string | null) => venue.scenarios.find((s) => s.id === id)?.scenario.name ?? "";

  return (
    <section className={card} aria-labelledby="runs-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="runs-heading" className={cardTitle}>
          {J.runsHeading}
          <InfoTip className="ml-1.5 align-middle" text={J.runsIntro} />
        </h2>
        <button type="button" className={btnSmall} onClick={() => void load()}>
          {J.refresh}
        </button>
      </div>
      {error && (
        <p className="mt-1 text-sm text-bad" role="alert">
          {error}
        </p>
      )}
      {runs && runs.length === 0 && <p className="mt-2 text-sm text-subtle">{J.noRuns}</p>}
      {runs && runs.length > 0 && (
        <table className="mt-2 w-full text-left text-sm">
          <thead>
            <tr>
              <th className={th}>{J.origin}</th>
              <th className={th}>{J.scenario}</th>
              <th className={`${th} text-right`}>{J.seed}</th>
              <th className={th}>{J.hash}</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="">
                <td className={td}>{r.origin === "job" ? `✓ ${J.trusted}` : J.reported}</td>
                <td className={td}>{name(r.scenarioId)}</td>
                <td className={`${td} text-right tabular-nums`}>{r.seed}</td>
                <td className={`${td} font-mono text-xs`}>{r.metricsHash}</td>
                <td className={`${td} text-right`}>
                  {r.origin === "clientReported" && (
                    <button
                      type="button"
                      className={btnSmall}
                      disabled={!canEdit}
                      onClick={() => {
                        if (!access) return;
                        server.client
                          .deleteRun(venue.id, r.id, access)
                          .then(load)
                          .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
                      }}
                    >
                      {J.delete}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
