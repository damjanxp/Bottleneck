/**
 * Realism round (D-083): person types and families, headings in the snapshot, and the rest of the
 * round's engine rules as they land (crowd movement, groups, queues).
 */
import { describe, expect, it } from "vitest";
import { Activity, AgentState, PersonKind, SnapshotField, VehicleSnapshotField, createRun, diamondAngle, headingFromDiamond, snapshotLength, vehicleSnapshotLength } from "../src/index.ts";
import { parkingScenario, parkingVenue } from "./parkingFixtures.ts";
import { formationSlot } from "../src/behaviour.ts";
import type { Scenario, Venue } from "@bottleneck/schema";
import { scenarioMinimal, venueMinimal } from "./runFixtures.ts";

/** A 100 × 4 m corridor: people walk east to the far end and, departing, back west (counter-flow). */
const CW = 4;
const corridor: Venue = {
  schemaVersion: 1,
  id: "corridor",
  name: "Corridor",
  walkableAreas: [{ id: "c", polygon: { outer: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: CW }, { x: 0, y: CW }] } }],
  obstacles: [],
  sources: [{ id: "w", name: "West", position: { x: 2, y: CW / 2 }, share: 1 }],
  screeningStages: [],
  gateGroups: [],
  destinations: [{ id: "e", name: "East", area: { outer: [{ x: 95, y: 0 }, { x: 100, y: 0 }, { x: 100, y: CW }, { x: 95, y: CW }] } }],
};
const counterFlow: Scenario = {
  schemaVersion: 1,
  venueId: "corridor",
  name: "Counter-flow",
  eventType: "concert",
  timeline: { referenceClock: "20:00", gatesOpen: -3600, eventStart: 0, eventEnd: 0, horizon: 3600 },
  attendance: 1500,
  carShare: 0,
  seed: 3,
  arrivals: { preset: "custom", points: [{ t: -1200, weight: 1 }, { t: 0, weight: 1 }] },
  departures: { preset: "custom", points: [{ t: -900, weight: 1 }, { t: 300, weight: 1 }] },
  parameters: { groupSizes: [1] },
};

describe("person types and families (D-083 R1)", () => {
  it("draws types at about the default shares, children only in families led by an adult", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, attendance: 20000, timedEvents: [] });
    const a = run.debug.agents;
    const n = run.agentCount;
    const count = [0, 0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      count[a.kind[i]!]!++;
      if (a.kind[i] === PersonKind.Child) {
        const leader = a.group[i]!;
        expect(leader).not.toBe(i);
        expect(a.kind[leader]).toBe(PersonKind.Adult);
        expect(a.radius[i]).toBeLessThan(0.25);
      }
      if (a.kind[i] === PersonKind.Wheelchair) expect(a.radius[i]).toBe(0.4);
    }
    const share = (k: number) => count[k]! / n;
    expect(share(PersonKind.Child)).toBeGreaterThan(0.03);
    expect(share(PersonKind.Child)).toBeLessThan(0.1);
    expect(share(PersonKind.Older)).toBeGreaterThan(0.06);
    expect(share(PersonKind.Older)).toBeLessThan(0.1);
    expect(share(PersonKind.ReducedMobility)).toBeGreaterThan(0.02);
    expect(share(PersonKind.ReducedMobility)).toBeLessThan(0.04);
    expect(share(PersonKind.Wheelchair)).toBeGreaterThan(0.001);
    expect(share(PersonKind.Wheelchair)).toBeLessThan(0.01);
  });

  it("follows the scenario's demographics, and slow members slow their group", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, attendance: 5000, timedEvents: [], parameters: { demographics: { older: 0.5, reducedMobility: 0, wheelchair: 0, familyShare: 0 } } });
    const a = run.debug.agents;
    let older = 0;
    for (let i = 0; i < run.agentCount; i++) {
      expect(a.kind[i]).not.toBe(PersonKind.Child);
      if (a.kind[i] === PersonKind.Older) older++;
      expect(a.freeSpeed[i]).toBe(a.freeSpeed[a.group[i]!]);
    }
    expect(older / run.agentCount).toBeGreaterThan(0.45);
    expect(older / run.agentCount).toBeLessThan(0.55);
  });

  it("writes kind and heading to the snapshot; the heading follows the walking direction", () => {
    const run = createRun(venueMinimal, scenarioMinimal);
    const n = run.agentCount;
    const buf = new Float32Array(snapshotLength(n));
    const a = run.debug.agents;
    let checked = 0;
    for (let t = 0; t < 8000 && checked < 50 && !run.done; t++) {
      run.step();
      if (t % 20 !== 0) continue;
      run.writeSnapshot(buf);
      for (let i = 0; i < n; i++) {
        expect(buf[SnapshotField.Kind * n + i]).toBe(a.kind[i]);
        const d = buf[SnapshotField.Heading * n + i]!;
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThan(4);
        if (a.state[i] !== AgentState.Walking) continue;
        const v = Math.hypot(a.vx[i]!, a.vy[i]!);
        if (v < 0.8) continue;
        const h = headingFromDiamond(d);
        // Facing roughly where they walk (it turns smoothly, so not exactly).
        expect((h.x * a.vx[i]! + h.y * a.vy[i]!) / v).toBeGreaterThan(0.3);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  it("diamond angles round-trip directions", () => {
    for (let k = 0; k < 64; k++) {
      const ang = (k / 64) * 2 * Math.PI;
      const x = Math.cos(ang);
      const y = Math.sin(ang);
      const h = headingFromDiamond(diamondAngle(x, y));
      expect(h.x).toBeCloseTo(x, 9);
      expect(h.y).toBeCloseTo(y, 9);
    }
  });
});

describe("moving through a crowd (D-083 R2)", () => {
  it("counter-flow in a corridor forms lanes and drains instead of locking up", () => {
    const run = createRun(corridor, counterFlow);
    const a = run.debug.agents;
    const bands = CW / 0.5;
    let phiSum = 0;
    let rhoSum = 0;
    let samples = 0;
    let tick = 0;
    while (!run.done) {
      run.step();
      if (++tick % 20 !== 0) continue;
      const east = new Array<number>(bands).fill(0);
      const west = new Array<number>(bands).fill(0);
      let people = 0;
      let ne = 0;
      let nw = 0;
      for (let i = 0; i < run.agentCount; i++) {
        if (a.state[i] !== AgentState.Walking || a.x[i]! < 30 || a.x[i]! > 70) continue;
        people++;
        const b = Math.min(bands - 1, Math.floor(a.y[i]! / 0.5));
        if (a.vx[i]! > 0.2) {
          east[b]!++;
          ne++;
        } else if (a.vx[i]! < -0.2) {
          west[b]!++;
          nw++;
        }
      }
      if (ne < 10 || nw < 10) continue;
      // Band order parameter (Yamori): 1 when every 0.5 m band holds one direction only, near 0 when mixed.
      let phi = 0;
      let used = 0;
      for (let b = 0; b < bands; b++) {
        const t = east[b]! + west[b]!;
        if (t === 0) continue;
        phi += ((east[b]! - west[b]!) / t) ** 2;
        used++;
      }
      phiSum += phi / used;
      rhoSum += people / (40 * CW);
      samples++;
    }
    // Measured when written: order 0.67 at 0.75 people/m², drained by 100 min. The steering of D-080
    // gave 0.49 and locked up at 2 people/m² (never drained).
    expect(run.drained).toBe(true);
    expect(samples).toBeGreaterThan(50);
    expect(phiSum / samples).toBeGreaterThan(0.5);
    expect(rhoSum / samples).toBeLessThan(1.5);
  }, 240_000);
});

describe("groups (D-083 R3)", () => {
  it("formations by density: abreast when sparse, V or U at medium density, file when dense", () => {
    const out = new Float64Array(2);
    const slot = (size: number, k: number, rho: number) => (formationSlot(size, k, rho, out), [out[0]!, out[1]!]);
    expect(slot(2, 1, 0.1)).toEqual([0, 0.75]);
    expect(slot(3, 1, 0.6)[0]).toBeGreaterThan(0);
    expect(slot(3, 2, 0.6)[0]).toBeGreaterThan(0);
    expect(slot(4, 2, 0.6)[0]).toBeGreaterThan(0);
    expect(slot(3, 2, 2)).toEqual([-1.8, 0]);
    expect(slot(4, 3, 2)).toEqual([-0.9, 0.6]);
  });

  it("pairs walk side by side when there is room", () => {
    const { departures: _d, ...oneWay } = counterFlow;
    const run = createRun(corridor, { ...oneWay, attendance: 400, parameters: { groupSizes: [0, 1] } });
    const a = run.debug.agents;
    let side = 0;
    let behind = 0;
    for (let t = 0; t < 30000 && !run.done; t++) {
      run.step();
      if (t % 40 !== 0) continue;
      for (let i = 0; i < run.agentCount; i++) {
        const leader = a.group[i]!;
        if (leader === i || a.state[i] !== AgentState.Walking || a.state[leader] !== AgentState.Walking || a.x[i]! < 30 || a.x[i]! > 90) continue;
        const v = Math.hypot(a.vx[leader]!, a.vy[leader]!);
        if (v < 0.5) continue;
        const ux = a.vx[leader]! / v;
        const uy = a.vy[leader]! / v;
        const dx = a.x[i]! - a.x[leader]!;
        const dy = a.y[i]! - a.y[leader]!;
        if (Math.hypot(dx, dy) > 3) continue;
        side += Math.abs(dx * -uy + dy * ux);
        behind += Math.abs(dx * ux + dy * uy);
      }
    }
    // Measured when written: summed sideways offset 762 m against 550 m along the way.
    expect(side).toBeGreaterThan(50);
    expect(side).toBeGreaterThan(1.2 * behind);
  }, 120_000);

  it("a group split by the gates waits behind them for the rest, then everyone gets in", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, timedEvents: [] });
    const a = run.debug.agents;
    let waiting = 0;
    while (!run.done) {
      run.step();
      for (let i = 0; i < run.agentCount; i++) if (a.state[i] === AgentState.Walking && a.activity[i] === Activity.WaitingForSomeone && a.x[i]! > 40) waiting++;
    }
    expect(run.drained).toBe(true);
    expect(waiting).toBeGreaterThan(100);
  }, 120_000);
});

describe("queue behaviour (D-083 R4)", () => {
  const overloaded = (eventStart: number | null) =>
    createRun(venueMinimal, {
      ...scenarioMinimal,
      timedEvents: [],
      overrides: { "gate-a": { laneCount: 1 } },
      timeline: { referenceClock: "20:00", gatesOpen: -5400, eventStart, eventEnd: 9000, horizon: 14400 },
    });

  it("people give up only at open-door events, after a long wait; nobody switches lanes more than twice", () => {
    for (const start of [null, 0]) {
      const run = overloaded(start);
      const a = run.debug.agents;
      let maxJockeyed = 0;
      while (!run.done) {
        run.step();
        for (let i = 0; i < run.agentCount; i++) if (a.jockeyed[i]! > maxJockeyed) maxJockeyed = a.jockeyed[i]!;
      }
      expect(maxJockeyed).toBeLessThanOrEqual(2);
      const turnedAway = run.countsByState()[AgentState.TurnedAway]!;
      if (start === null) {
        expect(turnedAway).toBeGreaterThan(0);
        // Rare: patience has a median of 15 minutes and people leave after twice theirs.
        expect(turnedAway).toBeLessThan(0.5 * run.agentCount);
        for (let i = 0; i < run.agentCount; i++) if (a.state[i] === AgentState.TurnedAway) expect(a.totalWait[i]!).toBeGreaterThan(2 * a.patience[i]! - 3);
      } else expect(turnedAway).toBe(0);
    }
  }, 240_000);

  it("draws one patience per group, lognormal around 15 minutes", () => {
    const run = createRun(venueMinimal, { ...scenarioMinimal, attendance: 4000, timedEvents: [] });
    const a = run.debug.agents;
    const leaders: number[] = [];
    for (let i = 0; i < run.agentCount; i++) {
      expect(a.patience[i]).toBe(a.patience[a.group[i]!]);
      if (a.group[i] === i) leaders.push(a.patience[i]!);
    }
    leaders.sort((x, y) => x - y);
    const median = leaders[Math.floor(leaders.length / 2)]!;
    expect(median).toBeGreaterThan(800);
    expect(median).toBeLessThan(1000);
  });
});

describe("cars (D-083 R5)", () => {
  it("drive by the Intelligent Driver Model: gentle accelerations, hard braking only when needed, no faster than the road", () => {
    const run = createRun(parkingVenue({ perRow: 30 }), parkingScenario({ cars: 80, window: 600 }));
    const w = run.debug.vehicles!;
    const buf = new Float32Array(vehicleSnapshotLength(run.vehicleCount));
    let maxAcc = 0;
    let minAcc = 0;
    let braking = 0;
    let moving = 0;
    while (!run.done) {
      run.step();
      run.writeVehicleSnapshot(buf);
      for (let c = 0; c < w.carCount; c++) {
        if (w.cars.state[c] !== AgentState.Driving) continue;
        const acc = buf[VehicleSnapshotField.Accel * run.vehicleCount + c]!;
        expect(acc).toBeCloseTo(w.cars.accel[c]!, 4);
        if (acc > maxAcc) maxAcc = acc;
        if (acc < minAcc) minAcc = acc;
        if (acc < -0.5) braking++;
        if (w.cars.speed[c]! > 0.5) moving++;
        expect(w.cars.speed[c]!).toBeLessThan(50 / 3.6 + 1e-9);
      }
    }
    expect(run.drained).toBe(true);
    // The most eager driver style accelerates at 2 m/s² (IDM_A_MAX, raised from 1.4 for measured queue move-up times).
    expect(maxAcc).toBeLessThanOrEqual(2 + 1e-9);
    expect(braking).toBeGreaterThan(0);
    expect(moving).toBeGreaterThan(1000);
  }, 120_000);
});
