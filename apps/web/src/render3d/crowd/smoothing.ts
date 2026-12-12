/**
 * Visual smoothing for the 3D crowd (pure, no three.js): drawn positions follow the snapshots,
 * headings ease toward the walking direction and are kept while standing.
 *
 * Two ways to follow the snapshots:
 * - below 10× the shell extrapolates (`dt` > 0): positions ease exponentially toward the
 *   extrapolated target (`step`);
 * - at ≥ 10× there is no extrapolation and snapshots arrive ~20 per second, each several metres
 *   apart at 100×: positions then move linearly in real time from where they were drawn when the
 *   snapshot arrived to the snapshot's position, over the measured interval between snapshots
 *   (`beginSegment` + `follow`, timed by SnapshotClock). One snapshot of latency, no jumps.
 * People who just appeared and jumps that no walker could make (a seek) snap; a paused frame
 * (realDt 0) shows the exact snapshot.
 *
 * `followCurve` is `follow` along a cubic Hermite curve instead of a straight line: the curve leaves
 * the segment start along the previous snapshot's direction of travel and arrives along the
 * current one (D-083 R8). A car turning at a junction or into a stall between two snapshots far
 * apart then drives round the corner instead of cutting across it, and its heading follows the
 * curve's tangent, so it never points somewhere it is not going.
 */

/** Time constant of the position easing, real seconds. */
export const SMOOTH_TAU = 0.08;
/** Time constant of the heading easing, real seconds (cars). */
export const HEADING_TAU = 0.12;
/** People turn more slowly: nobody snaps round 90 degrees. */
export const PERSON_TURN_TAU = 0.28;
/** A drawn position further than this from its target snaps (metres). */
export const SNAP_DISTANCE = 5;
/** Below this speed (m/s) the heading is kept. */
export const HEADING_MIN_SPEED = 0.15;
/** Snapshots further apart than this (simulated seconds), or going back in time, are a seek. */
export const SEEK_SECONDS = 20;

/** Easing factor for one frame: 1 when realDt is 0 (paused or first frame: show the snapshot exactly). */
export function easeFactor(realDt: number, tau: number): number {
  if (!(realDt > 0)) return 1;
  return 1 - Math.exp(-realDt / tau);
}

/**
 * Times snapshot arrivals in real time (the sum of realDt), so positions can be interpolated
 * between the previous and the current snapshot.
 */
export class SnapshotClock {
  /** Real seconds since the layer started (sum of realDt). */
  now = 0;
  /** Estimated real seconds between snapshots. */
  interval = 0.05;
  /** Simulated seconds between the last two snapshots. */
  simGap = 0;
  private arrivedAt = 0;
  private last: unknown = null;
  private lastTime = Number.NaN;

  /**
   * Call once per frame with the frame's snapshot. Returns "same", "next" (a new snapshot that
   * continues playback) or "seek" (the first one, or a jump in simulated time).
   */
  tick(snap: { time: number } | null, realDt: number): "same" | "next" | "seek" {
    this.now += realDt > 0 ? realDt : 0;
    if (snap === this.last) return "same";
    this.last = snap;
    if (!snap) return "seek";
    const gap = snap.time - this.lastTime;
    this.lastTime = snap.time;
    // It arrived during the last frame: count that frame as already elapsed.
    const arrived = this.now - (realDt > 0 ? realDt : 0);
    if (!(gap >= 0 && gap <= SEEK_SECONDS)) {
      this.arrivedAt = arrived;
      this.simGap = 0;
      return "seek";
    }
    const measured = arrived - this.arrivedAt;
    this.arrivedAt = arrived;
    this.simGap = gap;
    if (measured > 0) this.interval = Math.min(0.25, Math.max(1 / 120, this.interval * 0.7 + measured * 0.3));
    return "next";
  }

  /** Progress (0..1) from the previous snapshot to the current one; 1 when paused (realDt 0). */
  progress(realDt: number): number {
    if (!(realDt > 0)) return 1;
    return Math.min(1, (this.now - this.arrivedAt) / this.interval);
  }
}

/**
 * Per-entity drawn state: position, heading (unit vector in venue x/y), and whether the entity was
 * drawn last frame (if not, it snaps). Grows by doubling; never shrinks.
 */
export class SmoothedTracks {
  x = new Float32Array(0);
  y = new Float32Array(0);
  hx = new Float32Array(0);
  hy = new Float32Array(0);
  /** Where the entity was drawn when the current snapshot arrived (start of the linear segment). */
  fromX = new Float32Array(0);
  fromY = new Float32Array(0);
  /** Unit direction of travel at the segment start and at the last target (followCurve). */
  fromTX = new Float32Array(0);
  fromTY = new Float32Array(0);
  lastTX = new Float32Array(0);
  lastTY = new Float32Array(0);
  /** Direction of travel along the curve at the drawn position (followCurve; 0, 0 when standing). */
  dirX = new Float32Array(0);
  dirY = new Float32Array(0);
  /** 1 while the entity was drawn in the previous frame. */
  seen = new Uint8Array(0);
  capacity = 0;
  readonly snapDistance: number;

  constructor(snapDistance = SNAP_DISTANCE) {
    this.snapDistance = snapDistance;
  }

  /** Makes room for `n` entities (keeps existing values). */
  ensure(n: number): void {
    if (n <= this.capacity) return;
    let cap = Math.max(16, this.capacity);
    while (cap < n) cap *= 2;
    const grow = <T extends Float32Array | Uint8Array>(a: T, make: (len: number) => T): T => {
      const b = make(cap);
      b.set(a);
      return b;
    };
    const f32 = (l: number): Float32Array<ArrayBuffer> => new Float32Array(l);
    this.x = grow(this.x, f32);
    this.y = grow(this.y, f32);
    this.hx = grow(this.hx, f32);
    this.hy = grow(this.hy, f32);
    this.fromX = grow(this.fromX, f32);
    this.fromY = grow(this.fromY, f32);
    this.fromTX = grow(this.fromTX, f32);
    this.fromTY = grow(this.fromTY, f32);
    this.lastTX = grow(this.lastTX, f32);
    this.lastTY = grow(this.lastTY, f32);
    this.dirX = grow(this.dirX, f32);
    this.dirY = grow(this.dirY, f32);
    this.seen = grow(this.seen, (l) => new Uint8Array(l));
    this.capacity = cap;
  }

  /** Forget everyone (a new run or a seek): all snap on their next frame. */
  reset(): void {
    this.seen.fill(0);
  }

  /**
   * Moves entity i toward (tx, ty) with easing factor `k`; returns the distance moved this frame
   * (0 on a snap, so a walk cycle does not race after a seek).
   */
  step(i: number, tx: number, ty: number, k: number): number {
    if (this.seen[i] !== 1) return this.snap(i, tx, ty);
    const x = this.x[i] as number;
    const y = this.y[i] as number;
    const dx = tx - x;
    const dy = ty - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > this.snapDistance * this.snapDistance) return this.snap(i, tx, ty);
    if (k >= 1) {
      this.x[i] = tx;
      this.y[i] = ty;
      return Math.sqrt(d2);
    }
    const mx = dx * k;
    const my = dy * k;
    this.x[i] = x + mx;
    this.y[i] = y + my;
    return Math.sqrt(mx * mx + my * my);
  }

  /** Starts a new linear segment for entity i at its drawn position (call when a snapshot arrives). */
  beginSegment(i: number): void {
    this.fromX[i] = this.x[i] as number;
    this.fromY[i] = this.y[i] as number;
    this.fromTX[i] = this.lastTX[i] as number;
    this.fromTY[i] = this.lastTY[i] as number;
  }

  /**
   * Like `follow`, along a Hermite curve: it leaves the segment start along the direction stored
   * by the previous call and arrives at (tx, ty) along (ux, uy), the unit direction of travel at
   * the target (0, 0 when unknown: the straight line). A direction against the chord (reversing)
   * counts backwards. Tangent lengths equal the chord, so equal directions give the straight line
   * at an even speed. Also sets `dirX/dirY`, the unit tangent at the drawn position.
   */
  followCurve(i: number, tx: number, ty: number, ux: number, uy: number, progress: number, maxJump: number): number {
    if (this.seen[i] !== 1) {
      this.lastTX[i] = ux;
      this.lastTY[i] = uy;
      this.dirX[i] = 0;
      this.dirY[i] = 0;
      return this.snap(i, tx, ty);
    }
    const fx = this.fromX[i] as number;
    const fy = this.fromY[i] as number;
    const cx = tx - fx;
    const cy = ty - fy;
    const L2 = cx * cx + cy * cy;
    if (L2 > maxJump * maxJump) {
      this.lastTX[i] = ux;
      this.lastTY[i] = uy;
      this.dirX[i] = 0;
      this.dirY[i] = 0;
      return this.snap(i, tx, ty);
    }
    this.lastTX[i] = ux;
    this.lastTY[i] = uy;
    const L = Math.sqrt(L2);
    let nx: number;
    let ny: number;
    if (L < 1e-3) {
      nx = tx;
      ny = ty;
      this.dirX[i] = 0;
      this.dirY[i] = 0;
    } else {
      const kx = cx / L;
      const ky = cy / L;
      tangent(this.fromTX[i] as number, this.fromTY[i] as number, kx, ky);
      const ax = TAN[0] as number;
      const ay = TAN[1] as number;
      tangent(ux, uy, kx, ky);
      const bx = TAN[0] as number;
      const by = TAN[1] as number;
      const s = progress;
      const s2 = s * s;
      const s3 = s2 * s;
      const h10 = (s3 - 2 * s2 + s) * L;
      const h01 = -2 * s3 + 3 * s2;
      const h11 = (s3 - s2) * L;
      nx = fx + h01 * cx + h10 * ax + h11 * bx;
      ny = fy + h01 * cy + h10 * ay + h11 * by;
      const d01 = 6 * s - 6 * s2;
      const d10 = (3 * s2 - 4 * s + 1) * L;
      const d11 = (3 * s2 - 2 * s) * L;
      const dx = d01 * cx + d10 * ax + d11 * bx;
      const dy = d01 * cy + d10 * ay + d11 * by;
      const dl = Math.sqrt(dx * dx + dy * dy);
      this.dirX[i] = dl > 1e-9 ? dx / dl : kx;
      this.dirY[i] = dl > 1e-9 ? dy / dl : ky;
    }
    const mx = nx - (this.x[i] as number);
    const my = ny - (this.y[i] as number);
    this.x[i] = nx;
    this.y[i] = ny;
    return Math.sqrt(mx * mx + my * my);
  }

  /**
   * Places entity i at `progress` (0..1) of the way from the segment start to (tx, ty); a segment
   * longer than `maxJump` snaps. Returns the distance moved this frame (0 on a snap).
   */
  follow(i: number, tx: number, ty: number, progress: number, maxJump: number): number {
    if (this.seen[i] !== 1) return this.snap(i, tx, ty);
    const fx = this.fromX[i] as number;
    const fy = this.fromY[i] as number;
    const sx = tx - fx;
    const sy = ty - fy;
    if (sx * sx + sy * sy > maxJump * maxJump) return this.snap(i, tx, ty);
    const nx = fx + sx * progress;
    const ny = fy + sy * progress;
    const mx = nx - (this.x[i] as number);
    const my = ny - (this.y[i] as number);
    this.x[i] = nx;
    this.y[i] = ny;
    return Math.sqrt(mx * mx + my * my);
  }

  private snap(i: number, tx: number, ty: number): number {
    this.x[i] = tx;
    this.y[i] = ty;
    this.fromX[i] = tx;
    this.fromY[i] = ty;
    this.seen[i] = 1;
    return 0;
  }

  /**
   * Turns entity i toward direction (dx, dy) (not necessarily unit) with easing factor `k`. A
   * direction shorter than `minLength` keeps the current heading. A newly seen entity (`snap`)
   * takes the direction at once; with no direction it faces +y (south) until it moves.
   */
  turn(i: number, dx: number, dy: number, k: number, minLength: number, snap: boolean): void {
    const len2 = dx * dx + dy * dy;
    if (len2 < minLength * minLength) {
      if (snap && (this.hx[i] as number) === 0 && (this.hy[i] as number) === 0) this.hy[i] = 1;
      return;
    }
    const inv = 1 / Math.sqrt(len2);
    const ux = dx * inv;
    const uy = dy * inv;
    if (snap || k >= 1) {
      this.hx[i] = ux;
      this.hy[i] = uy;
      return;
    }
    let hx = (this.hx[i] as number) + (ux - (this.hx[i] as number)) * k;
    let hy = (this.hy[i] as number) + (uy - (this.hy[i] as number)) * k;
    let l2 = hx * hx + hy * hy;
    if (l2 < 1e-6) {
      // Turning straight around: step sideways first so the figure rotates rather than flips.
      hx = -uy;
      hy = ux;
      l2 = 1;
    }
    const il = 1 / Math.sqrt(l2);
    this.hx[i] = hx * il;
    this.hy[i] = hy * il;
  }
}

/**
 * The tangent direction to use at one end of a curve segment with unit chord (kx, ky): the given
 * direction of travel (flipped when it points against the chord: reversing), blended toward the
 * chord when it is nearly across it (a sharp mismatch would loop), or the chord when unknown.
 */
const TAN = new Float64Array(2);
function tangent(ux: number, uy: number, kx: number, ky: number): void {
  const l = Math.sqrt(ux * ux + uy * uy);
  if (l < 1e-6) {
    TAN[0] = kx;
    TAN[1] = ky;
    return;
  }
  let x = ux / l;
  let y = uy / l;
  let d = x * kx + y * ky;
  if (d < 0) {
    x = -x;
    y = -y;
    d = -d;
  }
  if (d < 0.5) {
    // Under 60° from the chord's normal: lean toward the chord so the curve does not loop.
    const w = (0.5 - d) / 0.5;
    x = x * (1 - w) + kx * w;
    y = y * (1 - w) + ky * w;
    const m = Math.sqrt(x * x + y * y) || 1;
    x /= m;
    y /= m;
  }
  TAN[0] = x;
  TAN[1] = y;
}

/** Deterministic pseudo-random value in [0, 1) from an integer (per-person variation). */
export function hash01(i: number, salt: number): number {
  let h = Math.imul(i ^ Math.imul(salt, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
