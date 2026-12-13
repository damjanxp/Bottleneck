/**
 * A person made in code: 1.75 m tall, standing on the origin, facing +z (their left is +x), with
 * realistic proportions (head about 1/7.5 of the height, shoulders wider than hips, neck, hands,
 * shoes) and rounded low-poly limbs.
 *
 * Every vertex carries `aPart` = (bone, material slot, variant group, 0):
 * - bone: which joint chain moves it (PersonBone); the vertex shader poses the figure (shaders.ts);
 * - slot: which per-person colour it takes (PersonSlot); slot 0 keeps the vertex colour;
 * - group: 0 = always drawn, otherwise a bit of the person's variant mask (PersonGroup): hair styles,
 *   cap, skirt, coat, backpack, shoulder bag, phone. Unused groups collapse in the vertex shader.
 * The vertex colour is a shading multiplier (darker soles, belt) for slotted parts.
 *
 * Two levels of detail with the same parts and attributes: "high" near the camera, "low" (fewer
 * sides and rings, no nose, straps or belt) for a far camera.
 */

import * as THREE from "three";
import { GeoBuilder, type LoftOptions, type LoftRing, type Rgb, linear, loft } from "./geometryKit.ts";

export const PERSON_HEIGHT = 1.75;

/** Joint chains (aPart.x). Left is +x. */
export const PersonBone = {
  Pelvis: 0,
  Chest: 1,
  Head: 2,
  ThighL: 3,
  ShinL: 4,
  ThighR: 5,
  ShinR: 6,
  UpperArmL: 7,
  ForearmL: 8,
  UpperArmR: 9,
  ForearmR: 10,
} as const;

/** Per-person colours (aPart.y). */
export const PersonSlot = { Fixed: 0, Skin: 1, Hair: 2, Top: 3, Bottom: 4, Legwear: 5, Shoes: 6, Bag: 7, Sleeve: 8 } as const;

/** Variant groups (aPart.z): bit `group` of the person's mask turns the part on. */
export const PersonGroup = { Always: 0, Hair: 1, HairLong: 2, Ponytail: 3, Cap: 4, Skirt: 5, Backpack: 6, ShoulderBag: 7, Phone: 8, Coat: 9, Cane: 10 } as const;
/**
 * How a figure is posed (D-083 R8), from the engine's PersonKind (and, for reduced mobility, a cane
 * or a pram per person): the per-instance aBeh.w value the vertex shader reads.
 */
export const PersonFigure = { Adult: 0, Child: 1, Older: 2, Cane: 3, Wheelchair: 4, Pram: 5 } as const;
/** Mask bits that are flags rather than parts. */
export const PersonFlag = { LongSleeves: 11 } as const;

/** Joint heights and offsets (metres), shared with the vertex shader. */
export const JOINT = {
  knee: 0.49,
  hip: 0.9,
  waist: 1.03,
  shoulder: 1.43,
  elbow: 1.14,
  neck: 1.5,
  headCentre: 1.635,
  hipX: 0.088,
  armX: 0.205,
} as const;

export type Detail = "high" | "low";

const WHITE: Rgb = [1, 1, 1];

/** A ring that only the high-detail model has. */
type Ring = LoftRing & { fine?: boolean };

export function buildPersonGeometry(detail: Detail = "high"): THREE.BufferGeometry {
  const hi = detail === "high";
  const b = new GeoBuilder({ aPart: 4 });
  const add = (g: THREE.BufferGeometry, bone: number, slot: number, group: number = PersonGroup.Always, color: Rgb = WHITE): void => {
    b.add(g, color, { aPart: [bone, slot, group, 0] });
  };
  /** A loft with fewer sides and without the fine rings at low detail. */
  const shape = (rings: readonly Ring[], sides: number, opts?: LoftOptions): THREE.BufferGeometry =>
    loft(
      hi ? rings : rings.filter((r) => !r.fine),
      hi ? sides : Math.max(3, Math.round(sides * 0.62)),
      opts,
    );
  const J = JOINT;

  // --- Legs: thigh and shin (legwear: trousers, tights or skin), shoes.
  for (const side of [1, -1] as const) {
    const thigh = side > 0 ? PersonBone.ThighL : PersonBone.ThighR;
    const shin = side > 0 ? PersonBone.ShinL : PersonBone.ShinR;
    const x = side * J.hipX;
    add(
      shape(
        [
          { y: 0.94, rx: 0.084, rz: 0.088, cx: x },
          { y: J.knee, rx: 0.053, rz: 0.056, cx: x * 0.94 },
        ],
        6,
      ),
      thigh,
      PersonSlot.Legwear,
    );
    add(
      shape(
        [
          { y: J.knee + 0.02, rx: 0.053, rz: 0.056, cx: x * 0.94 },
          { y: 0.36, rx: 0.05, rz: 0.058, cx: x * 0.93, cz: -0.008, fine: true },
          { y: 0.09, rx: 0.036, rz: 0.04, cx: x * 0.92, shade: 0.92 },
        ],
        6,
      ),
      shin,
      PersonSlot.Legwear,
    );
    add(
      shape(
        [
          { y: 0, rx: 0.05, rz: 0.128, cx: x * 0.92, cz: 0.04, shade: 0.55 },
          { y: 0.095, rx: 0.042, rz: 0.075, cx: x * 0.92, cz: 0.005 },
        ],
        6,
        { capStart: true, capEnd: { dy: 0.015 } },
      ),
      shin,
      PersonSlot.Shoes,
    );
  }

  // --- Pelvis (trousers or skirt colour) and a belt.
  add(
    shape(
      [
        { y: 0.8, rx: 0.1, rz: 0.08 },
        { y: 0.92, rx: 0.165, rz: 0.105 },
        { y: J.waist + 0.01, rx: 0.148, rz: 0.096 },
      ],
      8,
      { capStart: { dy: -0.01 } },
    ),
    PersonBone.Pelvis,
    PersonSlot.Bottom,
  );
  if (hi) {
    add(
      loft(
        [
          { y: 0.975, rx: 0.162, rz: 0.104 },
          { y: 1.015, rx: 0.154, rz: 0.1 },
        ],
        8,
      ),
      PersonBone.Pelvis,
      PersonSlot.Fixed,
      PersonGroup.Always,
      linear(0x2a2420),
    );
  }
  // Skirt (A-line, to the knee) and coat hem (a long top over the hips).
  add(
    shape(
      [
        { y: 1.0, rx: 0.158, rz: 0.104 },
        { y: 0.56, rx: 0.23, rz: 0.19, shade: 0.85 },
      ],
      8,
    ),
    PersonBone.Pelvis,
    PersonSlot.Bottom,
    PersonGroup.Skirt,
  );
  add(
    shape(
      [
        { y: 1.04, rx: 0.16, rz: 0.106 },
        { y: 0.7, rx: 0.192, rz: 0.142, shade: 0.88 },
      ],
      8,
    ),
    PersonBone.Pelvis,
    PersonSlot.Top,
    PersonGroup.Coat,
  );

  // --- Chest: waist, chest, shoulders; a neck.
  add(
    shape(
      [
        { y: 1.0, rx: 0.148, rz: 0.095 },
        { y: 1.27, rx: 0.175, rz: 0.114 },
        { y: 1.4, rx: 0.183, rz: 0.104, fine: true },
        { y: 1.465, rx: 0.12, rz: 0.08, shade: 1.06 },
      ],
      8,
      { capEnd: { dy: 0.012 } },
    ),
    PersonBone.Chest,
    PersonSlot.Top,
  );
  add(
    shape(
      [
        { y: 1.44, rx: 0.05, rz: 0.05, cz: -0.005 },
        { y: 1.565, rx: 0.046, rz: 0.048 },
      ],
      6,
    ),
    PersonBone.Chest,
    PersonSlot.Skin,
  );

  // --- Head: an egg-shaped skull with a narrower jaw, and a nose that shows where they look.
  const headRings: Ring[] = [];
  const hh = 0.118;
  for (const [a, fine] of [
    [0.55, false],
    [1.25, true],
    [1.75, false],
    [2.5, false],
  ] as const) {
    const jaw = a > 1.7 ? 1 - (a - 1.7) * 0.22 : 1;
    headRings.push({ y: J.headCentre + hh * Math.cos(a), rx: 0.079 * Math.sin(a) * jaw, rz: 0.099 * Math.sin(a), cz: a > 1.7 ? 0.012 : 0.004, fine });
  }
  add(shape(headRings, 8, { capStart: { dy: 0.02 }, capEnd: { dy: -0.012 } }), PersonBone.Head, PersonSlot.Skin);
  if (hi) {
    const nose = new THREE.ConeGeometry(0.017, 0.04, 3, 1);
    nose.rotateX(Math.PI / 2);
    nose.translate(0, J.headCentre - 0.012, 0.104);
    add(nose, PersonBone.Head, PersonSlot.Skin);
  }

  // --- Hair: a shell over the skull (every style but bald), long hair down the back, a ponytail; a cap.
  const shell = shape(
    [
      { y: J.headCentre - 0.035, rx: 0.088, rz: 0.108, cz: -0.006 },
      { y: J.headCentre + 0.045, rx: 0.087, rz: 0.108, cz: -0.004, fine: true },
      { y: J.headCentre + 0.1, rx: 0.06, rz: 0.075 },
    ],
    8,
    { capEnd: { dy: 0.035 } },
  );
  // Tilt it so the hairline is higher at the front than at the nape.
  shell.applyMatrix4(new THREE.Matrix4().makeTranslation(0, -J.headCentre, 0));
  shell.applyMatrix4(new THREE.Matrix4().makeRotationX(-0.32));
  shell.applyMatrix4(new THREE.Matrix4().makeTranslation(0, J.headCentre, -0.012));
  add(shell, PersonBone.Head, PersonSlot.Hair, PersonGroup.Hair);
  add(
    shape(
      [
        { y: J.headCentre + 0.05, rx: 0.085, rz: 0.06, cz: -0.045 },
        { y: J.headCentre - 0.09, rx: 0.092, rz: 0.05, cz: -0.068, fine: true },
        { y: J.headCentre - 0.25, rx: 0.08, rz: 0.03, cz: -0.075, shade: 0.9 },
      ],
      6,
      { capEnd: true },
    ),
    PersonBone.Head,
    PersonSlot.Hair,
    PersonGroup.HairLong,
  );
  add(
    shape(
      [
        { y: J.headCentre + 0.01, rx: 0.034, rz: 0.034, cz: -0.112 },
        { y: J.headCentre - 0.1, rx: 0.03, rz: 0.03, cz: -0.138, fine: true },
        { y: J.headCentre - 0.21, rx: 0.014, rz: 0.014, cz: -0.125 },
      ],
      4,
      { capStart: true, capEnd: true },
    ),
    PersonBone.Head,
    PersonSlot.Hair,
    PersonGroup.Ponytail,
  );
  add(
    shape(
      [
        { y: J.headCentre + 0.055, rx: 0.092, rz: 0.112, cz: -0.006 },
        { y: J.headCentre + 0.125, rx: 0.065, rz: 0.08, cz: -0.006 },
      ],
      8,
      { capEnd: { dy: 0.02 } },
    ),
    PersonBone.Head,
    PersonSlot.Bag,
    PersonGroup.Cap,
  );
  add(
    shape(
      [
        { y: J.headCentre + 0.05, rx: 0.08, rz: 0.075, cz: 0.1 },
        { y: J.headCentre + 0.062, rx: 0.08, rz: 0.075, cz: 0.1 },
      ],
      6,
      { capStart: true, capEnd: true },
    ),
    PersonBone.Head,
    PersonSlot.Bag,
    PersonGroup.Cap,
  );

  // --- Arms: upper arm (top colour at the shoulder, then a sleeve: top or skin), forearm, hand.
  for (const side of [1, -1] as const) {
    const upper = side > 0 ? PersonBone.UpperArmL : PersonBone.UpperArmR;
    const fore = side > 0 ? PersonBone.ForearmL : PersonBone.ForearmR;
    const x = side * J.armX;
    add(
      shape(
        [
          { y: 1.31, rx: 0.05, rz: 0.053, cx: x },
          { y: J.shoulder + 0.02, rx: 0.052, rz: 0.055, cx: x * 0.98 },
        ],
        6,
        { capEnd: { dy: 0.035 } },
      ),
      upper,
      PersonSlot.Top,
    );
    add(
      shape(
        [
          { y: J.elbow, rx: 0.042, rz: 0.045, cx: x * 1.01 },
          { y: 1.31, rx: 0.05, rz: 0.053, cx: x },
        ],
        6,
      ),
      upper,
      PersonSlot.Sleeve,
    );
    add(
      shape(
        [
          { y: 0.875, rx: 0.03, rz: 0.033, cx: x * 1.02 },
          { y: J.elbow + 0.01, rx: 0.042, rz: 0.045, cx: x * 1.01 },
        ],
        6,
      ),
      fore,
      PersonSlot.Sleeve,
    );
    add(
      shape(
        [
          { y: 0.79, rx: 0.02, rz: 0.036, cx: x * 1.03, cz: 0.005 },
          { y: 0.885, rx: 0.026, rz: 0.034, cx: x * 1.02 },
        ],
        6,
        { capStart: { dy: -0.03 } },
      ),
      fore,
      PersonSlot.Skin,
    );
  }

  // --- Accessories.
  add(
    shape(
      [
        { y: 1.07, rx: 0.13, rz: 0.05, cz: -0.165 },
        { y: 1.2, rx: 0.14, rz: 0.07, cz: -0.178, fine: true },
        { y: 1.38, rx: 0.122, rz: 0.055, cz: -0.162 },
      ],
      6,
      { capStart: true, capEnd: { dy: 0.02 } },
    ),
    PersonBone.Chest,
    PersonSlot.Bag,
    PersonGroup.Backpack,
  );
  if (hi) {
    for (const sx of [1, -1]) {
      const strap = new THREE.BoxGeometry(0.035, 0.28, 0.018);
      strap.translate(sx * 0.095, 1.3, 0.112);
      add(strap, PersonBone.Chest, PersonSlot.Bag, PersonGroup.Backpack);
    }
  }
  const bag = new THREE.BoxGeometry(0.22, 0.17, 0.06);
  bag.translate(0.07, 0.99, -0.145);
  add(bag, PersonBone.Chest, PersonSlot.Bag, PersonGroup.ShoulderBag);
  if (hi) {
    // The strap runs from the right shoulder across the chest toward the bag at the left hip.
    const strap = new THREE.BoxGeometry(0.03, 0.5, 0.014);
    strap.rotateZ(0.62);
    strap.translate(0.0, 1.22, 0.112);
    add(strap, PersonBone.Chest, PersonSlot.Bag, PersonGroup.ShoulderBag);
  }
  // A walking cane beside the right hip (only for PersonFigure.Cane; the right hand rests on it).
  const cane = new THREE.CylinderGeometry(0.012, 0.012, 0.84, hi ? 5 : 4, 1);
  cane.translate(-0.27, 0.42, 0.14);
  add(cane, PersonBone.Pelvis, PersonSlot.Fixed, PersonGroup.Cane, linear(0x3a2a1e));
  const handle = new THREE.BoxGeometry(0.03, 0.025, 0.12);
  handle.translate(-0.27, 0.845, 0.11);
  add(handle, PersonBone.Pelvis, PersonSlot.Fixed, PersonGroup.Cane, linear(0x3a2a1e));
  // A phone in the right hand (shown while they look at it).
  const phone = new THREE.BoxGeometry(0.068, 0.135, 0.012);
  phone.translate(-J.armX * 1.03, 0.8, 0.03);
  add(phone, PersonBone.ForearmR, PersonSlot.Fixed, PersonGroup.Phone, linear(0x1d1f24));

  return b.build();
}
