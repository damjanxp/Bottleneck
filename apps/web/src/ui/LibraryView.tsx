import { useEffect, useRef, useState } from "react";
import type { Scenario, Venue } from "@bottleneck/schema";
import type { EditorRequest } from "../App.tsx";
import type { CompareEntry } from "../compare/plan.ts";
import { builtInChoices, isRemoteVenue, knownVenues, usedScenarioIds, userChoices, venueById, venueTitle as titleOf, type ScenarioChoice } from "../library/catalog.ts";
import { useRemoteVenues } from "../library/remoteVenues.ts";
import { exportFileName, parseScenarioFile, scenarioToJson } from "../library/files.ts";
import { blankScenario, copyName, duplicateScenario, newScenarioId, venueElements } from "../library/scenarios.ts";
import { strings } from "../strings.ts";
import { loadScenarioValidator } from "../validation/loadValidator.ts";
import { downloadText, readPickedFile } from "./browserFiles.ts";
import { IconMore, InfoTip, QueueLoader } from "./icons.tsx";
import { ScenarioEditor } from "./ScenarioEditor.tsx";
import { btn, btnGhost, btnIcon, btnPrimary, cardTitle, chip, chipAccent, kpiLabel, noticeOk, overlay, pageTitle } from "./styles.ts";
import type { Library } from "./useLibrary.ts";

const L = strings.library;

interface Editing {
  scenario: Scenario;
  isNew: boolean;
  /** Changes when a new editing session starts, so the editor's form is rebuilt. */
  key: number;
}

interface MenuItem {
  label: string;
  ariaLabel?: string;
  danger?: boolean;
  onSelect: () => void;
}

/** A card's overflow menu (⋯): closes on choice, Escape or a click elsewhere; items stay keyboard-reachable. */
function RowMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button type="button" className={btnIcon} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <IconMore />
      </button>
      {open && (
        <div role="menu" aria-label={label} className={`${overlay} absolute right-0 bottom-9 z-20 flex min-w-40 flex-col p-1`}>
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              aria-label={it.ariaLabel}
              className={`rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-accent-soft focus-visible:bg-accent-soft focus-visible:outline-none ${it.danger ? "text-bad" : "text-fg"}`}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** "3 · 5" lanes per stage (screening first, then gates, as the venue lists them), with the names for the tooltip. */
function laneSummary(s: Scenario, venue: Venue | undefined): { short: string; long: string } | null {
  if (!venue) return null;
  const els = venueElements(venue);
  if (els.length === 0) return null;
  const counts = els.map((e) => ({ name: e.name, n: s.overrides?.[e.id]?.laneCount ?? e.laneCount }));
  return { short: counts.map((c) => c.n).join(" + "), long: counts.map((c) => `${c.name} ${c.n}`).join(", ") };
}

/** Scenario library for one venue (spec 6.3): built-ins read-only, the user's own editable. */
export function LibraryView({ venueId, library, request, onOpen, onCompare }: { venueId: string; library: Library; request: EditorRequest | null; onOpen: (key: string, venueId: string) => void; onCompare: (entries: CompareEntry[], seeds: number) => void }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const [lastRequest, setLastRequest] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useRemoteVenues(); // re-render when a shared venue loads or changes
  const venue = venueById(venueId);

  // A draft handed over by another section (a fitted scan log, a comparison entry): open it in the editor.
  if (request && request.nonce !== lastRequest) {
    setLastRequest(request.nonce);
    setEditing({ scenario: request.scenario, isNew: request.isNew, key: request.nonce });
  }

  if (!venue) return null;
  const builtIns = builtInChoices(venueId);
  const mine = userChoices(library.entries, venueId);
  const venueTitle = titleOf(venueId);
  const remote = isRemoteVenue(venueId);

  const startEdit = (scenario: Scenario, isNew: boolean) => {
    setMessage(null);
    setEditing((prev) => ({ scenario, isNew, key: (prev?.key ?? 0) + 1 }));
  };

  const onImport = async () => {
    const input = fileRef.current;
    if (!input) return;
    const picked = await readPickedFile(input);
    if (!picked) return;
    const validate = await loadScenarioValidator();
    const r = parseScenarioFile(
      picked.text,
      knownVenues().map((v) => v.venue),
      validate,
      usedScenarioIds(library.entries),
      () => newScenarioId(),
    );
    if (!r.scenario) {
      setMessage({ ok: false, lines: [`${L.importFailed} ${picked.name}`, ...r.problems.map((p) => p.message)] });
      return;
    }
    library.save(r.scenario);
    setMessage({ ok: true, lines: [L.imported(r.scenario.name), ...(r.renamedId ? [L.importedNewId] : []), ...(r.scenario.venueId !== venueId ? [`(${r.venue?.name ?? r.scenario.venueId})`] : [])] });
  };

  const tile = (c: ScenarioChoice) => {
    const s = c.scenario;
    const lanes = laneSummary(s, venueById(c.venueId) ?? venue);
    const events = s.timedEvents?.length ?? 0;
    const entry = library.entries.find((e) => e.id === s.id);
    const items: MenuItem[] = [
      ...(!c.builtIn ? [{ label: L.edit, ariaLabel: `${L.edit} ${c.label}`, onSelect: () => startEdit(s, false) }] : []),
      { label: L.duplicate, ariaLabel: `${L.duplicate} ${c.label}`, onSelect: () => startEdit(duplicateScenario(s, newScenarioId(), copyName(s.name)), true) },
      { label: L.compare, onSelect: () => onCompare([{ key: c.key, label: c.label, scenario: s }], 1) },
      { label: L.exportJson, onSelect: () => downloadText(exportFileName(s), scenarioToJson(s), "application/json") },
      ...(!c.builtIn
        ? [
            {
              label: L.rename,
              onSelect: () => {
                const name = window.prompt(L.renamePrompt, s.name)?.trim();
                if (name) library.save({ ...s, name: name.slice(0, 120) });
              },
            },
            {
              label: L.delete,
              danger: true,
              onSelect: () => {
                if (window.confirm(L.confirmDelete(s.name))) library.remove(s.id as string);
              },
            },
          ]
        : []),
    ];
    return (
      <li key={c.key} className="group/tile glass flex min-w-0 flex-col gap-3 rounded-xl border border-line p-4 transition-colors duration-150 hover:border-accent/40">
        <div className="min-w-0">
          <h4 className={`${cardTitle} truncate`} title={c.label}>
            {c.label}
          </h4>
          {c.description && (
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted" title={c.description}>
              {c.description}
            </p>
          )}
        </div>
        {(events > 0 || s.seed !== 1 || entry?.savedAt) && (
          <div className="flex flex-wrap gap-1">
            {events > 0 && <span className={chipAccent}>{L.eventCount(events)}</span>}
            {s.seed !== 1 && (
              <span className={chip}>
                {L.seed} {s.seed}
              </span>
            )}
            {entry?.savedAt && (
              <span className={chip}>
                {L.savedAt} {entry.savedAt.slice(0, 16).replace("T", " ")}
              </span>
            )}
          </div>
        )}
        <dl className="mt-auto flex items-end gap-5">
          <div>
            <dt className={kpiLabel}>{L.people}</dt>
            <dd className="font-display text-xl font-semibold tabular text-fg">{s.attendance.toLocaleString("en-GB")}</dd>
          </div>
          {lanes && (
            <div title={L.lanesTitle(lanes.long)}>
              <dt className={kpiLabel}>{L.lanes}</dt>
              <dd className="font-display text-xl font-semibold tabular text-fg">{lanes.short}</dd>
            </div>
          )}
        </dl>
        <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-3">
          <button type="button" className={btn} onClick={() => onOpen(c.key, c.venueId)} aria-label={`${L.open} ${c.label}`}>
            {L.open}
          </button>
          <RowMenu label={L.more(c.label)} items={items} />
        </div>
      </li>
    );
  };

  const grid = "grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3";

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="library-heading" className={pageTitle}>
          {L.heading}
        </h2>
        <span className={chip} title={venueTitle}>
          <span className="max-w-[22rem] truncate">{venueTitle}</span>
        </span>
        <InfoTip text={L.intro} />
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className={btnGhost} onClick={() => fileRef.current?.click()}>
            {L.importJson}
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" aria-label={L.importJson} onChange={() => void onImport()} />
          <button type="button" className={editing ? btn : btnPrimary} onClick={() => startEdit(blankScenario(venue, newScenarioId(), builtIns[0]?.scenario.timeline.eventStart === null), true)}>
            <span aria-hidden="true">+</span>
            {L.newFromDefaults}
          </button>
        </div>
      </header>

      {message && (
        <div className={message.ok ? noticeOk : "rounded-lg border border-bad/40 bg-bad-soft px-3 py-2 text-sm text-fg"} role="status">
          {message.lines.map((l, k) => (
            <p key={k} className={k > 0 ? "text-xs text-muted" : undefined}>
              {l}
            </p>
          ))}
        </div>
      )}

      {editing && (
        <ScenarioEditor
          key={editing.key}
          venue={venueById(editing.scenario.venueId) ?? venue}
          base={editing.scenario}
          isNew={editing.isNew}
          onCancel={() => setEditing(null)}
          onSave={(s) => {
            library.save(s);
            setEditing(null);
            setMessage({ ok: true, lines: [`${strings.working.saved} “${s.name}”`] });
          }}
        />
      )}

      <section aria-labelledby="mine-heading" className="flex flex-col gap-2">
        <h3 id="mine-heading" className="eyebrow flex items-center gap-2">
          {L.mine}
          <span className="tabular">{mine.length}</span>
        </h3>
        {mine.length === 0 ? (
          <p className="flex items-center gap-3 rounded-xl border border-dashed border-line px-4 py-3 text-sm text-muted">
            <QueueLoader dots={5} className="shrink-0" />
            {L.none}
          </p>
        ) : (
          <ul className={grid}>{mine.map(tile)}</ul>
        )}
      </section>
      <section aria-labelledby="builtin-heading" className="flex flex-col gap-2">
        <h3 id="builtin-heading" className="eyebrow flex items-center gap-2">
          {remote ? strings.share.serverScenarios : L.builtIn}
          <span className="tabular">{builtIns.length}</span>
        </h3>
        <ul className={grid}>{builtIns.map(tile)}</ul>
      </section>
    </div>
  );
}
