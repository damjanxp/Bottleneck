/**
 * Body type and paint of each car, chosen deterministically from the vehicle index: a realistic
 * mix of hatchbacks, sedans, SUVs and vans, in real car-paint colours (mostly white, black, silver
 * and grey, some blue and red, a few bright ones). The state shows on the ground outline and the
 * lights, not on the paint.
 */

import { CAR_TYPES, type CarType } from "./carGeometry.ts";
import { hash01 } from "./smoothing.ts";

const TYPE_WEIGHTS: Readonly<Record<CarType, number>> = { hatchback: 0.32, sedan: 0.33, suv: 0.25, van: 0.1 };

const PAINT: readonly (readonly [number, number])[] = [
  [0xe9eaec, 20], // white
  [0x17181b, 18], // black
  [0xb4b9bf, 14], // silver
  [0x666a70, 14], // grey
  [0x1f3157, 8], // dark blue
  [0x9b1b20, 8], // red
  [0x3b5f8f, 4], // blue
  [0x2c4a3a, 3], // dark green
  [0xc4b496, 3], // beige
  [0x5b4030, 3], // brown
  [0x8fb4cc, 2], // light blue
  [0xd6ad35, 1.5], // yellow
  [0xc8642a, 1.5], // orange
];
const VAN_PAINT: readonly (readonly [number, number])[] = [
  [0xeeeff0, 60],
  [0xb4b9bf, 15],
  [0x666a70, 10],
  [0x1f3157, 8],
  [0x17181b, 7],
];

function pick<T>(list: readonly (readonly [T, number])[], u: number): T {
  let total = 0;
  for (const [, w] of list) total += w;
  let x = u * total;
  for (const [v, w] of list) {
    x -= w;
    if (x < 0) return v;
  }
  return (list[list.length - 1] as readonly [T, number])[0];
}

/** Index into CAR_TYPES for vehicle i. */
export function carTypeIndex(i: number): number {
  let x = hash01(i, 300);
  for (let k = 0; k < CAR_TYPES.length; k++) {
    x -= TYPE_WEIGHTS[CAR_TYPES[k] as CarType];
    if (x < 0) return k;
  }
  return CAR_TYPES.length - 1;
}

/** Paint colour (sRGB hex) of vehicle i. */
export function carPaint(i: number): number {
  const type = CAR_TYPES[carTypeIndex(i)];
  return pick(type === "van" ? VAN_PAINT : PAINT, hash01(i, 301));
}
