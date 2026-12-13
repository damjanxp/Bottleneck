/**
 * People never walk through cars (D-083): car bodies are obstacles for pedestrians.
 *
 * Tick by tick, no walking or queuing person's body (a disc of agents.radius) overlaps a car body
 * (carLength × 1.8 m at the car's x, y and heading), parked or moving. The only exemption: someone
 * getting out of or into their own car, on the short leg between its door and its aisle end.
 * Everyone still reaches their car, boards and leaves; the runs drain and are deterministic.
 */

import type { Scenario, Venue } from "@bottleneck/schema";
import { beforeAll, describe, expect, it } from "vitest";
import { AgentState, CarPhase, createRun, type Run, type VehicleWorld } from "../src/index.ts";
import { Mode } from "../src/agents.ts";
import { CAR_WIDTH, CarBodies, discIntoBox, planAround, segmentHitsBox } from "../src/carBodies.ts";
import { crossingVenue, parkingScenario, parkingVenue } from "./parkingFixtures.ts";
import carParkVenue from "../../examples/venues/standalone-car-park.json" with { type: "json" };
import carParkPayStation from "../../examples/scenarios/car-park-pay-station.json" with { type: "json" };

interface Tally {
  parked: number;
  moving: number;
  run: Run;
}

/** Runs to the end, counting person–car-body overlaps per tick (parked and moving cars apart). */
function runCounting(venue: Venue, scenario: Scenario): Tally {
  const run = createRun(venue, scenario);
  const w = run.debug.vehicles as VehicleWorld;
  const a = run.debug.agents;
  const hl = w.settings.carLength / 2;
  const hw = CAR_WIDTH / 2;
  let parked = 0;
  let moving = 0;
  while (!run.done) {
    run.step();
    for (let i = 0; i < run.agentCount; i++) {
      const s = a.state[i];
      if (s !== AgentState.Walking && s !== AgentState.Queuing) continue;
      const px = a.x[i]!;
      const py = a.y[i]!;
      const r = a.radius[i]!;
      for (let c = 0; c < w.carCount; c++) {
        const ph = w.cars.phase[c]!;
        if (ph < CarPhase.ToEntry || ph > CarPhase.ToSink || Number.isNaN(w.cars.x[c]!)) continue;
        const dx = px - w.cars.x[c]!;
        const dy = py - w.cars.y[c]!;
        if (dx * dx + dy * dy > (hl + hw + r) * (hl + hw + r)) continue;
        const along = dx * w.cars.hx[c]! + dy * w.cars.hy[c]!;
        const side = -dx * w.cars.hy[c]! + dy * w.cars.hx[c]!;
        const el = along - Math.max(-hl, Math.min(hl, along));
        const es = side - Math.max(-hw, Math.min(hw, side));
        // 1 mm tolerance for rounding.
        if (el * el + es * es >= (r - 1e-3) * (r - 1e-3)) continue;
        const m = a.mode[i];
        if (a.car[i] === c && ((m === Mode.ExitCar && a.waypoint[i]! <= 1) || (m === Mode.ToCar && a.waypoint[i]! <= 0))) continue;
        if (ph === CarPhase.Parked) parked++;
        else moving++;
      }
    }
  }
  return { parked, moving, run };
}

describe("car body geometry (carBodies.ts)", () => {
  it("pushes a disc out of a rectangle the shortest way", () => {
    const out = { x: 0, y: 0, depth: 0 };
    // Car along x at the origin, 4.5 × 1.8; a disc of 0.25 just inside the long side.
    expect(discIntoBox(0, 1.0, 0.25, 0, 0, 1, 0, 2.25, 0.9, out)).toBeCloseTo(0.15, 9);
    expect(out.x).toBeCloseTo(0, 9);
    expect(out.y).toBeCloseTo(1, 9);
    // Centre inside, nearer the front.
    expect(discIntoBox(2.0, 0.1, 0.25, 0, 0, 1, 0, 2.25, 0.9, out)).toBeCloseTo(0.5, 9);
    expect(out.x).toBeCloseTo(1, 9);
    // Apart.
    expect(discIntoBox(0, 1.2, 0.25, 0, 0, 1, 0, 2.25, 0.9, out)).toBeLessThan(0);
  });

  it("plans a walk through the gap between parked cars, not through them", () => {
    // A row of 10 cars facing +y, 2.5 m apart; walk from below the row to above it.
    const boxes = new Float64Array(40);
    for (let k = 0; k < 10; k++) boxes.set([k * 2.5, 0, 0, 1], 4 * k);
    const route = planAround(11.3, -5, 11.3, 5, boxes, 2.25, 0.9, 0.25, 0.1, 8)!;
    expect(route).not.toBeNull();
    let x = 11.3;
    let y = -5;
    for (let k = 0; k < route.length; k += 2) {
      for (let b = 0; b < 10; b++) expect(segmentHitsBox(x, y, route[k]!, route[k + 1]!, b * 2.5, 0, 0, 1, 2.25 + 0.25, 0.9 + 0.25)).toBe(false);
      x = route[k]!;
      y = route[k + 1]!;
    }
    expect([x, y]).toEqual([11.3, 5]);
  });

  it("finds cars near a point in ascending id order", () => {
    const n = 5;
    const src = {
      carCount: n,
      cars: {
        x: Float64Array.from([10, 0, 50, 1, NaN]),
        y: Float64Array.from([0, 0, 0, 1, 0]),
        hx: new Float64Array(n).fill(1),
        hy: new Float64Array(n),
        vx: Float64Array.from([-10, 0, 0, 0, 0]),
        vy: new Float64Array(n),
        phase: Uint8Array.from([CarPhase.ToStall, CarPhase.Parked, CarPhase.Parked, CarPhase.Pending, CarPhase.Parked]),
      },
    };
    const b = new CarBodies(n, 4.5, { first: CarPhase.ToEntry, last: CarPhase.ToSink, parked: CarPhase.Parked });
    b.build(src, 2);
    expect(b.size).toBe(3);
    // Car 0 is 10 m away but drives towards the point at 10 m/s: found through its sweep.
    expect(Array.from(b.near.subarray(0, b.query(0, 0, 0.5)))).toEqual([0, 1]);
  });
});

describe("people and car bodies, parking fixture with departures", () => {
  let t: Tally;
  beforeAll(() => {
    t = runCounting(parkingVenue({ perRow: 12, paymentMode: "payStation" }), parkingScenario({ cars: 24, departAll: true, singleOccupant: false }));
  });

  it("nobody overlaps a car body outside the door exemption", () => {
    expect({ parked: t.parked, moving: t.moving }).toEqual({ parked: 0, moving: 0 });
  });

  it("everyone gets out, comes back, boards and leaves: the run drains", () => {
    expect(t.run.drained).toBe(true);
    const counts = t.run.countsByState();
    expect(counts[AgentState.Departed]).toBe(t.run.agentCount);
    expect(t.run.carCountsByState()[AgentState.Departed]).toBe(t.run.vehicleCount);
  });

  it("is deterministic", () => {
    const again = createRun(parkingVenue({ perRow: 12, paymentMode: "payStation" }), parkingScenario({ cars: 24, departAll: true, singleOccupant: false }));
    while (!again.done) again.step();
    expect(again.metricsHash()).toBe(t.run.metricsHash());
  });
});

describe("people and car bodies, footpath and crossing through a car park", () => {
  it("pedestrians from the stop keep clear of parked and moving cars, and the run drains", () => {
    const scenario = { ...parkingScenario({ cars: 60, departAll: true }), attendance: 200, carShare: 0.3 } as Scenario;
    const t = runCounting(crossingVenue(), scenario);
    expect({ parked: t.parked, moving: t.moving }).toEqual({ parked: 0, moving: 0 });
    expect(t.run.drained).toBe(true);
  }, 120_000);
});

describe("people and car bodies, stand-alone car park example", () => {
  it("no overlaps through arrival and the exit rush; everyone boards and leaves", () => {
    const t = runCounting(carParkVenue as Venue, carParkPayStation as Scenario);
    expect({ parked: t.parked, moving: t.moving }).toEqual({ parked: 0, moving: 0 });
    // Drained: everyone who came by car walked back, boarded and drove off.
    expect(t.run.drained).toBe(true);
    const cars = t.run.carCountsByState();
    expect(cars[AgentState.Departed]! + cars[AgentState.TurnedAway]!).toBe(t.run.vehicleCount);
    expect(cars[AgentState.Departed]).toBeGreaterThan(300);
  }, 600_000);
});
