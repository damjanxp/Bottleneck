/**
 * Trees and bushes (D-079 polish): three low-poly species (round deciduous, tall poplar, conifer),
 * each one instanced mesh (trunk and crown in one vertex-coloured template) with per-instance
 * scale, turn and colour. Placed on open ground (grass) only: never on roads, car parks, walkable
 * floors, lanes, destinations or inside buildings; denser along the built edges and around car
 * parks, sparse further out. Bushes line the outer edges of the walkable floors and car parks.
 */

import * as THREE from "three";
import type { Pt } from "../map/geometry.ts";
import { LAYER } from "../map/style.ts";
import { mix, rand01 } from "./hash.ts";
import { ColorSink, instanced, propMaterial, type Placement } from "./props.ts";
import type { SiteMap } from "./site.ts";

export type TreeSpecies = "deciduous" | "poplar" | "conifer";
export const TREE_SPECIES: readonly TreeSpecies[] = ["deciduous", "poplar", "conifer"];

export interface TreePlan {
  x: number;
  y: number;
  species: TreeSpecies;
  scale: number;
  yaw: number;
  /** Colour variation 0…1. */
  hue: number;
}

export interface BushPlan {
  x: number;
  y: number;
  scale: number;
  yaw: number;
  hue: number;
}

export interface NaturePlan {
  trees: TreePlan[];
  bushes: BushPlan[];
}

const MAX_TREES = 2600;
const MAX_BUSHES = 2400;
/** How far beyond the venue trees grow (metres). */
const TREE_MARGIN = 45;

/** Plans trees and bushes for the venue (deterministic: same venue → same plan). */
export function planNature(site: SiteMap, bounds: { minX: number; minY: number; maxX: number; maxY: number }, seed: number): NaturePlan {
  const minX = bounds.minX - TREE_MARGIN;
  const minY = bounds.minY - TREE_MARGIN;
  const maxX = bounds.maxX + TREE_MARGIN;
  const maxY = bounds.maxY + TREE_MARGIN;
  const area = (maxX - minX) * (maxY - minY);
  // About one candidate per 40 m²; coarser on very large maps.
  const step = Math.max(6.5, Math.sqrt(area / 16000));
  const trees: TreePlan[] = [];
  const gx0 = Math.floor(minX / step);
  const gy0 = Math.floor(minY / step);
  const gx1 = Math.ceil(maxX / step);
  const gy1 = Math.ceil(maxY / step);
  for (let gy = gy0; gy <= gy1 && trees.length < MAX_TREES; gy++) {
    for (let gx = gx0; gx <= gx1 && trees.length < MAX_TREES; gx++) {
      const r = (k: number) => rand01(seed, gx, gy, k);
      const p: Pt = { x: (gx + 0.15 + 0.7 * r(1)) * step, y: (gy + 0.15 + 0.7 * r(2)) * step };
      if (r(3) >= 0.7) continue; // the densest band keeps 70 %
      const d = site.builtDistance(p, 40);
      // Lining the edges (3–18 m out), thinning to a scatter further away.
      const want = d < 3 ? 0 : d < 16 ? 0.7 : d < 32 ? 0.3 : 0.06;
      if (r(3) >= want) continue;
      if (!site.isGrass(p, 2.2)) continue;
      const s = r(4);
      const species: TreeSpecies = s < 0.55 ? "deciduous" : s < 0.78 ? "poplar" : "conifer";
      trees.push({ x: p.x, y: p.y, species, scale: 0.75 + 0.6 * r(5), yaw: r(6) * Math.PI * 2, hue: r(7) });
    }
  }

  // Bushes: just outside the outer edge of each walkable floor and car park, with gaps.
  const bushes: BushPlan[] = [];
  const edgeRings: Pt[][] = [...site.walk.items.map((a) => a.poly.outer), ...site.lots.items.map((a) => a.poly.outer)];
  edgeRings.forEach((ring, ri) => {
    if (ring.length < 3) return;
    let a2 = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a2 += (ring[j] as Pt).x * (ring[i] as Pt).y - (ring[i] as Pt).x * (ring[j] as Pt).y;
    const s = Math.sign(a2) || 1;
    for (let i = 0; i < ring.length && bushes.length < MAX_BUSHES; i++) {
      const a = ring[i] as Pt;
      const b = ring[(i + 1) % ring.length] as Pt;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 2) continue;
      // Outward normal of a ring with signed area s (y-down picture): s · (dy, −dx) / len … away from the inside.
      const o = { x: (s * (b.y - a.y)) / len, y: (-s * (b.x - a.x)) / len };
      const count = Math.floor(len / 3.2);
      for (let k = 0; k < count && bushes.length < MAX_BUSHES; k++) {
        const r = (q: number) => rand01(seed + 7, ri, i, k * 8 + q);
        // Clumps: skip runs to leave gaps.
        if (rand01(seed + 8, ri, i, Math.floor(k / 3)) < 0.35) continue;
        const t = (k + 0.5 + (r(1) - 0.5) * 0.5) / count;
        const out = 1.4 + r(2) * 0.8;
        const p = { x: a.x + (b.x - a.x) * t + o.x * out, y: a.y + (b.y - a.y) * t + o.y * out };
        if (!site.isGrass(p, 0.9)) continue;
        bushes.push({ x: p.x, y: p.y, scale: 0.7 + 0.6 * r(3), yaw: r(4) * Math.PI * 2, hue: r(5) });
      }
    }
  });
  return { trees, bushes };
}

/** The template for one species: trunk and crown (flat-shaded, vertex-coloured), base at y = 0. */
export function treeTemplate(species: TreeSpecies): THREE.BufferGeometry {
  const s = new ColorSink();
  const bark = 0x6b4f3a;
  if (species === "deciduous") {
    s.cylinder(0.2, 0.14, 2.4, 0, 0, 0, bark, 6);
    const crown = (r: number, x: number, y: number, z: number, c: number) => {
      const g = new THREE.IcosahedronGeometry(r, 0);
      g.translate(x, y, z);
      s.add(g, c);
    };
    crown(2.1, 0, 3.8, 0, 0x5d8a3f);
    crown(1.4, 0.9, 4.6, 0.5, 0x6c9946);
    crown(1.3, -0.8, 4.4, -0.6, 0x527d38);
  } else if (species === "poplar") {
    s.cylinder(0.17, 0.12, 2.0, 0, 0, 0, bark, 6);
    const g = new THREE.IcosahedronGeometry(1.3, 0);
    g.scale(1, 2.6, 1);
    g.translate(0, 4.8, 0);
    s.add(g, 0x6a9a48);
  } else {
    s.cylinder(0.18, 0.12, 1.4, 0, 0, 0, bark, 6);
    const tiers: [number, number, number][] = [
      [2.2, 2.6, 1.0],
      [1.7, 2.4, 2.6],
      [1.15, 2.2, 4.1],
    ];
    for (const [r, h, y] of tiers) {
      const g = new THREE.ConeGeometry(r, h, 7, 1);
      g.translate(0, y + h / 2, 0);
      s.add(g, 0x3f6b3a);
    }
  }
  return s.geometry();
}

function bushTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  const a = new THREE.IcosahedronGeometry(0.75, 0);
  a.scale(1.25, 0.8, 1);
  a.translate(0, 0.5, 0);
  s.add(a, 0x5b8a3c);
  const b = new THREE.IcosahedronGeometry(0.5, 0);
  b.translate(0.55, 0.45, 0.25);
  s.add(b, 0x6a9a45);
  return s.geometry();
}

/** Builds the instanced trees and bushes. */
export function buildNature(plan: NaturePlan, group: THREE.Group): { meshes: THREE.InstancedMesh[] } {
  const meshes: THREE.InstancedMesh[] = [];
  const mat = propMaterial({ roughness: 0.9, flatShading: true });
  const tint = (hue: number, k: number) => {
    // Greens vary in lightness and a little towards yellow.
    const c = new THREE.Color(1, 1, 1);
    const l = 0.82 + 0.3 * hue;
    const y = ((mix(Math.floor(hue * 1e6), k) % 1000) / 1000) * 0.12;
    return c.setRGB(l * (1 + y), l, l * (1 - y));
  };
  for (const sp of TREE_SPECIES) {
    const items: Placement[] = plan.trees
      .filter((t) => t.species === sp)
      .map((t, i) => ({ x: t.x, y: t.y, base: LAYER.ground + 0.02, yaw: t.yaw, scale: t.scale, scaleY: 0.9 + 0.25 * ((i * 0.618) % 1), tint: tint(t.hue, i) }));
    const mesh = instanced(treeTemplate(sp), mat, items, `trees-${sp}`, true);
    if (mesh) {
      group.add(mesh);
      meshes.push(mesh);
    }
  }
  const bushes = instanced(
    bushTemplate(),
    mat,
    plan.bushes.map((b, i) => ({ x: b.x, y: b.y, base: LAYER.ground, yaw: b.yaw, scale: b.scale, tint: tint(b.hue, i + 1) })),
    "bushes",
    true,
  );
  if (bushes) {
    group.add(bushes);
    meshes.push(bushes);
  }
  if (meshes.length === 0) mat.dispose();
  return { meshes };
}
