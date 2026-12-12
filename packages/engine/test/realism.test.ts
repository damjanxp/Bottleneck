/**
 * Realism round (D-083): person types and families, headings in the snapshot, and the rest of the
 * round's engine rules as they land (crowd movement, groups, queues).
 */
import { describe, expect, it } from "vitest";
import { AgentState, PersonKind, SnapshotField, createRun, diamondAngle, headingFromDiamond, snapshotLength } from "../src/index.ts";
import { scenarioMinimal, venueMinimal } from "./runFixtures.ts";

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
