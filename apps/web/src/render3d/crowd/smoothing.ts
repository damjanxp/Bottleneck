/**
 * Visual smoothing for the 3D crowd (pure, no three.js): drawn positions ease toward the snapshot
 * target, headings ease toward the walking direction and are kept while standing.
 *
 * At ≥ 10× the shell passes no extrapolation and snapshots arrive ~20 per second, so without this
 * people would jump. Easing is exponential in real time; large jumps (a seek) and people who just
 * appeared snap instead, and a paused frame (realDt 0) shows the exact snapshot.
 */

/** Time constant of the position easing, real seconds. */
export const SMOOTH_TAU = 0.08;
/** Time constant of the heading easing, real seconds. */
export const HEADING_TAU = 0.12;
/** A drawn position further than this from its target snaps (metres). */
export const SNAP_DISTANCE = 5;
/** Below this speed (m/s) the heading is kept. */
export const HEADING_MIN_SPEED = 0.15;

/** Easing factor for one frame: 1 when realDt is 0 (paused or first frame: show the snapshot exactly). */
export function easeFactor(realDt: number, tau: number): number {
  if (!(realDt > 0)) return 1;
  return 1 - Math.exp(-realDt / tau);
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
    this.x = grow(this.x, (l) => new Float32Array(l));
    this.y = grow(this.y, (l) => new Float32Array(l));
    this.hx = grow(this.hx, (l) => new Float32Array(l));
    this.hy = grow(this.hy, (l) => new Float32Array(l));
    this.seen = grow(this.seen, (l) => new Uint8Array(l));
    this.capacity = cap;
  }

  /** Forget everyone (a new run): all snap on their next frame. */
  reset(): void {
    this.seen.fill(0);
  }

  /**
   * Moves entity i toward (tx, ty) with easing factor `k`; returns the distance moved this frame
   * (0 on a snap, so a walk cycle does not race after a seek).
   */
  step(i: number, tx: number, ty: number, k: number): number {
    if (this.seen[i] !== 1) {
      this.x[i] = tx;
      this.y[i] = ty;
      this.seen[i] = 1;
      return 0;
    }
    const x = this.x[i] as number;
    const y = this.y[i] as number;
    const dx = tx - x;
    const dy = ty - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > this.snapDistance * this.snapDistance) {
      this.x[i] = tx;
      this.y[i] = ty;
      return 0;
    }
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
