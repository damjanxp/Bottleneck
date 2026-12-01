/**
 * What each person wears and looks like, chosen deterministically from the agent index (the same
 * person looks the same in every run and after a seek): skin tone, hair style and colour, top,
 * bottoms, shoes, accessories, height and build. Muted real-clothes colours with a few bright
 * accents; a realistic range of skin tones.
 *
 * Colours are packed as sRGB 0xRRGGBB integers (exact in a float), unpacked in the vertex shader.
 */

import { PersonFlag, PersonGroup } from "./personGeometry.ts";
import { hash01 } from "./smoothing.ts";

/** Floats per person in a look table. */
export const LOOK_STRIDE = 12;
/** Offsets in a person's look record. */
export const Look = {
  /** aColA: skin, hair, top, bottom. */
  ColA: 0,
  /** aColB: shoes, bag (and cap), variant mask, legwear. */
  ColB: 4,
  Height: 8,
  Shoulders: 9,
  Hips: 10,
  /** Per-person random value in [0, 1): idle timing, stride. */
  Seed: 11,
} as const;

type Weighted = readonly (readonly [number, number])[];

const SKIN: Weighted = [
  [0xf3d5c0, 3],
  [0xeac1a1, 4],
  [0xdca784, 3],
  [0xc68b62, 2],
  [0xa86f48, 1.4],
  [0x8a5532, 1],
  [0x643c23, 0.8],
  [0x47291a, 0.5],
];

const HAIR_LIGHT_SKIN: Weighted = [
  [0x1f1b19, 2],
  [0x3b2a20, 3],
  [0x5a3c26, 3],
  [0x8a6642, 1.6],
  [0xc8a46a, 1.2],
  [0x7a3b22, 0.6],
  [0x8f8d8a, 0.8],
  [0xcfcac2, 0.3],
];
const HAIR_DARK_SKIN: Weighted = [
  [0x141211, 5],
  [0x2a1e17, 3],
  [0x3b2a20, 1],
  [0x7d7b78, 0.4],
];

const TOPS: Weighted = [
  [0x2b3a55, 3], // navy
  [0x3a3d42, 3], // charcoal
  [0x8a8d91, 2], // heather grey
  [0xe6e4df, 3], // white
  [0x1f2023, 3], // black
  [0x5b6142, 1.5], // olive
  [0x6d2a35, 1.2], // burgundy
  [0xb8923a, 1], // mustard
  [0x4f6d8f, 2], // denim blue
  [0x2f4f3e, 1.2], // forest
  [0xc8b89a, 1.5], // beige
  [0x9c4a2e, 0.8], // rust
  [0x8fb3d1, 1], // sky
  [0xd49aa4, 0.8], // dusty pink
  [0xc23b2e, 0.5], // red accent
  [0xe2c13c, 0.35], // yellow accent
  [0x1f8a86, 0.4], // teal accent
  [0xe07b39, 0.35], // orange accent
];

const COATS: Weighted = [
  [0x2a2c30, 3],
  [0x3d4452, 2],
  [0x6b5a45, 1.5],
  [0xa8987c, 1.5],
  [0x2b3a55, 1.5],
  [0x4b5040, 1],
  [0x7a2e34, 0.6],
];

const TROUSERS: Weighted = [
  [0x3d5170, 4], // jeans
  [0x2a3446, 3], // dark jeans
  [0x1e1f22, 3], // black
  [0xa8936b, 1.5], // khaki
  [0x5b5e63, 1.5], // grey
  [0x283246, 1.2], // navy
  [0x5a4636, 0.8], // brown
  [0x5a5e3f, 0.8], // olive
  [0xc2b08e, 0.6], // beige
];

const SKIRTS: Weighted = [
  [0x1e1f22, 3],
  [0x3d5170, 2],
  [0x5c2a33, 1.2],
  [0x8a8d91, 1],
  [0xc8b89a, 1],
  [0x2b3a55, 1],
  [0x9a6b3c, 0.7],
];

const SHOES: Weighted = [
  [0xe8e8e6, 3], // white trainers
  [0x1b1b1d, 4], // black
  [0x4a3426, 2], // brown
  [0x7a7c80, 1.2], // grey
  [0x283246, 0.8], // navy
  [0xb33a32, 0.3], // red accent
];

const BAGS: Weighted = [
  [0x1f2023, 4],
  [0x6b4a2f, 2],
  [0x2b3a55, 1.5],
  [0x4b5040, 1.2],
  [0x6a6d72, 1.2],
  [0xb08a5a, 1],
  [0xa8322d, 0.5],
  [0x2f7e8a, 0.4],
];

/** Dark tights or bare legs under a skirt. */
const TIGHTS: Weighted = [
  [0x1c1b1d, 2],
  [0x3a3030, 1],
];

function pick(list: Weighted, u: number): number {
  let total = 0;
  for (const [, w] of list) total += w;
  let x = u * total;
  for (const [v, w] of list) {
    x -= w;
    if (x < 0) return v;
  }
  return (list[list.length - 1] as readonly [number, number])[0];
}

/** Scales an sRGB colour's brightness (per-person variation within a colour). */
function vary(hex: number, k: number): number {
  const r = Math.min(255, Math.round(((hex >> 16) & 255) * k));
  const g = Math.min(255, Math.round(((hex >> 8) & 255) * k));
  const b = Math.min(255, Math.round((hex & 255) * k));
  return (r << 16) | (g << 8) | b;
}

const bit = (n: number): number => 2 ** n;

/** Writes person i's look into `out` at `offset` (LOOK_STRIDE floats). */
export function writePersonLook(i: number, out: Float32Array, offset: number): void {
  const h = (salt: number): number => hash01(i, 100 + salt);
  const feminine = h(0) < 0.5;
  const skinU = h(1);
  const skin = vary(pick(SKIN, skinU), 0.95 + 0.1 * h(2));
  const darkSkin = skinU > 0.78;
  const hair = vary(pick(darkSkin ? HAIR_DARK_SKIN : HAIR_LIGHT_SKIN, h(3)), 0.9 + 0.2 * h(4));

  let mask = 0;
  // Hair style.
  const hs = h(5);
  if (feminine) {
    if (hs < 0.45) mask |= bit(PersonGroup.Hair) | bit(PersonGroup.HairLong);
    else if (hs < 0.75) mask |= bit(PersonGroup.Hair) | bit(PersonGroup.Ponytail);
    else if (hs < 0.95) mask |= bit(PersonGroup.Hair);
    else mask |= bit(PersonGroup.Hair) | bit(PersonGroup.Cap);
  } else {
    if (hs < 0.62) mask |= bit(PersonGroup.Hair);
    else if (hs < 0.76) mask |= 0; // bald or shaved
    else if (hs < 0.93) mask |= bit(PersonGroup.Hair) | bit(PersonGroup.Cap);
    else mask |= bit(PersonGroup.Hair) | bit(PersonGroup.HairLong);
  }
  // Top: t-shirt, long sleeves, or a coat (long sleeves and a hem over the hips).
  const ts = h(6);
  let top = vary(pick(TOPS, h(7)), 0.93 + 0.12 * h(8));
  if (ts < 0.2) {
    mask |= bit(PersonGroup.Coat) | bit(PersonFlag.LongSleeves);
    top = vary(pick(COATS, h(7)), 0.93 + 0.12 * h(8));
  } else if (ts < 0.55) mask |= bit(PersonFlag.LongSleeves);
  // Bottoms: trousers, or a skirt with tights or bare legs.
  const skirt = feminine && h(9) < 0.35;
  const bottom = vary(pick(skirt ? SKIRTS : TROUSERS, h(10)), 0.92 + 0.14 * h(11));
  let legwear = bottom;
  if (skirt) {
    mask |= bit(PersonGroup.Skirt);
    legwear = h(12) < 0.45 ? pick(TIGHTS, h(13)) : skin;
  }
  // Accessories.
  const acc = h(14);
  if (acc < 0.22) mask |= bit(PersonGroup.Backpack);
  else if (acc < (feminine ? 0.5 : 0.32)) mask |= bit(PersonGroup.ShoulderBag);
  if (h(15) < 0.28) mask |= bit(PersonGroup.Phone);

  const o = offset;
  out[o + Look.ColA] = skin;
  out[o + Look.ColA + 1] = hair;
  out[o + Look.ColA + 2] = top;
  out[o + Look.ColA + 3] = bottom;
  out[o + Look.ColB] = vary(pick(SHOES, h(16)), 0.9 + 0.15 * h(17));
  out[o + Look.ColB + 1] = vary(pick(BAGS, h(18)), 0.9 + 0.2 * h(19));
  out[o + Look.ColB + 2] = mask;
  out[o + Look.ColB + 3] = legwear;
  // Heights: roughly normal (sum of two uniforms), women a little shorter.
  const n = h(20) + h(21) - 1;
  out[o + Look.Height] = (feminine ? 0.95 : 1.01) + 0.055 * n;
  out[o + Look.Shoulders] = (feminine ? 0.92 : 1.04) + 0.05 * (h(22) - 0.5);
  out[o + Look.Hips] = (feminine ? 1.05 : 0.97) + 0.05 * (h(23) - 0.5);
  out[o + Look.Seed] = h(24);
}

/** True when bit `n` of a variant mask is set. */
export function hasBit(mask: number, n: number): boolean {
  return Math.floor(mask / 2 ** n) % 2 === 1;
}
