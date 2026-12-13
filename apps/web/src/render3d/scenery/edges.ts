/**
 * Glowing edge lines on buildings for the flow look (D-083 R8), like the landing page's blocks:
 * the outline at the foot and at the top of every building, small building and wall, and the
 * vertical edges at its corners; cyan, halls violet. One LineSegments draw call for the venue.
 */

import * as THREE from "three";
import type { Obstacle } from "@bottleneck/schema";
import { LAYER, obstacleHeight, obstacleKind } from "../map/style.ts";
import { FLOW } from "../look.ts";
import { isHall } from "./buildings.ts";

/** Corners turning more than this (radians) get a vertical edge. */
const CORNER_TURN = 0.35;
/** Brightness of the lines (above 1 they bloom). */
const EDGE_GLOW = 1.6;

/** The edge lines of the venue's buildings and walls, or null when there are none. */
export function buildEdgeLines(obstacles: readonly Obstacle[], strength = 1): THREE.LineSegments | null {
  const pos: number[] = [];
  const col: number[] = [];
  const cyan = new THREE.Color(FLOW.accent).multiplyScalar(EDGE_GLOW * strength);
  const violet = new THREE.Color(FLOW.violet).multiplyScalar(EDGE_GLOW * strength);
  const push = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, c: THREE.Color, k: number) => {
    pos.push(x0, y0, z0, x1, y1, z1);
    col.push(c.r * k, c.g * k, c.b * k, c.r * k, c.g * k, c.b * k);
  };
  for (const o of obstacles) {
    const kind = obstacleKind(o);
    if (kind !== "building" && kind !== "small" && kind !== "wall") continue;
    const ring = o.polygon.outer;
    if (ring.length < 2) continue;
    const top = obstacleHeight(o) + 0.01;
    const base = LAYER.floor + 0.01;
    const c = isHall(o) ? violet : cyan;
    // Walls are thin: only their top line, dimmer.
    const k = kind === "wall" ? 0.45 : 1;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i] as { x: number; y: number };
      const b = ring[(i + 1) % n] as { x: number; y: number };
      push(a.x, top, a.y, b.x, top, b.y, c, k);
      if (kind !== "wall") push(a.x, base, a.y, b.x, base, b.y, c, 0.45);
      if (kind === "wall") continue;
      const p = ring[(i + n - 1) % n] as { x: number; y: number };
      const t1 = Math.atan2(a.y - p.y, a.x - p.x);
      const t2 = Math.atan2(b.y - a.y, b.x - a.x);
      let turn = Math.abs(t2 - t1);
      if (turn > Math.PI) turn = 2 * Math.PI - turn;
      if (turn > CORNER_TURN) push(a.x, base, a.y, a.x, top, a.y, c, 0.7);
    }
  }
  if (pos.length === 0) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  const m = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, toneMapped: false, depthWrite: false });
  const lines = new THREE.LineSegments(g, m);
  lines.name = "flow-edges";
  lines.renderOrder = 1;
  lines.matrixAutoUpdate = false;
  return lines;
}
