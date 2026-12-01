/**
 * Realistic behaviour (D-081, behaviour.ts): pace, activities in the snapshot, meet-ups, perceived
 * lane choice inputs, bus doors, and the walk through a car park.
 */
import { describe, expect, it } from "vitest";
import { Activity, AgentState, Pace, RUN_DEFAULTS, SnapshotField, createRun, snapshotLength } from "../src/index.ts";
import { parkingScenario, parkingVenue } from "./parkingFixtures.ts";
import { scenarioMinimal, venueMinimal } from "./runFixtures.ts";

describe("realistic behaviour (D-081)", () => {
  it("draws one pace per group, hurried more often for latecomers", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, attendance: 6000, timedEvents: [] });
    const a = run.debug.agents;
    const start = run.toEngineTime(0);
    const window = RUN_DEFAULTS.behaviour.lateWindow;
    const early = [0, 0, 0];
    const late = [0, 0, 0];
    for (let i = 0; i < run.agentCount; i++) {
      expect(a.pace[i]).toBe(a.pace[a.group[i]!]);
      if (a.group[i] !== i) continue;
      const t = a.arrivalTime[i]!;
      if (t < start - window) early[a.pace[i]!]!++;
      else if (t >= start) late[a.pace[i]!]!++;
    }
    const share = (c: number[], p: number) => c[p]! / (c[0]! + c[1]! + c[2]!);
    expect(share(early, Pace.Hurried)).toBeGreaterThan(0.15);
    expect(share(early, Pace.Hurried)).toBeLessThan(0.25);
    expect(share(early, Pace.Relaxed)).toBeGreaterThan(0.2);
    expect(share(early, Pace.Relaxed)).toBeLessThan(0.3);
    expect(share(late, Pace.Hurried)).toBeGreaterThan(0.45);
    expect(share(late, Pace.Relaxed)).toBe(0);
  });

  it("shows every activity, keeps each for at least 2 s, and never queues anyone who waits for someone", () => {
    const run = createRun(venueMinimal, scenarioMinimal);
    const a = run.debug.agents;
    const n = run.agentCount;
    const buf = new Float32Array(snapshotLength(n));
    const shown = new Float64Array(n).fill(-1);
    const since = new Float64Array(n);
    const seen = new Set<number>();
    let shortest = Infinity;
    let longestGreeting = 0;
    let badPace = 0;
    let hiddenActivity = 0;
    let waitingQueued = 0;
    while (!run.done) {
      run.step();
      run.writeSnapshot(buf);
      const now = run.time;
      for (let i = 0; i < n; i++) {
        const st = buf[SnapshotField.State * n + i]!;
        const act = buf[SnapshotField.Activity * n + i]!;
        if (buf[SnapshotField.Pace * n + i] !== a.pace[i]) badPace++;
        if (st !== AgentState.Walking && st !== AgentState.Queuing && st !== AgentState.InService) {
          if (act !== Activity.None) hiddenActivity++;
          shown[i] = -1;
          continue;
        }
        seen.add(act);
        // Someone waiting for the rest of their group is walking, not queuing, and has no wait clock.
        if (a.meet[i] === 1 && a.haltUntil[i] === Infinity && (a.state[i] !== AgentState.Walking || !Number.isNaN(a.waitStart[i]!))) waitingQueued++;
        if (shown[i] !== act) {
          if (shown[i]! >= 0) {
            shortest = Math.min(shortest, now - since[i]!);
            if (shown[i] === Activity.Greeting) longestGreeting = Math.max(longestGreeting, now - since[i]!);
          }
          shown[i] = act;
          since[i] = now;
        }
      }
    }
    expect(badPace).toBe(0);
    expect(hiddenActivity).toBe(0);
    expect(waitingQueued).toBe(0);
    expect(run.drained).toBe(true);
    for (const act of [Activity.None, Activity.Phone, Activity.LookingAround, Activity.WaitingForSomeone, Activity.Greeting, Activity.Talking]) expect(seen.has(act)).toBe(true);
    expect(shortest).toBeGreaterThanOrEqual(2);
    expect(longestGreeting).toBeLessThanOrEqual(4.25);
  }, 120_000);

  it("unloads a bus burst through its doors over one to two minutes", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, attendance: 0, timedEvents: [{ kind: "busBurst", at: -2400, sourceId: "tram", count: 400 }] });
    const a = run.debug.agents;
    const at = run.toEngineTime(-2400);
    let first = Infinity;
    let last = -Infinity;
    for (let i = 0; i < run.agentCount; i++) {
      first = Math.min(first, a.arrivalTime[i]!);
      last = Math.max(last, a.arrivalTime[i]!);
    }
    expect(first).toBeGreaterThanOrEqual(at);
    // 400 people through 6 doors at 1.5 per second each: 44 s.
    expect(last - at).toBeGreaterThan(35);
    expect(last - at).toBeLessThanOrEqual(45);
    // People appear at several places along the stop.
    const spots = new Set<string>();
    while (run.time < at + 60) {
      run.step();
      for (let i = 0; i < run.agentCount; i++) if (a.state[i] === AgentState.Walking && Math.abs(a.arrivalTime[i]! - run.time) < 0.25) spots.add(`${Math.round(a.x[i]! / 3)}|${Math.round(a.y[i]! / 3)}`);
    }
    expect(spots.size).toBeGreaterThan(3);
  });

  it("walks out of the car park along the aisle", () => {
    const venue = parkingVenue();
    const run = createRun(venue, parkingScenario({ cars: 20 }));
    const world = run.debug.vehicles!;
    const a = run.debug.agents;
    // Lot A's aisle runs along venue y = 30 (local y = −10: the frame starts at the plaza, y = 40).
    const oy = run.debug.model.frame.originY;
    const ox = run.debug.model.frame.originX;
    for (let s = 0; s < 24; s++) {
      const path = world.walkPath(0, s);
      const k = path.length / 2;
      expect(k).toBeGreaterThanOrEqual(4);
      // Stall, access point on the aisle, ..., the aisle point nearest the exit, the walking exit (30, 40).
      expect(path[3]! + oy).toBeCloseTo(30, 6);
      expect(path[2 * (k - 2)]! + ox).toBeCloseTo(30, 6);
      expect(path[2 * (k - 2) + 1]! + oy).toBeCloseTo(30, 6);
      expect(path[2 * (k - 1)]! + ox).toBe(30);
      expect(path[2 * (k - 1) + 1]! + oy).toBe(40);
    }
    // Nobody walking out of the lot cuts across the parked cars: away from the exit's line x = 30,
    // they are on the aisle or in their own stall's bay.
    let checked = 0;
    while (!run.done) {
      run.step();
      for (let i = 0; i < run.agentCount; i++) {
        if (a.state[i] !== AgentState.Walking || a.mode[i] !== 7) continue;
        const x = a.x[i]! + ox;
        const y = a.y[i]! + oy;
        if (Math.abs(x - 30) < 0.8 && y >= 29.5) continue;
        expect(y).toBeGreaterThan(24);
        expect(y).toBeLessThan(36);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(run.drained).toBe(true);
  });
});
