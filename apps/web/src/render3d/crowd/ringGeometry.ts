/**
 * State markers on the ground under people and cars (the colours of render/palette.ts), each with
 * its own shape so states differ by more than colour:
 * - a ring under people walking (faint), queuing and inside;
 * - a double ring with a brighter fill under the person in service;
 * - a ring with a cross under people turned away;
 * - a rounded-rectangle outline under cars.
 * Every vertex has `aRingA`, its opacity: solid bands, a soft translucent fill, and a feathered
 * outer edge. Flat in the x–z plane, facing up.
 */

import * as THREE from "three";

/** Height of the markers above the floor (below the density overlay). */
export const MARKER_Y = 0.045;
/** Outer radius of a person's ring (metres at view scale 1). */
export const RING_RADIUS = 0.3;

const SEGMENTS = 24;
const FEATHER = 0.025;

class Flat {
  readonly pos: number[] = [];
  readonly alpha: number[] = [];
  readonly idx: number[] = [];

  vertex(x: number, z: number, a: number): number {
    this.pos.push(x, 0, z);
    this.alpha.push(a);
    return this.alpha.length - 1;
  }

  /** Triangle a-b-c, counter-clockwise seen from above (+y). */
  tri(a: number, b: number, c: number): void {
    // In x–z seen from +y, counter-clockwise means clockwise in (x, z): emit a, c, b.
    this.idx.push(a, c, b);
  }

  /** A band between two closed loops of the same length (inner, outer), each point with an alpha. */
  band(inner: readonly (readonly [number, number])[], ai: number, outer: readonly (readonly [number, number])[], ao: number): void {
    const n = inner.length;
    const i0 = this.alpha.length;
    for (const [x, z] of inner) this.vertex(x, z, ai);
    const o0 = this.alpha.length;
    for (const [x, z] of outer) this.vertex(x, z, ao);
    for (let k = 0; k < n; k++) {
      const k1 = (k + 1) % n;
      this.tri(i0 + k, o0 + k, o0 + k1);
      this.tri(i0 + k, o0 + k1, i0 + k1);
    }
  }

  /** A filled disc with alpha `centre` in the middle and `edge` at the loop. */
  disc(loop: readonly (readonly [number, number])[], centre: number, edge: number): void {
    const c = this.vertex(0, 0, centre);
    const e0 = this.alpha.length;
    for (const [x, z] of loop) this.vertex(x, z, edge);
    for (let k = 0; k < loop.length; k++) this.tri(c, e0 + k, e0 + ((k + 1) % loop.length));
  }

  /** A solid bar from (x0, z0) to (x1, z1), `w` wide. */
  bar(x0: number, z0: number, x1: number, z1: number, w: number): void {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const l = Math.sqrt(dx * dx + dz * dz);
    const nx = (-dz / l) * (w / 2);
    const nz = (dx / l) * (w / 2);
    const a = this.vertex(x0 + nx, z0 + nz, 1);
    const b = this.vertex(x1 + nx, z1 + nz, 1);
    const c = this.vertex(x1 - nx, z1 - nz, 1);
    const d = this.vertex(x0 - nx, z0 - nz, 1);
    // Both windings: the bar is visible whichever way it was given.
    this.idx.push(a, b, c, a, c, d, a, c, b, a, d, c);
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    const normals = new Float32Array(this.pos.length);
    for (let k = 1; k < normals.length; k += 3) normals[k] = 1;
    g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    g.setAttribute("aRingA", new THREE.Float32BufferAttribute(this.alpha, 1));
    g.setIndex(this.idx);
    return g;
  }
}

function circle(r: number): [number, number][] {
  const out: [number, number][] = [];
  for (let k = 0; k < SEGMENTS; k++) {
    const a = (k / SEGMENTS) * Math.PI * 2;
    out.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  return out;
}

/** A solid ring from r0 to r1 with feathered edges. */
function ring(f: Flat, r0: number, r1: number, inside = 0): void {
  f.band(circle(r0 - FEATHER * 0.6), inside, circle(r0), 1);
  f.band(circle(r0), 1, circle(r1), 1);
  f.band(circle(r1), 1, circle(r1 + FEATHER), 0);
}

export function buildRingMarker(): THREE.BufferGeometry {
  const f = new Flat();
  const r = RING_RADIUS;
  f.disc(circle(r - 0.06 - FEATHER * 0.6), 0.1, 0.2);
  ring(f, r - 0.06, r, 0.2);
  return f.geometry();
}

export function buildServiceMarker(): THREE.BufferGeometry {
  const f = new Flat();
  const r = RING_RADIUS + 0.03;
  f.disc(circle(r - 0.14 - FEATHER * 0.6), 0.3, 0.4);
  ring(f, r - 0.14, r - 0.1, 0.4);
  ring(f, r - 0.05, r);
  return f.geometry();
}

export function buildCrossMarker(): THREE.BufferGeometry {
  const f = new Flat();
  const r = RING_RADIUS;
  ring(f, r - 0.05, r);
  const d = (r - 0.07) * Math.SQRT1_2;
  f.bar(-d, -d, d, d, 0.06);
  f.bar(-d, d, d, -d, 0.06);
  return f.geometry();
}

/** A rounded-rectangle outline around a car `length` long and `width` wide. */
export function buildCarOutline(length: number, width: number): THREE.BufferGeometry {
  const f = new Flat();
  const loop = (inset: number): [number, number][] => {
    const hx = width / 2 + 0.18 - inset;
    const hz = length / 2 + 0.22 - inset;
    const rr = Math.max(0.05, 0.45 - inset);
    const out: [number, number][] = [];
    const corners: [number, number, number][] = [
      [hx - rr, hz - rr, 0],
      [-(hx - rr), hz - rr, Math.PI / 2],
      [-(hx - rr), -(hz - rr), Math.PI],
      [hx - rr, -(hz - rr), (3 * Math.PI) / 2],
    ];
    for (const [cx, cz, a0] of corners) {
      for (let k = 0; k <= 4; k++) {
        const a = a0 + (k / 4) * (Math.PI / 2);
        out.push([cx + rr * Math.cos(a), cz + rr * Math.sin(a)]);
      }
    }
    return out;
  };
  const line = 0.09;
  f.disc(loop(line + FEATHER * 0.6), 0.06, 0.12);
  f.band(loop(line + FEATHER * 0.6), 0.12, loop(line), 1);
  f.band(loop(line), 1, loop(0), 1);
  f.band(loop(0), 1, loop(-FEATHER), 0);
  return f.geometry();
}
