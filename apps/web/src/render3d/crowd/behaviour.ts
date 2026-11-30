/**
 * What each person is doing (D-081): the engine's Activity and Pace snapshot fields, read and turned
 * into eased per-person animation weights for the vertex shader (shaders.ts).
 *
 * The person snapshot is field-major (field f of agent i at f × n + i). Snapshots from an engine
 * without the behaviour fields have only the first five fields; then everyone is Activity.None and
 * Pace.Normal. Unknown values (a newer engine) also fall back to the defaults.
 *
 * Weights per person (BEH_STRIDE floats): one per animated activity and one per non-normal pace,
 * each eased toward 1 for the current value and 0 for the others, so poses cross-fade over
 * ~0.3 s instead of popping.
 */

import { Activity, BehaviourField, Pace } from "@bottleneck/engine";

/** Floats per person in a weight table. */
export const BEH_STRIDE = 8;
/** Offsets of the weights in a person's record (BehWeight.Phone … BehWeight.Relaxed). */
export const BehWeight = { Phone: 0, Look: 1, Greet: 2, Talk: 3, Wait: 4, Hurried: 5, Relaxed: 6 } as const;
/** Time constant of the cross-fade (real seconds): 95 % after ~0.3 s. */
export const BEH_TAU = 0.1;

const ACTIVITY_MAX = Activity.Talking;
const PACE_MAX = Pace.Relaxed;

/** True when the snapshot carries the Activity and Pace fields for its n people. */
export function hasBehaviourFields(buffer: ArrayLike<number>, n: number): boolean {
  return n > 0 && buffer.length >= (BehaviourField.Pace + 1) * n;
}

function whole(v: number | undefined, max: number): number {
  return v !== undefined && v >= 0 && v <= max && Math.floor(v) === v ? v : 0;
}

/** Person i's activity, or None when the snapshot has no behaviour fields or an unknown value. */
export function readActivity(buffer: ArrayLike<number>, n: number, i: number): Activity {
  if (!hasBehaviourFields(buffer, n)) return Activity.None;
  return whole(buffer[BehaviourField.Activity * n + i], ACTIVITY_MAX) as Activity;
}

/** Person i's pace, or Normal when the snapshot has no behaviour fields or an unknown value. */
export function readPace(buffer: ArrayLike<number>, n: number, i: number): Pace {
  if (!hasBehaviourFields(buffer, n)) return Pace.Normal;
  return whole(buffer[BehaviourField.Pace * n + i], PACE_MAX) as Pace;
}

/** Weight slot per activity value (-1: none); built once, so the per-person loop only indexes. */
const SLOT = (() => {
  const t = new Int8Array(ACTIVITY_MAX + 1).fill(-1);
  t[Activity.Phone] = BehWeight.Phone;
  t[Activity.LookingAround] = BehWeight.Look;
  t[Activity.Greeting] = BehWeight.Greet;
  t[Activity.Talking] = BehWeight.Talk;
  t[Activity.WaitingForSomeone] = BehWeight.Wait;
  return t;
})();
const HURRIED: number = Pace.Hurried;
const RELAXED: number = Pace.Relaxed;
const W_HURRIED: number = BehWeight.Hurried;
const W_RELAXED: number = BehWeight.Relaxed;

/** The weight slot an activity drives (-1 for None and unknown values). */
export function activityWeight(a: number): number {
  return a >= 0 && a <= ACTIVITY_MAX && (a | 0) === a ? (SLOT[a] as number) : -1;
}

/**
 * Eases person weights at `o` toward the activity and pace (k = easeFactor; 1 snaps).
 */
export function easeBehaviour(w: Float32Array, o: number, activity: number, pace: number, k: number): void {
  const a = activityWeight(activity);
  const p = pace === HURRIED ? 1 : pace === RELAXED ? 2 : 0;
  // Settled at these targets already (the usual case): nothing to do.
  const key = 1 + (a + 1) * 3 + p;
  if (w[o + W_SETTLED] === key) return;
  let moving = 0;
  for (let j = 0; j < W_HURRIED; j++) moving += ease(w, o + j, j === a ? 1 : 0, k);
  moving += ease(w, o + W_HURRIED, p === 1 ? 1 : 0, k);
  moving += ease(w, o + W_RELAXED, p === 2 ? 1 : 0, k);
  w[o + W_SETTLED] = moving === 0 ? key : 0;
}

/** Slot of the "settled at" key (the record's last float). */
const W_SETTLED = BEH_STRIDE - 1;
/** Closer than this the weight snaps to its target (and no denormals from endless decay). */
const SETTLED = 1e-3;

/** Eases one weight; returns 1 while it is still moving. */
function ease(w: Float32Array, at: number, target: number, k: number): number {
  const cur = w[at] as number;
  if (cur === target) return 0;
  const next = cur + (target - cur) * k;
  if (Math.abs(target - next) < SETTLED) {
    w[at] = target;
    return 0;
  }
  w[at] = next;
  return 1;
}

/** Stride amplitude factor of a pace mix (hurried: bigger, brisker steps; relaxed: smaller). */
export function paceAmplitude(hurried: number, relaxed: number): number {
  return 1 + 0.14 * hurried - 0.1 * relaxed;
}

/** Distance per walk cycle factor of a pace mix (hurried: longer strides; relaxed: shorter). */
export function paceCycle(hurried: number, relaxed: number): number {
  return 1 + 0.1 * hurried - 0.06 * relaxed;
}

/** A second per-person random value from the look seed (also derived the same way in the shader). */
export function seed2(seed: number): number {
  const v = seed * 7.13 + 0.37;
  return v - Math.floor(v);
}

/** A dev override: activity and pace by agent index modulo a pattern. */
export interface BehaviourPattern {
  activity?: number | readonly number[];
  pace?: number | readonly number[];
}

/** A compiled override (agent i takes activity[i % length], pace[i % length]). */
export interface ForcedBehaviour {
  activity: Int8Array;
  pace: Int8Array;
}

/** Every activity and pace, mixed so all combinations occur (6 and 5 are coprime). */
export const DEMO_PATTERN: BehaviourPattern = {
  activity: [Activity.None, Activity.Phone, Activity.LookingAround, Activity.WaitingForSomeone, Activity.Greeting, Activity.Talking],
  pace: [Pace.Normal, Pace.Hurried, Pace.Relaxed, Pace.Hurried, Pace.Relaxed],
};

export function compilePattern(p: BehaviourPattern | "demo"): ForcedBehaviour {
  const src = p === "demo" ? DEMO_PATTERN : p;
  const list = (v: number | readonly number[] | undefined, max: number): Int8Array => {
    const arr = v === undefined ? [0] : typeof v === "number" ? [v] : v.length > 0 ? v : [0];
    return Int8Array.from(arr, (x) => whole(x, max));
  };
  return { activity: list(src.activity, ACTIVITY_MAX), pace: list(src.pace, PACE_MAX) };
}

export function forcedActivity(f: ForcedBehaviour, i: number): number {
  return f.activity[i % f.activity.length] as number;
}

export function forcedPace(f: ForcedBehaviour, i: number): number {
  return f.pace[i % f.pace.length] as number;
}
