/**
 * Car bodies as obstacles for pedestrians (D-083): people never walk through cars.
 *
 * A car's body is a rectangle carLength × CAR_WIDTH centred on (x, y), its long side along the
 * heading (hx, hy) (vehicles.ts). run.ts uses this module three ways:
 *
 *   1. Anticipation. A walker looks for the car it would run into first (the time at which its body,
 *      moving at its intended velocity relative to the car, would touch the car's body). A parked or
 *      standing car is walked around: close to it, the step slides along the side it would hit,
 *      towards the nearer corner. A moving car is waited for when standing still is safe (it will
 *      pass in front), otherwise the walker steps aside, away from the car's line.
 *   2. A hard constraint. After the vehicles have moved, anyone whose body overlaps a car body is
 *      pushed out along the shortest way (never onto an unwalkable cell): nobody ends a tick inside
 *      a car.
 *   3. Paths through car parks. The walk between a stall and the lot's walking exit leaves the car
 *      by its door and passes rows of parked cars only through the gaps between stalls
 *      (planAround), never through a stall.
 *
 * The car lookup is a spatial hash rebuilt from scratch on every build: 4 m cells hashed into a
 * power-of-two table (cells far apart may share a bucket; they are only extra candidates). A
 * query returns the cars near a point in ascending car id, so nothing depends on hash order.
 * Pure arithmetic only (+ − × ÷, sqrt): deterministic.
 */

/** Car body width (m), as in vehicles.ts. */
export const CAR_WIDTH = 1.8;
const CELL = 4;
/** Coarse presence cells (m) and how far (m) around a car's swept box they are marked: maybeNear. */
const COARSE = 16;
const COARSE_MARGIN = 6;
const COARSE_BUCKETS = 4096;

/** The car state read from a VehicleWorld (structure of arrays). */
export interface CarSource {
  readonly carCount: number;
  readonly cars: {
    readonly x: Float64Array;
    readonly y: Float64Array;
    readonly hx: Float64Array;
    readonly hy: Float64Array;
    readonly vx: Float64Array;
    readonly vy: Float64Array;
    readonly phase: Uint8Array;
  };
}

/** One layer of the car lookup: cars hashed by the cells their (swept) bodies cover. */
class CarGrid {
  private readonly mask: number;
  private readonly start: Int32Array;
  private items: Int32Array;
  private cellOf: Int32Array;
  private sorted: Int32Array;
  private readonly cursor: Int32Array;
  private used = 0;
  /** Build count per coarse bucket that last marked it (no clearing needed). */
  private readonly coarse = new Int32Array(COARSE_BUCKETS);
  private builds = 0;
  size = 0;

  constructor(carCount: number) {
    let buckets = 64;
    while (buckets < carCount * 2) buckets *= 2;
    this.mask = buckets - 1;
    this.start = new Int32Array(buckets + 1);
    this.items = new Int32Array(Math.max(16, carCount * 4));
    this.cellOf = new Int32Array(this.items.length);
    this.sorted = new Int32Array(this.items.length);
    this.cursor = new Int32Array(buckets);
  }

  begin(): void {
    this.start.fill(0);
    this.used = 0;
    this.size = 0;
    this.builds++;
    if (this.builds > 0x3fffffff) {
      this.coarse.fill(0);
      this.builds = 1;
    }
  }

  /** Adds car c covering the box [x0, x1] × [y0, y1] (cars must come in ascending id order). */
  add(c: number, x0: number, y0: number, x1: number, y1: number): void {
    this.size++;
    const coarse = this.coarse;
    const builds = this.builds;
    const k0 = Math.floor((x0 - COARSE_MARGIN) / COARSE);
    const k1 = Math.floor((x1 + COARSE_MARGIN) / COARSE);
    const l0 = Math.floor((y0 - COARSE_MARGIN) / COARSE);
    const l1 = Math.floor((y1 + COARSE_MARGIN) / COARSE);
    for (let row = l0; row <= l1; row++) for (let col = k0; col <= k1; col++) coarse[bucketOf(col, row, COARSE_BUCKETS - 1)] = builds;
    const c0 = Math.floor(x0 / CELL);
    const c1 = Math.floor(x1 / CELL);
    const r0 = Math.floor(y0 / CELL);
    const r1 = Math.floor(y1 / CELL);
    const need = this.used + (c1 - c0 + 1) * (r1 - r0 + 1);
    if (need > this.items.length) this.grow(need);
    const start = this.start;
    const mask = this.mask;
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const b = bucketOf(col, row, mask);
        this.cellOf[this.used] = b;
        this.items[this.used] = c;
        this.used++;
        start[b + 1] = (start[b + 1] as number) + 1;
      }
    }
  }

  /** Counting sort: every bucket lists ascending car ids. */
  finish(): void {
    const start = this.start;
    const mask = this.mask;
    for (let b = 0; b <= mask; b++) start[b + 1] = (start[b + 1] as number) + (start[b] as number);
    const cursor = this.cursor;
    for (let b = 0; b <= mask; b++) cursor[b] = start[b] as number;
    const sorted = this.sorted;
    for (let k = 0; k < this.used; k++) {
      const b = this.cellOf[k] as number;
      sorted[cursor[b] as number] = this.items[k] as number;
      cursor[b] = (cursor[b] as number) + 1;
    }
  }

  maybeNear(x: number, y: number): boolean {
    return this.size > 0 && this.coarse[bucketOf(Math.floor(x / COARSE), Math.floor(y / COARSE), COARSE_BUCKETS - 1)] === this.builds;
  }

  /** Adds the cars of cells [c0, c1] × [r0, r1] not stamped yet to `near` (sorted); returns the new count. */
  collect(c0: number, c1: number, r0: number, r1: number, stamp: Int32Array, s: number, near: Int32Array, count: number): number {
    if (this.size === 0) return count;
    const start = this.start;
    const sorted = this.sorted;
    const mask = this.mask;
    let n = count;
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const b = bucketOf(col, row, mask);
        const end = start[b + 1] as number;
        for (let p = start[b] as number; p < end; p++) {
          const c = sorted[p] as number;
          if (stamp[c] === s) continue;
          stamp[c] = s;
          let k = n++;
          while (k > 0 && (near[k - 1] as number) > c) {
            near[k] = near[k - 1] as number;
            k--;
          }
          near[k] = c;
        }
      }
    }
    return n;
  }

  private grow(need: number): void {
    let len = this.items.length;
    while (len < need) len *= 2;
    const items = new Int32Array(len);
    items.set(this.items);
    const cellOf = new Int32Array(len);
    cellOf.set(this.cellOf);
    this.items = items;
    this.cellOf = cellOf;
    this.sorted = new Int32Array(len);
  }
}

function bucketOf(cx: number, cy: number, mask: number): number {
  return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) & mask;
}

export class CarBodies {
  readonly halfLength: number;
  readonly halfWidth: number;
  /** Bounding radius of a body. */
  readonly reach: number;
  /** Per car id: 1 if the car has a body on the ground (as of the last build). */
  readonly present: Uint8Array;
  /** Per car id: 1 if the car is parked in its stall (a static obstacle). */
  readonly parked: Uint8Array;
  /** Result of the last query: car ids, ascending. */
  readonly near: Int32Array;
  nearCount = 0;
  /** Number of cars with a body. */
  size = 0;
  /** Parked cars (rebuilt only when the set of parked cars changes) and all other cars on the ground. */
  private readonly still: CarGrid;
  private readonly moving: CarGrid;
  private readonly stamp: Int32Array;
  private stampNow = 0;
  private readonly minPhase: number;
  private readonly maxPhase: number;
  private readonly parkedPhase: number;
  private src: CarSource | null = null;

  /**
   * `phases`: the CarPhase values of the first and last phase in which a car is on the ground
   * (ToEntry … ToSink) and of Parked.
   */
  constructor(carCount: number, carLength: number, phases: { first: number; last: number; parked: number }) {
    this.halfLength = carLength / 2;
    this.halfWidth = CAR_WIDTH / 2;
    this.reach = Math.sqrt(this.halfLength * this.halfLength + this.halfWidth * this.halfWidth);
    this.present = new Uint8Array(carCount);
    this.parked = new Uint8Array(carCount);
    this.near = new Int32Array(Math.max(1, carCount));
    this.still = new CarGrid(carCount);
    this.moving = new CarGrid(carCount);
    this.stamp = new Int32Array(carCount);
    this.minPhase = phases.first;
    this.maxPhase = phases.last;
    this.parkedPhase = phases.parked;
  }

  /**
   * Rebuilds the lookup from the cars' current state. A car is listed in every cell its body
   * covers now or would cover within `sweep` seconds at its current velocity, so a short query
   * near a walker also finds the fast cars that will get there soon. Parked cars do not sweep
   * (they keep the velocity of their last manoeuvre in vehicles.ts); their layer is rebuilt only
   * when a car parks or leaves its stall, which a parked car's fixed stall position makes exact.
   */
  build(src: CarSource, sweep: number): void {
    this.src = src;
    const cars = src.cars;
    const n = src.carCount;
    const r = this.reach;
    let parkedChanged = false;
    let size = 0;
    for (let c = 0; c < n; c++) {
      const ph = cars.phase[c] as number;
      const on = ph >= this.minPhase && ph <= this.maxPhase && !Number.isNaN(cars.x[c] as number);
      const pk = on && ph === this.parkedPhase ? 1 : 0;
      if (pk !== this.parked[c]) parkedChanged = true;
      this.present[c] = on ? 1 : 0;
      this.parked[c] = pk;
      if (on) size++;
    }
    this.size = size;
    if (parkedChanged) {
      this.still.begin();
      for (let c = 0; c < n; c++) {
        if (this.parked[c] !== 1) continue;
        const x = cars.x[c] as number;
        const y = cars.y[c] as number;
        this.still.add(c, x - r, y - r, x + r, y + r);
      }
      this.still.finish();
    }
    this.moving.begin();
    for (let c = 0; c < n; c++) {
      if (this.present[c] !== 1 || this.parked[c] === 1) continue;
      const x = cars.x[c] as number;
      const y = cars.y[c] as number;
      const x2 = x + (cars.vx[c] as number) * sweep;
      const y2 = y + (cars.vy[c] as number) * sweep;
      this.moving.add(c, (x < x2 ? x : x2) - r, (y < y2 ? y : y2) - r, (x > x2 ? x : x2) + r, (y > y2 ? y : y2) + r);
    }
    this.moving.finish();
  }

  /**
   * True if car c, listed by the last build, still has a body: a car can leave the ground (turned
   * away) between builds, while a lookup built at the end of a tick is used in the next one.
   */
  onGround(c: number): boolean {
    const ph = (this.src as CarSource).cars.phase[c] as number;
    return ph >= this.minPhase && ph <= this.maxPhase;
  }

  /**
   * False if no car body (with its sweep) comes within COARSE_MARGIN of (x, y): a cheap test that
   * lets most people skip the lookup. May be true when nothing is near (shared buckets).
   */
  maybeNear(x: number, y: number): boolean {
    return this.still.maybeNear(x, y) || this.moving.maybeNear(x, y);
  }

  /**
   * Cars whose bounding circle (or its sweep) may come within `dist` of (x, y): fills `near`
   * (ascending ids) and returns their number.
   */
  query(x: number, y: number, dist: number): number {
    this.nearCount = 0;
    if (this.size === 0) return 0;
    const c0 = Math.floor((x - dist) / CELL);
    const c1 = Math.floor((x + dist) / CELL);
    const r0 = Math.floor((y - dist) / CELL);
    const r1 = Math.floor((y + dist) / CELL);
    this.stampNow++;
    if (this.stampNow > 0x3fffffff) {
      this.stamp.fill(0);
      this.stampNow = 1;
    }
    let n = this.still.collect(c0, c1, r0, r1, this.stamp, this.stampNow, this.near, 0);
    n = this.moving.collect(c0, c1, r0, r1, this.stamp, this.stampNow, this.near, n);
    this.nearCount = n;
    return n;
  }
}

/** Scratch output of the geometry helpers. */
export interface Push {
  /** Unit direction out of the body and the distance to move along it. */
  x: number;
  y: number;
  depth: number;
}

/**
 * How far a disc (px, py, r) reaches into the rectangle centred on (cx, cy) with heading (hx, hy),
 * half length hl and half width hw. Returns the depth (≤ 0: apart) and writes into `out` the
 * shortest way out: the direction away from the nearest point of the rectangle, or, for a centre
 * inside it, out through the nearest side.
 */
export function discIntoBox(px: number, py: number, r: number, cx: number, cy: number, hx: number, hy: number, hl: number, hw: number, out: Push): number {
  const dx = px - cx;
  const dy = py - cy;
  const al = dx * hx + dy * hy;
  const sd = -dx * hy + dy * hx;
  const aa = al < 0 ? -al : al;
  const as = sd < 0 ? -sd : sd;
  if (aa >= hl + r || as >= hw + r) return -1;
  if (aa <= hl && as <= hw) {
    // Centre inside: out through the nearer side.
    const outL = hl - aa;
    const outW = hw - as;
    if (outW <= outL) {
      const s = sd >= 0 ? 1 : -1;
      out.x = -hy * s;
      out.y = hx * s;
      out.depth = outW + r;
    } else {
      const s = al >= 0 ? 1 : -1;
      out.x = hx * s;
      out.y = hy * s;
      out.depth = outL + r;
    }
    return out.depth;
  }
  const ql = al > hl ? hl : al < -hl ? -hl : al;
  const qs = sd > hw ? hw : sd < -hw ? -hw : sd;
  const el = al - ql;
  const es = sd - qs;
  const d2 = el * el + es * es;
  if (d2 >= r * r) return -1;
  const d = Math.sqrt(d2);
  const ul = el / d;
  const us = es / d;
  out.x = ul * hx - us * hy;
  out.y = ul * hy + us * hx;
  out.depth = r - d;
  return out.depth;
}

/** Scratch output of rayIntoBox: the outward normal of the side that is hit. */
export interface Hit {
  nx: number;
  ny: number;
}

/**
 * When a point at (px, py) moving with velocity (wx, wy) enters the rectangle centred on (cx, cy)
 * with heading (hx, hy) and half extents (hl, hw) (already grown by the walker's radius): the time,
 * 0 if it is inside already, Infinity if not before `horizon`. Writes the outward normal of the
 * side it enters through into `hit` (for a point inside: of the nearest side).
 */
export function rayIntoBox(px: number, py: number, wx: number, wy: number, cx: number, cy: number, hx: number, hy: number, hl: number, hw: number, horizon: number, hit: Hit): number {
  const dx = px - cx;
  const dy = py - cy;
  const al = dx * hx + dy * hy;
  const sd = -dx * hy + dy * hx;
  const vl = wx * hx + wy * hy;
  const vs = -wx * hy + wy * hx;
  const aa = al < 0 ? -al : al;
  const as = sd < 0 ? -sd : sd;
  if (aa <= hl && as <= hw) {
    if (hl - aa < hw - as) {
      const s = al >= 0 ? 1 : -1;
      hit.nx = hx * s;
      hit.ny = hy * s;
    } else {
      const s = sd >= 0 ? 1 : -1;
      hit.nx = -hy * s;
      hit.ny = hx * s;
    }
    return 0;
  }
  let t0 = 0;
  let t1 = horizon;
  let axis = -1;
  let sign = 0;
  // Slab along the heading.
  if (vl === 0) {
    if (aa > hl) return Infinity;
  } else {
    let ta = (-hl - al) / vl;
    let tb = (hl - al) / vl;
    let s = -1;
    if (ta > tb) {
      const t = ta;
      ta = tb;
      tb = t;
      s = 1;
    }
    if (ta > t0) {
      t0 = ta;
      axis = 0;
      sign = s;
    }
    if (tb < t1) t1 = tb;
    if (t0 > t1) return Infinity;
  }
  if (vs === 0) {
    if (as > hw) return Infinity;
  } else {
    let ta = (-hw - sd) / vs;
    let tb = (hw - sd) / vs;
    let s = -1;
    if (ta > tb) {
      const t = ta;
      ta = tb;
      tb = t;
      s = 1;
    }
    if (ta > t0) {
      t0 = ta;
      axis = 1;
      sign = s;
    }
    if (tb < t1) t1 = tb;
    if (t0 > t1) return Infinity;
  }
  if (axis < 0) return Infinity;
  if (axis === 0) {
    hit.nx = hx * sign;
    hit.ny = hy * sign;
  } else {
    hit.nx = -hy * sign;
    hit.ny = hx * sign;
  }
  return t0;
}

/** True if the segment (ax, ay)–(bx, by) passes through the rectangle (centre, heading, half extents). */
export function segmentHitsBox(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, hx: number, hy: number, hl: number, hw: number): boolean {
  const dx = ax - cx;
  const dy = ay - cy;
  const al = dx * hx + dy * hy;
  const sd = -dx * hy + dy * hx;
  const wx = bx - ax;
  const wy = by - ay;
  const vl = wx * hx + wy * hy;
  const vs = -wx * hy + wy * hx;
  let t0 = 0;
  let t1 = 1;
  if (vl === 0) {
    if (al < -hl || al > hl) return false;
  } else {
    let ta = (-hl - al) / vl;
    let tb = (hl - al) / vl;
    if (ta > tb) {
      const t = ta;
      ta = tb;
      tb = t;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }
  if (vs === 0) {
    if (sd < -hw || sd > hw) return false;
  } else {
    let ta = (-hw - sd) / vs;
    let tb = (hw - sd) / vs;
    if (ta > tb) {
      const t = ta;
      ta = tb;
      tb = t;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * A walking route from (ax, ay) to (bx, by) that keeps a body of radius r clear of the given
 * rectangles (flat [cx, cy, hx, hy, ...], half extents hl, hw: the parked-car footprints of a
 * lot's stalls). Straight if nothing is in the way; otherwise the shortest path over a fine grid
 * (cell `cell` m, 8 neighbours, Dijkstra with ties by cell index) within the box around both ends
 * grown by `margin`, shortened to the fewest straight legs. Returns the waypoints after the start,
 * ending with (bx, by), or null if there is no way within the box.
 */
export function planAround(ax: number, ay: number, bx: number, by: number, boxes: Float64Array, hl: number, hw: number, r: number, cell: number, margin: number): Float64Array | null {
  const gl = hl + r;
  const gw = hw + r;
  const n = boxes.length / 4;
  const clear = (x0: number, y0: number, x1: number, y1: number): boolean => {
    for (let k = 0; k < n; k++) {
      if (segmentHitsBox(x0, y0, x1, y1, boxes[4 * k] as number, boxes[4 * k + 1] as number, boxes[4 * k + 2] as number, boxes[4 * k + 3] as number, gl, gw)) return false;
    }
    return true;
  };
  if (clear(ax, ay, bx, by)) return Float64Array.of(bx, by);
  const minX = Math.min(ax, bx) - margin;
  const minY = Math.min(ay, by) - margin;
  const cols = Math.ceil((Math.max(ax, bx) + margin - minX) / cell) + 1;
  const rows = Math.ceil((Math.max(ay, by) + margin - minY) / cell) + 1;
  const total = cols * rows;
  const blocked = new Uint8Array(total);
  const g2 = gl > gw ? gl : gw;
  for (let k = 0; k < n; k++) {
    const cx = boxes[4 * k] as number;
    const cy = boxes[4 * k + 1] as number;
    const hx = boxes[4 * k + 2] as number;
    const hy = boxes[4 * k + 3] as number;
    const ext = g2 * 1.5;
    const c0 = Math.max(0, Math.floor((cx - ext - minX) / cell));
    const c1 = Math.min(cols - 1, Math.ceil((cx + ext - minX) / cell));
    const r0 = Math.max(0, Math.floor((cy - ext - minY) / cell));
    const r1 = Math.min(rows - 1, Math.ceil((cy + ext - minY) / cell));
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const dx = minX + col * cell - cx;
        const dy = minY + row * cell - cy;
        const al = dx * hx + dy * hy;
        const sd = -dx * hy + dy * hx;
        if (al >= -gl && al <= gl && sd >= -gw && sd <= gw) blocked[row * cols + col] = 1;
      }
    }
  }
  const cellOf = (x: number, y: number): number => {
    const col = Math.min(cols - 1, Math.max(0, Math.round((x - minX) / cell)));
    const row = Math.min(rows - 1, Math.max(0, Math.round((y - minY) / cell)));
    return row * cols + col;
  };
  const from = cellOf(ax, ay);
  const to = cellOf(bx, by);
  // The ends themselves may touch a footprint (a door beside a car): they count as free.
  blocked[from] = 0;
  blocked[to] = 0;
  const dist = new Float64Array(total).fill(Infinity);
  const prev = new Int32Array(total).fill(-1);
  const heap = new MinHeap(total);
  dist[from] = 0;
  heap.push(from, 0);
  const diag = cell * Math.SQRT2;
  while (heap.size > 0) {
    const u = heap.pop();
    if (u === to) break;
    const du = dist[u] as number;
    const ux = u % cols;
    const uy = (u - ux) / cols;
    for (let k = 0; k < 8; k++) {
      const ox = NX[k] as number;
      const oy = NY[k] as number;
      const vx = ux + ox;
      const vy = uy + oy;
      if (vx < 0 || vy < 0 || vx >= cols || vy >= rows) continue;
      const v = vy * cols + vx;
      if (blocked[v] === 1) continue;
      // No corner cutting between two blocked cells.
      if (ox !== 0 && oy !== 0 && (blocked[uy * cols + vx] === 1 || blocked[vy * cols + ux] === 1)) continue;
      const nd = du + (ox !== 0 && oy !== 0 ? diag : cell);
      if (nd < (dist[v] as number)) {
        dist[v] = nd;
        prev[v] = u;
        heap.push(v, nd);
      }
    }
  }
  if (dist[to] === Infinity) return null;
  // Cells from start to end.
  const chain: number[] = [];
  for (let c = to; c !== -1; c = prev[c] as number) chain.push(c);
  chain.reverse();
  const px = (c: number) => minX + (c % cols) * cell;
  const py = (c: number) => minY + ((c - (c % cols)) / cols) * cell;
  // Shortcut: from each anchor, the farthest chain cell still in straight sight.
  const out: number[] = [];
  let x0 = ax;
  let y0 = ay;
  let k = 0;
  const last = chain.length - 1;
  while (k < last) {
    let best = k + 1;
    for (let j = last; j > k + 1; j--) {
      const tx = j === last ? bx : px(chain[j] as number);
      const ty = j === last ? by : py(chain[j] as number);
      if (clear(x0, y0, tx, ty)) {
        best = j;
        break;
      }
    }
    const tx = best === last ? bx : px(chain[best] as number);
    const ty = best === last ? by : py(chain[best] as number);
    out.push(tx, ty);
    x0 = tx;
    y0 = ty;
    k = best;
  }
  if (out.length === 0) out.push(bx, by);
  return Float64Array.from(out);
}

const NX = [1, 0, -1, 0, 1, -1, -1, 1];
const NY = [0, 1, 0, -1, 1, 1, -1, -1];

/** Binary min-heap of cell indices keyed by distance, with decrease-key; ties by the smaller index (deterministic). */
class MinHeap {
  private readonly heap: Int32Array;
  private readonly pos: Int32Array;
  private readonly key: Float64Array;
  size = 0;
  constructor(capacity: number) {
    this.heap = new Int32Array(capacity);
    this.pos = new Int32Array(capacity).fill(-1);
    this.key = new Float64Array(capacity);
  }
  private less(a: number, b: number): boolean {
    const ka = this.key[a] as number;
    const kb = this.key[b] as number;
    return ka < kb || (ka === kb && a < b);
  }
  private place(p: number, v: number): void {
    this.heap[p] = v;
    this.pos[v] = p;
  }
  private up(p: number): void {
    const v = this.heap[p] as number;
    while (p > 0) {
      const q = (p - 1) >> 1;
      const u = this.heap[q] as number;
      if (!this.less(v, u)) break;
      this.place(p, u);
      p = q;
    }
    this.place(p, v);
  }
  /** Inserts v with key k, or lowers its key to k. */
  push(v: number, k: number): void {
    this.key[v] = k;
    let p = this.pos[v] as number;
    if (p < 0) {
      p = this.size++;
      this.place(p, v);
    }
    this.up(p);
  }
  pop(): number {
    const top = this.heap[0] as number;
    this.pos[top] = -2;
    this.size--;
    if (this.size > 0) {
      const v = this.heap[this.size] as number;
      let p = 0;
      for (;;) {
        const l = 2 * p + 1;
        const r = l + 1;
        let m = v;
        let mp = -1;
        if (l < this.size && this.less(this.heap[l] as number, m)) {
          m = this.heap[l] as number;
          mp = l;
        }
        if (r < this.size && this.less(this.heap[r] as number, m)) {
          m = this.heap[r] as number;
          mp = r;
        }
        if (mp < 0) break;
        this.place(p, m);
        p = mp;
      }
      this.place(p, v);
    }
    return top;
  }
}
