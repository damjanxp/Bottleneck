/**
 * A stylised low-poly car, CAR_BASE_LENGTH long, centred on the origin on the ground and facing +z.
 * Body and roof take the per-instance state colour; glass, wheels and lights keep their own. Lights
 * and the "diverted" roof sign are tagged for the vertex shader (walkShader.ts, CAR_SHADER).
 */

import * as THREE from "three";
import { MeshBuilder, linear } from "./meshBuilder.ts";

export const CAR_BASE_LENGTH = 4.5;
export const CAR_WIDTH = 1.78;
/** Part ids in aTag.y. */
export const CarPart = { Static: 0, Headlight: 1, BrakeLight: 2, DivertedSign: 3 } as const;

const WHITE = [1, 1, 1] as const;

export function buildCarGeometry(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  const L = CAR_BASE_LENGTH;
  const glass = linear(0x24303c);
  const tyre = linear(0x1c1c1f);
  // Lower body, a little narrower at the top (shoulder line), and a darker sill.
  b.box(CAR_WIDTH, 0.5, L, 0, 0.3 + 0.25, 0, WHITE, 1, CarPart.Static, 0.97, 0.97);
  b.box(CAR_WIDTH * 1.01, 0.12, L * 0.94, 0, 0.3, 0, [0.35, 0.35, 0.37], 1, CarPart.Static);
  // Cabin (glass), tapered, set back from the bonnet; a roof panel in the body colour on top.
  b.box(1.56, 0.46, 2.4, 0, 0.8 + 0.23, -0.25, glass, 0, CarPart.Static, 0.82, 0.74);
  b.box(1.3, 0.05, 1.8, 0, 1.285, -0.27, WHITE, 1, CarPart.Static);
  // Wheels.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const w = new THREE.CylinderGeometry(0.32, 0.32, 0.24, 8, 1);
      w.rotateZ(Math.PI / 2);
      w.translate(sx * (CAR_WIDTH / 2 - 0.1), 0.32, sz * (L / 2 - 0.85));
      b.add(w, tyre, 0, CarPart.Static);
    }
  }
  // Head lights (front, +z) and brake lights (rear).
  for (const sx of [-1, 1]) {
    b.box(0.34, 0.12, 0.05, sx * 0.6, 0.66, L / 2 + 0.005, linear(0xfff2cc), 0, CarPart.Headlight);
    b.box(0.34, 0.12, 0.05, sx * 0.6, 0.68, -L / 2 - 0.005, linear(0x6b0d0d), 0, CarPart.BrakeLight);
  }
  // "Diverted" roof sign: a white board with a dark band, collapsed unless the car is diverted.
  b.box(0.95, 0.16, 0.42, 0, 1.39, -0.27, WHITE, 0, CarPart.DivertedSign);
  b.box(0.97, 0.06, 0.44, 0, 1.39, -0.27, linear(0x1e1e22), 0, CarPart.DivertedSign);
  return b.build();
}
