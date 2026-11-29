/**
 * Builds flat-shaded low-poly geometry from simple parts (boxes, tapered boxes, icosahedra,
 * cylinders). Every vertex carries a colour and a tag (vec2): tag.x is how much the per-instance
 * colour tints the vertex (1 = takes the state colour, 0 = keeps its own colour), tag.y is a part
 * id the vertex shader uses (limbs that swing, lights that glow).
 */

import * as THREE from "three";

export type Rgb = readonly [number, number, number];

/** sRGB hex → linear RGB (the shader works in linear space). */
export function linear(hex: number): Rgb {
  const c = new THREE.Color().setHex(hex);
  return [c.r, c.g, c.b];
}

export class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly col: number[] = [];
  private readonly tag: number[] = [];

  /** Adds a geometry (consumed: it is disposed) with one colour, tint and part id for all its vertices. */
  add(g: THREE.BufferGeometry, color: Rgb, tint: number, part: number): this {
    const flat = g.index ? g.toNonIndexed() : g;
    const p = flat.getAttribute("position");
    for (let v = 0; v < p.count; v++) {
      this.pos.push(p.getX(v), p.getY(v), p.getZ(v));
      this.col.push(color[0], color[1], color[2]);
      this.tag.push(tint, part);
    }
    if (flat !== g) flat.dispose();
    g.dispose();
    return this;
  }

  /** An axis-aligned box centred at (x, y, z); `taper` scales the top face's width and depth. */
  box(w: number, h: number, d: number, x: number, y: number, z: number, color: Rgb, tint: number, part: number, taper = 1, taperDepth = taper): this {
    const g = new THREE.BoxGeometry(w, h, d);
    if (taper !== 1 || taperDepth !== 1) {
      const p = g.getAttribute("position");
      for (let v = 0; v < p.count; v++) {
        if (p.getY(v) > 0) {
          p.setX(v, p.getX(v) * taper);
          p.setZ(v, p.getZ(v) * taperDepth);
        }
      }
    }
    g.translate(x, y, z);
    return this.add(g, color, tint, part);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute("aTag", new THREE.Float32BufferAttribute(this.tag, 2));
    g.computeVertexNormals(); // non-indexed: one normal per face, the faceted low-poly look
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** Triangles in a non-indexed geometry. */
export function triangleCount(g: THREE.BufferGeometry): number {
  return g.index ? g.index.count / 3 : g.getAttribute("position").count / 3;
}
