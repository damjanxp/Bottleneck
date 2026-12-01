/**
 * Building blocks for scenery props (D-079 polish): a sink of coloured, flat-shaded triangles
 * (position + normal + color, so props of many colours merge into one draw call), templates for
 * instancing, and the shared prop materials. Pure three.js (no DOM).
 */

import * as THREE from "three";
import type { Pt } from "../map/geometry.ts";

const tmpColor = new THREE.Color();

/** Coloured, non-indexed triangles. Colours are given as sRGB hex and stored linear (three.js colour management). */
export class ColorSink {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly colors: number[] = [];

  get empty(): boolean {
    return this.positions.length === 0;
  }

  /** Appends a geometry (indexed or not) with one colour, transformed by `m` (optional). */
  add(geo: THREE.BufferGeometry, color: number | THREE.Color, m?: THREE.Matrix4): this {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (m) g.applyMatrix4(m);
    if (!g.getAttribute("normal")) g.computeVertexNormals();
    const p = g.getAttribute("position");
    const n = g.getAttribute("normal");
    const c = typeof color === "number" ? tmpColor.setHex(color) : color;
    for (let i = 0; i < p.count; i++) {
      this.positions.push(p.getX(i), p.getY(i), p.getZ(i));
      this.normals.push(n.getX(i), n.getY(i), n.getZ(i));
      this.colors.push(c.r, c.g, c.b);
    }
    if (g !== geo) g.dispose();
    geo.dispose();
    return this;
  }

  /** A box w × h × d standing on y at venue (x, z), local +x turned to `yaw` (map/geometry.ts yawOf), optionally pitched about local z. */
  box(w: number, h: number, d: number, x: number, y: number, z: number, yaw: number, color: number | THREE.Color, opts: { centre?: boolean } = {}): this {
    const g = new THREE.BoxGeometry(w, h, d);
    if (!opts.centre) g.translate(0, h / 2, 0);
    if (yaw !== 0) g.rotateY(yaw);
    g.translate(x, y, z);
    return this.add(g, color);
  }

  /** A box between two venue points at height y0 … y0 + h (a beam or wall piece), `depth` thick. */
  beam(a: Pt, b: Pt, y0: number, h: number, depth: number, color: number | THREE.Color): this {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-4) return this;
    return this.box(len, h, depth, (a.x + b.x) / 2, y0, (a.y + b.y) / 2, Math.atan2(-(b.y - a.y), b.x - a.x), color);
  }

  /** A vertical cylinder of radius r (top rt) from y0 to y0 + h at venue (x, z). */
  cylinder(r: number, rt: number, h: number, x: number, y0: number, z: number, color: number | THREE.Color, segments = 8): this {
    const g = new THREE.CylinderGeometry(rt, r, h, segments, 1);
    g.translate(x, y0 + h / 2, z);
    return this.add(g, color);
  }

  geometry(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3));
    geo.computeBoundingSphere();
    return geo;
  }
}

/** One placed copy of a template. */
export interface Placement {
  x: number;
  y: number;
  /** Height of the base (world y). */
  base: number;
  yaw: number;
  scale: number;
  /** Optional extra vertical stretch. */
  scaleY?: number;
  /** Optional tint (multiplies the template's colours). */
  tint?: THREE.Color;
}

/** An instanced mesh of a coloured template (one draw call for every copy). */
export function instanced(template: THREE.BufferGeometry, material: THREE.Material, items: readonly Placement[], name: string, castShadow = true): THREE.InstancedMesh | null {
  if (items.length === 0) {
    template.dispose();
    return null;
  }
  const mesh = new THREE.InstancedMesh(template, material, items.length);
  mesh.name = name;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const sc = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const white = new THREE.Color(1, 1, 1);
  const tinted = items.some((i) => i.tint);
  items.forEach((it, i) => {
    pos.set(it.x, it.base, it.y);
    q.setFromAxisAngle(up, it.yaw);
    sc.set(it.scale, it.scale * (it.scaleY ?? 1), it.scale);
    m.compose(pos, q, sc);
    mesh.setMatrixAt(i, m);
    if (tinted) mesh.setColorAt(i, it.tint ?? white);
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/** The lit material for every vertex-coloured prop. */
export function propMaterial(extra: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.05, ...extra });
}

/** Unlit, vertex-coloured material for lamp heads and stage lights: dim by day, bright (above 1, for bloom) at night. */
export function glowMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({ vertexColors: true, color: new THREE.Color(1, 1, 1) });
}

/** How bright glowing parts are at a night level 0…1 (multiplier on their colour). */
export function glowLevel(night: number): number {
  const n = Math.max(0, Math.min(1, night));
  return 0.62 + 1.9 * n;
}

/** sRGB hex → linear colour, scaled. */
export function col(hex: number, scale = 1): THREE.Color {
  return new THREE.Color(hex).multiplyScalar(scale);
}

/** Matrix for a template placed at venue (x, y), height `base`, turned to `yaw`. */
export function placeMatrix(x: number, base: number, y: number, yaw = 0, s = 1): THREE.Matrix4 {
  return new THREE.Matrix4().compose(new THREE.Vector3(x, base, y), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(s, s, s));
}
