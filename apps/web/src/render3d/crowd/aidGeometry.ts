/**
 * Mobility aids drawn with the people (D-083 R8): a wheelchair and a pram, low-poly and made in
 * code, centred on the person's position and facing +z like the figure. Each is one instanced mesh
 * (crowd.ts), placed with the same matrix as its person.
 *
 * Both fit inside the engine's body disc of their person kind (run.ts KIND_RADIUS) along each
 * axis: the wheelchair within 0.4 m (wheelchair users), the pram and its pusher within about
 * 0.3 m (reduced mobility). The figure is moved to fit them (shaders.ts): seated SEAT_DROP lower
 * and back against the backrest, or PRAM_PUSHER_BACK behind the pram's handle.
 */

import * as THREE from "three";
import { GeoBuilder, type Rgb, linear } from "./geometryKit.ts";

/** How far a seated figure drops onto the wheelchair's seat (metres; the hip goes from 0.9 to 0.5). */
export const SEAT_DROP = 0.4;
/** How far back a seated figure sits from the person's position (metres). */
export const SEAT_BACK = 0.16;
/** How far a person pushing a pram stands behind their position (metres). */
export const PRAM_PUSHER_BACK = 0.18;

const FRAME = linear(0x5b6470);
const TYRE = linear(0x1b1c1f);
const SEAT = linear(0x23262c);
const CHROME = linear(0xa7adb4);

function part(b: GeoBuilder, g: THREE.BufferGeometry, color: Rgb, x: number, y: number, z: number, rotX = 0, rotZ = 0): void {
  if (rotX) g.rotateX(rotX);
  if (rotZ) g.rotateZ(rotZ);
  g.translate(x, y, z);
  if (g.getAttribute("uv")) g.deleteAttribute("uv");
  b.add(g, color, {});
}

/** A manual wheelchair: big rear wheels, seat, backrest with push handles, casters and a footrest. */
export function buildWheelchairGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder({});
  const R = 0.27;
  const wz = -0.1;
  for (const sx of [1, -1]) {
    // Rear wheel (axis along x), its hub, the hand rim.
    part(b, new THREE.CylinderGeometry(R, R, 0.035, 14, 1), TYRE, sx * 0.29, R, wz, 0, Math.PI / 2);
    part(b, new THREE.CylinderGeometry(0.05, 0.05, 0.05, 6, 1), CHROME, sx * 0.29, R, wz, 0, Math.PI / 2);
    const rim = new THREE.TorusGeometry(R - 0.03, 0.008, 3, 14);
    rim.rotateY(Math.PI / 2);
    part(b, rim, CHROME, sx * 0.31, R, wz);
    // Side frame: a bar along the seat and down to the caster.
    part(b, new THREE.BoxGeometry(0.025, 0.025, 0.5), FRAME, sx * 0.22, 0.46, 0.0);
    part(b, new THREE.BoxGeometry(0.025, 0.4, 0.025), FRAME, sx * 0.22, 0.27, 0.24);
    // Caster.
    part(b, new THREE.CylinderGeometry(0.06, 0.06, 0.03, 8, 1), TYRE, sx * 0.2, 0.06, 0.27, 0, Math.PI / 2);
    // Backrest post with a push handle.
    part(b, new THREE.BoxGeometry(0.025, 0.55, 0.025), FRAME, sx * 0.21, 0.7, -0.33);
    part(b, new THREE.BoxGeometry(0.03, 0.03, 0.08), SEAT, sx * 0.21, 0.97, -0.34);
  }
  part(b, new THREE.BoxGeometry(0.44, 0.05, 0.42), SEAT, 0, 0.47, -0.09);
  part(b, new THREE.BoxGeometry(0.42, 0.4, 0.03), SEAT, 0, 0.72, -0.32);
  part(b, new THREE.BoxGeometry(0.34, 0.025, 0.12), FRAME, 0, 0.06, 0.31);
  return b.build();
}

const PRAM_BODY = linear(0x2f3a4a);
const PRAM_HOOD = linear(0x3f4f63);

/** A compact pram: a basket with a hood, four small wheels, and a handle bar towards the pusher. */
export function buildPramGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder({});
  for (const sx of [1, -1]) {
    for (const z of [0.13, 0.28]) part(b, new THREE.CylinderGeometry(0.065, 0.065, 0.025, 8, 1), TYRE, sx * 0.15, 0.065, z, 0, Math.PI / 2);
    // Frame from the handle down to the rear axle, and along the bottom.
    const bar = new THREE.BoxGeometry(0.02, 0.84, 0.02);
    part(b, bar, CHROME, sx * 0.15, 0.47, 0.135, -0.03);
    part(b, new THREE.BoxGeometry(0.02, 0.02, 0.18), CHROME, sx * 0.15, 0.12, 0.21);
  }
  part(b, new THREE.BoxGeometry(0.34, 0.025, 0.025), PRAM_BODY, 0, 0.88, 0.13);
  part(b, new THREE.BoxGeometry(0.32, 0.26, 0.19), PRAM_BODY, 0, 0.52, 0.215);
  // Hood: a half cylinder over the back half of the basket (axis across the pram).
  const hood = new THREE.CylinderGeometry(0.11, 0.11, 0.32, 8, 1, false, 0, Math.PI);
  hood.rotateZ(Math.PI / 2);
  hood.rotateX(-Math.PI / 2);
  part(b, hood, PRAM_HOOD, 0, 0.65, 0.17);
  return b.build();
}

/** Material for the aids: vertex colours, matte. */
export function aidMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.2 });
}
