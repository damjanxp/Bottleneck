/**
 * The flow look's ground glow under crowds (D-083 R8): people per m² from the snapshot, binned on a
 * coarse grid over the venue, softened, and coloured by Fruin's walkway level of service (the
 * engine's R6 thresholds, run.ts LOS_RHO) on the landing page's pressure ramp: nothing at A, a faint
 * cyan at B, teal, amber, orange, and pink at F. Drawn as one additive decal on the ground.
 *
 * The binning is pure (`binDensity`, `glowRgba`), tested in Node; the mesh updates at most
 * MAX_RATE times per real second, so a 10,000-person crowd costs well under a millisecond.
 */

import * as THREE from "three";
import { AgentState, SnapshotField } from "@bottleneck/engine";
import type { Snapshot } from "../../sim/SimController.ts";
import { FLOW } from "../look.ts";
import { LAYER } from "../map/style.ts";

/** Grid cell (metres) and the softening radius in cells (a 3 × 3 box: densities over 6 × 6 m). */
export const GLOW_CELL = 2;
const MAX_CELLS = 512;
/** Fruin walkway level-of-service upper bounds A–E, people per m² (run.ts LOS_RHO). */
export const LOS_RHO = [1 / 5.6, 1 / 3.7, 1 / 2.2, 1 / 1.4, 1 / 0.75] as const;
/** Updates per real second at most. */
const MAX_RATE = 6;

export interface GlowGrid {
  originX: number;
  originY: number;
  cell: number;
  cols: number;
  rows: number;
}

/** A grid over the bounds (with a cell of margin), its cells growing if the venue is huge. */
export function glowGrid(b: { minX: number; minY: number; maxX: number; maxY: number }): GlowGrid {
  const w = Math.max(1, b.maxX - b.minX) + 2 * GLOW_CELL;
  const h = Math.max(1, b.maxY - b.minY) + 2 * GLOW_CELL;
  const cell = Math.max(GLOW_CELL, Math.max(w, h) / MAX_CELLS);
  return { originX: b.minX - GLOW_CELL, originY: b.minY - GLOW_CELL, cell, cols: Math.ceil(w / cell), rows: Math.ceil(h / cell) };
}

/** People on foot (walking, queuing, in service) per m² in each cell, averaged over the 3 × 3 cells around it. */
export function binDensity(snap: Pick<Snapshot, "buffer" | "agentCount">, g: GlowGrid, counts: Float32Array, out: Float32Array): void {
  counts.fill(0);
  const n = snap.agentCount;
  const b = snap.buffer;
  const oX = SnapshotField.X * n;
  const oY = SnapshotField.Y * n;
  const oS = SnapshotField.State * n;
  for (let i = 0; i < n; i++) {
    const s = b[oS + i];
    if (s !== AgentState.Walking && s !== AgentState.Queuing && s !== AgentState.InService) continue;
    const c = Math.floor(((b[oX + i] as number) - g.originX) / g.cell);
    const r = Math.floor(((b[oY + i] as number) - g.originY) / g.cell);
    if (c < 0 || r < 0 || c >= g.cols || r >= g.rows) continue;
    counts[r * g.cols + c] = (counts[r * g.cols + c] as number) + 1;
  }
  const area = 9 * g.cell * g.cell;
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      let sum = 0;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= g.rows) continue;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc;
          if (cc < 0 || cc >= g.cols) continue;
          sum += counts[rr * g.cols + cc] as number;
        }
      }
      out[r * g.cols + c] = sum / area;
    }
  }
}

const RAMP = FLOW.ramp.map((c) => new THREE.Color(c));
const TMP = new THREE.Color();

/** Level of service 0 (A) … 5 (F) of a density, and how far it is into that level (0..1). */
export function losOf(rho: number): { level: number; f: number } {
  const t = losPosition(rho);
  return { level: Math.min(5, Math.floor(t)), f: t >= 5 ? 1 : t - Math.floor(t) };
}

/** The level of service as a continuous position: level + fraction into it (A = 0..1, …, F = 5). */
function losPosition(rho: number): number {
  let lo = 0;
  for (let k = 0; k < LOS_RHO.length; k++) {
    const hi = LOS_RHO[k] as number;
    if (rho < hi) return k + (rho - lo) / (hi - lo);
    lo = hi;
  }
  return 5;
}

/** RGBA (alpha unused: additive) for a density: black at A, the ramp from B (cyan) to F (pink), brighter with density. */
export function glowRgba(rho: number, out: Uint8Array, o: number): void {
  if (!(rho >= (LOS_RHO[0] as number))) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = 255;
    return;
  }
  // B..F → ramp 0..4, blending toward the next colour within a level.
  const t = Math.min(4, losPosition(rho) - 1);
  const i = Math.min(3, Math.floor(t));
  const c = TMP.copy(RAMP[i] as THREE.Color).lerp(RAMP[i + 1] as THREE.Color, t - i);
  const k = 0.18 + 0.16 * t; // faint at B, strong at F
  out[o] = Math.round(255 * Math.min(1, c.r * k));
  out[o + 1] = Math.round(255 * Math.min(1, c.g * k));
  out[o + 2] = Math.round(255 * Math.min(1, c.b * k));
  out[o + 3] = 255;
}

export class DensityGlow {
  readonly mesh: THREE.Mesh;
  private readonly grid: GlowGrid;
  private readonly counts: Float32Array;
  private readonly rho: Float32Array;
  private readonly data: Uint8Array;
  private readonly texture: THREE.DataTexture;
  private lastUpdate = -Infinity;
  private pending: Snapshot | null = null;
  /** True while a snapshot waits to be applied. */
  hasPending = false;

  constructor(bounds: { minX: number; minY: number; maxX: number; maxY: number }) {
    const g = glowGrid(bounds);
    this.grid = g;
    this.counts = new Float32Array(g.cols * g.rows);
    this.rho = new Float32Array(g.cols * g.rows);
    this.data = new Uint8Array(g.cols * g.rows * 4);
    this.texture = new THREE.DataTexture(this.data, g.cols, g.rows, THREE.RGBAFormat);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.needsUpdate = true;
    const w = g.cols * g.cell;
    const d = g.rows * g.cell;
    const geo = new THREE.PlaneGeometry(w, d);
    // Row r of the texture (v = (r + 0.5) / rows) sits at venue y = originY + (r + 0.5) · cell.
    geo.rotateX(Math.PI / 2);
    geo.translate(g.originX + w / 2, LAYER.marking + 0.004, g.originY + d / 2);
    const mat = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -10, polygonOffsetUnits: -10 });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = "density-glow";
    this.mesh.renderOrder = 2;
    this.mesh.frustumCulled = false;
  }

  /** A new snapshot: applied now, or by a later `tick` (at most MAX_RATE updates per second). */
  update(snap: Snapshot | null, nowMs: number): void {
    this.pending = snap;
    this.hasPending = true;
    this.tick(nowMs);
  }

  /** Applies the latest snapshot when an update is due; returns true while one is still waiting. */
  tick(nowMs: number): boolean {
    if (!this.hasPending) return false;
    if (nowMs - this.lastUpdate < 1000 / MAX_RATE) return true;
    this.flush(nowMs);
    return false;
  }

  /** Applies the latest snapshot now. */
  flush(nowMs: number): void {
    const snap = this.pending;
    this.pending = null;
    this.hasPending = false;
    this.lastUpdate = nowMs;
    if (!snap) {
      this.data.fill(0);
    } else {
      binDensity(snap, this.grid, this.counts, this.rho);
      for (let k = 0; k < this.rho.length; k++) glowRgba(this.rho[k] as number, this.data, k * 4);
    }
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.texture.dispose();
  }
}
