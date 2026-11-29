/**
 * A stylised low-poly person, ~1.75 m tall, standing on the origin and facing +z. Legs and arms are
 * tagged so the vertex shader can swing them (walkShader.ts). The shirt, arms and (darker) trousers
 * take the per-instance state colour; head and hair keep their own colours.
 */

import * as THREE from "three";
import { MeshBuilder, linear } from "./meshBuilder.ts";

export const PERSON_HEIGHT = 1.75;
/** Part ids in aTag.y. */
export const PersonPart = { Static: 0, LeftLeg: 1, RightLeg: 2, LeftArm: 3, RightArm: 4 } as const;
/** Pivot heights of the limbs (metres), shared with the shader. */
export const HIP_Y = 0.86;
export const SHOULDER_Y = 1.42;

const WHITE = [1, 1, 1] as const;
const TROUSERS = [0.42, 0.42, 0.46] as const;
const SLEEVE = [0.86, 0.86, 0.86] as const;
const SHOE = linear(0x2a2a2e);

export function buildPersonGeometry(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  // Legs (trousers: the state colour, darker), slightly tapered toward the ankle.
  for (const [side, part] of [
    [-1, PersonPart.LeftLeg],
    [1, PersonPart.RightLeg],
  ] as const) {
    b.box(0.15, HIP_Y - 0.06, 0.19, side * 0.095, 0.06 + (HIP_Y - 0.06) / 2, 0, TROUSERS, 1, part, 1.25, 1.1);
    b.box(0.15, 0.06, 0.27, side * 0.095, 0.03, 0.04, SHOE, 0, part);
  }
  // Torso: wider at the shoulders than at the hips.
  b.box(0.36, 0.6, 0.22, 0, HIP_Y + 0.29, 0, WHITE, 1, PersonPart.Static, 1.22, 1.1);
  // Arms hang from the shoulders.
  for (const [side, part] of [
    [-1, PersonPart.LeftArm],
    [1, PersonPart.RightArm],
  ] as const) {
    b.box(0.1, 0.62, 0.12, side * 0.275, SHOULDER_Y - 0.31, 0, SLEEVE, 1, part, 1.15, 1.1);
  }
  // Head and hair.
  const head = new THREE.IcosahedronGeometry(0.125, 0);
  head.scale(0.95, 1.08, 1);
  head.translate(0, 1.6, 0.01);
  b.add(head, linear(0xd9a47e), 0, PersonPart.Static);
  b.box(0.23, 0.07, 0.24, 0, 1.715, -0.015, linear(0x3b2a20), 0, PersonPart.Static, 0.8, 0.8);
  return b.build();
}
