/**
 * Small toolkit for the crowd's code-made models (no files are loaded):
 *
 * - `loft`: a smooth closed shape through horizontal elliptical rings (limbs, torso, head, shoes,
 *   hair), with optional end caps; normals are smooth within the part;
 * - `TriList`: loose triangles for flat-shaded parts (car panels);
 * - `GeoBuilder`: merges parts into one indexed geometry with `position`, `normal`, `color` and any
 *   number of extra per-vertex float attributes (part ids, material slots, pivots...).
 *
 * A part's geometry may carry a `shade` attribute (1 float per vertex): its colour is multiplied by
 * it (darker soles, belt lines, a darker lower body on cars).
 */

import * as THREE from "three";

export type Rgb = readonly [number, number, number];

/** sRGB hex → linear RGB (the shaders work in linear space). */
export function linear(hex: number): Rgb {
  const c = new THREE.Color().setHex(hex);
  return [c.r, c.g, c.b];
}

/** Triangles in a geometry. */
export function triangleCount(g: THREE.BufferGeometry): number {
  return g.index ? g.index.count / 3 : g.getAttribute("position").count / 3;
}

export interface LoftRing {
  y: number;
  rx: number;
  rz: number;
  cx?: number;
  cz?: number;
  /** Colour multiplier for the ring's vertices (default 1). */
  shade?: number;
}

export interface LoftOptions {
  /** Close the first ring with a fan; `dy` raises (or lowers) the fan's centre for a rounded end. */
  capStart?: { dy: number } | boolean;
  capEnd?: { dy: number } | boolean;
  /** Angle offset of the ring vertices (radians). */
  phase?: number;
}

/** A smooth shape through rings ordered by height (either direction); sides ≥ 3. */
export function loft(rings: readonly LoftRing[], sides: number, opts: LoftOptions = {}): THREE.BufferGeometry {
  const pos: number[] = [];
  const shade: number[] = [];
  const idx: number[] = [];
  const up = rings.length > 1 && (rings[rings.length - 1] as LoftRing).y > (rings[0] as LoftRing).y;
  const phase = opts.phase ?? 0;
  for (const r of rings) {
    for (let k = 0; k < sides; k++) {
      const a = phase + (k / sides) * Math.PI * 2;
      pos.push((r.cx ?? 0) + r.rx * Math.cos(a), r.y, (r.cz ?? 0) + r.rz * Math.sin(a));
      shade.push(r.shade ?? 1);
    }
  }
  for (let i = 0; i + 1 < rings.length; i++) {
    // Rings must run bottom → top for outward normals; swap the pair otherwise.
    const lo = up ? i : i + 1;
    const hi = up ? i + 1 : i;
    for (let k = 0; k < sides; k++) {
      const k1 = (k + 1) % sides;
      const a = lo * sides + k;
      const b = lo * sides + k1;
      const c = hi * sides + k1;
      const d = hi * sides + k;
      idx.push(a, c, b, a, d, c);
    }
  }
  const cap = (ringIndex: number, spec: { dy: number } | boolean | undefined, top: boolean): void => {
    if (!spec) return;
    const r = rings[ringIndex] as LoftRing;
    const dy = typeof spec === "object" ? spec.dy : 0;
    const centre = pos.length / 3;
    pos.push(r.cx ?? 0, r.y + dy, r.cz ?? 0);
    shade.push(r.shade ?? 1);
    for (let k = 0; k < sides; k++) {
      const a = ringIndex * sides + k;
      const b = ringIndex * sides + ((k + 1) % sides);
      if (top) idx.push(centre, b, a);
      else idx.push(centre, a, b);
    }
  };
  const last = rings.length - 1;
  cap(0, opts.capStart, !up);
  cap(last, opts.capEnd, up);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("shade", new THREE.Float32BufferAttribute(shade, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Loose triangles (flat shaded: every triangle gets its own vertices and face normal). */
export class TriList {
  private readonly pos: number[] = [];
  private readonly shade: number[] = [];

  get empty(): boolean {
    return this.pos.length === 0;
  }

  /** A triangle, counter-clockwise seen from its front. */
  tri(a: readonly number[], b: readonly number[], c: readonly number[], shade = 1): this {
    this.pos.push(a[0] as number, a[1] as number, a[2] as number, b[0] as number, b[1] as number, b[2] as number, c[0] as number, c[1] as number, c[2] as number);
    this.shade.push(shade, shade, shade);
    return this;
  }

  /** A quad a-b-c-d, counter-clockwise seen from its front. */
  quad(a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[], shade = 1): this {
    return this.tri(a, b, c, shade).tri(a, c, d, shade);
  }

  /** A convex polygon as a fan from its first point. */
  fan(points: readonly (readonly number[])[], shade = 1): this {
    for (let k = 1; k + 1 < points.length; k++) this.tri(points[0] as number[], points[k] as number[], points[k + 1] as number[], shade);
    return this;
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute("shade", new THREE.Float32BufferAttribute(this.shade, 1));
    g.computeVertexNormals();
    return g;
  }
}

/** Merges parts; each part's vertices get one colour and one value per extra attribute. */
export class GeoBuilder {
  private readonly pos: number[] = [];
  private readonly nrm: number[] = [];
  private readonly col: number[] = [];
  private readonly idx: number[] = [];
  private readonly extra: Record<string, { size: number; data: number[] }> = {};

  constructor(extra: Readonly<Record<string, number>>) {
    for (const [name, size] of Object.entries(extra)) this.extra[name] = { size, data: [] };
  }

  /** Adds a geometry (consumed: it is disposed). `values` has one array per extra attribute. */
  add(g: THREE.BufferGeometry, color: Rgb, values: Readonly<Record<string, readonly number[]>>): this {
    if (!g.getAttribute("normal")) g.computeVertexNormals();
    const p = g.getAttribute("position");
    const n = g.getAttribute("normal");
    const s = g.getAttribute("shade") as THREE.BufferAttribute | undefined;
    const base = this.pos.length / 3;
    for (let v = 0; v < p.count; v++) {
      this.pos.push(p.getX(v), p.getY(v), p.getZ(v));
      this.nrm.push(n.getX(v), n.getY(v), n.getZ(v));
      const k = s ? s.getX(v) : 1;
      this.col.push(color[0] * k, color[1] * k, color[2] * k);
      for (const [name, a] of Object.entries(this.extra)) {
        const val = values[name];
        for (let j = 0; j < a.size; j++) a.data.push(val?.[j] ?? 0);
      }
    }
    if (g.index) for (let i = 0; i < g.index.count; i++) this.idx.push(base + g.index.getX(i));
    else for (let i = 0; i < p.count; i++) this.idx.push(base + i);
    g.dispose();
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    for (const [name, a] of Object.entries(this.extra)) g.setAttribute(name, new THREE.Float32BufferAttribute(a.data, a.size));
    g.setIndex(this.idx);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}
