import { describe, expect, it } from "vitest";
import { createRun } from "@bottleneck/engine";
import { exampleVenues } from "@bottleneck/examples";
import type { Scenario } from "@bottleneck/schema";
import { GATE_CANDIDATES, formatMinutes, gateRound, latestOpening, onTimeInside, searchable, withGatesOpen, type GatePoint } from "./gateOpening.ts";
import type { CompareEntry } from "./plan.ts";

const concert = exampleVenues.find((v) => v.scenarioInfo.some((s) => s.id === "concert-5-lanes"));
const scenario = (id: string) => concert?.scenarioInfo.find((s) => s.id === id)?.scenario as Scenario;

/** The browser's search (GateOpeningCard), run in Node: round by round, an entry stops at its first miss. */
function search(entries: CompareEntry[], target: number): { points: Record<number, GatePoint[]>; runs: number } {
  const points: Record<number, GatePoint[]> = {};
  let searching = searchable(entries);
  let runs = 0;
  for (let r = 0; r < GATE_CANDIDATES.length && searching.size > 0; r++) {
    const next = new Set(searching);
    for (const job of gateRound(entries, searching, r)) {
      const run = createRun(concert?.venue as never, job.scenario);
      while (!run.done) run.step();
      const share = onTimeInside(run.metrics());
      runs++;
      (points[job.entryIndex] ??= []).push({ minutes: job.minutes, share });
      if (share < target) next.delete(job.entryIndex);
    }
    searching = next;
  }
  return { points, runs };
}

describe("gate-opening question (E6, D-076)", () => {
  it("a round has one job per entry still searching, with a fixed start, all with the first entry's seed; runs stop a minute after the start", () => {
    const s = scenario("concert-3-lanes");
    const open: Scenario = { ...s, seed: 99, timeline: { ...s.timeline, eventStart: null } };
    const entries = [
      { key: "a", label: "a", scenario: s },
      { key: "b", label: "b", scenario: open },
      { key: "c", label: "c", scenario: { ...s, seed: 7 } },
    ];
    expect([...searchable(entries)]).toEqual([0, 2]);
    const jobs = gateRound(entries, new Set([0, 1, 2]), 2);
    expect(jobs.map((j) => j.entryIndex)).toEqual([0, 2]);
    expect(jobs.every((j) => j.seed === s.seed && j.minutes === GATE_CANDIDATES[2])).toBe(true);
    expect(jobs[0]?.scenario.timeline.gatesOpen).toBe((s.timeline.eventStart as number) - (GATE_CANDIDATES[2] as number) * 60);
    expect(withGatesOpen(s, 60).timeline.horizon).toBe((s.timeline.eventStart as number) + 60);
    expect(gateRound(entries, new Set([0]), GATE_CANDIDATES.length)).toEqual([]);
  });

  it("counts only people who arrived before the start, and picks the latest opening that meets the target", () => {
    expect(onTimeInside({ agentCount: 1000, notYetArrivedAtStart: 100, arrivedButOutsideAtStart: 45 })).toBeCloseTo(0.95, 10);
    expect(onTimeInside({ agentCount: 10, notYetArrivedAtStart: 10, arrivedButOutsideAtStart: 0 })).toBe(1);
    const pts = [ { minutes: 120, share: 0.99 }, { minutes: 60, share: 0.96 }, { minutes: 45, share: 0.93 } ];
    expect(latestOpening(pts, 0.95)).toBe(60);
    expect(latestOpening(pts, 0.995)).toBeNull();
    expect(formatMinutes(90)).toBe("1 h 30 min");
    expect(formatMinutes(120)).toBe("2 h");
    expect(formatMinutes(45)).toBe("45 min");
  });

  it("on the concert at 95%: 5 lanes can open 75 min before the start; 3 lanes never get there; the search stops early", () => {
    const entries = [
      { key: "3", label: "3 lanes", scenario: scenario("concert-3-lanes") },
      { key: "5", label: "5 lanes", scenario: scenario("concert-5-lanes") },
    ];
    const { points, runs } = search(entries, 0.95);
    expect(latestOpening(points[0] ?? [], 0.95)).toBeNull();
    expect(latestOpening(points[1] ?? [], 0.95)).toBe(75);
    // 3 lanes miss at the first candidate; 5 lanes run 120 … 60 min (the miss at 60 ends it).
    expect(runs).toBe(1 + 5);
  }, 300000);
});
