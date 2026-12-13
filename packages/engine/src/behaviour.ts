/**
 * Realistic behaviour (D-081): the assumptions, their defaults, and the pure helpers run.ts uses.
 *
 * The simulation was built to answer "how long are the queues", and people walked the shortest
 * path at one steady speed and chose lanes with perfect knowledge. Real crowds do not: some people
 * hurry, some dawdle, look at their phones, wander, stop to look around, wait for friends, and only
 * see the lanes in front of them. Jams should come from that, not from an optimal crowd. Every
 * number below is an assumption (none is measured at a venue yet); all of them live in
 * RUN_DEFAULTS.behaviour (run.ts) and can be replaced per run through RunOptions.defaults.
 *
 * 1. Pace (activity.ts Pace), one per group, drawn when the run is created (stream Pace):
 *      hurried with probability hurriedShare (0.2), relaxed relaxedShare (0.25), else normal.
 *    Lateness: from lateWindow (900 s) before the event start on, the hurried probability rises
 *    linearly to lateHurriedShare (0.6) at the start and stays there for latecomers, and the relaxed
 *    probability falls to 0. The pace multiplies the free-speed draw (FreeSpeed stream, unchanged):
 *    hurried × 1.2, relaxed × 0.85, at most maxSpeed (2.5 m/s), before the group's slowest member
 *    sets the group's speed. Hurried people meander less, brake less and step aside more when
 *    overtaking (steering), never stop to look around, and jockey at 2 fewer people instead of 3.
 *
 * 2. Not the optimal line.
 *    - Meandering: a smooth sideways drift on top of the fixed PathOffset, ±0.35 m (hurried 0.1,
 *      relaxed 0.6) around the flow-field path, changing over about meanderPeriod (6 s). It is
 *      value noise: knots drawn from stream Meander per person and period, eased with smoothstep,
 *      so it needs no state (a cache only, rebuilt after a restore).
 *    - Points of interest (POIs): up to poiCount (5) open plaza spots before the entry lanes, chosen
 *      once per venue from the geometry (choosePointsOfInterest below), each with its own flow
 *      field. A group decides on arrival (stream Detour) whether to look around first: relaxed
 *      0.35, normal 0.08, hurried 0; it then walks to a POI drawn with weight 1 / (1 + detour /
 *      10 m) among those with a detour (extra walk) of at most maxDetour = 80 m and not already
 *      crowded (density there at most poiMaxDensity = 1 person/m²), stops within 2 + poiSpread
 *      (5) m of it (a personal distance, so a crowd stands around it, not on one point) looking
 *      around for 5–20 s (LookingAround), and with probability 0.3 visits a second one before
 *      heading for the lanes.
 *    - People who stop are obstacles for the others, like anyone else (no special treatment).
 *
 * 3. Activities while walking or standing (activity.ts Activity), in segments of at least 2 s
 *    (MIN_ACTIVITY_HOLD, the renderer's no-flicker contract), drawn from stream Activity:
 *    - Walking: a phone segment (10–40 s) with probability 0.25 (hurried 0.08, relaxed 0.3); on the
 *      phone a person walks at 0.75 × speed, and a third of phone segments start with a stop of
 *      2–6 s (reading or typing). A relaxed person stops to look around (3–8 s) with probability
 *      0.25 per segment (normal 0.06, hurried 0) while still well before the lanes. Nobody stops in
 *      their first 15 s on the site (SETTLE_TIME), so arrivals do not pile up where they appear. Otherwise
 *      8–30 s of plain walking.
 *    - Standing in a line (or its spill-back): a group with another member in the same line talks
 *      (Talking, 10–40 s); otherwise 0.6 look at their phone (15–60 s), else 5–20 s of nothing.
 *
 * 4. Groups stay together and meet up.
 *    - Cohesion: a follower (any member but the leader, the lowest id) walking the same leg as its
 *      leader compares its remaining walk along the shared flow field with the leader's: more than
 *      2.5 m behind it speeds up (× 1.2), more than 1.5 m ahead it slows (× 0.6);
 *      it drifts sideways towards the leader (part of the meander budget), and stops with the
 *      leader when the leader stops. A leader whose followers fall more than 3 m behind slows
 *      (× 0.75). The group shares the leader's POIs.
 *    - Lines: the first member to choose a lane commits every other member walking the same leg
 *      within groupCommitRadius (6 m) to the same lane at the same moment, so they are consecutive
 *      in the lane's FIFO and stand in neighbouring slots. That keeps the queueing core untouched:
 *      the FIFO order is simply the group's order, each member is still served alone, and the
 *      slot geometry places them one behind the other. A group changes lanes together: only its
 *      member furthest ahead in the lane applies the jockeying rule, and the others in that lane
 *      withdraw and commit right behind it (once per stage, as for anyone).
 *    - Meet-ups: meetUpShare (0.15) of the walking groups of 2 or more (not car occupants, not bus
 *      bursts) arrive split (stream MeetUp): the first half (rounded down, at least 1) arrives as
 *      drawn, the rest 2–8 min later at the same source. The first part waits (WaitingForSomeone)
 *      at a POI (drawn as for a detour) if one is within maxDetour and not crowded, else on its path as soon as
 *      it is within decisionDistance + meetMargin (10 m) of the lanes. The others walk there; once
 *      the first late member is within 3 m (or has walked past), everyone greets (Greeting, 2–4 s,
 *      standing) and they go on together. Someone who waits is Walking, not Queuing: not counted
 *      in any queue, no wait clock. After meetGiveUp (9 min, below the 10 min deadlock watchdog)
 *      the first part gives up and goes on.
 *
 * 5. Lane choice from what a person can see. Instead of exact counts for every lane, a person
 *    sees a lane's queue only within sightDistance (80 m, straight line to the back of its queue
 *    area) and with a clear line of sight over walkable cells; the count they see is off by up to
 *    ± perceptionNoise (30 %, stream LanePerception). A lane they cannot see is assumed to be as busy
 *    as the stage's open lanes are on average (a sense of how busy the venue is, from the crowd
 *    they walked through; exact counts per lane stay unknown), plus unknownLanePenalty (10 s) for
 *    not knowing. So a long queue in sight sends people to look elsewhere, and a short one keeps
 *    them. If they see no lane at all, all count as empty (they go by walking distance). The LaneChoice draws
 *    (nearest-lane share, logit pick) are unchanged.
 *
 * 6. Bus and tram bursts unload through doors. A timed busBurst (any source) no longer appears at
 *    one instant on one point: its groups get off over an unloading window of count /
 *    (burstDoors × doorRate) seconds (6 doors, 1.5 people per door per second), clamped to
 *    [30, 120] s, evenly spread (stream BurstUnload jitters each group within its share), through
 *    door positions burstDoorSpacing (4 m) apart along the kerb (the line through the source at a
 *    right angle to the way people walk off), each door spreading its people out with the usual
 *    arrival spiral.
 *
 * 7. Walking through a car park (vehicles.ts walkPath): out of the car, people walk from the
 *    stall to its access point on the aisle, along the lot's aisles by the shortest walking
 *    distance (aisles walkable both ways) to the aisle point nearest the lot's walking exit, and on
 *    to the exit; back to the car the same way reversed. The aisles are where people actually walk
 *    in a car park; this needs no walking grid inside the lot, and the path is a pure function of
 *    the stall, so only the waypoint index is state.
 *
 * Determinism: every draw is uniform(seed, stream, entity, index) with the new streams of
 * rng.ts; the per-person draw counter of the Activity stream is state (in the checkpoint).
 */

import { CELL_SIZE, type WalkGrid } from "./geometry.ts";
import type { FlowField } from "./flowField.ts";
import { buildFlowField } from "./flowField.ts";
import { uniform } from "./rng.ts";

/** An activity value is kept at least this long (s), so the 3D view never flickers. */
export const MIN_ACTIVITY_HOLD = 2;

/** Every behaviour assumption (defaults: RUN_DEFAULTS.behaviour in run.ts). Arrays by Pace: [normal, hurried, relaxed]. */
export interface BehaviourSettings {
  readonly hurriedShare: number;
  readonly relaxedShare: number;
  readonly lateWindow: number;
  readonly lateHurriedShare: number;
  readonly hurriedSpeedFactor: number;
  readonly relaxedSpeedFactor: number;
  readonly maxSpeed: number;
  readonly hurriedJockeyThreshold: number;
  readonly meanderAmplitude: readonly number[];
  readonly meanderPeriod: number;
  readonly phoneShare: readonly number[];
  readonly lookStopShare: readonly number[];
  readonly phoneSpeedFactor: number;
  readonly phoneStopShare: number;
  readonly phoneInLineShare: number;
  readonly detourShare: readonly number[];
  readonly secondPoiShare: number;
  readonly poiCount: number;
  readonly poiClearance: number;
  readonly poiSpacing: number;
  readonly poiLaneMargin: number;
  readonly poiSourceMargin: number;
  readonly poiOffPath: number;
  readonly poiSpread: number;
  readonly poiMaxDensity: number;
  readonly maxDetour: number;
  readonly lookTime: readonly [number, number];
  readonly groupCommitRadius: number;
  readonly meetUpShare: number;
  readonly meetDelay: readonly [number, number];
  readonly meetMargin: number;
  readonly meetGiveUp: number;
  readonly greetTime: readonly [number, number];
  readonly sightDistance: number;
  readonly perceptionNoise: number;
  readonly unknownLanePenalty: number;
  readonly burstDoors: number;
  readonly burstDoorSpacing: number;
  readonly doorRate: number;
  readonly burstUnload: readonly [number, number];
}

/** Smooth sideways meander knot value in [−1, 1] for person `i`, period `k` (stream Meander). */
export function meanderKnot(seed: number, stream: number, i: number, k: number): number {
  return 2 * uniform(seed, stream, i, k) - 1;
}

/** Ease between two knots (smoothstep), f in [0, 1]. */
export function smooth(a: number, b: number, f: number): number {
  const s = f * f * (3 - 2 * f);
  return a + (b - a) * s;
}

/**
 * True if the straight line between two local points stays on walkable cells (sampled every half
 * cell). Used for line of sight in lane choice.
 */
export function lineOfSight(grid: WalkGrid, x0: number, y0: number, x1: number, y1: number): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / (CELL_SIZE / 2)));
  for (let s = 1; s < steps; s++) {
    if (!grid.isWalkableAt(x0 + (dx * s) / steps, y0 + (dy * s) / steps)) return false;
  }
  return true;
}

/**
 * Points of interest before the entry lanes (cells), at most `settings.poiCount`, deterministic from
 * the geometry:
 *   - clearance (walking distance to the nearest edge of the walkable area) at least poiClearance:
 *     open plaza, not a corridor;
 *   - at least decisionDistance + poiLaneMargin from the lanes along the entry field (so a look
 *     around never happens inside the lanes' waiting crowd), and no further from the lanes than the
 *     farthest source (on the way in, not in a remote corner);
 *   - at least poiSourceMargin (25 m) from every source (people do not stop where others get off),
 *     and off every source's direct way in by at least poiOffPath (10 m extra walk), so people who
 *     look around stand beside the stream, not in it;
 *   - greedily by clearance (capped at 6 m, so any open spot counts the same), then by distance
 *     to the nearest source (soon after arriving), then by cell index, at least poiSpacing apart.
 * Costs a flow field for the clearance and one per source (the first 16), plus the POIs' own
 * fields, built by the caller.
 */
export function choosePointsOfInterest(grid: WalkGrid, entry: FlowField, sourceCells: readonly number[], decisionDistance: number, settings: BehaviourSettings): number[] {
  if (settings.poiCount <= 0 || sourceCells.length === 0) return [];
  let farthest = 0;
  for (const c of sourceCells) {
    const d = entry.distanceAt(c);
    if (d !== Infinity && d > farthest) farthest = d;
  }
  const minLane = decisionDistance + settings.poiLaneMargin;
  if (farthest <= minLane) return [];
  // Clearance: distance to the walkable cells at the edge (next to a wall or the grid's border).
  const cols = grid.cols;
  const rows = grid.rows;
  const edge: number[] = [];
  for (let cell = 0; cell < grid.cellCount; cell++) {
    if (grid.walkable[cell] !== 1) continue;
    const c = cell % cols;
    const r = (cell - c) / cols;
    if (c === 0 || r === 0 || c === cols - 1 || r === rows - 1 || grid.walkable[cell - 1] !== 1 || grid.walkable[cell + 1] !== 1 || grid.walkable[cell - cols] !== 1 || grid.walkable[cell + cols] !== 1) edge.push(cell);
  }
  const clearance = buildFlowField(grid, edge);
  const sources = buildFlowField(grid, [...sourceCells]);
  const own = sourceCells.slice(0, 16).map((c) => ({ field: buildFlowField(grid, [c]), entry: entry.distanceAt(c) }));
  const candidates: number[] = [];
  for (let cell = 0; cell < grid.cellCount; cell++) {
    if (grid.walkable[cell] !== 1) continue;
    if ((clearance.dist[cell] as number) < settings.poiClearance) continue;
    const d = entry.dist[cell] as number;
    if (d === Infinity || d < minLane || d > farthest) continue;
    if ((sources.dist[cell] as number) < settings.poiSourceMargin) continue;
    let onPath = false;
    for (const s of own) {
      if (s.entry !== Infinity && (s.field.dist[cell] as number) + d - s.entry < settings.poiOffPath) {
        onPath = true;
        break;
      }
    }
    if (!onPath) candidates.push(cell);
  }
  const capped = (cell: number) => Math.min(6, clearance.dist[cell] as number);
  const near = (cell: number) => sources.dist[cell] as number;
  candidates.sort((a, b) => capped(b) - capped(a) || near(a) - near(b) || a - b);
  const chosen: number[] = [];
  const spacing2 = settings.poiSpacing * settings.poiSpacing;
  for (const cell of candidates) {
    if (chosen.length >= settings.poiCount) break;
    const x = grid.centreX(cell);
    const y = grid.centreY(cell);
    let ok = true;
    for (const other of chosen) {
      const dx = grid.centreX(other) - x;
      const dy = grid.centreY(other) - y;
      if (dx * dx + dy * dy < spacing2) {
        ok = false;
        break;
      }
    }
    if (ok) chosen.push(cell);
  }
  return chosen;
}

/**
 * Door positions of a stop (local), for a burst: `doors` points `spacing` apart on the line through
 * the source at a right angle to the way people walk off (the entry field's direction a few metres
 * out), centred on the source. A door on a cell that is not walkable or cannot reach the lanes falls
 * back to the source itself. Returns [x0, y0, x1, y1, ...].
 */
export function doorPositions(grid: WalkGrid, field: FlowField, sx: number, sy: number, doors: number, spacing: number): Float64Array {
  const out = new Float64Array(2 * Math.max(1, doors));
  // Walk ~10 cells down the field to get a stable direction.
  let cell = grid.cellAt(sx, sy);
  const start = cell;
  for (let k = 0; k < 10 && cell >= 0; k++) {
    const next = field.next[cell] as number;
    if (next < 0) break;
    cell = next;
  }
  let ux = 0;
  let uy = 0;
  if (cell >= 0 && cell !== start) {
    ux = grid.centreX(cell) - sx;
    uy = grid.centreY(cell) - sy;
    const len = Math.sqrt(ux * ux + uy * uy);
    if (len > 1e-9) {
      ux /= len;
      uy /= len;
    } else {
      ux = 0;
      uy = 0;
    }
  }
  // Along the kerb: at a right angle to the walking direction.
  const px = -uy;
  const py = ux;
  for (let k = 0; k < Math.max(1, doors); k++) {
    const off = (k - (doors - 1) / 2) * spacing;
    let x = sx + px * off;
    let y = sy + py * off;
    if (!grid.isWalkableAt(x, y) || field.distanceAt(grid.cellAt(x, y)) === Infinity) {
      x = sx;
      y = sy;
    }
    out[2 * k] = x;
    out[2 * k + 1] = y;
  }
  return out;
}

/**
 * Group formations (D-083 R3, after Moussaïd et al. 2010, PLoS ONE 5(4) e10047): where member k
 * (k ≥ 1; 0 is the leader) of a group of `size` walks relative to its leader, as [forward, right]
 * in metres along the leader's facing direction, by the density `rho` (people/m²) where the group
 * walks. Sparse (< 0.4): abreast, side by side (5: three abreast, two behind). Medium (< 1): two
 * abreast closer, three in a V (the middle one, the leader, a little back), four in a U, five a V
 * with two behind. Dense: single file (four: two pairs). The table is the spec's (section R3).
 */
export function formationSlot(size: number, k: number, rho: number, out: Float64Array): void {
  let f = 0;
  let r = 0;
  if (rho < 0.4) {
    if (size === 5 && k >= 3) {
      f = -0.9;
      r = k === 3 ? 0.375 : -0.375;
    } else {
      r = k === 1 ? 0.75 : k === 2 ? -0.75 : k === 3 ? 1.5 : -1.5;
    }
  } else if (rho < 1) {
    if (size === 2) r = 0.6;
    else if (size === 4) {
      if (k === 1) r = 0.6;
      else {
        f = 0.35;
        r = k === 2 ? -0.65 : 1.25;
      }
    } else if (k <= 2) {
      f = 0.3;
      r = k === 1 ? 0.65 : -0.65;
    } else {
      f = -0.9;
      r = k === 3 ? 0.35 : -0.35;
    }
  } else if (size === 4) {
    f = k === 1 ? 0 : -0.9;
    r = k === 2 ? 0 : 0.6;
  } else {
    f = -0.9 * k;
  }
  out[0] = f;
  out[1] = r;
}
