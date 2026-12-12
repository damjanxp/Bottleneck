import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ENGINE_VERSION } from "@bottleneck/engine";
import { exampleVenues } from "@bottleneck/examples";
import type { Scenario } from "@bottleneck/schema";
import { gateSweepHeadline, jobResult } from "./api/jobs.ts";
import { buildRunRecord, fitRunRecord, venueHash } from "./api/runRecord.ts";
import type { CompareEntry } from "./compare/plan.ts";
import { allChoices, knownVenues, serverKey, userKey } from "./library/catalog.ts";
import { useRemoteVenues } from "./library/remoteVenues.ts";
import { useUserVenues } from "./library/userVenues.ts";
import { copyName, newScenarioId } from "./library/scenarios.ts";
import type { RunRecordParts } from "./sim/SimController.ts";
import { strings } from "./strings.ts";
import type { CompareLeadLine } from "./ui/CompareView.tsx";
import { SimulationView } from "./ui/SimulationView.tsx";
import { rememberWelcomeClosed, welcomeDismissed, type WelcomeActions } from "./ui/Welcome.tsx";
import { APP_HASH, INTRO_HASH, currentView, rememberLandingSeen, type View } from "./landing/view.ts";
import { useJobs } from "./ui/useJobs.ts";
import { useLibrary } from "./ui/useLibrary.ts";
import { useServer } from "./ui/useServer.ts";
import type { WorkerRequest, WorkerResponse } from "./workerProtocol.ts";
import { IconCode, IconCompare, IconHelp, IconList, IconLog, IconLogo, IconMap, IconPencil, IconServer, IconShare, InfoTip, QueueLoader } from "./ui/icons.tsx";
import { btnIcon, chipOk, navTab, navTabOn, noticeInfo, noticeWarn, page, select } from "./ui/styles.ts";

// Sections other than the simulation load on first use (their own chunks).
const LibraryView = lazy(() => import("./ui/LibraryView.tsx").then((m) => ({ default: m.LibraryView })));
const CompareView = lazy(() => import("./ui/CompareView.tsx").then((m) => ({ default: m.CompareView })));
const ScanLogView = lazy(() => import("./ui/ScanLogView.tsx").then((m) => ({ default: m.ScanLogView })));
const ShareView = lazy(() => import("./ui/ShareView.tsx").then((m) => ({ default: m.ShareView })));
const VenueEditor = lazy(() => import("./ui/VenueEditor.tsx").then((m) => ({ default: m.VenueEditor })));
const Landing = lazy(() => import("./landing/Landing.tsx").then((m) => ({ default: m.Landing })));

type SelfCheckResult = Extract<WorkerResponse, { type: "selfCheckResult" }>;
type SelfCheckState = { status: "running" } | { status: "done"; result: SelfCheckResult } | { status: "error"; message: string };

/** Runs the engine self-check in its own short-lived worker, so it never delays the simulation. */
function useEngineSelfCheck(): SelfCheckState {
  const [state, setState] = useState<SelfCheckState>({ status: "running" });

  useEffect(() => {
    const worker = new Worker(new URL("./engine.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const data = event.data;
      if (data.type === "selfCheckResult") setState({ status: "done", result: data });
      else if (data.type === "error") setState({ status: "error", message: data.message });
      else return;
      worker.terminate();
    };
    worker.onerror = (event) => {
      setState({ status: "error", message: event.message || strings.selfCheck.failed });
      worker.terminate();
    };
    const request: WorkerRequest = { type: "selfCheck" };
    worker.postMessage(request);
    return () => worker.terminate();
  }, []);

  return state;
}

/**
 * The engine self-check as a small status chip in the header: a dot and two words; the full result
 * (hash, duration) is its tooltip and accessible name.
 */
function SelfCheckChip() {
  const state = useEngineSelfCheck();
  const s = strings.selfCheck;
  const tone = state.status === "running" ? "bg-subtle animate-pulse" : state.status === "done" && state.result.matches ? "bg-ok shadow-[0_0_8px_var(--ok)]" : "bg-bad shadow-[0_0_8px_var(--bad)]";
  const short = state.status === "running" ? s.chip.running : state.status === "error" ? s.chip.failed : state.result.matches ? s.chip.match : s.chip.mismatch;
  const full =
    state.status === "running"
      ? `${s.heading}: ${s.running}`
      : state.status === "error"
        ? `${s.heading}: ${s.failed}: ${state.message}`
        : `${s.heading}: ${state.result.matches ? s.match : s.mismatch} · ${state.result.hash.slice(0, 16)} · ${state.result.durationMs.toFixed(0)} ms · engine ${state.result.engineVersion}`;
  return (
    <span role="status" aria-label={full} title={full} className="hidden items-center gap-1.5 rounded-full border border-line bg-sunken px-2 py-0.5 font-mono text-xs text-muted md:inline-flex">
      <span aria-hidden="true" className={`size-1.5 rounded-full ${tone}`} />
      <span aria-hidden="true">{short}</span>
    </span>
  );
}

/**
 * Top-level views (redesign 2, D-082):
 *   "landing": the intro page (what Bottleneck does and why), landing/Landing.tsx, its own chunk;
 *   "app":     everything below (the header with the sections).
 * landing/view.ts decides: the landing page on "/" for a first visit (localStorage
 * "bottleneck.landing.v1" not "seen") and on "/#intro"; the app on "/#app", on shared-venue links
 * (/v/{id}) and on any other path. parseRoute in api/route.ts is unchanged (it reads the path only).
 */
export type AppView = View;
export function initialView(): AppView {
  return currentView();
}

type Tab = "simulate" | "scenarios" | "compare" | "scanLogs" | "editor" | "share";
const TABS: Tab[] = ["simulate", "scenarios", "compare", "scanLogs", "editor"];

const DEFAULT_VENUE = exampleVenues.find((v) => v.id === "belgrade-fair-concert")?.id ?? exampleVenues[0]?.id ?? "";

/** A request from one section to another (open the comparison with these entries, edit this draft). */
export interface ComparePreset {
  entries: CompareEntry[];
  seeds: number;
  nonce: number;
}
export interface EditorRequest {
  scenario: Scenario;
  isNew: boolean;
  nonce: number;
}

const TAB_ICON: Record<Tab, typeof IconMap> = { simulate: IconMap, scenarios: IconList, compare: IconCompare, scanLogs: IconLog, editor: IconPencil, share: IconShare };

export function App() {
  const library = useLibrary();
  // The optional backend: hidden entirely when the API is not reachable (static hosting).
  const server = useServer();
  const remote = useRemoteVenues();
  const mine = useUserVenues();
  const sharedVenue = server.shared.status === "ready" ? server.shared.venue : null;
  const jobs = useJobs(server.client, sharedVenue?.id ?? null, server.access);

  // Landing page or app (D-082). Back/Forward between /#intro and /#app switch views.
  const [view, setView] = useState<AppView>(initialView);
  useEffect(() => {
    const sync = () => setView(currentView());
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);
  useEffect(() => {
    // A first visit on "/": name the entry #intro, so Back from the app returns to the landing page.
    if (view === "landing" && window.location.hash === "") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${INTRO_HASH}`);
  }, [view]);
  const enterApp = useCallback(() => {
    rememberLandingSeen();
    window.history.pushState(null, "", `/${window.location.search}${APP_HASH}`);
    setView("app");
  }, []);
  const showLanding = useCallback(() => {
    window.history.pushState(null, "", `/${INTRO_HASH}`);
    setView("landing");
  }, []);
  const [tab, setTab] = useState<Tab>("simulate");
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set(["simulate"]));
  const [venueId, setVenueId] = useState(DEFAULT_VENUE);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [comparePreset, setComparePreset] = useState<ComparePreset | null>(null);
  const [editorRequest, setEditorRequest] = useState<EditorRequest | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  // `remote` changes when a shared venue loads or changes: the catalogue reads it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const known = useMemo(() => knownVenues(), [remote, mine]);
  const example = known.find((v) => v.id === venueId) ?? known.find((v) => v.id === DEFAULT_VENUE) ?? known[0];
  const venue = example?.venue;
  const isShared = example?.remote ?? false;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const choices = useMemo(() => allChoices(library.entries, example?.id), [library.entries, example?.id, remote]);
  const choice = choices.find((c) => c.key === selected[example?.id ?? venueId]) ?? choices[0];
  const tabs: Tab[] = server.status === "available" || server.route.kind === "venue" ? [...TABS, "share"] : TABS;

  // A shared link opens that venue (on its first server scenario); leaving it returns to the examples.
  const [shownShared, setShownShared] = useState<string | null>(null);
  const sharedId = sharedVenue?.id ?? null;
  if (sharedId !== shownShared) {
    setShownShared(sharedId);
    if (sharedVenue) {
      setVenueId(sharedVenue.id);
      const first = sharedVenue.scenarios[0];
      if (first) setSelected((s) => ({ ...s, [sharedVenue.id]: serverKey(first.id) }));
    } else if (!exampleVenues.some((v) => v.id === venueId)) setVenueId(DEFAULT_VENUE);
  }
  if (server.route.kind === "venue" && !visited.has("share")) setVisited((v) => new Set([...v, "share"]));

  const goTo = useCallback((t: Tab) => {
    setTab(t);
    setVisited((v) => (v.has(t) ? v : new Set([...v, t])));
  }, []);

  const openComparison = useCallback(
    (entries: CompareEntry[], seeds: number) => {
      setComparePreset({ entries, seeds, nonce: Date.now() });
      goTo("compare");
    },
    [goTo],
  );

  const openScenario = useCallback(
    (key: string, scenarioVenueId: string) => {
      setVenueId(scenarioVenueId);
      setSelected((s) => ({ ...s, [scenarioVenueId]: key }));
      goTo("simulate");
    },
    [goTo],
  );

  const editDraft = useCallback(
    (scenario: Scenario, isNew: boolean) => {
      setVenueId(scenario.venueId);
      setEditorRequest({ scenario, isNew, nonce: Date.now() });
      goTo("scenarios");
    },
    [goTo],
  );

  // First-visit tour (D-077): shown until closed (remembered in this browser), reopened from the sidebar.
  const [welcomeOpen, setWelcomeOpen] = useState(() => !welcomeDismissed());
  const closeWelcome = useCallback(() => {
    setWelcomeOpen(false);
    rememberWelcomeClosed();
  }, []);
  const tourPair = choices.filter((c) => c.builtIn).slice(0, 2);
  const welcome: WelcomeActions | null =
    welcomeOpen && server.route.kind === "home"
      ? {
          compareWhat: tourPair.length === 2 ? `${tourPair[0]?.label} against ${tourPair[1]?.label}` : null,
          onCompare: () => {
            closeWelcome();
            openComparison(
              tourPair.map((c) => ({ key: c.key, label: c.label, scenario: c.scenario })),
              1,
            );
          },
          onEdit: () => {
            closeWelcome();
            goTo("editor");
          },
          onClose: closeWelcome,
        }
      : null;

  const saveWorking = (s: Scenario, intoSelected: boolean) => {
    if (!choice) return;
    const toSave = intoSelected && !choice.builtIn ? s : { ...s, id: newScenarioId(), name: copyName(s.name, " (changed)") };
    library.save(toSave);
    setSelected((cur) => ({ ...cur, [toSave.venueId]: userKey(toSave.id as string) }));
    setSavedNote(`${strings.working.saved} “${toSave.name}”`);
  };

  // E6: the latest finished gate-opening sweep of the shared venue leads the comparison view.
  const latestGateSweep = jobs.list.find((j) => j.kind === "gateOpeningSweep" && j.status === "succeeded");
  const latestGateDetail = latestGateSweep ? jobs.details[latestGateSweep.id] : undefined;
  const openJob = jobs.open;
  const latestGateId = latestGateSweep?.id;
  const latestGateLoaded = latestGateDetail?.result !== undefined && latestGateDetail?.result !== null;
  useEffect(() => {
    if (latestGateId && !latestGateLoaded) void openJob(latestGateId);
  }, [latestGateId, latestGateLoaded, openJob]);
  const leadLine: CompareLeadLine | null = useMemo(() => {
    const r = latestGateDetail ? jobResult(latestGateDetail) : null;
    const sc = latestGateDetail?.request.scenario as Scenario | undefined;
    if (!r || r.kind !== "gateOpeningSweep" || !sc) return null;
    const h = gateSweepHeadline(r, sc.timeline);
    return { main: h.main, detail: `${strings.share.jobs.leadDetail(sc.name)} ${h.byMean} ${h.byCi}` };
  }, [latestGateDetail]);

  // "Save this run to the server" (a finished browser run, origin clientReported).
  const saveRun = async (parts: RunRecordParts): Promise<string> => {
    const access = server.access;
    if (!sharedVenue || !venue || !access) throw new Error(strings.share.saveRun.noVenue);
    if (!parts.done) throw new Error(strings.share.saveRun.notDone);
    const record = buildRunRecord({
      scenario: { ...parts.scenario, venueId: sharedVenue.id },
      metrics: parts.metrics,
      metricsHash: parts.hash,
      venueHash: await venueHash(venue),
      engineVersion: ENGINE_VERSION,
      createdAt: new Date().toISOString(),
    });
    const fitted = fitRunRecord(record);
    if (!fitted) throw new Error(strings.share.saveRun.tooBig);
    const onServer = sharedVenue.scenarios.some((s) => s.id === parts.scenario.id) ? (parts.scenario.id as string) : undefined;
    await server.client.createRun(sharedVenue.id, fitted.record, access, onServer);
    return fitted.trimmed ? strings.share.saveRun.savedTrimmed(Math.round(fitted.bytes / 1024)) : strings.share.saveRun.saved;
  };

  const scenarioPicker = venue && choice && (
    <select aria-label={strings.picker.scenario} className={`${select} min-w-0 max-w-[22rem] flex-1`} value={choice.key} onChange={(e) => setSelected((s) => ({ ...s, [example?.id ?? venueId]: e.target.value }))}>
      {choices.some((c) => c.key.startsWith("server:")) && (
        <optgroup label={strings.share.serverScenarios}>
          {choices
            .filter((c) => c.key.startsWith("server:"))
            .map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
        </optgroup>
      )}
      {choices.some((c) => c.key.startsWith("builtin:")) && (
        <optgroup label={strings.picker.builtIn}>
          {choices
            .filter((c) => c.key.startsWith("builtin:"))
            .map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
        </optgroup>
      )}
      {choices.some((c) => !c.builtIn) && (
        <optgroup label={strings.picker.mine}>
          {choices
            .filter((c) => !c.builtIn)
            .map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
        </optgroup>
      )}
    </select>
  );

  const notices = (
    <>
      {server.route.kind === "venue" && (
        <div className={server.shared.status === "error" ? noticeWarn : noticeInfo} role="status">
          {server.shared.status === "ready" ? (
            <p>
              <span className="font-semibold">{strings.share.banner.shared(server.shared.venue.name)}</span> {server.access?.kind === "edit" ? strings.share.banner.edit : strings.share.banner.read}{" "}
              <button type="button" className="font-medium underline underline-offset-2" onClick={() => goTo("share")}>
                {strings.share.banner.manage}
              </button>
            </p>
          ) : server.shared.status === "error" ? (
            <p>
              {server.shared.message}{" "}
              <button type="button" className="font-medium underline underline-offset-2" onClick={server.leave}>
                {strings.share.venue.backHome}
              </button>
            </p>
          ) : (
            <p>{strings.share.venue.loading}</p>
          )}
        </div>
      )}
      {server.route.kind === "notFound" && (
        <p className={noticeWarn} role="status">
          {strings.share.notFound(server.route.path)}
        </p>
      )}
      {(library.dropped.length > 0 || library.error) && (
        <div className={noticeWarn} role="status">
          {library.error && <p>{library.error}</p>}
          {library.dropped.length > 0 && (
            <>
              <p>{strings.library.droppedNotice}</p>
              <ul className="ml-5 list-disc">
                {library.dropped.map((d, k) => (
                  <li key={k}>
                    {d.name}: {d.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
          <button type="button" className="mt-1 text-xs font-medium underline underline-offset-2" onClick={library.dismissNotices}>
            OK
          </button>
        </div>
      )}
    </>
  );
  const hasNotices = server.route.kind !== "home" || library.dropped.length > 0 || !!library.error;

  /** A non-simulation section: scrolls on its own, in a centred page. */
  const pageWrap = (t: Tab, child: ReactNode) => (
    <div hidden={tab !== t} className="section-fade bg-grid h-full overflow-y-auto scroll-thin">
      <div className={page}>{child}</div>
    </div>
  );

  if (view === "landing")
    return (
      <Suspense fallback={<div className="grid h-full place-items-center"><QueueLoader label={strings.controls.loading} /></div>}>
        <Landing onEnter={enterApp} />
      </Suspense>
    );

  return (
    <div className="flex h-full flex-col">
      {/* App shell (redesign 2): one slim bar with the brand, the sections, what is open, and status. */}
      <header className="hairline relative z-20 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line bg-surface/90 px-3 py-1.5 sm:px-4">
        <h1 className="font-display text-lg leading-none font-semibold tracking-tight">
          <button type="button" className="-mx-1 flex items-center gap-2 rounded-md px-1 py-1 hover:text-accent" onClick={showLanding} title={`${strings.taglineShort} · ${strings.shell.home}`} aria-label={strings.shell.home}>
            <IconLogo />
            <span aria-hidden="true">{strings.appName}</span>
          </button>
        </h1>
        <nav aria-label={strings.tabs.label} role="tablist" className="scroll-thin -my-1 flex min-w-0 gap-0.5 overflow-x-auto py-1">
          {tabs.map((t) => {
            const Icon = TAB_ICON[t];
            const on = tab === t;
            return (
              <button key={t} type="button" role="tab" aria-selected={on} className={`${navTab} ${on ? navTabOn : ""}`} onClick={() => goTo(t)}>
                <Icon className={on ? "text-accent" : "opacity-70"} />
                {strings.tabs[t]}
              </button>
            );
          })}
        </nav>
        <span aria-hidden="true" className="hidden h-5 w-px bg-line lg:block" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <select aria-label={strings.picker.venue} className={`${select} max-w-[18rem] min-w-0 font-medium`} value={example?.id ?? venueId} onChange={(e) => setVenueId(e.target.value)}>
            {known.map((v) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </select>
          {tab === "simulate" && scenarioPicker && (
            <>
              <span className="text-subtle" aria-hidden="true">
                /
              </span>
              {scenarioPicker}
              {choice?.description && <InfoTip text={choice.description} />}
            </>
          )}
          {savedNote && tab === "simulate" && <span className={chipOk}>{savedNote}</span>}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <SelfCheckChip />
          {server.status === "available" && (
            <span role="img" aria-label={strings.share.footerServer} title={strings.share.footerServer} className="inline-flex size-8 items-center justify-center text-ok">
              <IconServer />
            </span>
          )}
          {!welcomeOpen && (
            <button
              type="button"
              aria-label={strings.welcome.reopen}
              title={strings.welcome.reopen}
              className={btnIcon}
              onClick={() => {
                setWelcomeOpen(true);
                goTo("simulate");
              }}
            >
              <IconHelp />
            </button>
          )}
          <a className={btnIcon} href={strings.footer.sourceUrl} aria-label={strings.footer.source} title={strings.footer.source}>
            <IconCode />
          </a>
        </div>
      </header>
      {hasNotices && <div className="flex flex-col gap-2 border-b border-line bg-surface/60 px-4 py-2">{notices}</div>}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">

        <main className="relative min-h-0 flex-1">
          {/* Every visited section stays mounted (hidden when not shown), so its state survives switching. */}
          <div hidden={tab !== "simulate"} className="section-fade h-full">
            {venue && choice && (
              <SimulationView
                venue={venue}
                scenario={choice.scenario}
                label={choice.label}
                ownScenario={!choice.builtIn}
                active={tab === "simulate"}
                onCompare={openComparison}
                onSaveWorking={saveWorking}
                onSaveRun={isShared && server.access?.kind === "edit" ? saveRun : undefined}
                welcome={welcome}
              />
            )}
            {!choice && venue && (
              <div className={page}>
                <p className="text-sm text-muted">{strings.share.noScenarios}</p>
              </div>
            )}
          </div>
          <Suspense fallback={<p className="p-6 text-sm text-subtle">{strings.controls.loading}</p>}>
            {visited.has("scenarios") && pageWrap("scenarios", <LibraryView venueId={example?.id ?? venueId} library={library} request={editorRequest} onOpen={openScenario} onCompare={openComparison} />)}
            {visited.has("compare") &&
              pageWrap(
                "compare",
                <CompareView
                  venueId={example?.id ?? venueId}
                  entries={library.entries}
                  preset={comparePreset}
                  onSave={(s) => editDraft({ ...s, id: newScenarioId(), name: copyName(s.name, "") }, true)}
                  leadLine={sharedVenue && example?.id === sharedVenue.id ? leadLine : null}
                />,
              )}
            {visited.has("scanLogs") && pageWrap("scanLogs", <ScanLogView venueId={example?.id ?? venueId} entries={library.entries} onApply={(s) => editDraft(s, true)} />)}
            {visited.has("editor") && (
              <div hidden={tab !== "editor"} className="section-fade h-full">
                <VenueEditor key={example?.id ?? venueId} venueId={example?.id ?? venueId} server={server} onSaved={(id) => setVenueId(id)} />
              </div>
            )}
            {visited.has("share") && tabs.includes("share") && pageWrap("share", <ShareView server={server} jobs={jobs} venueId={example?.id ?? venueId} library={library} onOpenScenario={openScenario} />)}
          </Suspense>
        </main>
      </div>
    </div>
  );
}
