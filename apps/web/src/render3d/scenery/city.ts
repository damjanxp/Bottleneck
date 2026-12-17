/**
 * The neighbourhood around the venue (scenery only, nothing feeds the simulation): a street grid
 * with sidewalks, kerbs, centre lines and zebra crossings; city blocks of perimeter housing,
 * detached houses, warehouses, parks, plazas and surface car parks; street trees, street lamps
 * with light pools at night, cars parked along the kerbs and in the car parks, and light traffic
 * that follows the car ahead and stops at red lights (a fixed two-phase signal cycle, so crossing
 * streams never meet).
 *
 * The venue sits in a green "moat" (MOAT metres beyond everything the venue uses, its roads
 * included), ringed by perimeter streets; the venue's roads that end at the edge of the venue
 * are joined to that ring. The plan is deterministic (the same venue gives the same city) and pure;
 * `buildCity` turns it into meshes. Buildings go through buildObstacles, so they get the same
 * façades and lit windows as the venue's own.
 */

import * as THREE from "three";
import type { Obstacle } from "@bottleneck/schema";
import { Batcher, TriangleSink, flatQuad, polygonWalls, ribbon, type Pt } from "../map/geometry.ts";
import { LAYER, matte, type Palette3D } from "../map/style.ts";
import { CAR_TYPES, CarPart, buildCarGeometry, type CarType } from "../crowd/carGeometry.ts";
import { carPaint, carTypeIndex } from "../crowd/carLook.ts";
import { buildObstacles } from "./buildings.ts";
import { buildEdgeLines } from "./edges.ts";
import { worldNoise } from "./ground.ts";
import { rand01 } from "./hash.ts";
import { buildNature, type TreePlan, type TreeSpecies } from "./nature.ts";
import { ColorSink, instanced, propMaterial, type Placement } from "./props.ts";
import type { SiteMap } from "./site.ts";
import { asphaltTextures, grassTexture, lightPoolTexture, pavingTextures } from "./textures.ts";

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Green space between the venue (and its roads) and the first city street (metres). */
export const MOAT = 56;
const SIDEWALK = 3.5;
const MINOR_WIDTH = 11;
const MAIN_WIDTH = 16;
const KERB_Y = 0.12;
const STREET_Y = LAYER.ground + 0.03;
const MAX_BUILDINGS = 1500;
const MAX_TREES = 3200;
const MAX_LAMPS = 900;
const MAX_PARKED = 1600;
const MAX_MOVING = 600;

export type BlockKind = "perimeter" | "houses" | "warehouse" | "park" | "plaza" | "parking";

export interface Street {
  a: Pt;
  b: Pt;
  width: number;
  /** Axis-aligned: 0 runs along x, 1 along y; connectors (from the venue's roads) are -1. */
  axis: 0 | 1 | -1;
  main: boolean;
  /** Runs the whole city from edge to edge (traffic only uses these). */
  through: boolean;
}

export interface CityBlock {
  box: Box;
  kind: BlockKind;
}

export interface ParkedCar {
  x: number;
  y: number;
  /** Heading (venue direction the car faces). */
  dx: number;
  dy: number;
  look: number;
  /** In a car park on a block (on the raised slab) rather than at the kerb. */
  inLot: boolean;
}

export interface TrafficLane {
  a: Pt;
  /** Unit direction of travel. */
  dx: number;
  dy: number;
  length: number;
  axis: 0 | 1;
  /** Distances along the lane where the front of a car stops for a red light, ascending. */
  stops: number[];
  /** Starting positions of the cars along the lane, ascending, with their look index. */
  cars: { s: number; look: number; v0: number }[];
}

export interface CityPlan {
  outer: Box;
  hole: Box;
  streets: Street[];
  blocks: CityBlock[];
  buildings: Obstacle[];
  trees: TreePlan[];
  lamps: { x: number; y: number; ax: number; ay: number }[];
  parked: ParkedCar[];
  lanes: TrafficLane[];
  crossings: { x: number; y: number; axis: 0 | 1; width: number; across: number }[];
  /** Paths through parks and plazas. */
  paths: { a: Pt; b: Pt; width: number }[];
}

const grow = (b: Box, d: number): Box => ({ minX: b.minX - d, minY: b.minY - d, maxX: b.maxX + d, maxY: b.maxY + d });

/** Street centre lines along one axis: the hole's edges, a few across the hole, blocks of 70–125 m outward. */
function gridLines(lo: number, hi: number, eLo: number, eHi: number, seed: number, axis: number): number[] {
  const out = [eLo, eHi];
  const n = Math.max(1, Math.round((eHi - eLo) / 105));
  for (let k = 1; k < n; k++) out.push(eLo + ((eHi - eLo) * k) / n);
  let p = eLo;
  for (let k = 0; p > lo; k++) {
    p -= 70 + 55 * rand01(seed, axis, 1, k);
    out.push(p);
  }
  p = eHi;
  for (let k = 0; p < hi; k++) {
    p += 70 + 55 * rand01(seed, axis, 2, k);
    out.push(p);
  }
  return out.sort((a, b) => a - b);
}

/** Splits [a, b] into pieces of about lo…hi metres (deterministic). */
function split(a: number, b: number, lo: number, hi: number, r: (k: number) => number): number[] {
  const cuts = [a];
  let p = a;
  for (let k = 0; ; k++) {
    const w = lo + (hi - lo) * r(k);
    if (b - p - w < lo * 0.8) break;
    p += w;
    cuts.push(p);
  }
  cuts.push(b);
  return cuts;
}

const rect = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/**
 * Plans the neighbourhood around `used` (the box of everything the venue uses, roads included).
 * `roadEnds` are the venue's road ends on the edge of `used` with their outward direction: each is
 * joined to the ring street.
 */
export function planCity(used: Box, roadEnds: readonly { p: Pt; dx: number; dy: number; width: number }[], seed: number): CityPlan {
  const size = Math.max(used.maxX - used.minX, used.maxY - used.minY);
  const reach = Math.max(260, Math.min(620, size * 0.7 + 120));
  const hole = grow(used, MOAT);
  const outer = grow(hole, reach);
  const xs = gridLines(outer.minX, outer.maxX, hole.minX, hole.maxX, seed, 0);
  const ys = gridLines(outer.minY, outer.maxY, hole.minY, hole.maxY, seed, 1);
  const x0 = xs[0] as number;
  const x1 = xs[xs.length - 1] as number;
  const y0 = ys[0] as number;
  const y1 = ys[ys.length - 1] as number;
  // Main roads: the ring round the venue and every third line.
  const mainX = xs.map((x, i) => x === hole.minX || x === hole.maxX || i % 3 === 1);
  const mainY = ys.map((y, i) => y === hole.minY || y === hole.maxY || i % 3 === 1);
  const widthX = (i: number) => (mainX[i] ? MAIN_WIDTH : MINOR_WIDTH);
  const widthY = (j: number) => (mainY[j] ? MAIN_WIDTH : MINOR_WIDTH);

  const streets: Street[] = [];
  const inside = (v: number, lo: number, hi: number) => v > lo + 1e-6 && v < hi - 1e-6;
  xs.forEach((x, i) => {
    const w = widthX(i);
    if (inside(x, hole.minX, hole.maxX)) {
      streets.push({ a: { x, y: y0 }, b: { x, y: hole.minY }, width: w, axis: 1, main: mainX[i] as boolean, through: false });
      streets.push({ a: { x, y: hole.maxY }, b: { x, y: y1 }, width: w, axis: 1, main: mainX[i] as boolean, through: false });
    } else streets.push({ a: { x, y: y0 }, b: { x, y: y1 }, width: w, axis: 1, main: mainX[i] as boolean, through: true });
  });
  ys.forEach((y, j) => {
    const w = widthY(j);
    if (inside(y, hole.minY, hole.maxY)) {
      streets.push({ a: { x: x0, y }, b: { x: hole.minX, y }, width: w, axis: 0, main: mainY[j] as boolean, through: false });
      streets.push({ a: { x: hole.maxX, y }, b: { x: x1, y }, width: w, axis: 0, main: mainY[j] as boolean, through: false });
    } else streets.push({ a: { x: x0, y }, b: { x: x1, y }, width: w, axis: 0, main: mainY[j] as boolean, through: true });
  });
  // The venue's roads continue to the ring.
  for (const e of roadEnds) {
    const tx = e.dx > 1e-6 ? (hole.maxX - e.p.x) / e.dx : e.dx < -1e-6 ? (hole.minX - e.p.x) / e.dx : Infinity;
    const ty = e.dy > 1e-6 ? (hole.maxY - e.p.y) / e.dy : e.dy < -1e-6 ? (hole.minY - e.p.y) / e.dy : Infinity;
    const t = Math.min(tx, ty);
    if (!Number.isFinite(t) || t <= 0.5) continue;
    streets.push({ a: e.p, b: { x: e.p.x + e.dx * t, y: e.p.y + e.dy * t }, width: e.width, axis: -1, main: false, through: false });
  }

  // ---- Blocks.
  const blocks: CityBlock[] = [];
  const buildings: Obstacle[] = [];
  const trees: TreePlan[] = [];
  const parked: ParkedCar[] = [];
  const paths: CityPlan["paths"] = [];
  let carLook = 50_000;
  const addTree = (x: number, y: number, k: number, small = false) => {
    if (trees.length >= MAX_TREES) return;
    const r = (q: number) => rand01(seed + 31, Math.round(x * 10), Math.round(y * 10), k * 8 + q);
    const s = r(1);
    const species: TreeSpecies = s < 0.6 ? "deciduous" : s < 0.85 ? "poplar" : "conifer";
    trees.push({ x, y, species, scale: (small ? 0.55 : 0.75) + (small ? 0.25 : 0.55) * r(2), yaw: r(3) * Math.PI * 2, hue: r(4) });
  };
  const addBuilding = (poly: Pt[], height: number, name: string) => {
    if (buildings.length >= MAX_BUILDINGS) return;
    buildings.push({ id: `city-${buildings.length}`, name, polygon: { outer: poly }, height: Math.round(height * 10) / 10 });
  };

  for (let i = 0; i + 1 < xs.length; i++) {
    for (let j = 0; j + 1 < ys.length; j++) {
      const cx = ((xs[i] as number) + (xs[i + 1] as number)) / 2;
      const cy = ((ys[j] as number) + (ys[j + 1] as number)) / 2;
      if (cx > hole.minX && cx < hole.maxX && cy > hole.minY && cy < hole.maxY) continue;
      const box: Box = {
        minX: (xs[i] as number) + widthX(i) / 2,
        maxX: (xs[i + 1] as number) - widthX(i + 1) / 2,
        minY: (ys[j] as number) + widthY(j) / 2,
        maxY: (ys[j + 1] as number) - widthY(j + 1) / 2,
      };
      if (box.maxX - box.minX < 20 || box.maxY - box.minY < 20) continue;
      const r = (k: number) => rand01(seed, i, j, k);
      // Distance from the venue's ring: parks and car parks near the venue, denser city further out.
      const dx = Math.max(hole.minX - box.maxX, box.minX - hole.maxX, 0);
      const dy = Math.max(hole.minY - box.maxY, box.minY - hole.maxY, 0);
      const d = Math.hypot(dx, dy);
      const t = r(0);
      let kind: BlockKind;
      if (d < 40) kind = t < 0.2 ? "park" : t < 0.33 ? "parking" : t < 0.4 ? "plaza" : "perimeter";
      else if (d > 230) kind = t < 0.3 ? "houses" : t < 0.42 ? "park" : t < 0.52 ? "warehouse" : "perimeter";
      else kind = t < 0.12 ? "park" : t < 0.2 ? "parking" : t < 0.3 ? "warehouse" : t < 0.36 ? "plaza" : "perimeter";
      blocks.push({ box, kind });
      const inner = grow(box, -SIDEWALK);
      const W = inner.maxX - inner.minX;
      const H = inner.maxY - inner.minY;

      // Street trees on the sidewalk (except in front of warehouses), every ~11 m, clear of the corners.
      if (kind !== "warehouse") {
        const edges: [Pt, Pt, Pt][] = [
          [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.minY }, { x: 0, y: 1 }],
          [{ x: box.minX, y: box.maxY }, { x: box.maxX, y: box.maxY }, { x: 0, y: -1 }],
          [{ x: box.minX, y: box.minY }, { x: box.minX, y: box.maxY }, { x: 1, y: 0 }],
          [{ x: box.maxX, y: box.minY }, { x: box.maxX, y: box.maxY }, { x: -1, y: 0 }],
        ];
        edges.forEach(([a, b, n], ei) => {
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          const cnt = Math.floor((len - 16) / 11);
          for (let k = 0; k <= cnt; k++) {
            if (rand01(seed + 3, i * 97 + j, ei, k) < 0.18) continue;
            const f = (8 + k * 11) / len;
            addTree(a.x + (b.x - a.x) * f + n.x * 1.4, a.y + (b.y - a.y) * f + n.y * 1.4, ei, true);
          }
        });
      }

      if (kind === "perimeter") {
        const tower = d > 140 && r(1) < 0.12;
        const base = (d < 120 ? 9 : 12) + 13 * r(2);
        const depth = 11 + 6 * r(3);
        const floors = (h: number) => Math.max(2, Math.round(h / 3.2)) * 3.2 + 0.8;
        const height = (k: number) => {
          if (tower && k === 1) return 36 + 30 * r(4);
          return floors(base * (0.75 + 0.5 * rand01(seed + 5, i, j, k)));
        };
        if (W < 2 * depth + 10 || H < 2 * depth + 10) {
          // Too small for a courtyard: a row of buildings along the longer side.
          const along = W >= H;
          const cuts = split(along ? inner.minX : inner.minY, along ? inner.maxX : inner.maxY, 14, 30, (k) => rand01(seed + 6, i, j, k));
          for (let k = 0; k + 1 < cuts.length; k++) {
            const c0 = cuts[k] as number;
            const c1 = cuts[k + 1] as number;
            addBuilding(along ? rect(c0, inner.minY, c1, inner.maxY) : rect(inner.minX, c0, inner.maxX, c1), height(k), "City building");
          }
        } else {
          let k = 0;
          const gap = (q: number) => rand01(seed + 7, i, j, q) < 0.07;
          for (const side of [0, 1] as const) {
            const cuts = split(inner.minX, inner.maxX, 14, 30, (q) => rand01(seed + 8 + side, i, j, q));
            for (let q = 0; q + 1 < cuts.length; q++, k++) {
              if (gap(k)) continue;
              const ya = side === 0 ? inner.minY : inner.maxY - depth;
              addBuilding(rect(cuts[q] as number, ya, cuts[q + 1] as number, ya + depth), height(k), "City building");
            }
          }
          for (const side of [0, 1] as const) {
            const cuts = split(inner.minY + depth, inner.maxY - depth, 14, 30, (q) => rand01(seed + 10 + side, i, j, q));
            for (let q = 0; q + 1 < cuts.length; q++, k++) {
              if (gap(k)) continue;
              const xa = side === 0 ? inner.minX : inner.maxX - depth;
              addBuilding(rect(xa, cuts[q] as number, xa + depth, cuts[q + 1] as number), height(k), "City building");
            }
          }
          // Courtyard trees.
          for (let q = 0; q < 6; q++) {
            if (rand01(seed + 12, i, j, q) < 0.4) continue;
            addTree(inner.minX + depth + 4 + (W - 2 * depth - 8) * rand01(seed + 13, i, j, q), inner.minY + depth + 4 + (H - 2 * depth - 8) * rand01(seed + 14, i, j, q), q);
          }
        }
      } else if (kind === "houses") {
        const xc = split(inner.minX, inner.maxX, 17, 24, (q) => rand01(seed + 15, i, j, q));
        const yc = split(inner.minY, inner.maxY, 19, 26, (q) => rand01(seed + 16, i, j, q));
        for (let a = 0; a + 1 < xc.length; a++) {
          for (let b = 0; b + 1 < yc.length; b++) {
            const q = (k: number) => rand01(seed + 17, i * 64 + a, j * 64 + b, k);
            const lx0 = xc[a] as number;
            const lx1 = xc[a + 1] as number;
            const ly0 = yc[b] as number;
            const ly1 = yc[b + 1] as number;
            const w = Math.min(lx1 - lx0 - 5, 8 + 4 * q(1));
            const h = Math.min(ly1 - ly0 - 6, 8 + 4 * q(2));
            // The house faces the nearer street (front garden of ~3 m).
            const fx = q(3) < 0.5 ? lx0 + 2.5 : lx1 - 2.5 - w;
            const fy = b === 0 ? ly0 + 3 : b === yc.length - 2 ? ly1 - 3 - h : ly0 + (ly1 - ly0 - h) / 2;
            addBuilding(rect(fx, fy, fx + w, fy + h), 5.5 + 4 * q(4), "House");
            if (q(5) < 0.75) addTree(fx < lx0 + 5 ? lx1 - 3 : lx0 + 3, (ly0 + ly1) / 2 + (q(6) - 0.5) * 6, a * 8 + b);
          }
        }
      } else if (kind === "warehouse") {
        const m = 6;
        if (W > 70 && r(5) < 0.6) {
          const mid = inner.minX + W * (0.45 + 0.1 * r(6));
          addBuilding(rect(inner.minX + m, inner.minY + m, mid - 4, inner.maxY - m), 8 + 5 * r(7), "Warehouse");
          addBuilding(rect(mid + 4, inner.minY + m, inner.maxX - m, inner.maxY - m), 8 + 5 * r(8), "Warehouse");
        } else addBuilding(rect(inner.minX + m, inner.minY + m, inner.maxX - m, inner.maxY - m), 8 + 5 * r(7), "Warehouse");
      } else if (kind === "park") {
        // Two crossing paths and trees on the lawns.
        const c = { x: (inner.minX + inner.maxX) / 2, y: (inner.minY + inner.maxY) / 2 };
        const mine: CityPlan["paths"] = [];
        const layout = r(9);
        if (layout < 0.3) {
          mine.push({ a: { x: inner.minX, y: inner.minY }, b: { x: inner.maxX, y: inner.maxY }, width: 3 });
          mine.push({ a: { x: inner.maxX, y: inner.minY }, b: { x: inner.minX, y: inner.maxY }, width: 3 });
        } else if (layout < 0.65) {
          // A loop walk round the lawn, joined to the middle of two sides.
          const m = Math.min(W, H) * 0.22;
          const loop = rect(inner.minX + m, inner.minY + m, inner.maxX - m, inner.maxY - m);
          for (let k = 0; k < 4; k++) mine.push({ a: loop[k] as Pt, b: loop[(k + 1) % 4] as Pt, width: 2.5 });
          mine.push({ a: { x: c.x, y: inner.minY }, b: { x: c.x, y: inner.minY + m }, width: 2.5 });
          mine.push({ a: { x: inner.maxX, y: c.y }, b: { x: inner.maxX - m, y: c.y }, width: 2.5 });
        } else if (layout < 0.85) {
          const t0 = 0.2 + 0.6 * r(10);
          mine.push({ a: { x: inner.minX, y: inner.minY + H * t0 }, b: { x: inner.maxX, y: inner.maxY - H * (1 - t0) * 0.5 }, width: 3 });
        }
        paths.push(...mine);
        const step = 9;
        for (let gx = 0; gx * step < W; gx++) {
          for (let gy = 0; gy * step < H; gy++) {
            const q = (k: number) => rand01(seed + 19, i * 128 + gx, j * 128 + gy, k);
            if (q(0) < 0.42) continue;
            const p = { x: inner.minX + (gx + 0.2 + 0.6 * q(1)) * step, y: inner.minY + (gy + 0.2 + 0.6 * q(2)) * step };
            if (p.x > inner.maxX - 2 || p.y > inner.maxY - 2) continue;
            // Off the paths.
            const onPath = mine.some((pa) => segDistance(p, pa.a, pa.b) < pa.width / 2 + 2.2);
            if (!onPath) addTree(p.x, p.y, gx * 16 + gy);
          }
        }
      } else if (kind === "plaza") {
        // Paved square (the block slab), a grid of trees and a kiosk.
        for (let gx = 1; gx * 14 < W; gx++) for (let gy = 1; gy * 14 < H; gy++) if ((gx + gy) % 2 === 0) addTree(inner.minX + gx * 14, inner.minY + gy * 14, gx * 16 + gy, true);
        if (W > 30 && H > 30) addBuilding(rect((inner.minX + inner.maxX) / 2 - 3, (inner.minY + inner.maxY) / 2 - 2.5, (inner.minX + inner.maxX) / 2 + 3, (inner.minY + inner.maxY) / 2 + 2.5), 3.2, "Kiosk");
      } else {
        // Surface car park: rows of 2.5 m stalls, 5 m deep, back to back, with 6 m aisles.
        const rows: number[] = [];
        for (let y = inner.minY + 2; y + 5 <= inner.maxY - 2; y += 16) {
          rows.push(y);
          if (y + 10 <= inner.maxY - 2) rows.push(y + 5);
        }
        rows.forEach((ry, ri) => {
          const facing = ri % 2 === 0 ? 1 : -1;
          for (let x = inner.minX + 3; x + 2.5 <= inner.maxX - 3 && parked.length < 4 * MAX_PARKED; x += 2.5) {
            const q = rand01(seed + 21, i * 32 + ri, j, Math.round(x * 4));
            const occupancy = d < 40 ? 0.8 + 0.15 * r(11) : 0.4 + 0.45 * r(11);
            if (q >= occupancy) continue;
            parked.push({ x: x + 1.25, y: ry + 2.5, dx: 0, dy: facing * (q < occupancy * 0.15 ? -1 : 1), look: carLook++, inLot: true });
          }
        });
      }
    }
  }

  // ---- Lamps and parked cars along the streets; zebra crossings; traffic lanes.
  const lamps: CityPlan["lamps"] = [];
  const crossings: CityPlan["crossings"] = [];
  const lanes: TrafficLane[] = [];
  const crossLines = (axis: 0 | 1) => (axis === 1 ? ys.map((y, j) => ({ at: y, w: widthY(j) })) : xs.map((x, i) => ({ at: x, w: widthX(i) })));
  streets.forEach((st, si) => {
    if (st.axis === -1) return;
    const axis = st.axis;
    const lo = axis === 1 ? Math.min(st.a.y, st.b.y) : Math.min(st.a.x, st.b.x);
    const hi = axis === 1 ? Math.max(st.a.y, st.b.y) : Math.max(st.a.x, st.b.x);
    const fixed = axis === 1 ? st.a.x : st.a.y;
    const at = (s: number, off: number): Pt => (axis === 1 ? { x: fixed + off, y: s } : { x: s, y: fixed + off });
    const crosses = crossLines(axis).filter((c) => c.at >= lo - 1 && c.at <= hi + 1);
    const nearCross = (s: number, clear: number) => crosses.some((c) => Math.abs(s - c.at) < c.w / 2 + clear);
    const hw = st.width / 2;
    // Lamps both sides, staggered, every ~32 m.
    for (const side of [-1, 1]) {
      for (let s = lo + (side > 0 ? 6 : 22); s < hi && lamps.length < MAX_LAMPS; s += 32) {
        if (nearCross(s, 4)) continue;
        const p = at(s, side * (hw + 0.6));
        lamps.push({ x: p.x, y: p.y, ax: axis === 1 ? -side : 0, ay: axis === 1 ? 0 : -side });
      }
    }
    // Kerbside parking on minor streets (cars face the direction of travel on their side).
    if (!st.main) {
      for (const side of [-1, 1]) {
        for (let s = lo + 3; s + 3 < hi && parked.length < 4 * MAX_PARKED; s += 6) {
          if (nearCross(s, 9)) continue;
          if (rand01(seed + 23, si, side + 1, Math.round(s)) >= 0.5) continue;
          const p = at(s + (rand01(seed + 24, si, side + 1, Math.round(s)) - 0.5) * 0.8, side * (hw - 1.15));
          // Right-hand traffic: the +side lane runs towards +s.
          const dir = side > 0 ? 1 : -1;
          parked.push({ x: p.x, y: p.y, dx: axis === 0 ? dir : 0, dy: axis === 1 ? dir : 0, look: carLook++, inLot: false });
        }
      }
    }
    // Zebra crossings at the start and end of each street piece, beside every junction.
    for (const c of crosses) {
      for (const sgn of [-1, 1]) {
        const s = c.at + sgn * (c.w / 2 + 2.5);
        if (s < lo || s > hi) continue;
        if (rand01(seed + 25, si, Math.round(c.at), sgn + 1) < 0.35) continue;
        const p = at(s, 0);
        crossings.push({ x: p.x, y: p.y, axis, width: st.width, across: 3 });
      }
    }
    if (!st.through) return;
    const perDir = st.main ? 2 : 1;
    for (const dir of [1, -1] as const) {
      for (let k = 0; k < perDir; k++) {
        const off = dir * (st.main ? 1.9 + k * 3.5 : 1.75);
        const start = at(dir > 0 ? lo : hi, off);
        const length = hi - lo;
        // Stop lines: 2 m before the near edge of each crossing street (not at the very ends).
        const stops = crosses
          .map((c) => (dir > 0 ? c.at - lo - c.w / 2 - 3.5 : hi - c.at - c.w / 2 - 3.5))
          .filter((s) => s > 5 && s < length - 5)
          .sort((a, b) => a - b);
        const cars: TrafficLane["cars"] = [];
        const spacing = st.main ? 38 : 60;
        for (let s = 4 + 20 * rand01(seed + 27, si, dir + 1, k); s < length - 6; s += spacing * (0.6 + 0.9 * rand01(seed + 28, si, Math.round(s), k * 2 + dir + 1))) {
          cars.push({ s, look: carLook++, v0: (st.main ? 13 : 9.5) * (0.85 + 0.3 * rand01(seed + 29, si, Math.round(s), k)) });
        }
        lanes.push({ a: start, dx: axis === 0 ? dir : 0, dy: axis === 1 ? dir : 0, length, axis, stops, cars });
      }
    }
  });

  const moving = lanes.reduce((n, l) => n + l.cars.length, 0);
  if (moving > MAX_MOVING) lanes.forEach((l, li) => (l.cars = l.cars.filter((_, k) => rand01(seed + 62, li, k) < MAX_MOVING / moving)));
  // Too many parked cars to draw: thin them evenly (not first come, first kept).
  const keep = parked.length > MAX_PARKED ? MAX_PARKED / parked.length : 1;
  const shown = keep < 1 ? parked.filter((_, k) => rand01(seed + 61, k) < keep) : parked;
  return { outer, hole, streets, blocks, buildings, trees, lamps, parked: shown, lanes, crossings, paths };
}

function segDistance(p: Pt, a: Pt, b: Pt): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2)) : 0;
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t));
}

/** True when p (with radius r) is on a city street, sidewalk or block: venue trees placed there are dropped. */
export function onCity(plan: CityPlan, p: Pt, r: number): boolean {
  for (const st of plan.streets) if (segDistance(p, st.a, st.b) < st.width / 2 + SIDEWALK + r) return true;
  return false;
}

/**
 * Parkland on the open ground between the venue and the ring streets: clumps of trees where a
 * slow noise is high, a light scatter elsewhere, never on the venue's floors, roads or lots (and
 * clear of the venue's edges, where its own planting is).
 */
export function planParkland(site: SiteMap, plan: CityPlan, already: number, seed: number): TreePlan[] {
  const out: TreePlan[] = [];
  const h = plan.hole;
  const step = 8;
  const cap = Math.max(0, 3600 - already);
  for (let gy = Math.floor(h.minY / step); gy * step < h.maxY && out.length < cap; gy++) {
    for (let gx = Math.floor(h.minX / step); gx * step < h.maxX && out.length < cap; gx++) {
      const r = (k: number) => rand01(seed + 41, gx, gy, k);
      const p = { x: (gx + 0.15 + 0.7 * r(1)) * step, y: (gy + 0.15 + 0.7 * r(2)) * step };
      const clump = worldNoise(seed + 43, p.x, p.y, 55);
      const want = clump > 0.62 ? 0.75 : clump > 0.5 ? 0.3 : 0.05;
      if (r(3) >= want) continue;
      if (site.builtDistance(p, 30) < 22) continue;
      if (!site.isGrass(p, 2.5) || onCity(plan, p, 3)) continue;
      const s = r(4);
      out.push({ x: p.x, y: p.y, species: s < 0.55 ? "deciduous" : s < 0.75 ? "poplar" : "conifer", scale: 0.8 + 0.6 * r(5), yaw: r(6) * Math.PI * 2, hue: r(7) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Traffic: car following (IDM) and a two-phase signal cycle shared by every junction.

/** Signal cycle (s): streets along x go for 18 s, all red 4 s, streets along y 18 s, all red 4 s. */
export const SIGNAL_CYCLE = 44;
export function isGreen(axis: 0 | 1, t: number): boolean {
  const c = ((t % SIGNAL_CYCLE) + SIGNAL_CYCLE) % SIGNAL_CYCLE;
  return axis === 0 ? c < 18 : c >= 22 && c < 40;
}

const CAR_LEN = 4.5;
const IDM_A = 1.4;
const IDM_B = 2.2;
const IDM_S0 = 2.2;
const IDM_T = 1.4;

export interface TrafficState {
  t: number;
  lanes: { s: Float64Array; v: Float64Array; v0: Float64Array; look: number[]; order: number[] }[];
}

export function newTraffic(plan: CityPlan): TrafficState {
  return {
    t: 0,
    lanes: plan.lanes.map((l) => ({
      s: Float64Array.from(l.cars.map((c) => c.s)),
      v: Float64Array.from(l.cars.map((c) => c.v0 * 0.8)),
      v0: Float64Array.from(l.cars.map((c) => c.v0)),
      look: l.cars.map((c) => c.look),
      // Indices in order of position, rear first.
      order: l.cars.map((_, i) => i),
    })),
  };
}

function idm(v: number, v0: number, gap: number, dv: number): number {
  const sStar = IDM_S0 + Math.max(0, v * IDM_T + (v * dv) / (2 * Math.sqrt(IDM_A * IDM_B)));
  const g = Math.max(0.1, gap);
  const r = v / v0;
  return IDM_A * (1 - r * r * r * r - (sStar / g) * (sStar / g));
}

/** Advances the traffic by dt seconds (sub-stepped). */
export function stepTraffic(plan: CityPlan, st: TrafficState, dt: number): void {
  let left = Math.min(dt, 0.5);
  while (left > 1e-6) {
    const h = Math.min(0.05, left);
    left -= h;
    st.t += h;
    plan.lanes.forEach((lane, li) => {
      const L = st.lanes[li] as TrafficState["lanes"][number];
      const n = L.order.length;
      if (n === 0) return;
      const green = isGreen(lane.axis, st.t);
      const acc = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        const i = L.order[k] as number;
        const s = L.s[i] as number;
        const v = L.v[i] as number;
        const lead = L.order[(k + 1) % n] as number;
        let gap = Infinity;
        let dv = 0;
        if (n > 1) {
          const ls = (L.s[lead] as number) + (k + 1 === n ? lane.length : 0);
          gap = ls - s - CAR_LEN;
          dv = v - (L.v[lead] as number);
        }
        if (!green) {
          // The next stop line ahead of the front bumper, if the car can still stop for it.
          const front = s + CAR_LEN / 2;
          for (const stop of lane.stops) {
            if (stop < front - 0.5) continue;
            const d = stop - front;
            if (d > (v * v) / (2 * 4.5) - 0.5 && d < gap) {
              gap = d + IDM_S0 * 0.5;
              dv = v;
            }
            break;
          }
        }
        acc[k] = Math.max(-8, idm(v, L.v0[i] as number, gap, dv));
      }
      for (let k = 0; k < n; k++) {
        const i = L.order[k] as number;
        const v = Math.max(0, (L.v[i] as number) + (acc[k] as number) * h);
        L.v[i] = v;
        L.s[i] = (L.s[i] as number) + v * h;
      }
      // Wrap: the front car past the end comes back at the start (the city's edges are in the fog).
      while (L.s[L.order[n - 1] as number] as number >= lane.length) {
        const i = L.order.pop() as number;
        L.s[i] = (L.s[i] as number) - lane.length;
        L.order.unshift(i);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Meshes.

/** Static car body and its light lenses as plain vertex-coloured geometry (paint white: tinted per instance). */
function carTemplates(type: CarType): { body: THREE.BufferGeometry; lights: THREE.BufferGeometry } {
  const g0 = buildCarGeometry(type);
  const g = g0.index ? g0.toNonIndexed() : g0;
  const pos = g.getAttribute("position");
  const nrm = g.getAttribute("normal");
  const colr = g.getAttribute("color");
  const tag = g.getAttribute("aTag");
  const body = { p: [] as number[], n: [] as number[], c: [] as number[] };
  const lights = { p: [] as number[], n: [] as number[], c: [] as number[] };
  for (let t = 0; t < pos.count; t += 3) {
    const part = Math.round(tag.getY(t));
    if (part === CarPart.DivertedSign) continue;
    const light = part === CarPart.Headlight || part === CarPart.BrakeLight;
    const out = light ? lights : body;
    for (let k = t; k < t + 3; k++) {
      out.p.push(pos.getX(k), pos.getY(k), pos.getZ(k));
      out.n.push(nrm.getX(k), nrm.getY(k), nrm.getZ(k));
      if (light) {
        if (part === CarPart.Headlight) out.c.push(1, 0.93, 0.8);
        else out.c.push(1, 0.06, 0.05);
      } else if (tag.getX(k) > 0.5) out.c.push(1, 1, 1);
      else out.c.push(colr.getX(k), colr.getY(k), colr.getZ(k));
    }
  }
  if (g !== g0) g.dispose();
  g0.dispose();
  const make = (a: typeof body) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(a.p, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(a.n, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(a.c, 3));
    geo.computeBoundingSphere();
    return geo;
  };
  return { body: make(body), lights: make(lights) };
}

function lampTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.cylinder(0.22, 0.18, 0.5, 0, 0, 0, 0x2f343a, 8);
  s.cylinder(0.1, 0.07, 8, 0, 0, 0, 0x3b4148, 8);
  s.box(1.9, 0.09, 0.09, 0.9, 7.85, 0, 0, 0x3b4148);
  s.box(0.7, 0.16, 0.32, 1.7, 7.75, 0, 0, 0x2b3036);
  return s.geometry();
}
function lampHeadTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.box(0.6, 0.04, 0.24, 1.7, 7.71, 0, 0, 0xfff1d0);
  return s.geometry();
}

export interface CityParts {
  setNight(level: number): void;
  /** Moves the traffic; true while anything moved. */
  tick(dt: number): boolean;
  /** Full detail, or only streets and buildings (cars, lamp pools and trees hidden, traffic stopped). */
  setDetail(full: boolean): void;
}

const carYaw = (dx: number, dy: number) => Math.atan2(dx, dy);

/** Builds the city's meshes into `group` (static surfaces through `batch`). */
export function buildCity(plan: CityPlan, pal: Palette3D, site: SiteMap, batch: Batcher, group: THREE.Group, props: ColorSink, glow: ColorSink, glowMat: THREE.MeshBasicMaterial, textures: THREE.Texture[]): CityParts {
  const flow = pal.flow;
  const asphalt = asphaltTextures();
  const paving = pavingTextures(2);
  textures.push(asphalt.map, asphalt.normal, paving.map, paving.normal);
  const streetMat = matte(flow ? 0x1c2029 : 0x6d7178, 1, { map: asphalt.map, normalMap: asphalt.normal, normalScale: new THREE.Vector2(0.6, 0.6), roughness: 0.92 });
  const walkMat = matte(flow ? 0x1a2130 : 0xc9c4ba, 0, { map: paving.map, normalMap: paving.normal, normalScale: new THREE.Vector2(0.4, 0.4), roughness: 0.9 });
  const kerbMat = matte(flow ? 0x2a3550 : 0xb9b4aa);
  const grassMat = matte(flow ? 0x0c1712 : 0xffffff, 2, flow ? {} : { map: grassTexture(), color: new THREE.Color(0x9fbf7a) });
  const pathMat = matte(flow ? 0x222b3c : 0xd8cfbd, 3);
  const markMat = matte(flow ? 0xe6f6ff : 0xf1f1ec, 4, { roughness: 0.7 });
  const lotMat = matte(flow ? 0x22262f : 0x7a7e85, 2, { map: asphalt.map, roughness: 0.9 });
  if (flow) {
    markMat.emissive.setHex(0xe6f6ff);
    markMat.emissiveIntensity = 0.35;
  }
  batch.define(streetMat, { receiveShadow: true, uv: true, name: "city-streets" });
  batch.define(walkMat, { receiveShadow: true, uv: true, name: "city-sidewalks" });
  batch.define(kerbMat, { receiveShadow: true, name: "city-kerbs" });
  batch.define(grassMat, { receiveShadow: true, uv: !flow, name: "city-lawns" });
  batch.define(pathMat, { receiveShadow: true, name: "city-paths" });
  batch.define(markMat, { receiveShadow: true, name: "city-markings" });
  batch.define(lotMat, { receiveShadow: true, uv: true, name: "city-car-parks" });

  // Streets (and connectors from the venue's roads).
  const streets = new TriangleSink();
  for (const st of plan.streets) ribbon([st.a, st.b], st.width, STREET_Y, false, streets);
  batch.add(streetMat, streets);

  // Blocks: a raised paved slab with a kerb; lawns, paths and car parks on top.
  const walks = new TriangleSink();
  const kerbs = new TriangleSink();
  const lawns = new TriangleSink();
  const lots = new TriangleSink();
  const paths = new TriangleSink();
  const marks = new TriangleSink();
  for (const b of plan.blocks) {
    const poly = { outer: rect(b.box.minX, b.box.minY, b.box.maxX, b.box.maxY) };
    flatQuad([b.box.minX, b.box.minY, b.box.maxX, b.box.minY, b.box.maxX, b.box.maxY, b.box.minX, b.box.maxY], KERB_Y, walks);
    polygonWalls(poly, STREET_Y, KERB_Y, kerbs);
    const i = grow(b.box, -SIDEWALK);
    const q = [i.minX, i.minY, i.maxX, i.minY, i.maxX, i.maxY, i.minX, i.maxY];
    if (b.kind === "park" || b.kind === "houses" || b.kind === "perimeter") flatQuad(q, KERB_Y + 0.005, lawns);
    else if (b.kind === "parking" || b.kind === "warehouse") flatQuad(q, KERB_Y + 0.005, lots);
    if (b.kind === "parking") {
      // Stall lines: the rows the plan parked cars in.
      for (let y = i.minY + 2; y + 5 <= i.maxY - 2; y += 16) {
        for (const ry of y + 10 <= i.maxY - 2 ? [y, y + 5] : [y]) {
          for (let x = i.minX + 3; x <= i.maxX - 3 + 1e-6; x += 2.5) ribbon([{ x, y: ry }, { x, y: ry + 5 }], 0.12, KERB_Y + 0.012, false, marks);
        }
      }
    }
  }
  for (const p of plan.paths) ribbon([p.a, p.b], p.width, KERB_Y + 0.01, false, paths);
  batch.add(walkMat, walks);
  batch.add(kerbMat, kerbs);
  batch.add(grassMat, lawns);
  batch.add(lotMat, lots);
  batch.add(pathMat, paths);

  // Markings: dashed centre lines (solid on main roads), zebra crossings.
  const my = STREET_Y + 0.01;
  for (const st of plan.streets) {
    if (st.axis === -1) continue;
    const len = Math.hypot(st.b.x - st.a.x, st.b.y - st.a.y);
    const ux = (st.b.x - st.a.x) / len;
    const uy = (st.b.y - st.a.y) / len;
    const covered = (s: number) => plan.crossings.some((c) => c.axis === st.axis && Math.hypot(c.x - (st.a.x + ux * s), c.y - (st.a.y + uy * s)) < 2.5);
    const junction = (s: number) => {
      const p = { x: st.a.x + ux * s, y: st.a.y + uy * s };
      return plan.streets.some((o) => o.axis !== -1 && o.axis !== st.axis && segDistance(p, o.a, o.b) < o.width / 2 + 0.5);
    };
    for (let s = 0; s < len; s += st.main ? 4 : 6) {
      const e = Math.min(len, s + 3);
      if (junction(s) || junction(e) || covered(s)) continue;
      ribbon([{ x: st.a.x + ux * s, y: st.a.y + uy * s }, { x: st.a.x + ux * e, y: st.a.y + uy * e }], st.main ? 0.2 : 0.15, my, false, marks);
      if (st.main) {
        // Lane lines between the two lanes of each direction.
        for (const off of [3.6, -3.6]) ribbon([{ x: st.a.x + ux * s - uy * off, y: st.a.y + uy * s + ux * off }, { x: st.a.x + ux * e - uy * off, y: st.a.y + uy * e + ux * off }], 0.12, my, false, marks);
      }
    }
  }
  for (const c of plan.crossings) {
    // Stripes run along the street, spaced across it.
    const along = c.axis === 0 ? { x: 1, y: 0 } : { x: 0, y: 1 };
    const across = { x: -along.y, y: along.x };
    for (let o = -c.width / 2 + 0.6; o <= c.width / 2 - 0.5; o += 1.1) {
      const p = { x: c.x + across.x * o, y: c.y + across.y * o };
      ribbon([{ x: p.x - (along.x * c.across) / 2, y: p.y - (along.y * c.across) / 2 }, { x: p.x + (along.x * c.across) / 2, y: p.y + (along.y * c.across) / 2 }], 0.5, my, false, marks);
    }
  }
  batch.add(markMat, marks);

  // Buildings: the venue's building code (façades, lit windows); faint edge lines at night.
  // Own batch, so the city's buildings are separate meshes (named city-…) from the venue's.
  const cityBatch = new Batcher();
  const buildings = buildObstacles(plan.buildings, site, pal, cityBatch, props, glow, textures);
  for (const m of cityBatch.build(group)) m.name = `city-${m.name}`;
  if (flow) {
    const edges = buildEdgeLines(plan.buildings, 0.35);
    if (edges) {
      edges.name = "city-edges";
      group.add(edges);
    }
  }

  // Trees.
  const nature = buildNature({ trees: plan.trees, bushes: [] }, group);
  for (const m of nature.meshes) m.name = `city-${m.name}`;

  // Lamps with light pools.
  const lampMat = propMaterial({ roughness: 0.6, metalness: 0.25 });
  const lampItems: Placement[] = plan.lamps.map((l) => ({ x: l.x, y: l.y, base: KERB_Y, yaw: Math.atan2(-l.ay, l.ax), scale: 1 }));
  const posts = instanced(lampTemplate(), lampMat, lampItems, "city-lamp-posts", false);
  if (posts) group.add(posts);
  else lampMat.dispose();
  const heads = instanced(lampHeadTemplate(), glowMat, lampItems, "city-lamp-heads", false);
  if (heads) group.add(heads);
  let poolMat: THREE.MeshBasicMaterial | null = null;
  let pools: THREE.InstancedMesh | null = null;
  if (plan.lamps.length > 0) {
    poolMat = new THREE.MeshBasicMaterial({ map: lightPoolTexture(), color: new THREE.Color(1, 0.84, 0.58), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -14, polygonOffsetUnits: -14 });
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    pools = instanced(geo, poolMat, plan.lamps.map((l) => ({ x: l.x + l.ax * 1.7, y: l.y + l.ay * 1.7, base: KERB_Y + 0.03, yaw: 0, scale: 12 })), "city-lamp-pools", false);
    if (pools) {
      pools.receiveShadow = false;
      pools.renderOrder = 2;
      pools.visible = false;
      group.add(pools);
    }
  }

  // Cars: parked (static) and moving (traffic), one instanced mesh per body type.
  const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.3 });
  const lightMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  const templates = CAR_TYPES.map((t) => carTemplates(t));
  const typeOf = (look: number) => carTypeIndex(look);
  const paint = (look: number) => new THREE.Color(carPaint(look));
  for (let ti = 0; ti < CAR_TYPES.length; ti++) {
    const tpl = templates[ti] as { body: THREE.BufferGeometry; lights: THREE.BufferGeometry };
    const items: Placement[] = plan.parked.filter((p) => typeOf(p.look) === ti).map((p) => ({ x: p.x, y: p.y, base: p.inLot ? KERB_Y + 0.01 : STREET_Y, yaw: carYaw(p.dx, p.dy), scale: 1, tint: paint(p.look) }));
    const m = instanced(tpl.body.clone(), bodyMat, items, `city-parked-${CAR_TYPES[ti]}`, false);
    if (m) group.add(m);
  }

  const traffic = newTraffic(plan);
  type Moving = { body: THREE.InstancedMesh; lights: THREE.InstancedMesh; refs: { lane: number; car: number }[] };
  const moving: Moving[] = [];
  for (let ti = 0; ti < CAR_TYPES.length; ti++) {
    const refs: Moving["refs"] = [];
    plan.lanes.forEach((l, li) => l.cars.forEach((c, ci) => typeOf(c.look) === ti && refs.push({ lane: li, car: ci })));
    if (refs.length === 0) continue;
    const tpl = templates[ti] as { body: THREE.BufferGeometry; lights: THREE.BufferGeometry };
    const body = new THREE.InstancedMesh(tpl.body.clone(), bodyMat, refs.length);
    const lights = new THREE.InstancedMesh(tpl.lights.clone(), lightMat, refs.length);
    body.name = `city-traffic-${CAR_TYPES[ti]}`;
    lights.name = `city-traffic-lights-${CAR_TYPES[ti]}`;
    refs.forEach((r, k) => body.setColorAt(k, paint((plan.lanes[r.lane] as TrafficLane).cars[r.car]?.look ?? 0)));
    for (const m of [body, lights]) {
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      group.add(m);
    }
    moving.push({ body, lights, refs });
  }
  for (const t of templates) {
    t.body.dispose();
    t.lights.dispose();
  }
  const m4 = new THREE.Matrix4();
  const q4 = new THREE.Quaternion();
  const p4 = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  const up = new THREE.Vector3(0, 1, 0);
  const place = () => {
    for (const mv of moving) {
      mv.refs.forEach((r, k) => {
        const lane = plan.lanes[r.lane] as TrafficLane;
        const s = (traffic.lanes[r.lane] as TrafficState["lanes"][number]).s[r.car] as number;
        p4.set(lane.a.x + lane.dx * s, STREET_Y, lane.a.y + lane.dy * s);
        q4.setFromAxisAngle(up, carYaw(lane.dx, lane.dy));
        m4.compose(p4, q4, one);
        mv.body.setMatrixAt(k, m4);
        mv.lights.setMatrixAt(k, m4);
      });
      mv.body.instanceMatrix.needsUpdate = true;
      mv.lights.instanceMatrix.needsUpdate = true;
    }
  };
  place();
  let detail = true;

  return {
    setNight(level) {
      const n = Math.max(0, Math.min(1, level));
      buildings.setNight(n);
      lightMat.color.setScalar(0.35 + 1.5 * n);
      if (poolMat && pools) {
        poolMat.opacity = 0.3 * n;
        pools.visible = detail && n > 0.02;
      }
    },
    setDetail(full) {
      detail = full;
      group.traverse((o) => {
        if (/^city-(parked|traffic|trees)/.test(o.name)) o.visible = full;
      });
      if (pools) pools.visible = full && (poolMat?.opacity ?? 0) > 0.006;
    },
    tick(dt) {
      if (!detail || !(dt > 0) || moving.length === 0) return false;
      stepTraffic(plan, traffic, dt);
      place();
      return true;
    },
  };
}
