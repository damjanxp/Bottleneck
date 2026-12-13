/**
 * Car realism (D-083 R5, the owner's complaints from the 3D view), measured tick by tick with
 * carMeasure.ts on the parking fixtures and the stand-alone car park example:
 *
 * - no two car bodies (carLength × 1.8 m, driving, manoeuvring or parked) ever overlap;
 * - no driving car leaves the road: its centre stays on the surface of the roads, aisles and
 *   widened barrier approaches of the layout, and near a lane of the engine's own network;
 * - stalls do not fill front to back: drivers of five personas search differently, so the order in
 *   which stalls are first taken is only loosely tied to how good they are (rank correlation clearly
 *   below 1), searching takes longer as the lot fills, and cars carrying someone who needs a short
 *   walk park nearer the walking exit (more of them when more older people come);
 * - the drivers' choices are deterministic (same seed, same result; another seed, another fill order).
 */

import type { Scenario, Venue } from "@bottleneck/schema";
import { beforeAll, describe, expect, it } from "vitest";
import { DriverPersona, PersonKind, VEHICLE_DEFAULTS, createRun, type Run } from "../src/index.ts";
import { measureCars, spearman, type CarMeasure } from "./carMeasure.ts";
import { crossingVenue, parkingScenario, parkingVenue } from "./parkingFixtures.ts";
import carParkVenue from "../../examples/venues/standalone-car-park.json" with { type: "json" };
import carParkPayStation from "../../examples/scenarios/car-park-pay-station.json" with { type: "json" };

const carPark = (): [Venue, Scenario] => [carParkVenue as Venue, carParkPayStation as Scenario];

const cases: [string, () => [Venue, Scenario]][] = [
  ["a pay-station lot with two exit lanes and departures", () => [parkingVenue({ perRow: 25, paymentMode: "payStation", exitLanes: 2 }), parkingScenario({ cars: 0, attendance: 90, singleOccupant: false, departAll: true })]],
  ["a lot with a zebra crossing on its exit road", () => [crossingVenue(), parkingScenario({ cars: 50, attendance: 50, departAll: true })]],
  ["two lots, the first diverting to the second", () => [parkingVenue({ perRow: 10, lotBPerRow: 15, overflow: { rule: "divert", divertTo: "lot-b" } }), parkingScenario({ cars: 50, window: 1200, departAll: true })]],
  ["the stand-alone car park example (320 stalls, exit rush)", carPark],
];

/** Rank correlation between the order stalls were first taken in and how good they are (the lot's stall cost). */
function fillCorrelation(run: Run, m: CarMeasure, lot = 0): number {
  const model = run.debug.vehicles!.lots[lot]!;
  const order = m.fillOrder[lot]!;
  return spearman(
    order.map((_, i) => i),
    order.map((s) => model.stallCost[s] as number),
  );
}

describe("cars never overlap and stay on the road", () => {
  for (const [name, make] of cases) {
    describe(name, () => {
      let m: CarMeasure;
      let run: Run;
      beforeAll(() => {
        const [venue, scenario] = make();
        run = createRun(venue, scenario);
        // Lane check tolerance: a car on the chord of a sharp bend in an outer lane is up to about 2 m from its lane line.
        m = measureCars(run, { tolerance: 0.75 });
      }, 120_000);

      it("drains", () => {
        expect(run.metrics().drained).toBe(true);
        expect(m.drivingChecked).toBeGreaterThan(5000);
      });

      it("has no overlapping car bodies in any tick", () => {
        expect(m.overlapKinds).toEqual({});
        expect(m.overlapPairTicks).toBe(0);
      });

      it("keeps every driving car on the road surface and near a lane", () => {
        expect(m.offDrawn).toBe(0);
        expect(m.offSurface).toBe(0);
        expect(m.offLane).toBe(0);
      });

      it("moves cars smoothly (no jumps between ticks)", () => {
        expect(m.jumps).toBe(0);
      });
    });
  }
});

/** Mean walking distance (stall to the lot's walking exit) of the parked cars of each persona. */
function walkByPersona(run: Run, m: CarMeasure): number[][] {
  const w = run.debug.vehicles!;
  const by: number[][] = [[], [], [], [], []];
  for (const p of m.parked) (by[w.persona[p.car] as number] as number[]).push(w.lots[p.lot]!.walkDist[p.stall] as number);
  return by;
}
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);

describe("stalls fill patchily, as drivers of different personas search", () => {
  let run: Run;
  let m: CarMeasure;
  beforeAll(() => {
    const [venue, scenario] = carPark();
    run = createRun(venue, scenario);
    m = measureCars(run);
  }, 120_000);

  it("has all five personas; a car is near-the-door exactly when someone aboard needs a short walk", () => {
    const w = run.debug.vehicles!;
    const kinds = new Set(w.persona);
    expect([...kinds].sort()).toEqual(Object.values(DriverPersona).sort());
    const agents = run.debug.agents;
    for (let c = 0; c < w.carCount; c++) {
      const first = w.spec.first[c]!;
      let short = false;
      for (let j = first; j < first + w.spec.size[c]!; j++) if (agents.kind[j] !== PersonKind.Adult) short = true;
      if (short) expect(w.persona[c]).toBe(DriverPersona.NearDoor);
    }
    expect(run.metrics().parameters.vehicles!.driverPersonas).toEqual(VEHICLE_DEFAULTS.driverPersonas);
  });

  it("does not fill the best stalls first: rank correlation of fill order and stall quality clearly below 1", () => {
    expect(m.fillOrder[0]!.length).toBe(320);
    const rho = fillCorrelation(run, m);
    expect(rho).toBeGreaterThan(0.2); // drivers still prefer good stalls
    expect(rho).toBeLessThan(0.8);
  });

  it("takes longer to find a stall as the lot fills, when cars come one at a time", () => {
    // Drivers only see which stalls are free near them, so in a fuller lot they find their stall
    // taken more often and cruise. (In the example most cars arrive together and early searches are
    // also slowed by the others' traffic; here cars come one at a time over four hours.)
    const [venue, scenario] = carPark();
    const steady = { ...scenario, timeline: { ...scenario.timeline, gatesOpen: -14400 }, arrivals: { preset: "custom" as const, points: [{ t: -14000, weight: 1 }, { t: 0, weight: 1 }] } };
    const lone = createRun(venue, steady);
    const lm = measureCars(lone);
    const times = lm.searchTimes[0]!;
    const half = times.length >> 1;
    expect(mean(times.slice(half))).toBeGreaterThan(1.3 * mean(times.slice(0, half)));
  }, 120_000);

  it("parks near-the-door drivers measurably closer to the walking exit than the rest", () => {
    const by = walkByPersona(run, m);
    const near = by[DriverPersona.NearDoor]!;
    const rest = by.filter((_, k) => k !== DriverPersona.NearDoor).flat();
    expect(near.length).toBeGreaterThan(20);
    expect(mean(near)).toBeLessThan(0.85 * mean(rest));
  });

  it("has more near-the-door drivers when more older people come", () => {
    const [venue, scenario] = carPark();
    const count = (sc: Scenario) => {
      const w = createRun(venue, sc).debug.vehicles!;
      return w.persona.filter((p) => p === DriverPersona.NearDoor).length / w.carCount;
    };
    const base = count(scenario);
    const older = count({ ...scenario, parameters: { ...scenario.parameters, demographics: { older: 0.4 } } });
    const none = count({ ...scenario, parameters: { ...scenario.parameters, demographics: { older: 0, reducedMobility: 0, wheelchair: 0, familyShare: 0 } } });
    expect(older).toBeGreaterThan(base + 0.15);
    // Nobody aboard needs a short walk: only the base share (10%) remains.
    expect(none).toBeLessThan(base);
    expect(none).toBeGreaterThan(0.05);
    expect(none).toBeLessThan(0.16);
  });

  it("is deterministic: the same seed gives the same personas and fill order, another seed another", () => {
    const [venue, scenario] = make2();
    const r1 = createRun(venue, scenario);
    const a = measureCars(r1).fillOrder[0]!;
    const r2 = createRun(venue, scenario);
    const b = measureCars(r2).fillOrder[0]!;
    const c = measureCars(createRun(venue, { ...scenario, seed: 7 })).fillOrder[0]!;
    expect(b).toEqual(a);
    expect(Array.from(r2.debug.vehicles!.persona)).toEqual(Array.from(r1.debug.vehicles!.persona));
    expect(c).not.toEqual(a);
  }, 60_000);
});

function make2(): [Venue, Scenario] {
  return [parkingVenue({ perRow: 20 }), parkingScenario({ cars: 30, window: 1500 })];
}
