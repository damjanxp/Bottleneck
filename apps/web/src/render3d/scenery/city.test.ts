import { describe, expect, it } from "vitest";
import { MOAT, isGreen, newTraffic, planCity, stepTraffic, type CityPlan } from "./city.ts";

const used = { minX: 0, minY: 0, maxX: 300, maxY: 190 };
const plan = (): CityPlan => planCity(used, [{ p: { x: 300, y: 60 }, dx: 1, dy: 0, width: 7 }], 1234);

function boxOf(poly: readonly { x: number; y: number }[]) {
  return { minX: Math.min(...poly.map((p) => p.x)), maxX: Math.max(...poly.map((p) => p.x)), minY: Math.min(...poly.map((p) => p.y)), maxY: Math.max(...poly.map((p) => p.y)) };
}

describe("city around the venue", () => {
  it("is the same city for the same venue", () => {
    expect(JSON.stringify(plan())).toBe(JSON.stringify(plan()));
    expect(JSON.stringify(planCity(used, [], 99))).not.toBe(JSON.stringify(planCity(used, [], 98)));
  });

  it("has buildings, trees, lamps, parked cars and traffic", () => {
    const p = plan();
    expect(p.buildings.length).toBeGreaterThan(100);
    expect(p.trees.length).toBeGreaterThan(200);
    expect(p.lamps.length).toBeGreaterThan(50);
    expect(p.parked.length).toBeGreaterThan(50);
    expect(p.lanes.reduce((n, l) => n + l.cars.length, 0)).toBeGreaterThan(30);
  });

  it("builds nothing in the green belt round the venue or on a street", () => {
    const p = plan();
    const hole = { minX: used.minX - MOAT, minY: used.minY - MOAT, maxX: used.maxX + MOAT, maxY: used.maxY + MOAT };
    for (const b of p.buildings) {
      const bb = boxOf(b.polygon.outer);
      const overlapsHole = bb.maxX > hole.minX && bb.minX < hole.maxX && bb.maxY > hole.minY && bb.minY < hole.maxY;
      expect(overlapsHole, b.id).toBe(false);
      for (const st of p.streets) {
        if (st.axis === -1) continue;
        const hw = st.width / 2;
        const sb = { minX: Math.min(st.a.x, st.b.x) - (st.axis === 1 ? hw : 0), maxX: Math.max(st.a.x, st.b.x) + (st.axis === 1 ? hw : 0), minY: Math.min(st.a.y, st.b.y) - (st.axis === 0 ? hw : 0), maxY: Math.max(st.a.y, st.b.y) + (st.axis === 0 ? hw : 0) };
        const hit = bb.maxX > sb.minX + 1e-6 && bb.minX < sb.maxX - 1e-6 && bb.maxY > sb.minY + 1e-6 && bb.minY < sb.maxY - 1e-6;
        expect(hit, `${b.id} on a street`).toBe(false);
      }
    }
  });

  it("joins the venue's road to the ring street", () => {
    const c = plan().streets.find((s) => s.axis === -1);
    expect(c).toBeDefined();
    expect(c?.b.x).toBeCloseTo(used.maxX + MOAT, 6);
  });

  it("traffic: cars never overlap, and crossing streams are never both green", () => {
    const p = plan();
    const st = newTraffic(p);
    for (let t = 0; t < 300; t += 0.25) {
      expect(isGreen(0, st.t) && isGreen(1, st.t)).toBe(false);
      stepTraffic(p, st, 0.25);
      st.lanes.forEach((L, li) => {
        const lane = p.lanes[li];
        if (!lane || L.order.length < 2) return;
        for (let k = 0; k + 1 < L.order.length; k++) {
          const gap = (L.s[L.order[k + 1] as number] as number) - (L.s[L.order[k] as number] as number);
          expect(gap).toBeGreaterThan(4.5);
        }
      });
    }
  });

  it("traffic stops at red lights: no car is inside a junction after the all-red clears", () => {
    const p = plan();
    const st = newTraffic(p);
    // Run into the middle of the x-green phase of a later cycle; every car on a y-street must be clear of junction stops.
    stepTraffic(p, st, 0.5);
    while (!(st.t % 44 > 8 && st.t % 44 < 16 && st.t > 200)) stepTraffic(p, st, 0.25);
    p.lanes.forEach((lane, li) => {
      if (lane.axis !== 1) return;
      const L = st.lanes[li];
      if (!L) return;
      for (const i of L.order) {
        const front = (L.s[i] as number) + 2.25;
        for (const stop of lane.stops) {
          // The junction starts 3.5 m past the stop line and is at most 16 m wide.
          expect(front > stop + 3.5 && front - 4.5 < stop + 3.5 + 16, `lane ${li} car ${i} in a junction`).toBe(false);
        }
      }
    });
  });
});
