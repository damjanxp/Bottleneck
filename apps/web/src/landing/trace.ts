/**
 * Landing page data (D-082): samples a real engine run of a scenario into a small trace that the
 * landing scene replays. Used only by the test and by whoever regenerates `traceData.ts`; the
 * landing page itself imports the precomputed data, never the engine (a full concert run takes
 * several seconds, too heavy for a first visit).
 */

import { AgentState, createRun } from "@bottleneck/engine";
import type { Scenario, Venue } from "@bottleneck/schema";
import type { ScenarioTrace } from "./traceData.ts";

/** Seconds of scenario time between samples. */
export const TRACE_STEP = 60;

/**
 * Runs `scenario` from the start and samples every TRACE_STEP seconds of scenario time, until the
 * run ends or (if given) scenario time `until`. Only walking lanes at screening and gate elements
 * are kept (pay machines belong to the car park).
 */
export function computeTrace(venue: Venue, scenario: Scenario, until = Number.POSITIVE_INFINITY): ScenarioTrace {
  const run = createRun(venue, scenario);
  const kept = run.lanes.map((l, i) => ({ l, i })).filter(({ l }) => l.elementKind === "screening" || l.elementKind === "gate");
  const stageOf = (kind: string) => kept.filter(({ l }) => l.elementKind === kind).sort((a, b) => a.l.laneIndex - b.l.laneIndex);
  const screening = stageOf("screening");
  const gate = stageOf("gate");
  const start = Math.ceil(run.toScenarioTime(0) / TRACE_STEP) * TRACE_STEP;
  const trace: ScenarioTrace = { id: String(scenario.id), start, step: TRACE_STEP, people: run.agentCount, screening: screening.map(() => []), gate: gate.map(() => []), walking: [], inside: [] };
  let next = start;
  const sample = () => {
    const states = run.laneStates();
    const counts = run.countsByState();
    screening.forEach(({ i }, k) => trace.screening[k]?.push(states[i]?.queueLength ?? 0));
    gate.forEach(({ i }, k) => trace.gate[k]?.push(states[i]?.queueLength ?? 0));
    trace.walking.push(counts[AgentState.Walking] ?? 0);
    trace.inside.push(counts[AgentState.Inside] ?? 0);
    next += TRACE_STEP;
  };
  while (!run.done && next <= until) {
    if (run.toScenarioTime(run.time) >= next) sample();
    else run.step();
  }
  return trace;
}
