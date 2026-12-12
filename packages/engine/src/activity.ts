/**
 * What a person is doing, beyond their AgentState (D-081, realistic behaviour). The renderer reads
 * these from the person snapshot to animate people (a phone in hand, looking around, waving), and
 * they carry no meaning for metrics.
 *
 * Snapshot layout: the person snapshot is field-major (field f of agent i at f × n + i, see
 * SnapshotField in run.ts). Fields 0–4 are X, Y, VX, VY, State; these two follow them.
 */

/** Snapshot field indices of the behaviour fields (SnapshotField.Activity / .Pace in run.ts use the same values). */
export const BehaviourField = { Activity: 5, Pace: 6, Kind: 7, Heading: 8 } as const;

/**
 * The moment-to-moment activity. Values are part of the snapshot contract: never renumber, only
 * add. Only meaningful while the person is visible (Walking, Queuing, InService).
 */
export const Activity = {
  /** Walking or standing normally. */
  None: 0,
  /** Looking at a phone (walking slowly, or standing in line). */
  Phone: 1,
  /** Stopped or drifting, looking around the venue (head and body turning). */
  LookingAround: 2,
  /** Standing at a meeting spot, waiting for someone who arrives later. */
  WaitingForSomeone: 3,
  /** The moment two people meet (wave, short hug); lasts a few seconds. */
  Greeting: 4,
  /** Chatting with their group while standing (in line or waiting). */
  Talking: 5,
} as const;
export type Activity = (typeof Activity)[keyof typeof Activity];

/**
 * A person's walking temperament, fixed for the whole run: how fast and how directly they walk.
 * Values are part of the snapshot contract: never renumber, only add.
 */
export const Pace = {
  Normal: 0,
  /** In a hurry: faster, more direct, overtakes, little patience. */
  Hurried: 1,
  /** Taking their time: slower, wanders, stops to look around. */
  Relaxed: 2,
} as const;
export type Pace = (typeof Pace)[keyof typeof Pace];

/**
 * Who a person is (D-083, realism round R1), fixed for the whole run. It sets their free speed and
 * body size, and the 3D view draws them accordingly. Values are part of the snapshot contract:
 * never renumber, only add.
 */
export const PersonKind = {
  Adult: 0,
  /** A child (about 5-12), always with an adult of its family; walks beside them. */
  Child: 1,
  /** An older person (65+): slower, never hurried. */
  Older: 2,
  /** Reduced mobility (cane, crutches, pushing a pram): much slower, a little wider. */
  ReducedMobility: 3,
  /** A wheelchair user: wider, slower than an adult. */
  Wheelchair: 4,
} as const;
export type PersonKind = (typeof PersonKind)[keyof typeof PersonKind];
