/**
 * A pedestrian run: venue + scenario in, a steppable simulation out (spec 4.1, 4.2, 4.5).
 *
 * Designed for a Web Worker driver:
 *
 *   const run = createRun(venue, scenario);
 *   while (!run.done) { run.step(); ... run.writeSnapshot(buffer) ~20 times per second ... }
 *   const m = run.metrics(); const h = run.metricsHash();
 *
 * Time. Engine time starts at 0. Engine time 0 is scenario time `timeOffset`: the scenario's
 * gatesOpen, or, if anyone arrives (or a timed event happens) before the gates open, the earliest
 * such time rounded down to a whole minute, minus one minute. toScenarioTime() converts.
 *
 * One tick (0.25 s), after the event core has processed every event due in the tick (D-004:
 * service completions, then timed scenario events such as lane failures):
 *   1. arrivals: Pending agents whose arrival time has come appear at their source;
 *   2. lane assignment: agents within the decision distance choose and commit to a lane;
 *      queued agents may jockey once; lane FIFO positions are refreshed;
 *   3. movement: along flow fields at Weidmann speed, or along the queue line at free speed;
 *      reaching the line makes an agent ready for service (lanes.ts starts the service then);
 *   4. density: the 2 m density grid for the next tick's speeds;
 *   5. metric sampling: queue lengths every 10 s, the time-aggregated density grid.
 *
 * Lane choice (spec 4.2). With probability nearestLaneShare the agent takes the open lane with the
 * shortest walk. Otherwise it picks by logit: P(lane) ∝ exp(−cost/τ), with cost = walk time +
 * (people committed to the lane, including the one in service) × mean service time, and
 * τ = logitScale seconds. Commitment is immediate, so the next agent in the same tick already sees
 * the new count. The wait starts at commit (review B3).
 *
 * Jockeying: at most once per stage, only for someone standing at the line (in the queue area or
 * spilled back behind it), only to a lane of the same element with at least 3 fewer people than are
 * ahead of them, to the back of that lane.
 *
 * Groups (review E3): people arrive in groups of consecutive ids (sizes from groupSizes). A group
 * shares its leader's arrival time and source, walks at its slowest member's speed, and the first
 * member to decide at a stage picks the lane for the others (if it is still open and reachable).
 *
 * Realistic behaviour (D-081, behaviour.ts): pace per group, meandering, looking around at points
 * of interest, phones, groups that keep together and meet up, lane choice from what a person can
 * see, buses and trams unloading through doors, and walking along the aisles of a car park. A
 * per-tick pass before movement (behaviourTick) handles meet-ups, activity segments and group
 * cohesion; movement reads the result (planned stops, speed factors, sideways offsets).
 *
 * Checkpoints (review C1): saveCheckpoint() copies every piece of dynamic state into typed arrays;
 * restoreRun() rebuilds the static parts from the venue and scenario and continues bit-identically.
 *
 * Lane failure (timed laneFail): the lane finishes its current person and serves nobody else.
 * Its queue is reassigned in arrival order, each person to the open lane of the same element with
 * the lowest walk time + expected wait (or any element of the same stage set if all are failed),
 * keeping their wait clock running.
 *
 * Cars (Phase 3, vehicles.ts). If the venue has roads, a vehicle source and a parking lot, the first
 * round(carShare × attendance) people come by car: consecutive ids, one car per run of 1-4 people
 * (occupancy distribution). They are Pending while in the car (review A4); the VehicleWorld drives,
 * queues and parks the car, and carExitDelay seconds after it parks its occupants get out at the
 * stall, walk along the lot's aisles to its walking exit (off the walking grid, D-081) and from there on are
 * pedestrians like any other (gates, or straight to a destination if the venue has no gates).
 * People and cars are counted separately: countsByState() for people, carCountsByState() for cars,
 * each summing to its own total at every tick. Barrier lanes live in the same LaneBank (ids after
 * the pedestrian lanes). The vehicle tick runs after pedestrian movement.
 *
 * Departures (spec 4.4), only if the scenario has a departure curve: each group (and each car's
 * occupants) draws a departure time. Whoever is inside by then leaves; whoever is not leaves as soon
 * as they get in. People on foot walk back to the source they came from and are Departed there
 * (they cross the gate lines without being scanned: the lanes are just points on the walking grid).
 * Car users walk to their lot's walking exit and along the aisles to their car; the driver first queues at
 * the lot's pay station if it has one and the lot's payment mode is payStation. Once everyone is
 * aboard (state Driving) the car leaves after carBoardDelay, drives to an exit barrier and off the
 * network; its occupants are then Departed.
 *
 * End of a run: everyone done (people Inside or TurnedAway and cars Parked or TurnedAway without
 * departures; people and cars Departed or TurnedAway with departures: `drained`), the horizon, or
 * the watchdog (D-023: people walking or queuing, or cars on the move, and nothing changed for
 * watchdogMinutes while nothing is scheduled: no gate opening, timed event or departure to come).
 */

import type {
  BagPolicy,
  DepartureMetrics,
  Distribution,
  ElementReport,
  LanePeriod,
  LaneReport,
  ParkingMetrics,
  RecordedMetrics,
  ResolvedParameters,
  Scenario,
  Venue,
  WaitStats,
} from "@bottleneck/schema";
import { Activity as ActivityEnum, Pace as PaceEnum, PersonKind as PersonKindEnum } from "./activity.ts";
import { AGENT_ARRAYS, AGENT_STATE_COUNT, AgentState as AgentStateEnum, AgentStore, Mode as ModeEnum, Stage as StageEnum } from "./agents.ts";
import { MIN_ACTIVITY_HOLD, choosePointsOfInterest, doorPositions, formationSlot, lineOfSight, meanderKnot, smooth, type BehaviourSettings } from "./behaviour.ts";
import { PiecewiseLinearCurve, resolveArrivalPoints, resolveDeparturePoints } from "./arrivals.ts";
import { DensityGrid } from "./density.ts";
import { exp } from "./detmath.ts";
import { normalInverseCdf, sampleCategorical } from "./distributions.ts";
import { SpatialHash } from "./crowd.ts";
import { buildFlowField, type FlowField } from "./flowField.ts";
import { Float64Hasher } from "./hash.ts";
import { EventKind as EventKindEnum, LaneBank, percentileNearestRank, type LaneBankState, type ServiceRecord } from "./lanes.ts";
import { RandomStream as RandomStreamEnum, toSeed, uniform } from "./rng.ts";
import { SERVICE_TIME_PRESETS, makeSampler, type Sampler } from "./sampling.ts";
import { Simulation, TICK_SECONDS as TICK, type EventHandler } from "./simulation.ts";
import { toLocal } from "./geometry.ts";
import { buildVenueModel, type LaneElement, type LaneGeometry, type VenueModel } from "./venueModel.ts";
import { CAR_WIDTH, CarBodies, discIntoBox, planAround, rayIntoBox, type Hit, type Push } from "./carBodies.ts";
import { CarPhase, VEHICLE_DEFAULTS, VehicleWorld, defaultPayStationServiceTime, type BarrierLaneLive, type LotLive, type VehicleLayout, type VehicleState } from "./vehicles.ts";

// ---------------------------------------------------------------------------------------------
// Snapshot layout
// ---------------------------------------------------------------------------------------------

/** True if (rx, ry) lies ahead along the unit direction (ux, uy), less than two bodies' width from its line. */
function inCorridor(rx: number, ry: number, ux: number, uy: number): boolean {
  if (rx * ux + ry * uy <= 0) return false;
  const lateral = rx * uy - ry * ux;
  return lateral * lateral < PERSONAL_SPACE_2;
}

/**
 * writeSnapshot() fills a Float32Array as a structure of arrays, one block of `agentCount` values
 * per field, in this order: x, y (venue metres), vx, vy (m/s, for renderer extrapolation, review
 * C3), state (an AgentState value), activity (an Activity value, activity.ts; None unless Walking,
 * Queuing or InService; every value is kept at least MIN_ACTIVITY_HOLD = 2 s), pace (a Pace value,
 * fixed per person), kind (a PersonKind value, fixed per person, D-083), heading (the facing
 * direction as a diamond angle, see diamondAngle). Value of field f for agent i: buffer[f·agentCount + i].
 */
export const SnapshotField = { X: 0, Y: 1, VX: 2, VY: 3, State: 4, Activity: 5, Pace: 6, Kind: 7, Heading: 8 } as const;
export const SNAPSHOT_FIELDS = 9;

/**
 * Facing direction as a "diamond angle" in [0, 4): a monotonic stand-in for the angle that needs
 * no trigonometry (the engine may not use Math.atan2). 0 = +x, 1 = +y, 2 = −x, 3 = −y.
 * headingFromDiamond() (the renderer) turns it back into a unit vector.
 */
export function diamondAngle(x: number, y: number): number {
  if (y >= 0) return x >= 0 ? y / (x + y || 1) : 1 - x / (-x + y);
  if (x < 0) return 2 - y / (-x - y);
  // Just below 4 is the same direction as 0 (and would round to 4 in a Float32 snapshot).
  const d = 3 + x / (x - y);
  return d > 3.9999 ? 0 : d;
}

/** Unit vector of a diamond angle (inverse of diamondAngle, up to length). */
export function headingFromDiamond(d: number): { x: number; y: number } {
  let x: number;
  let y: number;
  if (d < 1) {
    x = 1 - d;
    y = d;
  } else if (d < 2) {
    x = 1 - d;
    y = 2 - d;
  } else if (d < 3) {
    x = d - 3;
    y = 2 - d;
  } else {
    x = d - 3;
    y = d - 4;
  }
  const len = Math.sqrt(x * x + y * y) || 1;
  return { x: x / len, y: y / len };
}

export function snapshotLength(agentCount: number): number {
  return SNAPSHOT_FIELDS * agentCount;
}

/**
 * writeVehicleSnapshot() fills a Float32Array the same way for cars, one block of `vehicleCount`
 * values per field: x, y (venue metres, the centre of the car on its lane), vx, vy (m/s, for
 * extrapolation), hx, hy (unit heading: kept while stopped, pointing into the stall when parked),
 * state (an AgentState value; Pending, Departed and TurnedAway cars are not on the map), accel
 * (m/s² along the way, negative when braking: brake lights below −0.5; D-083 R5).
 * Field f of car c: buffer[f·vehicleCount + c].
 */
export const VehicleSnapshotField = { X: 0, Y: 1, VX: 2, VY: 3, HX: 4, HY: 5, State: 6, Accel: 7 } as const;
export const VEHICLE_SNAPSHOT_FIELDS = 8;

export function vehicleSnapshotLength(vehicleCount: number): number {
  return VEHICLE_SNAPSHOT_FIELDS * vehicleCount;
}

// ---------------------------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------------------------

/**
 * Built-in defaults, all assumptions. A scenario's `parameters` override the first group (see
 * ScenarioParameters in /schema/scenario.schema.json); the rest are engine settings.
 */
export const RUN_DEFAULTS = {
  freeWalkingSpeed: { kind: "truncatedNormal", mean: 1.3, sd: 0.25, min: 0.5, max: 2.2 },
  nearestLaneShare: 0.3,
  speedDensity: { gamma: 1.913, rhoMax: 5.4 },
  /** Agents choose a lane when the walk to the nearest lane of their stage is at most this (m). */
  decisionDistance: 20,
  /** Logit scale τ in seconds: a lane costing τ seconds more is e times less likely. */
  logitScale: 15,
  /** Distance between people standing in a queue line (m). */
  slotSpacing: 0.6,
  /** A queued person jockeys only to a lane with at least this many fewer people. */
  jockeyThreshold: 3,
  manualLaneServiceTime: { kind: "uniform", min: 20, max: 40 } as Distribution,
  /** Relative frequency of groups of 1, 2, 3, 4, 5 people (review E3). */
  groupSizes: [0.3, 0.4, 0.15, 0.1, 0.05],
  densitySigma: 0.7,
  /** Deadlock watchdog: stop if nothing changes for this many simulated minutes. */
  watchdogMinutes: 10,
  /** Queue lengths are sampled this often (s). */
  queueSampleInterval: 10,
  /** Throughput is counted per bin of this length (s). */
  throughputBin: 60,
  /** "Share inside by T": T is this many seconds before a fixed start (open door: after opening). */
  shareInsideLead: 600,
  /** Element utilisation is judged over windows of this many throughput bins (E1). */
  utilisationWindowBins: 5,
  /** "The crunch is over" once the element's windowed utilisation falls below this (E1). */
  reliefUtilisation: 0.85,
  /**
   * Realistic behaviour (D-081): every value is an assumption, explained in behaviour.ts. Arrays
   * by Pace are [normal, hurried, relaxed]; [a, b] pairs are uniform ranges in seconds.
   */
  behaviour: {
    // 1. Pace.
    hurriedShare: 0.2,
    relaxedShare: 0.25,
    lateWindow: 900,
    lateHurriedShare: 0.6,
    hurriedSpeedFactor: 1.2,
    relaxedSpeedFactor: 0.85,
    maxSpeed: 2.5,
    hurriedJockeyThreshold: 2,
    // 2. Not the optimal line.
    meanderAmplitude: [0.35, 0.1, 0.6],
    meanderPeriod: 6,
    detourShare: [0.08, 0, 0.35],
    secondPoiShare: 0.3,
    poiCount: 5,
    poiClearance: 2.5,
    poiSpacing: 20,
    poiLaneMargin: 15,
    poiSourceMargin: 25,
    poiSpread: 5,
    poiMaxDensity: 1,
    poiOffPath: 10,
    maxDetour: 80,
    lookTime: [5, 20],
    // 3. Phones and looking around.
    phoneShare: [0.25, 0.08, 0.3],
    lookStopShare: [0.06, 0, 0.25],
    phoneSpeedFactor: 0.75,
    phoneStopShare: 0.33,
    phoneInLineShare: 0.6,
    // 4. Groups and meet-ups.
    groupCommitRadius: 6,
    meetUpShare: 0.15,
    meetDelay: [120, 480],
    meetMargin: 10,
    meetGiveUp: 540,
    greetTime: [2, 4],
    // 5. Lane choice from what a person can see.
    sightDistance: 80,
    perceptionNoise: 0.3,
    unknownLanePenalty: 10,
    // 6. Bursts unload through doors.
    burstDoors: 6,
    burstDoorSpacing: 4,
    doorRate: 1.5,
    burstUnload: [30, 120],
  } satisfies BehaviourSettings as BehaviourSettings,
  /**
   * Who comes (D-083 R1, assumed shares for an evening concert crowd; a scenario's `demographics`
   * parameter overrides them). Children only come in families: a group of 3-5 is a family with
   * probability familyShare, its last one or two members children. groupSlowdown: a group of k
   * people walks at its slowest member's speed × (1 − groupSlowdown·(k − 1)) (Moussaïd et al. 2010).
   */
  demographics: { older: 0.08, reducedMobility: 0.03, wheelchair: 0.005, familyShare: 0.35, groupSlowdown: 0.04 } satisfies Demographics as Demographics,
} as const;

/** Who comes (RUN_DEFAULTS.demographics). */
export interface Demographics {
  readonly older: number;
  readonly reducedMobility: number;
  readonly wheelchair: number;
  readonly familyShare: number;
  readonly groupSlowdown: number;
}

/** Screening service times per bag policy (review E4; assumed values, see SERVICE_TIME_PRESETS). */
export const BAG_POLICY_SERVICE_TIME: Record<BagPolicy, Distribution> = {
  none: SERVICE_TIME_PRESETS.screeningNone,
  clearBag: SERVICE_TIME_PRESETS.screeningClearBag,
  fullSearch: SERVICE_TIME_PRESETS.screeningFullSearch,
};

export type { ResolvedParameters };

export interface RunOptions {
  /** Replaces RUN_DEFAULTS for this run (tests, experiments); the scenario's own parameters still win. */
  defaults?: Partial<{ decisionDistance: number; logitScale: number; slotSpacing: number; jockeyThreshold: number; watchdogMinutes: number; groupSizes: number[]; behaviour: Partial<BehaviourSettings>; demographics: Partial<Demographics> }>;
}

// ---------------------------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------------------------

export interface LaneLayout {
  readonly laneId: number;
  readonly elementId: string;
  readonly elementKind: "screening" | "gate" | "payStation";
  readonly laneIndex: number;
  readonly manual: boolean;
  /** Venue coordinates. */
  readonly service: { x: number; y: number };
  readonly exit: { x: number; y: number };
  /** Head and tail of the physical queue area. */
  readonly queueHead: { x: number; y: number };
  readonly queueTail: { x: number; y: number };
  readonly capacity: number;
}

export interface LaneLive {
  readonly laneId: number;
  /** Waiting, excluding the person in service (includes people still walking to the line). */
  readonly queueLength: number;
  readonly inService: boolean;
  readonly open: boolean;
  /** Failed by a timed event (as opposed to not open yet). */
  readonly failed: boolean;
}

export interface LiveDensity {
  /** People per m², row-major, `cols × rows`; updated every tick (same array object). */
  readonly data: Float32Array;
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  /** Venue coordinates of the grid's top-left corner. */
  readonly originX: number;
  readonly originY: number;
}

export type { LaneReport };

/** Everything a run reports (spec 4.5): the stored metrics (RecordedMetrics, /schema/run.schema.json) plus the resolved parameters. */
export interface RunMetrics extends RecordedMetrics {
  parameters: ResolvedParameters;
}

export interface Run {
  readonly agentCount: number;
  /** Engine time in seconds (0 at the start of the run). */
  readonly time: number;
  /** Scenario time of engine time 0. */
  readonly timeOffset: number;
  readonly done: boolean;
  /** True once every agent is Inside or TurnedAway. */
  readonly drained: boolean;
  /** True if the deadlock watchdog stopped the run. */
  readonly deadlock: boolean;
  readonly lanes: readonly LaneLayout[];
  readonly density: LiveDensity;
  readonly parameters: ResolvedParameters;
  /** Advances one 0.25 s tick (does nothing once done). */
  step(): void;
  toScenarioTime(engineTime: number): number;
  toEngineTime(scenarioTime: number): number;
  countsByState(): number[];
  writeSnapshot(out: Float32Array): void;
  laneStates(): LaneLive[];
  metrics(): RunMetrics;
  metricsHash(): string;
  /** Every completed service attempt so far in time order, in engine seconds (a retry is one record per attempt). Not part of metricsHash. */
  serviceLog(): ServiceRecord[];
  /** The complete dynamic state, for restoreRun() (review C1: replay seeks restore the nearest checkpoint). */
  saveCheckpoint(): RunCheckpoint;
  /** Number of cars (0 if nobody comes by car). */
  readonly vehicleCount: number;
  /** Static drawing data for roads, aisles, lots, stalls, barriers and crossings; null without cars. */
  readonly vehicleLayout: VehicleLayout | null;
  /** Cars per AgentState (sums to vehicleCount). */
  carCountsByState(): number[];
  /** Car positions etc., layout VehicleSnapshotField (needs vehicleSnapshotLength(vehicleCount) floats). */
  writeVehicleSnapshot(out: Float32Array): void;
  /** Live state of every barrier lane. */
  barrierStates(): BarrierLaneLive[];
  /** Live state of every parking lot. */
  lotStates(): LotLive[];
  /** Internal state for tests and tools; not a stable API. */
  readonly debug: RunDebug;
}

export interface RunDebug {
  readonly model: VenueModel;
  readonly agents: AgentStore;
  readonly bank: LaneBank;
  readonly laneFailed: Uint8Array;
  readonly vehicles: VehicleWorld | null;
}

// ---------------------------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------------------------

// Module-local copies of imported constants: hot loops read them millions of times, and some
// module loaders (Vitest's) turn every access to an imported binding into a getter call.
const AgentState = { ...AgentStateEnum };
const Mode = { ...ModeEnum };
const Stage = { ...StageEnum };
const Activity = { ...ActivityEnum };
const Pace = { ...PaceEnum };
const PersonKind = { ...PersonKindEnum };
/** Body radius (m) and free-speed factor by PersonKind (D-083 R1): adult, child, older, reduced mobility, wheelchair. */
const KIND_RADIUS = [0.25, 0.18, 0.25, 0.3, 0.4];
const KIND_SPEED = [1, 0.85, 0.8, 0.65, 0.8];
const EventKind = { ...EventKindEnum };
const RandomStream = { ...RandomStreamEnum };
const TICK_SECONDS = TICK;

const ARRIVE_AT_LINE = 0.75;
const SLOT_REACHED = 1e-6;
const PATH_OFFSET = 0.15;
const SPAWN_RADIUS = 1;
/** Demand (people choosing an element) is counted per minute; peak demand is the best 60 of them. */
const DEMAND_BIN = 60;
/** Fruin walkway levels of service A-E upper bounds in people per m² (1 / 5.6, 1 / 3.7, 1 / 2.2, 1 / 1.4, 1 / 0.75 m² per person); F beyond. */
const LOS_RHO = [1 / 5.6, 1 / 3.7, 1 / 2.2, 1 / 1.4, 1 / 0.75];
/** "Waiting outside the lanes": within this walking distance of them (m). */
const WAITING_OUTSIDE_RANGE = 40;

// Personal space (crowd.ts, D-080).
/** Minimum distance between two people's centres: two bodies of radius 0.25 m. */
const PERSONAL_SPACE = 0.5;
const PERSONAL_SPACE_2 = PERSONAL_SPACE * PERSONAL_SPACE;
/** Points of the spiral that spreads out a crowd arriving at once are this far apart. */
const SPAWN_SPACING = 0.6;
/** Arrivals of one tick checked against each other (beyond this, the spiral keeps them apart). */
const SPAWN_CHECK = 32;
/** Rings of the arrival spiral (81 × 81 points, about 48 m across). */
const SPAWN_RINGS = 40;
let spiral: Int8Array | null = null;
/** Square spiral around (0, 0), ring by ring, as (dx, dy) pairs; the centre first. */
function spiralOffsets(): Int8Array {
  if (spiral !== null) return spiral;
  const out: number[] = [0, 0];
  for (let k = 1; k <= SPAWN_RINGS; k++) {
    for (let d = -k; d < k; d++) out.push(d, -k);
    for (let d = -k; d < k; d++) out.push(k, d);
    for (let d = k; d > -k; d--) out.push(d, k);
    for (let d = k; d > -k; d--) out.push(-k, d);
  }
  spiral = Int8Array.from(out);
  return spiral;
}
/** A spilled-back person stops this close (centre to centre) behind the person in front. */
const QUEUE_GAP = 0.6;
const QUEUE_GAP_2 = QUEUE_GAP * QUEUE_GAP;
/** Someone slower than this (m/s, squared) counts as standing. */
const QUEUE_STANDING_2 = 0.3 * 0.3;
const QUEUE_AHEAD = 1;
const QUEUE_LEFT = 2;
const QUEUE_RIGHT = 4;
/** People closer than this (centre to centre) and closing in bend a walker's path. */
/** Anticipation (D-083 R2): neighbours within this range count (m), scanned ring by ring of hash cells. */
const AVOID_RANGE = 4;
const AVOID_RANGE_2 = AVOID_RANGE * AVOID_RANGE;
const AVOID_RINGS = 4;
/** Stop widening the scan once this many neighbours are in range (a dense crowd: the near ones matter). */
const AVOID_SCAN = 24;
/** Time-to-collision law (Karamouzas et al. 2014): strength k, decay τ₀ (s), horizon (s), most urgent neighbours counted. */
const TTC_K = 1.5;
const TTC_TAU0 = 3;
const TTC_HORIZON = 3;
const TTC_COUNT = 6;
/** Share of a straight-back push turned into a step aside. */
const TTC_SIDE = 0.8;
/** Share of a straight-back push kept as braking. */
const TTC_BACK_KEEP = 0.3;
/** Head-on passing: someone walking at us within ~15° of our line, nearly dead ahead, is passed on the right. */
const HEAD_ON_COS = 0.966;
const HEAD_ON_SIDE = 0.35;
const KEEP_RIGHT = 0.1;
/** Following (anticipation velocity model): within 2 m ahead, walking within 30° of our direction. */
const FOLLOW_RANGE_2 = 2 * 2;
const FOLLOW_COS_2 = 0.866 * 0.866;
const FOLLOW_PULL = 0.3;
/** Following only when a collision is this close (s): the way ahead is blocked. */
const FOLLOW_WHEN = 1.5;
/** Weight of the push out of contact in steering. */
const AVOID_PUSH = 0.5;
/** Someone in a hurry (behaviour.ts item 1) brakes this much less for others. */
const HURRIED_BRAKE = 0.5;
/** Density ahead (D-083 R2): a walker's speed follows the density this far ahead along its way (m). */
const DENSITY_AHEAD = 1.5;
// Realistic behaviour (behaviour.ts, D-081).
/** Largest sideways shift (m) of a walker's target from meander and group pull together. */
const MAX_LATERAL = 0.8;
/** A point of interest (or meeting spot) is reached within this walking distance (m). */
const POI_REACHED = 2;
/** Marks in poiLeft that the person has already looked around at the current point of interest. */
const POI_LOOKED = 128;
/** Group cohesion: lags (m, along the shared field) beyond this are not walking together. */
const COHESION_RANGE = 30;
/** A follower this far behind its leader speeds up, this far ahead slows; a leader slows for a follower this far behind. */
const COHESION_WAIT = 1.5;
/** Factors: a follower catching up, a follower ahead, a leader with followers behind. */
const CATCH_UP = 1.3;
const HOLD_BACK = 0.6;
const LEADER_SLOW = 0.7;
/** Nobody stops (phone, looking around) in their first seconds on the site: not where others arrive. */
const SETTLE_TIME = 15;
/** A follower within this distance (m, squared) of its stopped leader stops with it. */
const GROUP_NEAR_2 = 3 * 3;
/** Queue behaviour (D-083 R4): see maybeJockey(). */
const JOCKEY_MAX = 2;
const JOCKEY_GAP = 60;
const JOCKEY_REACH = 10;
const JOCKEY_GAIN = 30;
const JOCKEY_GAIN_HURRIED = 20;
/** Evaluate every 8 ticks (2 s) per person, staggered by id. */
const JOCKEY_EVERY = 7;
/** Index offset of the LanePerception draws for jockeying (lane choice uses indices below it). */
const JOCKEY_DRAWS = 1 << 20;
const GATE_SWITCH_GAIN = 300;
const GIVE_UP_FACTOR = 2;
/** Patience (lognormal, per group): median (s) and σ of its log. */
const PATIENCE_MEDIAN = 900;
const PATIENCE_SIGMA = 0.5;
/** Start-up wave: someone in a line steps up only once the gap in front exceeds the slot spacing by this much (m), after a reaction time. */
const WAVE_SLACK = 0.15;
/** Only a move of at least this much (m) to one's place waits for the wave. */
const WAVE_STEP = 0.3;
const REACTION_MIN = 0.4;
const REACTION_SPAN = 0.4;
/** Spill-back crowd order (D-083 R4): score = distance to the line's mouth + CROWD_FAIRNESS × slotSpacing × FIFO position. */
const CROWD_FAIRNESS = 0.5;
/** Formations (D-083 R3): pull towards one's place (fraction of the offset), speed gain per metre off it, a child's hand offset, file spacing. */
const FORMATION_PULL = 0.6;
const FORMATION_GAIN = 0.8;
const HAND_SIDE = 0.45;
const FILE_GAP = 0.9;
/** Regrouping behind the gates (D-083 R3): walk this far past the gates, then wait at most REGROUP_MAX seconds for the rest. */
const REGROUP_WALK = 6;
const REGROUP_MAX = 180;
/** Two parts of a meet-up have met within this distance (m, squared). */
const MEET_RADIUS_2 = 4 * 4;
/** Overlap-correction passes per tick (Gauss-Seidel, id order). */
const CORRECTION_PASSES = 3;
/** Off the walking grid (car parks), a waypoint within this distance counts as reached (m). */
const OFF_GRID_REACHED = 0.5;
/** Car bodies (carBodies.ts, D-083): how far ahead in time a walker looks for a car it would run into (s). */
const CAR_HORIZON = 2;
/** Clearance a walker keeps from a car body (m). */
const CAR_MARGIN = 0.1;
/** Within this distance (m) of a standing car's side, a walker slides along it instead of walking into it. */
const CAR_SLIDE = 1.2;
/** A car slower than this (m/s) is walked around like a parked one; a faster one is waited for or stepped away from. */
const CAR_MOVING = 0.3;
/** Someone held up for STUCK_AFTER (squeezing) no longer waits for cars creeping slower than this (m/s): they cross in front. */
const CAR_CREEP = 1.5;
/** Passes that push people out of car bodies after the vehicles have moved. */
const CAR_PUSH_PASSES = 3;
/** Someone still wedged between cars after those passes moves to the nearest free spot: step (m), rings, directions. */
const CAR_SPOT_STEP = 0.2;
const CAR_SPOT_RINGS = 20;
const CAR_SPOT_DIRS = 16;
/** Occupants get out and back in by the front doors this far ahead of the stall centre, by the back doors this far behind it (m). */
const FRONT_DOOR = 0.3;
const BACK_DOOR = -0.6;
/** Routes past parked cars in a car park: grid cell (m), and how far (m) the search box reaches beyond both ends. */
const LOT_PLAN_CELL = 0.1;
const LOT_PLAN_MARGIN = 8;
/** Cars yield to people within this distance of a crossing's edge, walking towards it (m, D-083 R5). */
const YIELD_KERB = 2;
/** Share of the way a person's facing turns towards the walking direction per tick (D-083). */
const HEAD_TURN = 0.35;
/** Largest body radius (a wheelchair, D-083 R1): neighbour lookups reach this far beyond one's own. */
const MAX_RADIUS = 0.4;
/** At most this many neighbours are looked at per person and pass (bounds the cost of a crush). */
const MAX_NEIGHBOURS = 32;
/** Held up this long while trying to walk, a person squeezes through for SQUEEZE_TIME. */
const STUCK_AFTER = 3;
const SQUEEZE_TIME = 2;
/** Squeezing within this many decision distances of the lanes counts as reaching the back of the queue. */
const SQUEEZE_DECIDES = 2;
/** Who gives way to whom in the correction (higher keeps its place; RANK_FIXED and above never move). */
const RANK_WALKER = 0;
const RANK_COMMITTED = 1;
const RANK_TO_SLOT = 2;
const RANK_FIXED = 3;
const RANK_SERVICE = 4;
/** Push directions for two people at exactly the same point (by pair), unit vectors without trigonometry. */
const SQRT_HALF = Math.sqrt(0.5);
const CAR_WIDTH_HALF = CAR_WIDTH / 2;
/** Unit directions for freeSpotNear (16, a fixed order: the axes first). */
const SPOT_X: number[] = [];
const SPOT_Y: number[] = [];
{
  const c8 = Math.sqrt(0.5);
  const c16 = Math.sqrt((1 + c8) / 2);
  const s16 = Math.sqrt((1 - c8) / 2);
  const base = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
    [c8, c8],
    [-c8, c8],
    [-c8, -c8],
    [c8, -c8],
    [c16, s16],
    [s16, c16],
    [-s16, c16],
    [-c16, s16],
    [-c16, -s16],
    [-s16, -c16],
    [s16, -c16],
    [c16, -s16],
  ];
  for (const [bx, by] of base) {
    SPOT_X.push(bx as number);
    SPOT_Y.push(by as number);
  }
}
const TIE_X = [1, SQRT_HALF, 0, -SQRT_HALF, -1, -SQRT_HALF, 0, SQRT_HALF];
const TIE_Y = [0, SQRT_HALF, 1, SQRT_HALF, 0, -SQRT_HALF, -1, -SQRT_HALF];

type TimedAction = () => void;

class PedestrianRun implements Run {
  readonly agentCount: number;
  readonly timeOffset: number;
  readonly parameters: ResolvedParameters;
  readonly lanes: LaneLayout[];
  readonly density: LiveDensity;
  readonly debug: RunDebug;

  private readonly model: VenueModel;
  private readonly sim: Simulation<number>;
  private readonly bank: LaneBank;
  private readonly agents: AgentStore;
  private readonly densityGrid: DensityGrid;
  private readonly seed: number;
  private readonly counts = new Int32Array(AGENT_STATE_COUNT);
  private readonly order: Int32Array;
  private nextArrival = 0;
  private readonly laneFailed: Uint8Array;
  private gatesAreOpen: boolean;
  private readonly horizon: number;
  private readonly gatesOpenAt: number;
  private readonly eventStartAt: number | null;
  private readonly actions: TimedAction[] = [];
  private pendingActions = 0;
  private readonly elementSamplers: Sampler[];
  private readonly retrySamplers: (Sampler | null)[];
  private readonly manualSampler: Sampler;
  private readonly queueSeries: number[][];
  private readonly throughput: number[][];
  private readonly densitySum: Float64Array;
  private readonly densityMax: Float64Array;
  private densityTime = 0;
  private lastProgress = 0;
  private unreachable = 0;
  private isDone = false;
  private isDrained = false;
  private isDeadlock = false;
  /** Agents Walking, Queuing or InService (plus some that finished this tick), in id order. */
  private readonly active: Int32Array;
  private activeCount = 0;
  private activeStale = false;
  private readonly arrived: number[] = [];
  /** Per leader and stage (Entry, Gates): the lane the group chose, and the stage set it was chosen in. */
  private readonly groupLane: Int32Array;
  private readonly groupLaneSet: Int32Array;
  /** Per element: people choosing it per DEMAND_BIN seconds (first commitment at that stage). */
  private readonly demand: number[][];
  /** Per lane, aligned with the bank's waits(): wait from physically joining the line to service start. */
  private readonly queueWaits: number[][];
  // Settings
  private readonly decisionDistance: number;
  private readonly logitScale: number;
  private readonly nearestShare: number;
  private readonly jockeyThreshold: number;
  private readonly watchdog: number;
  private readonly sampleTicks: number;
  private readonly logitWeights: number[] = [];
  private readonly logitLanes: number[] = [];
  // Cars and departures (Phase 3)
  readonly vehicleCount: number;
  readonly vehicleLayout: VehicleLayout | null;
  private readonly world: VehicleWorld | null;
  private readonly pedLaneCount: number;
  private readonly carPeople: number;
  private readonly carFirst: Int32Array;
  private readonly carSize: Uint8Array;
  /** Walking exit of each lot as a point on the walking grid (local). */
  private readonly lotWalkX: Float64Array;
  private readonly lotWalkY: Float64Array;
  /** Flow fields for departures: back to each pedestrian source, and to each lot's walking exit. */
  private readonly homeFields: (FlowField | null)[];
  private readonly lotFields: (FlowField | null)[];
  private readonly departuresOn: boolean;
  private readonly eventEndAt: number;
  /** People with a finite departure time, by (time, id). */
  private readonly depOrder: Int32Array;
  private depPtr = 0;
  private firstDepartureAt = NaN;
  private lastDepartureAt = NaN;
  private carTurnedAwayPeople = 0;
  /** People who got out of a car, in the order they did (they are not in `order`). */
  private readonly released: number[] = [];
  private readonly crossingWait: boolean;
  /** Car bodies as obstacles for people (carBodies.ts), rebuilt after every vehicle tick; null without cars. */
  private readonly carBodies: CarBodies | null;
  private readonly carPush: Push = { x: 0, y: 0, depth: 0 };
  /** True while carBodies holds the cars where they are (false after a restore). */
  private carBodiesFresh = false;
  private readonly carHit: Hit = { nx: 0, ny: 0 };
  private readonly sideNeed = new Float64Array(4);
  /** Walking routes through car parks per (lot, stall, door, body radius), and the stall footprints per lot (caches, looked up by key only). */
  private readonly carPaths = new Map<string, Float64Array>();
  private readonly lotRoutes = new Map<string, Float64Array>();
  private readonly lotBoxes: (Float64Array | undefined)[] = [];
  // Personal space (crowd.ts): per-tick scratch, rebuilt every tick (nothing here goes into checkpoints).
  private readonly hash: SpatialHash;
  /** 1 if the agent takes part in personal space this tick. */
  private readonly collides: Uint8Array;
  private readonly rank: Uint8Array;
  /** Position at the start of the movement step, and the length of the step the agent tried to walk. */
  private readonly startX: Float64Array;
  private readonly startY: Float64Array;
  private readonly want: Float64Array;
  /** Correction passes: who is looked at in this pass, and who was moved in it. */
  private readonly dirty: Uint8Array;
  private readonly movedNow: Uint8Array;
  /** Arrivals of this tick (placeArrival): the first SPAWN_CHECK spots, each source's place in its spiral, the result. */
  private readonly spawnedX = new Float64Array(SPAWN_CHECK);
  private readonly spawnedY = new Float64Array(SPAWN_CHECK);
  private spawnedCount = 0;
  private spawnHashed = false;
  private readonly spawnRing: Int32Array;
  private spotX = 0;
  private spotY = 0;
  /** Direction of the field at the agent, from queuedBehind(). */
  private dirX = 0;
  private dirY = 0;
  /** Scratch of steer(): the most urgent neighbours' times to collision and ids. */
  private readonly topT = new Float64Array(TTC_COUNT);
  private readonly topJ = new Int32Array(TTC_COUNT);
  /** Output of steer(). */
  private steerX = 0;
  private steerY = 0;
  // Realistic behaviour (behaviour.ts, D-081). Static parts are rebuilt by the constructor; the
  // dynamic state is in the AgentStore (checkpointed); the rest is per-tick scratch or a cache of
  // pure functions (meander knots), so nothing here goes into checkpoints.
  private readonly beh: BehaviourSettings;
  private readonly demographics: Demographics;
  /** Number of members of each group, by leader id (0 for everyone else). */
  private readonly groupSize: Uint8Array;
  /** Per leader of a split (meet-up) group: its first late member; −1 if the group is not split. */
  private readonly lateFirst: Int32Array;
  /** Points of interest before the entry lanes: centres (local) and their flow fields. */
  private readonly poiX: Float64Array;
  private readonly poiY: Float64Array;
  private readonly poiFields: FlowField[];
  /** Burst door each person gets off through (−1: not from a burst), and each source's door positions (null: no burst there). */
  private readonly burstDoor: Int8Array;
  private readonly doors: (Float64Array | null)[];
  private readonly doorSlots: number;
  /** Meander knots cache: period index and the knots at its start and end. */
  private readonly meanderK: Float64Array;
  private readonly meanderA: Float64Array;
  private readonly meanderB: Float64Array;
  /** Per tick: a follower's lag behind its leader along their shared field (NaN: not walking together), a leader's largest follower lag. */
  private readonly lag: Float64Array;
  private readonly behind: Float64Array;
  /** Per tick: the person right in front of each queued person in its FIFO (or in service), −1 if none; people standing in each line. */
  private readonly aheadOf: Int32Array;
  private readonly readyInLine: Int32Array;
  private gaveUp = 0;
  private gateSwitches = 0;
  /** Level of service (D-083 R6): cell-seconds at each walkway level A-F, and each density cell's seconds at E or F. */
  private readonly losSeconds = new Float64Array(6);
  private readonly losBad: Float64Array;
  /** The most people waiting outside the lanes at one sample, and when (engine time, NaN if never). */
  private waitingOutsideMax = 0;
  private waitingOutsideAt = NaN;
  /** Formation place of each follower this tick (forward, right; m) and scratch for formationSlot(). */
  private readonly slotF: Float64Array;
  private readonly slotL: Float64Array;
  private readonly slotOut = new Float64Array(2);
  /** Children in each group, by leader id. */
  private readonly groupKids: Uint8Array;
  /** Sideways offset (m) and pull towards the leader for the next follow() of a walker; reset by it. */
  private lateral = 0;
  private pullX = 0;
  private pullY = 0;
  /** Scratch for decide(): perceived committed count per lane of the set, −1 if not visible. */
  private readonly perceived: number[] = [];

  constructor(venue: Venue, scenario: Scenario, options: RunOptions = {}) {
    // Precedence: the scenario's parameters, then options.defaults, then RUN_DEFAULTS.
    const d = { ...RUN_DEFAULTS, ...(options.defaults ?? {}), ...definedOnly(scenario.parameters ?? {}) };
    const params = scenario.parameters ?? {};
    const freeSpeed = params.freeWalkingSpeed ?? RUN_DEFAULTS.freeWalkingSpeed;
    this.nearestShare = params.nearestLaneShare ?? RUN_DEFAULTS.nearestLaneShare;
    const speedDensity = venue.parameters?.speedDensity ?? RUN_DEFAULTS.speedDensity;
    const manualLaneServiceTime = d.manualLaneServiceTime;
    const groupSizes = [...d.groupSizes];
    const bagPolicy = params.bagPolicy ?? null;
    this.decisionDistance = d.decisionDistance;
    this.logitScale = d.logitScale;
    this.jockeyThreshold = d.jockeyThreshold;
    this.watchdog = d.watchdogMinutes * 60;
    this.beh = { ...RUN_DEFAULTS.behaviour, ...(options.defaults?.behaviour ?? {}) };
    const beh = this.beh;
    this.sampleTicks = Math.round(RUN_DEFAULTS.queueSampleInterval / TICK_SECONDS);
    this.seed = toSeed(scenario.seed);

    const cardShare = params.cardShare ?? VEHICLE_DEFAULTS.cardShare;
    this.model = buildVenueModel(venue, scenario, {
      slotSpacing: d.slotSpacing,
      manualServiceTime: manualLaneServiceTime,
      screeningServiceTime: bagPolicy === null ? null : BAG_POLICY_SERVICE_TIME[bagPolicy],
      payStationServiceTime: defaultPayStationServiceTime(cardShare),
    });
    const model = this.model;

    // --- Arrivals: every agent is created now, with its personal draws (D-003). ---
    const curvePoints = resolveArrivalPoints(scenario.arrivals, scenario.timeline);
    const curve = new PiecewiseLinearCurve(curvePoints);
    const bursts = (scenario.timedEvents ?? []).filter((e) => e.kind === "busBurst");
    let burstTotal = 0;
    for (const b of bursts) if (b.kind === "busBurst") burstTotal += Math.max(0, Math.floor(b.count));
    const attendance = Math.max(0, Math.floor(scenario.attendance));
    const n = attendance + burstTotal;
    this.agentCount = n;
    const agents = new AgentStore(n);
    this.agents = agents;
    const speedSampler = makeSampler(freeSpeed, this.seed, RandomStream.FreeSpeed);
    const sourceIndex: Record<string, number> = {};
    venue.sources.forEach((s, i) => (sourceIndex[s.id] = i));
    // Cars (review A4): people 0 .. carPeople − 1, one car per run of consecutive ids, sized by the
    // occupancy distribution (drawn by the car's first occupant). Only on a venue that has roads,
    // a vehicle source and a parking lot; otherwise carShare is ignored and everyone walks.
    const vehicleVenue = (venue.parkingLots ?? []).length > 0 && (venue.roads ?? []).length > 0 && (venue.vehicleSources ?? []).some((s) => s.share > 0);
    const carShare = vehicleVenue ? Math.min(1, Math.max(0, scenario.carShare)) : 0;
    const carPeople = Math.min(attendance, Math.round(carShare * attendance));
    this.carPeople = carPeople;
    const occupancy = [...(params.occupancy ?? VEHICLE_DEFAULTS.occupancy)];
    const carFirst: number[] = [];
    const carSize: number[] = [];
    {
      let total = 0;
      for (const w of occupancy) total += w;
      let i = 0;
      while (i < carPeople) {
        const size = occupancy.length > 1 && total > 0 ? 1 + sampleCategorical(uniform(this.seed, RandomStream.CarOccupancy, i, 0), occupancy) : 1;
        const end = Math.min(carPeople, i + size);
        for (let j = i; j < end; j++) {
          agents.group[j] = i;
          agents.car[j] = carFirst.length;
        }
        carFirst.push(i);
        carSize.push(end - i);
        i = end;
      }
    }
    this.carFirst = Int32Array.from(carFirst);
    this.carSize = Uint8Array.from(carSize);
    const carArrival = new Float64Array(carFirst.length);
    // Groups (review E3): consecutive ids, within the attendance and within each bus burst.
    formGroups(agents.group, carPeople, attendance, groupSizes, this.seed);
    let earliest = Infinity;
    for (let c = 0; c < carFirst.length; c++) {
      carArrival[c] = curve.sample(uniform(this.seed, RandomStream.ArrivalTime, carFirst[c] as number, 0));
      if ((carArrival[c] as number) < earliest) earliest = carArrival[c] as number;
    }
    for (let i = 0; i < n; i++) {
      const leader = agents.group[i] as number;
      if (i < carPeople) {
        // In a car: they arrive when they get out of it (A4).
        agents.arrivalTime[i] = Infinity;
        agents.source[i] = -1;
      } else if (i < attendance) {
        if (leader === i) {
          agents.arrivalTime[i] = curve.sample(uniform(this.seed, RandomStream.ArrivalTime, i, 0));
          agents.source[i] = model.sourceShares.length > 0 ? sampleCategorical(uniform(this.seed, RandomStream.SourceChoice, i, 0), model.sourceShares) : -1;
        } else {
          // A group arrives together, at its leader's source.
          agents.arrivalTime[i] = agents.arrivalTime[leader] as number;
          agents.source[i] = agents.source[leader] as number;
        }
      }
      agents.freeSpeed[i] = speedSampler(i, 0);
      agents.offsetX[i] = (2 * uniform(this.seed, RandomStream.PathOffset, i, 0) - 1) * PATH_OFFSET;
      agents.offsetY[i] = (2 * uniform(this.seed, RandomStream.PathOffset, i, 1) - 1) * PATH_OFFSET;
    }
    // Realistic behaviour (behaviour.ts): bursts get off over an unloading window through doors.
    this.burstDoor = new Int8Array(n).fill(-1);
    const doorCount = Math.max(1, Math.min(100, Math.floor(beh.burstDoors)));
    this.doorSlots = doorCount + 1;
    let next = attendance;
    for (const b of bursts) {
      if (b.kind !== "busBurst") continue;
      const src = sourceIndex[b.sourceId] ?? -1;
      const count = Math.max(0, Math.floor(b.count));
      formGroups(agents.group, next, next + count, groupSizes, this.seed);
      const unload = Math.min(beh.burstUnload[1], Math.max(beh.burstUnload[0], count / (doorCount * beh.doorRate)));
      for (let k = 0; k < count; k++, next++) {
        const leader = agents.group[next] as number;
        if (leader === next) {
          // Groups get off one after another, evenly over the window (jittered within their share).
          agents.arrivalTime[next] = b.at + (unload * (k + uniform(this.seed, RandomStream.BurstUnload, next, 0))) / count;
          this.burstDoor[next] = Math.min(doorCount - 1, Math.floor(uniform(this.seed, RandomStream.BurstUnload, next, 1) * doorCount));
        } else {
          agents.arrivalTime[next] = agents.arrivalTime[leader] as number;
          this.burstDoor[next] = this.burstDoor[leader] as number;
        }
        agents.source[next] = src;
      }
    }
    // Group sizes, and meet-ups: some walking groups arrive split (behaviour.ts item 4).
    this.groupSize = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const leader = agents.group[i] as number;
      this.groupSize[leader] = (this.groupSize[leader] as number) + 1;
    }
    this.lateFirst = new Int32Array(n).fill(-1);
    for (let i = carPeople; i < attendance; i++) {
      const size = this.groupSize[i] as number;
      if (agents.group[i] !== i || size < 2 || beh.meetUpShare <= 0) continue;
      if (uniform(this.seed, RandomStream.MeetUp, i, 0) >= beh.meetUpShare) continue;
      const late = i + Math.max(1, Math.floor(size / 2));
      const delay = beh.meetDelay[0] + (beh.meetDelay[1] - beh.meetDelay[0]) * uniform(this.seed, RandomStream.MeetUp, i, 1);
      this.lateFirst[i] = late;
      for (let j = late; j < i + size; j++) agents.arrivalTime[j] = (agents.arrivalTime[i] as number) + delay;
    }
    // Person types and families (D-083 R1): drawn once per person; children only in families.
    const demo = { ...RUN_DEFAULTS.demographics, ...(options.defaults?.demographics ?? {}), ...definedOnly(params.demographics ?? {}) };
    this.demographics = demo;
    for (let i = 0; i < n; i++) {
      const leader = agents.group[i] as number;
      const size = this.groupSize[leader] as number;
      if (leader === i && size >= 3 && uniform(this.seed, RandomStream.PersonType, i, 1) < demo.familyShare) {
        // A family: the last one or two members are children (two only in groups of 4 or 5).
        const kids = size >= 4 && uniform(this.seed, RandomStream.PersonType, i, 2) < 0.5 ? 2 : 1;
        for (let j = i + size - kids; j < i + size; j++) agents.kind[j] = PersonKind.Child;
      }
      if (agents.kind[i] === PersonKind.Child) continue;
      // A family's leader is an adult; anyone else may be older, of reduced mobility or in a wheelchair.
      const u = uniform(this.seed, RandomStream.PersonType, i, 0);
      if (leader === i && size >= 3 && agents.kind[i + size - 1] === PersonKind.Child) continue;
      if (u < demo.wheelchair) agents.kind[i] = PersonKind.Wheelchair;
      else if (u < demo.wheelchair + demo.reducedMobility) agents.kind[i] = PersonKind.ReducedMobility;
      else if (u < demo.wheelchair + demo.reducedMobility + demo.older) agents.kind[i] = PersonKind.Older;
    }
    for (let i = 0; i < n; i++) {
      const kind = agents.kind[i] as number;
      agents.radius[i] = KIND_RADIUS[kind] as number;
      agents.freeSpeed[i] = (agents.freeSpeed[i] as number) * (KIND_SPEED[kind] as number);
    }
    // Pace, one per group (behaviour.ts item 1): hurried more likely for latecomers. It scales the free-speed draw.
    {
      const start = scenario.timeline.eventStart;
      for (let i = 0; i < n; i++) {
        const leader = agents.group[i] as number;
        if (leader === i) {
          const car = agents.car[i] as number;
          const t = car >= 0 ? (carArrival[car] as number) : (agents.arrivalTime[i] as number);
          const late = start === null || beh.lateWindow <= 0 ? 0 : Math.min(1, Math.max(0, (t - (start - beh.lateWindow)) / beh.lateWindow));
          const pHurried = beh.hurriedShare + (beh.lateHurriedShare - beh.hurriedShare) * late;
          const pRelaxed = beh.relaxedShare * (1 - late);
          const u = uniform(this.seed, RandomStream.Pace, i, 0);
          agents.pace[i] = u < pHurried ? Pace.Hurried : u < pHurried + pRelaxed ? Pace.Relaxed : Pace.Normal;
        } else agents.pace[i] = agents.pace[leader] as number;
        const p = agents.pace[i] as number;
        // Older people, people of reduced mobility and wheelchair users are never hurried (D-083 R1).
        const canHurry = (agents.kind[i] as number) <= PersonKind.Child;
        const f = p === Pace.Hurried ? (canHurry ? beh.hurriedSpeedFactor : 1) : p === Pace.Relaxed ? beh.relaxedSpeedFactor : 1;
        if (f !== 1) agents.freeSpeed[i] = Math.min(beh.maxSpeed, (agents.freeSpeed[i] as number) * f);
      }
    }
    // A group walks at the pace of its slowest member.
    for (let i = n - 1; i >= 0; i--) {
      const leader = agents.group[i] as number;
      if ((agents.freeSpeed[i] as number) < (agents.freeSpeed[leader] as number)) agents.freeSpeed[leader] = agents.freeSpeed[i] as number;
    }
    // Larger groups walk slower (D-083 R3, after Moussaïd et al. 2010): × (1 − groupSlowdown·(size − 1)).
    // Backwards, so every member still reads its leader's speed before the leader's own is scaled.
    for (let i = n - 1; i >= 0; i--) {
      const leader = agents.group[i] as number;
      const size = this.groupSize[leader] as number;
      agents.freeSpeed[i] = (agents.freeSpeed[leader] as number) * (size > 1 ? Math.max(0.5, 1 - demo.groupSlowdown * (size - 1)) : 1);
    }
    this.active = new Int32Array(n);
    this.hash = new SpatialHash(model.frame.width, model.frame.height, n);
    this.collides = new Uint8Array(n);
    this.rank = new Uint8Array(n);
    this.startX = new Float64Array(n);
    this.startY = new Float64Array(n);
    this.want = new Float64Array(n);
    this.dirty = new Uint8Array(n);
    this.spawnRing = new Int32Array(venue.sources.length * this.doorSlots);
    this.movedNow = new Uint8Array(n);
    this.meanderK = new Float64Array(n).fill(NaN);
    this.meanderA = new Float64Array(n);
    this.meanderB = new Float64Array(n);
    this.lag = new Float64Array(n).fill(NaN);
    this.slotF = new Float64Array(n);
    this.aheadOf = new Int32Array(n).fill(-1);
    this.slotL = new Float64Array(n);
    this.groupKids = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (agents.kind[i] === PersonKind.Child) this.groupKids[agents.group[i] as number] = (this.groupKids[agents.group[i] as number] as number) + 1;
    this.behind = new Float64Array(n);
    this.groupLane = new Int32Array(2 * n).fill(-1);
    this.groupLaneSet = new Int32Array(2 * n).fill(-1);
    for (let i = 0; i < n; i++) if ((agents.arrivalTime[i] as number) < earliest) earliest = agents.arrivalTime[i] as number;
    for (const e of scenario.timedEvents ?? []) if (e.at < earliest) earliest = e.at;

    // --- Clock ---
    const tl = scenario.timeline;
    this.timeOffset = earliest < tl.gatesOpen ? Math.floor(earliest / 60) * 60 - 60 : tl.gatesOpen;
    for (let i = 0; i < n; i++) agents.arrivalTime[i] = (agents.arrivalTime[i] as number) - this.timeOffset;
    for (let c = 0; c < carArrival.length; c++) carArrival[c] = (carArrival[c] as number) - this.timeOffset;
    this.horizon = tl.horizon - this.timeOffset;
    this.gatesOpenAt = tl.gatesOpen - this.timeOffset;
    this.eventStartAt = tl.eventStart === null ? null : tl.eventStart - this.timeOffset;
    const shareInsideAt = params.shareInsideAt ?? (tl.eventStart === null ? tl.gatesOpen + 3600 : tl.eventStart - RUN_DEFAULTS.shareInsideLead);

    // Arrival order: by (time, id). People in cars are not in it: they arrive when they get out.
    const order = Array.from({ length: n - carPeople }, (_, i) => i + carPeople);
    order.sort((a, b) => (agents.arrivalTime[a] as number) - (agents.arrivalTime[b] as number) || a - b);
    this.order = Int32Array.from(order);
    this.counts[AgentState.Pending] = n;

    // --- Departures (spec 4.4): one draw per group (a car's occupants are one group). ---
    this.departuresOn = scenario.departures !== undefined;
    this.eventEndAt = tl.eventEnd - this.timeOffset;
    let departureCurve: { t: number; weight: number }[] | null = null;
    if (scenario.departures !== undefined) {
      const dc = new PiecewiseLinearCurve(resolveDeparturePoints(scenario.departures, tl));
      departureCurve = dc.points.map((p) => ({ t: p.t, weight: p.weight }));
      for (let i = 0; i < n; i++) {
        const leader = agents.group[i] as number;
        agents.departTime[i] = leader === i ? dc.sample(uniform(this.seed, RandomStream.DepartureTime, i, 0)) - this.timeOffset : (agents.departTime[leader] as number);
      }
      const dep = Array.from({ length: n }, (_, i) => i);
      dep.sort((a, b) => (agents.departTime[a] as number) - (agents.departTime[b] as number) || a - b);
      this.depOrder = Int32Array.from(dep);
    } else this.depOrder = new Int32Array(0);

    // --- Lanes and events ---
    const handlers = new Map<number, EventHandler<number>>([
      [EventKind.ServiceComplete, (event) => this.bank.handleServiceComplete(event)],
      [
        EventKind.Timed,
        (event) => {
          this.pendingActions--;
          (this.actions[event.payload] as TimedAction)();
        },
      ],
    ]);
    const densityGrid = new DensityGrid(model.grid, RUN_DEFAULTS.densitySigma, speedDensity.gamma, speedDensity.rhoMax);
    this.densityGrid = densityGrid;
    this.sim = new Simulation<number>(handlers, [
      { name: "arrivals", update: () => this.arrivals() },
      { name: "lane assignment", update: () => this.assignLanes() },
      { name: "movement", update: () => this.move() },
      { name: "vehicles", update: () => this.moveVehicles() },
      { name: "density", update: () => this.updateDensity() },
      { name: "metric sampling", update: () => this.sample() },
    ]);
    this.elementSamplers = model.elements.map((el) => makeSampler(el.serviceTime, this.seed, el.kind === "screening" ? RandomStream.ScreeningTime : el.kind === "payStation" ? RandomStream.PayTime : RandomStream.ScanTime));
    this.retrySamplers = model.elements.map((el) => (el.retryTime ? makeSampler(el.retryTime, this.seed, RandomStream.ScanRetryTime) : null));
    this.manualSampler = makeSampler(manualLaneServiceTime, this.seed, RandomStream.ManualServiceTime);

    // --- Cars (vehicles.ts): barrier lanes come after the pedestrian lanes in the one bank. ---
    this.pedLaneCount = model.lanes.length;
    const carLength = params.carLength ?? VEHICLE_DEFAULTS.carLength;
    const carGap = params.carGap ?? VEHICLE_DEFAULTS.carGap;
    const carExitDelay = params.carExitDelay ?? VEHICLE_DEFAULTS.carExitDelay;
    const carBoardDelay = params.carBoardDelay ?? VEHICLE_DEFAULTS.carBoardDelay;
    const aisleSpeed = params.aisleSpeed ?? VEHICLE_DEFAULTS.aisleSpeed;
    const parkManoeuvre = params.parkManoeuvre ?? VEHICLE_DEFAULTS.parkManoeuvre;
    this.world =
      carFirst.length > 0
        ? new VehicleWorld(
            venue,
            scenario,
            model.frame,
            { first: this.carFirst, size: this.carSize, arrival: carArrival, kind: agents.kind },
            {
              seed: this.seed,
              carLength,
              carGap,
              exitDelay: carExitDelay,
              boardDelay: carBoardDelay,
              aisleSpeed: aisleSpeed / 3.6,
              approach: VEHICLE_DEFAULTS.barrierApproach,
              manoeuvre: parkManoeuvre,
              cardShare,
              departuresFrom: this.departuresOn ? this.eventEndAt : Infinity,
              tickSeconds: TICK_SECONDS,
              sampleTicks: this.sampleTicks,
              binSeconds: RUN_DEFAULTS.throughputBin,
              laneBase: model.lanes.length,
              payElements: model.payElements,
            },
          )
        : null;
    const world = this.world;
    this.vehicleCount = world?.carCount ?? 0;
    this.vehicleLayout = world?.layout ?? null;
    this.crossingWait = world !== null && world.crossings.length > 0;
    this.carBodies = world === null ? null : new CarBodies(world.carCount, carLength, { first: CarPhase.ToEntry, last: CarPhase.ToSink, parked: CarPhase.Parked });
    const pedLanes = model.lanes.length;
    this.bank = new LaneBank(
      this.sim,
      {
        serviceTime: (agent, lane) => (lane >= pedLanes ? (world as VehicleWorld).serviceTime(agent, lane) : this.serviceTime(agent, lane)),
        outcome: (agent, lane, attempt) => (lane >= pedLanes ? (world as VehicleWorld).outcome(agent, lane, attempt) : this.outcome(agent, lane, attempt)),
        onServiceStart: (agent, lane, time) => {
          if (lane < pedLanes) this.onServiceStart(agent, lane, time);
          else (world as VehicleWorld).onServiceStart(agent, lane, time);
        },
        onLeave: (agent, lane, time, served) => (lane >= pedLanes ? (world as VehicleWorld).onLeave(agent, lane, time) : this.onLeave(agent, lane, time, served)),
      },
      model.lanes.length + (world?.barrierLaneCount ?? 0),
      { binSeconds: RUN_DEFAULTS.throughputBin, splitAt: this.eventStartAt ?? Infinity },
    );
    if (world !== null) {
      world.attach(this.bank, {
        release: (car) => this.releaseCar(car),
        turnedAway: (car) => this.carTurnedAway(car),
        departed: (car) => this.carDeparted(car),
      });
    }
    // Walking exits on the grid, and the departure flow fields.
    const lots = venue.parkingLots ?? [];
    this.lotWalkX = new Float64Array(lots.length);
    this.lotWalkY = new Float64Array(lots.length);
    lots.forEach((l, li) => {
      const p = toLocal(model.frame, l.walkingExit);
      const cell = model.grid.isWalkableAt(p.x, p.y) ? model.grid.cellAt(p.x, p.y) : model.grid.nearestWalkable(p.x, p.y);
      this.lotWalkX[li] = cell >= 0 && !model.grid.isWalkableAt(p.x, p.y) ? model.grid.centreX(cell) : p.x;
      this.lotWalkY[li] = cell >= 0 && !model.grid.isWalkableAt(p.x, p.y) ? model.grid.centreY(cell) : p.y;
    });
    this.homeFields = venue.sources.map((_, si) => (this.departuresOn ? buildFlowField(model.grid, [model.grid.cellAt(model.sourceX[si] as number, model.sourceY[si] as number)]) : null));
    this.lotFields = lots.map((_, li) => (this.departuresOn && world !== null ? buildFlowField(model.grid, [model.grid.cellAt(this.lotWalkX[li] as number, this.lotWalkY[li] as number)]) : null));
    // Points of interest before the entry lanes and the doors of burst stops (behaviour.ts items 2, 6).
    const grid = model.grid;
    const entryField = model.hasEntryLanes ? (model.stageSets[0] as { field: FlowField }).field : null;
    let poiCells: number[] = [];
    if (entryField !== null && (beh.detourShare.some((v) => v > 0) || beh.meetUpShare > 0)) {
      const sourceCells = venue.sources.map((_, si) => grid.cellAt(model.sourceX[si] as number, model.sourceY[si] as number));
      poiCells = choosePointsOfInterest(grid, entryField, sourceCells, this.decisionDistance, beh);
    }
    this.poiX = Float64Array.from(poiCells, (c) => grid.centreX(c));
    this.poiY = Float64Array.from(poiCells, (c) => grid.centreY(c));
    this.poiFields = poiCells.map((c) => buildFlowField(grid, [c]));
    const burstAt = new Uint8Array(venue.sources.length);
    for (const b of bursts) if (b.kind === "busBurst" && sourceIndex[b.sourceId] !== undefined) burstAt[sourceIndex[b.sourceId] as number] = 1;
    this.doors = venue.sources.map((_, si) =>
      burstAt[si] === 1 ? doorPositions(grid, entryField ?? model.destinationField, model.sourceX[si] as number, model.sourceY[si] as number, doorCount, beh.burstDoorSpacing) : null,
    );
    this.laneFailed = new Uint8Array(model.lanes.length);
    this.readyInLine = new Int32Array(model.lanes.length);
    // Patience, one per group (D-083 R4): lognormal, median PATIENCE_MEDIAN.
    for (let i = 0; i < n; i++) {
      const leader = agents.group[i] as number;
      agents.patience[i] = leader === i ? PATIENCE_MEDIAN * exp(PATIENCE_SIGMA * normalInverseCdf(uniform(this.seed, RandomStream.Patience, i, 0))) : (agents.patience[leader] as number);
    }
    this.queueSeries = model.lanes.map(() => []);
    this.throughput = model.lanes.map(() => []);
    this.queueWaits = model.lanes.map(() => []);
    this.demand = model.elements.map(() => []);

    // Gates closed until gatesOpen: lanes take commitments but serve nobody.
    this.gatesAreOpen = this.gatesOpenAt <= 0;
    if (!this.gatesAreOpen) {
      for (let l = 0; l < model.lanes.length; l++) this.bank.fail(l);
      this.addAction(this.gatesOpenAt, () => {
        this.gatesAreOpen = true;
        for (let l = 0; l < model.lanes.length; l++) if (this.laneFailed[l] === 0) this.bank.reopen(l);
      });
    }
    for (const e of scenario.timedEvents ?? []) {
      if (e.kind === "busBurst") continue;
      if (e.kind === "lotClose") {
        const li = (venue.parkingLots ?? []).findIndex((l) => l.id === e.lotId);
        if (li >= 0 && this.world !== null) this.addAction(e.at - this.timeOffset, () => (this.world as VehicleWorld).closeLot(li, this.sim.now));
        continue;
      }
      const el = model.elements.find((x) => x.id === e.groupId);
      if (el === undefined || e.laneIndex < 0 || e.laneIndex >= el.laneCount) continue;
      const lane = el.laneIds[e.laneIndex] as number;
      const at = e.at - this.timeOffset;
      if (e.kind === "laneFail") this.addAction(at, () => this.failLane(lane));
      else this.addAction(at, () => this.reopenLane(lane));
    }

    // --- Static outputs ---
    const ox = model.frame.originX;
    const oy = model.frame.originY;
    this.lanes = model.lanes.map((l) => {
      const el = model.elements[l.element] as LaneElement;
      return {
        laneId: l.id,
        elementId: el.id,
        elementKind: el.kind,
        laneIndex: l.laneIndex,
        manual: l.manual,
        service: { x: l.serviceX + ox, y: l.serviceY + oy },
        exit: { x: l.exitX + ox, y: l.exitY + oy },
        queueHead: { x: (l.slotX[0] as number) + ox, y: (l.slotY[0] as number) + oy },
        queueTail: { x: (l.slotX[l.capacity - 1] as number) + ox, y: (l.slotY[l.capacity - 1] as number) + oy },
        capacity: l.capacity,
      };
    });
    this.density = { data: densityGrid.density, cols: densityGrid.cols, rows: densityGrid.rows, cellSize: densityGrid.cellSize, originX: ox, originY: oy };
    this.densitySum = new Float64Array(densityGrid.density.length);
    this.losBad = new Float64Array(densityGrid.density.length);
    this.densityMax = new Float64Array(densityGrid.density.length);
    this.parameters = {
      seed: this.seed,
      attendance,
      timeOffset: this.timeOffset,
      horizon: tl.horizon,
      gatesOpen: tl.gatesOpen,
      eventStart: tl.eventStart,
      freeWalkingSpeed: freeSpeed,
      nearestLaneShare: this.nearestShare,
      speedDensity: { gamma: speedDensity.gamma, rhoMax: speedDensity.rhoMax },
      decisionDistance: d.decisionDistance,
      logitScale: d.logitScale,
      slotSpacing: d.slotSpacing,
      jockeyThreshold: d.jockeyThreshold,
      manualLaneServiceTime,
      densitySigma: RUN_DEFAULTS.densitySigma,
      watchdogMinutes: d.watchdogMinutes,
      queueSampleInterval: RUN_DEFAULTS.queueSampleInterval,
      throughputBin: RUN_DEFAULTS.throughputBin,
      shareInsideAt,
      groupSizes,
      bagPolicy,
      behaviour: { ...beh } as unknown as Record<string, number | number[]>,
      demographics: { ...demo },
      arrivalCurve: curve.points.map((p) => ({ t: p.t, weight: p.weight })),
      elements: model.elements.map((el) => ({
        id: el.id,
        kind: el.kind,
        laneCount: el.laneCount,
        queueLength: el.queueLength,
        serviceTime: el.serviceTime,
        scanFailureRate: el.scanFailureRate,
        retryTime: el.retryTime,
        meanBusyTime: el.meanService,
      })),
      departureCurve,
      vehicles:
        world === null
          ? null
          : {
              carShare,
              carPeople,
              occupancy,
              cardShare,
              carLength,
              carGap,
              carExitDelay,
              carBoardDelay,
              aisleSpeed,
              barrierApproach: VEHICLE_DEFAULTS.barrierApproach,
              parkManoeuvre,
              driverPersonas: { ...world.personaShares },
              barriers: world.groups.map((g) => ({
                id: g.id,
                kind: g.kind,
                lotId: g.lot >= 0 ? (world.lots[g.lot] as { id: string }).id : null,
                laneCount: g.laneCount,
                serviceType: g.serviceType,
                serviceTime: g.serviceTime,
                misreadRate: g.misreadRate,
                fallbackTime: g.fallbackTime,
                meanBusyTime: g.meanBusy,
              })),
              lots: world.lots.map((l) => ({ id: l.id, stalls: l.stallCount, stallChoice: l.stallChoice, overflow: l.overflowRule, paymentMode: l.paymentMode, payStationId: l.payStationId })),
            },
    };
    this.debug = { model, agents, bank: this.bank, laneFailed: this.laneFailed, vehicles: world };
    if (n === 0) {
      this.isDone = true;
      this.isDrained = true;
    }
  }

  // --- Public API ---

  get time(): number {
    return this.sim.now;
  }
  get done(): boolean {
    return this.isDone;
  }
  get drained(): boolean {
    return this.isDrained;
  }
  get deadlock(): boolean {
    return this.isDeadlock;
  }

  toScenarioTime(engineTime: number): number {
    return engineTime + this.timeOffset;
  }
  toEngineTime(scenarioTime: number): number {
    return scenarioTime - this.timeOffset;
  }

  step(): void {
    if (this.isDone) return;
    this.sim.step();
    const c = this.counts;
    // People are done when Inside (or Departed, if they leave) or TurnedAway; cars when Parked (or Departed) or TurnedAway.
    const finished = (this.departuresOn ? (c[AgentState.Departed] as number) : (c[AgentState.Inside] as number)) + (c[AgentState.TurnedAway] as number);
    const carsFinished = this.world === null ? 0 : this.world.finishedCount(this.departuresOn);
    if (finished === this.agentCount && carsFinished === this.vehicleCount) {
      this.isDone = true;
      this.isDrained = true;
    } else if (this.sim.now >= this.horizon) {
      this.isDone = true;
    } else {
      const active = (c[AgentState.Walking] as number) + (c[AgentState.Queuing] as number) + (c[AgentState.InService] as number) + (this.world === null ? 0 : this.world.activeCount());
      // Waiting for the gates to open, a scheduled timed event or departures still to come is not a deadlock.
      const waitingForTimeline = this.sim.now < this.gatesOpenAt || this.pendingActions > 0 || this.depPtr < this.depOrder.length;
      if (active > 0 && !waitingForTimeline && this.sim.now - this.lastProgress >= this.watchdog) {
        this.isDone = true;
        this.isDeadlock = true;
      }
    }
  }

  countsByState(): number[] {
    return Array.from(this.counts);
  }

  writeSnapshot(out: Float32Array): void {
    const n = this.agentCount;
    if (out.length < SNAPSHOT_FIELDS * n) throw new RangeError(`Snapshot buffer needs ${SNAPSHOT_FIELDS * n} floats, got ${out.length}`);
    const a = this.agents;
    const ox = this.model.frame.originX;
    const oy = this.model.frame.originY;
    for (let i = 0; i < n; i++) {
      out[i] = (a.x[i] as number) + ox;
      out[n + i] = (a.y[i] as number) + oy;
      out[2 * n + i] = a.vx[i] as number;
      out[3 * n + i] = a.vy[i] as number;
      const st = a.state[i] as number;
      out[4 * n + i] = st;
      out[5 * n + i] = st === AgentState.Walking || st === AgentState.Queuing || st === AgentState.InService ? (a.activity[i] as number) : Activity.None;
      out[6 * n + i] = a.pace[i] as number;
      out[7 * n + i] = a.kind[i] as number;
      out[8 * n + i] = diamondAngle(a.headX[i] as number, a.headY[i] as number);
    }
  }

  carCountsByState(): number[] {
    return this.world === null ? new Array<number>(AGENT_STATE_COUNT).fill(0) : Array.from(this.world.counts);
  }

  writeVehicleSnapshot(out: Float32Array): void {
    const n = this.vehicleCount;
    if (out.length < VEHICLE_SNAPSHOT_FIELDS * n) throw new RangeError(`Vehicle snapshot buffer needs ${VEHICLE_SNAPSHOT_FIELDS * n} floats, got ${out.length}`);
    this.world?.writeSnapshot(out, this.model.frame.originX, this.model.frame.originY);
  }

  barrierStates(): BarrierLaneLive[] {
    return this.world === null ? [] : this.world.barrierStates();
  }

  lotStates(): LotLive[] {
    return this.world === null ? [] : this.world.lotStates();
  }

  laneStates(): LaneLive[] {
    return this.model.lanes.map((l) => ({
      laneId: l.id,
      queueLength: this.bank.queueLength(l.id),
      inService: this.bank.inService(l.id) >= 0,
      open: this.bank.isOpen(l.id),
      failed: this.laneFailed[l.id] === 1,
    }));
  }

  // --- Time-line actions ---

  private addAction(at: number, action: TimedAction): void {
    const id = this.actions.length;
    this.actions.push(action);
    this.pendingActions++;
    this.sim.schedule(Math.max(0, at), EventKind.Timed, id, id);
  }

  private failLane(lane: number): void {
    if (this.laneFailed[lane] === 1) return;
    this.laneFailed[lane] = 1;
    const displaced = this.bank.fail(lane);
    for (const agent of displaced) this.reassign(agent, lane);
    this.lastProgress = this.sim.now;
  }

  private reopenLane(lane: number): void {
    if (this.laneFailed[lane] === 0) return;
    this.laneFailed[lane] = 0;
    if (this.gatesAreOpen) this.bank.reopen(lane);
    this.lastProgress = this.sim.now;
  }

  // --- State bookkeeping ---

  private setState(i: number, s: number): void {
    const old = this.agents.state[i] as number;
    if (old === s) return;
    this.counts[old] = (this.counts[old] as number) - 1;
    this.counts[s] = (this.counts[s] as number) + 1;
    this.agents.state[i] = s;
    this.lastProgress = this.sim.now;
    if (s === AgentState.Inside || s === AgentState.TurnedAway) this.activeStale = true;
  }

  /**
   * Rebuilds the active list (agents Walking, Queuing or InService, in id order): drops agents that
   * have finished and merges in the ids in `added`. The tick systems iterate this list instead of
   * every agent; it is always in id order, so the results are the same as a loop over all agents.
   */
  private refreshActive(added: number[]): void {
    if (added.length === 0 && !this.activeStale) return;
    const a = this.agents;
    added.sort((x, y) => x - y);
    const old = this.active.slice(0, this.activeCount);
    let n = 0;
    let j = 0;
    for (let k = 0; k <= old.length; k++) {
      const i = k < old.length ? (old[k] as number) : Infinity;
      while (j < added.length && (added[j] as number) < i) this.active[n++] = added[j++] as number;
      if (k === old.length) break;
      const st = a.state[i] as number;
      if (st === AgentState.Walking || st === AgentState.Queuing || st === AgentState.InService) this.active[n++] = i;
    }
    this.activeCount = n;
    this.activeStale = false;
  }

  private commit(i: number, lane: number): void {
    const a = this.agents;
    // Committed: no more detours, stops or waiting for anyone (behaviour.ts).
    a.haltUntil[i] = 0;
    a.poi[i] = -1;
    a.poiLeft[i] = 0;
    if (a.activity[i] === Activity.WaitingForSomeone || a.activity[i] === Activity.LookingAround) this.setActivity(i, Activity.None, this.sim.now + MIN_ACTIVITY_HOLD);
    if ((a.actUntil[i] as number) === Infinity) a.actUntil[i] = (a.actSince[i] as number) + MIN_ACTIVITY_HOLD;
    a.lane[i] = lane;
    a.mode[i] = Mode.ToLine;
    a.ready[i] = 0;
    a.lineJoin[i] = NaN;
    const geom = this.model.lanes[lane] as LaneGeometry;
    // The venue-wide wait (meanWait, p95Wait) is about getting in; a pay-station wait is only in its lane's metrics.
    if (Number.isNaN(a.waitStart[i] as number) && a.stage[i] !== Stage.Leaving) a.waitStart[i] = this.sim.now;
    const stage = (a.stage[i] as number) + 1;
    if (!geom.manual && a.demandCounted[i] !== stage) {
      // First commitment at this stage: one person of demand for the element.
      a.demandCounted[i] = stage;
      const bin = Math.floor(this.sim.now / DEMAND_BIN);
      const series = this.demand[geom.element] as number[];
      while (series.length <= bin) series.push(0);
      series[bin] = (series[bin] as number) + 1;
    }
    this.setState(i, AgentState.Queuing);
    this.bank.commit(lane, i, false);
    a.queuePos[i] = this.bank.queueLength(lane) - 1;
  }

  // --- Lane callbacks ---

  private serviceTime(agent: number, lane: number): number {
    const geom = this.model.lanes[lane] as LaneGeometry;
    if (geom.manual) return this.manualSampler(agent, 0);
    return (this.elementSamplers[geom.element] as Sampler)(agent, 0);
  }

  private outcome(agent: number, lane: number, attempt: number): { kind: "done" } | { kind: "retry"; extra: number } | { kind: "reject" } {
    const geom = this.model.lanes[lane] as LaneGeometry;
    const el = this.model.elements[geom.element] as LaneElement;
    if (geom.manual || el.kind !== "gate" || el.scanFailureRate <= 0) return { kind: "done" };
    if (uniform(this.seed, RandomStream.ScanFailure, agent, attempt) >= el.scanFailureRate) return { kind: "done" };
    if (attempt === 0) return { kind: "retry", extra: (this.retrySamplers[geom.element] as Sampler)(agent, 0) };
    return { kind: "reject" };
  }

  private onServiceStart(agent: number, lane: number, time: number): void {
    const a = this.agents;
    if (!Number.isNaN(a.waitStart[agent] as number)) a.totalWait[agent] = (a.totalWait[agent] as number) + (time - (a.waitStart[agent] as number));
    a.waitStart[agent] = NaN;
    const join = a.lineJoin[agent] as number;
    (this.queueWaits[lane] as number[]).push(Number.isNaN(join) ? 0 : time - join);
    a.lineJoin[agent] = NaN;
    const geom = this.model.lanes[lane] as LaneGeometry;
    if ((this.model.elements[geom.element] as LaneElement).kind === "gate" && Number.isNaN(a.gateStart[agent] as number)) a.gateStart[agent] = time;
    a.mode[agent] = Mode.Service;
    a.queuePos[agent] = -1;
    this.setActivity(agent, Activity.None, time + MIN_ACTIVITY_HOLD);
    this.setState(agent, AgentState.InService);
  }

  private onLeave(agent: number, lane: number, time: number, served: boolean): void {
    const a = this.agents;
    const geom = this.model.lanes[lane] as LaneGeometry;
    const el = this.model.elements[geom.element] as LaneElement;
    this.lastProgress = time;
    if (!served) {
      // Second scan failure: off to the gate group's manual lane, a new wait.
      a.waitStart[agent] = time;
      a.jockeyed[agent] = JOCKEY_MAX;
      this.commit(agent, el.manualLaneId);
      return;
    }
    const bin = Math.floor(time / RUN_DEFAULTS.throughputBin);
    const series = this.throughput[lane] as number[];
    while (series.length <= bin) series.push(0);
    series[bin] = (series[bin] as number) + 1;

    a.x[agent] = geom.exitX;
    a.y[agent] = geom.exitY;
    a.vx[agent] = 0;
    a.vy[agent] = 0;
    a.lane[agent] = -1;
    a.ready[agent] = 0;
    a.jockeyed[agent] = 0;
    if (el.kind === "screening") {
      a.stage[agent] = Stage.Gates;
      a.stageSet[agent] = el.nextStageSet;
      a.mode[agent] = Mode.Approach;
    } else if (el.kind === "payStation") {
      // Paid: on to the car.
      this.toLot(agent);
    } else {
      a.stage[agent] = Stage.Inside;
      a.mode[agent] = Mode.ToDestination;
      const toGo = this.model.destinationField.distanceAt(this.model.grid.cellAt(geom.exitX, geom.exitY));
      if (toGo === Infinity) {
        this.turnAway(agent);
        return;
      }
      // Through ahead of the rest of the group: walk a few metres on and wait for them (D-083 R3).
      if (this.othersBeforeGates(agent) && toGo > REGROUP_WALK) a.regroupAt[agent] = toGo - REGROUP_WALK;
    }
    this.setState(agent, AgentState.Walking);
  }

  // --- Tick systems ---

  /** 1. Pending agents whose arrival time has come appear at their source. */
  private arrivals(): void {
    const now = this.sim.now;
    const a = this.agents;
    const m = this.model;
    const added = this.arrived;
    added.length = 0;
    this.spawnedCount = 0;
    this.spawnHashed = false;
    this.spawnRing.fill(0);
    while (this.nextArrival < this.order.length) {
      const i = this.order[this.nextArrival] as number;
      if ((a.arrivalTime[i] as number) > now) break;
      this.nextArrival++;
      const src = a.source[i] as number;
      if (src < 0) {
        this.turnAway(i);
        continue;
      }
      // Off a bus or tram: at its door (behaviour.ts item 6); otherwise at the source.
      const door = this.burstDoor[i] as number;
      const doors = door >= 0 ? (this.doors[src] ?? null) : null;
      const cx = doors !== null ? (doors[2 * door] as number) : (m.sourceX[src] as number);
      const cy = doors !== null ? (doors[2 * door + 1] as number) : (m.sourceY[src] as number);
      let x = cx;
      let y = cy;
      const jx = x + (2 * uniform(this.seed, RandomStream.SpawnOffset, i, 0) - 1) * SPAWN_RADIUS;
      const jy = y + (2 * uniform(this.seed, RandomStream.SpawnOffset, i, 1) - 1) * SPAWN_RADIUS;
      if (m.grid.isWalkableAt(jx, jy)) {
        x = jx;
        y = jy;
      }
      // Nobody appears inside someone else (D-080): a crowd arriving at once (a full tram)
      // spreads out around its source (or door).
      this.placeArrival(src * this.doorSlots + (doors !== null ? door + 1 : 0), cx, cy, x, y);
      x = this.spotX;
      y = this.spotY;
      a.x[i] = x;
      a.y[i] = y;
      a.stage[i] = Stage.Entry;
      a.stageSet[i] = 0;
      a.mode[i] = Mode.Approach;
      if (!m.hasEntryLanes) {
        // A venue without gates (a stand-alone car park): straight to a destination.
        a.stage[i] = Stage.Inside;
        a.mode[i] = Mode.ToDestination;
        if (m.destinationField.distanceAt(m.grid.cellAt(x, y)) === Infinity) {
          this.turnAway(i);
          continue;
        }
      } else {
        const set = m.stageSets[0];
        if (set === undefined || set.field.distanceAt(m.grid.cellAt(x, y)) === Infinity) {
          this.turnAway(i);
          continue;
        }
      }
      this.setState(i, AgentState.Walking);
      this.startWalking(i);
      added.push(i);
    }
    // People getting out of their parked cars.
    if (this.world !== null) this.world.popReleases(now, (car) => this.releaseCar(car));
    // Departures due now: whoever is inside leaves; whoever is not yet inside leaves on arrival.
    if (this.departuresOn) {
      while (this.depPtr < this.depOrder.length) {
        const i = this.depOrder[this.depPtr] as number;
        if ((a.departTime[i] as number) > now) break;
        this.depPtr++;
        const st = a.state[i] as number;
        if (st === AgentState.Inside) this.startDeparture(i, added);
        else if (st !== AgentState.TurnedAway && st !== AgentState.Departed && st !== AgentState.Driving) a.departDue[i] = 1;
      }
    }
    this.refreshActive(added);
  }

  /**
   * Where an arrival appears (spotX, spotY): its own spot (x, y) if nobody stands within
   * PERSONAL_SPACE of it, otherwise the next free point of a square spiral around (sx, sy), its
   * source or bus door, with SPAWN_SPACING between points (walkable and connected to where it is
   * going; each spiral `ring` (source and door) continues within a tick). Falls back to (x, y).
   */
  private placeArrival(ring: number, sx: number, sy: number, x: number, y: number): void {
    const m = this.model;
    this.spotX = x;
    this.spotY = y;
    if (!this.spawnHashed) {
      // Who stands where now (built lazily, only in ticks with arrivals).
      this.markCollides();
      this.hash.build(this.active, this.activeCount, this.agents.x, this.agents.y, this.collides);
      this.spawnHashed = true;
    }
    if (this.spotFree(x, y)) {
      this.addSpawned(x, y);
      return;
    }
    const field = m.hasEntryLanes ? (m.stageSets[0] as { field: FlowField }).field : m.destinationField;
    const offsets = spiralOffsets();
    for (let k = this.spawnRing[ring] as number; k < offsets.length; k += 2) {
      const cx = sx + (offsets[k] as number) * SPAWN_SPACING;
      const cy = sy + (offsets[k + 1] as number) * SPAWN_SPACING;
      if (!m.grid.isWalkableAt(cx, cy) || field.distanceAt(m.grid.cellAt(cx, cy)) === Infinity || !this.spotFree(cx, cy)) continue;
      this.spawnRing[ring] = k + 2;
      this.spotX = cx;
      this.spotY = cy;
      this.addSpawned(cx, cy);
      return;
    }
    this.addSpawned(x, y);
  }

  private addSpawned(x: number, y: number): void {
    if (this.spawnedCount >= SPAWN_CHECK) return;
    this.spawnedX[this.spawnedCount] = x;
    this.spawnedY[this.spawnedCount] = y;
    this.spawnedCount++;
  }

  /** True if nobody (on the site, or arrived earlier this tick, see SPAWN_CHECK) stands within PERSONAL_SPACE of (x, y). */
  private spotFree(x: number, y: number): boolean {
    const a = this.agents;
    const h = this.hash;
    const c0 = h.col(x - PERSONAL_SPACE);
    const c1 = h.col(x + PERSONAL_SPACE);
    const r0 = h.row(y - PERSONAL_SPACE);
    const r1 = h.row(y + PERSONAL_SPACE);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * h.cols + c;
        const first = h.start[cell] as number;
        const end = first + (h.count[cell] as number);
        for (let p = first; p < end; p++) {
          const j = h.items[p] as number;
          const dx = (a.x[j] as number) - x;
          const dy = (a.y[j] as number) - y;
          if (dx * dx + dy * dy < PERSONAL_SPACE_2) return false;
        }
      }
    }
    for (let k = 0; k < this.spawnedCount; k++) {
      const dx = (this.spawnedX[k] as number) - x;
      const dy = (this.spawnedY[k] as number) - y;
      if (dx * dx + dy * dy < PERSONAL_SPACE_2) return false;
    }
    return true;
  }

  private turnAway(i: number): void {
    this.agents.mode[i] = Mode.Done;
    this.unreachable++;
    this.setState(i, AgentState.TurnedAway);
    const car = this.agents.car[i] as number;
    if (car >= 0 && this.world !== null) this.world.occupantLost(car);
  }

  // --- Cars and departures (Phase 3) ---

  /** A pedestrian (just out of a car, or arrived on foot) starts on the walking grid at its current position. */
  private enterOnFoot(i: number): void {
    const a = this.agents;
    const m = this.model;
    a.stage[i] = Stage.Entry;
    a.stageSet[i] = 0;
    const cell = m.grid.cellAt(a.x[i] as number, a.y[i] as number);
    if (m.hasEntryLanes) {
      a.mode[i] = Mode.Approach;
      if ((m.stageSets[0] as { field: FlowField }).field.distanceAt(cell) === Infinity) this.turnAway(i);
    } else {
      // A venue without gates (a stand-alone car park): straight to a destination.
      a.stage[i] = Stage.Inside;
      a.mode[i] = Mode.ToDestination;
      if (m.destinationField.distanceAt(cell) === Infinity) this.turnAway(i);
    }
    if (a.state[i] === AgentState.Walking) this.startWalking(i);
  }

  /** Hook: a car parked carExitDelay seconds ago; its occupants get out at the stall. */
  private releaseCar(car: number): void {
    const a = this.agents;
    const first = this.carFirst[car] as number;
    const now = this.sim.now;
    for (let i = first; i < first + (this.carSize[car] as number); i++) {
      if (a.state[i] !== AgentState.Pending) continue;
      // Out of the car by their door, beside it (carPath).
      const path = this.carPath(i);
      a.x[i] = path[0] as number;
      a.y[i] = path[1] as number;
      a.vx[i] = 0;
      a.vy[i] = 0;
      // Along the aisles to the walking exit (behaviour.ts item 7).
      a.mode[i] = Mode.ExitCar;
      a.waypoint[i] = 1;
      this.waypointTarget(i);
      a.activity[i] = Activity.None;
      a.actSince[i] = now;
      a.actUntil[i] = now + MIN_ACTIVITY_HOLD;
      a.stage[i] = Stage.Entry;
      a.arrivalTime[i] = now;
      this.released.push(i);
      this.arrived.push(i);
      this.setState(i, AgentState.Walking);
    }
  }

  /** Hook: a car was turned away; its occupants never arrive. */
  private carTurnedAway(car: number): void {
    const a = this.agents;
    const first = this.carFirst[car] as number;
    for (let i = first; i < first + (this.carSize[car] as number); i++) {
      if (a.state[i] !== AgentState.Pending) continue;
      a.mode[i] = Mode.Done;
      this.carTurnedAwayPeople++;
      this.setState(i, AgentState.TurnedAway);
    }
  }

  /** Hook: a car drove off the network with its occupants aboard. */
  private carDeparted(car: number): void {
    const a = this.agents;
    const first = this.carFirst[car] as number;
    for (let i = first; i < first + (this.carSize[car] as number); i++) {
      if (a.state[i] !== AgentState.Driving) continue;
      this.departed(i);
    }
  }

  private departed(i: number): void {
    const now = this.sim.now;
    this.agents.mode[i] = Mode.Done;
    if (Number.isNaN(this.firstDepartureAt)) this.firstDepartureAt = now;
    this.lastDepartureAt = now;
    this.setState(i, AgentState.Departed);
  }

  /**
   * Person i leaves (spec 4.4): on foot back to their source; by car to the lot's walking exit and
   * the car, the driver (the car's first occupant) via the pay station if the lot has one and pays there.
   * `added` collects agents that become active (null if i is already active).
   */
  private startDeparture(i: number, added: number[] | null): void {
    const a = this.agents;
    const m = this.model;
    a.departDue[i] = 0;
    a.stage[i] = Stage.Leaving;
    a.lane[i] = -1;
    const cell = m.grid.cellAt(a.x[i] as number, a.y[i] as number);
    const car = a.car[i] as number;
    if (car < 0) {
      const src = a.source[i] as number;
      const field = src >= 0 ? this.homeFields[src] : null;
      if (field === null || field === undefined || field.distanceAt(cell) === Infinity) {
        // Nowhere to walk back to on the grid: they leave from where they are.
        this.departed(i);
        return;
      }
      a.mode[i] = Mode.ToHome;
    } else {
      const world = this.world as VehicleWorld;
      const lot = world.lots[world.lotOfCar(car)];
      const el = lot !== undefined && lot.paymentMode === "payStation" ? lot.payElement : -1;
      const paySet = el >= 0 ? (m.elements[el] as LaneElement).paySet : -1;
      const payField = paySet >= 0 ? (m.stageSets[paySet] as { field: FlowField }).field : null;
      if (i === this.carFirst[car] && payField !== null && payField.distanceAt(cell) !== Infinity) {
        a.stageSet[i] = paySet;
        a.mode[i] = Mode.Approach;
      } else this.toLot(i);
    }
    this.setState(i, AgentState.Walking);
    if (added !== null) added.push(i);
  }

  /** Walk to the car's lot: along the grid to the walking exit, then straight to the car. */
  private toLot(i: number): void {
    const a = this.agents;
    const car = a.car[i] as number;
    const world = this.world as VehicleWorld;
    const lot = world.lotOfCar(car);
    const field = this.lotFields[lot] ?? null;
    a.stage[i] = Stage.Leaving;
    if (field !== null && field.distanceAt(this.model.grid.cellAt(a.x[i] as number, a.y[i] as number)) !== Infinity) a.mode[i] = Mode.ToLot;
    else this.toCar(i);
  }

  /** Walk to the car: from the walking exit back along the aisles to the stall (behaviour.ts item 7). */
  private toCar(i: number): void {
    const a = this.agents;
    a.mode[i] = Mode.ToCar;
    a.waypoint[i] = this.carPath(i).length / 2 - 1;
    this.waypointTarget(i);
  }

  /**
   * The walking path between person i's car door and its lot's walking exit, as flat local
   * waypoints [door, beside the car's aisle end, ...VehicleWorld.walkPath without the stall centre,
   * walking exit]. The driver gets out on the left by the front door, the front passenger on the
   * right, the others by the back doors; the door point is beside the car body (a body radius and
   * CAR_MARGIN away), and the person walks along the car to its aisle end before turning onto the
   * aisle. The leg from the aisle to the walking exit passes rows of parked cars only through the
   * gaps between stalls (lotRoute). A pure function of (lot, stall, door, radius), cached.
   */
  private carPath(i: number): Float64Array {
    const w = this.world as VehicleWorld;
    const a = this.agents;
    const car = a.car[i] as number;
    const lot = w.lotOfCar(car);
    const stall = w.stallOf(car);
    const seat = i - (this.carFirst[car] as number);
    const r = a.radius[i] as number;
    const key = `${lot}:${stall}:${seat < 4 ? seat : 2 + (seat & 1)}:${r}`;
    const known = this.carPaths.get(key);
    if (known !== undefined) return known;
    const base = w.walkPath(lot, stall);
    const lm = w.lots[lot] as { stallHx: Float64Array; stallHy: Float64Array };
    // Heading of the parked car (from the aisle into the stall) and its right-hand side.
    const hx = lm.stallHx[stall] as number;
    const hy = lm.stallHy[stall] as number;
    const hl = w.settings.carLength / 2;
    const off = CAR_WIDTH_HALF + r + CAR_MARGIN;
    const along = seat < 2 ? FRONT_DOOR : BACK_DOOR;
    const cx = base[0] as number;
    const cy = base[1] as number;
    // Their own side, unless the neighbouring stall leaves no room there (a car may park in it).
    let side = (seat & 1) === 1 ? 1 : -1;
    const boxes = this.stallBoxes(lot);
    const push = this.carPush;
    const cramped = (sd: number): boolean => {
      const px = cx - hy * sd * off + hx * along;
      const py = cy + hx * sd * off + hy * along;
      for (let s = 0; s < boxes.length / 4; s++) {
        if (s !== stall && discIntoBox(px, py, r + CAR_MARGIN, boxes[4 * s] as number, boxes[4 * s + 1] as number, boxes[4 * s + 2] as number, boxes[4 * s + 3] as number, hl, CAR_WIDTH_HALF, push) > 0) return true;
      }
      return false;
    };
    let doorAlong = along;
    if (cramped(side)) {
      if (!cramped(-side)) side = -side;
      else {
        // Stalls narrower than a car and a person: out at the back of the car, on its axis.
        side = 0;
        doorAlong = -(hl + r + CAR_MARGIN);
      }
    }
    const sx = -hy * side;
    const sy = hx * side;
    const pts: number[] = [cx + sx * off + hx * doorAlong, cy + sy * off + hy * doorAlong];
    const bx = cx + sx * off - hx * (hl + r + CAR_MARGIN);
    const by = cy + sy * off - hy * (hl + r + CAR_MARGIN);
    pts.push(bx, by);
    const n = base.length / 2;
    let fromX = bx;
    let fromY = by;
    for (let k = 1; k < n - 1; k++) {
      fromX = base[2 * k] as number;
      fromY = base[2 * k + 1] as number;
      pts.push(fromX, fromY);
    }
    const route = this.lotRoute(lot, fromX, fromY, base[2 * n - 2] as number, base[2 * n - 1] as number, r);
    for (let k = 0; k < route.length; k++) pts.push(route[k] as number);
    const path = Float64Array.from(pts);
    this.carPaths.set(key, path);
    return path;
  }

  /**
   * A walking route from (ax, ay) to (bx, by) in lot `lot` that keeps a body of radius r clear of
   * every stall's parked-car footprint (carBodies.ts planAround): straight where nothing is in the
   * way, else through the gaps between stalls, else around the rows. Waypoints after the start,
   * ending with (bx, by). Cached by its ends and radius.
   */
  private lotRoute(lot: number, ax: number, ay: number, bx: number, by: number, r: number): Float64Array {
    const key = `${lot}:${ax}:${ay}:${bx}:${by}:${r}`;
    const known = this.lotRoutes.get(key);
    if (known !== undefined) return known;
    const w = this.world as VehicleWorld;
    const boxes = this.stallBoxes(lot);
    const lm = w.lots[lot] as { stallCount: number; stallX: Float64Array; stallY: Float64Array };
    const hl = w.settings.carLength / 2;
    let route = planAround(ax, ay, bx, by, boxes, hl, CAR_WIDTH_HALF, r, LOT_PLAN_CELL, LOT_PLAN_MARGIN);
    if (route === null) {
      // No gap near the straight line: search the whole lot (around the ends of the rows).
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let s = 0; s < lm.stallCount; s++) {
        const x = lm.stallX[s] as number;
        const y = lm.stallY[s] as number;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const margin = Math.max(LOT_PLAN_MARGIN, Math.abs(ax - minX), Math.abs(ax - maxX), Math.abs(ay - minY), Math.abs(ay - maxY)) + hl + 2;
      route = planAround(ax, ay, bx, by, boxes, hl, CAR_WIDTH_HALF, r, LOT_PLAN_CELL * 2.5, margin);
    }
    if (route === null) route = Float64Array.of(bx, by);
    this.lotRoutes.set(key, route);
    return route;
  }

  /** The parked-car footprint of every stall of a lot: flat [x, y, hx, hy, ...] (cached). */
  private stallBoxes(lot: number): Float64Array {
    let boxes = this.lotBoxes[lot];
    if (boxes !== undefined) return boxes;
    const lm = (this.world as VehicleWorld).lots[lot] as { stallCount: number; stallX: Float64Array; stallY: Float64Array; stallHx: Float64Array; stallHy: Float64Array };
    boxes = new Float64Array(lm.stallCount * 4);
    for (let s = 0; s < lm.stallCount; s++) {
      boxes[4 * s] = lm.stallX[s] as number;
      boxes[4 * s + 1] = lm.stallY[s] as number;
      boxes[4 * s + 2] = lm.stallHx[s] as number;
      boxes[4 * s + 3] = lm.stallHy[s] as number;
    }
    this.lotBoxes[lot] = boxes;
    return boxes;
  }

  /** True if car `car` is person i's own car and i is getting out of or into it at its door. */
  private atOwnDoor(i: number, car: number): boolean {
    const a = this.agents;
    if (a.car[i] !== car) return false;
    const mode = a.mode[i] as number;
    const k = a.waypoint[i] as number;
    return (mode === Mode.ExitCar && k <= 1) || (mode === Mode.ToCar && k <= 0);
  }

  /**
   * Sets (tx, ty) to person i's current car-park waypoint: point `waypoint` of the path (getting out
   * of the car, after the last point the walking exit on the walking grid; going back, down to the
   * stall at 0). Returns false once the walk is over (no waypoint left).
   */
  private waypointTarget(i: number): boolean {
    const a = this.agents;
    const path = this.carPath(i);
    const count = path.length / 2;
    const k = a.waypoint[i] as number;
    if (a.mode[i] === Mode.ExitCar) {
      if (k > count) return false;
      if (k === count) {
        const lot = (this.world as VehicleWorld).lotOfCar(a.car[i] as number);
        a.tx[i] = this.lotWalkX[lot] as number;
        a.ty[i] = this.lotWalkY[lot] as number;
        return true;
      }
    } else if (k < 0) return false;
    a.tx[i] = path[2 * k] as number;
    a.ty[i] = path[2 * k + 1] as number;
    return true;
  }

  /** The vehicle tick, after pedestrian movement. */
  private moveVehicles(): void {
    if (this.world !== null && this.world.step(this.sim.now, this.sim.tick)) this.lastProgress = this.sim.now;
    this.keepOutOfCars();
  }

  /**
   * The hard constraint (carBodies.ts): after the cars have moved, nobody's body overlaps a car
   * body. Each walking or queuing person (in id order) is pushed out of the car it reaches deepest
   * into (ties: the lower car id), the shortest way out; if that lands on a cell that is not
   * walkable (or steps onto a crossing a car stands across), out through the nearest side of the car that does not; up to CAR_PUSH_PASSES times
   * (out of one car into another). Someone getting out of or into their own car at its door is
   * not pushed out of it.
   */
  private keepOutOfCars(): void {
    const bodies = this.carBodies;
    if (bodies === null) return;
    bodies.build(this.world as VehicleWorld, CAR_HORIZON);
    // Cars only move in the vehicle tick: the next tick's steering uses this lookup.
    this.carBodiesFresh = true;
    if (bodies.size === 0) return;
    const a = this.agents;
    const cars = (this.world as VehicleWorld).cars;
    const hl = bodies.halfLength;
    const hw = bodies.halfWidth;
    const push = this.carPush;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const st = a.state[i] as number;
      if (st !== AgentState.Walking && st !== AgentState.Queuing) continue;
      const r = a.radius[i] as number;
      const mode = a.mode[i] as number;
      const onGrid = mode !== Mode.ExitCar && mode !== Mode.ToCar;
      if (!bodies.maybeNear(a.x[i] as number, a.y[i] as number)) continue;
      let clear = false;
      for (let pass = 0; pass < CAR_PUSH_PASSES; pass++) {
        const x = a.x[i] as number;
        const y = a.y[i] as number;
        const n = bodies.query(x, y, r);
        let best = -1;
        let depth = 0;
        let ox = 0;
        let oy = 0;
        for (let q = 0; q < n; q++) {
          const c = bodies.near[q] as number;
          if (this.atOwnDoor(i, c)) continue;
          const d = discIntoBox(x, y, r, cars.x[c] as number, cars.y[c] as number, cars.hx[c] as number, cars.hy[c] as number, hl, hw, push);
          if (d > depth) {
            depth = d;
            best = c;
            ox = push.x;
            oy = push.y;
          }
        }
        if (best < 0) {
          clear = true;
          break;
        }
        let nx = x + ox * (depth + 1e-3);
        let ny = y + oy * (depth + 1e-3);
        if (onGrid && !this.canStand(x, y, nx, ny)) {
          // Out through the nearest side of the car that leads onto walkable ground.
          const cx = cars.x[best] as number;
          const cy = cars.y[best] as number;
          const hx = cars.hx[best] as number;
          const hy = cars.hy[best] as number;
          const al = (x - cx) * hx + (y - cy) * hy;
          const sd = -(x - cx) * hy + (y - cy) * hx;
          const need = this.sideNeed;
          need[0] = hl + r - al;
          need[1] = hl + r + al;
          need[2] = hw + r - sd;
          need[3] = hw + r + sd;
          let found = false;
          for (let tries = 0; tries < 4 && !found; tries++) {
            let m = -1;
            for (let s = 0; s < 4; s++) if ((need[s] as number) >= 0 && (m < 0 || (need[s] as number) < (need[m] as number))) m = s;
            if (m < 0) break;
            const dist = (need[m] as number) + 1e-3;
            need[m] = -1;
            const dx = m === 0 ? hx : m === 1 ? -hx : m === 2 ? -hy : hy;
            const dy = m === 0 ? hy : m === 1 ? -hy : m === 2 ? hx : -hx;
            const tx = x + dx * dist;
            const ty = y + dy * dist;
            if (this.canStand(x, y, tx, ty)) {
              nx = tx;
              ny = ty;
              found = true;
            }
          }
          if (!found) break;
        }
        a.x[i] = nx;
        a.y[i] = ny;
      }
      // Still inside a car (wedged between two): the nearest free spot around, if any.
      if (!clear && this.deepestCar(i, a.x[i] as number, a.y[i] as number) >= 0) this.freeSpotNear(i, onGrid);
    }
  }

  /** The car (not i's own at its door) that a body of person i at (x, y) overlaps deepest; −1 if none. */
  private deepestCar(i: number, x: number, y: number): number {
    const bodies = this.carBodies as CarBodies;
    const cars = (this.world as VehicleWorld).cars;
    const r = this.agents.radius[i] as number;
    const n = bodies.query(x, y, r);
    let best = -1;
    let depth = 0;
    for (let q = 0; q < n; q++) {
      const c = bodies.near[q] as number;
      if (this.atOwnDoor(i, c) || !bodies.onGround(c)) continue;
      const d = discIntoBox(x, y, r, cars.x[c] as number, cars.y[c] as number, cars.hx[c] as number, cars.hy[c] as number, bodies.halfLength, bodies.halfWidth, this.carPush);
      if (d > depth) {
        depth = d;
        best = c;
      }
    }
    return best;
  }

  /**
   * Moves person i to the nearest spot clear of every car body (and walkable, on the grid): rings of
   * CAR_SPOT_STEP around them, CAR_SPOT_DIRS directions each, in a fixed order, up to CAR_SPOT_RINGS.
   */
  private freeSpotNear(i: number, onGrid: boolean): void {
    const a = this.agents;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    for (let ring = 1; ring <= CAR_SPOT_RINGS; ring++) {
      const d = ring * CAR_SPOT_STEP;
      for (let k = 0; k < CAR_SPOT_DIRS; k++) {
        const tx = x + (SPOT_X[k] as number) * d;
        const ty = y + (SPOT_Y[k] as number) * d;
        if (onGrid && !this.canStand(x, y, tx, ty)) continue;
        if (this.deepestCar(i, tx, ty) >= 0) continue;
        a.x[i] = tx;
        a.y[i] = ty;
        return;
      }
    }
  }

  /**
   * Bends person i's intended direction (steerX, steerY, length at most 1, at `speed`) around car
   * bodies (carBodies.ts): finds the car it would touch first within CAR_HORIZON (its body grown by
   * the person's radius and CAR_MARGIN, in the car's frame of motion). A standing or parked car is
   * walked around: once within CAR_SLIDE of it the step slides along the side it would hit (head-on:
   * along it the way (ux, uy) leads, else towards the nearer end); a standing car beyond `until` metres (the walker's
   * waypoint) does not matter. A moving car is waited for if it will pass without
   * touching someone who stands still, otherwise the person steps aside, away from the car's line.
   * Someone held up for a while (squeezing, updateStuck) crosses in front of cars that only creep
   * (a queue): the push-out after the vehicle tick still keeps them out of the bodies.
   */
  private steerCars(i: number, ux: number, uy: number, speed: number, until: number): void {
    const bodies = this.carBodies as CarBodies;
    let dx = this.steerX;
    let dy = this.steerY;
    const dl = Math.sqrt(dx * dx + dy * dy);
    if (dl < 1e-9 || speed < 0.05) return;
    const a = this.agents;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    if (!bodies.maybeNear(x, y)) return;
    const r = a.radius[i] as number;
    const look = speed * CAR_HORIZON + r + CAR_MARGIN;
    const n = bodies.query(x, y, look);
    if (n === 0) return;
    const cars = (this.world as VehicleWorld).cars;
    // Moving cars are given a margin; standing ones are only not walked into.
    const gl = bodies.halfLength + r + CAR_MARGIN;
    const gw = bodies.halfWidth + r + CAR_MARGIN;
    const sl = bodies.halfLength + r;
    const sw = bodies.halfWidth + r;
    const vx = dx * speed;
    const vy = dy * speed;
    const hit = this.carHit;
    // In the car park the walk is planned around the person's own parked car (carPath).
    const mode = a.mode[i] as number;
    const own = mode === Mode.ExitCar || mode === Mode.ToCar ? (a.car[i] as number) : -1;
    const impatient = (a.stuck[i] as number) < 0;
    let best = -1;
    let bestT = Infinity;
    let bnx = 0;
    let bny = 0;
    for (let q = 0; q < n; q++) {
      const c = bodies.near[q] as number;
      if (c === own || !bodies.onGround(c)) continue;
      // Too far apart to meet within CAR_HORIZON: no ray needed.
      const ddx = (cars.x[c] as number) - x;
      const ddy = (cars.y[c] as number) - y;
      const far = look + bodies.reach + CAR_HORIZON * ((cars.vx[c] as number) < 0 ? -(cars.vx[c] as number) : (cars.vx[c] as number)) + CAR_HORIZON * ((cars.vy[c] as number) < 0 ? -(cars.vy[c] as number) : (cars.vy[c] as number));
      if (ddx * ddx + ddy * ddy > far * far) continue;
      // A parked car keeps the velocity of its last manoeuvre in vehicles.ts: it stands.
      const still = bodies.parked[c] === 1;
      const cvx = still ? 0 : (cars.vx[c] as number);
      const cvy = still ? 0 : (cars.vy[c] as number);
      const v2 = cvx * cvx + cvy * cvy;
      const moving = v2 >= CAR_MOVING * CAR_MOVING;
      if (impatient && moving && v2 < CAR_CREEP * CAR_CREEP) continue;
      const t = rayIntoBox(x, y, vx - cvx, vy - cvy, cars.x[c] as number, cars.y[c] as number, cars.hx[c] as number, cars.hy[c] as number, moving ? gl : sl, moving ? gw : sw, CAR_HORIZON, hit);
      // Already touching a standing car: the push-out after the vehicle tick deals with it.
      if (t === 0 && !moving) continue;
      if (t < bestT) {
        bestT = t;
        best = c;
        bnx = hit.nx;
        bny = hit.ny;
      }
    }
    if (best < 0) return;
    const cvx = bodies.parked[best] === 1 ? 0 : (cars.vx[best] as number);
    const cvy = bodies.parked[best] === 1 ? 0 : (cars.vy[best] as number);
    const cx = cars.x[best] as number;
    const cy = cars.y[best] as number;
    if (cvx * cvx + cvy * cvy < CAR_MOVING * CAR_MOVING) {
      // Standing: slide along it once close, unless the person stops short of it.
      const contact = bestT * speed * dl;
      if (contact > CAR_SLIDE || contact >= until) return;
      const into = dx * bnx + dy * bny;
      if (into >= 0) return;
      let tx = dx - into * bnx;
      let ty = dy - into * bny;
      let tl = Math.sqrt(tx * tx + ty * ty);
      if (tl < 0.3 * dl) {
        // Head-on into the side: along it the way the person is heading ((ux, uy), before any
        // steering), else towards the end nearer to where they are.
        const ex = -bny;
        const ey = bnx;
        const want = ux * ex + uy * ey;
        const rel = (x - cx) * ex + (y - cy) * ey;
        const s = want > 0.05 ? 1 : want < -0.05 ? -1 : rel > 1e-6 ? 1 : rel < -1e-6 ? -1 : (i & 1) === 1 ? 1 : -1;
        tx = ex * s;
        ty = ey * s;
        tl = 1;
      }
      this.steerX = (tx / tl) * dl;
      this.steerY = (ty / tl) * dl;
      return;
    }
    // Moving: wait if standing still is safe, else step aside.
    const hx = cars.hx[best] as number;
    const hy = cars.hy[best] as number;
    if (rayIntoBox(x, y, -cvx, -cvy, cx, cy, hx, hy, gl, gw, CAR_HORIZON, hit) === Infinity) {
      this.steerX = 0;
      this.steerY = 0;
      return;
    }
    const lat = -(x - cx) * hy + (y - cy) * hx;
    const s = lat > 1e-6 ? 1 : lat < -1e-6 ? -1 : (i & 1) === 1 ? 1 : -1;
    dx = -hy * s;
    dy = hx * s;
    this.steerX = dx;
    this.steerY = dy;
  }

  /** True if a step from (x0, y0) to (x1, y1) walks onto a crossing that a stopped car stands across. */
  private waitsAtCrossing(x0: number, y0: number, x1: number, y1: number): boolean {
    const w = this.world as VehicleWorld;
    for (let c = 0; c < w.crossings.length; c++) {
      if (w.crossingBlocked[c] === 0) continue;
      const cr = w.crossings[c] as { ax: number; ay: number; bx: number; by: number; half: number };
      if (segmentDistance(x1, y1, cr.ax, cr.ay, cr.bx, cr.by) <= cr.half && segmentDistance(x0, y0, cr.ax, cr.ay, cr.bx, cr.by) > cr.half) return true;
    }
    return false;
  }

  /** 2. Lane decisions, jockeying, and the FIFO positions used by movement. */
  private assignLanes(): void {
    const a = this.agents;
    const grid = this.model.grid;
    // Who stands where, for queuedBehind() (positions as the last tick left them).
    this.markCollides();
    this.hash.build(this.active, this.activeCount, a.x, a.y, this.collides);
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const mode = a.mode[i] as number;
      const state = a.state[i] as number;
      if (state === AgentState.Walking && mode === Mode.Approach) {
        const set = this.model.stageSets[a.stageSet[i] as number];
        if (set === undefined) continue;
        const dist = set.field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number));
        // Someone who walks up to the back of a line's waiting crowd, or who had to squeeze (held up
        // for STUCK_AFTER) not far from the lanes, has reached the back of the queue: they decide
        // where they are (D-080).
        const stuck = a.stuck[i] as number;
        if (dist <= this.decisionDistance) this.decide(i);
        // On a detour, waiting for someone or standing still (behaviour.ts) they are not walking up
        // to the back of a queue.
        else if ((a.poi[i] as number) >= 0 || a.meet[i] === 1 || (a.haltUntil[i] as number) > this.sim.now) continue;
        else if ((stuck < 0 && dist <= SQUEEZE_DECIDES * this.decisionDistance) || (this.queuedBehind(i, set.field, true) & QUEUE_AHEAD) !== 0) this.decide(i);
      } else if (mode === Mode.NoLane) {
        const lane = this.bestOpenLane(i, -1);
        if (lane >= 0) this.commit(i, lane);
      } else if (state === AgentState.Queuing && (mode === Mode.InLine || mode === Mode.ToLine) && ((this.sim.tick + i) & JOCKEY_EVERY) === 0) {
        // Switching lanes or gates, or giving up, looked at every 2 s per person (D-083 R4).
        this.maybeJockey(i);
      }
    }
    // FIFO positions, head first; who is right in front of whom (start-up waves); people standing in each line.
    for (let l = 0; l < this.model.lanes.length; l++) {
      let prev = this.bank.inService(l);
      let ready = 0;
      this.bank.forEachQueued(l, (agent, position) => {
        a.queuePos[agent] = position;
        this.aheadOf[agent] = prev;
        prev = agent;
        if (a.ready[agent] === 1 && a.mode[agent] === Mode.InLine) ready++;
      });
      this.readyInLine[l] = ready;
    }
  }

  private decide(i: number): void {
    const a = this.agents;
    const m = this.model;
    const set = m.stageSets[a.stageSet[i] as number];
    if (set === undefined) return;
    const cell = m.grid.cellAt(a.x[i] as number, a.y[i] as number);
    const v0 = a.freeSpeed[i] as number;
    const k = (a.stage[i] as number) * 2;
    // A group chooses together: follow the lane a member already chose at this stage, if usable.
    const slot = 2 * (a.group[i] as number) + Math.min(1, a.stage[i] as number);
    const shared = this.groupLane[slot] as number;
    if (shared >= 0 && this.groupLaneSet[slot] === a.stageSet[i] && this.laneFailed[shared] === 0 && (m.lanes[shared] as LaneGeometry).field.distanceAt(cell) !== Infinity) {
      this.commit(i, shared);
      return;
    }
    const lanes = this.logitLanes;
    const costs = this.logitWeights;
    lanes.length = 0;
    costs.length = 0;
    let nearest = -1;
    let nearestDist = Infinity;
    let minCost = Infinity;
    // What the person can see (behaviour.ts item 5): the queues of lanes within sight, misjudged by
    // up to ± perceptionNoise; the others are guessed at the average over all open lanes of the
    // stage (how busy the venue is overall), plus a penalty for not knowing.
    const beh = this.beh;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const seen = this.perceived;
    seen.length = 0;
    let seenCount = 0;
    let allSum = 0;
    let allCount = 0;
    const sight2 = beh.sightDistance * beh.sightDistance;
    for (let j = 0; j < set.laneIds.length; j++) {
      const l = set.laneIds[j] as number;
      seen.push(-1);
      if (this.laneFailed[l] === 1) continue;
      const geom = m.lanes[l] as LaneGeometry;
      allSum += this.bank.committed(l);
      allCount++;
      const tx = geom.slotX[geom.capacity - 1] as number;
      const ty = geom.slotY[geom.capacity - 1] as number;
      const dx = tx - x;
      const dy = ty - y;
      if (dx * dx + dy * dy > sight2 || !lineOfSight(m.grid, x, y, tx, ty)) continue;
      const noise = beh.perceptionNoise * (2 * uniform(this.seed, RandomStream.LanePerception, i, k * 4096 + j) - 1);
      const count = this.bank.committed(l) * (1 + noise);
      seen[j] = count;
      seenCount++;
    }
    const guess = seenCount > 0 && allCount > 0 ? allSum / allCount : 0;
    const penalty = seenCount > 0 ? beh.unknownLanePenalty : 0;
    for (let j = 0; j < set.laneIds.length; j++) {
      const l = set.laneIds[j] as number;
      if (this.laneFailed[l] === 1) continue;
      const geom = m.lanes[l] as LaneGeometry;
      const dist = geom.field.distanceAt(cell);
      if (dist === Infinity) continue;
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = l;
      }
      const count = seen[j] as number;
      const cost = dist / v0 + (count >= 0 ? count : guess) * (m.elements[geom.element] as LaneElement).meanService + (count >= 0 ? 0 : penalty);
      if (cost < minCost) minCost = cost;
      lanes.push(l);
      costs.push(cost);
    }
    if (lanes.length === 0) {
      // Every lane of this stage has failed: wait here (the wait clock runs) until one reopens.
      if (Number.isNaN(a.waitStart[i] as number)) a.waitStart[i] = this.sim.now;
      a.mode[i] = Mode.NoLane;
      this.setState(i, AgentState.Queuing);
      return;
    }
    let choice: number;
    if (uniform(this.seed, RandomStream.LaneChoice, i, k) < this.nearestShare) choice = nearest;
    else {
      for (let j = 0; j < costs.length; j++) costs[j] = exp(-((costs[j] as number) - minCost) / this.logitScale);
      choice = lanes[sampleCategorical(uniform(this.seed, RandomStream.LaneChoice, i, k + 1), costs)] as number;
    }
    this.groupLane[slot] = choice;
    this.groupLaneSet[slot] = a.stageSet[i] as number;
    this.commit(i, choice);
    this.commitGroup(i, choice);
  }

  /**
   * The group stands together (behaviour.ts item 4): once member i has committed to `lane`, every
   * other member walking the same leg within groupCommitRadius commits to it now, so the group is
   * consecutive in the lane's FIFO and stands in neighbouring slots. A meet-up's first part that
   * goes ahead gives up waiting.
   */
  private commitGroup(i: number, lane: number): void {
    const a = this.agents;
    const leader = a.group[i] as number;
    const size = this.groupSize[leader] as number;
    if (a.meet[leader] === 1) this.endMeeting(leader, false);
    if (size < 2) return;
    const r2 = this.beh.groupCommitRadius * this.beh.groupCommitRadius;
    const field = (this.model.lanes[lane] as LaneGeometry).field;
    for (let j = leader; j < leader + size; j++) {
      if (j === i || a.state[j] !== AgentState.Walking || a.mode[j] !== Mode.Approach || a.stageSet[j] !== a.stageSet[i] || a.meet[j] === 2) continue;
      const dx = (a.x[j] as number) - (a.x[i] as number);
      const dy = (a.y[j] as number) - (a.y[i] as number);
      if (dx * dx + dy * dy > r2 || field.distanceAt(this.model.grid.cellAt(a.x[j] as number, a.y[j] as number)) === Infinity) continue;
      this.commit(j, lane);
    }
  }

  /**
   * Open lane with the lowest walk time + expected wait, for reassignment after a failure.
   * Prefers lanes of element `preferElement` (−1: any element of the agent's stage set).
   */
  private bestOpenLane(i: number, preferElement: number): number {
    const a = this.agents;
    const m = this.model;
    const set = m.stageSets[a.stageSet[i] as number];
    if (set === undefined) return -1;
    const cell = m.grid.cellAt(a.x[i] as number, a.y[i] as number);
    const v0 = a.freeSpeed[i] as number;
    let best = -1;
    let bestCost = Infinity;
    for (let pass = 0; pass < 2 && best < 0; pass++) {
      for (const l of set.laneIds) {
        if (this.laneFailed[l] === 1) continue;
        const geom = m.lanes[l] as LaneGeometry;
        if (pass === 0 && preferElement >= 0 && geom.element !== preferElement) continue;
        const dist = geom.field.distanceAt(cell);
        if (dist === Infinity) continue;
        const cost = dist / v0 + this.bank.committed(l) * (m.elements[geom.element] as LaneElement).meanService;
        if (cost < bestCost) {
          bestCost = cost;
          best = l;
        }
      }
    }
    return best;
  }

  private reassign(i: number, fromLane: number): void {
    const a = this.agents;
    const geom = this.model.lanes[fromLane] as LaneGeometry;
    const lane = this.bestOpenLane(i, geom.element);
    if (lane >= 0) {
      this.commit(i, lane);
    } else {
      a.lane[i] = -1;
      a.queuePos[i] = -1;
      a.ready[i] = 0;
      a.mode[i] = Mode.NoLane;
    }
  }

  /**
   * Lane switching, gate switching and giving up (D-083 R4), for someone standing at the line
   * (in its queue area or spilled back behind it), looked at every 2 s:
   *   - Jockeying: up to JOCKEY_MAX times per stage, JOCKEY_GAP seconds apart, to a lane of the same
   *     element with at least jockeyThreshold fewer people whose back is within JOCKEY_REACH metres
   *     and in sight, if the wait the person perceives there (with the D-081 estimation error, plus
   *     the walk) is at least JOCKEY_GAIN seconds shorter (hurried: JOCKEY_GAIN_HURRIED).
   *   - Switching gates: once the perceived wait exceeds the group's patience, to another element
   *     of the same stage set whose wait plus walk is at least GATE_SWITCH_GAIN shorter.
   *   - Giving up: only at open-door events (no fixed start), after waiting twice the patience.
   * A group moves together: only its member furthest ahead in the lane decides.
   */
  private maybeJockey(i: number): void {
    const a = this.agents;
    const m = this.model;
    const lane = a.lane[i] as number;
    if (lane < 0) return;
    const geom = m.lanes[lane] as LaneGeometry;
    if (geom.manual) return;
    const pos = a.queuePos[i] as number;
    if (pos < 0) return;
    const now = this.sim.now;
    const leader = a.group[i] as number;
    const size = this.groupSize[leader] as number;
    for (let j = leader; j < leader + size; j++) {
      if (j !== i && a.lane[j] === lane && a.state[j] === AgentState.Queuing && (a.queuePos[j] as number) >= 0 && (a.queuePos[j] as number) < pos) return;
    }
    // Only someone standing at the line can see the other lanes.
    if (a.mode[i] === Mode.ToLine && pos < geom.capacity) return;
    const el = m.elements[geom.element] as LaneElement;
    const ahead = pos + (this.bank.inService(lane) >= 0 ? 1 : 0);
    const myWait = ahead * el.meanService;
    const patience = a.patience[i] as number;
    if (this.eventStartAt === null && now - (a.waitStart[i] as number) > GIVE_UP_FACTOR * patience) {
      if (this.bank.withdraw(lane, i)) this.giveUp(i);
      return;
    }
    if ((a.jockeyed[i] as number) >= JOCKEY_MAX || now - (a.jockeyAt[i] as number) < JOCKEY_GAP) return;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const v0 = a.freeSpeed[i] as number;
    const hurried = a.pace[i] === Pace.Hurried;
    const threshold = hurried ? Math.min(this.jockeyThreshold, this.beh.hurriedJockeyThreshold) : this.jockeyThreshold;
    let best = -1;
    let bestCost = myWait - (hurried ? JOCKEY_GAIN_HURRIED : JOCKEY_GAIN);
    const k = (a.jockeyed[i] as number) * 64;
    for (let jl = 0; jl < el.laneIds.length; jl++) {
      const l = el.laneIds[jl] as number;
      if (l === lane || this.laneFailed[l] === 1) continue;
      const c = this.bank.committed(l);
      if (ahead - c < threshold) continue;
      const other = m.lanes[l] as LaneGeometry;
      const back = Math.min(c, other.capacity - 1);
      const bx = (other.slotX[back] as number) - x;
      const by = (other.slotY[back] as number) - y;
      const d2 = bx * bx + by * by;
      if (d2 > JOCKEY_REACH * JOCKEY_REACH || !lineOfSight(m.grid, x, y, other.slotX[back] as number, other.slotY[back] as number)) continue;
      const noise = this.beh.perceptionNoise * (2 * uniform(this.seed, RandomStream.LanePerception, i, JOCKEY_DRAWS + k + jl) - 1);
      const cost = c * (1 + noise) * el.meanService + Math.sqrt(d2) / v0;
      if (cost < bestCost) {
        bestCost = cost;
        best = l;
      }
    }
    if (best < 0 && myWait > patience) {
      // Out of patience: another gate of the same stage, if it is clearly quicker.
      const set = m.stageSets[a.stageSet[i] as number];
      const cell = m.grid.cellAt(x, y);
      let gateCost = myWait - GATE_SWITCH_GAIN;
      if (set !== undefined) {
        for (const l of set.laneIds) {
          const other = m.lanes[l] as LaneGeometry;
          if (other.element === geom.element || other.manual || this.laneFailed[l] === 1) continue;
          const dist = other.field.distanceAt(cell);
          if (dist === Infinity) continue;
          const cost = this.bank.committed(l) * (m.elements[other.element] as LaneElement).meanService + dist / v0;
          if (cost < gateCost) {
            gateCost = cost;
            best = l;
          }
        }
      }
      if (best >= 0) this.gateSwitches++;
    }
    if (best < 0) return;
    if (!this.bank.withdraw(lane, i)) return;
    a.jockeyed[i] = (a.jockeyed[i] as number) + 1;
    a.jockeyAt[i] = now;
    this.commit(i, best);
    for (let j = leader; j < leader + size; j++) {
      if (j === i || a.lane[j] !== lane || a.state[j] !== AgentState.Queuing || (a.queuePos[j] as number) < 0) continue;
      if (!this.bank.withdraw(lane, j)) continue;
      a.jockeyed[j] = (a.jockeyed[j] as number) + 1;
      a.jockeyAt[j] = now;
      this.commit(j, best);
    }
  }

  /** Gives up waiting and leaves (open-door events only, D-083 R4): counted as turned away and as gave up. */
  private giveUp(i: number): void {
    const a = this.agents;
    a.lane[i] = -1;
    a.queuePos[i] = -1;
    a.ready[i] = 0;
    a.totalWait[i] = (a.totalWait[i] as number) + (this.sim.now - (a.waitStart[i] as number));
    a.waitStart[i] = NaN;
    this.gaveUp++;
    this.agents.mode[i] = Mode.Done;
    this.setState(i, AgentState.TurnedAway);
    const car = a.car[i] as number;
    if (car >= 0 && this.world !== null) this.world.occupantLost(car);
  }

  /** 3. Movement. */
  private move(): void {
    const a = this.agents;
    const m = this.model;
    const grid = m.grid;
    let walkedSomewhere = false;
    this.behaviourTick();
    this.beginPersonalSpace();
    // Car bodies as the last vehicle tick left them (built by keepOutOfCars, or now after a restore).
    if (this.carBodies !== null && !this.carBodiesFresh) {
      this.carBodies.build(this.world as VehicleWorld, CAR_HORIZON);
      this.carBodiesFresh = true;
    }
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const state = a.state[i] as number;
      if (state !== AgentState.Walking && state !== AgentState.Queuing && state !== AgentState.InService) continue;
      const x0 = a.x[i] as number;
      const y0 = a.y[i] as number;
      const v0 = a.freeSpeed[i] as number;
      const mode = a.mode[i] as number;
      if (mode === Mode.ToDestination && (a.regroupAt[i] as number) >= 0) {
        // Through the gates ahead of the group: stop out of the way once far enough past them.
        const cell = grid.cellAt(x0, y0);
        if (m.destinationField.distanceAt(cell) <= (a.regroupAt[i] as number)) {
          a.regroupAt[i] = -1;
          a.haltUntil[i] = this.sim.now + REGROUP_MAX;
          this.setActivity(i, Activity.WaitingForSomeone, this.sim.now + REGROUP_MAX);
        }
      }
      if (mode === Mode.Approach || mode === Mode.ToDestination) {
        // A planned stop (phone, looking around, waiting, greeting, a group waiting): standing is progress.
        if (this.halted(i)) {
          walkedSomewhere = true;
          continue;
        }
        const field = this.walkField(i);
        const factor = this.aheadFactor(i, field);
        this.prepareWalk(i);
        if (this.follow(i, field, this.walkSpeed(i, v0) * factor)) walkedSomewhere = true;
        if (mode === Mode.Approach) this.afterApproachStep(i, field);
        if (mode === Mode.ToDestination && field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) === 0) {
          a.mode[i] = Mode.Done;
          a.insideTime[i] = this.sim.now;
          this.setState(i, AgentState.Inside);
          if (a.departDue[i] === 1) this.startDeparture(i, null);
        }
      } else if (mode === Mode.ToLine) {
        const geom = m.lanes[a.lane[i] as number] as LaneGeometry;
        const pos = Math.max(0, a.queuePos[i] as number);
        const dist = geom.field.distanceAt(grid.cellAt(x0, y0));
        const factor = this.aheadFactor(i, geom.field);
        if (pos < geom.capacity) {
          if (dist > ARRIVE_AT_LINE) this.follow(i, geom.field, v0 * factor);
          else this.still(i);
          if (geom.field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) <= ARRIVE_AT_LINE) {
            a.mode[i] = Mode.InLine;
            if (Number.isNaN(a.lineJoin[i] as number)) a.lineJoin[i] = this.sim.now;
            this.lastProgress = this.sim.now;
          }
        } else {
          // Spilled back: stand in the walkable area behind the queue area, roughly in rows.
          // The spill-back crowd is not sorted into service order (D-083 R4): whoever reaches the
          // line's mouth first steps into the line when it has room, and is served in that order.
          const lane = a.lane[i] as number;
          if (dist <= ARRIVE_AT_LINE && (this.readyInLine[lane] as number) + 1 < geom.capacity) {
            this.readyInLine[lane] = (this.readyInLine[lane] as number) + 1;
            a.mode[i] = Mode.InLine;
            if (Number.isNaN(a.lineJoin[i] as number)) a.lineJoin[i] = this.sim.now;
            this.lastProgress = this.sim.now;
            this.still(i);
            continue;
          }
          const blocked = dist > ARRIVE_AT_LINE ? this.queuedBehind(i, geom.field, false) : QUEUE_AHEAD | QUEUE_LEFT | QUEUE_RIGHT;
          if ((blocked & QUEUE_AHEAD) === 0) {
            this.follow(i, geom.field, v0 * factor);
            // Held up by the people standing ahead in the spill-back is queuing, not being stuck.
            this.want[i] = 0;
          } else if ((blocked & (QUEUE_LEFT | QUEUE_RIGHT)) !== (QUEUE_LEFT | QUEUE_RIGHT)) {
            // Someone in front, but room diagonally ahead: the waiting crowd fills out sideways
            // (odd ids try left first, even ids right) instead of growing back along the path.
            const left = (blocked & QUEUE_LEFT) === 0 && ((i & 1) === 1 || (blocked & QUEUE_RIGHT) !== 0);
            const ux = this.dirX;
            const uy = this.dirY;
            const sx = left ? (ux - uy) * SQRT_HALF : (ux + uy) * SQRT_HALF;
            const sy = left ? (ux + uy) * SQRT_HALF : (uy - ux) * SQRT_HALF;
            const step = v0 * factor * TICK_SECONDS;
            if (!this.tryMove(i, x0 + sx * step, y0 + sy * step)) this.still(i);
          } else {
            this.still(i);
            // Standing in the spill-back behind the queue area: physically in the line.
            if (Number.isNaN(a.lineJoin[i] as number)) a.lineJoin[i] = this.sim.now;
          }
        }
      } else if (mode === Mode.InLine) {
        const lane = a.lane[i] as number;
        const geom = m.lanes[lane] as LaneGeometry;
        const slot = Math.min(Math.max(0, a.queuePos[i] as number), geom.capacity - 1);
        // Start-up wave (D-083 R4): someone standing in the line steps up only once a gap has
        // opened in front of them, and after a reaction time, so the movement ripples back.
        if (this.waveHolds(i, geom.slotX[slot] as number, geom.slotY[slot] as number)) {
          this.still(i);
          continue;
        }
        // Walking up the line to their place they steer around the people standing in it.
        const reached = this.straight(i, geom.slotX[slot] as number, geom.slotY[slot] as number, v0, true);
        if (reached && a.ready[i] === 0) {
          // In the physical line: moving up from here is visual only (D-004), so the agent is ready.
          // It is served after the people standing in front of it and before anyone still walking
          // to the line, who could otherwise only reach their place through it (D-080).
          a.ready[i] = 1;
          this.bank.markReadyInLine(lane, i);
        }
      } else if (mode === Mode.Service) {
        const geom = m.lanes[a.lane[i] as number] as LaneGeometry;
        this.straight(i, geom.serviceX, geom.serviceY, v0, false);
      } else if (mode === Mode.ExitCar || mode === Mode.ToCar) {
        // Inside the lot, off the walking grid: a straight walk at free speed.
        walkedSomewhere = true;
        if (this.straightOffGrid(i, a.tx[i] as number, a.ty[i] as number, v0)) {
          a.waypoint[i] = (a.waypoint[i] as number) + (mode === Mode.ExitCar ? 1 : -1);
          if (this.waypointTarget(i)) continue;
          if (mode === Mode.ExitCar) this.enterOnFoot(i);
          else {
            const car = a.car[i] as number;
            a.mode[i] = Mode.Done;
            this.setState(i, AgentState.Driving);
            (this.world as VehicleWorld).board(car, this.sim.now);
          }
        }
      } else if (mode === Mode.ToHome || mode === Mode.ToLot) {
        if (this.halted(i)) {
          walkedSomewhere = true;
          continue;
        }
        const field = mode === Mode.ToHome ? (this.homeFields[a.source[i] as number] as FlowField) : (this.lotFields[(this.world as VehicleWorld).lotOfCar(a.car[i] as number)] as FlowField);
        const factor = this.aheadFactor(i, field);
        this.prepareWalk(i);
        if (this.follow(i, field, this.walkSpeed(i, v0) * factor)) walkedSomewhere = true;
        if (field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) === 0) {
          if (mode === Mode.ToHome) this.departed(i);
          else this.toCar(i);
        }
      } else {
        this.still(i);
      }
    }
    this.resolveOverlaps();
    this.updateStuck();
    this.updateHeadings();
    if (walkedSomewhere) this.lastProgress = this.sim.now;
    if (this.crossingWait) this.countOnCrossings();
  }

  // --- Realistic behaviour (behaviour.ts, D-081) ---

  /** The next number of person i's Activity stream. */
  private draw(i: number): number {
    const a = this.agents;
    const k = a.behDraws[i] as number;
    a.behDraws[i] = k + 1;
    return uniform(this.seed, RandomStream.Activity, i, k);
  }

  private between(i: number, lo: number, hi: number): number {
    return lo + (hi - lo) * this.draw(i);
  }

  /**
   * Person i does `act` until `until` (at least MIN_ACTIVITY_HOLD after it starts). A different
   * activity only replaces one that has been shown for MIN_ACTIVITY_HOLD; otherwise nothing changes
   * (the next segment is drawn once the hold is over) and the result is false.
   */
  private setActivity(i: number, act: number, until: number): boolean {
    const a = this.agents;
    const now = this.sim.now;
    const since = a.actSince[i] as number;
    if (a.activity[i] !== act) {
      if (now - since < MIN_ACTIVITY_HOLD) {
        a.actUntil[i] = since + MIN_ACTIVITY_HOLD;
        return false;
      }
      a.activity[i] = act;
      a.actSince[i] = now;
      a.actUntil[i] = until > now + MIN_ACTIVITY_HOLD ? until : now + MIN_ACTIVITY_HOLD;
      return true;
    }
    const min = since + MIN_ACTIVITY_HOLD;
    a.actUntil[i] = until > min ? until : min;
    return true;
  }

  /** A person starts walking towards the entry lanes (or a destination): pace stays, everything else starts afresh; detours and meet-ups are set up. */
  private startWalking(i: number): void {
    const a = this.agents;
    const now = this.sim.now;
    // A new arrival starts with its first activity segment right away (one out of a car keeps
    // showing what it did while walking out of the car park for at least the hold time).
    if (a.activity[i] !== Activity.None || a.state[i] !== AgentState.Walking || (a.car[i] as number) < 0) {
      a.activity[i] = Activity.None;
      a.actSince[i] = now - MIN_ACTIVITY_HOLD;
    }
    a.actUntil[i] = now;
    a.haltUntil[i] = 0;
    a.poi[i] = -1;
    a.poiLeft[i] = 0;
    a.meet[i] = 0;
    a.meetWith[i] = -1;
    if (a.mode[i] === Mode.Approach && a.stage[i] === Stage.Entry) this.setUpJourney(i);
    const before = a.actSince[i] as number;
    this.nextActivity(i);
    // A first segment of nothing in particular starts now (it is shown from now on).
    if (a.activity[i] === Activity.None && a.actSince[i] === before && before < now) {
      a.actSince[i] = now;
      if ((a.actUntil[i] as number) < now + MIN_ACTIVITY_HOLD) a.actUntil[i] = now + MIN_ACTIVITY_HOLD;
    }
  }

  /** Detours and meet-ups of a person who has just started walking towards the entry lanes. */
  private setUpJourney(i: number): void {
    const a = this.agents;
    const leader = a.group[i] as number;
    const late = this.lateFirst[leader] as number;
    if (late >= 0) {
      // A meet-up: the first part waits at a meeting spot, the late part walks there.
      if (i < late) {
        a.meet[i] = 1;
        a.meetWith[i] = late;
        a.poi[i] = i === leader ? this.pickPoi(i, -1, 3) : (a.poi[leader] as number);
      } else if (a.meet[leader] === 1) {
        a.meet[i] = 2;
        a.meetWith[i] = leader;
        a.poi[i] = a.poi[leader] as number;
      }
      return;
    }
    if (i !== leader) {
      // Arrives with the leader (just after it this tick) and shares its detour.
      a.poi[i] = a.poi[leader] as number;
      a.poiLeft[i] = a.poiLeft[leader] as number;
      return;
    }
    const share = this.beh.detourShare[a.pace[i] as number] ?? 0;
    if (share > 0 && this.poiFields.length > 0 && uniform(this.seed, RandomStream.Detour, i, 0) < share) {
      a.poi[i] = this.pickPoi(i, -1, 0);
      if ((a.poi[i] as number) >= 0 && uniform(this.seed, RandomStream.Detour, i, 1) < this.beh.secondPoiShare) a.poiLeft[i] = 1;
    }
  }

  /**
   * A point of interest for person i, other than `exclude`, whose detour (extra walk compared with
   * heading straight for the lanes) is at most maxDetour: the smallest detour (`draw` < 0, a meeting
   * spot), or drawn with weight 1 / (1 + detour / 10 m) (Detour stream, index 2 + draw). −1 if none.
   */
  private pickPoi(i: number, exclude: number, draw: number): number {
    const count = this.poiFields.length;
    if (count === 0 || !this.model.hasEntryLanes) return -1;
    const grid = this.model.grid;
    const entry = (this.model.stageSets[0] as { field: FlowField }).field;
    const cell = grid.cellAt(this.agents.x[i] as number, this.agents.y[i] as number);
    const here = entry.distanceAt(cell);
    if (here === Infinity) return -1;
    let best = -1;
    let bestExtra = Infinity;
    let total = 0;
    for (let pass = 0; pass < 2; pass++) {
      const target = pass === 1 ? uniform(this.seed, RandomStream.Detour, i, 2 + draw) * total : 0;
      let acc = 0;
      for (let p = 0; p < count; p++) {
        if (p === exclude) continue;
        const extra = (this.poiFields[p] as FlowField).distanceAt(cell) + entry.distanceAt(grid.cellAt(this.poiX[p] as number, this.poiY[p] as number)) - here;
        if (!(extra <= this.beh.maxDetour)) continue;
        // A spot already crowded is not where anyone goes to look around or wait.
        if ((this.densityGrid.density[this.densityGrid.cellAt(this.poiX[p] as number, this.poiY[p] as number)] as number) > this.beh.poiMaxDensity) continue;
        if (draw < 0) {
          if (extra < bestExtra) {
            bestExtra = extra;
            best = p;
          }
          continue;
        }
        const w = 1 / (1 + (extra > 0 ? extra : 0) / 10);
        if (pass === 0) total += w;
        else {
          acc += w;
          best = p;
          if (acc > target) return p;
        }
      }
      if (draw < 0 || total <= 0) break;
    }
    return best;
  }

  /** The flow field a walker (Approach or ToDestination) follows: its point of interest's, its stage set's, or the destinations'. */
  private walkField(i: number): FlowField {
    const a = this.agents;
    if (a.mode[i] !== Mode.Approach) return this.model.destinationField;
    const poi = a.poi[i] as number;
    if (poi >= 0) return this.poiFields[poi] as FlowField;
    return (this.model.stageSets[a.stageSet[i] as number] as { field: FlowField }).field;
  }

  /**
   * Speed factor of a walker following `field` (D-083 R2): Weidmann's factor at the density
   * DENSITY_AHEAD metres ahead along its way (not around it, so someone at the edge of a crowd who
   * walks away from it is not slowed by the people behind), times the walkable area's own speed
   * factor (steps, ramps).
   */
  private aheadFactor(i: number, field: FlowField): number {
    const a = this.agents;
    const grid = this.model.grid;
    const dens = this.densityGrid;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const cell = grid.cellAt(x, y);
    const next = cell >= 0 ? (field.next[cell] ?? -1) : -1;
    let ax = x;
    let ay = y;
    if (next >= 0) {
      const dx = grid.centreX(next) - x;
      const dy = grid.centreY(next) - y;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len > 1e-9) {
        ax = x + (dx / len) * DENSITY_AHEAD;
        ay = y + (dy / len) * DENSITY_AHEAD;
      }
    }
    return (dens.speedFactor[dens.cellAt(ax, ay)] as number) * grid.speedAt(x, y);
  }

  /** True (and the agent stands still) during a planned stop. */
  private halted(i: number): boolean {
    if (this.sim.now >= (this.agents.haltUntil[i] as number)) return false;
    this.still(i);
    return true;
  }

  /** A walker's speed before density: free speed, slower on the phone, adjusted to keep the group together. */
  private walkSpeed(i: number, v0: number): number {
    let f = this.agents.activity[i] === Activity.Phone ? this.beh.phoneSpeedFactor : 1;
    const lag = this.lag[i] as number;
    if (lag === lag) {
      // Keep one's place in the formation: faster when behind it, slower when ahead.
      let g = 1 + FORMATION_GAIN * (lag + (this.slotF[i] as number));
      if (g > CATCH_UP) g = CATCH_UP;
      else if (g < HOLD_BACK) g = HOLD_BACK;
      f *= g;
    }
    const behind = this.behind[i] as number;
    if (behind > COHESION_WAIT) f *= LEADER_SLOW;
    const v = v0 * f;
    return v > this.beh.maxSpeed ? this.beh.maxSpeed : v;
  }

  /** Sets the meander and the pull towards the leader for the walker's next follow(). */
  private prepareWalk(i: number): void {
    const a = this.agents;
    this.lateral = this.meander(i);
    const lag = this.lag[i] as number;
    if (lag === lag) {
      // A follower steers to its place in the formation (D-083 R3), relative to where its leader
      // faces; a place that is not walkable (a wall beside a narrow path) becomes the leader's line.
      const leader = a.group[i] as number;
      const hx = a.headX[leader] as number;
      const hy = a.headY[leader] as number;
      const f = this.slotF[i] as number;
      const r = this.slotL[i] as number;
      let tx = (a.x[leader] as number) + hx * f - hy * r;
      let ty = (a.y[leader] as number) + hy * f + hx * r;
      if (!this.model.grid.isWalkableAt(tx, ty)) {
        tx = (a.x[leader] as number) + hx * f;
        ty = (a.y[leader] as number) + hy * f;
      }
      this.lateral = 0;
      this.pullX = (tx - (a.x[i] as number)) * FORMATION_PULL;
      this.pullY = (ty - (a.y[i] as number)) * FORMATION_PULL;
    }
  }

  /**
   * Member i's place relative to its leader (slotF forward, slotL to the right, metres; D-083 R3):
   * a child holds its adult's hand (beside the leader, the second child on the other side); the
   * other adults of a family walk behind; any other group takes the formation of formationSlot()
   * for the density where the leader walks.
   */
  private formation(i: number, leader: number): void {
    const a = this.agents;
    const size = this.groupSize[leader] as number;
    const kids = this.groupKids[leader] as number;
    const k = i - leader;
    if (a.kind[i] === PersonKind.Child) {
      this.slotF[i] = 0;
      this.slotL[i] = k - (size - kids) === 0 ? HAND_SIDE : -HAND_SIDE;
    } else if (kids > 0) {
      this.slotF[i] = -FILE_GAP * k;
      this.slotL[i] = 0;
    } else {
      const dens = this.densityGrid;
      formationSlot(size, k, dens.density[dens.cellAt(a.x[leader] as number, a.y[leader] as number)] as number, this.slotOut);
      this.slotF[i] = this.slotOut[0] as number;
      this.slotL[i] = this.slotOut[1] as number;
    }
  }

  /** Smooth sideways meander (m) of person i now: value noise over meanderPeriod, by pace. */
  private meander(i: number): number {
    const amp = this.beh.meanderAmplitude[this.agents.pace[i] as number] ?? 0;
    if (amp <= 0 || this.beh.meanderPeriod <= 0) return 0;
    const t = this.sim.now / this.beh.meanderPeriod + ((i * 0.6180339887498949) % 1);
    const k = Math.floor(t);
    const known = this.meanderK[i] as number;
    if (known !== k) {
      this.meanderA[i] = known === k - 1 ? (this.meanderB[i] as number) : meanderKnot(this.seed, RandomStream.Meander, i, k);
      this.meanderB[i] = meanderKnot(this.seed, RandomStream.Meander, i, k + 1);
      this.meanderK[i] = k;
    }
    return amp * smooth(this.meanderA[i] as number, this.meanderB[i] as number, t - k);
  }

  /** After a walker's step towards the entry lanes: arriving at a point of interest or meeting spot, or starting to wait on the path. */
  private afterApproachStep(i: number, field: FlowField): void {
    const a = this.agents;
    const now = this.sim.now;
    const grid = this.model.grid;
    const poi = a.poi[i] as number;
    const meet = a.meet[i] as number;
    if (poi < 0) {
      // A meet-up without a spot: the first part's leader waits on its path, before the lanes.
      if (meet === 1 && a.group[i] === i && field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) <= this.decisionDistance + this.beh.meetMargin) this.startWaiting(i);
      return;
    }
    // Everyone stops somewhere of their own around the spot, not all on one point.
    if (field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) > POI_REACHED + this.beh.poiSpread * uniform(this.seed, RandomStream.Detour, i, 9)) return;
    // A follower walking with its leader stands there with it (its leader decides).
    if (this.lag[i] === this.lag[i]) return;
    if (meet === 1) {
      this.startWaiting(i);
      return;
    }
    if (meet === 2) {
      // The late part has reached the meeting spot.
      const leader = a.meetWith[i] as number;
      if (leader >= 0 && a.meet[leader] === 1) this.endMeeting(leader, true);
      else a.meet[i] = 0;
      return;
    }
    const left = a.poiLeft[i] as number;
    if ((left & POI_LOOKED) === 0) {
      // Look around for a while.
      const look = this.between(i, this.beh.lookTime[0], this.beh.lookTime[1]);
      a.haltUntil[i] = now + look;
      this.setActivity(i, Activity.LookingAround, now + look);
      a.poiLeft[i] = left | POI_LOOKED;
    } else {
      // Looked: on to the next point of interest, or to the lanes.
      a.poiLeft[i] = 0;
      a.poi[i] = (left & 1) === 1 ? this.pickPoi(i, poi, 1) : -1;
    }
  }

  /** True if a member of i's group (other than i) has not yet come through the gates (and has not left or given up). */
  private othersBeforeGates(i: number): boolean {
    const a = this.agents;
    const leader = a.group[i] as number;
    const size = this.groupSize[leader] as number;
    if (size < 2) return false;
    for (let j = leader; j < leader + size; j++) {
      if (j === i || (a.stage[j] as number) >= Stage.Inside) continue;
      const st = a.state[j] as number;
      if (st === AgentState.Pending || st === AgentState.Walking || st === AgentState.Queuing || st === AgentState.InService) return true;
    }
    return false;
  }

  /** Ends the wait behind the gates of i's group: everyone of it standing there goes on. */
  private endRegroup(i: number): void {
    const a = this.agents;
    const now = this.sim.now;
    const leader = a.group[i] as number;
    const size = this.groupSize[leader] as number;
    for (let j = leader; j < leader + size; j++) {
      if (j !== i && (a.regroupAt[j] as number) >= 0) continue;
      if (j !== i && !((a.regroupAt[j] as number) < 0)) {
        // A member who joined the waiting group (standing with its leader) goes on too.
        if (a.state[j] !== AgentState.Walking || a.mode[j] !== Mode.ToDestination || (a.haltUntil[j] as number) <= now) continue;
      }
      a.regroupAt[j] = NaN;
      if ((a.haltUntil[j] as number) > now) a.haltUntil[j] = now;
      if (a.activity[j] === Activity.WaitingForSomeone) a.actUntil[j] = now;
    }
  }

  /** A meet-up's first part stops and waits (until the others arrive or it gives up). */
  private startWaiting(i: number): void {
    const a = this.agents;
    a.haltUntil[i] = Infinity;
    this.setActivity(i, Activity.WaitingForSomeone, Infinity);
  }

  /**
   * Per tick (by the first part's leader): has the late part arrived? Met once its first member is
   * within 4 m, or has walked past (closer to the lanes); gives up if it never comes (turned away,
   * went on, or meetGiveUp after either part arrived).
   */
  private checkMeeting(leader: number): void {
    const a = this.agents;
    const now = this.sim.now;
    const late = a.meetWith[leader] as number;
    const st = late >= 0 ? (a.state[late] as number) : AgentState.TurnedAway;
    if (st === AgentState.Pending) {
      if (now - (a.arrivalTime[leader] as number) > this.beh.meetGiveUp) this.endMeeting(leader, false);
      return;
    }
    if (st !== AgentState.Walking || a.mode[late] !== Mode.Approach || a.stage[late] !== Stage.Entry) {
      this.endMeeting(leader, false);
      return;
    }
    const dx = (a.x[late] as number) - (a.x[leader] as number);
    const dy = (a.y[late] as number) - (a.y[leader] as number);
    let met = dx * dx + dy * dy <= MEET_RADIUS_2;
    if (!met && (a.poi[leader] as number) < 0 && this.model.hasEntryLanes) {
      const entry = (this.model.stageSets[0] as { field: FlowField }).field;
      const grid = this.model.grid;
      met = entry.distanceAt(grid.cellAt(a.x[late] as number, a.y[late] as number)) < entry.distanceAt(grid.cellAt(a.x[leader] as number, a.y[leader] as number)) - 1;
    }
    if (met) this.endMeeting(leader, true);
    else if (now - (a.arrivalTime[late] as number) > this.beh.meetGiveUp) this.endMeeting(leader, false);
  }

  /** The meet-up of `leader`'s group is over: they greet (met) or the first part goes on alone. */
  private endMeeting(leader: number, met: boolean): void {
    const a = this.agents;
    const now = this.sim.now;
    const size = this.groupSize[leader] as number;
    for (let j = leader; j < leader + size; j++) {
      if (a.meet[j] === 0) continue;
      a.meet[j] = 0;
      if (a.state[j] !== AgentState.Walking) continue;
      if (a.mode[j] === Mode.Approach && (a.poi[j] as number) >= 0) {
        a.poi[j] = -1;
        a.poiLeft[j] = 0;
      }
      if (met) {
        const greet = this.between(j, this.beh.greetTime[0], this.beh.greetTime[1]);
        a.haltUntil[j] = now + greet;
        this.setActivity(j, Activity.Greeting, now + greet);
      } else {
        if ((a.haltUntil[j] as number) > now) a.haltUntil[j] = now;
        if (a.activity[j] === Activity.WaitingForSomeone) this.setActivity(j, Activity.None, now + MIN_ACTIVITY_HOLD);
      }
    }
  }

  /** True if another member of i's group stands committed to the same lane (they talk). */
  private talkPartner(i: number): boolean {
    const a = this.agents;
    const leader = a.group[i] as number;
    const size = this.groupSize[leader] as number;
    if (size < 2) return false;
    const lane = a.lane[i] as number;
    for (let j = leader; j < leader + size; j++) if (j !== i && a.state[j] === AgentState.Queuing && a.lane[j] === lane) return true;
    return false;
  }

  /** The next activity segment of person i, from what they are doing now (behaviour.ts item 3). */
  private nextActivity(i: number): void {
    const a = this.agents;
    const now = this.sim.now;
    const beh = this.beh;
    const st = a.state[i] as number;
    const mode = a.mode[i] as number;
    if (st === AgentState.InService || mode === Mode.Service) {
      this.setActivity(i, Activity.None, now + 5);
      return;
    }
    if (st === AgentState.Queuing && (mode === Mode.InLine || mode === Mode.NoLane || (mode === Mode.ToLine && !Number.isNaN(a.lineJoin[i] as number)))) {
      // Standing in a line.
      const u = this.draw(i);
      if (this.talkPartner(i)) this.setActivity(i, Activity.Talking, now + this.between(i, 10, 40));
      else if (u < beh.phoneInLineShare) this.setActivity(i, Activity.Phone, now + this.between(i, 15, 60));
      else this.setActivity(i, Activity.None, now + this.between(i, 5, 20));
      return;
    }
    const walking = st === AgentState.Walking && (mode === Mode.Approach || mode === Mode.ToDestination || mode === Mode.ToHome || mode === Mode.ToLot);
    if (walking || (st === AgentState.Queuing && mode === Mode.ToLine)) {
      if ((a.haltUntil[i] as number) === Infinity) return;
      const pace = a.pace[i] as number;
      const phone = beh.phoneShare[pace] ?? 0;
      const look = beh.lookStopShare[pace] ?? 0;
      const u = this.draw(i);
      if (u < phone) {
        const settled = now - (a.arrivalTime[i] as number) >= SETTLE_TIME;
        if (this.setActivity(i, Activity.Phone, now + this.between(i, 10, 40)) && walking && settled && this.draw(i) < beh.phoneStopShare) {
          const stop = now + this.between(i, 2, 6);
          if (stop > (a.haltUntil[i] as number)) a.haltUntil[i] = stop;
        }
      } else if (u < phone + look && walking && now - (a.arrivalTime[i] as number) >= SETTLE_TIME && this.mayLookAround(i)) {
        const d = this.between(i, 3, 8);
        if (this.setActivity(i, Activity.LookingAround, now + d) && now + d > (a.haltUntil[i] as number)) a.haltUntil[i] = now + d;
      } else this.setActivity(i, Activity.None, now + this.between(i, 8, 30));
      return;
    }
    this.setActivity(i, Activity.None, now + 5);
  }

  /** A spontaneous stop to look around: inside on the way to a destination, or well before the lanes when not on a detour or meeting anyone. */
  private mayLookAround(i: number): boolean {
    const a = this.agents;
    const mode = a.mode[i] as number;
    if (mode === Mode.ToDestination) return true;
    if (mode !== Mode.Approach || (a.poi[i] as number) >= 0 || a.meet[i] !== 0) return false;
    const set = this.model.stageSets[a.stageSet[i] as number];
    return set !== undefined && set.field.distanceAt(this.model.grid.cellAt(a.x[i] as number, a.y[i] as number)) > this.decisionDistance + 5;
  }

  /**
   * Per tick, before movement, in id order: meet-ups, activity segments, and group cohesion (each
   * follower's lag behind its leader along their shared field, each leader's largest lag; a
   * follower stops with its stopped leader and waits when far ahead of it).
   */
  private behaviourTick(): void {
    const a = this.agents;
    const now = this.sim.now;
    const grid = this.model.grid;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      this.lag[i] = NaN;
      this.behind[i] = 0;
      const st = a.state[i] as number;
      if (st !== AgentState.Walking && st !== AgentState.Queuing && st !== AgentState.InService) continue;
      if (a.meet[i] === 1 && a.group[i] === i) this.checkMeeting(i);
      // Waiting behind the gates for the rest of the group: go on once nobody is left before them.
      if ((a.regroupAt[i] as number) < 0 && (now >= (a.haltUntil[i] as number) || !this.othersBeforeGates(i))) this.endRegroup(i);
      if (now >= (a.actUntil[i] as number)) this.nextActivity(i);
      if (st !== AgentState.Walking) continue;
      const mode = a.mode[i] as number;
      if (mode !== Mode.Approach && mode !== Mode.ToDestination) continue;
      if (a.meet[i] === 1 && (a.haltUntil[i] as number) === Infinity && a.activity[i] !== Activity.WaitingForSomeone) this.setActivity(i, Activity.WaitingForSomeone, Infinity);
      const leader = a.group[i] as number;
      if (leader === i || a.state[leader] !== AgentState.Walking || a.mode[leader] !== mode || a.stageSet[leader] !== a.stageSet[i]) continue;
      if (mode === Mode.Approach) a.poi[i] = a.poi[leader] as number;
      // Just arrived: everyone first walks off the spot where people keep arriving.
      if (now - (a.arrivalTime[i] as number) < SETTLE_TIME) continue;
      const field = this.walkField(i);
      const di = field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number));
      const dl = field.distanceAt(grid.cellAt(a.x[leader] as number, a.y[leader] as number));
      if (di === Infinity || dl === Infinity) continue;
      let lag = di - dl;
      if (lag > COHESION_RANGE || lag < -COHESION_RANGE) continue;
      // Close by, measure along the leader's facing (the field's distances are cell-coarse).
      const ox = (a.x[i] as number) - (a.x[leader] as number);
      const oy = (a.y[i] as number) - (a.y[leader] as number);
      if (ox * ox + oy * oy < 25) lag = -(ox * (a.headX[leader] as number) + oy * (a.headY[leader] as number));
      this.lag[i] = lag;
      // Where in the group's formation this member walks (D-083 R3); the leader slows for whoever
      // falls behind their place.
      this.formation(i, leader);
      const err = lag + (this.slotF[i] as number);
      if (err > (this.behind[leader] as number)) this.behind[leader] = err;
      const dx = (a.x[leader] as number) - (a.x[i] as number);
      const dy = (a.y[leader] as number) - (a.y[i] as number);
      const leaderHalt = a.haltUntil[leader] as number;
      if (now < leaderHalt && dx * dx + dy * dy <= GROUP_NEAR_2) {
        // Stand with the leader (looking around or waiting with it).
        if ((a.haltUntil[i] as number) < leaderHalt) a.haltUntil[i] = leaderHalt;
        const act = a.activity[leader] as number;
        if ((act === Activity.LookingAround || act === Activity.WaitingForSomeone) && a.activity[i] !== act) this.setActivity(i, act, a.actUntil[leader] as number);
      }
    }
  }

  // --- Personal space (crowd.ts, D-080) ---

  /** Records who takes part and where everyone starts, and hashes the start positions for steering. */
  private beginPersonalSpace(): void {
    const a = this.agents;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      this.startX[i] = a.x[i] as number;
      this.startY[i] = a.y[i] as number;
      this.want[i] = 0;
    }
    // The hash built by assignLanes() still holds: nobody has moved since, and everyone it holds
    // still takes part (commitments only change ranks).
    this.markCollides();
  }

  /** collides and rank of every active agent, from its current state and mode. */
  private markCollides(): void {
    const a = this.agents;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const st = a.state[i] as number;
      const mode = a.mode[i] as number;
      const on = (st === AgentState.Walking || st === AgentState.Queuing || st === AgentState.InService) && mode !== Mode.Done;
      this.collides[i] = on ? 1 : 0;
      if (!on) continue;
      let r = RANK_WALKER;
      if (st === AgentState.InService || mode === Mode.Service) r = RANK_SERVICE;
      else if (mode === Mode.InLine) {
        // Standing at its place in the line it never moves for others; walking to it (also moving
        // up when the line advances) it steers around the people standing there.
        const geom = this.model.lanes[a.lane[i] as number] as LaneGeometry;
        const slot = Math.min(Math.max(0, a.queuePos[i] as number), geom.capacity - 1);
        const dx = (geom.slotX[slot] as number) - (a.x[i] as number);
        const dy = (geom.slotY[slot] as number) - (a.y[i] as number);
        r = a.ready[i] === 1 && dx * dx + dy * dy <= SLOT_REACHED * SLOT_REACHED ? RANK_FIXED : RANK_TO_SLOT;
      }
      else if (st === AgentState.Queuing) r = RANK_COMMITTED;
      this.rank[i] = r;
    }
  }

  /**
   * Bends the unit direction (ux, uy) of agent i, walking at `speed`, around the people it would
   * run into (crowd.ts); writes the result (length at most 1) to steerX, steerY.
   *
   * Anticipation (D-083 R2, after Karamouzas, Skinner & Guy 2014): for each neighbour within
   * AVOID_RANGE, the time to collision τ of the two bodies (discs of radius rᵢ + rⱼ) from the
   * relative position and velocity. The TTC_COUNT neighbours with the smallest τ < TTC_HORIZON push
   * i away from where the other will be at that moment, with strength TTC_K · e^(−τ/τ₀) / τ²
   * (m/s, at most i's speed): people start to swerve about 1.5–3 s before they would meet, not
   * at the last metre. Someone dead ahead walking the other way is passed keeping to the right
   * (a small bias). A person whose way is blocked steps in behind someone walking the same way
   * just ahead (following, after the anticipation velocity model of Xu, Chraibi & Seyfried 2021),
   * so counter-flows form lanes by themselves. Bodies already overlapping are pushed apart.
   */
  private steer(i: number, ux: number, uy: number, speed: number): void {
    this.steerPeople(i, ux, uy, speed);
    if (this.carBodies !== null && this.carBodies.size > 0) this.steerCars(i, ux, uy, speed, Infinity);
  }

  private steerPeople(i: number, ux: number, uy: number, speed: number): void {
    const a = this.agents;
    this.steerX = ux;
    this.steerY = uy;
    if ((a.stuck[i] as number) < 0 || speed < 0.05) return;
    const h = this.hash;
    const start = h.start;
    const count = h.count;
    const items = h.items;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const radI = a.radius[i] as number;
    // Right-hand side of the walking direction in the y-down picture.
    const px = -uy;
    const py = ux;
    const vxi = ux * speed;
    const vyi = uy * speed;
    let pushX = 0;
    let pushY = 0;
    let seen = 0;
    let topN = 0;
    const topT = this.topT;
    const topJ = this.topJ;
    let followJ = -1;
    let followD = Infinity;
    const cx = h.col(x);
    const cy = h.row(y);
    // Someone committed to a lane does not wait for committed people further back in their FIFOs:
    // they make way (resolveOverlaps).
    const committed = this.rank[i] === RANK_COMMITTED;
    // Rings of hash cells around i, nearest first; a crowded neighbourhood stops the scan early.
    for (let ring = 0; ring <= AVOID_RINGS && seen < AVOID_SCAN; ring++) {
      const r0 = cy - ring;
      const r1 = cy + ring;
      for (let r = r0 < 0 ? 0 : r0; r <= r1 && r < h.rows; r++) {
        // Whole rows at the top and bottom of the ring, only its two ends in between.
        const c0 = cx - ring;
        const c1 = cx + ring;
        const stepC = r === r0 || r === r1 ? 1 : c1 - c0;
        for (let c = c0; c <= c1; c += stepC) {
          if (c < 0 || c >= h.cols) continue;
          const cell = r * h.cols + c;
          const first = start[cell] as number;
          const end = first + (count[cell] as number);
          for (let p = first; p < end; p++) {
            const j = items[p] as number;
            if (j === i || (a.stuck[j] as number) < 0) continue;
            if (committed && this.rank[j] === RANK_COMMITTED && this.behindInCrowd(j, i)) continue;
            const rx = (a.x[j] as number) - x;
            const ry = (a.y[j] as number) - y;
            const d2 = rx * rx + ry * ry;
            if (d2 >= AVOID_RANGE_2 || d2 < 1e-12) continue;
            seen++;
            const space = radI + (a.radius[j] as number);
            const space2 = space * space;
            if (d2 < space2) {
              const d = Math.sqrt(d2);
              const f = (space - d) / (space * d);
              pushX -= rx * f;
              pushY -= ry * f;
              continue;
            }
            const vxj = a.vx[j] as number;
            const vyj = a.vy[j] as number;
            // Following: the nearest person just ahead walking the same way.
            const along = rx * ux + ry * uy;
            if (along > 0 && d2 < FOLLOW_RANGE_2) {
              const vj2 = vxj * vxj + vyj * vyj;
              const vAlong = vxj * ux + vyj * uy;
              if (vj2 > 0.09 && vAlong > 0 && vAlong * vAlong > FOLLOW_COS_2 * vj2 && d2 < followD) {
                followD = d2;
                followJ = j;
              }
            }
            // Time to collision: |r − w·τ| = rᵢ + rⱼ with w = vᵢ − vⱼ.
            const wx = vxi - vxj;
            const wy = vyi - vyj;
            const b = rx * wx + ry * wy;
            if (b <= 0) continue;
            const aa = wx * wx + wy * wy;
            const disc = b * b - aa * (d2 - space2);
            if (disc <= 0 || aa < 1e-9) continue;
            const tau = (b - Math.sqrt(disc)) / aa;
            if (tau <= 0 || tau >= TTC_HORIZON) continue;
            // Keep the TTC_COUNT most urgent (smallest τ; ties: the earlier in scan order, which is id order per cell).
            let k = topN < TTC_COUNT ? topN++ : TTC_COUNT;
            if (k === TTC_COUNT) {
              if (tau >= (topT[TTC_COUNT - 1] as number)) continue;
              k = TTC_COUNT - 1;
            }
            while (k > 0 && (topT[k - 1] as number) > tau) {
              topT[k] = topT[k - 1] as number;
              topJ[k] = topJ[k - 1] as number;
              k--;
            }
            topT[k] = tau;
            topJ[k] = j;
          }
        }
      }
    }
    if (seen === 0) return;
    let fx = 0;
    let fy = 0;
    let urgent = false;
    for (let k = 0; k < topN; k++) {
      const j = topJ[k] as number;
      const tau = topT[k] as number;
      const rx = (a.x[j] as number) - x;
      const ry = (a.y[j] as number) - y;
      const vxj = a.vx[j] as number;
      const vyj = a.vy[j] as number;
      // Where j will be relative to i at the moment of contact; i is pushed away from it.
      let sx = rx - (vxi - vxj) * tau;
      let sy = ry - (vyi - vyj) * tau;
      const sl = Math.sqrt(sx * sx + sy * sy);
      if (sl < 1e-9) {
        sx = rx;
        sy = ry;
      }
      const sn = sl < 1e-9 ? Math.sqrt(rx * rx + ry * ry) : sl;
      let mag = (TTC_K * exp(-tau / TTC_TAU0)) / (tau * tau);
      if (mag > speed) mag = speed;
      const nx = -sx / sn;
      const ny = -sy / sn;
      // The part of the push straight back (someone right in our way) mostly turns into a step
      // aside, away from their side (dead ahead: to the right): people swerve more than they brake,
      // and nobody stalls behind a standing person.
      const back = -(nx * ux + ny * uy);
      if (back > 0) {
        fx += (nx + ux * back * (1 - TTC_BACK_KEEP)) * mag;
        fy += (ny + uy * back * (1 - TTC_BACK_KEEP)) * mag;
        const lat = (rx * px + ry * py) / Math.sqrt(rx * rx + ry * ry);
        const side = lat > 0.05 ? -1 : 1;
        fx += px * side * mag * back * TTC_SIDE;
        fy += py * side * mag * back * TTC_SIDE;
      } else {
        fx += nx * mag;
        fy += ny * mag;
      }
      if (tau < FOLLOW_WHEN) urgent = true;
      // Head-on (j walks towards i, nearly along i's line): keep to the right.
      const vj = Math.sqrt(vxj * vxj + vyj * vyj);
      if (vj > 0.2 && -(vxj * ux + vyj * uy) > HEAD_ON_COS * vj) {
        const lateral = (rx * px + ry * py) / Math.sqrt(rx * rx + ry * ry);
        if (lateral < HEAD_ON_SIDE && lateral > -HEAD_ON_SIDE) {
          fx += px * KEEP_RIGHT * speed;
          fy += py * KEEP_RIGHT * speed;
        }
      }
    }
    // Following: blocked ahead, step in behind the nearest person walking the same way.
    if (urgent && followJ >= 0) {
      const lateral = ((a.x[followJ] as number) - x) * px + ((a.y[followJ] as number) - y) * py;
      fx += px * lateral * FOLLOW_PULL;
      fy += py * lateral * FOLLOW_PULL;
    }
    // Someone in a hurry brakes less: they overtake (behaviour.ts item 1).
    const fa = fx * ux + fy * uy;
    if (fa < 0 && a.pace[i] === Pace.Hurried) {
      const less = fa * (1 - HURRIED_BRAKE);
      fx -= ux * less;
      fy -= uy * less;
    }
    const inv = 1 / (speed > 0.3 ? speed : 0.3);
    let sx = ux + fx * inv + pushX * AVOID_PUSH;
    let sy = uy + fy * inv + pushY * AVOID_PUSH;
    // Never backwards along the walking direction.
    const fwd = sx * ux + sy * uy;
    if (fwd < 0) {
      sx -= ux * fwd;
      sy -= uy * fwd;
    }
    const len2 = sx * sx + sy * sy;
    if (len2 > 1) {
      const len = Math.sqrt(len2);
      sx /= len;
      sy /= len;
    }
    this.steerX = sx;
    this.steerY = sy;
  }

  /**
   * Who stands in agent i's way (D-080), as bits: QUEUE_AHEAD if someone is right in front of it
   * (within QUEUE_GAP, in a corridor two bodies wide along the field's direction), QUEUE_LEFT and
   * QUEUE_RIGHT for the same corridors turned 45° either way. Only people waiting for a lane (or in
   * a line or in service) count, and of those waiting not the ones further back in the FIFOs than i
   * (they make way, resolveOverlaps). A `walker` (not committed yet) only asks about straight ahead.
   * Leaves the field's direction in dirX, dirY.
   */
  private queuedBehind(i: number, field: FlowField, walker: boolean): number {
    const a = this.agents;
    const grid = this.model.grid;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const next = field.next[grid.cellAt(x, y)] ?? -1;
    if (next < 0) return 0;
    let ux = grid.centreX(next) - x;
    let uy = grid.centreY(next) - y;
    const len = Math.sqrt(ux * ux + uy * uy);
    if (len <= 1e-9) return 0;
    ux /= len;
    uy /= len;
    this.dirX = ux;
    this.dirY = uy;
    // The two diagonals.
    const lx = (ux - uy) * SQRT_HALF;
    const ly = (ux + uy) * SQRT_HALF;
    const qx = (ux + uy) * SQRT_HALF;
    const qy = (uy - ux) * SQRT_HALF;
    const h = this.hash;
    const start = h.start;
    const count = h.count;
    const items = h.items;
    const c0 = h.col(x - QUEUE_GAP);
    const c1 = h.col(x + QUEUE_GAP);
    const r0 = h.row(y - QUEUE_GAP);
    const r1 = h.row(y + QUEUE_GAP);
    let mask = 0;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * h.cols + c;
        const first = start[cell] as number;
        const end = first + (count[cell] as number);
        for (let p = first; p < end; p++) {
          const j = items[p] as number;
          if (j === i) continue;
          const rx = (a.x[j] as number) - x;
          const ry = (a.y[j] as number) - y;
          const d2 = rx * rx + ry * ry;
          if (d2 >= QUEUE_GAP_2 || d2 < 1e-12) continue;
          const rj = this.rank[j] as number;
          // Walkers (not committed yet) make way for anyone waiting, so they never hold up a queue.
          if (rj < RANK_COMMITTED) continue;
          // For a walker, only people standing in a line or its spill-back (or waiting for a failed
          // stage to reopen) are the back of a queue, not a crowd that is still walking, nor new
          // arrivals standing where they appeared.
          if (walker && ((Number.isNaN(a.lineJoin[j] as number) && a.mode[j] !== Mode.NoLane) || (a.vx[j] as number) * (a.vx[j] as number) + (a.vy[j] as number) * (a.vy[j] as number) > QUEUE_STANDING_2)) continue;
          // Someone behind in the crowd's order (D-083 R4, crowdScore; ties: the higher id) does not hold i up.
          if (!walker && rj === RANK_COMMITTED && this.behindInCrowd(j, i)) continue;
          if (inCorridor(rx, ry, ux, uy)) mask |= QUEUE_AHEAD;
          if (walker) continue;
          if (inCorridor(rx, ry, lx, ly)) mask |= QUEUE_LEFT;
          if (inCorridor(rx, ry, qx, qy)) mask |= QUEUE_RIGHT;
        }
      }
    }
    return mask;
  }

  /**
   * Pushes apart every pair closer than PERSONAL_SPACE, a few passes in id order (crowd.ts). The
   * first pass looks at everyone; later passes only at people moved in the pass before (a pair is
   * looked at once: from its lower id, or from the moved one if only one of them moved).
   */
  private resolveOverlaps(): void {
    const a = this.agents;
    const h = this.hash;
    const start = h.start;
    const count = h.count;
    const items = h.items;
    const rank = this.rank;
    const dirty = this.dirty;
    const moved = this.movedNow;
    this.markCollides();
    // Two people who were apart and have not moved since are still apart: the first pass looks at
    // whoever moved this tick or was left unsettled by the last tick's correction.
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      dirty[i] = a.unsettled[i] === 1 || a.x[i] !== this.startX[i] || a.y[i] !== this.startY[i] ? 1 : 0;
      a.unsettled[i] = 0;
    }
    for (let pass = 0; pass < CORRECTION_PASSES; pass++) {
      // The hash from assignLanes() holds people where they stood before moving: rebuild.
      h.build(this.active, this.activeCount, a.x, a.y, this.collides);
      if (h.size < 2) {
        for (let k = 0; k < this.activeCount; k++) dirty[this.active[k] as number] = 0;
        return;
      }
      let any = false;
      for (let k = 0; k < this.activeCount; k++) {
        const i = this.active[k] as number;
        if (dirty[i] !== 1 || this.collides[i] !== 1 || (a.stuck[i] as number) < 0) continue;
        const ri = rank[i] as number;
        const xi = a.x[i] as number;
        const yi = a.y[i] as number;
        const radI = a.radius[i] as number;
        const reach = radI + MAX_RADIUS;
        // Cells touched by the disc around i that can hold an overlapping body (at most 2 × 2 of the 1 m cells).
        const c0 = h.col(xi - reach);
        const c1 = h.col(xi + reach);
        const r0 = h.row(yi - reach);
        const r1 = h.row(yi + reach);
        let seen = 0;
        scan: for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const cell = r * h.cols + c;
            const first = start[cell] as number;
            const end = first + (count[cell] as number);
            for (let p = first; p < end; p++) {
              const j = items[p] as number;
              if (j === i || (dirty[j] === 1 && j < i) || (a.stuck[j] as number) < 0) continue;
              const rx = (a.x[j] as number) - (a.x[i] as number);
              const ry = (a.y[j] as number) - (a.y[i] as number);
              const d2 = rx * rx + ry * ry;
              // Two bodies touch at the sum of their radii (D-083 R1: children are smaller, wheelchairs wider).
              let space = radI + (a.radius[j] as number);
              // In a queue line the slots set the spacing (slotSpacing): a wider body (a wheelchair)
              // does not push the line apart, and a child does not stand closer.
              if (space > PERSONAL_SPACE && ((rank[i] as number) >= RANK_TO_SLOT || (rank[j] as number) >= RANK_TO_SLOT)) space = PERSONAL_SPACE;
              if (d2 >= space * space) continue;
              if (++seen > MAX_NEIGHBOURS) {
                // Too crowded to look at everyone this time: look again next tick.
                a.unsettled[i] = 1;
                break scan;
              }
              const rj = rank[j] as number;
              if (ri >= RANK_FIXED && rj >= RANK_FIXED) continue;
              let nx: number;
              let ny: number;
              let d: number;
              if (d2 < 1e-12) {
                const t = (i + j) & 7;
                nx = TIE_X[t] as number;
                ny = TIE_Y[t] as number;
                d = 0;
              } else {
                d = Math.sqrt(d2);
                nx = rx / d;
                ny = ry / d;
              }
              const overlap = space - d;
              let wi: number;
              if (ri !== rj) wi = ri < rj ? 1 : 0;
              else if (ri === RANK_COMMITTED) {
                // Two people waiting for a lane: whoever is further back in the crowd's order makes way.
                wi = this.behindInCrowd(i, j) ? 1 : 0;
              } else wi = 0.5;
              const wj = 1 - wi;
              if (wi > 0 && this.displace(i, -nx * overlap * wi, -ny * overlap * wi)) {
                moved[i] = 1;
                any = true;
              }
              if (wj > 0 && this.displace(j, nx * overlap * wj, ny * overlap * wj)) {
                moved[j] = 1;
                any = true;
              }
            }
          }
        }
      }
      const last = pass === CORRECTION_PASSES - 1;
      for (let k = 0; k < this.activeCount; k++) {
        const i = this.active[k] as number;
        dirty[i] = last ? 0 : (moved[i] as number);
        if (last && moved[i] === 1) a.unsettled[i] = 1;
        moved[i] = 0;
      }
      if (!any) return;
    }
  }

  /** True if person i, standing in a line (ready), waits before stepping up to (tx, ty): no gap yet, or still reacting. */
  private waveHolds(i: number, tx: number, ty: number): boolean {
    const a = this.agents;
    if (a.ready[i] !== 1) return false;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const dx = tx - x;
    const dy = ty - y;
    if (dx * dx + dy * dy <= SLOT_REACHED * SLOT_REACHED) {
      a.gapSince[i] = NaN;
      return false;
    }
    // Small corrections (pushed off one's place) are not a step up.
    if (dx * dx + dy * dy < WAVE_STEP * WAVE_STEP) return false;
    const now = this.sim.now;
    const since = a.gapSince[i] as number;
    const reaction = REACTION_MIN + REACTION_SPAN * uniform(this.seed, RandomStream.ReactionTime, i, Math.max(0, a.queuePos[i] as number));
    // Once stepping up, they walk all the way to their place.
    if (since === since && now - since >= reaction) return false;
    const j = this.aheadOf[i] as number;
    if (j >= 0) {
      const gx = (a.x[j] as number) - x;
      const gy = (a.y[j] as number) - y;
      const gap = this.parameters.slotSpacing + WAVE_SLACK;
      if (gx * gx + gy * gy < gap * gap) {
        a.gapSince[i] = NaN;
        return true;
      }
    }
    if (since !== since) a.gapSince[i] = now;
    return true;
  }

  /**
   * True if committed person i is behind j in the waiting crowd's order (D-083 R4): by distance to
   * their line's mouth plus CROWD_FAIRNESS × slot spacing × FIFO position (a little fairness: those
   * who came first edge forward), ties by id. Not the strict service order of D-080: real crowds in
   * front of an entrance are not fair.
   */
  private behindInCrowd(i: number, j: number): boolean {
    const si = this.crowdScore(i);
    const sj = this.crowdScore(j);
    return si > sj || (si === sj && i > j);
  }

  private crowdScore(i: number): number {
    const a = this.agents;
    const lane = a.lane[i] as number;
    if (lane < 0 || lane >= this.pedLaneCount) return a.queuePos[i] as number;
    const geom = this.model.lanes[lane] as LaneGeometry;
    const d = geom.field.distanceAt(this.model.grid.cellAt(a.x[i] as number, a.y[i] as number));
    return (d === Infinity ? 1e6 : d) + CROWD_FAIRNESS * this.parameters.slotSpacing * Math.max(0, a.queuePos[i] as number);
  }

  /** Moves agent i by (dx, dy), or by one component, if that stays on walkable cells (off the grid: freely). */
  private displace(i: number, dx: number, dy: number): boolean {
    const a = this.agents;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const mode = a.mode[i] as number;
    let nx = x + dx;
    let ny = y + dy;
    if (mode !== Mode.ExitCar && mode !== Mode.ToCar && !this.canStand(x, y, nx, ny)) {
      if (this.canStand(x, y, nx, y)) ny = y;
      else if (this.canStand(x, y, x, ny)) nx = x;
      else return false;
    }
    a.vx[i] = (a.vx[i] as number) + (nx - x) / TICK_SECONDS;
    a.vy[i] = (a.vy[i] as number) + (ny - y) / TICK_SECONDS;
    a.x[i] = nx;
    a.y[i] = ny;
    return true;
  }

  private canStand(x0: number, y0: number, x1: number, y1: number): boolean {
    if (!this.model.grid.isWalkableAt(x1, y1)) return false;
    return !(this.crossingWait && this.waitsAtCrossing(x0, y0, x1, y1));
  }

  /**
   * Facing direction (D-083): turns towards the walking direction at most HEAD_TURN of the way per
   * tick (so a sideways correction does not spin anyone round), kept while standing. In a queue
   * line people face the service point; a group talking in a line faces its leader.
   */
  private updateHeadings(): void {
    const a = this.agents;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const st = a.state[i] as number;
      if (st !== AgentState.Walking && st !== AgentState.Queuing && st !== AgentState.InService) continue;
      let tx = a.vx[i] as number;
      let ty = a.vy[i] as number;
      if (tx * tx + ty * ty < 0.04) {
        // Standing: in a line, face the service point; talking, face the group's leader.
        const lane = a.lane[i] as number;
        tx = 0;
        ty = 0;
        if (a.activity[i] === Activity.Talking && a.group[i] !== i) {
          const leader = a.group[i] as number;
          tx = (a.x[leader] as number) - (a.x[i] as number);
          ty = (a.y[leader] as number) - (a.y[i] as number);
        } else if (lane >= 0 && lane < this.pedLaneCount && st !== AgentState.Walking) {
          const geom = this.model.lanes[lane] as LaneGeometry;
          tx = geom.serviceX - (a.x[i] as number);
          ty = geom.serviceY - (a.y[i] as number);
        }
        if (tx * tx + ty * ty < 1e-6) continue;
      }
      const len = Math.sqrt(tx * tx + ty * ty);
      let hx = (a.headX[i] as number) + ((tx / len) - (a.headX[i] as number)) * HEAD_TURN;
      let hy = (a.headY[i] as number) + ((ty / len) - (a.headY[i] as number)) * HEAD_TURN;
      const hl = Math.sqrt(hx * hx + hy * hy);
      if (hl < 1e-6) {
        hx = tx / len;
        hy = ty / len;
      } else {
        hx /= hl;
        hy /= hl;
      }
      a.headX[i] = hx;
      a.headY[i] = hy;
    }
  }

  /** Counts how long each agent has been held up while trying to walk; starts and ends squeezing through. */
  private updateStuck(): void {
    const a = this.agents;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const s = a.stuck[i] as number;
      if (s < 0) {
        a.stuck[i] = s + TICK_SECONDS < 0 ? s + TICK_SECONDS : 0;
        continue;
      }
      const want = this.want[i] as number;
      if (want <= 0 || this.collides[i] !== 1) {
        a.stuck[i] = 0;
        continue;
      }
      const dx = (a.x[i] as number) - (this.startX[i] as number);
      const dy = (a.y[i] as number) - (this.startY[i] as number);
      if (dx * dx + dy * dy >= 0.0625 * want * want) a.stuck[i] = 0;
      else a.stuck[i] = s + TICK_SECONDS >= STUCK_AFTER ? -SQUEEZE_TIME : s + TICK_SECONDS;
    }
  }

  /** Marks the crossings with a pedestrian on them (cars stop for them in the vehicle tick). */
  private countOnCrossings(): void {
    const a = this.agents;
    const w = this.world as VehicleWorld;
    w.pedOnCrossing.fill(0);
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const st = a.state[i] as number;
      const mode = a.mode[i] as number;
      if ((st !== AgentState.Walking && st !== AgentState.Queuing) || mode === Mode.ExitCar || mode === Mode.ToCar) continue;
      for (let c = 0; c < w.crossings.length; c++) {
        const cr = w.crossings[c] as { ax: number; ay: number; bx: number; by: number; half: number };
        const x = a.x[i] as number;
        const y = a.y[i] as number;
        const d = segmentDistance(x, y, cr.ax, cr.ay, cr.bx, cr.by);
        if (d <= cr.half) w.pedOnCrossing[c] = 1;
        else if (d <= cr.half + YIELD_KERB) {
          // Drivers also yield to someone about to step onto the crossing (D-083 R5): within 2 m of
          // it and walking towards it.
          const ahead = segmentDistance(x + (a.vx[i] as number) * 0.5, y + (a.vy[i] as number) * 0.5, cr.ax, cr.ay, cr.bx, cr.by);
          if (ahead < d - 0.1 && w.pedOnCrossing[c] === 0) w.pedOnCrossing[c] = 2;
        }
      }
    }
  }

  /** Straight move ignoring the walking grid (inside a parking lot); true once the target is reached. */
  private straightOffGrid(i: number, tx: number, ty: number, speed: number): boolean {
    const a = this.agents;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const dx = tx - x;
    const dy = ty - y;
    const len = Math.sqrt(dx * dx + dy * dy);
    const step = speed * TICK_SECONDS;
    // Within a body's width of a waypoint counts as there (and steps onto it): two people heading
    // for the same point are kept apart by personal space and could otherwise never both reach it.
    let there = step >= len - OFF_GRID_REACHED;
    const ux = len > 1e-9 ? dx / len : 0;
    const uy = len > 1e-9 ? dy / len : 0;
    // Around cars (D-083); other people are kept apart by the correction passes only, as before.
    if (!there) this.want[i] = step;
    this.steerX = ux;
    this.steerY = uy;
    if (this.carBodies !== null && this.carBodies.size > 0) this.steerCars(i, ux, uy, speed, len);
    const sx = this.steerX;
    const sy = this.steerY;
    if (there && (sx !== ux || sy !== uy)) there = false;
    const nx = there ? tx : x + sx * step;
    const ny = there ? ty : y + sy * step;
    a.vx[i] = (nx - x) / TICK_SECONDS;
    a.vy[i] = (ny - y) / TICK_SECONDS;
    a.x[i] = nx;
    a.y[i] = ny;
    return there;
  }

  private still(i: number): void {
    this.agents.vx[i] = 0;
    this.agents.vy[i] = 0;
  }

  /** Moves agent i to (nx, ny) if that point is walkable; reports success. */
  private tryMove(i: number, nx: number, ny: number): boolean {
    if (!this.model.grid.isWalkableAt(nx, ny)) return false;
    const a = this.agents;
    if (this.crossingWait && this.waitsAtCrossing(a.x[i] as number, a.y[i] as number, nx, ny)) return false;
    a.vx[i] = (nx - (a.x[i] as number)) / TICK_SECONDS;
    a.vy[i] = (ny - (a.y[i] as number)) / TICK_SECONDS;
    a.x[i] = nx;
    a.y[i] = ny;
    return true;
  }

  /** One step along a flow field at the given speed; true if the agent moved. */
  private follow(i: number, field: FlowField, speed: number): boolean {
    const a = this.agents;
    const grid = this.model.grid;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const next = field.next[grid.cellAt(x, y)] ?? -1;
    if (next < 0) {
      this.still(i);
      return false;
    }
    let tx = grid.centreX(next) + (a.offsetX[i] as number);
    let ty = grid.centreY(next) + (a.offsetY[i] as number);
    let dx = tx - x;
    let dy = ty - y;
    let len = Math.sqrt(dx * dx + dy * dy);
    // Meander and the pull towards the group's leader (behaviour.ts): the target moves sideways.
    const lateral = this.lateral;
    const pullX = this.pullX;
    const pullY = this.pullY;
    this.lateral = 0;
    this.pullX = 0;
    this.pullY = 0;
    if ((lateral !== 0 || pullX !== 0 || pullY !== 0) && len > 1e-9) {
      const px = -dy / len;
      const py = dx / len;
      let shift = lateral + pullX * px + pullY * py;
      if (shift > MAX_LATERAL) shift = MAX_LATERAL;
      else if (shift < -MAX_LATERAL) shift = -MAX_LATERAL;
      const sx = tx + px * shift;
      const sy = ty + py * shift;
      if (grid.isWalkableAt(sx, sy)) {
        tx = sx;
        ty = sy;
        dx = tx - x;
        dy = ty - y;
        len = Math.sqrt(dx * dx + dy * dy);
      }
    }
    const step = speed * TICK_SECONDS;
    if (len <= 1e-9) {
      this.still(i);
      return false;
    }
    const f = step / len;
    this.want[i] = step;
    this.steer(i, dx / len, dy / len, speed);
    const sx = this.steerX;
    const sy = this.steerY;
    const steered = sx * len !== dx || sy * len !== dy;
    if (steered && this.tryMove(i, x + sx * step, y + sy * step)) return true;
    if (this.tryMove(i, x + dx * f, y + dy * f)) return true;
    if (this.tryMove(i, tx, ty)) return true;
    if (this.tryMove(i, x + dx * f, y)) return true;
    if (this.tryMove(i, x, y + dy * f)) return true;
    this.still(i);
    return false;
  }

  /** Straight move towards a target at the given speed (steering around people if `avoid`); true once the target is reached. */
  private straight(i: number, tx: number, ty: number, speed: number, avoid: boolean): boolean {
    const a = this.agents;
    const x = a.x[i] as number;
    const y = a.y[i] as number;
    const dx = tx - x;
    const dy = ty - y;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len <= SLOT_REACHED) {
      this.still(i);
      return true;
    }
    const step = speed * TICK_SECONDS;
    if (avoid) this.want[i] = step < len ? step : len;
    if (step >= len) {
      if (this.tryMove(i, tx, ty)) return true;
    } else {
      if (avoid) {
        this.steer(i, dx / len, dy / len, speed);
        if ((this.steerX * len !== dx || this.steerY * len !== dy) && this.tryMove(i, x + this.steerX * step, y + this.steerY * step)) return false;
      }
      if (this.tryMove(i, x + (dx * step) / len, y + (dy * step) / len)) return false;
    }
    // Blocked (should not happen on a walkable queue line): fall back to the lane's flow field.
    const lane = a.lane[i] as number;
    if (lane >= 0) this.follow(i, (this.model.lanes[lane] as LaneGeometry).field, speed);
    else this.still(i);
    return false;
  }

  /** 4. Density for the next tick's speeds. */
  private updateDensity(): void {
    const a = this.agents;
    const g = this.densityGrid;
    g.clear();
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      const s = a.state[i] as number;
      // People walking inside a parking lot are off the walking grid and not counted.
      if ((s === AgentState.Walking || s === AgentState.Queuing || s === AgentState.InService) && a.mode[i] !== Mode.ExitCar && a.mode[i] !== Mode.ToCar) g.add(a.x[i] as number, a.y[i] as number);
    }
    g.finish();
  }

  /** 5. Metric sampling. */
  private sample(): void {
    // Only active cells can be non-zero; adding 0 elsewhere would change nothing.
    const g = this.densityGrid;
    const d = g.density;
    const active = g.active;
    for (let k = 0; k < g.activeCount; k++) {
      const c = active[k] as number;
      const v = d[c] as number;
      this.densitySum[c] = (this.densitySum[c] as number) + v * TICK_SECONDS;
      if (v > (this.densityMax[c] as number)) this.densityMax[c] = v;
      if (v <= 0) continue;
      // Fruin walkway level of service (HCM thresholds in m² per person, as people per m²).
      const los = v < LOS_RHO[0]! ? 0 : v < LOS_RHO[1]! ? 1 : v < LOS_RHO[2]! ? 2 : v < LOS_RHO[3]! ? 3 : v < LOS_RHO[4]! ? 4 : 5;
      this.losSeconds[los] = (this.losSeconds[los] as number) + TICK_SECONDS;
      if (los >= 4) this.losBad[c] = (this.losBad[c] as number) + TICK_SECONDS;
    }
    this.densityTime += TICK_SECONDS;
    if ((this.sim.tick + 1) % this.sampleTicks === 0) {
      for (let l = 0; l < this.model.lanes.length; l++) (this.queueSeries[l] as number[]).push(this.bank.queueLength(l));
      this.sampleWaitingOutside();
    }
  }

  /**
   * People waiting outside the lanes (D-083 R9): walking towards their stage's lanes, not committed
   * yet, within WAITING_OUTSIDE_RANGE metres of them and slower than 0.3 m/s (the crowd standing
   * in front of the gates).
   */
  private sampleWaitingOutside(): void {
    const a = this.agents;
    const grid = this.model.grid;
    let count = 0;
    for (let k = 0; k < this.activeCount; k++) {
      const i = this.active[k] as number;
      if (a.state[i] !== AgentState.Walking || a.mode[i] !== Mode.Approach) continue;
      const vx = a.vx[i] as number;
      const vy = a.vy[i] as number;
      if (vx * vx + vy * vy >= 0.09) continue;
      const set = this.model.stageSets[a.stageSet[i] as number];
      if (set === undefined || set.field.distanceAt(grid.cellAt(a.x[i] as number, a.y[i] as number)) > WAITING_OUTSIDE_RANGE) continue;
      count++;
    }
    if (count > this.waitingOutsideMax) {
      this.waitingOutsideMax = count;
      this.waitingOutsideAt = this.sim.now;
    }
  }

  // --- Metrics ---

  /** Total wait of agent i so far: completed stage waits plus the current one. */
  private waitOf(i: number): number {
    const a = this.agents;
    const ws = a.waitStart[i] as number;
    return (a.totalWait[i] as number) + (Number.isNaN(ws) ? 0 : this.sim.now - ws);
  }

  metrics(): RunMetrics {
    const a = this.agents;
    const now = this.sim.now;
    const split = this.eventStartAt;
    const lanes: LaneReport[] = this.model.lanes.map((l) => {
      const el = this.model.elements[l.element] as LaneElement;
      const raw = this.bank.metrics(l.id);
      const preOpen = Math.min(Math.max(0, this.gatesOpenAt - raw.windowStart), raw.windowEnd - raw.windowStart);
      const waits = this.bank.waits(l.id);
      const starts = this.bank.starts(l.id);
      const queueWaits = this.queueWaits[l.id] as number[];
      const period = (side: "before" | "after"): LanePeriod => {
        const w: number[] = [];
        const q: number[] = [];
        for (let k = 0; k < waits.length; k++) {
          if (((starts[k] as number) < (split as number)) === (side === "before")) {
            w.push(waits[k] as number);
            q.push(queueWaits[k] as number);
          }
        }
        const ws = waitStats(w);
        return { started: ws.count, meanWait: ws.mean, p95Wait: ws.p95, maxWait: ws.max, queueWait: waitStats(q), utilisation: this.bank.periodUtilisation(l.id, side) };
      };
      return {
        laneId: l.id,
        elementId: el.id,
        elementKind: el.kind,
        laneIndex: l.laneIndex,
        manual: l.manual,
        laneType: l.manual ? "manual" : "regular",
        metrics: { ...raw, failedTime: Math.max(0, raw.failedTime - preOpen) },
        queueWait: waitStats(queueWaits),
        beforeStart: split === null ? null : period("before"),
        afterStart: split === null ? null : period("after"),
        throughput: [...(this.throughput[l.id] as number[])],
        queueLength: [...(this.queueSeries[l.id] as number[])],
      };
    });
    const elements = this.model.elements.map((el) => this.elementReport(el));

    // Agents that have arrived, in arrival order (people out of cars arrive when they get out).
    const arrived: number[] = [];
    for (let k = 0; k < this.nextArrival; k++) arrived.push(this.order[k] as number);
    if (this.released.length > 0) {
      for (const i of this.released) arrived.push(i);
      arrived.sort((x, y) => (a.arrivalTime[x] as number) - (a.arrivalTime[y] as number) || x - y);
    }
    const allWaits: number[] = [];
    let waitSum = 0;
    for (const i of arrived) {
      if (a.state[i] === AgentState.TurnedAway) continue; // never reached a lane
      const w = this.waitOf(i);
      allWaits.push(w);
      waitSum += w;
    }

    // Peak arrival hour: 60-minute window on a 1-minute grid with the most arrivals (earliest wins).
    let peakStart = 0;
    let peakCount = 0;
    if (arrived.length > 0) {
      const first = a.arrivalTime[arrived[0] as number] as number;
      const last = a.arrivalTime[arrived[arrived.length - 1] as number] as number;
      let lo = 0;
      let hi = 0;
      for (let s = Math.floor(first / 60) * 60; s <= last; s += 60) {
        while (lo < arrived.length && (a.arrivalTime[arrived[lo] as number] as number) < s) lo++;
        while (hi < arrived.length && (a.arrivalTime[arrived[hi] as number] as number) < s + 3600) hi++;
        if (hi - lo > peakCount) {
          peakCount = hi - lo;
          peakStart = s;
        }
      }
    }
    const peakWaits: number[] = [];
    for (const i of arrived) {
      const t = a.arrivalTime[i] as number;
      if (t >= peakStart && t < peakStart + 3600 && a.state[i] !== AgentState.TurnedAway) peakWaits.push(this.waitOf(i));
    }

    const shareAt = this.parameters.shareInsideAt - this.timeOffset;
    let insideBy = 0;
    let outside = 0;
    let outsideArrived = 0;
    for (let i = 0; i < this.agentCount; i++) {
      if ((a.insideTime[i] as number) <= shareAt) insideBy++;
      const gs = a.gateStart[i] as number;
      if (this.eventStartAt !== null && (Number.isNaN(gs) || gs > this.eventStartAt)) {
        outside++;
        if ((a.arrivalTime[i] as number) <= this.eventStartAt) outsideArrived++;
      }
    }

    const dt = this.densityTime > 0 ? this.densityTime : 1;
    return {
      agentCount: this.agentCount,
      drained: this.isDrained,
      deadlock: this.isDeadlock,
      time: now + this.timeOffset,
      countsByState: this.countsByState(),
      unreachable: this.unreachable,
      lanes,
      elements,
      peakHour: {
        start: peakStart + this.timeOffset,
        end: peakStart + 3600 + this.timeOffset,
        arrivals: peakCount,
        p95Wait: percentileNearestRank(peakWaits, 0.95),
      },
      meanWait: allWaits.length > 0 ? waitSum / allWaits.length : 0,
      p95Wait: percentileNearestRank(allWaits, 0.95),
      shareInside: { time: this.parameters.shareInsideAt, share: this.agentCount > 0 ? insideBy / this.agentCount : 0 },
      stillOutsideAtStart: this.eventStartAt === null ? null : outside,
      arrivedButOutsideAtStart: this.eventStartAt === null ? null : outsideArrived,
      notYetArrivedAtStart: this.eventStartAt === null ? null : outside - outsideArrived,
      density: {
        cols: this.densityGrid.cols,
        rows: this.densityGrid.rows,
        cellSize: this.densityGrid.cellSize,
        mean: Array.from(this.densitySum, (v) => v / dt),
        max: Array.from(this.densityMax),
      },
      departures: this.departureMetrics(),
      parking: this.parkingMetrics(),
      crowd: {
        levelOfService: Array.from(this.losSeconds),
        worstMinutesAtEOrWorse: this.losBad.reduce((m, v) => (v > m ? v : m), 0) / 60,
        cellsAtEOrWorse: this.losBad.reduce((n, v) => (v >= 60 ? n + 1 : n), 0),
        waitingOutsideMax: this.waitingOutsideMax,
        waitingOutsideMaxAt: Number.isNaN(this.waitingOutsideAt) ? null : this.waitingOutsideAt + this.timeOffset,
        gaveUp: this.gaveUp,
        gateSwitches: this.gateSwitches,
      },
      parameters: this.parameters,
    };
  }

  private departureMetrics(): DepartureMetrics | null {
    if (!this.departuresOn) return null;
    const scenarioTime = (t: number) => (Number.isNaN(t) ? null : t + this.timeOffset);
    return {
      departedPeople: this.counts[AgentState.Departed] as number,
      departedCars: this.world === null ? 0 : (this.world.counts[AgentState.Departed] as number),
      firstDepartureAt: scenarioTime(this.firstDepartureAt),
      lastDepartureAt: scenarioTime(this.lastDepartureAt),
    };
  }

  /** Spec 4.5 Parking, from the vehicle world (times converted to scenario time). */
  private parkingMetrics(): ParkingMetrics | null {
    const w = this.world;
    if (w === null) return null;
    const r = w.report();
    const toScenario = (t: number) => (Number.isNaN(t) ? null : t + this.timeOffset);
    const eventEnd = this.eventEndAt + this.timeOffset;
    return {
      carCount: w.carCount,
      carCountsByState: Array.from(w.counts),
      carPeople: this.carPeople,
      turnedAwayCars: r.turnedAwayCars,
      divertedCars: r.divertedCars,
      turnedAwayPeople: this.carTurnedAwayPeople,
      maxSourceBacklog: r.maxBacklog,
      lots: w.lots.map((l, li) => {
        const st = (r.lots[li] as { state: Record<string, number>; occupancy: number[] }).state;
        const occupancy = (r.lots[li] as { occupancy: number[] }).occupancy;
        const emptyAt = toScenario(st.emptyAt as number);
        return {
          lotId: l.id,
          stalls: l.stallCount,
          parked: st.parked as number,
          maxOccupancy: st.maxOccupancy as number,
          occupancy,
          meanSearchTime: (st.parked as number) > 0 ? (st.searchSum as number) / (st.parked as number) : 0,
          turnedAway: st.turnedAway as number,
          divertedAway: st.divertedAway as number,
          divertedIn: st.divertedIn as number,
          closedAt: toScenario(st.closedAt as number),
          emptyAt,
          timeToEmpty: emptyAt === null ? null : emptyAt - eventEnd,
        };
      }),
      barriers: w.groups.map((g, gi) => {
        const q = r.queues[gi] as Record<string, number>;
        return {
          barrierId: g.id,
          kind: g.kind,
          lotId: g.lot >= 0 ? (w.lots[g.lot] as { id: string }).id : null,
          maxQueueCars: q.maxCars as number,
          maxQueueMetres: q.maxMetres as number,
          maxQueueAt: toScenario(q.maxAt as number),
          meanQueueMetres: (q.lastAt as number) > (q.firstAt as number) ? ((q.sumAtLast as number) - (q.sumAtFirst as number)) / ((q.lastAt as number) - (q.firstAt as number)) : 0,
          reachedPublicRoadAt: toScenario(q.reachedAt as number),
        };
      }),
      barrierLanes: r.laneGroup.map((gi, k) => {
        const g = w.groups[gi] as { id: string; kind: "entry" | "exit" };
        const laneId = this.pedLaneCount + k;
        return {
          laneId,
          barrierId: g.id,
          kind: g.kind,
          laneIndex: r.laneIndexInGroup[k] as number,
          metrics: this.bank.metrics(laneId),
          throughput: [...(r.laneThroughput[k] as number[])],
          queueLength: [...(r.laneQueueSeries[k] as number[])],
        };
      }),
    };
  }

  /**
   * Capacity against demand for one element (review E1). Capacity = regular lanes × 3600 / mean busy
   * time per person. Demand = people choosing the element per minute; its peak is the busiest
   * 60 minutes. Utilisation per throughput bin = busy / open time of the regular lanes; the peak and
   * "below 85%" use windows of utilisationWindowBins bins, so a single quiet minute does not count.
   */
  private elementReport(el: LaneElement): ElementReport {
    const bin = RUN_DEFAULTS.throughputBin;
    const busy: number[] = [];
    const open: number[] = [];
    for (const l of el.laneIds) {
      const b = this.bank.bins(l);
      for (let k = 0; k < b.busy.length; k++) busy[k] = (busy[k] ?? 0) + (b.busy[k] as number);
      for (let k = 0; k < b.open.length; k++) open[k] = (open[k] ?? 0) + (b.open[k] as number);
    }
    const bins = Math.max(busy.length, open.length);
    const utilisation: number[] = [];
    for (let k = 0; k < bins; k++) utilisation.push((open[k] ?? 0) > 0 ? (busy[k] ?? 0) / (open[k] as number) : 0);
    const w = RUN_DEFAULTS.utilisationWindowBins;
    const windowed: number[] = [];
    for (let k = 0; k < bins; k++) {
      let b = 0;
      let o = 0;
      for (let j = Math.max(0, k - w + 1); j <= k; j++) {
        b += busy[j] ?? 0;
        o += open[j] ?? 0;
      }
      windowed.push(o > 0 ? b / o : 0);
    }
    let peakK = -1;
    let peak = 0;
    for (let k = 0; k < bins; k++) {
      if ((windowed[k] as number) > peak) {
        peak = windowed[k] as number;
        peakK = k;
      }
    }
    let below = -1;
    if (peak >= RUN_DEFAULTS.reliefUtilisation) {
      for (let k = peakK + 1; k < bins; k++) {
        if ((windowed[k] as number) < RUN_DEFAULTS.reliefUtilisation) {
          below = k;
          break;
        }
      }
    }
    // Peak demand: the busiest 60 one-minute bins (earliest wins).
    const demand = this.demand[el.index] as number[];
    const span = Math.round(3600 / DEMAND_BIN);
    let peakDemand = 0;
    let peakDemandBin = -1;
    let sum = 0;
    for (let k = 0; k < demand.length; k++) {
      sum += demand[k] as number;
      if (k >= span) sum -= demand[k - span] as number;
      if (sum > peakDemand) {
        peakDemand = sum;
        peakDemandBin = Math.max(0, k - span + 1);
      }
    }
    const capacity = el.meanService > 0 ? (el.laneCount * 3600) / el.meanService : 0;
    return {
      elementId: el.id,
      kind: el.kind,
      laneCount: el.laneCount,
      meanBusyTime: el.meanService,
      capacityPerHour: capacity,
      peakDemandPerHour: peakDemand,
      peakDemandStart: peakDemandBin < 0 ? null : peakDemandBin * DEMAND_BIN + this.timeOffset,
      utilisation,
      peakUtilisation: peak,
      peakUtilisationAt: peakK < 0 ? null : (peakK + 1) * bin + this.timeOffset,
      below85At: below < 0 ? null : (below + 1) * bin + this.timeOffset,
    };
  }

  /**
   * Hash of the metrics over a fixed order (decision D-006). Booleans are 1/0, null is NaN.
   *   agentCount, drained, deadlock, time, unreachable, countsByState[0..9],
   *   for each lane in id order: laneIndex, manual, then LaneMetrics in the order
   *     arrivals, started, served, windowStart, windowEnd, meanWait, p95Wait, maxWait, meanQueue,
   *     maxQueue, arrivalRate, utilisation, failedTime, queuedAtWindowEnd, littleLawError,
   *   then throughput.length and its values, queueLength.length and its values,
   *   queueWait (count, mean, p95, max), then beforeStart and afterStart: NaN if null, else
   *     started, meanWait, p95Wait, maxWait, queueWait (count, mean, p95, max), utilisation;
   *   for each element in model order: laneCount, meanBusyTime, capacityPerHour,
   *     peakDemandPerHour, peakDemandStart, utilisation.length and its values, peakUtilisation,
   *     peakUtilisationAt, below85At;
   *   peakHour start, end, arrivals, p95Wait; meanWait, p95Wait; shareInside time, share;
   *   stillOutsideAtStart, arrivedButOutsideAtStart, notYetArrivedAtStart;
   *   density cols, rows, cellSize, every mean value, every max value;
   *   then, only if departures is not null: departedPeople, departedCars, firstDepartureAt,
   *     lastDepartureAt;
   *   then, only if parking is not null: carCount, carCountsByState[0..9], carPeople,
   *     turnedAwayCars, divertedCars, turnedAwayPeople, maxSourceBacklog; for each lot in venue
   *     order: stalls, parked, maxOccupancy, occupancy.length and its values, meanSearchTime,
   *     turnedAway, divertedAway, divertedIn, closedAt, emptyAt, timeToEmpty; for each barrier in
   *     venue order: maxQueueCars, maxQueueMetres, maxQueueAt, meanQueueMetres, reachedPublicRoadAt;
   *     for each barrier lane in lane id order: laneIndex, the 15 LaneMetrics values (as for
   *     pedestrian lanes), throughput.length and its values, queueLength.length and its values.
   * A run without cars and without departures therefore hashes exactly the numbers it did before
   * Phase 3. The parameters are not hashed: they are inputs, stored alongside.
   */
  metricsHash(): string {
    return hashMetrics(this.metrics());
  }

  serviceLog(): ServiceRecord[] {
    return this.bank.serviceLog();
  }

  // --- Checkpoints (review C1) ---

  saveCheckpoint(): RunCheckpoint {
    const sim = this.sim.saveState();
    const events = sim.events;
    const agents: Record<string, Float64Array | Int32Array | Uint8Array> = {};
    for (const name of AGENT_ARRAYS) agents[name] = this.agents[name].slice();
    return {
      version: 1,
      seed: this.seed,
      agentCount: this.agentCount,
      laneCount: this.model.lanes.length,
      time: sim.now,
      scalars: Float64Array.from([
        sim.ticks,
        sim.now,
        sim.nextSeq,
        this.nextArrival,
        this.gatesAreOpen ? 1 : 0,
        this.pendingActions,
        this.densityTime,
        this.lastProgress,
        this.unreachable,
        this.isDone ? 1 : 0,
        this.isDrained ? 1 : 0,
        this.isDeadlock ? 1 : 0,
        this.depPtr,
        this.firstDepartureAt,
        this.lastDepartureAt,
        this.carTurnedAwayPeople,
        this.gaveUp,
        this.gateSwitches,
        this.waitingOutsideMax,
        this.waitingOutsideAt,
        ...this.losSeconds,
      ]),
      counts: this.counts.slice(),
      laneFailed: this.laneFailed.slice(),
      agents,
      groupLane: this.groupLane.slice(),
      groupLaneSet: this.groupLaneSet.slice(),
      events: {
        time: Float64Array.from(events, (e) => e.time),
        kind: Int32Array.from(events, (e) => e.kind),
        id: Int32Array.from(events, (e) => e.id),
        seq: Float64Array.from(events, (e) => e.seq),
        payload: Float64Array.from(events, (e) => e.payload),
      },
      lanes: this.bank.save(),
      queueSeries: packSeries(this.queueSeries),
      throughput: packSeries(this.throughput),
      queueWaits: packSeries(this.queueWaits),
      demand: packSeries(this.demand),
      densitySum: this.densitySum.slice(),
      densityMax: this.densityMax.slice(),
      losBad: this.losBad.slice(),
      released: Int32Array.from(this.released),
      vehicles: this.world === null ? null : this.world.save(),
    };
  }

  /** Overwrites this freshly created run's state with a checkpoint taken from a run of the same venue and scenario. */
  restore(cp: RunCheckpoint): void {
    this.carBodiesFresh = false;
    if (cp.version !== 1 || cp.seed !== this.seed || cp.agentCount !== this.agentCount || cp.laneCount !== this.model.lanes.length) {
      throw new RangeError("The checkpoint was taken from a different venue or scenario");
    }
    const sc = cp.scalars;
    const events = [];
    for (let k = 0; k < cp.events.time.length; k++) {
      events.push({ time: cp.events.time[k] as number, kind: cp.events.kind[k] as number, id: cp.events.id[k] as number, seq: cp.events.seq[k] as number, payload: cp.events.payload[k] as number });
    }
    this.sim.restoreState({ ticks: sc[0] as number, now: sc[1] as number, nextSeq: sc[2] as number, events });
    this.nextArrival = sc[3] as number;
    this.gatesAreOpen = sc[4] === 1;
    this.pendingActions = sc[5] as number;
    this.densityTime = sc[6] as number;
    this.lastProgress = sc[7] as number;
    this.unreachable = sc[8] as number;
    this.isDone = sc[9] === 1;
    this.isDrained = sc[10] === 1;
    this.isDeadlock = sc[11] === 1;
    this.depPtr = sc[12] as number;
    this.firstDepartureAt = sc[13] as number;
    this.lastDepartureAt = sc[14] as number;
    this.carTurnedAwayPeople = sc[15] as number;
    this.gaveUp = sc[16] as number;
    this.gateSwitches = sc[17] as number;
    this.waitingOutsideMax = sc[18] as number;
    this.waitingOutsideAt = sc[19] as number;
    for (let k = 0; k < 6; k++) this.losSeconds[k] = sc[20 + k] as number;
    this.released.length = 0;
    for (const i of cp.released) this.released.push(i);
    if (this.world !== null) {
      if (cp.vehicles === null) throw new RangeError("The checkpoint has no vehicle state");
      this.world.restore(cp.vehicles);
    }
    this.counts.set(cp.counts);
    this.laneFailed.set(cp.laneFailed);
    for (const name of AGENT_ARRAYS) {
      const src = cp.agents[name];
      if (src === undefined) throw new RangeError(`The checkpoint has no agent array "${name}"`);
      (this.agents[name] as Float64Array).set(src as Float64Array);
    }
    this.groupLane.set(cp.groupLane);
    this.groupLaneSet.set(cp.groupLaneSet);
    this.bank.restore(cp.lanes);
    unpackSeries(cp.queueSeries, this.queueSeries);
    unpackSeries(cp.throughput, this.throughput);
    unpackSeries(cp.queueWaits, this.queueWaits);
    unpackSeries(cp.demand, this.demand);
    this.densitySum.set(cp.densitySum);
    this.densityMax.set(cp.densityMax);
    this.losBad.set(cp.losBad);
    this.activeCount = 0;
    this.activeStale = false;
    const added: number[] = [];
    for (let i = 0; i < this.agentCount; i++) {
      const st = this.agents.state[i] as number;
      if (st === AgentState.Walking || st === AgentState.Queuing || st === AgentState.InService) added.push(i);
    }
    this.refreshActive(added);
    // The density grid is a pure function of the positions at the end of the last tick.
    this.updateDensity();
  }
}

/**
 * A run's complete dynamic state at a tick boundary, as a plain object of typed arrays (cheap to
 * structured-clone or transfer from a Web Worker). Everything static (grid, flow fields, personal
 * draws) is rebuilt from the venue and scenario by restoreRun().
 */
export interface RunCheckpoint {
  readonly version: 1;
  readonly seed: number;
  readonly agentCount: number;
  readonly laneCount: number;
  /** Engine time of the checkpoint (seconds from the start of the run). */
  readonly time: number;
  /** ticks, now, nextSeq, nextArrival, gatesAreOpen, pendingActions, densityTime, lastProgress, unreachable, done, drained, deadlock, depPtr, firstDepartureAt, lastDepartureAt, carTurnedAwayPeople. */
  readonly scalars: Float64Array;
  readonly counts: Int32Array;
  readonly laneFailed: Uint8Array;
  /** Every AgentStore array by name (AGENT_ARRAYS). */
  readonly agents: Readonly<Record<string, Float64Array | Int32Array | Uint8Array>>;
  readonly groupLane: Int32Array;
  readonly groupLaneSet: Int32Array;
  /** The event queue in heap order. */
  readonly events: { time: Float64Array; kind: Int32Array; id: Int32Array; seq: Float64Array; payload: Float64Array };
  readonly lanes: LaneBankState;
  readonly queueSeries: PackedSeries;
  readonly throughput: PackedSeries;
  readonly queueWaits: PackedSeries;
  readonly demand: PackedSeries;
  readonly densitySum: Float64Array;
  readonly densityMax: Float64Array;
  /** Seconds each density cell spent at level of service E or F (D-083). */
  readonly losBad: Float64Array;
  /** People who got out of cars, in order. */
  readonly released: Int32Array;
  /** The vehicle world's state, null for a run without cars. */
  readonly vehicles: VehicleState | null;
}

/** Lists of numbers concatenated: list k is data[offsets[k] .. offsets[k + 1]). */
export interface PackedSeries {
  readonly data: Float64Array;
  readonly offsets: Int32Array;
}

function packSeries(lists: readonly (readonly number[])[]): PackedSeries {
  const offsets = new Int32Array(lists.length + 1);
  for (let k = 0; k < lists.length; k++) offsets[k + 1] = (offsets[k] as number) + (lists[k] as readonly number[]).length;
  const data = new Float64Array(offsets[lists.length] as number);
  for (let k = 0; k < lists.length; k++) data.set(lists[k] as readonly number[], offsets[k] as number);
  return { data, offsets };
}

function unpackSeries(p: PackedSeries, into: number[][]): void {
  if (p.offsets.length !== into.length + 1) throw new RangeError("The checkpoint does not match this run");
  for (let k = 0; k < into.length; k++) {
    const list = into[k] as number[];
    list.length = 0;
    for (let i = p.offsets[k] as number; i < (p.offsets[k + 1] as number); i++) list.push(p.data[i] as number);
  }
}

/** Count, mean, nearest-rank p95 and max of a list of waits. */
function waitStats(values: readonly number[]): WaitStats {
  let sum = 0;
  let max = 0;
  for (const v of values) {
    sum += v;
    if (v > max) max = v;
  }
  return { count: values.length, mean: values.length > 0 ? sum / values.length : 0, p95: percentileNearestRank(values, 0.95), max };
}

/** The entries of an object whose value is not undefined (so they can override defaults in a spread). */
function definedOnly<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(o) as (keyof T)[]) if (o[key] !== undefined) out[key] = o[key];
  return out;
}

/**
 * Splits agents [from, to) into groups of consecutive ids. Each group's size is drawn by its first
 * member (the leader) from the relative frequencies `sizes` (sizes[k] for k + 1 people), cut short
 * at `to`. Every member's group[] entry is set to the leader's id.
 */
function formGroups(group: Int32Array, from: number, to: number, sizes: readonly number[], seed: number): void {
  let total = 0;
  for (const w of sizes) total += w;
  let i = from;
  while (i < to) {
    const size = sizes.length > 1 && total > 0 ? 1 + sampleCategorical(uniform(seed, RandomStream.GroupSize, i, 0), sizes) : 1;
    const end = Math.min(to, i + size);
    for (let j = i; j < end; j++) group[j] = i;
    i = end;
  }
}

function hashPeriod(h: Float64Hasher, p: LanePeriod | null): void {
  if (p === null) {
    h.add(NaN);
    return;
  }
  h.add(p.started).add(p.meanWait).add(p.p95Wait).add(p.maxWait);
  h.add(p.queueWait.count).add(p.queueWait.mean).add(p.queueWait.p95).add(p.queueWait.max).add(p.utilisation);
}

const nullToNaN = (v: number | null): number => (v === null ? NaN : v);

export function hashMetrics(m: RunMetrics): string {
  const h = new Float64Hasher();
  h.add(m.agentCount)
    .add(m.drained ? 1 : 0)
    .add(m.deadlock ? 1 : 0)
    .add(m.time)
    .add(m.unreachable)
    .addAll(m.countsByState);
  for (const l of m.lanes) {
    const x = l.metrics;
    h.add(l.laneIndex).add(l.manual ? 1 : 0);
    h.add(x.arrivals).add(x.started).add(x.served).add(x.windowStart).add(x.windowEnd).add(x.meanWait).add(x.p95Wait).add(x.maxWait);
    h.add(x.meanQueue).add(x.maxQueue).add(x.arrivalRate).add(x.utilisation).add(x.failedTime).add(x.queuedAtWindowEnd).add(x.littleLawError);
    h.add(l.throughput.length).addAll(l.throughput).add(l.queueLength.length).addAll(l.queueLength);
    h.add(l.queueWait.count).add(l.queueWait.mean).add(l.queueWait.p95).add(l.queueWait.max);
    hashPeriod(h, l.beforeStart);
    hashPeriod(h, l.afterStart);
  }
  for (const e of m.elements) {
    h.add(e.laneCount).add(e.meanBusyTime).add(e.capacityPerHour).add(e.peakDemandPerHour).add(nullToNaN(e.peakDemandStart));
    h.add(e.utilisation.length).addAll(e.utilisation).add(e.peakUtilisation).add(nullToNaN(e.peakUtilisationAt)).add(nullToNaN(e.below85At));
  }
  h.add(m.peakHour.start).add(m.peakHour.end).add(m.peakHour.arrivals).add(m.peakHour.p95Wait);
  h.add(m.meanWait).add(m.p95Wait).add(m.shareInside.time).add(m.shareInside.share);
  h.add(nullToNaN(m.stillOutsideAtStart)).add(nullToNaN(m.arrivedButOutsideAtStart)).add(nullToNaN(m.notYetArrivedAtStart));
  h.add(m.density.cols).add(m.density.rows).add(m.density.cellSize).addAll(m.density.mean).addAll(m.density.max);
  const d = m.departures;
  if (d !== null) h.add(d.departedPeople).add(d.departedCars).add(nullToNaN(d.firstDepartureAt)).add(nullToNaN(d.lastDepartureAt));
  const p = m.parking;
  if (p !== null) {
    h.add(p.carCount).addAll(p.carCountsByState).add(p.carPeople).add(p.turnedAwayCars).add(p.divertedCars).add(p.turnedAwayPeople).add(p.maxSourceBacklog);
    for (const l of p.lots) {
      h.add(l.stalls).add(l.parked).add(l.maxOccupancy).add(l.occupancy.length).addAll(l.occupancy).add(l.meanSearchTime);
      h.add(l.turnedAway).add(l.divertedAway).add(l.divertedIn).add(nullToNaN(l.closedAt)).add(nullToNaN(l.emptyAt)).add(nullToNaN(l.timeToEmpty));
    }
    for (const b of p.barriers) h.add(b.maxQueueCars).add(b.maxQueueMetres).add(nullToNaN(b.maxQueueAt)).add(b.meanQueueMetres).add(nullToNaN(b.reachedPublicRoadAt));
    for (const l of p.barrierLanes) {
      const x = l.metrics;
      h.add(l.laneIndex);
      h.add(x.arrivals).add(x.started).add(x.served).add(x.windowStart).add(x.windowEnd).add(x.meanWait).add(x.p95Wait).add(x.maxWait);
      h.add(x.meanQueue).add(x.maxQueue).add(x.arrivalRate).add(x.utilisation).add(x.failedTime).add(x.queuedAtWindowEnd).add(x.littleLawError);
      h.add(l.throughput.length).addAll(l.throughput).add(l.queueLength.length).addAll(l.queueLength);
    }
  }
  const c = m.crowd;
  if (c !== undefined) h.addAll(c.levelOfService).add(c.worstMinutesAtEOrWorse).add(c.cellsAtEOrWorse).add(c.waitingOutsideMax).add(nullToNaN(c.waitingOutsideMaxAt)).add(c.gaveUp).add(c.gateSwitches);
  return h.digest();
}

/** Distance from (px, py) to the segment a–b. */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  const x = ax + dx * t - px;
  const y = ay + dy * t - py;
  return Math.sqrt(x * x + y * y);
}

/** Creates a pedestrian run of `scenario` on `venue`. All work that does not change over time (grid, flow fields, personal draws) happens here. */
export function createRun(venue: Venue, scenario: Scenario, options?: RunOptions): Run {
  return new PedestrianRun(venue, scenario, options);
}

/**
 * Recreates a run from a checkpoint taken with run.saveCheckpoint() on the same venue, scenario and
 * options. Stepping it on gives bit-identical results to the run the checkpoint came from.
 */
export function restoreRun(venue: Venue, scenario: Scenario, checkpoint: RunCheckpoint, options?: RunOptions): Run {
  const run = new PedestrianRun(venue, scenario, options);
  run.restore(checkpoint);
  return run;
}
