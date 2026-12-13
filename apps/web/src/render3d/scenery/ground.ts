/**
 * The ground beyond and between the walkable floors (D-079 polish): a grid mesh with tiled grass
 * (world-space UVs, so tiling is stable) and large, soft patches of lighter and darker grass in
 * the vertex colours, fading to an even tone far from the venue (where the fog takes over).
 */

import * as THREE from "three";
import { hash3 } from "./hash.ts";
import { flowGridTexture, grassTexture } from "./textures.ts";

function lattice(seed: number, x: number, y: number): number {
  return hash3(seed, x, y) / 4294967296;
}

/** Smooth value noise in world metres with cells of `cell` metres (not periodic). */
export function worldNoise(seed: number, x: number, y: number, cell: number): number {
  const fx = x / cell;
  const fy = y / cell;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const a = lattice(seed, x0, y0);
  const b = lattice(seed, x0 + 1, y0);
  const c = lattice(seed, x0, y0 + 1);
  const d = lattice(seed, x0 + 1, y0 + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/**
 * The ground. `flow` (the night look, D-083 R8): near black with a faint 5 m grid, fading darker
 * far from the venue, instead of grass.
 */
export function buildGround(box: { minX: number; minY: number; maxX: number; maxY: number }, margin: number, y: number, venue: { minX: number; minY: number; maxX: number; maxY: number }, flow = false): THREE.Mesh {
  const x0 = box.minX - margin;
  const z0 = box.minY - margin;
  const w = box.maxX - box.minX + 2 * margin;
  const d = box.maxY - box.minY + 2 * margin;
  const seg = Math.min(96, Math.max(40, Math.round(Math.max(w, d) / 16)));
  const geo = new THREE.PlaneGeometry(w, d, seg, seg);
  geo.rotateX(-Math.PI / 2);
  geo.translate(x0 + w / 2, y, z0 + d / 2);
  const pos = geo.getAttribute("position");
  const uv = geo.getAttribute("uv");
  const colors = new Float32Array(pos.count * 3);
  const cx = (venue.minX + venue.maxX) / 2;
  const cz = (venue.minY + venue.maxY) / 2;
  const reach = Math.max(venue.maxX - venue.minX, venue.maxY - venue.minY) / 2 + 120;
  const tint = new THREE.Color();
  const dry = new THREE.Color(1.08, 1.04, 0.86);
  const lush = new THREE.Color(0.86, 0.96, 0.84);
  const far = new THREE.Color(0.93, 0.97, 0.9);
  for (let i = 0; i < pos.count; i++) {
    const px = pos.getX(i);
    const pz = pos.getZ(i);
    uv.setXY(i, px, pz);
    const dist = Math.hypot(px - cx, pz - cz);
    const fade = Math.max(0, Math.min(1, (dist - reach) / 300));
    if (flow) {
      tint.setScalar(1 - 0.6 * fade);
    } else {
      const n = 0.65 * worldNoise(91, px, pz, 70) + 0.35 * worldNoise(92, px, pz, 23);
      tint.copy(lush).lerp(dry, Math.max(0, Math.min(1, (n - 0.25) * 1.6)));
      tint.lerp(far, fade);
    }
    colors[3 * i] = tint.r;
    colors[3 * i + 1] = tint.g;
    colors[3 * i + 2] = tint.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.MeshStandardMaterial({ map: flow ? flowGridTexture() : grassTexture(), vertexColors: true, roughness: flow ? 0.85 : 1, metalness: 0 });
  // The grid stays faintly visible in the dark (as on the landing page).
  if (flow) {
    mat.emissive.setHex(0xffffff);
    mat.emissiveIntensity = 1.1;
    mat.emissiveMap = mat.map;
  }
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ground";
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}
