import { describe, expect, it } from "vitest";
import { HEADING_MIN_SPEED, SMOOTH_TAU, SNAP_DISTANCE, SmoothedTracks, easeFactor, hash01 } from "./smoothing.ts";

describe("crowd smoothing", () => {
  it("shows the snapshot exactly when paused (realDt 0)", () => {
    expect(easeFactor(0, SMOOTH_TAU)).toBe(1);
    expect(easeFactor(0.016, SMOOTH_TAU)).toBeGreaterThan(0);
    expect(easeFactor(0.016, SMOOTH_TAU)).toBeLessThan(1);
  });

  it("snaps an entity that appears, then eases toward a moving target and converges", () => {
    const t = new SmoothedTracks();
    t.ensure(1);
    expect(t.step(0, 10, 20, easeFactor(0.016, SMOOTH_TAU))).toBe(0);
    expect([t.x[0], t.y[0]]).toEqual([10, 20]);
    const k = easeFactor(1 / 60, SMOOTH_TAU);
    t.step(0, 11, 20, k);
    const first = t.x[0] as number;
    expect(first).toBeGreaterThan(10);
    expect(first).toBeLessThan(11);
    for (let f = 0; f < 60; f++) t.step(0, 11, 20, k);
    expect(t.x[0]).toBeCloseTo(11, 4);
  });

  it("snaps on a large jump (a seek) and reports no distance walked", () => {
    const t = new SmoothedTracks();
    t.ensure(1);
    t.step(0, 0, 0, 0.2);
    expect(t.step(0, SNAP_DISTANCE + 1, 0, 0.2)).toBe(0);
    expect(t.x[0]).toBe(SNAP_DISTANCE + 1);
  });

  it("snaps again after being hidden (seen reset)", () => {
    const t = new SmoothedTracks();
    t.ensure(1);
    t.step(0, 0, 0, 0.2);
    t.seen[0] = 0;
    t.step(0, 3, 0, 0.2);
    expect(t.x[0]).toBe(3);
  });

  it("keeps the heading when stopped, turns toward the walking direction otherwise", () => {
    const t = new SmoothedTracks();
    t.ensure(1);
    t.turn(0, 1, 0, 0.5, HEADING_MIN_SPEED, true);
    expect([t.hx[0], t.hy[0]]).toEqual([1, 0]);
    t.turn(0, 0, 0.01, 0.5, HEADING_MIN_SPEED, false); // standing: kept
    expect([t.hx[0], t.hy[0]]).toEqual([1, 0]);
    for (let f = 0; f < 40; f++) t.turn(0, 0, 1.3, 0.3, HEADING_MIN_SPEED, false);
    expect(t.hx[0]).toBeCloseTo(0, 3);
    expect(t.hy[0]).toBeCloseTo(1, 3);
    const len = Math.hypot(t.hx[0] as number, t.hy[0] as number);
    expect(len).toBeCloseTo(1, 5);
    // Turning straight around stays a unit vector.
    t.turn(0, 0, -1, 0.5, HEADING_MIN_SPEED, false);
    expect(Math.hypot(t.hx[0] as number, t.hy[0] as number)).toBeCloseTo(1, 5);
  });

  it("a new entity with no direction faces south", () => {
    const t = new SmoothedTracks();
    t.ensure(1);
    t.turn(0, 0, 0, 1, HEADING_MIN_SPEED, true);
    expect([t.hx[0], t.hy[0]]).toEqual([0, 1]);
  });

  it("grows by doubling and keeps values", () => {
    const t = new SmoothedTracks();
    t.ensure(10);
    const cap = t.capacity;
    t.x[3] = 7;
    t.ensure(cap + 1);
    expect(t.capacity).toBe(cap * 2);
    expect(t.x[3]).toBe(7);
  });

  it("hash01 is deterministic and in [0, 1)", () => {
    for (let i = 0; i < 1000; i++) {
      const h = hash01(i, 2);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
      expect(hash01(i, 2)).toBe(h);
    }
  });
});
