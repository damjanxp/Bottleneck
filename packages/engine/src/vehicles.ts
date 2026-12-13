/**
 * Cars and parking lots (spec 4.3 vehicles, 4.4 departures, 4.5 parking metrics, 6.5).
 *
 * The VehicleWorld owns every car. The pedestrian run (run.ts) owns the people, including the
 * occupants of the cars, and the shared LaneBank: barrier lanes are lanes of the same bank, with
 * ids after the pedestrian lanes, so barriers get exactly the same queueing core (logical FIFO,
 * exact service events, Little's law) as turnstiles.
 *
 * Life of a car (CarPhase):
 *
 *   Pending ─ arrival time ─▶ Backlog (waiting to get onto the road at its source)
 *     ─▶ ToEntry (driving to its lot's entry barrier)
 *     ─▶ AtEntry (committed to one barrier lane; stops at the stop line; served)
 *     ─▶ ToStall (drives along the aisles to its reserved stall's access point)
 *     ─▶ ParkingIn (turns into the stall; blocks the aisle for parkManoeuvre seconds)
 *     ─▶ Parked (occupants get out after carExitDelay; at departure they walk back and board)
 *     ─▶ PullOut (back on the aisle, blocking it for parkManoeuvre seconds)
 *     ─▶ ToExit ─▶ AtExit (served at an exit barrier lane) ─▶ ToSink (drives to a road end) ─▶ Done
 *
 * Car-following (simple, per lane): every edge lane keeps its cars in order, front first. Each tick
 * a car moves at the edge's free speed but never closer than carLength + carGap behind the car in
 * front (no overtaking within a lane), never past a stop line it must obey (a barrier it has not
 * been served at, its target, a crossing with a pedestrian on it), and never onto the next edge
 * unless that edge lane has room (spillback). Speed changes are instant; there is no acceleration.
 *
 * Reservations (review B5):
 *   - Road space: a car only enters an edge lane if it holds fewer cars than its storage
 *     (length / (carLength + carGap), at least 1) *and* the last car there is far enough ahead.
 *     From that moment the space is the car's: nobody else can take it.
 *   - Stalls: a car reserves its stall when it is admitted to the barrier's approach, before it is
 *     served at the entry barrier. A barrier only serves a car that holds a stall, so no car is
 *     ever inside a lot without one.
 *
 * No car drives into another (D-080): the front car of a lane keeps its gap to the car that has
 * just entered the next edge of its route (looking past short or empty edges), a car never moves
 * to a place where its body (carLength × 1.8 m) would overlap a car that goes before it (the car
 * ahead in its lane; on the same edge the car further along; at a junction the cars already past
 * it, then the one nearest to it; a strict order, so no two cars wait for each other), and a car
 * turning into or out of a stall blocks the opposite lane of a two-way aisle at its access point.
 * A car whose rear is still on the edge it came from is drawn along the chord from rear to front.
 *
 * Barrier lanes: a barrier sits on a road at a stop line. The last `barrierApproach` metres of road
 * before it are cut off as the *approach edge* and widened to the barrier's lane count. A car joins
 * a barrier lane (commits, review B3) when it enters the approach: it picks the lane with the fewest
 * committed cars among those with room, and stays in it. Its wait (Wq) runs from that commit to its
 * service start. It is *ready* once it stands at the stop line (and, at an entry, holds a stall).
 *
 * Overflow (A3): when a car reaches the approach of a full (or closed) lot it applies the lot's rule:
 * queue (it is admitted without a stall and waits at the barrier until a stall frees up),
 * divert (once, to the lot `divertTo`: the car is Diverted while driving there, and a second full lot
 * turns it away) or leave (TurnedAway). A turned-away car disappears from the road where it is.
 *
 * Counting (A4): cars have their own AgentState counts (carCountsByState); a car is Pending,
 * Driving, Diverted, Parked, Departed or TurnedAway. Its occupants are people in run.ts: Pending
 * while in the car, then pedestrians, then Driving once back aboard, then Departed.
 *
 * Queue length in metres: each tick, every car that is held up (moved less than half its free
 * distance because of the car in front, a barrier stop line or a full next edge) and is heading for
 * a barrier is a candidate. Sorted by driving distance to the stop line, the queue is the unbroken
 * chain from the stop line backwards: it ends at the first gap of more than 1.5 car spacings (so a
 * car held up somewhere else, e.g. behind a car pulling out of its stall, does not count). Its length
 * is the distance to the back of the last car in the chain, extended by the cars still waiting at a
 * source if the chain reaches back to that source. A car of the chain on a road marked publicRoad (or
 * that backlog at a source on one) means the queue has reached the public road.
 *
 * Everything iterates in id order (edges, lanes, cars within a lane front to back, sources, lots),
 * and all randomness is counter-based (RandomStream.BarrierTime, PlateMisread, SourceChoice), so
 * the results are deterministic.
 */

import type { BarrierServiceType, Distribution, OverflowRule, PaymentMode, Scenario, StallChoice, Venue } from "@bottleneck/schema";
import { PersonKind } from "./activity.ts";
import { AgentState as AgentStateEnum, AGENT_STATE_COUNT } from "./agents.ts";
import { exp } from "./detmath.ts";
import { normalInverseCdf, sampleCategorical } from "./distributions.ts";
import { toLocal, type LocalFrame } from "./geometry.ts";
import type { LaneBank, ServiceOutcome } from "./lanes.ts";
import { RandomStream as RandomStreamEnum, uniform } from "./rng.ts";
import { LANE_WIDTH, RoadNetwork, polylineLength, project, type Edge, type PolylineInput } from "./roadNetwork.ts";
import { distributionMoments, makeSampler, type Sampler } from "./sampling.ts";

const AgentState = { ...AgentStateEnum };
const RandomStream = { ...RandomStreamEnum };

// ---------------------------------------------------------------------------------------------
// Defaults (all assumed, spec section 5 and reviews E4/E5)
// ---------------------------------------------------------------------------------------------

const uniformDist = (min: number, max: number): Distribution => ({ kind: "uniform", min, max });

/** A card/cash payment mix: card with probability cardShare (review E5: card is faster). */
export function paymentMix(cardShare: number, card: Distribution, cash: Distribution): Distribution {
  if (cardShare >= 1) return card;
  if (cardShare <= 0) return cash;
  return {
    kind: "mixture",
    components: [
      { weight: cardShare, distribution: card as Exclude<Distribution, { kind: "mixture" }> },
      { weight: 1 - cardShare, distribution: cash as Exclude<Distribution, { kind: "mixture" }> },
    ],
  };
}

export const VEHICLE_DEFAULTS = {
  /** Share of payers paying by card at pay stations and pay-at-barrier exits. */
  cardShare: 0.7,
  /** Relative frequency of cars with 1, 2, 3, 4 people (spec 5, mean ≈ 2.1). */
  occupancy: [0.35, 0.35, 0.18, 0.12],
  carLength: 4.5,
  carGap: 2.5,
  carExitDelay: 20,
  carBoardDelay: 20,
  /** km/h */
  roadSpeed: 25,
  /**
   * km/h: the typical (modal) aisle speed. Measured aisle speeds average about 13 ft/s, roughly
   * 14 km/h (Ricker, The Traffic Design of Parking Garages, rosap.ntl.bts.gov/view/dot/16275), and
   * compliance with aisle speed limits is low (parking-lot safety report, osti.gov/servlets/purl/966268):
   * each driver drives the aisles at 8–18 km/h around this (triangular, AISLE_SPEED_RANGE).
   */
  aisleSpeed: 12,
  /** Metres of road before a barrier that form its (widened) approach. */
  barrierApproach: 30,
  /**
   * Seconds a car blocks the aisle turning into or out of a stall, if the scenario fixes it
   * (parameter parkManoeuvre). Otherwise each driver's times are drawn: see PARK_IN, PULL_OUT.
   */
  parkManoeuvre: 6,
  stallDepth: 5,
  crossingWidth: 4,
  misreadRate: 0.05,
  misreadFallback: uniformDist(15, 30),
  /**
   * Driver personas looking for a stall (D-083 R5). The kinds follow the parking-search literature
   * (Polak & Axhausen 1990; Krapivsky & Redner's meek and prudent drivers; row choice vs cruising,
   * INFORMS 1998; walking distance weighs more for older and less mobile people), but no study gives
   * shares: these are ASSUMED. Relative shares among drivers with nobody aboard who needs a short
   * walk: firstFree (meek: the first acceptable free stall passed on the way in), closest (prudent:
   * heads for the best free stall, loops if it was taken), rowPicker (picks an aisle, weighted towards
   * the best side, and takes its best free stall), easyParker (open stalls with free neighbours,
   * quick to the exit; a longer walk is fine) and nearDoor. A car carrying an older person, someone of
   * reduced mobility, a wheelchair user or a child is always nearDoor: the scenario's demographics
   * shift the mix. Above `searchAnyAbove` occupancy everyone but nearDoor drivers takes the first free
   * stall they pass.
   */
  driverPersonas: { firstFree: 0.35, closest: 0.25, rowPicker: 0.2, easyParker: 0.1, nearDoor: 0.1 },
  searchAnyAbove: 0.85,
} as const;

/** Barrier and payment service times (spec section 5; the payment splits follow review E5). */
export const BARRIER_SERVICE_TIMES = {
  /** Ticket entry 6–12 s (Arlington VA parking queue analysis; ParkingBoxx vendor figures). */
  entryTicket: uniformDist(6, 12),
  /** Licence-plate recognition 3–4 s (ParkingBoxx). */
  entryPlate: uniformDist(3, 4),
  /** Card at the entry (assumed). */
  entryCard: uniformDist(4, 8),
  /** Exit with a prepaid or validated ticket, a plate or a card (assumed). */
  exit: uniformDist(4, 8),
  /** Paying at the exit barrier 30–60 s (Arlington VA; ParkingBoxx); card the faster part (split assumed). */
  payAtBarrierCard: uniformDist(30, 45),
  payAtBarrierCash: uniformDist(40, 60),
  payStationCard: uniformDist(20, 35),
  payStationCash: uniformDist(35, 60),
} as const;

/** Suggested car share per event type (review E4, assumed); the scenario's carShare is what a run uses. */
export const CAR_SHARE_DEFAULTS = { fair: 0.55, concert: 0.35, stadium: 0.3, conference: 0.4 } as const;

/** Default service time of a barrier group. */
export function defaultBarrierServiceTime(kind: "entry" | "exit", type: BarrierServiceType, lotPayment: PaymentMode, cardShare: number): Distribution {
  if (type === "payAtBarrier" || (kind === "exit" && lotPayment === "payAtBarrier")) return paymentMix(cardShare, BARRIER_SERVICE_TIMES.payAtBarrierCard, BARRIER_SERVICE_TIMES.payAtBarrierCash);
  if (kind === "exit") return BARRIER_SERVICE_TIMES.exit;
  if (type === "plate") return BARRIER_SERVICE_TIMES.entryPlate;
  if (type === "card") return BARRIER_SERVICE_TIMES.entryCard;
  return BARRIER_SERVICE_TIMES.entryTicket;
}

export function defaultPayStationServiceTime(cardShare: number): Distribution {
  return paymentMix(cardShare, BARRIER_SERVICE_TIMES.payStationCard, BARRIER_SERVICE_TIMES.payStationCash);
}

// ---------------------------------------------------------------------------------------------
// Static model
// ---------------------------------------------------------------------------------------------

export const CarPhase = {
  Pending: 0,
  Backlog: 1,
  ToEntry: 2,
  AtEntry: 3,
  ToStall: 4,
  ParkingIn: 5,
  Parked: 6,
  PullOut: 7,
  ToExit: 8,
  AtExit: 9,
  ToSink: 10,
  Done: 11,
} as const;
const Phase = { ...CarPhase };

const OVERFLOW_QUEUE = 0;
const OVERFLOW_DIVERT = 1;
const OVERFLOW_LEAVE = 2;

const STOP_MARGIN = 0.5;
/**
 * Intelligent Driver Model (D-083 R5; Treiber, Hennecke & Helbing 2000), urban values (assumed):
 * minimum gap s₀, comfortable braking b, hardest braking, exponent 4; per driver a time headway in
 * [IDM_T_MIN, IDM_T_MAX] (kept behind a car, not up to a stop line) and a maximum acceleration in
 * [IDM_A_MIN, IDM_A_MAX]. A car within IDM_SNAP of a stop it is braking for at walking pace pulls up
 * to it. Acceleration and braking are set so a barrier queue moves up one car in about 5.5 s
 * including the reaction time (measured move-ups at barriers are about 3.5 s, Arlington VA queue
 * analysis; ParkingBoxx: ours is slower because cars stop 2.5 m apart and each driver reacts).
 */
const IDM_S0 = 2;
const IDM_B = 2;
const IDM_B_MAX = 8;
const IDM_T_MIN = 1;
const IDM_T_MAX = 2;
const IDM_A_MIN = 1.2;
const IDM_A_MAX = 2;
const IDM_SNAP = 0.5;
const AT_STOP = 1e-6;
/**
 * A car turning into or out of a stall sweeps across the aisle around the stall's access point (its
 * body reaches into the opposite lane): cars in the opposite lane keep their front this far before
 * the access point (the swing of a turning car's front corner, about 2.3 m, plus 0.7 m).
 */
const MANOEUVRE_CLEAR = 3;
/** Places along a stall manoeuvre checked for other cars before it starts (fractions of the path). */
const SWEEP_SAMPLES = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] as const;
/** Room (m) kept between a manoeuvre's sampled poses and other cars, for the poses between the samples. */
const SWEEP_PAD = 0.2;
/**
 * Junctions (D-083 R5): a car may only drive past the stop line of a junction (JUNCTION_MARGIN
 * metres plus the half width of the crossing roads before it) once it holds the junction; a car
 * holds it until its rear is RELEASE_MARGIN metres past the junction on its new edge.
 */
const JUNCTION_MARGIN = 1;
const RELEASE_MARGIN = 1;
/** Driver personas searching for a stall (D-083 R5, stream ParkingSearch; see VEHICLE_DEFAULTS.driverPersonas). */
export const DriverPersona = { FirstFree: 0, Closest: 1, RowPicker: 2, EasyParker: 3, NearDoor: 4 } as const;
/** Easy parkers: seconds of extra drive they accept per taken neighbouring stall (assumed). */
const EASY_NEIGHBOUR = 6;
/** Stalls whose centres are closer than this are neighbours (m). */
const NEIGHBOUR_DIST = 3.5;
/** Per-driver aisle speed as a factor of the aisle speed: triangular min, mode, max (8–18 km/h around 12, see VEHICLE_DEFAULTS.aisleSpeed). */
const AISLE_SPEED_RANGE = [8 / 12, 1, 18 / 12] as const;
/**
 * Reaction time (s) before a standing car moves off once it may (the car ahead has left, the line
 * is clear): uniform 0.7–1.5 s per driver (assumed). It makes the start-up wave of real queues.
 */
const REACTION_MIN = 0.7;
const REACTION_MAX = 1.5;
/**
 * Stall manoeuvre times (s), lognormal per driver: [median, sigma of the log]. Turning into a 45°
 * stall takes about 7.5 s on average; into a perpendicular stall over 20 s is common where aisles
 * are narrow, with an 85th percentile above 50 s; leaving takes much less (MDPI Sensors 2025,
 * Catania campus, mdpi.com/1424-8220/26/6/1911). Narrow stalls and aisles add back-and-fill moves
 * (Ricker). The medians and sigmas for standard-width aisles here are ASSUMED from those figures.
 */
const PARK_IN = { perpendicular: [12, 0.6], angled: [7, 0.3] } as const;
const PULL_OUT = { perpendicular: [7, 0.4], angled: [5, 0.3] } as const;
/**
 * Drivers who reverse into a perpendicular stall: slower in, quicker out (Safety effects of parking
 * maneuvers, ScienceDirect). Share and factors assumed.
 */
const REVERSE_IN_SHARE = 0.15;
const REVERSE_IN_FACTOR = 1.6;
const REVERSE_OUT_FACTOR = 0.6;
/**
 * Yielding to someone waiting at the kerb of an uncontrolled (zebra) crossing is low: 16% of drivers
 * in a Milwaukee study (60 of 364), about 39–45% on a campus (Minnesota study, arXiv 2312.15113);
 * drivers yield less above about 40 km/h and more in car parks. Per driver and crossing: these
 * shares (ASSUMED from those figures). Someone already on the crossing is always stopped for.
 */
const YIELD_ROAD = 0.3;
const YIELD_CAR_PARK = 0.6;
/**
 * A driver who has stopped at the line for someone about to step on drives on if that person has not
 * stepped on after this many seconds (ASSUMED; people standing by the kerb are not all waiting to cross).
 */
const YIELD_PATIENCE = 5;
/** A person waiting at the kerb crosses only if no non-yielding car arrives within this many seconds (assumed gap acceptance). */
const CROSS_GAP = 4;
/** Share of drivers who leave a gap for people when queueing out of an aisle (assumed), and the gap (m). */
const COURTESY_SHARE = 0.1;
const COURTESY_GAP = 2.5;
/** A driver kept from turning into its stall for this long (s) looks for another one. */
const STALL_GIVE_UP = 20;
/** Near-the-door drivers keep looking for a stall near the door through this many choices. */
const SEARCH_DESPERATE_NEAR = 6;
/** A searching driver held at the head of a jam this long (s) looks for a stall it can reach another way (assumed). */
const STUCK_REROUTE = 30;
/** A driver can tell whether a stall is free within this distance (m; across an open lot, over the roofs of parked cars; assumed). */
const SEARCH_SEE = 50;
/** A driver sees free stalls this far ahead along its aisle (m). */
const SEARCH_LOOK = 12;
/** After this many stall choices that someone else took first, a driver takes any free stall it passes. */
const SEARCH_DESPERATE = 3;
/** Width of a car's body for the overlap check (the length is the carLength setting). */
const CAR_WIDTH = 1.8;
/** Cars within this many metres of a junction are checked against the cars on its other edges. */
const NEAR_JUNCTION = 10;

export interface BarrierGroup {
  readonly index: number;
  readonly id: string;
  readonly name: string;
  readonly kind: "entry" | "exit";
  readonly road: number;
  /** Lot the barrier belongs to (from the lots' barrier lists), −1 if none. */
  lot: number;
  readonly laneCount: number;
  /** LaneBank lane ids, lane-index order. */
  readonly laneIds: number[];
  /** Approach edge and the stop line's offset on it. */
  readonly edge: number;
  readonly stopPos: number;
  readonly serviceType: BarrierServiceType;
  serviceTime: Distribution;
  readonly misreadRate: number;
  readonly fallbackTime: Distribution | null;
  meanBusy: number;
  sampler: Sampler;
  readonly fallback: Sampler | null;
  /** Local position of the stop line (centre of the road). */
  readonly x: number;
  readonly y: number;
  /** Where cars go after this exit barrier: a road end (edge, pos). */
  sinkEdge: number;
  sinkPos: number;
}

export interface LotModel {
  readonly index: number;
  readonly id: string;
  readonly name: string;
  readonly stallCount: number;
  /** Stall centres (local) and the unit vector from the stall's aisle access point to its centre. */
  readonly stallX: Float64Array;
  readonly stallY: Float64Array;
  readonly stallHx: Float64Array;
  readonly stallHy: Float64Array;
  /** Display angle of each stall in degrees (from the venue), NaN if not given. */
  readonly stallAngle: Float64Array;
  /** Access point of each stall on an aisle: forward edge and offset. */
  readonly accessEdge: Int32Array;
  readonly accessPos: Float64Array;
  readonly accessX: Float64Array;
  readonly accessY: Float64Array;
  readonly entryBarriers: number[];
  readonly exitBarriers: number[];
  /** Walking exit (local, as drawn). */
  readonly walkX: number;
  readonly walkY: number;
  readonly overflow: number;
  readonly overflowRule: OverflowRule;
  divertTo: number;
  readonly paymentMode: PaymentMode;
  readonly stallChoice: StallChoice;
  /** Pay station element index in the venue model, −1 if none. */
  payElement: number;
  readonly payStationId: string | null;
  /**
   * How good each stall is to the drivers (lower is better): the distance to the walking exit
   * (stallChoice nearestWalkingExit) or the driving time from the nearest entry barrier (nearestEntry).
   */
  readonly stallCost: Float64Array;
  /** Distance from each stall to the walking exit (m): what near-the-door drivers minimise. */
  readonly walkDist: Float64Array;
  /** Driving time from each stall to the nearest exit barrier (s, 0 if the lot has none). */
  readonly exitTime: Float64Array;
  /** Aisle (row) of each stall: its undirected access edge. */
  readonly row: Int32Array;
  /** Neighbouring stalls on either side, −1 if none. */
  readonly nbrA: Int32Array;
  readonly nbrB: Int32Array;
}

export interface VehicleSettings {
  readonly seed: number;
  readonly carLength: number;
  readonly carGap: number;
  readonly exitDelay: number;
  readonly boardDelay: number;
  readonly aisleSpeed: number;
  readonly approach: number;
  readonly manoeuvre: number;
  readonly cardShare: number;
  /** Engine time from which departures happen (the event end), Infinity if no departures. */
  readonly departuresFrom: number;
  readonly tickSeconds: number;
  readonly sampleTicks: number;
  readonly binSeconds: number;
  /** Pedestrian lane count: barrier lanes get bank ids from here on. */
  readonly laneBase: number;
  /** Pay station element index per lot id (from the venue model). */
  readonly payElements: Readonly<Record<string, number>>;
}

/** The cars a run creates (see run.ts): occupants are people first .. first + size − 1. */
export interface CarSpec {
  readonly first: Int32Array;
  readonly size: Uint8Array;
  /** Engine time the car reaches its source. */
  readonly arrival: Float64Array;
  /** PersonKind of each person (indexed like the people, see run.ts); omitted: all adults. */
  readonly kind?: Uint8Array;
}

/** What the world tells the pedestrian run. */
export interface VehicleHooks {
  /** The car parked carExitDelay seconds ago: its occupants get out at its stall. */
  release(car: number): void;
  /** The car was turned away: its occupants never arrive. */
  turnedAway(car: number): void;
  /** The car left the network: its occupants (aboard) have departed. */
  departed(car: number): void;
}

/** Per-car arrays (structure of arrays), in checkpoint order. */
export const CAR_ARRAYS = [
  "state",
  "phase",
  "source",
  "lot",
  "barrier",
  "barrierLane",
  "admitted",
  "ready",
  "stall",
  "diverted",
  "visit",
  "edge",
  "lane",
  "pos",
  "x",
  "y",
  "vx",
  "vy",
  "hx",
  "hy",
  "tEdge",
  "tPos",
  "phaseUntil",
  "passedEntryAt",
  "departAt",
  "expected",
  "aboard",
  "queued",
  "movedTick",
  "prevEdge",
  "prevLane",
  "speed",
  "accel",
  "token",
  "goal",
  "picks",
  "row",
  "blockedSince",
  "manDur",
  "wantSince",
  "stuckSince",
  "yieldAt",
  "yieldSince",
  "manX",
  "manY",
  "manHx",
  "manHy",
] as const;
export type CarArrayName = (typeof CAR_ARRAYS)[number];

class CarStore {
  readonly state: Uint8Array;
  readonly phase: Uint8Array;
  readonly source: Int32Array;
  readonly lot: Int32Array;
  /** Barrier group the car is heading for or committed to, −1 if none. */
  readonly barrier: Int32Array;
  /** Bank lane id the car is committed to, −1 if none. */
  readonly barrierLane: Int32Array;
  readonly admitted: Uint8Array;
  readonly ready: Uint8Array;
  readonly stall: Int32Array;
  readonly diverted: Uint8Array;
  /** Barrier visits so far (draw index for service times and misreads). */
  readonly visit: Uint8Array;
  readonly edge: Int32Array;
  readonly lane: Int32Array;
  /** Front bumper position along the edge (m). */
  readonly pos: Float64Array;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly vx: Float64Array;
  readonly vy: Float64Array;
  readonly hx: Float64Array;
  readonly hy: Float64Array;
  /** Target place (stall access or road end), when the phase needs one. */
  readonly tEdge: Int32Array;
  readonly tPos: Float64Array;
  readonly phaseUntil: Float64Array;
  readonly passedEntryAt: Float64Array;
  readonly departAt: Float64Array;
  /** Occupants expected to board at departure, and those aboard. */
  readonly expected: Uint8Array;
  readonly aboard: Uint8Array;
  readonly queued: Uint8Array;
  readonly movedTick: Float64Array;
  /** The edge lane the car came from onto its edge (its rear may still be there), −1 if none. */
  readonly prevEdge: Int32Array;
  readonly prevLane: Int32Array;
  /** Speed along the edge (m/s) and the last tick's acceleration (m/s², negative when braking), D-083 R5. */
  readonly speed: Float64Array;
  readonly accel: Float64Array;
  /** 1 while the car holds a place in its lot (admitted at the entry) but has not taken a stall yet. */
  readonly token: Uint8Array;
  /** The stall the car is heading for while searching, −1 if none. */
  readonly goal: Int32Array;
  /** Stall choices so far (draw index for ParkingSearch). */
  readonly picks: Uint8Array;
  /** The aisle a row picker chose, −1 if none yet. */
  readonly row: Int32Array;
  /** Since when the car has waited at its stall to turn in (NaN if it is not waiting). */
  readonly blockedSince: Float64Array;
  /** Duration (s) of the car's current stall manoeuvre. */
  readonly manDur: Float64Array;
  /** Since when a standing car may move off (NaN if it is moving or held): its reaction time runs from here. */
  readonly wantSince: Float64Array;
  /** Since when a searching car at the head of its lane has not moved (NaN if moving). */
  readonly stuckSince: Float64Array;
  /** The crossing (edge × crossings + crossing) the car last stood at the line of for someone about to step on (−1 none), and since when. */
  readonly yieldAt: Int32Array;
  readonly yieldSince: Float64Array;
  /** Lane end of the current stall manoeuvre: centre and heading where it leaves or joins the aisle lane. */
  readonly manX: Float64Array;
  readonly manY: Float64Array;
  readonly manHx: Float64Array;
  readonly manHy: Float64Array;

  constructor(n: number) {
    this.state = new Uint8Array(n);
    this.phase = new Uint8Array(n);
    this.source = new Int32Array(n);
    this.lot = new Int32Array(n).fill(-1);
    this.barrier = new Int32Array(n).fill(-1);
    this.barrierLane = new Int32Array(n).fill(-1);
    this.admitted = new Uint8Array(n);
    this.ready = new Uint8Array(n);
    this.stall = new Int32Array(n).fill(-1);
    this.diverted = new Uint8Array(n);
    this.visit = new Uint8Array(n);
    this.edge = new Int32Array(n).fill(-1);
    this.lane = new Int32Array(n);
    this.pos = new Float64Array(n);
    this.x = new Float64Array(n).fill(NaN);
    this.y = new Float64Array(n).fill(NaN);
    this.vx = new Float64Array(n);
    this.vy = new Float64Array(n);
    this.hx = new Float64Array(n).fill(1);
    this.hy = new Float64Array(n);
    this.tEdge = new Int32Array(n).fill(-1);
    this.tPos = new Float64Array(n);
    this.phaseUntil = new Float64Array(n);
    this.passedEntryAt = new Float64Array(n).fill(NaN);
    this.departAt = new Float64Array(n).fill(NaN);
    this.expected = new Uint8Array(n);
    this.aboard = new Uint8Array(n);
    this.queued = new Uint8Array(n);
    this.movedTick = new Float64Array(n).fill(-1);
    this.prevEdge = new Int32Array(n).fill(-1);
    this.prevLane = new Int32Array(n).fill(-1);
    this.speed = new Float64Array(n);
    this.accel = new Float64Array(n);
    this.token = new Uint8Array(n);
    this.goal = new Int32Array(n).fill(-1);
    this.picks = new Uint8Array(n);
    this.row = new Int32Array(n).fill(-1);
    this.blockedSince = new Float64Array(n).fill(NaN);
    this.manDur = new Float64Array(n);
    this.wantSince = new Float64Array(n).fill(NaN);
    this.stuckSince = new Float64Array(n).fill(NaN);
    this.yieldAt = new Int32Array(n).fill(-1);
    this.yieldSince = new Float64Array(n);
    this.manX = new Float64Array(n);
    this.manY = new Float64Array(n);
    this.manHx = new Float64Array(n);
    this.manHy = new Float64Array(n);
  }
}

interface SourceModel {
  readonly id: string;
  readonly share: number;
  /** Fixed lot, or −1 for "quickest lot". */
  readonly lot: number;
  /** Places on the road in the drawn direction and against it (null on a one-way road). */
  readonly fwdEdge: number;
  readonly fwdPos: number;
  readonly revEdge: number;
  readonly revPos: number;
  readonly publicRoad: boolean;
}

interface CrossingModel {
  readonly id: string;
  /** Local end points and half width. */
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly half: number;
}

/** Lot state that changes during a run (checkpointed). */
/** free: stalls neither taken nor promised to an admitted car; taken: stalls a car has taken (driving into, in, or pulling out of it). */
const LOT_SCALARS = ["free", "closed", "closedAt", "inside", "inStalls", "parked", "searchSum", "turnedAway", "divertedAway", "divertedIn", "emptyAt", "maxOccupancy", "taken"] as const;
type LotScalar = (typeof LOT_SCALARS)[number];

/** Barrier queue state (checkpointed). */
/** metresSum is the running integral of the queue length (m·s); the window values mirror LaneMetrics. */
const QUEUE_SCALARS = ["maxCars", "maxMetres", "maxAt", "metresSum", "reachedAt", "firstAt", "sumAtFirst", "lastAt", "sumAtLast"] as const;
type QueueScalar = (typeof QUEUE_SCALARS)[number];

export interface VehicleLayout {
  /** Every road (venue order) and every aisle as drawn, in venue metres. */
  readonly roads: readonly { id: string; points: { x: number; y: number }[]; direction: "oneWay" | "twoWay"; laneCount: number; publicRoad: boolean }[];
  readonly aisles: readonly { lotId: string; points: { x: number; y: number }[] }[];
  readonly lots: readonly {
    id: string;
    name: string;
    outline: { x: number; y: number }[];
    walkingExit: { x: number; y: number };
    /** Stall centres (venue metres), the unit vector a parked car faces (from the aisle into the stall), and the drawn angle in degrees (NaN if none). */
    stalls: { x: number; y: number; hx: number; hy: number; angle: number }[];
    entryBarrierIds: string[];
    exitBarrierIds: string[];
    payStationId: string | null;
  }[];
  readonly barriers: readonly {
    id: string;
    name: string;
    kind: "entry" | "exit";
    lotId: string | null;
    roadId: string;
    /** Stop line centre (venue metres) and driving direction there (unit vector). */
    stopLine: { x: number; y: number };
    heading: { x: number; y: number };
    laneCount: number;
    /** LaneBank lane ids (as in metrics.parking.barrierLanes and barrierStates()). */
    laneIds: number[];
    /** Stop position of each lane (venue metres). */
    lanes: { x: number; y: number }[];
  }[];
  readonly crossings: readonly { id: string; a: { x: number; y: number }; b: { x: number; y: number }; width: number }[];
  /**
   * Barrier approaches that are wider than their road as drawn (a barrier with more lanes than its
   * road): the middle line of the widened lanes (venue metres, sampled every 2 m; the lanes fan out
   * over the first 12 m) and their full width. Cars drive there, so a view should pave it (D-083 R5).
   */
  readonly approaches: readonly { barrierId: string; points: { x: number; y: number }[]; width: number }[];
  /** Lane width used to offset multi-lane traffic (m). */
  readonly laneWidth: number;
  readonly carLength: number;
}

export interface BarrierLaneLive {
  readonly laneId: number;
  readonly barrierId: string;
  readonly laneIndex: number;
  /** Cars committed and waiting, excluding the one in service. */
  readonly queueLength: number;
  readonly inService: boolean;
}

export interface LotLive {
  readonly lotId: string;
  readonly stalls: number;
  /** Cars standing in stalls. */
  readonly occupied: number;
  /** Stalls neither occupied nor reserved. */
  readonly free: number;
  readonly closed: boolean;
}

/** Everything about cars that a run reports, before conversion to scenario times. */
export interface VehicleReportInputs {
  readonly world: VehicleWorld;
}

// ---------------------------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------------------------

export class VehicleWorld {
  readonly carCount: number;
  /** Per car, fixed: IDM desired time headway (s) and maximum acceleration (m/s²). */
  private readonly headway: Float64Array;
  private readonly maxAccel: Float64Array;
  /** Per car, fixed: how the driver looks for a stall (DriverPersona) and, for first-free drivers, the share of the free stalls it accepts. */
  readonly persona: Uint8Array;
  /** The persona shares used (defaults merged with the scenario's driverPersonas). */
  readonly personaShares: { firstFree: number; closest: number; rowPicker: number; easyParker: number; nearDoor: number };
  private readonly pickiness: Float64Array;
  /** Per car, fixed (stream DriverStyle): aisle speed factor, reaction time, reverses into stalls. */
  private readonly aisleFactor: Float64Array;
  private readonly reaction: Float64Array;
  readonly reverseIn: Uint8Array;
  /** Stall manoeuvre time fixed by the scenario (parkManoeuvre), NaN: drawn per driver. */
  private readonly fixedManoeuvre: number;
  /** Per car, fixed: 1 if the driver leaves a gap for people when queueing out of an aisle (stream DriverCourtesy). */
  readonly courteous: Uint8Array;
  readonly network: RoadNetwork;
  readonly groups: BarrierGroup[] = [];
  readonly lots: LotModel[] = [];
  readonly sources: SourceModel[] = [];
  readonly crossings: CrossingModel[] = [];
  readonly cars: CarStore;
  readonly spec: CarSpec;
  readonly counts = new Int32Array(AGENT_STATE_COUNT);
  readonly layout: VehicleLayout;
  /** Pedestrians standing on each crossing this tick (written by run.ts after pedestrian movement). */
  /** Per crossing: 1 someone is on it, 2 someone is about to step onto it (within 2 m, walking towards it), 0 neither. */
  readonly pedOnCrossing: Uint8Array;
  /** 1 while a stopped car stands across the crossing (read by run.ts: pedestrians wait). */
  readonly crossingBlocked: Uint8Array;
  readonly barrierLaneCount: number;
  readonly settings: VehicleSettings;
  private bank: LaneBank | null = null;
  private hooks: VehicleHooks | null = null;
  private readonly spacing: number;
  /** Edge lane lists: cars front first. Edge lane index = laneBase[edge] + lane. */
  private readonly laneBaseOf: Int32Array;
  private readonly laneLists: number[][] = [];
  private readonly storage: Int32Array;
  /** Crossing points per edge: per crossing, [crossing, offset on lane 0, offset on lane 1, ...] (stride 1 + lanes; offset lanes are longer or shorter round corners). */
  private readonly edgeCrossings: number[][] = [];
  /** Per edge, this tick: offsets where a car manoeuvring from the twin edge stands across the aisle. */
  private readonly manoeuvreBlocks: number[][] = [];
  /** Cars turning into or out of a stall this tick (lane-list order). */
  private readonly manoeuvring: number[] = [];
  /** Per node: its out edges, and those after an out edge shorter than NEAR_JUNCTION (in id order). */
  private readonly outsNear: number[][];
  /** Quickest paths over the lots' aisles only (cars looking for a stall). */
  private readonly inside: { time: Float64Array; first: Int32Array };
  /** Per node: 1 if cars must hold it to drive through (more than one way in or out), D-083 R5. */
  private readonly controlled: Uint8Array;
  /** Per edge: how far before its end node a car stops until it holds that node (0 if not controlled). */
  readonly stopBack: Float64Array;
  /** Per node: how far past it a car's front must be before it lets go (its rear then clears every road there). */
  private readonly junctionRelease: Float64Array;
  /** Per node: the cars holding it, as [car, in edge, out edge] triples in the order they took it. */
  private readonly holders: number[][] = [];
  /** Per node: cars waiting for it, as [car, in edge, out edge, tick of the last request] in the order they first asked. */
  private readonly junctionQueue: number[][] = [];
  /** Per edge: the stalls whose access point lies on it or its twin, as [lot, stall] pairs. */
  private readonly edgeStalls: number[][] = [];
  /** Per lot: the costs of the free stalls, sorted, and the lot's `taken` count they were built at. */
  private readonly freeCosts: Float64Array[] = [];
  private readonly freeCostsAt: number[] = [];
  /** Barrier group of each barrier lane (index = bank lane id − laneBase). */
  private readonly laneGroup: number[] = [];
  private readonly laneIndexInGroup: number[] = [];
  /** Lot dynamic state. */
  private readonly lotState: Record<LotScalar, number>[];
  private readonly stallOwner: Int32Array[];
  private readonly waiting: number[][];
  private readonly occupancySeries: number[][];
  private readonly queueState: Record<QueueScalar, number>[];
  private readonly laneThroughput: number[][];
  private readonly laneQueueSeries: number[][];
  /** Car ids by (arrival, id). */
  private readonly arrivalOrder: Int32Array;
  private arrivalPtr = 0;
  private readonly backlog: number[][];
  /** Parked cars in park order, with the time their occupants get out. */
  private readonly releaseCars: number[] = [];
  private readonly releaseAt: number[] = [];
  private releasePtr = 0;
  /** Cars whose occupants are all aboard, in boarding order, until they manage to pull out. */
  private readonly leaving: number[] = [];
  private turnedAwayCars = 0;
  private divertedCars = 0;
  private maxBacklog = 0;
  private departedCars = 0;
  private progressed = false;
  private readonly point = new Float64Array(4);
  /** Scratch for the overlap check. */
  private readonly poseA = new Float64Array(4);
  private readonly poseB = new Float64Array(4);
  private readonly poseC = new Float64Array(4);
  private readonly rearPoint = new Float64Array(4);
  private readonly axes = new Float64Array(8);
  private readonly queueMetres: Float64Array;
  private readonly queueCars: Int32Array;
  private readonly queueOnPublic: Uint8Array;
  /** Per barrier group, this tick's held cars: driving distance to the stop line, and 1 if on a public road. */
  private readonly heldDist: number[][];
  private readonly heldPublic: number[][];
  /** Extra gap a queued car may leave in front of it: waiting at a junction's stop line (D-083 R5). */
  private readonly heldSlack: number[][];

  constructor(venue: Venue, scenario: Scenario, frame: LocalFrame, spec: CarSpec, settings: VehicleSettings) {
    this.spec = spec;
    this.settings = settings;
    this.carCount = spec.first.length;
    this.spacing = settings.carLength + settings.carGap;
    // Driver style (D-083 R5, stream DriverStyle): desired time headway and maximum acceleration.
    this.headway = new Float64Array(this.carCount);
    this.maxAccel = new Float64Array(this.carCount);
    for (let c = 0; c < this.carCount; c++) {
      this.headway[c] = IDM_T_MIN + (IDM_T_MAX - IDM_T_MIN) * uniform(settings.seed, RandomStream.DriverStyle, c, 0);
      this.maxAccel[c] = IDM_A_MIN + (IDM_A_MAX - IDM_A_MIN) * uniform(settings.seed, RandomStream.DriverStyle, c, 1);
    }
    // How each driver looks for a stall (D-083 R5, stream ParkingSearch): its persona and its pickiness.
    // Anyone aboard who needs a short walk (older, reduced mobility, wheelchair, a child) makes it nearDoor.
    const given = scenario.parameters?.driverPersonas ?? {};
    const d = VEHICLE_DEFAULTS.driverPersonas;
    const mix = {
      firstFree: given.firstFree ?? d.firstFree,
      closest: given.closest ?? d.closest,
      rowPicker: given.rowPicker ?? d.rowPicker,
      easyParker: given.easyParker ?? d.easyParker,
      nearDoor: given.nearDoor ?? d.nearDoor,
    };
    this.personaShares = mix;
    const kinds = [mix.firstFree, mix.closest, mix.rowPicker, mix.easyParker, mix.nearDoor];
    if (kinds.every((w) => w <= 0)) kinds[0] = 1;
    this.persona = new Uint8Array(this.carCount);
    this.pickiness = new Float64Array(this.carCount);
    for (let c = 0; c < this.carCount; c++) {
      let needsShortWalk = false;
      if (spec.kind !== undefined) {
        const first = spec.first[c] as number;
        for (let j = first; j < first + (spec.size[c] as number); j++) if ((spec.kind[j] as number) !== PersonKind.Adult) needsShortWalk = true;
      }
      const u = uniform(settings.seed, RandomStream.ParkingSearch, c, 0);
      this.persona[c] = needsShortWalk ? DriverPersona.NearDoor : sampleCategorical(u, kinds);
      this.pickiness[c] = 0.5 + 0.5 * uniform(settings.seed, RandomStream.ParkingSearch, c, 1);
    }
    const [fa, fc, fb] = AISLE_SPEED_RANGE;
    const fMode = (fc - fa) / (fb - fa);
    this.aisleFactor = new Float64Array(this.carCount);
    this.reaction = new Float64Array(this.carCount);
    this.reverseIn = new Uint8Array(this.carCount);
    const fixed = scenario.parameters?.parkManoeuvre;
    this.fixedManoeuvre = fixed === undefined ? NaN : fixed;
    for (let c = 0; c < this.carCount; c++) {
      const u = uniform(settings.seed, RandomStream.DriverStyle, c, 2);
      this.aisleFactor[c] = u < fMode ? fa + Math.sqrt(u * (fb - fa) * (fc - fa)) : fb - Math.sqrt((1 - u) * (fb - fa) * (fb - fc));
      this.reaction[c] = REACTION_MIN + (REACTION_MAX - REACTION_MIN) * uniform(settings.seed, RandomStream.DriverStyle, c, 3);
      this.reverseIn[c] = fixed === undefined && uniform(settings.seed, RandomStream.DriverStyle, c, 4) < REVERSE_IN_SHARE ? 1 : 0;
    }
    this.courteous = new Uint8Array(this.carCount);
    for (let c = 0; c < this.carCount; c++) this.courteous[c] = uniform(settings.seed, RandomStream.DriverCourtesy, c, 0) < COURTESY_SHARE ? 1 : 0;
    const overrides = scenario.overrides ?? {};
    const roads = venue.roads ?? [];
    const lots = venue.parkingLots ?? [];
    const barriers = venue.vehicleBarriers ?? [];
    const loc = (p: { x: number; y: number }) => toLocal(frame, p);

    // --- Road network: roads, then aisles; barrier approaches are cut points of their road. ---
    const roadIndex: Record<string, number> = {};
    roads.forEach((r, i) => (roadIndex[r.id] = i));
    const roadPoints = roads.map((r) => r.points.map(loc));
    const cuts: number[][] = roads.map(() => []);
    const barrierAlong: number[] = [];
    for (const b of barriers) {
      const r = roadIndex[b.roadId];
      if (r === undefined) throw new RangeError(`Barrier ${b.id} is on unknown road ${b.roadId}`);
      const p = loc(b.position);
      const along = project(roadPoints[r] as { x: number; y: number }[], p.x, p.y).along;
      barrierAlong.push(along);
      (cuts[r] as number[]).push(Math.max(0, along - settings.approach));
    }
    const polylines: PolylineInput[] = roads.map((r, i) => ({
      points: roadPoints[i] as { x: number; y: number }[],
      twoWay: r.direction === "twoWay",
      lanes: r.laneCount,
      speed: (r.freeSpeed ?? VEHICLE_DEFAULTS.roadSpeed) / 3.6,
      publicRoad: r.publicRoad === true,
      kind: 0,
      owner: i,
      cuts: cuts[i] as number[],
    }));
    lots.forEach((lot, li) => {
      for (const a of lot.aisles) polylines.push({ points: a.points.map(loc), twoWay: true, lanes: 1, speed: settings.aisleSpeed, publicRoad: false, kind: 1, owner: li, cuts: [] });
    });
    const net = new RoadNetwork(polylines);
    this.network = net;

    // --- Lots (static part first: barriers need to know their lot). ---
    const lotIndex: Record<string, number> = {};
    lots.forEach((l, i) => (lotIndex[l.id] = i));
    const barrierIndex: Record<string, number> = {};
    barriers.forEach((b, i) => (barrierIndex[b.id] = i));
    const lotOfBarrier = barriers.map(() => -1);
    lots.forEach((l, li) => {
      for (const id of [...l.entryBarrierIds, ...l.exitBarrierIds]) {
        const b = barrierIndex[id];
        if (b === undefined) throw new RangeError(`Parking lot ${l.id} names unknown barrier ${id}`);
        lotOfBarrier[b] = li;
      }
    });

    // --- Barrier groups and their bank lanes. ---
    let laneId = settings.laneBase;
    barriers.forEach((b, i) => {
      const o = overrides[b.id] ?? {};
      const r = roadIndex[b.roadId] as number;
      const along = barrierAlong[i] as number;
      const place = net.placeOnPolyline(r, along, true);
      if (place === null) throw new RangeError(`Barrier ${b.id}: its road is too short`);
      const laneCount = o.laneCount ?? b.laneCount;
      net.widen(place.edge, laneCount);
      const lotI = lotOfBarrier[i] as number;
      const lot = lotI >= 0 ? lots[lotI] : undefined;
      const lotPayment = (lot && (overrides[lot.id]?.paymentMode ?? lot.paymentMode)) ?? "prepaid";
      const serviceType = o.serviceType ?? b.serviceType;
      const serviceTime = o.serviceTime ?? (o.serviceType === undefined ? b.serviceTime : undefined) ?? defaultBarrierServiceTime(b.kind, serviceType, lotPayment, settings.cardShare);
      const misreadRate = serviceType === "plate" ? (o.scanFailureRate ?? b.misread?.rate ?? VEHICLE_DEFAULTS.misreadRate) : 0;
      const fallbackTime = serviceType === "plate" ? (b.misread?.fallbackTime ?? VEHICLE_DEFAULTS.misreadFallback) : null;
      const laneIds: number[] = [];
      for (let k = 0; k < laneCount; k++) {
        laneIds.push(laneId++);
        this.laneGroup.push(i);
        this.laneIndexInGroup.push(k);
      }
      const stop = loc(b.position);
      const meanBusy = distributionMoments(serviceTime).mean + (fallbackTime ? misreadRate * distributionMoments(fallbackTime).mean : 0);
      this.groups.push({
        index: i,
        id: b.id,
        name: b.name,
        kind: b.kind,
        road: r,
        lot: lotI,
        laneCount,
        laneIds,
        edge: place.edge,
        stopPos: place.pos,
        serviceType,
        serviceTime,
        misreadRate,
        fallbackTime,
        meanBusy,
        sampler: makeSampler(serviceTime, settings.seed, RandomStream.BarrierTime),
        fallback: fallbackTime ? makeSampler(fallbackTime, settings.seed, RandomStream.BarrierTime) : null,
        x: stop.x,
        y: stop.y,
        sinkEdge: place.edge,
        sinkPos: (net.edges[place.edge] as { length: number }).length,
      });
    });
    this.barrierLaneCount = laneId - settings.laneBase;

    // Where a car goes after an exit barrier: the quickest road end (a node without outgoing edges).
    for (const g of this.groups) {
      let best = Infinity;
      for (const e of net.edges) {
        if ((net.out[e.to] as number[]).length > 0) continue;
        const t = net.timeBetween(g.edge, g.stopPos, e.id, e.length);
        if (t < best) {
          best = t;
          g.sinkEdge = e.id;
          g.sinkPos = e.length;
        }
      }
    }

    // --- Lots: stalls, access points, preference orders. ---
    lots.forEach((l, li) => {
      const o = overrides[l.id] ?? {};
      const xs: number[] = [];
      const ys: number[] = [];
      const angles: number[] = [];
      for (const row of l.stallRows ?? []) {
        const a = loc(row.a);
        const b = loc(row.b);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.sqrt(dx * dx + dy * dy);
        // Right of a→b in the y-down picture is (−dy, dx)/len (D-016).
        const rx = len > 0 ? -dy / len : 0;
        const ry = len > 0 ? dx / len : 0;
        const depth = row.depth ?? VEHICLE_DEFAULTS.stallDepth;
        const sides = row.side === "both" ? [1, -1] : row.side === "right" ? [1] : [-1];
        for (const s of sides) {
          for (let k = 0; k < row.count; k++) {
            const t = (k + 0.5) / row.count;
            xs.push(a.x + dx * t + rx * s * (depth / 2));
            ys.push(a.y + dy * t + ry * s * (depth / 2));
            angles.push(NaN);
          }
        }
      }
      for (const st of l.stalls ?? []) {
        const p = loc(st.position);
        xs.push(p.x);
        ys.push(p.y);
        angles.push(st.angle ?? NaN);
      }
      const n = xs.length;
      const accessEdge = new Int32Array(n);
      const accessPos = new Float64Array(n);
      const accessX = new Float64Array(n);
      const accessY = new Float64Array(n);
      const hx = new Float64Array(n);
      const hy = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        const sx = xs[k] as number;
        const sy = ys[k] as number;
        const hit = net.nearestOnPolylines(sx, sy, (pi) => (polylines[pi] as PolylineInput).kind === 1 && (polylines[pi] as PolylineInput).owner === li);
        if (hit === null) throw new RangeError(`Parking lot ${l.id} has no aisle`);
        const place = net.placeOnPolyline(hit.polyline, hit.along, true) as { edge: number; pos: number };
        accessEdge[k] = place.edge;
        accessPos[k] = place.pos;
        const pr = project(polylines[hit.polyline]!.points, sx, sy);
        accessX[k] = pr.px;
        accessY[k] = pr.py;
        const vx = sx - pr.px;
        const vy = sy - pr.py;
        const vl = Math.sqrt(vx * vx + vy * vy);
        hx[k] = vl > 0 ? vx / vl : 1;
        hy[k] = vl > 0 ? vy / vl : 0;
      }
      const walk = loc(l.walkingExit);
      const entryBarriers = l.entryBarrierIds.map((id) => barrierIndex[id] as number);
      const exitBarriers = l.exitBarrierIds.map((id) => barrierIndex[id] as number);
      const stallChoice = o.stallChoice ?? l.stallChoice ?? "nearestEntry";
      const overflowRule = o.overflow ?? l.overflow ?? { rule: "leave" };
      const paymentMode = o.paymentMode ?? l.paymentMode ?? "prepaid";
      const stallCost = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        if (stallChoice === "nearestWalkingExit") {
          const dx = (xs[k] as number) - walk.x;
          const dy = (ys[k] as number) - walk.y;
          stallCost[k] = Math.sqrt(dx * dx + dy * dy);
        } else {
          let best = Infinity;
          for (const gi of entryBarriers) {
            const g = this.groups[gi] as BarrierGroup;
            const t = this.accessTime(g.edge, g.stopPos, accessEdge[k] as number, accessPos[k] as number).time;
            if (t < best) best = t;
          }
          stallCost[k] = best;
        }
      }
      // What the personas look at (D-083 R5): the walk to the exit, the drive out, the aisle, the neighbours.
      const walkDist = new Float64Array(n);
      const exitTime = new Float64Array(n);
      const row = new Int32Array(n);
      const nbrA = new Int32Array(n).fill(-1);
      const nbrB = new Int32Array(n).fill(-1);
      for (let k = 0; k < n; k++) {
        const dx = (xs[k] as number) - walk.x;
        const dy = (ys[k] as number) - walk.y;
        walkDist[k] = Math.sqrt(dx * dx + dy * dy);
        const ae = accessEdge[k] as number;
        const twin = (net.edges[ae] as Edge).twin;
        row[k] = twin >= 0 && twin < ae ? twin : ae;
        let best = exitBarriers.length === 0 ? 0 : Infinity;
        for (const gi of exitBarriers) {
          const g = this.groups[gi] as BarrierGroup;
          let t = net.timeBetween(ae, accessPos[k] as number, g.edge, g.stopPos);
          if (twin >= 0) t = Math.min(t, net.timeBetween(twin, (net.edges[twin] as Edge).length - (accessPos[k] as number), g.edge, g.stopPos));
          if (t < best) best = t;
        }
        exitTime[k] = best;
        if (k > 0) {
          const ex = (xs[k] as number) - (xs[k - 1] as number);
          const ey = (ys[k] as number) - (ys[k - 1] as number);
          if (ex * ex + ey * ey < NEIGHBOUR_DIST * NEIGHBOUR_DIST && row[k - 1] === row[k]) {
            nbrA[k] = k - 1;
            nbrB[k - 1] = k;
          }
        }
      }
      this.lots.push({
        index: li,
        id: l.id,
        name: l.name,
        stallCount: n,
        stallX: Float64Array.from(xs),
        stallY: Float64Array.from(ys),
        stallHx: hx,
        stallHy: hy,
        stallAngle: Float64Array.from(angles),
        accessEdge,
        accessPos,
        accessX,
        accessY,
        entryBarriers,
        exitBarriers,
        walkX: walk.x,
        walkY: walk.y,
        overflow: overflowRule.rule === "queue" ? OVERFLOW_QUEUE : overflowRule.rule === "divert" ? OVERFLOW_DIVERT : OVERFLOW_LEAVE,
        overflowRule,
        divertTo: -1,
        paymentMode,
        stallChoice,
        payElement: l.payStation ? (settings.payElements[l.id] ?? -1) : -1,
        payStationId: l.payStation?.id ?? null,
        stallCost,
        walkDist,
        exitTime,
        row,
        nbrA,
        nbrB,
      });
    });
    for (const lot of this.lots) {
      if (lot.overflow === OVERFLOW_DIVERT) {
        const target = lot.overflowRule.divertTo;
        const t = target === undefined ? undefined : lotIndex[target];
        if (t === undefined || t === lot.index) throw new RangeError(`Parking lot ${lot.id}: overflow "divert" needs divertTo naming another lot`);
        lot.divertTo = t;
      }
    }

    // --- Sources ---
    for (const s of venue.vehicleSources ?? []) {
      const p = loc(s.position);
      const hit = net.nearestOnPolylines(p.x, p.y, (pi) => (polylines[pi] as PolylineInput).kind === 0);
      if (hit === null) throw new RangeError(`Vehicle source ${s.id}: the venue has no road`);
      const fwd = net.placeOnPolyline(hit.polyline, hit.along, true) as { edge: number; pos: number };
      const rev = net.placeOnPolyline(hit.polyline, hit.along, false);
      const fixedLot = s.lotId === undefined ? -1 : (lotIndex[s.lotId] ?? -1);
      this.sources.push({
        id: s.id,
        share: s.share,
        lot: fixedLot,
        fwdEdge: fwd.edge,
        fwdPos: fwd.pos,
        revEdge: rev?.edge ?? -1,
        revPos: rev?.pos ?? 0,
        publicRoad: (polylines[hit.polyline] as PolylineInput).publicRoad,
      });
    }

    // --- Crossings: where each crossing segment cuts an edge. ---
    for (const c of venue.crossings ?? []) {
      const a = loc(c.a);
      const b = loc(c.b);
      this.crossings.push({ id: c.id, ax: a.x, ay: a.y, bx: b.x, by: b.y, half: (c.width ?? VEHICLE_DEFAULTS.crossingWidth) / 2 });
    }
    for (const e of net.edges) {
      const list: number[] = [];
      this.crossings.forEach((c, ci) => {
        for (let k = 1; k < e.xs.length; k++) {
          const t = segmentIntersection(e.xs[k - 1] as number, e.ys[k - 1] as number, e.xs[k] as number, e.ys[k] as number, c.ax, c.ay, c.bx, c.by);
          if (t >= 0) {
            list.push(ci, (e.cum[k - 1] as number) + t * ((e.cum[k] as number) - (e.cum[k - 1] as number)));
            break;
          }
        }
      });
      this.edgeCrossings.push(list);
    }
    this.pedOnCrossing = new Uint8Array(this.crossings.length);
    this.crossingBlocked = new Uint8Array(this.crossings.length);

    // --- Edge lanes (after barrier widening). ---
    this.laneBaseOf = new Int32Array(net.edges.length);
    let lanes = 0;
    for (const e of net.edges) {
      this.laneBaseOf[e.id] = lanes;
      lanes += e.lanes;
    }
    this.storage = new Int32Array(lanes);
    for (const e of net.edges) {
      this.manoeuvreBlocks.push([]);
      this.edgeStalls.push([]);
      for (let k = 0; k < e.lanes; k++) {
        this.laneLists.push([]);
        this.storage[(this.laneBaseOf[e.id] as number) + k] = Math.max(1, Math.floor(e.length / this.spacing));
      }
    }
    for (const lot of this.lots) {
      for (let s = 0; s < lot.stallCount; s++) {
        const a = lot.accessEdge[s] as number;
        (this.edgeStalls[a] as number[]).push(lot.index, s);
        const twin = (net.edges[a] as Edge).twin;
        if (twin >= 0) (this.edgeStalls[twin] as number[]).push(lot.index, s);
      }
      this.freeCosts.push(new Float64Array(0));
      this.freeCostsAt.push(-1);
    }
    // Crossing offsets along each lane (a lane offset from the centre line round a corner is longer
    // or shorter than it, so the centre-line offset would put the stop line on or past the walkway).
    for (const e of net.edges) {
      const centre = this.edgeCrossings[e.id] as number[];
      const list: number[] = [];
      for (let j = 0; j < centre.length; j += 2) {
        const ci = centre[j] as number;
        list.push(ci);
        for (let l = 0; l < e.lanes; l++) list.push(this.laneCrossingOffset(e.id, l, ci, centre[j + 1] as number));
      }
      this.edgeCrossings[e.id] = list;
    }

    // --- Junctions (D-083 R5): nodes with more than one way in or out are held by the cars crossing
    // them. A car waits at its edge's stop line until it holds the node: far enough back that its
    // front stays clear of the lanes of every road crossing its own there. ---
    const nodeCount = net.nodeCount;
    this.inside = net.routesWhere((e) => e.kind === 1);
    this.outsNear = [];
    for (let n = 0; n < nodeCount; n++) {
      const list = [...(net.out[n] as number[])];
      for (const o of net.out[n] as number[]) {
        const eo = net.edges[o] as Edge;
        if (eo.length < NEAR_JUNCTION) for (const x of net.out[eo.to] as number[]) if (!list.includes(x) && x !== eo.twin) list.push(x);
      }
      this.outsNear.push(list.sort((p, q) => p - q));
    }
    this.controlled = new Uint8Array(nodeCount);
    this.stopBack = new Float64Array(net.edges.length);
    this.junctionRelease = new Float64Array(nodeCount);
    for (let nd = 0; nd < nodeCount; nd++) {
      this.holders.push([]);
      this.junctionQueue.push([]);
      if ((net.in[nd] as number[]).length + (net.out[nd] as number[]).length > 2) this.controlled[nd] = 1;
      let half = 0;
      for (const x of [...(net.in[nd] as number[]), ...(net.out[nd] as number[])]) {
        const o = net.edges[x] as Edge;
        half = Math.max(half, o.twoWay ? o.lanes * LANE_WIDTH : (o.lanes * LANE_WIDTH) / 2);
      }
      this.junctionRelease[nd] = settings.carLength + Math.max(RELEASE_MARGIN, half + 0.5);
    }
    for (const e of net.edges) {
      if (this.controlled[e.to] !== 1) continue;
      const last = e.xs.length - 1;
      const [dx, dy] = unit((e.xs[last] as number) - (e.xs[last - 1] as number), (e.ys[last] as number) - (e.ys[last - 1] as number));
      let need = 0;
      for (const [list, incoming] of [
        [net.in[e.to] as number[], true],
        [net.out[e.to] as number[], false],
      ] as const) {
        for (const x of list) {
          if (x === e.id || x === e.twin) continue;
          const o = net.edges[x] as Edge;
          const m = o.xs.length - 1;
          // Direction of the other road, pointing away from the node.
          const [ux, uy] = incoming ? unit((o.xs[m - 1] as number) - (o.xs[m] as number), (o.ys[m - 1] as number) - (o.ys[m] as number)) : unit((o.xs[1] as number) - (o.xs[0] as number), (o.ys[1] as number) - (o.ys[0] as number));
          const sin = Math.abs(dx * uy - dy * ux);
          if (sin < 0.3) continue;
          const cos = Math.abs(dx * ux + dy * uy);
          // How far the bodies of the cars on that road reach from its centreline.
          const reach = (o.twoWay ? o.lanes * LANE_WIDTH : (o.lanes * LANE_WIDTH) / 2) - 0.6;
          const d = (reach + JUNCTION_MARGIN + (CAR_WIDTH / 2) * cos) / Math.max(sin, 0.5);
          if (d > need) need = d;
        }
      }
      this.stopBack[e.id] = need;
    }

    // --- Cars ---
    const n = this.carCount;
    this.cars = new CarStore(n);
    const shares = this.sources.map((s) => s.share);
    for (let c = 0; c < n; c++) {
      const first = spec.first[c] as number;
      this.cars.source[c] = sampleCategorical(uniform(settings.seed, RandomStream.SourceChoice, first, 1), shares);
      this.cars.expected[c] = spec.size[c] as number;
    }
    for (let c = 0; c < n; c++) this.cars.lot[c] = this.lotForSource(this.cars.source[c] as number);
    this.counts[AgentState.Pending] = n;
    const order = Array.from({ length: n }, (_, c) => c);
    order.sort((a, b) => (spec.arrival[a] as number) - (spec.arrival[b] as number) || a - b);
    this.arrivalOrder = Int32Array.from(order);
    this.backlog = this.sources.map(() => []);

    // --- Dynamic lot and barrier state ---
    this.lotState = this.lots.map((l) => ({ free: l.stallCount, closed: 0, closedAt: NaN, inside: 0, inStalls: 0, parked: 0, searchSum: 0, turnedAway: 0, divertedAway: 0, divertedIn: 0, emptyAt: NaN, maxOccupancy: 0, taken: 0 }));
    this.stallOwner = this.lots.map((l) => new Int32Array(l.stallCount).fill(-1));
    this.waiting = this.lots.map(() => []);
    this.occupancySeries = this.lots.map(() => []);
    this.queueState = this.groups.map(() => ({ maxCars: 0, maxMetres: 0, maxAt: NaN, metresSum: 0, reachedAt: NaN, firstAt: NaN, sumAtFirst: 0, lastAt: NaN, sumAtLast: 0 }));
    this.laneThroughput = this.laneGroup.map(() => []);
    this.laneQueueSeries = this.laneGroup.map(() => []);
    this.queueMetres = new Float64Array(this.groups.length);
    this.queueCars = new Int32Array(this.groups.length);
    this.queueOnPublic = new Uint8Array(this.groups.length);
    this.heldDist = this.groups.map(() => []);
    this.heldPublic = this.groups.map(() => []);
    this.heldSlack = this.groups.map(() => []);

    this.layout = this.buildLayout(venue, frame, polylines);
  }

  /** Connects the shared lane bank and the callbacks into the pedestrian run. */
  attach(bank: LaneBank, hooks: VehicleHooks): void {
    this.bank = bank;
    this.hooks = hooks;
  }

  // --- Static helpers ---

  /** Quickest way from a place to a stall access (either direction of a two-way aisle). */
  private accessTime(edge: number, pos: number, accessEdge: number, accessPos: number): { time: number; edge: number; pos: number } {
    const net = this.network;
    const fwd = net.timeBetween(edge, pos, accessEdge, accessPos);
    const twin = (net.edges[accessEdge] as { twin: number }).twin;
    if (twin >= 0) {
      const tpos = (net.edges[twin] as { length: number }).length - accessPos;
      const rev = net.timeBetween(edge, pos, twin, tpos);
      if (rev < fwd) return { time: rev, edge: twin, pos: tpos };
    }
    return { time: fwd, edge: accessEdge, pos: accessPos };
  }

  /** The lot a car from this source heads for: the source's own, else the quickest entry. */
  private lotForSource(source: number): number {
    const s = this.sources[source];
    if (s === undefined) return -1;
    if (s.lot >= 0) return s.lot;
    let best = -1;
    let bestTime = Infinity;
    for (const lot of this.lots) {
      for (const gi of lot.entryBarriers) {
        const t = this.sourceTime(s, gi).time;
        if (t < bestTime) {
          bestTime = t;
          best = lot.index;
        }
      }
    }
    return best;
  }

  /** Time from a source to a barrier's stop line, and which direction of the road to start in. */
  private sourceTime(s: SourceModel, gi: number): { time: number; edge: number; pos: number } {
    const g = this.groups[gi] as BarrierGroup;
    const net = this.network;
    const fwd = net.timeBetween(s.fwdEdge, s.fwdPos, g.edge, g.stopPos);
    if (s.revEdge >= 0) {
      const rev = net.timeBetween(s.revEdge, s.revPos, g.edge, g.stopPos);
      if (rev < fwd) return { time: rev, edge: s.revEdge, pos: s.revPos };
    }
    return { time: fwd, edge: s.fwdEdge, pos: s.fwdPos };
  }

  /** The quickest entry barrier of `lot` from a place, −1 if none is reachable. */
  private bestEntry(lot: number, edge: number, pos: number): number {
    let best = -1;
    let bestTime = Infinity;
    for (const gi of (this.lots[lot] as LotModel).entryBarriers) {
      const g = this.groups[gi] as BarrierGroup;
      const t = this.network.timeBetween(edge, pos, g.edge, g.stopPos);
      if (t < bestTime) {
        bestTime = t;
        best = gi;
      }
    }
    return best;
  }

  // --- State ---

  private setState(c: number, s: number): void {
    const old = this.cars.state[c] as number;
    if (old === s) return;
    this.counts[old] = (this.counts[old] as number) - 1;
    this.counts[s] = (this.counts[s] as number) + 1;
    this.cars.state[c] = s;
    this.progressed = true;
  }

  /** Cars that are on the move or waiting to get onto the road (for the deadlock watchdog). */
  activeCount(): number {
    const backlog = this.arrivalPtr - this.spawned();
    return (this.counts[AgentState.Driving] as number) + (this.counts[AgentState.Diverted] as number) + backlog;
  }

  private spawned(): number {
    let waiting = 0;
    for (const b of this.backlog) waiting += b.length;
    return this.arrivalPtr - waiting;
  }

  /** True once every car is parked, departed or turned away (departures off: parked counts as done). */
  finishedCount(departures: boolean): number {
    const done = (this.counts[AgentState.TurnedAway] as number) + (this.counts[AgentState.Departed] as number);
    return departures ? done : done + (this.counts[AgentState.Parked] as number);
  }

  /** The next car arrival time (engine), Infinity if none is left. */
  nextArrival(): number {
    const c = this.arrivalOrder[this.arrivalPtr];
    return c === undefined ? Infinity : (this.spec.arrival[c] as number);
  }

  lotOfCar(car: number): number {
    return this.cars.lot[car] as number;
  }

  /** Stall centre of a car (local), for its occupants. */
  stallPosition(car: number): { x: number; y: number } {
    const lot = this.lots[this.cars.lot[car] as number] as LotModel;
    const s = this.cars.stall[car] as number;
    return { x: lot.stallX[s] as number, y: lot.stallY[s] as number };
  }

  /**
   * The walk between a stall and its lot's walking exit (D-081, behaviour.ts item 7), as flat local
   * waypoints [x0, y0, x1, y1, ...] from the stall centre to the walking exit (as drawn): out to the
   * stall's access point on its aisle, along the lot's aisles by the shortest walking distance
   * (both ways on every aisle) to the aisle point nearest the walking exit, then to the exit.
   * A pure function of (lot, stall), cached. Without a usable aisle path: stall, exit.
   */
  walkPath(lot: number, stall: number): Float64Array {
    let perLot = this.walkPaths[lot];
    if (perLot === undefined) {
      perLot = [];
      this.walkPaths[lot] = perLot;
    }
    const cached = perLot[stall];
    if (cached !== undefined) return cached;
    const path = this.buildWalkPath(lot, stall);
    perLot[stall] = path;
    return path;
  }

  /** Caches (looked up by key, never iterated, so their order does not matter). */
  private readonly walkPaths: Float64Array[][] = [];
  private readonly walkGraphs = new Map<number, WalkGraph | null>();

  /** Shortest walking distance from every node to the aisle point nearest the lot's walking exit, over the lot's aisles (Dijkstra, ties by node id). */
  private walkGraph(lot: number): WalkGraph | null {
    const known = this.walkGraphs.get(lot);
    if (known !== undefined) return known;
    const net = this.network;
    const model = this.lots[lot] as LotModel;
    const isAisle = (pi: number) => (net.polylines[pi] as PolylineInput).kind === 1 && (net.polylines[pi] as PolylineInput).owner === lot;
    const hit = net.nearestOnPolylines(model.walkX, model.walkY, isAisle);
    const place = hit === null ? null : net.placeOnPolyline(hit.polyline, hit.along, true);
    let graph: WalkGraph | null = null;
    if (place !== null) {
      const nodes = net.nodeX.length;
      const dist = new Float64Array(nodes).fill(Infinity);
      const via = new Int32Array(nodes).fill(-1);
      const done = new Uint8Array(nodes);
      const target = net.edges[place.edge] as Edge;
      dist[target.from] = place.pos;
      via[target.from] = -2;
      if (target.length - place.pos < (dist[target.to] as number)) {
        dist[target.to] = target.length - place.pos;
        via[target.to] = -2;
      }
      const aisleEdges = net.edges.filter((e) => e.kind === 1 && e.owner === lot);
      for (;;) {
        let u = -1;
        let best = Infinity;
        for (let k = 0; k < nodes; k++) {
          if (done[k] === 0 && (dist[k] as number) < best) {
            best = dist[k] as number;
            u = k;
          }
        }
        if (u < 0) break;
        done[u] = 1;
        for (const e of aisleEdges) {
          const v = e.from === u ? e.to : e.to === u ? e.from : -1;
          if (v < 0 || done[v] === 1) continue;
          const nd = best + e.length;
          if (nd < (dist[v] as number)) {
            dist[v] = nd;
            via[v] = e.id;
          }
        }
      }
      graph = { dist, via, edge: place.edge, pos: place.pos };
    }
    this.walkGraphs.set(lot, graph);
    return graph;
  }

  private buildWalkPath(lot: number, stall: number): Float64Array {
    const model = this.lots[lot] as LotModel;
    const net = this.network;
    const pts: number[] = [model.stallX[stall] as number, model.stallY[stall] as number];
    const g = this.walkGraph(lot);
    const finish = (): Float64Array => {
      pts.push(model.walkX, model.walkY);
      return Float64Array.from(pts);
    };
    if (g === null) return finish();
    const a = net.edges[model.accessEdge[stall] as number] as Edge;
    const pa = model.accessPos[stall] as number;
    pts.push(model.accessX[stall] as number, model.accessY[stall] as number);
    const target = net.edges[g.edge] as Edge;
    // Same piece of aisle as the exit point: straight along it.
    if (a.id === target.id || a.id === target.twin) {
      const p = a.id === target.id ? pa : target.length - pa;
      appendAlong(target, p, g.pos, pts);
      return finish();
    }
    const viaFrom = pa + (g.dist[a.from] as number);
    const viaTo = a.length - pa + (g.dist[a.to] as number);
    if (viaFrom === Infinity && viaTo === Infinity) return finish();
    let u: number;
    if (viaFrom <= viaTo) {
      appendAlong(a, pa, 0, pts);
      u = a.from;
    } else {
      appendAlong(a, pa, a.length, pts);
      u = a.to;
    }
    // Follow the node chain towards the exit point.
    for (let guard = 0; guard <= net.nodeX.length; guard++) {
      const step = g.via[u] as number;
      if (step === -2) {
        appendAlong(target, u === target.from ? 0 : target.length, g.pos, pts);
        break;
      }
      if (step < 0) break;
      const e = net.edges[step] as Edge;
      if (e.from === u) {
        appendAlong(e, 0, e.length, pts);
        u = e.to;
      } else {
        appendAlong(e, e.length, 0, pts);
        u = e.from;
      }
    }
    return finish();
  }

  /** The stall a car holds (−1 if none). */
  stallOf(car: number): number {
    return this.cars.stall[car] as number;
  }

  // --- Lane bank callbacks (barrier lanes) ---

  serviceTime(car: number, laneId: number): number {
    const g = this.groups[this.laneGroup[laneId - this.settings.laneBase] as number] as BarrierGroup;
    return g.sampler(car, this.cars.visit[car] as number);
  }

  outcome(car: number, laneId: number, attempt: number): ServiceOutcome {
    const g = this.groups[this.laneGroup[laneId - this.settings.laneBase] as number] as BarrierGroup;
    if (attempt > 0 || g.misreadRate <= 0 || g.fallback === null) return { kind: "done" };
    const visit = this.cars.visit[car] as number;
    if (uniform(this.settings.seed, RandomStream.PlateMisread, car, visit) >= g.misreadRate) return { kind: "done" };
    // Misread: the slower fallback (ticket or intercom) keeps the lane busy for longer.
    return { kind: "retry", extra: g.fallback(car, 8 + visit) };
  }

  /** A barrier lane started serving a car: the end of the barrier's reporting window so far. */
  onServiceStart(_car: number, laneId: number, time: number): void {
    const q = this.queueState[this.laneGroup[laneId - this.settings.laneBase] as number] as Record<QueueScalar, number>;
    q.lastAt = time;
    q.sumAtLast = q.metresSum;
  }

  onLeave(car: number, laneId: number, time: number): void {
    const k = laneId - this.settings.laneBase;
    const g = this.groups[this.laneGroup[k] as number] as BarrierGroup;
    const cars = this.cars;
    const bin = Math.floor(time / this.settings.binSeconds);
    const series = this.laneThroughput[k] as number[];
    while (series.length <= bin) series.push(0);
    series[bin] = (series[bin] as number) + 1;
    cars.visit[car] = (cars.visit[car] as number) + 1;
    cars.barrierLane[car] = -1;
    cars.ready[car] = 0;
    this.progressed = true;
    const lotI = cars.lot[car] as number;
    const st = this.lotState[lotI];
    if (g.kind === "entry") {
      // Into the lot: the driver starts looking for a stall (D-083 R5).
      cars.phase[car] = Phase.ToStall;
      cars.picks[car] = 0;
      cars.row[car] = -1;
      this.setGoal(car, this.pickGoal(car), g.edge, g.stopPos);
      cars.passedEntryAt[car] = time;
      if (st) {
        st.inside += 1;
        st.emptyAt = NaN;
      }
    } else {
      cars.phase[car] = Phase.ToSink;
      cars.tEdge[car] = g.sinkEdge;
      cars.tPos[car] = g.sinkPos;
      if (st) {
        st.inside -= 1;
        if (time >= this.settings.departuresFrom && st.inside === 0 && st.inStalls === 0) st.emptyAt = time;
      }
    }
    cars.barrier[car] = -1;
  }

  // --- Lots ---

  /**
   * Promises the car a place in the lot (D-083 R5: a capacity, not a particular stall); false if the
   * lot is full. The lot never promises more places than it has stalls that nobody has taken, so a
   * car inside always finds a free stall: the B5 guarantee, with the stall chosen while driving.
   */
  private reserveStall(lot: number, car: number): boolean {
    const st = this.lotState[lot] as Record<LotScalar, number>;
    if (st.free <= 0) return false;
    st.free -= 1;
    this.cars.token[car] = 1;
    return true;
  }

  /** A stall became free: give its place to the first car waiting at the lot's entry (rule queue). */
  private releaseStall(lot: number, stall: number): void {
    const st = this.lotState[lot] as Record<LotScalar, number>;
    (this.stallOwner[lot] as Int32Array)[stall] = -1;
    st.taken -= 1;
    st.free += 1;
    const waiting = this.waiting[lot] as number[];
    while (waiting.length > 0 && st.free > 0 && st.closed === 0) {
      const car = waiting.shift() as number;
      this.reserveStall(lot, car);
    }
  }

  /** The car takes stall s (it is free): from now on nobody else heads for it. */
  private takeStall(car: number, lot: number, s: number): void {
    const st = this.lotState[lot] as Record<LotScalar, number>;
    (this.stallOwner[lot] as Int32Array)[s] = car;
    st.taken += 1;
    this.cars.stall[car] = s;
    this.cars.token[car] = 0;
  }

  /** Timed event: the lot takes no new cars; cars still waiting for a stall leave. */
  closeLot(lot: number, now: number): void {
    const st = this.lotState[lot];
    if (st === undefined || st.closed === 1) return;
    st.closed = 1;
    st.closedAt = now;
    const waiting = this.waiting[lot] as number[];
    while (waiting.length > 0) {
      const car = waiting.shift() as number;
      const laneId = this.cars.barrierLane[car] as number;
      if (laneId >= 0) (this.bank as LaneBank).withdraw(laneId, car);
      this.removeFromLane(car);
      st.turnedAway += 1;
      this.turnAway(car);
    }
  }

  /**
   * A car is about to enter the approach of its lot's entry barrier: reserve a stall, or apply the
   * overflow rule. Returns true if the car may go on to the barrier.
   */
  private admit(car: number): boolean {
    const cars = this.cars;
    const lot = cars.lot[car] as number;
    const l = this.lots[lot] as LotModel;
    const st = this.lotState[lot] as Record<LotScalar, number>;
    cars.admitted[car] = 1;
    if (st.closed === 0 && this.reserveStall(lot, car)) return true;
    // Full or closed: the overflow rule. A diverted car gets no second chance (A3).
    if (cars.diverted[car] === 0 && st.closed === 0 && l.overflow === OVERFLOW_QUEUE) {
      (this.waiting[lot] as number[]).push(car);
      return true;
    }
    if (cars.diverted[car] === 0 && l.overflow === OVERFLOW_DIVERT && l.divertTo >= 0) {
      const edge = cars.edge[car] as number;
      const pos = cars.pos[car] as number;
      const entry = this.bestEntry(l.divertTo, edge, pos);
      if (entry >= 0 && Number.isFinite(this.network.timeBetween(edge, pos, (this.groups[entry] as BarrierGroup).edge, (this.groups[entry] as BarrierGroup).stopPos))) {
        cars.diverted[car] = 1;
        cars.admitted[car] = 0;
        cars.lot[car] = l.divertTo;
        cars.barrier[car] = entry;
        st.divertedAway += 1;
        (this.lotState[l.divertTo] as Record<LotScalar, number>).divertedIn += 1;
        this.divertedCars += 1;
        this.setState(car, AgentState.Diverted);
        return false;
      }
    }
    st.turnedAway += 1;
    this.removeFromLane(car);
    this.turnAway(car);
    return false;
  }

  private turnAway(car: number): void {
    const cars = this.cars;
    cars.phase[car] = Phase.Done;
    cars.edge[car] = -1;
    this.turnedAwayCars += 1;
    this.setState(car, AgentState.TurnedAway);
    (this.hooks as VehicleHooks).turnedAway(car);
  }

  // --- People ---

  /** An occupant reached the car. Once everyone expected is aboard, the car leaves after carBoardDelay. */
  board(car: number, now: number): void {
    const cars = this.cars;
    cars.aboard[car] = (cars.aboard[car] as number) + 1;
    if ((cars.aboard[car] as number) >= (cars.expected[car] as number) && cars.phase[car] === Phase.Parked && Number.isNaN(cars.departAt[car] as number)) {
      cars.departAt[car] = now + this.settings.boardDelay;
      this.leaving.push(car);
    }
  }

  /** An occupant will never come back (unreachable on foot). */
  occupantLost(car: number): void {
    const cars = this.cars;
    if ((cars.expected[car] as number) > 0) cars.expected[car] = (cars.expected[car] as number) - 1;
  }

  /** Calls fn(car) for every parked car whose occupants get out by `now`, in park order. */
  popReleases(now: number, fn: (car: number) => void): void {
    while (this.releasePtr < this.releaseCars.length && (this.releaseAt[this.releasePtr] as number) <= now) {
      fn(this.releaseCars[this.releasePtr] as number);
      this.releasePtr++;
    }
  }

  // --- Edge lanes ---

  private listOf(edge: number, lane: number): number[] {
    return this.laneLists[(this.laneBaseOf[edge] as number) + lane] as number[];
  }

  private removeFromLane(car: number): void {
    const edge = this.cars.edge[car] as number;
    if (edge < 0) return;
    const list = this.listOf(edge, this.cars.lane[car] as number);
    const k = list.indexOf(car);
    if (k >= 0) list.splice(k, 1);
  }

  /** Lane of `edge` a car can be put into at `pos` (between the cars there), −1 if none has room. */
  private insertLane(edge: number, pos: number, only: number): number {
    const e = this.network.edges[edge] as { lanes: number };
    for (let l = 0; l < e.lanes; l++) {
      if (only >= 0 && l !== only) continue;
      const list = this.listOf(edge, l);
      if (list.length >= (this.storage[(this.laneBaseOf[edge] as number) + l] as number)) continue;
      let ok = true;
      for (const other of list) {
        if (Math.abs((this.cars.pos[other] as number) - pos) < this.spacing) {
          ok = false;
          break;
        }
      }
      if (ok) return l;
    }
    return -1;
  }

  /** Puts a car into an edge lane at `pos`, keeping the list ordered front first. */
  private insertCar(car: number, edge: number, lane: number, pos: number, tick: number): void {
    // Onto the road from a source's backlog or out of a stall (D-083 R5): starts from standing.
    this.cars.speed[car] = 0;
    const list = this.listOf(edge, lane);
    let k = 0;
    while (k < list.length && (this.cars.pos[list[k] as number] as number) > pos) k++;
    list.splice(k, 0, car);
    this.cars.prevEdge[car] = -1;
    this.cars.edge[car] = edge;
    this.cars.lane[car] = lane;
    this.cars.pos[car] = pos;
    this.cars.movedTick[car] = tick;
  }

  /** Commits a car to a lane of barrier group g (the bank's FIFO); its lane on the approach is the barrier lane index. */
  private commitBarrier(car: number, g: BarrierGroup, laneIndex: number): void {
    const laneId = g.laneIds[laneIndex] as number;
    const q = this.queueState[g.index] as Record<QueueScalar, number>;
    if (Number.isNaN(q.firstAt)) {
      q.firstAt = this.now;
      q.sumAtFirst = q.metresSum;
    }
    this.cars.barrierLane[car] = laneId;
    this.cars.ready[car] = 0;
    this.cars.phase[car] = g.kind === "entry" ? Phase.AtEntry : Phase.AtExit;
    (this.bank as LaneBank).commit(laneId, car, false);
  }

  /**
   * Barrier lane for a car entering g's approach at `pos`: the lane with the fewest committed cars
   * among those whose approach lane has room (ties: lowest index); −1 if none.
   */
  private pickBarrierLane(g: BarrierGroup, pos: number, atStart: boolean, carry: number): number {
    const bank = this.bank as LaneBank;
    let best = -1;
    let bestCount = Infinity;
    for (let k = 0; k < g.laneCount; k++) {
      const room = atStart ? this.entryRoom(g.edge, k, carry) >= 0 : this.insertLane(g.edge, pos, k) >= 0;
      if (!room) continue;
      const c = bank.committed(g.laneIds[k] as number);
      if (c < bestCount) {
        bestCount = c;
        best = k;
      }
    }
    return best;
  }

  /** Position a car entering lane `lane` of `edge` at its start would take, or −1 if there is no room. */
  private entryRoom(edge: number, lane: number, carry: number): number {
    const list = this.listOf(edge, lane);
    if (list.length >= (this.storage[(this.laneBaseOf[edge] as number) + lane] as number)) return -1;
    const len = (this.network.edges[edge] as { length: number }).length;
    let pos = Math.min(carry, len);
    if (list.length > 0) pos = Math.min(pos, (this.cars.pos[list[list.length - 1] as number] as number) - this.spacing);
    return pos >= 0 ? pos : -1;
  }

  /** Lane with the most room at the start of `edge` (ties: lowest index), −1 if none has any. */
  private freestLane(edge: number, carry: number): { lane: number; pos: number } {
    const e = this.network.edges[edge] as { lanes: number };
    let best = -1;
    let bestPos = -1;
    for (let l = 0; l < e.lanes; l++) {
      const p = this.entryRoom(edge, l, carry);
      if (p > bestPos) {
        bestPos = p;
        best = l;
      }
    }
    return { lane: best, pos: bestPos };
  }

  // --- Junctions (D-083 R5) ---

  /** True if the car holds node n. */
  private holds(car: number, n: number): boolean {
    const h = this.holders[n] as number[];
    for (let k = 0; k < h.length; k += 3) if (h[k] === car) return true;
    return false;
  }

  /**
   * Two movements through a junction (in edge → out edge, −1 for "into or out of a stall here") may
   * hold it together only if they are the same movement (cars following each other) or opposite
   * ones (each leaves along the road the other came from, keeping to its own side).
   */
  private compatible(inA: number, outA: number, inB: number, outB: number): boolean {
    if (inA < 0 || outA < 0 || inB < 0 || outB < 0) return false;
    if (inA === inB && outA === outB) return true;
    const edges = this.network.edges;
    // Opposite ways through: they pass each other, if both go (nearly) straight on; turning, a car
    // cuts its corner into the other's lane.
    return outA === (edges[inB] as Edge).twin && outB === (edges[inA] as Edge).twin && this.straight(inA, outA) && this.straight(inB, outB);
  }

  /** True if a car going from edge a onto edge b turns by less than about 25 degrees. */
  private straight(a: number, b: number): boolean {
    const ea = this.network.edges[a] as Edge;
    const eb = this.network.edges[b] as Edge;
    const na = ea.xs.length - 1;
    const ax = (ea.xs[na] as number) - (ea.xs[na - 1] as number);
    const ay = (ea.ys[na] as number) - (ea.ys[na - 1] as number);
    const bx = (eb.xs[1] as number) - (eb.xs[0] as number);
    const by = (eb.ys[1] as number) - (eb.ys[0] as number);
    const la = Math.sqrt(ax * ax + ay * ay);
    const lb = Math.sqrt(bx * bx + by * by);
    return la > 0 && lb > 0 && (ax * bx + ay * by) / (la * lb) > 0.9;
  }

  /** True if the car may take node n for this movement now: every holder is compatible, and so is everyone who asked before it. */
  private canTake(car: number, n: number, inE: number, outE: number, tick: number): boolean {
    if (this.holds(car, n)) return true;
    const h = this.holders[n] as number[];
    for (let k = 0; k < h.length; k += 3) if (!this.compatible(h[k + 1] as number, h[k + 2] as number, inE, outE)) return false;
    const q = this.junctionQueue[n] as number[];
    for (let k = 0; k < q.length; k += 4) {
      if (q[k] === car) break;
      if ((q[k + 3] as number) < tick - 1) continue;
      if (!this.compatible(q[k + 1] as number, q[k + 2] as number, inE, outE)) return false;
    }
    return true;
  }

  private take(car: number, n: number, inE: number, outE: number): void {
    if (this.holds(car, n)) return;
    (this.holders[n] as number[]).push(car, inE, outE);
    const q = this.junctionQueue[n] as number[];
    for (let k = 0; k < q.length; k += 4) {
      if (q[k] === car) {
        q.splice(k, 4);
        break;
      }
    }
  }

  /** The car asked for node n and must wait: it keeps (or gets) its place in the node's queue. */
  private waitFor(car: number, n: number, inE: number, outE: number, tick: number): void {
    const q = this.junctionQueue[n] as number[];
    for (let k = 0; k < q.length; k += 4) {
      if (q[k] === car) {
        q[k + 1] = inE;
        q[k + 2] = outE;
        q[k + 3] = tick;
        return;
      }
    }
    q.push(car, inE, outE, tick);
  }

  /**
   * Tries to take the junction at the end of `edge` for a car about to cross it towards `out`
   * (−1: it stops inside the junction, e.g. at a stall). If `out` is too short to stop on before its
   * own junction, that one is taken at the same time (both or neither, so nobody holds one junction
   * while waiting for another). Returns true if the car holds what it needs.
   */
  private requestJunction(car: number, edge: number, out: number, tick: number): boolean {
    const net = this.network;
    const e = net.edges[edge] as Edge;
    const n = e.to;
    const needFirst = this.controlled[n] === 1 && !this.holds(car, n);
    let n2 = -1;
    let out2 = -1;
    if (out >= 0) {
      const o = net.edges[out] as Edge;
      if (this.controlled[o.to] === 1 && o.length - (this.stopBack[out] as number) < this.settings.carLength + RELEASE_MARGIN && !this.holds(car, o.to)) {
        n2 = o.to;
        out2 = this.routeNext(car, out, 0);
      }
    }
    if (!needFirst && n2 < 0) return true;
    const ok1 = !needFirst || this.canTake(car, n, edge, out, tick);
    const ok2 = n2 < 0 || this.canTake(car, n2, out, out2, tick);
    if (ok1 && ok2) {
      if (needFirst) this.take(car, n, edge, out);
      if (n2 >= 0) this.take(car, n2, out, out2);
      return true;
    }
    if (needFirst && !ok1) this.waitFor(car, n, edge, out, tick);
    if (n2 >= 0 && !ok2) this.waitFor(car, n2, out, out2, tick);
    return false;
  }

  /** Takes the junction a car is put down in (pulling out, starting at a source), if any; false if it must wait. */
  private requestPlace(car: number, edge: number, pos: number, tick: number): boolean {
    const e = this.network.edges[edge] as Edge;
    if (this.controlled[e.to] === 1 && pos > e.length - (this.stopBack[edge] as number)) {
      if (!this.canTake(car, e.to, edge, -1, tick)) {
        this.waitFor(car, e.to, edge, -1, tick);
        return false;
      }
    }
    if (this.controlled[e.from] === 1 && pos < (this.junctionRelease[e.from] as number)) {
      if (!this.canTake(car, e.from, -1, edge, tick)) {
        this.waitFor(car, e.from, -1, edge, tick);
        return false;
      }
    }
    if (this.controlled[e.to] === 1 && pos > e.length - (this.stopBack[edge] as number)) this.take(car, e.to, edge, -1);
    if (this.controlled[e.from] === 1 && pos < (this.junctionRelease[e.from] as number)) this.take(car, e.from, -1, edge);
    return true;
  }

  /**
   * Lets go of junctions their cars have cleared: a holder keeps node n while it is on an edge into
   * n, on its way there over a short edge, or less than releaseAt[n] past it (also over a short
   * edge), so its rear has cleared every road there. Stale queue entries (cars that stopped asking) are dropped.
   */
  private releaseJunctions(tick: number): void {
    const cars = this.cars;
    const net = this.network;
    for (let n = 0; n < this.holders.length; n++) {
      const h = this.holders[n] as number[];
      const reach = this.junctionRelease[n] as number;
      if (h.length > 0) {
        let w = 0;
        for (let k = 0; k < h.length; k += 3) {
          const c = h[k] as number;
          const edge = cars.edge[c] as number;
          const st = cars.state[c] as number;
          let keep = false;
          if (edge >= 0 && (st === AgentState.Driving || st === AgentState.Diverted)) {
            const e = net.edges[edge] as Edge;
            const pos = cars.pos[c] as number;
            const prev = cars.prevEdge[c] as number;
            if (e.to === n || (e.from === n && pos < reach)) keep = true;
            // Its rear may still be on the short edge it came from out of n.
            else if (prev >= 0 && (net.edges[prev] as Edge).from === n && (net.edges[prev] as Edge).length + pos < reach) keep = true;
            else {
              // Taken together with the junction before a short edge into n (requestJunction).
              const next = this.routeNext(c, edge, pos);
              if (next >= 0 && next === h[k + 1] && (net.edges[next] as Edge).to === n) keep = true;
            }
          }
          if (keep) {
            h[w] = c;
            h[w + 1] = h[k + 1] as number;
            h[w + 2] = h[k + 2] as number;
            w += 3;
          }
        }
        h.length = w;
      }
      const q = this.junctionQueue[n] as number[];
      if (q.length > 0) {
        let w = 0;
        for (let k = 0; k < q.length; k += 4) {
          if ((q[k + 3] as number) < tick - 1) continue;
          for (let j = 0; j < 4; j++) q[w + j] = q[k + j] as number;
          w += 4;
        }
        q.length = w;
      }
    }
  }

  /** The edge a car takes after `edge` (where its front is at `pos`), −1 if it stops on this edge or has no route. */
  private routeNext(car: number, edge: number, pos: number): number {
    const cars = this.cars;
    const phase = cars.phase[car] as number;
    let target: number;
    if (phase === Phase.ToEntry || phase === Phase.ToExit) target = (this.groups[cars.barrier[car] as number] as BarrierGroup).edge;
    else if (phase === Phase.ToStall || phase === Phase.ToSink) {
      target = cars.tEdge[car] as number;
      if (target === edge && pos <= (cars.tPos[car] as number) + AT_STOP) return -1;
    } else return -1;
    if (target < 0 || target === edge) return target === edge && (phase === Phase.ToEntry || phase === Phase.ToExit) ? -1 : this.nextFor(car, edge, target);
    return this.nextFor(car, edge, target);
  }

  /**
   * The next edge towards `target`: a car looking for a stall in the aisles stays in them (D-083
   * R5; the quickest way round may be out through the exit and back in at the entry).
   */
  private nextFor(car: number, edge: number, target: number): number {
    const net = this.network;
    if (this.cars.phase[car] !== Phase.ToStall) return net.nextTowards(edge, target);
    const e = net.edges[edge] as Edge;
    const t = net.edges[target] as Edge;
    if (e.kind !== 1 || t.kind !== 1) return net.nextTowards(edge, target);
    if (e.to === t.from) return target;
    const f = this.inside.first[e.to * net.nodeCount + t.from] as number;
    return f >= 0 ? f : net.nextTowards(edge, target);
  }

  /** Driving time between two places for a car looking for a stall (inside the aisles where it can). */
  private searchTime(edge: number, pos: number, target: number, targetPos: number): number {
    const net = this.network;
    const e = net.edges[edge] as Edge;
    const t = net.edges[target] as Edge;
    if (e.kind !== 1 || t.kind !== 1) return net.timeBetween(edge, pos, target, targetPos);
    if (edge === target && pos <= targetPos) return (targetPos - pos) / e.speed;
    const mid = this.inside.time[e.to * net.nodeCount + t.from] as number;
    if (!Number.isFinite(mid)) return net.timeBetween(edge, pos, target, targetPos);
    return (e.length - pos) / e.speed + mid + targetPos / t.speed;
  }

  /**
   * True if the next edge `out` (or the barrier approach) has a lane where the car can drive far
   * enough to let go of the junction it crosses (don't block the box: a car that takes a junction can
   * always clear it, so no two cars hold junctions while waiting for each other).
   */
  private roomOn(car: number, out: number): boolean {
    const cars = this.cars;
    const o = this.network.edges[out] as Edge;
    const need = Math.min(this.junctionRelease[o.from] as number, o.length);
    const room = (lane: number): boolean => {
      const list = this.listOf(out, lane);
      if (list.length >= (this.storage[(this.laneBaseOf[out] as number) + lane] as number)) return false;
      return list.length === 0 || (cars.pos[list[list.length - 1] as number] as number) - this.spacing >= need - AT_STOP;
    };
    const phase = cars.phase[car] as number;
    if (phase === Phase.ToEntry || phase === Phase.ToExit) {
      const g = this.groups[cars.barrier[car] as number] as BarrierGroup;
      if (out === g.edge) {
        for (let k = 0; k < g.laneCount; k++) if (room(k)) return true;
        return false;
      }
    }
    for (let k = 0; k < o.lanes; k++) if (room(k)) return true;
    return false;
  }

  // --- Looking for a stall (D-083 R5) ---

  /** The sorted costs of the lot's free stalls (rebuilt when a stall is taken or freed). */
  private freeCostsOf(lot: number): Float64Array {
    const st = this.lotState[lot] as Record<LotScalar, number>;
    if (this.freeCostsAt[lot] === st.taken && (this.freeCosts[lot] as Float64Array).length === (this.lots[lot] as LotModel).stallCount - st.taken) return this.freeCosts[lot] as Float64Array;
    const l = this.lots[lot] as LotModel;
    const owner = this.stallOwner[lot] as Int32Array;
    const list: number[] = [];
    for (let s = 0; s < l.stallCount; s++) if (owner[s] === -1) list.push(l.stallCost[s] as number);
    const sorted = Float64Array.from(list).sort();
    this.freeCosts[lot] = sorted;
    this.freeCostsAt[lot] = st.taken;
    return sorted;
  }

  /** How good stall s is to the car's driver, by its persona (lower is better). */
  private personaCost(car: number, lot: LotModel, s: number): number {
    const persona = this.persona[car] as number;
    if (persona === DriverPersona.NearDoor) return lot.walkDist[s] as number;
    if (persona === DriverPersona.EasyParker) {
      const owner = this.stallOwner[lot.index] as Int32Array;
      const a = lot.nbrA[s] as number;
      const b = lot.nbrB[s] as number;
      const taken = (a >= 0 && owner[a] !== -1 ? 1 : 0) + (b >= 0 && owner[b] !== -1 ? 1 : 0);
      return (lot.exitTime[s] as number) + EASY_NEIGHBOUR * taken;
    }
    return lot.stallCost[s] as number;
  }

  /**
   * The stall a searching driver heads for (−1 if none is free), by its persona: one of the three
   * best free stalls for it (two for near-the-door drivers, any of the better half for first-free
   * drivers); a row picker first picks an aisle with
   * free stalls, the better ones more likely, and heads for the best free stall in it, keeping to that
   * aisle while it has free stalls (stream ParkingSearch, one draw per choice).
   */
  private pickGoal(car: number, avoid = -1, edge = -1, pos = 0): number {
    const cars = this.cars;
    const lotI = cars.lot[car] as number;
    const l = this.lots[lotI] as LotModel;
    const owner = this.stallOwner[lotI] as Int32Array;
    const picks = cars.picks[car] as number;
    if (picks < 255) cars.picks[car] = picks + 1;
    const persona = this.persona[car] as number;
    // Drivers do not know which stalls are free beyond what they can see: they head for a stall
    // they have not seen taken, and look again when they find it taken. After too many failed
    // choices they take whatever free stall they come across (then: any free stall).
    const desperate = picks >= (persona === DriverPersona.NearDoor ? SEARCH_DESPERATE_NEAR : SEARCH_DESPERATE);
    const free: number[] = [];
    let anyFree = false;
    for (let s = 0; s < l.stallCount; s++) {
      if (owner[s] === -1) {
        anyFree = true;
        free.push(s);
      } else if (!desperate && owner[s] !== car && !this.seesStall(car, l, s)) free.push(s);
    }
    // Stuck behind a jam: only stalls it can reach another way.
    if (avoid >= 0) {
      for (let k = free.length - 1; k >= 0; k--) if (this.wayTo(car, l, free[k] as number, edge, pos, avoid) < 0) free.splice(k, 1);
    }
    if (!anyFree || free.length === 0) return -1;
    const u = uniform(this.settings.seed, RandomStream.ParkingSearch, car, 2 + picks);
    if (persona === DriverPersona.RowPicker) {
      const cost = l.stallCost;
      free.sort((a, b) => (cost[a] as number) - (cost[b] as number) || a - b);
      let r = cars.row[car] as number;
      if (r < 0 || !free.some((s) => l.row[s] === r)) {
        // Aisles with free stalls, best first; the k-th best is chosen with weight 1/√k.
        const rows: number[] = [];
        for (const s of free) if (!rows.includes(l.row[s] as number)) rows.push(l.row[s] as number);
        r = rows[sampleCategorical(u, rows.map((_, k) => 1 / Math.sqrt(k + 1)))] as number;
        cars.row[car] = r;
      }
      return free.find((s) => l.row[s] === r) as number;
    }
    const costs = new Float64Array(l.stallCount);
    for (const s of free) costs[s] = this.personaCost(car, l, s);
    free.sort((a, b) => (costs[a] as number) - (costs[b] as number) || a - b);
    // A first-free driver has no particular stall in mind: it drives towards somewhere in the better
    // half and stops at the first acceptable free stall on the way (lookForStall).
    const among = persona === DriverPersona.FirstFree ? Math.max(1, Math.ceil(free.length / 2)) : Math.min(persona === DriverPersona.NearDoor ? 2 : 3, free.length);
    return free[Math.min(among - 1, Math.floor(u * among))] as number;
  }

  /** Where a car on `edge` stops to turn into stall s: the lane point from which its turn into the stall begins. */
  private stallStop(lot: LotModel, s: number, edge: number): number {
    const net = this.network;
    const e = net.edges[edge] as Edge;
    const along = edge === lot.accessEdge[s] ? (lot.accessPos[s] as number) : e.length - (lot.accessPos[s] as number);
    const p = this.point;
    net.pointAt(edge, along, 0, p);
    const dx = (lot.stallX[s] as number) - (p[0] as number);
    const dy = (lot.stallY[s] as number) - (p[1] as number);
    const d = Math.sqrt(dx * dx + dy * dy);
    return Math.max(0, Math.min(along, along - d + this.settings.carLength / 2));
  }

  /** True if the driver of `car` can see whether stall s is free (within SEARCH_SEE). */
  private seesStall(car: number, lot: LotModel, s: number): boolean {
    const dx = (lot.stallX[s] as number) - (this.cars.x[car] as number);
    const dy = (lot.stallY[s] as number) - (this.cars.y[car] as number);
    return dx * dx + dy * dy <= SEARCH_SEE * SEARCH_SEE;
  }

  /** Where lane `lane` of `edge` cuts crossing ci's centre line (near the centre-line offset `off`; `off` if it does not). */
  private laneCrossingOffset(edge: number, lane: number, ci: number, off: number): number {
    const cr = this.crossings[ci] as CrossingModel;
    const p = this.point;
    const side = (at: number): number => {
      this.network.pointAt(edge, at, lane, p);
      return (cr.bx - cr.ax) * ((p[1] as number) - cr.ay) - (cr.by - cr.ay) * ((p[0] as number) - cr.ax);
    };
    let lo = Math.max(0, off - 6);
    let hi = Math.min((this.network.edges[edge] as Edge).length, off + 6);
    const slo = side(lo);
    if (slo * side(hi) > 0) return off;
    for (let k = 0; k < 40; k++) {
      const mid = (lo + hi) / 2;
      if (side(mid) * slo > 0) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /** The first crossing whose walkway a car body centred at (x, y) reaches into, −1 if none. */
  private crossingAt(x: number, y: number): number {
    const reach = this.settings.carLength / 2;
    for (let ci = 0; ci < this.crossings.length; ci++) {
      const cr = this.crossings[ci] as CrossingModel;
      const dx = cr.bx - cr.ax;
      const dy = cr.by - cr.ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - cr.ax) * dx + (y - cr.ay) * dy) / l2)) : 0;
      const ex = cr.ax + dx * t - x;
      const ey = cr.ay + dy * t - y;
      if (ex * ex + ey * ey <= (cr.half + reach) * (cr.half + reach)) return ci;
    }
    return -1;
  }

  /** True if the driver of `car` yields at crossing ci to someone waiting at the kerb (per driver and crossing; YIELD_ROAD, YIELD_CAR_PARK). */
  private yieldsAt(car: number, ci: number, kind: number): boolean {
    return uniform(this.settings.seed, RandomStream.DriverCourtesy, car, 1 + ci) < (kind === 1 ? YIELD_CAR_PARK : YIELD_ROAD);
  }

  /** Points the car at stall s: its target becomes the stop point on whichever side of the aisle is quicker to reach. */
  private setGoal(car: number, s: number, edge: number, pos: number, avoid = -1): void {
    const cars = this.cars;
    cars.goal[car] = s;
    if (s < 0) return;
    const lot = this.lots[cars.lot[car] as number] as LotModel;
    const net = this.network;
    const fwd = lot.accessEdge[s] as number;
    const twin = (net.edges[fwd] as Edge).twin;
    let bestEdge = -1;
    let bestPos = 0;
    let best = Infinity;
    for (const side of twin >= 0 ? [fwd, twin] : [fwd]) {
      const sp = this.stallStop(lot, s, side);
      if (avoid >= 0 && !(side === edge && sp >= pos) && this.nextFor(car, edge, side) === avoid) continue;
      const t = this.searchTime(edge, pos, side, sp);
      if (bestEdge < 0 || t < best) {
        bestEdge = side;
        bestPos = sp;
        best = t;
      }
    }
    if (bestEdge < 0) {
      bestEdge = fwd;
      bestPos = this.stallStop(lot, s, fwd);
    }
    cars.tEdge[car] = bestEdge;
    cars.tPos[car] = bestPos;
  }

  /** The side (edge) from which a car on `edge` at `pos` can reach stall s without taking edge `avoid` next; −1 if none. */
  private wayTo(car: number, lot: LotModel, s: number, edge: number, pos: number, avoid: number): number {
    const fwd = lot.accessEdge[s] as number;
    const twin = (this.network.edges[fwd] as Edge).twin;
    for (const side of twin >= 0 ? [fwd, twin] : [fwd]) {
      if (side === edge && this.stallStop(lot, s, side) >= pos) return side;
      if (this.nextFor(car, edge, side) !== avoid) return side;
    }
    return -1;
  }

  /**
   * A searching driver on `edge` at `pos` (speed v): if its stall was taken, it chooses another;
   * then it looks along the aisle ahead and takes the first free stall it accepts (first-free
   * drivers: one among the best `pickiness` of the free stalls; cruisers: one as good as the one
   * they head for; anybody when the lot is nearly full or after SEARCH_DESPERATE failed choices).
   */
  private lookForStall(car: number, edge: number, pos: number, v: number): void {
    const cars = this.cars;
    const lotI = cars.lot[car] as number;
    const owner = this.stallOwner[lotI] as Int32Array;
    const l = this.lots[lotI] as LotModel;
    const st = this.lotState[lotI] as Record<LotScalar, number>;
    const goal = cars.goal[car] as number;
    // Its stall taken (and the driver can see it): it chooses again.
    if (goal < 0 || (owner[goal] !== -1 && owner[goal] !== car && this.seesStall(car, l, goal))) {
      this.setGoal(car, this.pickGoal(car), edge, pos);
      return;
    }
    const persona = this.persona[car] as number;
    const picks = cars.picks[car] as number;
    const any = persona === DriverPersona.NearDoor ? picks > SEARCH_DESPERATE_NEAR : picks > SEARCH_DESPERATE || st.taken >= VEHICLE_DEFAULTS.searchAnyAbove * l.stallCount;
    // A row picker heads for the best free stall of its aisle.
    if (!any && persona === DriverPersona.RowPicker) return;
    const list = this.edgeStalls[edge] as number[];
    if (list.length === 0) return;
    const minStop = pos + (v * v) / (2 * IDM_B) + 0.5;
    const maxStop = pos + SEARCH_LOOK;
    let bestS = -1;
    let bestStop = Infinity;
    let costs: Float64Array | null = null;
    for (let k = 0; k < list.length; k += 2) {
      if (list[k] !== lotI) continue;
      const s = list[k + 1] as number;
      if (owner[s] !== -1 || s === goal) continue;
      const stop = this.stallStop(l, s, edge);
      if (stop < minStop || stop > maxStop || stop >= bestStop) continue;
      if (!any) {
        const c = l.stallCost[s] as number;
        if (persona !== DriverPersona.FirstFree) {
          // Closest seekers, easy parkers and near-the-door drivers: only a stall as good as their goal.
          if (this.personaCost(car, l, s) > this.personaCost(car, l, goal)) continue;
        } else {
          costs ??= this.freeCostsOf(lotI);
          // Rank among the free stalls (share of them that are better).
          let lo = 0;
          let hi = costs.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if ((costs[mid] as number) < c) lo = mid + 1;
            else hi = mid;
          }
          if (lo / Math.max(1, costs.length) > (this.pickiness[car] as number)) continue;
        }
      }
      bestS = s;
      bestStop = stop;
    }
    if (bestS >= 0) {
      cars.goal[car] = bestS;
      cars.tEdge[car] = edge;
      cars.tPos[car] = bestStop;
    }
  }

  // --- Stall manoeuvres (D-083 R5) ---

  /**
   * Pose of a car turning into (ParkingIn) or reversing out of (PullOut) stall s, a fraction t of
   * the way: a quadratic curve between its lane pose (manX, manY, heading manHx, manHy) and the stall,
   * through the point where its lane meets the stall's axis, so it leaves or joins the lane heading
   * along it and enters or leaves the stall straight. Reversing out, the car faces against its motion.
   */
  private manoeuvreAt(c: number, lot: LotModel, s: number, parkingIn: boolean, t: number, out: Float64Array): void {
    const cars = this.cars;
    const px = cars.manX[c] as number;
    const py = cars.manY[c] as number;
    const hx = cars.manHx[c] as number;
    const hy = cars.manHy[c] as number;
    const sx = lot.stallX[s] as number;
    const sy = lot.stallY[s] as number;
    const ax = lot.stallHx[s] as number;
    const ay = lot.stallHy[s] as number;
    // Where the lane line (P + h·a) meets the stall axis (S + A·b).
    const den = hx * ay - hy * ax;
    const rx = sx - px;
    const ry = sy - py;
    let a = Math.abs(den) > 0.2 ? (rx * ay - ry * ax) / den : 0.5 * Math.sqrt(rx * rx + ry * ry);
    if (a < 0.5) a = 0.5;
    if (a > 15) a = 15;
    const qx = px + hx * a;
    const qy = py + hy * a;
    const f = t * t * (3 - 2 * t);
    const g = 1 - f;
    const p0x = parkingIn ? px : sx;
    const p0y = parkingIn ? py : sy;
    const p2x = parkingIn ? sx : px;
    const p2y = parkingIn ? sy : py;
    out[0] = g * g * p0x + 2 * g * f * qx + f * f * p2x;
    out[1] = g * g * p0y + 2 * g * f * qy + f * f * p2y;
    let tx = g * (qx - p0x) + f * (p2x - qx);
    let ty = g * (qy - p0y) + f * (p2y - qy);
    const tl = Math.sqrt(tx * tx + ty * ty);
    if (tl > 1e-9) {
      tx /= tl;
      ty /= tl;
    } else {
      tx = parkingIn ? ax : -ax;
      ty = parkingIn ? ay : -ay;
    }
    // Forwards into the stall and backwards out, or (reversing in) the other way round.
    const forwards = parkingIn !== (this.reverseIn[c] === 1);
    out[2] = forwards ? tx : -tx;
    out[3] = forwards ? ty : -ty;
  }

  /** How long car c takes to turn into (or leave) stall s: drawn per driver (PARK_IN, PULL_OUT), or the scenario's fixed time. */
  private manoeuvreTime(c: number, lot: LotModel, s: number, parkingIn: boolean): number {
    if (!Number.isNaN(this.fixedManoeuvre)) return this.fixedManoeuvre;
    const cars = this.cars;
    // Angled stall: its axis is well off the perpendicular to the aisle.
    const angled = Math.abs((cars.manHx[c] as number) * (lot.stallHx[s] as number) + (cars.manHy[c] as number) * (lot.stallHy[s] as number)) > 0.3;
    const [median, sigma] = parkingIn ? (angled ? PARK_IN.angled : PARK_IN.perpendicular) : angled ? PULL_OUT.angled : PULL_OUT.perpendicular;
    const z = normalInverseCdf(uniform(this.settings.seed, RandomStream.DriverStyle, c, parkingIn ? 5 : 6));
    let t = median * exp(sigma * z);
    if (this.reverseIn[c] === 1 && !angled) t *= parkingIn ? REVERSE_IN_FACTOR : REVERSE_OUT_FACTOR;
    return t;
  }

  /** Fraction of car c's manoeuvre done at time `at`. */
  private manoeuvreDone(c: number, at: number): number {
    const d = this.cars.manDur[c] as number;
    return d > 0 ? Math.max(0, Math.min(1, 1 - ((this.cars.phaseUntil[c] as number) - at) / d)) : 1;
  }

  /** Pose of car c in its stall manoeuvre now. */
  private manoeuvrePose(c: number, out: Float64Array): void {
    const cars = this.cars;
    const lot = this.lots[cars.lot[c] as number] as LotModel;
    const s = cars.stall[c] as number;
    this.manoeuvreAt(c, lot, s, cars.phase[c] === Phase.ParkingIn, this.manoeuvreDone(c, this.now), out);
  }

  /** True if no moving car near the aisle is in the way of car c's manoeuvre into or out of stall s (checked along the path). */
  private sweepClear(c: number, lot: LotModel, s: number, parkingIn: boolean, edge: number): boolean {
    const net = this.network;
    const me = this.poseA;
    const e = net.edges[edge] as Edge;
    const edges: number[] = [edge];
    if (e.twin >= 0) edges.push(e.twin);
    for (const node of [e.from, e.to]) {
      for (const x of net.in[node] as number[]) if (!edges.includes(x)) edges.push(x);
      for (const x of net.out[node] as number[]) if (!edges.includes(x)) edges.push(x);
    }
    for (const t of SWEEP_SAMPLES) {
      this.manoeuvreAt(c, lot, s, parkingIn, t, me);
      // Not across a crossing someone is on or about to step on.
      const ci = this.crossingAt(me[0] as number, me[1] as number);
      if (ci >= 0 && this.pedOnCrossing[ci] !== 0) return false;
      for (const x of edges) {
        const lanes = (net.edges[x] as Edge).lanes;
        for (let l = 0; l < lanes; l++) {
          for (const o of this.listOf(x, l)) {
            if (o === c) continue;
            if (this.hits(me, o, SWEEP_PAD)) return false;
            // A car driving towards the manoeuvre keeps coming for a while: where it will be.
            const v = this.cars.speed[o] as number;
            if (v > 0.1 && (this.cars.phase[o] as number) !== Phase.ParkingIn && (this.cars.phase[o] as number) !== Phase.PullOut) {
              const ahead = Math.min(15, v * (this.cars.manDur[c] as number));
              const op = this.cars.pos[o] as number;
              const ol = (net.edges[x] as Edge).length;
              // Past the end of its edge: on along its route (onto the next edge's matching lane).
              const nx = op + ahead > ol ? this.routeNext(o, x, op) : -1;
              for (let d = 2; d <= ahead + 1e-9; d += 2) {
                if (op + d <= ol) this.carPose(x, l, op + d, this.cars.prevEdge[o] as number, this.cars.prevLane[o] as number, this.poseC);
                else if (nx >= 0 && op + d - ol <= (net.edges[nx] as Edge).length) this.carPose(nx, Math.min(l, (net.edges[nx] as Edge).lanes - 1), op + d - ol, x, l, this.poseC);
                else break;
                if (this.hitsPose(me, this.poseC, SWEEP_PAD)) return false;
              }
            }
            // A car manoeuvring there: anywhere on the rest of its way.
            const ph = this.cars.phase[o] as number;
            if (ph === Phase.ParkingIn || ph === Phase.PullOut) {
              const olot = this.lots[this.cars.lot[o] as number] as LotModel;
              const t0 = this.manoeuvreDone(o, this.now);
              for (const u of SWEEP_SAMPLES) {
                this.manoeuvreAt(o, olot, this.cars.stall[o] as number, ph === Phase.ParkingIn, t0 + (1 - t0) * u, this.poseC);
                if (this.hitsPose(me, this.poseC, SWEEP_PAD)) return false;
              }
            }
          }
        }
      }
    }
    return true;
  }

  // --- The tick ---

  /**
   * One tick of the vehicle world, after the pedestrians have moved (pedOnCrossing is current).
   * Returns true if anything changed (for the deadlock watchdog).
   */
  step(now: number, tick: number): boolean {
    this.progressed = false;
    this.now = now;
    const cars = this.cars;
    const dt = this.settings.tickSeconds;
    this.releaseJunctions(tick);
    // 1. Cars ready to leave pull out of their stalls (in boarding order) when the aisle has room.
    for (let k = 0; k < this.leaving.length; ) {
      const car = this.leaving[k] as number;
      if ((cars.departAt[car] as number) <= now && this.pullOut(car, now, tick)) this.leaving.splice(k, 1);
      else k++;
    }
    // 2. Arrivals: cars due join their source's backlog.
    while (this.arrivalPtr < this.arrivalOrder.length) {
      const car = this.arrivalOrder[this.arrivalPtr] as number;
      if ((this.spec.arrival[car] as number) > now) break;
      this.arrivalPtr++;
      const src = cars.source[car] as number;
      const lot = cars.lot[car] as number;
      if (src < 0 || lot < 0) {
        this.turnAway(car);
        continue;
      }
      const s = this.sources[src] as SourceModel;
      cars.barrier[car] = this.bestSourceEntry(s, lot);
      cars.phase[car] = Phase.Backlog;
      (this.backlog[src] as number[]).push(car);
      this.progressed = true;
    }
    // 3. Cars at the head of each backlog get onto the road if there is room.
    let backlogTotal = 0;
    this.sources.forEach((s, si) => {
      const queue = this.backlog[si] as number[];
      while (queue.length > 0) {
        const car = queue[0] as number;
        if (!this.spawn(car, s, tick)) break;
        queue.shift();
      }
      backlogTotal += queue.length;
    });
    if (backlogTotal > this.maxBacklog) this.maxBacklog = backlogTotal;
    // 4. Movement, edge lane by edge lane, front to back.
    this.markManoeuvres();
    for (let li = 0; li < this.laneLists.length; li++) this.moveLane(li, now, tick, dt);
    // 5. Positions, crossings, queues, samples.
    this.afterMove(now, tick, dt);
    return this.progressed;
  }

  /** Entry barrier for a car starting at a source. */
  private bestSourceEntry(s: SourceModel, lot: number): number {
    let best = -1;
    let bestTime = Infinity;
    for (const gi of (this.lots[lot] as LotModel).entryBarriers) {
      const t = this.sourceTime(s, gi).time;
      if (t < bestTime) {
        bestTime = t;
        best = gi;
      }
    }
    return best;
  }

  private spawn(car: number, s: SourceModel, tick: number): boolean {
    const cars = this.cars;
    const gi = cars.barrier[car] as number;
    if (gi < 0) {
      this.turnAway(car);
      return true;
    }
    const start = this.sourceTime(s, gi);
    if (!Number.isFinite(start.time)) {
      this.turnAway(car);
      return true;
    }
    const g = this.groups[gi] as BarrierGroup;
    if (start.edge === g.edge) {
      // Starting right on the approach: admission and lane choice happen here.
      if (cars.admitted[car] === 0) {
        cars.edge[car] = start.edge;
        cars.pos[car] = start.pos;
        if (!this.admit(car)) {
          if (cars.state[car] === AgentState.TurnedAway) return true;
          cars.edge[car] = -1;
          return false;
        }
      }
      const k = this.pickBarrierLane(g, start.pos, false, 0);
      if (k < 0) return false;
      this.insertCar(car, start.edge, k, start.pos, tick);
      this.commitBarrier(car, g, k);
    } else {
      const lane = this.insertLane(start.edge, start.pos, -1);
      if (lane < 0 || !this.placeFree(start.edge, lane, start.pos) || !this.requestPlace(car, start.edge, start.pos, tick)) return false;
      this.insertCar(car, start.edge, lane, start.pos, tick);
      cars.phase[car] = Phase.ToEntry;
    }
    if (cars.state[car] === AgentState.Pending) this.setState(car, AgentState.Driving);
    this.positionOnEdge(car);
    return true;
  }

  private pullOut(car: number, now: number, tick: number): boolean {
    const cars = this.cars;
    const lotI = cars.lot[car] as number;
    const lot = this.lots[lotI] as LotModel;
    const s = cars.stall[car] as number;
    const bank = this.bank as LaneBank;
    // Exit barrier: quickest from the stall, plus the expected wait for its lanes.
    let best = -1;
    let bestCost = Infinity;
    let bestEdge = -1;
    let bestPos = 0;
    for (const gi of lot.exitBarriers) {
      const g = this.groups[gi] as BarrierGroup;
      for (const dir of [0, 1]) {
        let edge = lot.accessEdge[s] as number;
        if (dir === 1) {
          const twin = (this.network.edges[edge] as { twin: number }).twin;
          if (twin < 0) continue;
          edge = twin;
        }
        // Reversing out, the car joins its lane this far along (mirror of turning in).
        const pos = this.stallStop(lot, s, edge);
        let committed = 0;
        for (const id of g.laneIds) committed += bank.committed(id);
        const cost = this.network.timeBetween(edge, pos, g.edge, g.stopPos) + (committed / g.laneCount) * g.meanBusy;
        if (cost < bestCost) {
          bestCost = cost;
          best = gi;
          bestEdge = edge;
          bestPos = pos;
        }
      }
    }
    if (best < 0 || !Number.isFinite(bestCost)) return false;
    const lane = this.insertLane(bestEdge, bestPos, -1);
    if (lane < 0 || !this.placeFree(bestEdge, lane, bestPos)) return false;
    // The lane pose it reverses into, and a clear path there (D-083 R5).
    const p = this.point;
    this.carPose(bestEdge, lane, bestPos, -1, -1, p);
    cars.manX[car] = p[0] as number;
    cars.manY[car] = p[1] as number;
    cars.manHx[car] = p[2] as number;
    cars.manHy[car] = p[3] as number;
    cars.manDur[car] = this.manoeuvreTime(car, lot, s, false);
    if (!this.sweepClear(car, lot, s, false, bestEdge) || !this.requestPlace(car, bestEdge, bestPos, tick)) return false;
    this.insertCar(car, bestEdge, lane, bestPos, tick);
    cars.barrier[car] = best;
    cars.phase[car] = Phase.PullOut;
    cars.phaseUntil[car] = now + (cars.manDur[car] as number);
    this.manoeuvring.push(car);
    cars.admitted[car] = 1;
    const st = this.lotState[lotI] as Record<LotScalar, number>;
    st.inStalls -= 1;
    this.releaseStall(lotI, s);
    this.setState(car, AgentState.Driving);
    return true;
  }

  /**
   * Cars turning into or out of a stall block the opposite lane of a two-way aisle at their access
   * point (manoeuvreBlocks), so nobody drives through them.
   */
  private markManoeuvres(): void {
    for (const list of this.manoeuvreBlocks) list.length = 0;
    this.manoeuvring.length = 0;
    const cars = this.cars;
    const net = this.network;
    for (let li = 0; li < this.laneLists.length; li++) {
      for (const car of this.laneLists[li] as number[]) {
        const phase = cars.phase[car] as number;
        if (phase !== Phase.ParkingIn && phase !== Phase.PullOut) continue;
        this.manoeuvring.push(car);
        const edge = cars.edge[car] as number;
        const e = net.edges[edge] as { twin: number; length: number };
        if (e.twin < 0) continue;
        const lot = this.lots[cars.lot[car] as number] as LotModel;
        const s = cars.stall[car] as number;
        const along = edge === lot.accessEdge[s] ? (lot.accessPos[s] as number) : e.length - (lot.accessPos[s] as number);
        (this.manoeuvreBlocks[e.twin] as number[]).push(e.length - along);
      }
    }
  }

  /**
   * How far past the end of `edge` the front of `car` may come (negative: it must stop short of
   * the end): the room behind the last car at the start of the next edge of its route, in the
   * lanes it could take there (the best of them). A car that has just entered the next edge still
   * reaches back over the junction, so the car behind keeps its gap across it. Infinity if the
   * next edge has an empty lane or the route ends here.
   */
  private roomBeyond(car: number, edge: number, phase: number): number {
    const cars = this.cars;
    const toBarrier = phase === Phase.ToEntry || phase === Phase.ToExit;
    const g = toBarrier ? (this.groups[cars.barrier[car] as number] as BarrierGroup) : null;
    const targetEdge = g !== null ? g.edge : (cars.tEdge[car] as number);
    if (targetEdge < 0) return Infinity;
    // Along the route: an empty lane of a short edge does not help if the car behind it is close.
    let offset = 0;
    let cur = edge;
    while (offset < this.spacing) {
      if (cur === targetEdge) return Infinity;
      const next = this.nextFor(car, cur, targetEdge);
      if (next < 0) return Infinity;
      const lanes = g !== null && next === g.edge ? g.laneCount : (this.network.edges[next] as { lanes: number }).lanes;
      let best = -Infinity;
      let empty = false;
      for (let l = 0; l < lanes; l++) {
        const list = this.listOf(next, l);
        if (list.length === 0) {
          empty = true;
          continue;
        }
        const room = offset + (cars.pos[list[list.length - 1] as number] as number) - this.spacing;
        if (room > best) best = room;
      }
      if (!empty) return best;
      if (next === targetEdge) return Infinity;
      offset += (this.network.edges[next] as { length: number }).length;
      cur = next;
    }
    return Infinity;
  }

  /** Writes the centre and heading of car c where it is now (on its edge lane, or turning into or out of its stall). */
  private poseOf(c: number, out: Float64Array): void {
    const cars = this.cars;
    const phase = cars.phase[c] as number;
    if (phase === Phase.ParkingIn || phase === Phase.PullOut) {
      this.manoeuvrePose(c, out);
      return;
    }
    this.carPose(cars.edge[c] as number, cars.lane[c] as number, cars.pos[c] as number, cars.prevEdge[c] as number, cars.prevLane[c] as number, out);
  }

  /** True if the body at pose `a` overlaps car c's body where it is now (separating axes of two rectangles), with `pad` metres to spare. */
  private hits(a: Float64Array, c: number, pad = 0): boolean {
    const b = this.poseB;
    this.poseOf(c, b);
    return this.hitsPose(a, b, pad);
  }

  /** True if bodies at poses a and b overlap, or come within `pad` metres of each other. */
  private hitsPose(a: Float64Array, b: Float64Array, pad = 0): boolean {
    const dx = (b[0] as number) - (a[0] as number);
    const dy = (b[1] as number) - (a[1] as number);
    const hl = this.settings.carLength / 2;
    const r2 = 4 * (hl * hl + 0.25 * CAR_WIDTH * CAR_WIDTH);
    if (dx * dx + dy * dy >= (pad === 0 ? r2 : r2 + 4 * pad * Math.sqrt(r2) + pad * pad)) return false;
    const hw = CAR_WIDTH / 2;
    const ax = a[2] as number;
    const ay = a[3] as number;
    const bx = b[2] as number;
    const by = b[3] as number;
    // Axes: both cars' headings and their normals. Projection half-extent of a rectangle with
    // heading h on axis u: hl·|h·u| + hw·|h⊥·u|.
    const axes = this.axes;
    axes[0] = ax;
    axes[1] = ay;
    axes[2] = -ay;
    axes[3] = ax;
    axes[4] = bx;
    axes[5] = by;
    axes[6] = -by;
    axes[7] = bx;
    for (let k = 0; k < 8; k += 2) {
      const ux = axes[k] as number;
      const uy = axes[k + 1] as number;
      const ra = hl * Math.abs(ax * ux + ay * uy) + hw * Math.abs(-ay * ux + ax * uy);
      const rb = hl * Math.abs(bx * ux + by * uy) + hw * Math.abs(-by * ux + bx * uy);
      if (Math.abs(dx * ux + dy * uy) >= ra + rb + pad) return false;
    }
    return true;
  }

  /**
   * True if car `car` (on `edge`, lane `lane`, now at `pos`, k-th in its lane list) would overlap a
   * car that goes before it if it moved to `to`. Who goes first is a strict order, so two cars can
   * never wait for each other: the car ahead in the same lane; on the same edge the car further
   * along (then the lower lane); at a junction the cars already past it, then the car nearest to it
   * (then the lower edge id); just after a junction the car further along (then the lower edge id).
   */
  private blockedAt(car: number, edge: number, lane: number, k: number, list: readonly number[], pos: number, to: number, prevEdge = this.cars.prevEdge[car] as number, prevLane = this.cars.prevLane[car] as number): boolean {
    const cars = this.cars;
    const net = this.network;
    const me = this.poseA;
    this.carPose(edge, lane, to, prevEdge, prevLane, me);
    if (k > 0 && this.hits(me, list[k - 1] as number)) return true;
    const e = net.edges[edge] as { lanes: number; length: number; from: number; to: number };
    const reach = this.spacing + 6;
    for (let l = 0; l < e.lanes; l++) {
      if (l === lane) continue;
      for (const o of this.listOf(edge, l)) {
        const po = cars.pos[o] as number;
        if (po < to - reach || po > to + reach) continue;
        if (po < pos || (po === pos && l > lane)) continue;
        if (this.hits(me, o)) return true;
        // Lanes merging after the junction: keep out of the path of the car ahead crossing over.
        if (e.length - po < NEAR_JUNCTION && e.length - to < NEAR_JUNCTION) {
          const nx = this.routeNext(o, edge, po);
          if (nx >= 0) {
            const en = net.edges[nx] as Edge;
            const nl = Math.min(l, en.lanes - 1);
            for (let d = 0; d <= this.settings.carLength + 1e-9 && d <= en.length; d += 1.5) {
              this.carPose(nx, nl, d, edge, l, this.poseC);
              if (this.hitsPose(me, this.poseC)) return true;
            }
          }
        }
      }
    }
    if (e.length - to < NEAR_JUNCTION) {
      const myDist = e.length - pos;
      // Cars just past the junction, also past a short edge after it (their rear reaches back).
      const outs = this.outsNear[e.to] as number[];
      for (const out of outs) {
        const eo = net.edges[out] as { lanes: number };
        for (let l = 0; l < eo.lanes; l++) {
          const ol = this.listOf(out, l);
          for (let m = ol.length - 1; m >= 0; m--) {
            const o = ol[m] as number;
            const po = cars.pos[o] as number;
            if (po >= NEAR_JUNCTION) break;
            if (this.hits(me, o)) return true;
            // Its rear still swinging across the junction (lanes merging): where it will pass.
            if (po < this.settings.carLength && (cars.prevEdge[o] as number) >= 0) {
              const ln = (net.edges[out] as Edge).length;
              for (let d = 1.5; d <= this.settings.carLength + 1e-9 && po + d <= ln; d += 1.5) {
                this.carPose(out, l, po + d, cars.prevEdge[o] as number, cars.prevLane[o] as number, this.poseC);
                if (this.hitsPose(me, this.poseC)) return true;
              }
            }
          }
        }
      }
      for (const inc of net.in[e.to] as number[]) {
        if (inc === edge) continue;
        const ei = net.edges[inc] as { lanes: number; length: number };
        for (let l = 0; l < ei.lanes; l++) {
          const il = this.listOf(inc, l);
          if (il.length === 0) continue;
          const o = il[0] as number;
          const dist = ei.length - (cars.pos[o] as number);
          if (dist >= NEAR_JUNCTION || dist > myDist || (dist === myDist && inc > edge)) continue;
          if (this.hits(me, o)) return true;
        }
      }
    }
    if (to < NEAR_JUNCTION) {
      for (const out of net.out[e.from] as number[]) {
        if (out === edge) continue;
        const eo = net.edges[out] as { lanes: number };
        for (let l = 0; l < eo.lanes; l++) {
          const ol = this.listOf(out, l);
          for (let m = ol.length - 1; m >= 0; m--) {
            const o = ol[m] as number;
            const po = cars.pos[o] as number;
            if (po >= NEAR_JUNCTION) break;
            if (po < pos || (po === pos && out > edge)) continue;
            if (this.hits(me, o)) return true;
          }
        }
      }
    }
    // A car turning into or out of a stall nearby (its rear may swing into another aisle): where it
    // is and where it is still going.
    for (const o of this.manoeuvring) {
      const ph = cars.phase[o] as number;
      if (o === car || (ph !== Phase.ParkingIn && ph !== Phase.PullOut)) continue;
      const dx = (cars.x[o] as number) - (me[0] as number);
      const dy = (cars.y[o] as number) - (me[1] as number);
      if (dx * dx + dy * dy > 400) continue;
      if (this.hits(me, o)) return true;
      const lot = this.lots[cars.lot[o] as number] as LotModel;
      // Anywhere on the rest of its way: it will not stop for a car that drove into its path.
      const t0 = this.manoeuvreDone(o, this.now);
      for (const u of SWEEP_SAMPLES) {
        this.manoeuvreAt(o, lot, cars.stall[o] as number, ph === Phase.ParkingIn, t0 + (1 - t0) * u, this.poseC);
        if (this.hitsPose(me, this.poseC, SWEEP_PAD)) return true;
      }
    }
    return false;
  }

  /** True if a car put down at `pos` on `edge`, lane `lane` (pulling out of a stall, starting at a source) overlaps no car around it. */
  private placeFree(edge: number, lane: number, pos: number): boolean {
    const cars = this.cars;
    const net = this.network;
    const me = this.poseA;
    this.carPose(edge, lane, pos, -1, -1, me);
    const e = net.edges[edge] as { lanes: number; length: number; from: number; to: number };
    const reach = this.spacing + 6;
    for (let l = 0; l < e.lanes; l++) {
      for (const o of this.listOf(edge, l)) {
        const po = cars.pos[o] as number;
        if (po >= pos - reach && po <= pos + reach && this.hits(me, o)) return false;
      }
    }
    const nodes = [pos < NEAR_JUNCTION ? e.from : -1, e.length - pos < NEAR_JUNCTION ? e.to : -1];
    for (const node of nodes) {
      if (node < 0) continue;
      for (const list of [this.outsNear[node] as number[], net.in[node] as number[]]) {
        for (const other of list) {
          if (other === edge) continue;
          const eo = net.edges[other] as { lanes: number; length: number };
          for (let l = 0; l < eo.lanes; l++) {
            for (const o of this.listOf(other, l)) {
              const po = cars.pos[o] as number;
              if ((po < NEAR_JUNCTION || eo.length - po < NEAR_JUNCTION) && this.hits(me, o)) return false;
            }
          }
        }
      }
    }
    return true;
  }

  /** The furthest of `to`, or a point halfway back towards `pos` (three times), where the car overlaps nobody ahead of it; `pos` if none. */
  private clearTo(car: number, edge: number, lane: number, k: number, list: readonly number[], pos: number, to: number): number {
    let p = to;
    for (let tries = 0; tries < 4; tries++) {
      if (!this.blockedAt(car, edge, lane, k, list, pos, p)) return p;
      p = pos + (p - pos) * 0.5;
    }
    return pos;
  }

  /** Moves the cars of one edge lane, front to back. */
  private moveLane(li: number, now: number, tick: number, dt: number): void {
    const list = this.laneLists[li] as number[];
    if (list.length === 0) return;
    const cars = this.cars;
    const net = this.network;
    let k = 0;
    while (k < list.length) {
      const car = list[k] as number;
      if (cars.movedTick[car] === tick) {
        k++;
        continue;
      }
      cars.movedTick[car] = tick;
      cars.queued[car] = 0;
      const phase = cars.phase[car] as number;
      const edge = cars.edge[car] as number;
      const e = net.edges[edge] as Edge;
      const pos = cars.pos[car] as number;
      // Manoeuvres hold the car (and its space) in place.
      if (phase === Phase.ParkingIn || phase === Phase.PullOut) {
        if ((cars.phaseUntil[car] as number) <= now) {
          if (phase === Phase.ParkingIn) {
            list.splice(k, 1);
            this.park(car, now);
            continue;
          }
          cars.phase[car] = Phase.ToExit;
          this.progressed = true;
          // The pulled-out car may already stand on its exit barrier's approach.
          const g = this.groups[cars.barrier[car] as number] as BarrierGroup;
          if (edge === g.edge) this.commitBarrier(car, g, Math.min(cars.lane[car] as number, g.laneCount - 1));
        }
        k++;
        continue;
      }
      // The driver's own speed: in the aisles each drives at its own pace (AISLE_SPEED_RANGE).
      const vFree = e.kind === 1 ? e.speed * (this.aisleFactor[car] as number) : e.speed;
      const vmax = vFree * dt;
      // The tightest constraint ahead; `held` if it is one that makes a queue (the car in front,
      // an unserved barrier, a full next edge), as opposed to the car's own target or a crossing.
      // leaderV: the speed of what sets it (the car in front; 0 for a stop line).
      let limit = Infinity;
      let held = false;
      let stopsHere = false;
      let leaderV = 0;
      const v = cars.speed[car] as number;
      if (phase === Phase.ToStall && (cars.stall[car] as number) < 0) this.lookForStall(car, edge, pos, v);
      let carLimit = -Infinity;
      if (k > 0) {
        limit = (cars.pos[list[k - 1] as number] as number) - this.spacing;
        leaderV = cars.speed[list[k - 1] as number] as number;
        held = true;
        // A courteous driver queueing out of an aisle leaves a gap people can walk through; most
        // drivers close up and block the walkway (D-083).
        if (this.courteous[car] === 1 && leaderV < 0.5 && e.kind === 1 && (phase === Phase.ToExit || phase === Phase.AtExit)) limit -= COURTESY_GAP;
        carLimit = limit;
      }
      if (phase === Phase.AtEntry || phase === Phase.AtExit) {
        const g = this.groups[cars.barrier[car] as number] as BarrierGroup;
        if (edge === g.edge) {
          stopsHere = true;
          if (g.stopPos < limit) {
            limit = g.stopPos;
            leaderV = 0;
            held = true;
          }
        }
      }
      if ((phase === Phase.ToStall || phase === Phase.ToSink) && edge === cars.tEdge[car] && pos <= (cars.tPos[car] as number) + AT_STOP) {
        stopsHere = true;
        if ((cars.tPos[car] as number) < limit) {
          limit = cars.tPos[car] as number;
          leaderV = 0;
          held = false;
        }
      }
      if (k === 0 && !stopsHere) {
        // Keep the gap to the car that has just entered the next edge.
        const room = this.roomBeyond(car, edge, phase);
        if (e.length + room < limit) {
          limit = e.length + room;
          // The car beyond is driving on: assume it keeps our speed.
          leaderV = v;
          held = true;
        }
      }
      const blocks = this.manoeuvreBlocks[edge] as number[];
      for (let j = 0; j < blocks.length; j++) {
        const line = (blocks[j] as number) - MANOEUVRE_CLEAR;
        if (pos <= line + AT_STOP && line < limit) {
          limit = line;
          leaderV = 0;
          held = false;
        }
      }
      const crossings = this.edgeCrossings[edge] as number[];
      const myLane = cars.lane[car] as number;
      for (let j = 0; j < crossings.length; j += 1 + e.lanes) {
        const ci = crossings[j] as number;
        const ped = this.pedOnCrossing[ci] as number;
        if (ped === 0) continue;
        const edgeAt = (crossings[j + 1 + myLane] as number) - (this.crossings[ci] as CrossingModel).half;
        const line = edgeAt - STOP_MARGIN;
        // Someone on the crossing (1): stop at the line, or anywhere before the crossing if there is
        // still room to brake. Someone about to step on (2): yield if it can be done comfortably (D-083 R5).
        const mustStop = ped === 1 && (pos <= line + AT_STOP || (pos < edgeAt && (v * v) / (2 * IDM_B_MAX) < edgeAt - pos));
        let yields = ped === 2 && pos <= line && (v * v) / (2 * IDM_B) < line - pos + AT_STOP && this.yieldsAt(car, ci, e.kind);
        // Stopped at the line: wait YIELD_PATIENCE for the person to step on, then drive on.
        if (yields && pos >= line - 1) {
          const key = edge * this.crossings.length + ci;
          if (cars.yieldAt[car] !== key) {
            cars.yieldAt[car] = key;
            cars.yieldSince[car] = now;
          }
          yields = now - (cars.yieldSince[car] as number) < YIELD_PATIENCE;
        }
        if ((mustStop || yields) && line < limit) {
          limit = line;
          leaderV = 0;
          held = false;
        }
      }
      // Junction ahead (D-083 R5): stop at its stop line until the car holds it.
      if (this.controlled[e.to] === 1 && !this.holds(car, e.to)) {
        const stopLine = Math.max(0, e.length - (this.stopBack[edge] as number));
        const out = this.routeNext(car, edge, pos);
        const ownStop = phase === Phase.AtEntry || phase === Phase.AtExit ? (edge === (this.groups[cars.barrier[car] as number] as BarrierGroup).edge ? (this.groups[cars.barrier[car] as number] as BarrierGroup).stopPos : Infinity) : stopsHere ? (cars.tPos[car] as number) : out >= 0 ? Infinity : -Infinity;
        if (ownStop > stopLine + AT_STOP && stopLine - pos <= (v * v) / (2 * IDM_B) + v * dt + 1) {
          const ok = (out < 0 || this.roomOn(car, out)) && this.requestJunction(car, edge, out, tick);
          if (!ok) {
            const line = Math.max(stopLine, pos);
            if (line < limit) {
              limit = line;
              leaderV = 0;
              held = true;
            }
          }
        }
      }
      // Intelligent Driver Model: accelerate towards the edge's speed, brake for what is ahead.
      const a = this.maxAccel[car] as number;
      const ratio = v / vFree;
      const r2 = ratio * ratio;
      let acc = 1 - r2 * r2;
      if (limit !== Infinity) {
        const gap = limit - pos + IDM_S0;
        // Time headway behind a car; up to a stop line drivers only keep their braking distance.
        let want = IDM_S0 + v * (limit === carLimit ? (this.headway[car] as number) : 0) + (v * (v - leaderV)) / (2 * Math.sqrt(a * IDM_B));
        if (want < IDM_S0) want = IDM_S0;
        const q = want / (gap > 0.1 ? gap : 0.1);
        acc -= q * q;
      }
      acc *= a;
      if (acc < -IDM_B_MAX) acc = -IDM_B_MAX;
      // A standing driver moves off only after its reaction time (the start-up wave of a queue).
      let reacting = false;
      // Its reaction time runs from when the car ahead moves off (or the way clears).
      if (v <= 1e-9 && (acc > 0 || (limit === carLimit && leaderV > 0))) {
        if (Number.isNaN(cars.wantSince[car] as number)) cars.wantSince[car] = now;
        if (acc > 0 && now - (cars.wantSince[car] as number) < (this.reaction[car] as number) - 1e-9) {
          acc = 0;
          reacting = true;
          this.progressed = true;
        }
      } else cars.wantSince[car] = NaN;
      let vNew = v + acc * dt;
      if (vNew < 0) vNew = 0;
      let desired = pos + 0.5 * (v + vNew) * dt;
      // Pull up to a stop line (IDM only approaches it asymptotically).
      if (!reacting && leaderV === 0 && limit !== Infinity && limit - desired < IDM_SNAP && vNew < 1.5) desired = limit > desired ? limit : desired;
      if (k === 0 && !stopsHere && desired > e.length && limit >= e.length && !this.blockedAt(car, edge, cars.lane[car] as number, k, list, pos, e.length)) {
        // Reaching the end of the edge: on to the next one if it has room.
        const r = this.transfer(car, edge, desired - e.length, tick);
        if (r === 1) {
          cars.accel[car] = (vNew - v) / dt;
          cars.speed[car] = vNew;
          list.splice(k, 1);
          continue;
        }
        if (r === 2) {
          // Turned away: already taken off this lane.
          if (list[k] === car) list.splice(k, 1);
          continue;
        }
        // No room ahead: wait at the end of the edge (spillback).
        limit = e.length;
        held = true;
      }
      let newPos = Math.max(pos, Math.min(desired, limit, e.length));
      if (newPos > pos) {
        // Never into another car's body (corners, junctions, neighbouring lanes).
        const clear = this.clearTo(car, edge, cars.lane[car] as number, k, list, pos, newPos);
        if (clear < newPos) {
          newPos = clear;
          held = true;
          limit = Math.min(limit, clear);
        }
      }
      if (newPos !== pos) this.progressed = true;
      // A searching driver at the head of a jam that has not moved for STUCK_REROUTE seconds tries
      // a stall it can reach another way (drivers do not wait for ever behind a blocked aisle).
      if (phase === Phase.ToStall && k === 0) {
        if (newPos > pos + 1e-9) cars.stuckSince[car] = NaN;
        else if (Number.isNaN(cars.stuckSince[car] as number)) cars.stuckSince[car] = now;
        else if (now - (cars.stuckSince[car] as number) > STUCK_REROUTE && (cars.stall[car] as number) < 0) {
          const avoid = this.routeNext(car, edge, pos);
          if (avoid >= 0) {
            const other = this.pickGoal(car, avoid, edge, pos);
            if (other >= 0) {
              this.setGoal(car, other, edge, pos, avoid);
              this.progressed = true;
            }
          }
          cars.stuckSince[car] = now;
        }
      }
      cars.pos[car] = newPos;
      // Held back harder than the model's step (a stop line, another car's body): slower.
      const moved = (newPos - pos) / dt;
      const vEnd = newPos >= desired - 1e-9 ? vNew : Math.min(vNew, moved);
      cars.accel[car] = (vEnd - v) / dt;
      cars.speed[car] = vEnd;
      // Queued: held up by the car in front, a barrier or a full road, and crawling (with the IDM a
      // car standing in a queue does not try to drive past what holds it).
      if (held && limit - newPos < this.spacing && newPos - pos < 0.5 * vmax) cars.queued[car] = 1;
      this.arrive(car, edge, newPos);
      if (cars.edge[car] !== edge) {
        // Reached its road end: no longer in this list.
        if (list[k] === car) list.splice(k, 1);
        continue;
      }
      k++;
    }
  }

  /**
   * Moves a car from the end of `edge` onto the next edge of its route (the caller removes it from
   * its old lane). Returns 1 if moved, 0 if it must wait (no room), 2 if it was turned away.
   */
  private transfer(car: number, edge: number, carry: number, tick: number): number {
    const cars = this.cars;
    const phase = cars.phase[car] as number;
    const gi = cars.barrier[car] as number;
    const toBarrier = phase === Phase.ToEntry || phase === Phase.ToExit;
    const targetEdge = toBarrier ? (this.groups[gi] as BarrierGroup).edge : (cars.tEdge[car] as number);
    if (targetEdge < 0) return 0;
    const next = this.nextFor(car, edge, targetEdge);
    if (next < 0) return 0;
    // Across a junction only while holding it (D-083 R5).
    if (!this.requestJunction(car, edge, next, tick)) return 0;
    const g = toBarrier ? (this.groups[gi] as BarrierGroup) : null;
    if (g !== null && next === g.edge) {
      // Entering the barrier's approach: admission (entry), then the barrier lane.
      if (g.kind === "entry" && cars.admitted[car] === 0) {
        if (!this.admit(car)) return cars.state[car] === AgentState.TurnedAway ? 2 : 0;
      }
      const k = this.pickBarrierLane(g, 0, true, carry);
      if (k < 0) return 0;
      const pos = this.landing(car, edge, g.edge, k, this.entryRoom(g.edge, k, carry));
      if (pos < 0) return 0;
      this.listOf(g.edge, k).push(car);
      cars.prevEdge[car] = edge;
      cars.prevLane[car] = cars.lane[car] as number;
      cars.edge[car] = g.edge;
      cars.lane[car] = k;
      cars.pos[car] = pos;
      cars.movedTick[car] = tick;
      this.commitBarrier(car, g, k);
      this.progressed = true;
      this.arrive(car, g.edge, pos);
      return 1;
    }
    const f = this.freestLane(next, carry);
    if (f.lane < 0) return 0;
    // A target right at the start of the edge (a stall by the aisle's entrance): stop on it, not past
    // it (else the car would go round the aisle for ever and never get there).
    const want = !toBarrier && next === targetEdge ? Math.min(f.pos, cars.tPos[car] as number) : f.pos;
    const pos = this.landing(car, edge, next, f.lane, want);
    if (pos < 0) return 0;
    this.listOf(next, f.lane).push(car);
    cars.prevEdge[car] = edge;
    cars.prevLane[car] = cars.lane[car] as number;
    cars.edge[car] = next;
    cars.lane[car] = f.lane;
    cars.pos[car] = pos;
    cars.movedTick[car] = tick;
    this.progressed = true;
    this.arrive(car, next, pos);
    return 1;
  }

  /**
   * Where on `next`, lane `lane` a car crossing from `edge` can put its front without its body (drawn
   * across the junction) overlapping a car already there: `pos`, else the start of the edge; −1 if
   * neither is clear.
   */
  private landing(car: number, edge: number, next: number, lane: number, pos: number): number {
    const list = this.listOf(next, lane);
    const prevLane = this.cars.lane[car] as number;
    if (!this.blockedAt(car, next, lane, list.length, list, 0, pos, edge, prevLane) && !this.mergeBlocked(car, edge, next, lane, pos)) return pos;
    if (pos > 0 && !this.blockedAt(car, next, lane, list.length, list, 0, 0, edge, prevLane) && !this.mergeBlocked(car, edge, next, lane, 0)) return 0;
    return -1;
  }

  /**
   * True if a car crossing from `edge` onto `next` (front at `pos`, lane `lane`) would overlap a car
   * still on a road into the same junction (another lane of its own edge included: lanes merging)
   * that is nearer to the junction than it was (then the lower edge, then the lower lane goes first).
   */
  private mergeBlocked(car: number, edge: number, next: number, lane: number, pos: number): boolean {
    const cars = this.cars;
    const net = this.network;
    const e = net.edges[edge] as Edge;
    const myDist = e.length - (cars.pos[car] as number);
    const myLane = cars.lane[car] as number;
    const me = this.poseA;
    this.carPose(next, lane, pos, edge, myLane, me);
    for (const inc of net.in[e.to] as number[]) {
      const ei = net.edges[inc] as Edge;
      for (let l = 0; l < ei.lanes; l++) {
        if (inc === edge && l === myLane) continue;
        const il = this.listOf(inc, l);
        if (il.length === 0) continue;
        const o = il[0] as number;
        if (o === car) continue;
        const dist = ei.length - (cars.pos[o] as number);
        if (dist >= NEAR_JUNCTION || dist > myDist || (dist === myDist && (inc > edge || (inc === edge && l > myLane)))) continue;
        if (this.hits(me, o)) return true;
        // Nor anywhere along the way while its rear swings across the junction.
        const ln = (net.edges[next] as Edge).length;
        for (let d = 1.5; d <= this.settings.carLength + 1e-9 && pos + d <= ln; d += 1.5) {
          this.carPose(next, lane, pos + d, edge, myLane, this.poseC);
          this.poseOf(o, this.poseB);
          if (this.hitsPose(this.poseC, this.poseB)) return true;
        }
      }
    }
    return false;
  }

  /** Checks what a car has reached after moving: its stop line, its stall access, its road end. */
  private arrive(car: number, edge: number, pos: number): void {
    const cars = this.cars;
    const phase = cars.phase[car] as number;
    if (phase === Phase.AtEntry || phase === Phase.AtExit) {
      const g = this.groups[cars.barrier[car] as number] as BarrierGroup;
      if (cars.ready[car] === 0 && edge === g.edge && pos >= g.stopPos - AT_STOP && (g.kind === "exit" || cars.token[car] === 1)) {
        cars.ready[car] = 1;
        (this.bank as LaneBank).markReady(cars.barrierLane[car] as number, car);
      }
    } else if (phase === Phase.ToStall && edge === cars.tEdge[car] && Math.abs(pos - (cars.tPos[car] as number)) <= AT_STOP) {
      // (A stall chosen behind the car on its own edge is reached the long way round.)
      // At the stall it was heading for (D-083 R5): take it if it is still free, else look again.
      const lotI = cars.lot[car] as number;
      const lot = this.lots[lotI] as LotModel;
      const owner = this.stallOwner[lotI] as Int32Array;
      let s = cars.stall[car] as number;
      if (s < 0) {
        const goal = cars.goal[car] as number;
        if (goal < 0 || owner[goal] !== -1) {
          this.setGoal(car, this.pickGoal(car), edge, pos);
          return;
        }
        this.takeStall(car, lotI, goal);
        s = goal;
        this.progressed = true;
      }
      // Turn in once the way is clear, from where the car stands (lined up with the aisle, even if its
      // rear is still turning in from the edge before: the turn into the stall needs the aisle's line).
      const p = this.point;
      this.carPose(edge, cars.lane[car] as number, pos, -1, -1, p);
      cars.manX[car] = p[0] as number;
      cars.manY[car] = p[1] as number;
      cars.manHx[car] = p[2] as number;
      cars.manHy[car] = p[3] as number;
      cars.manDur[car] = this.manoeuvreTime(car, lot, s, true);
      if (!this.sweepClear(car, lot, s, true, edge)) {
        // Kept from turning in for long (a car waiting for the junction this one stands in, say):
        // it gives the stall up and looks for another one.
        if (Number.isNaN(cars.blockedSince[car] as number)) cars.blockedSince[car] = this.now;
        else if (this.now - (cars.blockedSince[car] as number) > STALL_GIVE_UP) {
          const other = this.pickGoal(car);
          if (other >= 0) {
            owner[s] = -1;
            (this.lotState[lotI] as Record<LotScalar, number>).taken -= 1;
            cars.stall[car] = -1;
            cars.token[car] = 1;
            cars.blockedSince[car] = NaN;
            this.setGoal(car, other, edge, pos);
            this.progressed = true;
          }
        }
        return;
      }
      cars.blockedSince[car] = NaN;
      cars.phase[car] = Phase.ParkingIn;
      cars.phaseUntil[car] = this.now + (cars.manDur[car] as number);
      this.manoeuvring.push(car);
      this.progressed = true;
    } else if (phase === Phase.ToSink && edge === cars.tEdge[car] && pos >= (cars.tPos[car] as number) - AT_STOP) {
      this.removeFromLane(car);
      cars.edge[car] = -1;
      cars.phase[car] = Phase.Done;
      this.departedCars += 1;
      this.setState(car, AgentState.Departed);
      (this.hooks as VehicleHooks).departed(car);
    }
  }

  private now = 0;

  private park(car: number, now: number): void {
    const cars = this.cars;
    const lotI = cars.lot[car] as number;
    const lot = this.lots[lotI] as LotModel;
    const st = this.lotState[lotI] as Record<LotScalar, number>;
    const s = cars.stall[car] as number;
    cars.edge[car] = -1;
    cars.vx[car] = 0;
    cars.vy[car] = 0;
    cars.phase[car] = Phase.Parked;
    st.inStalls += 1;
    st.parked += 1;
    if (st.inStalls > st.maxOccupancy) st.maxOccupancy = st.inStalls;
    st.searchSum += now - (cars.passedEntryAt[car] as number);
    cars.x[car] = lot.stallX[s] as number;
    cars.y[car] = lot.stallY[s] as number;
    // Reversed in: it faces out of the stall.
    const facing = this.reverseIn[car] === 1 ? -1 : 1;
    cars.hx[car] = facing * (lot.stallHx[s] as number);
    cars.hy[car] = facing * (lot.stallHy[s] as number);
    cars.vx[car] = 0;
    cars.vy[car] = 0;
    this.setState(car, AgentState.Parked);
    this.releaseCars.push(car);
    this.releaseAt.push(now + this.settings.exitDelay);
  }

  /**
   * Centre and heading of a car whose front is at `pos` on `edge`, lane `lane`: the middle of the
   * chord from its rear (a car length back along its lane, on the edge lane it came from while its
   * rear is still there) to its front, facing along that chord (D-083 R5). On a straight lane this
   * is half a car length behind the front; on a bend or across a junction the body follows the
   * chord instead of sticking out of the lane. A car put down near the start of an edge (no edge
   * behind it) extends straight back.
   */
  private carPose(edge: number, lane: number, pos: number, prevEdge: number, prevLane: number, out: Float64Array): void {
    const len = this.settings.carLength;
    const net = this.network;
    const rear = this.rearPoint;
    net.pointAt(edge, pos, lane, out);
    if (pos >= len) net.pointAt(edge, pos - len, lane, rear);
    else if (prevEdge >= 0) net.pointAt(prevEdge, Math.max(0, (net.edges[prevEdge] as { length: number }).length + pos - len), prevLane, rear);
    else {
      net.pointAt(edge, 0, lane, rear);
      rear[0] = (rear[0] as number) - (rear[2] as number) * (len - pos);
      rear[1] = (rear[1] as number) - (rear[3] as number) * (len - pos);
    }
    const dx = (out[0] as number) - (rear[0] as number);
    const dy = (out[1] as number) - (rear[1] as number);
    const l = Math.sqrt(dx * dx + dy * dy);
    out[0] = ((out[0] as number) + (rear[0] as number)) / 2;
    out[1] = ((out[1] as number) + (rear[1] as number)) / 2;
    if (l > 1e-6) {
      out[2] = dx / l;
      out[3] = dy / l;
    }
  }

  /** Sets a car's x, y and heading from its place on its edge lane. */
  private positionOnEdge(car: number): void {
    const cars = this.cars;
    const p = this.point;
    this.carPose(cars.edge[car] as number, cars.lane[car] as number, cars.pos[car] as number, cars.prevEdge[car] as number, cars.prevLane[car] as number, p);
    cars.x[car] = p[0] as number;
    cars.y[car] = p[1] as number;
    cars.hx[car] = p[2] as number;
    cars.hy[car] = p[3] as number;
  }

  private afterMove(now: number, tick: number, dt: number): void {
    const cars = this.cars;
    const net = this.network;
    this.crossingBlocked.fill(0);
    this.queueMetres.fill(0);
    this.queueCars.fill(0);
    this.queueOnPublic.fill(0);
    for (const list of this.heldDist) list.length = 0;
    for (const list of this.heldPublic) list.length = 0;
    for (const list of this.heldSlack) list.length = 0;
    for (let li = 0; li < this.laneLists.length; li++) {
      const list = this.laneLists[li] as number[];
      for (const car of list) {
        const edge = cars.edge[car] as number;
        const x0 = cars.x[car] as number;
        const y0 = cars.y[car] as number;
        const phase = cars.phase[car] as number;
        if (phase === Phase.ParkingIn || phase === Phase.PullOut) {
          // Turning into or out of the stall (D-083 R5: along a curve, see manoeuvreAt).
          const p = this.point;
          this.manoeuvrePose(car, p);
          cars.x[car] = p[0] as number;
          cars.y[car] = p[1] as number;
          cars.hx[car] = p[2] as number;
          cars.hy[car] = p[3] as number;
          // Turning across a crossing's walkway: people wait.
          if (this.crossings.length > 0) {
            for (const t of SWEEP_SAMPLES) {
              this.manoeuvreAt(car, this.lots[cars.lot[car] as number] as LotModel, cars.stall[car] as number, phase === Phase.ParkingIn, Math.max(this.manoeuvreDone(car, now), t), this.poseC);
              const ci = this.crossingAt(this.poseC[0] as number, this.poseC[1] as number);
              if (ci >= 0) this.crossingBlocked[ci] = 1;
            }
          }
        } else this.positionOnEdge(car);
        cars.vx[car] = Number.isNaN(x0) ? 0 : ((cars.x[car] as number) - x0) / dt;
        cars.vy[car] = Number.isNaN(y0) ? 0 : ((cars.y[car] as number) - y0) / dt;
        // Crossings blocked by a car standing across them, or (D-083 R5) by a moving car already past
        // its stop line: too close to stop, so people wait for it to pass.
        const crossings = this.edgeCrossings[edge] as number[];
        if (crossings.length > 0) {
          const front = cars.pos[car] as number;
          const standing = Math.abs(cars.vx[car] as number) + Math.abs(cars.vy[car] as number) < 0.1;
          const stride = 1 + (net.edges[edge] as Edge).lanes;
          for (let j = 0; j < crossings.length; j += stride) {
            const ci = crossings[j] as number;
            const at = crossings[j + 1 + (cars.lane[car] as number)] as number;
            const half = (this.crossings[ci] as CrossingModel).half;
            const from = standing ? at - half : at - half - STOP_MARGIN + AT_STOP;
            if (front >= from && front - this.settings.carLength <= at + half) this.crossingBlocked[ci] = 1;
            // A driver who will not yield, arriving within the gap people need: they wait for it.
            else if (!standing && front < from) {
              const vc = cars.speed[car] as number;
              const ahead = at - half - front;
              // Too close to stop for someone stepping on, or (not yielding) arriving within the gap.
              if (ahead < (vc * vc) / (2 * IDM_B_MAX) + STOP_MARGIN || (ahead < vc * CROSS_GAP && !this.yieldsAt(car, ci, (net.edges[edge] as Edge).kind))) this.crossingBlocked[ci] = 1;
            }
          }
        }
        // Candidates for the queues in front of barriers.
        if (cars.queued[car] === 1 && (phase === Phase.ToEntry || phase === Phase.AtEntry || phase === Phase.ToExit || phase === Phase.AtExit)) {
          const gi = cars.barrier[car] as number;
          const g = this.groups[gi] as BarrierGroup;
          (this.heldDist[gi] as number[]).push(net.distanceBetween(edge, cars.pos[car] as number, g.edge, g.stopPos));
          const ed = net.edges[edge] as Edge;
          (this.heldPublic[gi] as number[]).push(ed.publicRoad ? 1 : 0);
          // Held at a junction's stop line: the box and the room needed beyond it are part of the queue.
          const atJunction = this.controlled[ed.to] === 1 && !this.holds(car, ed.to) && (cars.pos[car] as number) >= ed.length - (this.stopBack[edge] as number) - AT_STOP;
          (this.heldSlack[gi] as number[]).push(atJunction ? (this.stopBack[edge] as number) + (this.junctionRelease[ed.to] as number) : 0);
        }
      }
    }
    // The unbroken chain of held cars from each stop line backwards.
    const maxGap = 1.5 * this.spacing;
    this.groups.forEach((_, gi) => {
      const dist = this.heldDist[gi] as number[];
      if (dist.length === 0) return;
      const pub = this.heldPublic[gi] as number[];
      const slack = this.heldSlack[gi] as number[];
      const order = dist.map((_, k) => k).sort((a, b) => (dist[a] as number) - (dist[b] as number) || a - b);
      let reach = -Infinity;
      let front = 0;
      for (const k of order) {
        const d = dist[k] as number;
        if (d - front > maxGap + (slack[k] as number)) break;
        front = d;
        reach = d;
        this.queueCars[gi] = (this.queueCars[gi] as number) + 1;
        if (pub[k] === 1) this.queueOnPublic[gi] = 1;
      }
      if (reach > -Infinity) this.queueMetres[gi] = reach + this.settings.carLength;
    });
    // Cars that could not get onto the road yet extend the queue beyond their source, but only if
    // the queue on the road already reaches back to the source (a car that briefly cannot pull in
    // next to another one is not a queue).
    this.sources.forEach((s, si) => {
      const queue = this.backlog[si] as number[];
      queue.forEach((car, rank) => {
        const gi = cars.barrier[car] as number;
        if (gi < 0) return;
        const g = this.groups[gi] as BarrierGroup;
        const start = this.sourceTime(s, gi);
        const atSource = net.distanceBetween(start.edge, start.pos, g.edge, g.stopPos);
        if ((this.queueMetres[gi] as number) < atSource - maxGap) return;
        const d = atSource + (rank + 1) * this.spacing;
        if (d > (this.queueMetres[gi] as number)) this.queueMetres[gi] = d;
        this.queueCars[gi] = (this.queueCars[gi] as number) + 1;
        if (s.publicRoad) this.queueOnPublic[gi] = 1;
      });
    });
    this.groups.forEach((_, gi) => {
      const q = this.queueState[gi] as Record<QueueScalar, number>;
      const m = this.queueMetres[gi] as number;
      q.metresSum += m * dt;
      if (m > q.maxMetres) {
        q.maxMetres = m;
        q.maxAt = now;
      }
      if ((this.queueCars[gi] as number) > q.maxCars) q.maxCars = this.queueCars[gi] as number;
      if (this.queueOnPublic[gi] === 1 && Number.isNaN(q.reachedAt)) q.reachedAt = now;
    });
    // Samples: barrier queues every queueSampleInterval, lot occupancy every throughput bin.
    if ((tick + 1) % this.settings.sampleTicks === 0) {
      const bank = this.bank as LaneBank;
      this.laneGroup.forEach((_, k) => (this.laneQueueSeries[k] as number[]).push(bank.queueLength(this.settings.laneBase + k)));
    }
    const binTicks = Math.round(this.settings.binSeconds / dt);
    if ((tick + 1) % binTicks === 0) this.lots.forEach((_, li) => (this.occupancySeries[li] as number[]).push((this.lotState[li] as Record<LotScalar, number>).inStalls));
  }

  // --- Output ---

  writeSnapshot(out: Float32Array, originX: number, originY: number): void {
    const n = this.carCount;
    const c = this.cars;
    for (let i = 0; i < n; i++) {
      out[i] = (c.x[i] as number) + originX;
      out[n + i] = (c.y[i] as number) + originY;
      out[2 * n + i] = c.vx[i] as number;
      out[3 * n + i] = c.vy[i] as number;
      out[4 * n + i] = c.hx[i] as number;
      out[5 * n + i] = c.hy[i] as number;
      out[6 * n + i] = c.state[i] as number;
      out[7 * n + i] = c.accel[i] as number;
    }
  }

  barrierStates(): BarrierLaneLive[] {
    const bank = this.bank as LaneBank;
    return this.laneGroup.map((gi, k) => {
      const laneId = this.settings.laneBase + k;
      return { laneId, barrierId: (this.groups[gi] as BarrierGroup).id, laneIndex: this.laneIndexInGroup[k] as number, queueLength: bank.queueLength(laneId), inService: bank.inService(laneId) >= 0 };
    });
  }

  lotStates(): LotLive[] {
    return this.lots.map((l, li) => {
      const st = this.lotState[li] as Record<LotScalar, number>;
      return { lotId: l.id, stalls: l.stallCount, occupied: st.inStalls, free: st.free, closed: st.closed === 1 };
    });
  }

  /** Raw report values (engine times); run.ts turns them into the schema's ParkingMetrics. */
  report(): {
    turnedAwayCars: number;
    divertedCars: number;
    maxBacklog: number;
    departedCars: number;
    lots: { state: Record<LotScalar, number>; occupancy: number[] }[];
    queues: Record<QueueScalar, number>[];
    laneThroughput: number[][];
    laneQueueSeries: number[][];
    laneGroup: number[];
    laneIndexInGroup: number[];
  } {
    return {
      turnedAwayCars: this.turnedAwayCars,
      divertedCars: this.divertedCars,
      maxBacklog: this.maxBacklog,
      departedCars: this.departedCars,
      lots: this.lots.map((_, li) => ({ state: { ...(this.lotState[li] as Record<LotScalar, number>) }, occupancy: [...(this.occupancySeries[li] as number[])] })),
      queues: this.queueState.map((q) => ({ ...q })),
      laneThroughput: this.laneThroughput.map((s) => [...s]),
      laneQueueSeries: this.laneQueueSeries.map((s) => [...s]),
      laneGroup: [...this.laneGroup],
      laneIndexInGroup: [...this.laneIndexInGroup],
    };
  }

  private buildLayout(venue: Venue, frame: LocalFrame, polylines: PolylineInput[]): VehicleLayout {
    const ox = frame.originX;
    const oy = frame.originY;
    const p = this.point;
    const lots = venue.parkingLots ?? [];
    return {
      roads: (venue.roads ?? []).map((r) => ({ id: r.id, points: r.points.map((q) => ({ x: q.x, y: q.y })), direction: r.direction, laneCount: r.laneCount, publicRoad: r.publicRoad === true })),
      aisles: polylines.filter((q) => q.kind === 1).map((q) => ({ lotId: (lots[q.owner] as { id: string }).id, points: q.points.map((pt) => ({ x: pt.x + ox, y: pt.y + oy })) })),
      lots: this.lots.map((l, li) => {
        const v = lots[li] as NonNullable<Venue["parkingLots"]>[number];
        const stalls: { x: number; y: number; hx: number; hy: number; angle: number }[] = [];
        for (let k = 0; k < l.stallCount; k++) stalls.push({ x: (l.stallX[k] as number) + ox, y: (l.stallY[k] as number) + oy, hx: l.stallHx[k] as number, hy: l.stallHy[k] as number, angle: l.stallAngle[k] as number });
        return { id: l.id, name: l.name, outline: v.outline.outer.map((q) => ({ x: q.x, y: q.y })), walkingExit: { x: v.walkingExit.x, y: v.walkingExit.y }, stalls, entryBarrierIds: [...v.entryBarrierIds], exitBarrierIds: [...v.exitBarrierIds], payStationId: l.payStationId };
      }),
      barriers: this.groups.map((g) => {
        const lanes: { x: number; y: number }[] = [];
        for (let k = 0; k < g.laneCount; k++) {
          this.network.pointAt(g.edge, g.stopPos, k, p);
          lanes.push({ x: (p[0] as number) + ox, y: (p[1] as number) + oy });
        }
        this.network.pointAt(g.edge, g.stopPos, 0, p);
        const b = (venue.vehicleBarriers ?? [])[g.index] as NonNullable<Venue["vehicleBarriers"]>[number];
        return {
          id: g.id,
          name: g.name,
          kind: g.kind,
          lotId: g.lot >= 0 ? (this.lots[g.lot] as LotModel).id : null,
          roadId: b.roadId,
          stopLine: { x: g.x + ox, y: g.y + oy },
          heading: { x: p[2] as number, y: p[3] as number },
          laneCount: g.laneCount,
          laneIds: [...g.laneIds],
          lanes,
        };
      }),
      crossings: this.crossings.map((c) => ({ id: c.id, a: { x: c.ax + ox, y: c.ay + oy }, b: { x: c.bx + ox, y: c.by + oy }, width: 2 * c.half })),
      approaches: this.groups.flatMap((g) => {
        const e = this.network.edges[g.edge] as Edge;
        if (e.lanes <= e.drawnLanes) return [];
        const points: { x: number; y: number }[] = [];
        const steps = Math.max(1, Math.ceil(e.length / 2));
        for (let k = 0; k <= steps; k++) {
          const at = (e.length * k) / steps;
          // Middle of the outermost lanes at this point.
          this.network.pointAt(g.edge, at, 0, p);
          const x0 = p[0] as number;
          const y0 = p[1] as number;
          this.network.pointAt(g.edge, at, e.lanes - 1, p);
          points.push({ x: (x0 + (p[0] as number)) / 2 + ox, y: (y0 + (p[1] as number)) / 2 + oy });
        }
        return [{ barrierId: g.id, points, width: e.lanes * LANE_WIDTH }];
      }),
      laneWidth: 3,
      carLength: this.settings.carLength,
    };
  }

  // --- Checkpoints ---

  save(): VehicleState {
    const arrays: Record<string, Float64Array | Int32Array | Uint8Array> = {};
    for (const name of CAR_ARRAYS) arrays[name] = this.cars[name].slice();
    return {
      cars: arrays,
      counts: this.counts.slice(),
      laneLists: packInts(this.laneLists),
      backlog: packInts(this.backlog),
      waiting: packInts(this.waiting),
      stallOwner: packInts(this.stallOwner.map((o) => Array.from(o))),
      holders: packFloats(this.holders),
      junctionQueue: packFloats(this.junctionQueue),
      lotScalars: Float64Array.from(this.lotState.flatMap((s) => LOT_SCALARS.map((k) => s[k]))),
      occupancy: packFloats(this.occupancySeries),
      queueScalars: Float64Array.from(this.queueState.flatMap((s) => QUEUE_SCALARS.map((k) => s[k]))),
      laneThroughput: packFloats(this.laneThroughput),
      laneQueueSeries: packFloats(this.laneQueueSeries),
      releaseCars: Int32Array.from(this.releaseCars),
      releaseAt: Float64Array.from(this.releaseAt),
      leaving: Int32Array.from(this.leaving),
      crossingBlocked: this.crossingBlocked.slice(),
      pedOnCrossing: this.pedOnCrossing.slice(),
      scalars: Float64Array.from([this.arrivalPtr, this.releasePtr, this.turnedAwayCars, this.divertedCars, this.maxBacklog, this.departedCars, this.now]),
    };
  }

  restore(s: VehicleState): void {
    for (const name of CAR_ARRAYS) {
      const src = s.cars[name];
      if (src === undefined) throw new RangeError(`The checkpoint has no car array "${name}"`);
      (this.cars[name] as Float64Array).set(src as Float64Array);
    }
    this.counts.set(s.counts);
    unpackInto(s.laneLists, this.laneLists);
    unpackInto(s.backlog, this.backlog);
    unpackInto(s.waiting, this.waiting);
    const owners: number[][] = this.stallOwner.map(() => []);
    unpackInto(s.stallOwner, owners);
    owners.forEach((o, li) => (this.stallOwner[li] as Int32Array).set(o));
    this.lotState.forEach((st, li) => LOT_SCALARS.forEach((k, j) => (st[k] = s.lotScalars[li * LOT_SCALARS.length + j] as number)));
    unpackInto(s.occupancy, this.occupancySeries);
    unpackInto(s.holders, this.holders);
    unpackInto(s.junctionQueue, this.junctionQueue);
    this.freeCostsAt.fill(-1);
    this.queueState.forEach((q, gi) => QUEUE_SCALARS.forEach((k, j) => (q[k] = s.queueScalars[gi * QUEUE_SCALARS.length + j] as number)));
    unpackInto(s.laneThroughput, this.laneThroughput);
    unpackInto(s.laneQueueSeries, this.laneQueueSeries);
    this.releaseCars.length = 0;
    this.releaseCars.push(...s.releaseCars);
    this.releaseAt.length = 0;
    this.releaseAt.push(...s.releaseAt);
    this.leaving.length = 0;
    this.leaving.push(...s.leaving);
    this.crossingBlocked.set(s.crossingBlocked);
    this.pedOnCrossing.set(s.pedOnCrossing);
    const sc = s.scalars;
    this.arrivalPtr = sc[0] as number;
    this.releasePtr = sc[1] as number;
    this.turnedAwayCars = sc[2] as number;
    this.divertedCars = sc[3] as number;
    this.maxBacklog = sc[4] as number;
    this.departedCars = sc[5] as number;
    this.now = sc[6] as number;
  }
}

/** A VehicleWorld's dynamic state as typed arrays (part of a run checkpoint). */
export interface VehicleState {
  readonly cars: Readonly<Record<string, Float64Array | Int32Array | Uint8Array>>;
  readonly counts: Int32Array;
  readonly laneLists: PackedInts;
  readonly backlog: PackedInts;
  readonly waiting: PackedInts;
  readonly stallOwner: PackedInts;
  readonly holders: PackedInts;
  readonly junctionQueue: PackedInts;
  readonly lotScalars: Float64Array;
  readonly occupancy: PackedInts;
  readonly queueScalars: Float64Array;
  readonly laneThroughput: PackedInts;
  readonly laneQueueSeries: PackedInts;
  readonly releaseCars: Int32Array;
  readonly releaseAt: Float64Array;
  readonly leaving: Int32Array;
  readonly crossingBlocked: Uint8Array;
  readonly pedOnCrossing: Uint8Array;
  readonly scalars: Float64Array;
}

export interface PackedInts {
  readonly data: Float64Array;
  readonly offsets: Int32Array;
}

/** Walking distances over a lot's aisles to the point nearest its walking exit (VehicleWorld.walkPath). */
interface WalkGraph {
  /** Per network node: walking distance to the exit point; Infinity if not connected by the lot's aisles. */
  readonly dist: Float64Array;
  /** Per node: the edge to walk next towards the exit point, −2 if the exit point's own edge, −1 if none. */
  readonly via: Int32Array;
  /** The exit point: a place on an aisle. */
  readonly edge: number;
  readonly pos: number;
}

/** Appends the points of edge `e` walked from offset `from` to offset `to` (either direction): its inner vertices, then the end point. */
function appendAlong(e: Edge, from: number, to: number, out: number[]): void {
  const cum = e.cum;
  if (to >= from) {
    for (let k = 0; k < cum.length; k++) if ((cum[k] as number) > from && (cum[k] as number) < to) out.push(e.xs[k] as number, e.ys[k] as number);
  } else {
    for (let k = cum.length - 1; k >= 0; k--) if ((cum[k] as number) < from && (cum[k] as number) > to) out.push(e.xs[k] as number, e.ys[k] as number);
  }
  // The end point, interpolated on its segment.
  let k = 1;
  while (k < cum.length - 1 && (cum[k] as number) < to) k++;
  const c0 = cum[k - 1] as number;
  const seg = (cum[k] as number) - c0;
  const f = seg > 0 ? Math.min(1, Math.max(0, (to - c0) / seg)) : 0;
  out.push((e.xs[k - 1] as number) + ((e.xs[k] as number) - (e.xs[k - 1] as number)) * f, (e.ys[k - 1] as number) + ((e.ys[k] as number) - (e.ys[k - 1] as number)) * f);
}

function packInts(lists: readonly (readonly number[])[]): PackedInts {
  return packFloats(lists);
}

function packFloats(lists: readonly (readonly number[])[]): PackedInts {
  const offsets = new Int32Array(lists.length + 1);
  for (let k = 0; k < lists.length; k++) offsets[k + 1] = (offsets[k] as number) + (lists[k] as readonly number[]).length;
  const data = new Float64Array(offsets[lists.length] as number);
  for (let k = 0; k < lists.length; k++) data.set(lists[k] as readonly number[], offsets[k] as number);
  return { data, offsets };
}

function unpackInto(p: PackedInts, into: number[][]): void {
  if (p.offsets.length !== into.length + 1) throw new RangeError("The checkpoint does not match this run");
  for (let k = 0; k < into.length; k++) {
    const list = into[k] as number[];
    list.length = 0;
    for (let i = p.offsets[k] as number; i < (p.offsets[k + 1] as number); i++) list.push(p.data[i] as number);
  }
}

/**
 * Where segment p0→p1 crosses segment q0→q1: the fraction along p (0..1), or −1 if they do not cross.
 */
function segmentIntersection(p0x: number, p0y: number, p1x: number, p1y: number, q0x: number, q0y: number, q1x: number, q1y: number): number {
  const rx = p1x - p0x;
  const ry = p1y - p0y;
  const sx = q1x - q0x;
  const sy = q1y - q0y;
  const den = rx * sy - ry * sx;
  if (den === 0) return -1;
  const qpx = q0x - p0x;
  const qpy = q0y - p0y;
  const t = (qpx * sy - qpy * sx) / den;
  const u = (qpx * ry - qpy * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : -1;
}

export { polylineLength };

/** A unit vector along (x, y), (1, 0) if it has no length. */
function unit(x: number, y: number): [number, number] {
  const l = Math.sqrt(x * x + y * y);
  return l > 0 ? [x / l, y / l] : [1, 0];
}
