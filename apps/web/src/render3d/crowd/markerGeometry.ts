/**
 * Flat ground markers under people, the same shape language as the 2D view (palette.ts STATE_STYLES):
 * a square outline under people queuing, a diamond under people in service, a cross under people
 * turned away. Walking people have none. So states differ by more than colour.
 */

import * as THREE from "three";

/** Height of the markers above the ground (above the floor, below the density overlay). */
export const MARKER_Y = 0.045;

/** Axis-aligned rectangles [x0, z0, x1, z1] in the x–z plane, facing up. */
function rects(list: readonly (readonly [number, number, number, number])[]): THREE.BufferGeometry {
  const pos: number[] = [];
  for (const [x0, z0, x1, z1] of list) {
    // Counter-clockwise seen from above (+y): normal up.
    pos.push(x0, 0, z0, x0, 0, z1, x1, 0, z1, x0, 0, z0, x1, 0, z1, x1, 0, z0);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

function outline(half: number, line: number): THREE.BufferGeometry {
  const a = half;
  const b = half - line;
  return rects([
    [-a, -a, a, -b],
    [-a, b, a, a],
    [-a, -b, -b, b],
    [b, -b, a, b],
  ]);
}

export function buildSquareMarker(): THREE.BufferGeometry {
  return outline(0.4, 0.08);
}

export function buildDiamondMarker(): THREE.BufferGeometry {
  return outline(0.38, 0.09).rotateY(Math.PI / 4);
}

export function buildCrossMarker(): THREE.BufferGeometry {
  const g = rects([
    [-0.45, -0.05, 0.45, 0.05],
    [-0.05, -0.45, 0.05, -0.05],
    [-0.05, 0.05, 0.05, 0.45],
  ]);
  return g.rotateY(Math.PI / 4);
}
