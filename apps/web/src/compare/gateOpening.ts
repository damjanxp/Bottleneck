/**
 * "How late can the gates open?" in the browser (review E6, D-076): each scenario with a fixed
 * start is run with the gates opening at several times before the start, all with the same seed
 * (common random numbers), and the answer is the latest opening at which at least `target` of the
 * people who arrived before the start are through the gates by the start.
 *
 * Why "of those who arrived before the start": the arrival presets let some people arrive late on
 * purpose (about 11% after a concert's start, review E3), so "95% of everyone" could never be
 * met. Latecomers are reported separately.
 */

import type { Scenario } from "@bottleneck/schema";
import type { MetricsSummary } from "../workerProtocol.ts";
import type { CompareEntry, Job } from "./plan.ts";

/** Candidate openings, minutes before the start, earliest first. */
export const GATE_CANDIDATES = [120, 105, 90, 75, 60, 45, 30, 20, 10] as const;
export const GATE_TARGETS = [0.9, 0.95, 0.99] as const;

/** True if the scenario has a fixed start (a gate-opening question makes sense). */
export function hasFixedStart(s: Scenario): boolean {
  return s.timeline.eventStart !== null && s.timeline.eventStart !== undefined;
}

/**
 * The scenario with its gates opening `minutes` before the start. The run stops a minute after
 * the start: the question only needs the state at the start, and the rest of the evening (the
 * queue draining, departures) would take most of the time.
 */
export function withGatesOpen(s: Scenario, minutes: number): Scenario {
  const start = s.timeline.eventStart as number;
  return { ...s, timeline: { ...s.timeline, gatesOpen: start - minutes * 60, horizon: Math.min(s.timeline.horizon, start + 60) } };
}

export interface GateJob extends Job {
  minutes: number;
}

/**
 * One round of the search: a job for candidate `round` of every entry still searching, all with
 * the first entry's seed. The search goes from the earliest opening to the latest and stops an
 * entry at its first miss (an earlier opening never gets fewer people in), which skips the late
 * openings, the slowest runs (a large crowd waiting at closed gates).
 */
export function gateRound(entries: readonly CompareEntry[], searching: ReadonlySet<number>, round: number): GateJob[] {
  const seed = entries[0]?.scenario.seed ?? 1;
  const minutes = GATE_CANDIDATES[round];
  if (minutes === undefined) return [];
  const jobs: GateJob[] = [];
  entries.forEach((e, i) => {
    if (!searching.has(i) || !hasFixedStart(e.scenario)) return;
    jobs.push({ jobId: jobs.length, entryIndex: i, seedIndex: 0, seed, minutes, scenario: { ...withGatesOpen(e.scenario, minutes), seed } });
  });
  return jobs;
}

/** Entries the search starts with: those with a fixed start. */
export function searchable(entries: readonly CompareEntry[]): Set<number> {
  return new Set(entries.flatMap((e, i) => (hasFixedStart(e.scenario) ? [i] : [])));
}

/** Share of the people who arrived before the start that are through the gates by the start (1 if nobody arrived). */
export function onTimeInside(m: Pick<MetricsSummary, "agentCount" | "arrivedButOutsideAtStart" | "notYetArrivedAtStart">): number {
  const arrived = m.agentCount - (m.notYetArrivedAtStart ?? 0);
  return arrived <= 0 ? 1 : 1 - (m.arrivedButOutsideAtStart ?? 0) / arrived;
}

export interface GatePoint {
  minutes: number;
  share: number;
}

/**
 * The latest opening (fewest minutes before the start) that meets the target, or null if none
 * does. Like the server's sweep (D-060), the latest candidate that meets it.
 */
export function latestOpening(points: readonly GatePoint[], target: number): number | null {
  const meeting = points.filter((p) => p.share >= target - 1e-12).map((p) => p.minutes);
  return meeting.length ? Math.min(...meeting) : null;
}

/** "1 h 30 min", "45 min". */
export function formatMinutes(m: number): string {
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? (r > 0 ? `${h} h ${r} min` : `${h} h`) : `${r} min`;
}
