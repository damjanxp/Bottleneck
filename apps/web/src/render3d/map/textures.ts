/**
 * Textures made in code (no files, no fetches; CSP D-009): the paving grid of the walkable floor.
 * A DataTexture works without a DOM, so it is also built in the Node tests.
 */

import * as THREE from "three";

const SIZE = 64;

/** One floor tile (GRID_METRES square, repeated): the floor colour with a thin joint line on two edges. */
export function floorGridTexture(floor: number, line: number): THREE.DataTexture {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const fr = (floor >> 16) & 255;
  const fg = (floor >> 8) & 255;
  const fb = floor & 255;
  const lr = (line >> 16) & 255;
  const lg = (line >> 8) & 255;
  const lb = line & 255;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const k = 4 * (y * SIZE + x);
      // Joints 1 px wide at the tile edge (two edges, so neighbouring tiles share one line),
      // and a faint half-tile joint for a paving feel.
      const joint = x === 0 || y === 0;
      const half = x === SIZE / 2 || y === SIZE / 2;
      const t = joint ? 1 : half ? 0.35 : 0;
      data[k] = Math.round(fr + (lr - fr) * t);
      data[k + 1] = Math.round(fg + (lg - fg) * t);
      data[k + 2] = Math.round(fb + (lb - fb) * t);
      data[k + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
