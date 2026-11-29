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

/** Deterministic pseudo-random value in [0, 1) from an integer (per-person variation). */
export function hash01(i: number, salt: number): number {
  let h = Math.imul(i ^ Math.imul(salt, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
