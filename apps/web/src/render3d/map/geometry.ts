/**
 * Geometry helpers for the 3D map (3D trial, D-079): flat polygons with holes, extruded prisms,
 * ribbons along polylines, boxes, and a batcher that merges static pieces into one mesh per
 * material (few draw calls).
 *
 * Venue (x, y) metres is world (x, height, y). Every piece here is non-indexed and has `position`
 * and `normal` (flat pieces also `uv` in world metres / `uvScale`), so pieces can be merged.
 * Pure three.js (no DOM): tested in Node.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { Point, Polygon } from "@bottleneck/schema";

export type Pt = { x: number; y: number };

/** Signed area of a ring in the (x, y) plane (positive when counter-clockwise with y up). */
export function signedArea(ring: readonly Pt[]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i] as Pt;
    const q = ring[(i + 1) % ring.length] as Pt;
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

/** Drops a closing point equal to the first, and repeated points. */
function cleanRing(ring: readonly Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (last && Math.abs(last.x - p.x) < 1e-6 && Math.abs(last.y - p.y) < 1e-6) continue;
    out.push(p);
  }
  const first = out[0];
  const last = out[out.length - 1];
  if (out.length > 1 && first && last && Math.abs(first.x - last.x) < 1e-6 && Math.abs(first.y - last.y) < 1e-6) out.pop();
  return out;
}

/**
 * A THREE.Shape for a venue polygon, built in (x, −y) so that after `rotateX(−π/2)` the shape
 * point (x, −y) lands on world (x, 0, y) with its normal pointing up.
 */
export function shapeOf(poly: Polygon): THREE.Shape | null {
  const outer = cleanRing(poly.outer);
  if (outer.length < 3 || Math.abs(signedArea(outer)) < 1e-6) return null;
  const shape = new THREE.Shape(outer.map((p) => new THREE.Vector2(p.x, -p.y)));
  for (const h of poly.holes ?? []) {
    const ring = cleanRing(h);
    if (ring.length >= 3 && Math.abs(signedArea(ring)) > 1e-6) shape.holes.push(new THREE.Path(ring.map((p) => new THREE.Vector2(p.x, -p.y))));
  }
  return shape;
}

/** Sets `uv` from world x and z (metres / uvScale). */
function worldUv(geo: THREE.BufferGeometry, uvScale: number): void {
  const pos = geo.getAttribute("position");
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[2 * i] = pos.getX(i) / uvScale;
    uv[2 * i + 1] = pos.getZ(i) / uvScale;
  }
  geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
}

/** A flat, upward-facing polygon (with holes) at height `y`; uv in world metres / uvScale. */
export function flatPolygon(poly: Polygon, y: number, uvScale = 1): THREE.BufferGeometry | null {
  const shape = shapeOf(poly);
  if (!shape) return null;
  const indexed = new THREE.ShapeGeometry(shape);
  indexed.rotateX(-Math.PI / 2);
  indexed.translate(0, y, 0);
  const geo = indexed.toNonIndexed();
  indexed.dispose();
  worldUv(geo, uvScale);
  return geo;
}

/** Collects triangles with one flat normal each; triangles are wound so they face along the normal. */
export class TriangleSink {
  readonly positions: number[] = [];
  readonly normals: number[] = [];

  tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, n: THREE.Vector3): void {
    const ab = new THREE.Vector3().subVectors(b, a);
    const ac = new THREE.Vector3().subVectors(c, a);
    const facing = ab.cross(ac).dot(n);
    const [p, q] = facing >= 0 ? [b, c] : [c, b];
    this.positions.push(a.x, a.y, a.z, p.x, p.y, p.z, q.x, q.y, q.z);
    for (let k = 0; k < 3; k++) this.normals.push(n.x, n.y, n.z);
  }

  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, n: THREE.Vector3): void {
    this.tri(a, b, c, n);
    this.tri(a, c, d, n);
  }

  get empty(): boolean {
    return this.positions.length === 0;
  }

  geometry(uvScale?: number): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    if (uvScale !== undefined) worldUv(geo, uvScale);
    return geo;
  }
}

const UP = new THREE.Vector3(0, 1, 0);

/**
 * The side walls of a polygon from height y0 to y1 (outer ring and holes), facing outwards from
 * the solid.
 */
export function polygonWalls(poly: Polygon, y0: number, y1: number, sink = new TriangleSink()): TriangleSink {
  const rings: [Pt[], boolean][] = [[cleanRing(poly.outer), true], ...(poly.holes ?? []).map((h): [Pt[], boolean] => [cleanRing(h), false])];
  for (const [ring, outer] of rings) {
    if (ring.length < 3) continue;
    const area = signedArea(ring);
    if (Math.abs(area) < 1e-6) continue;
    const s = (outer ? 1 : -1) * Math.sign(area);
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as Pt;
      const b = ring[(i + 1) % ring.length] as Pt;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len < 1e-6) continue;
      // Outward in the (x, y) plane is s·(dy, −dx); venue y is world z.
      const n = new THREE.Vector3((s * dy) / len, 0, (-s * dx) / len);
      sink.quad(new THREE.Vector3(a.x, y0, a.y), new THREE.Vector3(b.x, y0, b.y), new THREE.Vector3(b.x, y1, b.y), new THREE.Vector3(a.x, y1, a.y), n);
    }
  }
  return sink;
}

/** An extruded polygon from y0 to y1: its top (uv in world metres) and its side walls, as two geometries. */
export function prism(poly: Polygon, y0: number, y1: number, uvScale = 1): { top: THREE.BufferGeometry; walls: THREE.BufferGeometry } | null {
  const top = flatPolygon(poly, y1, uvScale);
  if (!top) return null;
  const sink = polygonWalls(poly, y0, y1);
  return { top, walls: sink.geometry(uvScale) };
}

/** The edges of a polygon's rings at height y, as line-segment pairs (for LineSegments). */
export function ringEdges(poly: Polygon, y: number, out: number[] = []): number[] {
  for (const r of [poly.outer, ...(poly.holes ?? [])]) {
    const ring = cleanRing(r);
    if (ring.length < 2) continue;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as Pt;
      const b = ring[(i + 1) % ring.length] as Pt;
      out.push(a.x, y, a.y, b.x, y, b.y);
    }
  }
  return out;
}

/**
 * A flat ribbon `width` metres wide along a polyline at height y (mitred joins, limited at sharp
 * turns), facing up. `closed` joins the last point back to the first.
 */
export function ribbon(points: readonly Pt[], width: number, y: number, closed = false, sink = new TriangleSink()): TriangleSink {
  const pts = closed ? cleanRing(points) : points.filter((p, k) => k === 0 || Math.abs(p.x - (points[k - 1] as Pt).x) > 1e-6 || Math.abs(p.y - (points[k - 1] as Pt).y) > 1e-6);
  const n = pts.length;
  if (n < 2 || !(width > 0)) return sink;
  const h = width / 2;
  // Unit left normal of each segment.
  const segs = closed ? n : n - 1;
  const nx: number[] = [];
  const ny: number[] = [];
  for (let k = 0; k < segs; k++) {
    const a = pts[k] as Pt;
    const b = pts[(k + 1) % n] as Pt;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    nx.push(-(b.y - a.y) / len);
    ny.push((b.x - a.x) / len);
  }
  const left: Pt[] = [];
  const right: Pt[] = [];
  for (let k = 0; k < n; k++) {
    const p = pts[k] as Pt;
    const prev = closed ? (k - 1 + segs) % segs : Math.max(0, k - 1);
    const next = closed ? k % segs : Math.min(segs - 1, k);
    let mx = (nx[prev] as number) + (nx[next] as number);
    let my = (ny[prev] as number) + (ny[next] as number);
    const ml = Math.hypot(mx, my);
    if (ml < 1e-6) {
      mx = nx[next] as number;
      my = ny[next] as number;
    } else {
      mx /= ml;
      my /= ml;
    }
    const cos = mx * (nx[next] as number) + my * (ny[next] as number);
    const scale = h / Math.max(0.35, cos);
    left.push({ x: p.x + mx * scale, y: p.y + my * scale });
    right.push({ x: p.x - mx * scale, y: p.y - my * scale });
  }
  for (let k = 0; k < segs; k++) {
    const j = (k + 1) % n;
    const l0 = left[k] as Pt;
    const r0 = right[k] as Pt;
    const l1 = left[j] as Pt;
    const r1 = right[j] as Pt;
    sink.quad(new THREE.Vector3(l0.x, y, l0.y), new THREE.Vector3(r0.x, y, r0.y), new THREE.Vector3(r1.x, y, r1.y), new THREE.Vector3(l1.x, y, l1.y), UP);
  }
  return sink;
}

/** A flat quad from a ring of four corners [x0, y0, …, x3, y3] at height y. */
export function flatQuad(c: readonly number[], y: number, sink = new TriangleSink()): TriangleSink {
  if (c.length < 8) return sink;
  const v = (k: number) => new THREE.Vector3(c[2 * k] as number, y, c[2 * k + 1] as number);
  sink.quad(v(0), v(1), v(2), v(3), UP);
  return sink;
}

/** Rotation about world y that turns local +x into the venue direction (ux, uy) (world (ux, 0, uy)). */
export function yawOf(ux: number, uy: number): number {
  return Math.atan2(-uy, ux);
}

/**
 * A box w (local x) × h × d (local z) standing on height `y` at venue (x, z), turned so that local
 * +x points along `yaw` (see yawOf). Non-indexed, position + normal.
 */
export function boxAt(w: number, h: number, d: number, x: number, y: number, z: number, yaw = 0): THREE.BufferGeometry {
  const b = new THREE.BoxGeometry(w, h, d);
  const geo = b.toNonIndexed();
  b.dispose();
  geo.deleteAttribute("uv");
  geo.translate(0, h / 2, 0);
  if (yaw !== 0) geo.rotateY(yaw);
  geo.translate(x, y, z);
  return geo;
}

/** A flat ring (annulus) at height y around venue (x, z). */
export function flatRing(x: number, z: number, inner: number, outer: number, y: number, segments = 24): THREE.BufferGeometry {
  const r = new THREE.RingGeometry(inner, outer, segments);
  r.rotateX(-Math.PI / 2);
  const geo = r.toNonIndexed();
  r.dispose();
  geo.deleteAttribute("uv");
  geo.translate(x, y, z);
  return geo;
}

/** A flat disc at height y around venue (x, z). */
export function flatDisc(x: number, z: number, radius: number, y: number, segments = 24): THREE.BufferGeometry {
  const c = new THREE.CircleGeometry(radius, segments);
  c.rotateX(-Math.PI / 2);
  const geo = c.toNonIndexed();
  c.dispose();
  geo.deleteAttribute("uv");
  geo.translate(x, y, z);
  return geo;
}

export interface BatchOptions {
  castShadow?: boolean;
  receiveShadow?: boolean;
  /** Keep `uv` (for textured materials); otherwise it is dropped. */
  uv?: boolean;
  renderOrder?: number;
  name?: string;
}

/**
 * Merges static pieces into one mesh per material. Pieces are added with `add(material, geo)`;
 * `build()` merges them, adds the meshes to `group` and returns them.
 */
export class Batcher {
  private readonly entries = new Map<THREE.Material, { geos: THREE.BufferGeometry[]; opts: BatchOptions }>();
  private readonly order: THREE.Material[] = [];

  define(material: THREE.Material, opts: BatchOptions): void {
    if (!this.entries.has(material)) {
      this.entries.set(material, { geos: [], opts });
      this.order.push(material);
    } else (this.entries.get(material) as { opts: BatchOptions }).opts = opts;
  }

  add(material: THREE.Material, geo: THREE.BufferGeometry | TriangleSink | null): void {
    if (!geo) return;
    const g = geo instanceof TriangleSink ? (geo.empty ? null : geo.geometry()) : geo;
    if (!g) return;
    let e = this.entries.get(material);
    if (!e) {
      e = { geos: [], opts: {} };
      this.entries.set(material, e);
      this.order.push(material);
    }
    e.geos.push(g);
  }

  /** Every material defined or added so far (in order). */
  materials(): readonly THREE.Material[] {
    return this.order;
  }

  build(group: THREE.Group): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const material of this.order) {
      const e = this.entries.get(material);
      if (!e || e.geos.length === 0) continue;
      for (const g of e.geos) {
        if (!e.opts.uv && g.getAttribute("uv")) g.deleteAttribute("uv");
        if (e.opts.uv && !g.getAttribute("uv")) worldUv(g, 1);
      }
      const merged = e.geos.length === 1 ? (e.geos[0] as THREE.BufferGeometry) : mergeGeometries(e.geos, false);
      if (e.geos.length > 1) for (const g of e.geos) g.dispose();
      e.geos = [];
      if (!merged) continue;
      merged.computeBoundingBox();
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = e.opts.castShadow ?? false;
      mesh.receiveShadow = e.opts.receiveShadow ?? false;
      mesh.renderOrder = e.opts.renderOrder ?? 0;
      mesh.matrixAutoUpdate = false;
      if (e.opts.name) mesh.name = e.opts.name;
      group.add(mesh);
      out.push(mesh);
    }
    return out;
  }
}

/** Axis-aligned bounds that grow with points. */
export class Bounds2 {
  minX = Infinity;
  minY = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;

  add(p: Point | Pt): void {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (p.x < this.minX) this.minX = p.x;
    if (p.y < this.minY) this.minY = p.y;
    if (p.x > this.maxX) this.maxX = p.x;
    if (p.y > this.maxY) this.maxY = p.y;
  }

  addAll(ps: readonly (Point | Pt)[]): void {
    for (const p of ps) this.add(p);
  }

  get empty(): boolean {
    return !Number.isFinite(this.minX);
  }

  value(fallback = { minX: 0, minY: 0, maxX: 100, maxY: 100 }): { minX: number; minY: number; maxX: number; maxY: number } {
    return this.empty ? { ...fallback } : { minX: this.minX, minY: this.minY, maxX: this.maxX, maxY: this.maxY };
  }
}
