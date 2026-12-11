/**
 * What the landing story shows at a moment (D-082): replays the precomputed engine traces
 * (traceData.ts) of the concert scenarios and turns queues into waits and pressure levels.
 * No DOM and no three.js here, so the page and the 3D scene share it.
 */

import { exampleVenues } from "@bottleneck/examples";
import { TRACE_3_LANES, TRACE_5_LANES, type ScenarioTrace } from "./traceData.ts";

export type LaneChoice = 3 | 5;
export const TRACES: Record<LaneChoice, ScenarioTrace> = { 3: TRACE_3_LANES, 5: TRACE_5_LANES };

/** The real venue the traces ran on. */
export const CONCERT = exampleVenues.find((v) => v.id === "belgrade-fair-concert")?.venue;

/** Mean service time of a stage in seconds (shifted lognormal: shift + e^(mu + sigma²/2)). */
function meanService(st: unknown, fallback: number): number {
  const s = st as { kind?: string; shift?: number; mu?: number; sigma?: number; mean?: number } | undefined;
  if (s?.kind === "shiftedLognormal" && s.mu !== undefined && s.sigma !== undefined) return (s.shift ?? 0) + Math.exp(s.mu + (s.sigma * s.sigma) / 2);
  return s?.mean ?? fallback;
}
export const SERVICE_SECONDS = {
  screening: meanService(CONCERT?.screeningStages?.[0]?.serviceTime, 3),
  gate: meanService(CONCERT?.gateGroups?.[0]?.serviceTime, 4),
};

/** The state of one scenario at scenario time `t` (seconds from the event start), interpolated. */
export interface Moment {
  t: number;
  screening: number[];
  gate: number[];
  walking: number;
  inside: number;
  /** People per second passing the gates into the grounds (from the inside count). */
  entering: number;
}

const at = (series: readonly number[], f: number) => {
  const i = Math.max(0, Math.min(series.length - 1, Math.floor(f)));
  const j = Math.min(series.length - 1, i + 1);
  const w = Math.max(0, Math.min(1, f - i));
  return (series[i] ?? 0) * (1 - w) + (series[j] ?? 0) * w;
};

export function sampleTrace(trace: ScenarioTrace, t: number): Moment {
  const f = (t - trace.start) / trace.step;
  return {
    t,
    screening: trace.screening.map((l) => at(l, f)),
    gate: trace.gate.map((l) => at(l, f)),
    walking: at(trace.walking, f),
    inside: at(trace.inside, f),
    entering: Math.max(0, at(trace.inside, f + 0.5) - at(trace.inside, f - 0.5)) / trace.step,
  };
}

export const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** Expected wait in minutes for someone joining the back of a stage's queues now. */
export function waitMinutes(queues: readonly number[], serviceSeconds: number): number {
  const open = Math.max(1, queues.length);
  return (sum(queues) / open) * (serviceSeconds / 60);
}

/** Pressure level (p0..p4) for a wait: flowing, busy, filling, queueing, jammed. */
export function waitLevel(minutes: number): 0 | 1 | 2 | 3 | 4 {
  if (minutes <= 1) return 0;
  if (minutes <= 3) return 1;
  if (minutes <= 8) return 2;
  if (minutes <= 15) return 3;
  return 4;
}

/** Bar fill (0..1) for a wait: 20 minutes or more fills it. */
export const waitFill = (minutes: number) => Math.max(0, Math.min(1, minutes / 20));

/** Peak total queue at the gate over the whole run, with the peak wait (for the proof numbers). */
export function peakOf(trace: ScenarioTrace): { queue: number; wait: number } {
  let queue = 0;
  let wait = 0;
  for (let i = 0; i < trace.walking.length; i++) {
    const lanes = trace.gate.map((l) => l[i] ?? 0);
    queue = Math.max(queue, sum(lanes));
    wait = Math.max(wait, waitMinutes(lanes, SERVICE_SECONDS.gate));
  }
  return { queue: Math.round(queue), wait };
}

/** "18:42" for scenario time `t`, with the event start at 20:00 (the scenarios' reference clock). */
export function clock(t: number, reference = 20 * 3600): string {
  const s = (((reference + Math.round(t)) % 86400) + 86400) % 86400;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * The scroll story: four steps over the sticky stage. `progress` 0..1 maps to a step (0..3) and to a
 * scenario time inside the step's window, so scrolling plays the evening forwards.
 */
export const STORY = [
  { from: -5400, to: -5400, lanes: 3 as LaneChoice, crowd: false },
  { from: -5100, to: -3300, lanes: 3 as LaneChoice, crowd: true },
  { from: -3300, to: -120, lanes: 3 as LaneChoice, crowd: true },
  // The fix: the same moment with five lanes (the scene eases the queue away).
  { from: -120, to: -120, lanes: 5 as LaneChoice, crowd: true },
] as const;

export function storyAt(progress: number): { step: number; within: number; t: number } {
  const p = Math.max(0, Math.min(0.9999, progress)) * STORY.length;
  const step = Math.floor(p);
  const within = p - step;
  const s = STORY[step] ?? STORY[0];
  // Hold the last part of each step still, so the text can be read on a settled picture.
  const k = Math.min(1, within / 0.75);
  return { step, within, t: s.from + (s.to - s.from) * k };
}
