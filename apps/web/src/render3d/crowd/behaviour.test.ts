import { Activity, AgentState, BehaviourField, Pace } from "@bottleneck/engine";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { Snapshot } from "../../sim/SimController.ts";
import { CROWD_MESH, buildCrowdLayer } from "../crowd.ts";
import {
  BEH_STRIDE,
  BehWeight,
  compilePattern,
  easeBehaviour,
  forcedActivity,
  forcedPace,
  hasBehaviourFields,
  paceAmplitude,
  paceCycle,
  readActivity,
  readPace,
  seed2,
} from "./behaviour.ts";

/** A person snapshot with 5 fields (old engine) or 7 (with activity and pace). */
function buffer(people: readonly { activity: number; pace: number }[], fields: 5 | 7): Float32Array {
  const n = people.length;
  const b = new Float32Array(fields * n);
  people.forEach((p, i) => {
    b[4 * n + i] = AgentState.Queuing;
    if (fields === 7) {
      b[BehaviourField.Activity * n + i] = p.activity;
      b[BehaviourField.Pace * n + i] = p.pace;
    }
  });
  return b;
}

function snap(b: Float32Array, n: number): Snapshot {
  return { buffer: b, agentCount: n, vehicles: new Float32Array(0), vehicleCount: 0, time: 0, receivedAt: 0 };
}

const PEOPLE = [
  { activity: Activity.Phone, pace: Pace.Hurried },
  { activity: Activity.Greeting, pace: Pace.Relaxed },
  { activity: Activity.WaitingForSomeone, pace: Pace.Normal },
];

describe("behaviour fields", () => {
  it("reads defaults from a 5-field snapshot", () => {
    const b = buffer(PEOPLE, 5);
    expect(hasBehaviourFields(b, 3)).toBe(false);
    for (let i = 0; i < 3; i++) {
      expect(readActivity(b, 3, i)).toBe(Activity.None);
      expect(readPace(b, 3, i)).toBe(Pace.Normal);
    }
    expect(hasBehaviourFields(new Float32Array(0), 0)).toBe(false);
  });

  it("reads activity and pace from a 7-field snapshot", () => {
    const b = buffer(PEOPLE, 7);
    expect(hasBehaviourFields(b, 3)).toBe(true);
    expect(PEOPLE.map((_, i) => readActivity(b, 3, i))).toEqual(PEOPLE.map((p) => p.activity));
    expect(PEOPLE.map((_, i) => readPace(b, 3, i))).toEqual(PEOPLE.map((p) => p.pace));
  });

  it("treats unknown values as the defaults", () => {
    const b = buffer(
      [
        { activity: 99, pace: 7 },
        { activity: -1, pace: 1.5 },
      ],
      7,
    );
    expect(readActivity(b, 2, 0)).toBe(Activity.None);
    expect(readActivity(b, 2, 1)).toBe(Activity.None);
    expect(readPace(b, 2, 0)).toBe(Pace.Normal);
    expect(readPace(b, 2, 1)).toBe(Pace.Normal);
  });

  it("eases weights toward the activity and pace, cross-fading", () => {
    const w = new Float32Array(BEH_STRIDE);
    easeBehaviour(w, 0, Activity.Phone, Pace.Hurried, 1);
    expect(w[BehWeight.Phone]).toBe(1);
    expect(w[BehWeight.Hurried]).toBe(1);
    expect(w[BehWeight.Relaxed]).toBe(0);
    easeBehaviour(w, 0, Activity.Talking, Pace.Hurried, 0.5);
    expect(w[BehWeight.Phone]).toBeCloseTo(0.5);
    expect(w[BehWeight.Talk]).toBeCloseTo(0.5);
    // ~0.3 s at 60 fps with the 0.1 s time constant: practically there.
    const k = 1 - Math.exp(-1 / 60 / 0.1);
    for (let f = 0; f < 18; f++) easeBehaviour(w, 0, Activity.None, Pace.Hurried, k);
    expect(w[BehWeight.Talk]).toBeLessThan(0.05);
    expect(w[BehWeight.Phone]).toBeLessThan(0.05);
    // Unknown activity: everything fades out.
    easeBehaviour(w, 0, 42, 42, 1);
    expect(Array.from(w.subarray(0, BEH_STRIDE - 1))).toEqual(new Array(BEH_STRIDE - 1).fill(0));
  });

  it("gives hurried people longer strides and relaxed ones shorter", () => {
    expect(paceAmplitude(0, 0)).toBe(1);
    expect(paceCycle(0, 0)).toBe(1);
    expect(paceAmplitude(1, 0)).toBeGreaterThan(1);
    expect(paceCycle(1, 0)).toBeGreaterThan(1);
    expect(paceAmplitude(0, 1)).toBeLessThan(1);
    expect(paceCycle(0, 1)).toBeLessThan(1);
    for (const s of [0, 0.3, 0.999]) {
      expect(seed2(s)).toBeGreaterThanOrEqual(0);
      expect(seed2(s)).toBeLessThan(1);
    }
  });

  it("compiles dev patterns by agent index", () => {
    const f = compilePattern({ activity: [Activity.Phone, Activity.Talking], pace: Pace.Relaxed });
    expect([0, 1, 2, 3].map((i) => forcedActivity(f, i))).toEqual([1, 5, 1, 5]);
    expect(forcedPace(f, 3)).toBe(Pace.Relaxed);
    const demo = compilePattern("demo");
    const combos = new Set(Array.from({ length: 30 }, (_, i) => `${forcedActivity(demo, i)}-${forcedPace(demo, i)}`));
    expect(combos.size).toBeGreaterThanOrEqual(15);
    const bad = compilePattern({ activity: [77], pace: [] });
    expect(forcedActivity(bad, 0)).toBe(Activity.None);
    expect(forcedPace(bad, 0)).toBe(Pace.Normal);
  });
});

describe("behaviour in the crowd layer", () => {
  function attrs(group: THREE.Group): { act: number[][]; beh: number[][] } {
    const m = group.getObjectByName(CROWD_MESH.people) as THREE.InstancedMesh;
    const a = m.geometry.getAttribute("aAct").array as Float32Array;
    const b = m.geometry.getAttribute("aBeh").array as Float32Array;
    const rows = (x: Float32Array) => Array.from({ length: m.count }, (_, k) => Array.from(x.subarray(4 * k, 4 * k + 4)));
    return { act: rows(a), beh: rows(b) };
  }

  it("draws everyone as Activity.None and Pace.Normal without the fields", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(snap(buffer(PEOPLE, 5), 3), 0, 1 / 60);
    const { act, beh } = attrs(layer.group);
    expect(act).toEqual([new Array(4).fill(0), new Array(4).fill(0), new Array(4).fill(0)]);
    expect(beh).toEqual([new Array(4).fill(0), new Array(4).fill(0), new Array(4).fill(0)]);
    layer.dispose();
  });

  it("uploads the weights from a 7-field snapshot and cross-fades changes", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(snap(buffer(PEOPLE, 7), 3), 0, 1 / 60);
    const first = attrs(layer.group);
    const beh = first.beh;
    let act = first.act;
    expect(act[0]).toEqual([1, 0, 0, 0]); // phone
    expect(beh[0]).toEqual([0, 1, 0, 0]); // hurried
    expect(act[1]).toEqual([0, 0, 1, 0]); // greeting
    expect(beh[1]).toEqual([0, 0, 1, 0]); // relaxed
    expect(beh[2]).toEqual([1, 0, 0, 0]); // waiting
    // Person 0 puts the phone away and starts talking: a blend, not a jump.
    const next = buffer([{ activity: Activity.Talking, pace: Pace.Hurried }, PEOPLE[1] as never, PEOPLE[2] as never], 7);
    layer.update(snap(next, 3), 0, 1 / 60);
    ({ act } = attrs(layer.group));
    expect(act[0]?.[0]).toBeGreaterThan(0.5);
    expect(act[0]?.[3]).toBeGreaterThan(0.05);
    expect(act[0]?.[3]).toBeLessThan(0.5);
    for (let f = 0; f < 30; f++) layer.update(snap(next, 3), 0, 1 / 60);
    ({ act } = attrs(layer.group));
    expect(act[0]?.[0]).toBeLessThan(0.01);
    expect(act[0]?.[3]).toBeGreaterThan(0.99);
    layer.dispose();
  });

  it("can be forced by the dev override", () => {
    const layer = buildCrowdLayer({ dark: false }) as ReturnType<typeof buildCrowdLayer> & { forceBehaviour?: (p: unknown) => void };
    expect(typeof layer.forceBehaviour).toBe("function"); // dev and test builds only
    layer.forceBehaviour?.({ activity: Activity.LookingAround, pace: Pace.Relaxed });
    layer.update(snap(buffer(PEOPLE, 5), 3), 0, 1 / 60);
    const { act, beh } = attrs(layer.group);
    expect(act.map((r) => r[1])).toEqual([1, 1, 1]);
    expect(beh.map((r) => r[2])).toEqual([1, 1, 1]);
    layer.forceBehaviour?.(null);
    layer.dispose();
  });
});
