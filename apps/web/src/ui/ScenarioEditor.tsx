import { useState, type ReactNode } from "react";
import { CAR_SHARE_DEFAULTS } from "@bottleneck/engine";
import type { Scenario, TimedEvent, Venue } from "@bottleneck/schema";
import {
  ARRIVAL_PRESETS,
  BAG_POLICIES,
  BARRIER_SERVICE_TYPES,
  DEPARTURE_PRESETS,
  EVENT_TYPES,
  OVERFLOW_RULES,
  PAYMENT_MODES,
  STALL_CHOICES,
  editTime,
  formToScenario,
  newEventForm,
  scenarioToForm,
  venueHasParking,
  type BarrierForm,
  type ElementForm,
  type EventForm,
  type LotForm,
  type Problem,
  type ScenarioForm,
  type ServiceMode,
  type TimeField,
} from "../library/form.ts";
import { venueElements } from "../library/scenarios.ts";
import { checkScenario } from "../library/validate.ts";
import { formatDistribution } from "../sim/format.ts";
import { strings } from "../strings.ts";
import { loadScenarioValidator } from "../validation/loadValidator.ts";
import { IconChevron, InfoTip } from "./icons.tsx";
import { btn, btnGhost, btnPrimary, btnSmall, cardTitle, chip, chipAccent, chipBad, details, detailsSummary, input, labelText, link, panel, table, td, th } from "./styles.ts";

const E = strings.editor;
const U = E.units;

/** A labelled field; `unit` shows as a quiet suffix inside the input (and is read out with the label). */
function Field({ label, children, wide, unit, hint }: { label: string; children: ReactNode; wide?: boolean; unit?: string; hint?: string }) {
  return (
    <label className={`${labelText} ${wide ? "sm:col-span-2" : ""}`}>
      <span className="flex items-center gap-1">
        {label}
        {unit && <span className="sr-only"> ({unit})</span>}
        {hint && <InfoTip text={hint} />}
      </span>
      {unit ? (
        <span className="relative flex [&>input]:w-full [&>input]:pr-12">
          {children}
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center font-mono text-[11px] text-subtle">
            {unit}
          </span>
        </span>
      ) : (
        children
      )}
    </label>
  );
}

/** A collapsible group of the form: closed by default, opens by itself when one of its fields has a problem. */
function Section({ title, intro, summary, bad, children }: { title: string; intro?: string; summary: ReactNode; bad: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [wasBad, setWasBad] = useState(bad);
  if (bad !== wasBad) {
    setWasBad(bad);
    if (bad) setOpen(true);
  }
  return (
    <details className={details} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className={`${detailsSummary} py-2.5`}>
        <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
        <span className={cardTitle}>{title}</span>
        {intro && <InfoTip text={intro} />}
        <span className="ml-auto">{summary}</span>
      </summary>
      <div className="border-t border-line/70 px-3 pt-3 pb-3.5">{children}</div>
    </details>
  );
}

/** "3 changed" or "defaults", for a section's summary line. */
const changedChip = (n: number) => (n > 0 ? <span className={chipAccent}>{E.changed(n)}</span> : <span className={chip}>{E.defaults}</span>);
const filled = (...values: string[]) => values.filter((v) => v.trim() !== "").length;

/** The scenario editor (spec 6.3). Works on a text form; validates against the JSON Schema before saving. */
export function ScenarioEditor({ venue, base: initialBase, isNew, onSave, onCancel }: { venue: Venue; base: Scenario; isNew: boolean; onSave: (s: Scenario) => void; onCancel: () => void }) {
  const [base, setBase] = useState(initialBase);
  const [form, setForm] = useState<ScenarioForm>(() => scenarioToForm(initialBase, venue));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [checking, setChecking] = useState(false);
  const [json, setJson] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);

  const set = <K extends keyof ScenarioForm>(key: K, value: ScenarioForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  const setTime = (key: "gatesOpen" | "eventStart" | "eventEnd" | "horizon", text: string) => setForm((f) => ({ ...f, [key]: editTime(f[key], text) }));
  const setElement = (id: string, patch: Partial<ElementForm>) => setForm((f) => ({ ...f, elements: f.elements.map((e) => (e.id === id ? { ...e, ...patch } : e)) }));
  const setBarrier = (id: string, patch: Partial<BarrierForm>) => setForm((f) => ({ ...f, barriers: f.barriers.map((b) => (b.id === id ? { ...b, ...patch } : b)) }));
  const setLot = (id: string, patch: Partial<LotForm>) => setForm((f) => ({ ...f, lots: f.lots.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
  const setEvent = (key: number, patch: Partial<EventForm>) => setForm((f) => ({ ...f, events: f.events.map((e) => (e.key === key ? { ...e, ...patch } : e)) }));
  const bad = (field: string) => problems.some((p) => p.field === field || p.field.startsWith(`${field}.`));
  const anyBad = (...fields: string[]) => fields.some(bad);
  const cls = (field: string) => `${input} ${bad(field) ? "border-bad ring-1 ring-bad" : ""}`;

  const save = async () => {
    const r = formToScenario(form, base, venue);
    if (!r.scenario) {
      setProblems(r.problems);
      return;
    }
    setChecking(true);
    try {
      const validate = await loadScenarioValidator();
      const found = checkScenario(r.scenario, venue, validate);
      setProblems(found);
      if (found.length === 0) onSave(r.scenario);
    } finally {
      setChecking(false);
    }
  };

  const applyJson = () => {
    try {
      const parsed = JSON.parse(json) as Scenario;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof parsed.timeline !== "object") throw new Error("not a scenario object");
      const next = { ...parsed, id: base.id, venueId: venue.id ?? parsed.venueId };
      setBase(next);
      setForm(scenarioToForm(next, venue));
      setJsonError(null);
      setProblems([]);
    } catch (e) {
      setJsonError(`${E.jsonInvalid} ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const groups = venueElements(venue);
  const parking = venueHasParking(venue);
  const lotsOfVenue = venue.parkingLots ?? [];
  const timeInput = (key: "gatesOpen" | "eventStart" | "eventEnd" | "horizon", label: string, f: TimeField, disabled = false) => (
    <Field label={label} unit={U.min}>
      <input className={cls(key)} inputMode="decimal" value={f.text} disabled={disabled} onChange={(e) => setTime(key, e.target.value)} />
    </Field>
  );
  const suggested = Math.round(CAR_SHARE_DEFAULTS[form.eventType] * 100);
  const vehicleKeys = ["cardSharePercent", "carExitDelay", "carBoardDelay", "carLength", "carGap", "aisleSpeed", "parkManoeuvre"] as const;
  const legend = "eyebrow mb-2";

  return (
    <section className={`${panel} flex flex-col gap-5 pb-0`} aria-labelledby="editor-heading">
      <h2 id="editor-heading" className="font-display text-lg font-semibold tracking-tight">
        {isNew ? E.headingNew : E.headingEdit}: {form.name || "…"}
      </h2>

      <fieldset className="grid gap-3 sm:grid-cols-4">
        <legend className={legend}>{E.general}</legend>
        <Field label={E.name} wide>
          <input className={cls("name")} value={form.name} maxLength={120} onChange={(e) => set("name", e.target.value)} />
        </Field>
        <Field label={E.eventType}>
          <select
            className={cls("eventType")}
            value={form.eventType}
            onChange={(e) => {
              const t = e.target.value as ScenarioForm["eventType"];
              // A fair is open-door; the others have a fixed start.
              setForm((f) => ({ ...f, eventType: t, fixedStart: t !== "fair" }));
            }}
          >
            {EVENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {E.eventTypes[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={E.attendance} unit={U.people}>
          <input className={cls("attendance")} inputMode="numeric" value={form.attendance} onChange={(e) => set("attendance", e.target.value)} />
        </Field>
        <Field label={E.arrivals}>
          <select className={cls("arrivalPreset")} value={form.arrivalPreset} onChange={(e) => set("arrivalPreset", e.target.value as ScenarioForm["arrivalPreset"])}>
            {ARRIVAL_PRESETS.map((p) => (
              <option key={p} value={p}>
                {E.presets[p]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={E.departures}>
          <select className={cls("departurePreset")} value={form.departurePreset} onChange={(e) => set("departurePreset", e.target.value as ScenarioForm["departurePreset"])}>
            <option value="">{E.departuresNone}</option>
            {DEPARTURE_PRESETS.filter((p) => p !== "custom" || (form.departureCustomPoints > 0 && form.keepDeparturePoints)).map((p) => (
              <option key={p} value={p}>
                {E.departurePresets[p]}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex flex-col gap-1">
          <Field label={E.carShare} unit={U.pct}>
            <input className={cls("carSharePercent")} inputMode="decimal" value={form.carSharePercent} onChange={(e) => set("carSharePercent", e.target.value)} />
          </Field>
          {parking ? (
            <p className="flex items-center gap-1 text-[11px] text-subtle">
              <span className="tabular">{suggested}%</span>
              <InfoTip text={E.carShareHint(E.eventTypes[form.eventType].toLowerCase(), suggested)} />
              <button type="button" className={`${link} ml-1`} onClick={() => set("carSharePercent", String(suggested))}>
                {E.carShareUse}
              </button>
            </p>
          ) : (
            <p className="flex items-center gap-1 text-[11px] text-subtle">
              <span>{E.noCarPark}</span>
              <InfoTip text={E.carShareNoParking} />
            </p>
          )}
        </div>
        <Field label={E.seed}>
          <input className={cls("seed")} inputMode="numeric" value={form.seed} onChange={(e) => set("seed", e.target.value)} />
        </Field>
        {form.customPoints > 0 && form.keepCustomPoints && (
          <p className="flex items-center gap-2 text-xs text-muted sm:col-span-4">
            <span className={chipAccent}>{E.customPoints(form.customPoints)}</span>
            <button type="button" className={link} onClick={() => setForm((f) => ({ ...f, keepCustomPoints: false, arrivalPreset: f.arrivalPreset === "custom" ? (f.eventType === "fair" ? "fair" : f.eventType) : f.arrivalPreset }))}>
              {E.removePoints}
            </button>
          </p>
        )}
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-6">
        <legend className={`${legend} flex items-center gap-1.5`}>
          {E.timeline}
          <InfoTip text={E.timelineIntro} />
        </legend>
        <Field label={E.referenceClock}>
          <input className={cls("referenceClock")} placeholder="HH:MM" value={form.referenceClock} onChange={(e) => set("referenceClock", e.target.value)} />
        </Field>
        {timeInput("gatesOpen", E.gatesOpen, form.gatesOpen)}
        {timeInput("eventStart", E.eventStart, form.eventStart, !form.fixedStart)}
        {timeInput("eventEnd", E.eventEnd, form.eventEnd)}
        {timeInput("horizon", E.horizon, form.horizon)}
        <label className="flex h-8 items-center gap-2 self-end text-sm text-muted">
          <input type="checkbox" checked={form.fixedStart} onChange={(e) => set("fixedStart", e.target.checked)} />
          {E.fixedStart}
        </label>
      </fieldset>

      <fieldset className="flex flex-col">
        <legend className={`${legend} flex items-center gap-1.5`}>
          {E.elements}
          <InfoTip text={E.elementsIntro} />
        </legend>
        <div className="overflow-x-auto">
          <table className={table}>
            <thead>
              <tr>
                <th className={th}>{E.element}</th>
                <th className={th}>{E.laneCount}</th>
                <th className={th}>{E.serviceTime}</th>
                <th className={th}>{E.scanFailure}</th>
              </tr>
            </thead>
            <tbody>
              {form.elements.map((el) => {
                const v = groups.find((g) => g.id === el.id);
                const f = `elements.${el.id}`;
                return (
                  <tr key={el.id} className="align-top">
                    <td className={`${td} pt-3`}>{el.name}</td>
                    <td className={td}>
                      <input className={`${cls(`${f}.laneCount`)} w-16`} inputMode="numeric" placeholder={String(v?.laneCount ?? "")} aria-label={`${el.name}: ${E.laneCount}`} value={el.laneCount} onChange={(e) => setElement(el.id, { laneCount: e.target.value })} />
                    </td>
                    <td className={td}>
                      <div className="flex flex-wrap items-center gap-1">
                        <select className={input} aria-label={`${el.name}: ${E.serviceTime}`} value={el.serviceMode} onChange={(e) => setElement(el.id, { serviceMode: e.target.value as ServiceMode })}>
                          {(["default", "simple", "json"] as const).map((m) => (
                            <option key={m} value={m}>
                              {E.serviceModes[m]}
                            </option>
                          ))}
                        </select>
                        {el.serviceMode === "default" && v && <span className="font-mono text-xs text-subtle">{formatDistribution(v.serviceTime, "s")}</span>}
                        {el.serviceMode === "simple" && (
                          <>
                            <input className={`${cls(`${f}.serviceMin`)} w-16`} inputMode="decimal" aria-label={`${el.name}: ${E.min}`} value={el.serviceMin} onChange={(e) => setElement(el.id, { serviceMin: e.target.value })} />
                            <span className="text-xs text-subtle">{E.min} +</span>
                            <input className={`${cls(`${f}.serviceMean`)} w-16`} inputMode="decimal" aria-label={`${el.name}: ${E.mean}`} value={el.serviceMean} onChange={(e) => setElement(el.id, { serviceMean: e.target.value })} />
                            <span className="text-xs text-subtle">{E.mean},</span>
                            <input className={`${cls(`${f}.serviceSigma`)} w-14`} inputMode="decimal" aria-label={`${el.name}: ${E.sigma}`} value={el.serviceSigma} onChange={(e) => setElement(el.id, { serviceSigma: e.target.value })} />
                            <span className="text-xs text-subtle">{E.sigma}</span>
                          </>
                        )}
                        {el.serviceMode === "json" && (
                          <textarea className={`${cls(`${f}.serviceJson`)} h-auto w-full py-1.5 font-mono text-xs`} rows={2} aria-label={`${el.name}: ${E.serviceModes.json}`} value={el.serviceJson} onChange={(e) => setElement(el.id, { serviceJson: e.target.value })} />
                        )}
                      </div>
                    </td>
                    <td className={td}>
                      {el.kind === "gate" ? (
                        <input
                          className={`${cls(`${f}.scanFailurePercent`)} w-16`}
                          inputMode="decimal"
                          placeholder={v?.scanFailureRate !== null && v?.scanFailureRate !== undefined ? String(v.scanFailureRate * 100) : ""}
                          aria-label={`${el.name}: ${E.scanFailure}`}
                          value={el.scanFailurePercent}
                          onChange={(e) => setElement(el.id, { scanFailurePercent: e.target.value })}
                        />
                      ) : (
                        <span className="text-xs text-subtle">–</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </fieldset>

      <div className="flex flex-col gap-2">
        {parking && (
          <Section title={E.vehicles} intro={E.vehiclesIntro} bad={anyBad("occupancy", ...vehicleKeys)} summary={changedChip(filled(form.occupancy, ...vehicleKeys.map((k) => form[k])))}>
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label={E.occupancy} hint={E.occupancyHint} wide>
                <input className={cls("occupancy")} placeholder="0.35, 0.35, 0.18, 0.12" value={form.occupancy} onChange={(e) => set("occupancy", e.target.value)} />
              </Field>
              {(
                [
                  ["cardSharePercent", E.cardShare, "70", U.pct],
                  ["carExitDelay", E.carExitDelay, "20", U.s],
                  ["carBoardDelay", E.carBoardDelay, "20", U.s],
                  ["carLength", E.carLength, "4.5", U.m],
                  ["carGap", E.carGap, "2.5", U.m],
                  ["aisleSpeed", E.aisleSpeed, "8", U.kmh],
                  ["parkManoeuvre", E.parkManoeuvre, "6", U.s],
                ] as const
              ).map(([key, label, placeholder, unit]) => (
                <Field key={key} label={label} unit={unit}>
                  <input className={cls(key)} inputMode="decimal" placeholder={placeholder} value={form[key]} onChange={(e) => set(key, e.target.value)} />
                </Field>
              ))}
            </div>
          </Section>
        )}

        {form.barriers.length > 0 && (
          <Section title={E.barriers} intro={E.barriersIntro} bad={anyBad("barriers")} summary={changedChip(form.barriers.reduce((n, b) => n + filled(b.laneCount, b.serviceType, b.misreadPercent), 0))}>
            <div className="overflow-x-auto">
              <table className={table}>
                <thead>
                  <tr>
                    <th className={th}>{E.barrier}</th>
                    <th className={th}>{E.laneCount}</th>
                    <th className={th}>{E.serviceType}</th>
                    <th className={th}>{E.misread}</th>
                  </tr>
                </thead>
                <tbody>
                  {form.barriers.map((b) => {
                    const vb = venue.vehicleBarriers?.find((x) => x.id === b.id);
                    const f = `barriers.${b.id}`;
                    return (
                      <tr key={b.id}>
                        <td className={td}>
                          {b.name} <span className="text-xs text-subtle">({b.kind === "entry" ? strings.barriers.entry : strings.barriers.exit})</span>
                        </td>
                        <td className={td}>
                          <input className={`${cls(`${f}.laneCount`)} w-16`} inputMode="numeric" placeholder={String(vb?.laneCount ?? "")} aria-label={`${b.name}: ${E.laneCount}`} value={b.laneCount} onChange={(e) => setBarrier(b.id, { laneCount: e.target.value })} />
                        </td>
                        <td className={td}>
                          <select className={input} aria-label={`${b.name}: ${E.serviceType}`} value={b.serviceType} onChange={(e) => setBarrier(b.id, { serviceType: e.target.value as BarrierForm["serviceType"] })}>
                            <option value="">
                              {E.venueValue} ({vb ? strings.parameters.serviceTypes[vb.serviceType] : "–"})
                            </option>
                            {BARRIER_SERVICE_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {strings.parameters.serviceTypes[t]}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className={td}>
                          <input className={`${cls(`${f}.misreadPercent`)} w-16`} inputMode="decimal" placeholder={vb?.misread ? String(vb.misread.rate * 100) : "5"} aria-label={`${b.name}: ${E.misread}`} value={b.misreadPercent} onChange={(e) => setBarrier(b.id, { misreadPercent: e.target.value })} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Section>
        )}

        {form.lots.length > 0 && (
          <Section title={E.lots} intro={E.lotsIntro} bad={anyBad("lots")} summary={changedChip(form.lots.reduce((n, l) => n + filled(l.paymentMode, l.stallChoice, l.overflowRule), 0))}>
            <div className="overflow-x-auto">
              <table className={table}>
                <thead>
                  <tr>
                    <th className={th}>{E.lot}</th>
                    <th className={th}>{E.paymentMode}</th>
                    <th className={th}>{E.stallChoice}</th>
                    <th className={th}>{E.overflow}</th>
                  </tr>
                </thead>
                <tbody>
                  {form.lots.map((l) => {
                    const vl = venue.parkingLots?.find((x) => x.id === l.id);
                    const venueText = (v: string | undefined) => `${E.venueValue}${v ? ` (${v})` : ""}`;
                    return (
                      <tr key={l.id} className="align-top">
                        <td className={`${td} pt-3`}>{l.name}</td>
                        <td className={td}>
                          <select className={input} aria-label={`${l.name}: ${E.paymentMode}`} value={l.paymentMode} onChange={(e) => setLot(l.id, { paymentMode: e.target.value as LotForm["paymentMode"] })}>
                            <option value="">{venueText(vl?.paymentMode ? strings.parameters.paymentModes[vl.paymentMode] : undefined)}</option>
                            {PAYMENT_MODES.map((m) => (
                              <option key={m} value={m}>
                                {strings.parameters.paymentModes[m]}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className={td}>
                          <select className={input} aria-label={`${l.name}: ${E.stallChoice}`} value={l.stallChoice} onChange={(e) => setLot(l.id, { stallChoice: e.target.value as LotForm["stallChoice"] })}>
                            <option value="">{venueText(vl?.stallChoice ? strings.parameters.stallChoices[vl.stallChoice] : undefined)}</option>
                            {STALL_CHOICES.map((m) => (
                              <option key={m} value={m}>
                                {strings.parameters.stallChoices[m]}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className={td}>
                          <div className="flex flex-wrap gap-1">
                            <select className={input} aria-label={`${l.name}: ${E.overflow}`} value={l.overflowRule} onChange={(e) => setLot(l.id, { overflowRule: e.target.value as LotForm["overflowRule"], divertTo: l.divertTo || (form.lots.find((x) => x.id !== l.id)?.id ?? "") })}>
                              <option value="">{venueText(vl?.overflow ? strings.parameters.overflowRules[vl.overflow.rule] : undefined)}</option>
                              {OVERFLOW_RULES.filter((r) => r !== "divert" || form.lots.length > 1).map((r) => (
                                <option key={r} value={r}>
                                  {strings.parameters.overflowRules[r]}
                                </option>
                              ))}
                            </select>
                            {l.overflowRule === "divert" && (
                              <select className={cls(`lots.${l.id}.divertTo`)} aria-label={`${l.name}: ${E.divertTo}`} value={l.divertTo} onChange={(e) => setLot(l.id, { divertTo: e.target.value })}>
                                {form.lots
                                  .filter((x) => x.id !== l.id)
                                  .map((x) => (
                                    <option key={x.id} value={x.id}>
                                      {x.name}
                                    </option>
                                  ))}
                              </select>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Section>
        )}

        <Section
          title={E.parameters}
          intro={E.parametersIntro}
          bad={anyBad("walking", "nearestLaneSharePercent", "groupSizes", "bagPolicy", "decisionDistance", "logitScale", "jockeyThreshold")}
          summary={changedChip(filled(form.walking?.mean ?? "", form.walking?.sd ?? "", form.nearestLaneSharePercent, form.groupSizes, form.bagPolicy, form.decisionDistance, form.logitScale, form.jockeyThreshold))}
        >
          <div className="grid gap-3 sm:grid-cols-4">
            {form.walking ? (
              <>
                <Field label={E.walkingMean} unit={U.ms}>
                  <input className={cls("walking.mean")} inputMode="decimal" placeholder="1.3" value={form.walking.mean} onChange={(e) => set("walking", { mean: e.target.value, sd: form.walking?.sd ?? "" })} />
                </Field>
                <Field label={E.walkingSd} unit={U.ms}>
                  <input className={cls("walking.sd")} inputMode="decimal" placeholder="0.25" value={form.walking.sd} onChange={(e) => set("walking", { mean: form.walking?.mean ?? "", sd: e.target.value })} />
                </Field>
              </>
            ) : (
              <p className="text-xs text-subtle sm:col-span-2">{E.walkingAdvanced}</p>
            )}
            <Field label={E.nearestShare} unit={U.pct}>
              <input className={cls("nearestLaneSharePercent")} inputMode="decimal" placeholder="30" value={form.nearestLaneSharePercent} onChange={(e) => set("nearestLaneSharePercent", e.target.value)} />
            </Field>
            <Field label={E.groupSizes} hint={E.groupSizesHint}>
              <input className={cls("groupSizes")} placeholder="0.3, 0.4, 0.15, 0.1, 0.05" value={form.groupSizes} onChange={(e) => set("groupSizes", e.target.value)} />
            </Field>
            <Field label={E.bagPolicy}>
              <select className={input} value={form.bagPolicy} onChange={(e) => set("bagPolicy", e.target.value as ScenarioForm["bagPolicy"])}>
                <option value="">{E.bagPolicyDefault}</option>
                {BAG_POLICIES.map((b) => (
                  <option key={b} value={b}>
                    {strings.parameters.bagPolicies[b]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={E.decisionDistance} unit={U.m}>
              <input className={cls("decisionDistance")} inputMode="decimal" placeholder="20" value={form.decisionDistance} onChange={(e) => set("decisionDistance", e.target.value)} />
            </Field>
            <Field label={E.logitScale} unit={U.s}>
              <input className={cls("logitScale")} inputMode="decimal" placeholder="15" value={form.logitScale} onChange={(e) => set("logitScale", e.target.value)} />
            </Field>
            <Field label={E.jockeyThreshold} unit={U.people}>
              <input className={cls("jockeyThreshold")} inputMode="numeric" placeholder="3" value={form.jockeyThreshold} onChange={(e) => set("jockeyThreshold", e.target.value)} />
            </Field>
          </div>
        </Section>

        <Section title={E.events} intro={E.eventsIntro} bad={anyBad("events")} summary={form.events.length > 0 ? <span className={chipAccent}>{form.events.length}</span> : <span className={chip}>{E.noEvents}</span>}>
          <div className="flex flex-col gap-2">
            {form.events.map((ev) => (
              <div key={ev.key} className="flex flex-wrap items-end gap-2 border-b border-line/70 pb-2">
                <Field label={strings.editor.eventType}>
                  <select className={input} value={ev.kind} onChange={(e) => setEvent(ev.key, { kind: e.target.value as TimedEvent["kind"] })}>
                    {(lotsOfVenue.length > 0 ? (["laneFail", "laneReopen", "busBurst", "lotClose"] as const) : (["laneFail", "laneReopen", "busBurst"] as const)).map((k) => (
                      <option key={k} value={k}>
                        {E.eventKinds[k]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={E.at}>
                  <input className={`${cls(`events.${ev.key}.at`)} w-24`} inputMode="decimal" value={ev.at.text} onChange={(e) => setEvent(ev.key, { at: editTime(ev.at, e.target.value) })} />
                </Field>
                {ev.kind === "busBurst" ? (
                  <>
                    <Field label={E.source}>
                      <select className={cls(`events.${ev.key}.sourceId`)} value={ev.sourceId} onChange={(e) => setEvent(ev.key, { sourceId: e.target.value })}>
                        {venue.sources.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label={E.count}>
                      <input className={`${cls(`events.${ev.key}.count`)} w-20`} inputMode="numeric" value={ev.count} onChange={(e) => setEvent(ev.key, { count: e.target.value })} />
                    </Field>
                  </>
                ) : ev.kind === "lotClose" ? (
                  <Field label={E.lotChoice}>
                    <select className={cls(`events.${ev.key}.groupId`)} value={ev.groupId} onChange={(e) => setEvent(ev.key, { groupId: e.target.value })}>
                      {lotsOfVenue.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : (
                  <>
                    <Field label={E.group}>
                      <select className={cls(`events.${ev.key}.groupId`)} value={ev.groupId} onChange={(e) => setEvent(ev.key, { groupId: e.target.value })}>
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label={E.lane}>
                      <input className={`${cls(`events.${ev.key}.laneNumber`)} w-16`} inputMode="numeric" value={ev.laneNumber} onChange={(e) => setEvent(ev.key, { laneNumber: e.target.value })} />
                    </Field>
                  </>
                )}
                <button type="button" className={`${btnGhost} text-xs`} onClick={() => setForm((f) => ({ ...f, events: f.events.filter((x) => x.key !== ev.key) }))}>
                  {E.remove}
                </button>
              </div>
            ))}
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["laneFail", E.addFail],
                  ["laneReopen", E.addReopen],
                  ["busBurst", E.addBurst],
                  ...(lotsOfVenue.length > 0 ? ([["lotClose", E.addLotClose]] as const) : []),
                ] as const
              ).map(([kind, text]) => (
                <button key={kind} type="button" className={btnSmall} onClick={() => setForm((f) => ({ ...f, events: [...f.events, newEventForm(kind, venue, f.fixedStart ? (f.gatesOpen.seconds ?? 0) + 1800 : 1800)] }))}>
                  {text}
                </button>
              ))}
            </div>
          </div>
        </Section>

        <details
          className={details}
          onToggle={(e) => {
            if ((e.target as HTMLDetailsElement).open) {
              const r = formToScenario(form, base, venue);
              setJson(JSON.stringify(r.scenario ?? base, null, 2));
            }
          }}
        >
          <summary className={`${detailsSummary} py-2.5`}>
            <IconChevron className="chevron transition-transform duration-200" width={12} height={12} />
            <span className={cardTitle}>{E.json}</span>
          </summary>
          <div className="border-t border-line/70 px-3 pt-3 pb-3.5">
            <textarea className={`${input} h-64 w-full py-2 font-mono text-xs`} value={json} onChange={(e) => setJson(e.target.value)} aria-label={E.json} />
            <button type="button" className={`${btnSmall} mt-2`} onClick={applyJson}>
              {E.applyJson}
            </button>
            {jsonError && <p className="mt-1 text-xs text-bad">{jsonError}</p>}
          </div>
        </details>
      </div>

      {/* Sticky footer: problems as chips, then Save (the one primary) and Cancel. */}
      <div className="sticky bottom-0 -mx-5 flex flex-col gap-2 rounded-b-xl border-t border-line bg-surface px-5 py-3">
        {problems.length > 0 && (
          <div role="alert" className="flex flex-col gap-1.5">
            <p className="font-mono text-[10.5px] font-medium tracking-[0.14em] text-bad uppercase">{E.problems}</p>
            <ul className="flex flex-wrap gap-1.5">
              {problems.map((p, k) => (
                <li key={k} className={`${chipBad} rounded-md whitespace-normal`}>
                  {p.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex gap-2">
          <button type="button" className={btnPrimary} onClick={() => void save()} disabled={checking}>
            {checking ? E.validating : E.save}
          </button>
          <button type="button" className={btn} onClick={onCancel}>
            {E.cancel}
          </button>
        </div>
      </div>
    </section>
  );
}
