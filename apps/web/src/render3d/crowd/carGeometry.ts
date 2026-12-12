/**
 * Low-poly cars made in code, centred on the origin on the ground and facing +z, in four body
 * types (hatchback, sedan, SUV, van). The body is lofted through cross-sections along the car
 * (rounded shoulders, a cabin that tapers to the roof, windscreen and rear window, pillars), with
 * wheel arches, wheels, mirrors, bumpers, grille, number plates and lights. Flat shaded.
 *
 * Every vertex carries `aTag` = (paint tint, part, roughness, 0) and `aPivot` = (y, z) of its
 * wheel's axle: paint (tint 1) takes the per-instance paint colour; parts are lights that glow,
 * the "diverted" roof sign, and wheels that turn (shaders.ts).
 */

import * as THREE from "three";
import { GeoBuilder, type Rgb, TriList, linear } from "./geometryKit.ts";

/** The reference length the layout's car length scales (metres): the engine's default carLength. */
export const CAR_BASE_LENGTH = 4.5;
/** The engine's car body width (vehicles.ts CAR_WIDTH, metres): no model is drawn wider. */
export const CAR_BODY_WIDTH = 1.8;
/** Part ids in aTag.y. */
export const CarPart = { Static: 0, Headlight: 1, BrakeLight: 2, DivertedSign: 3, Wheel: 4, Indicator: 5 } as const;

export const CAR_TYPES = ["hatchback", "sedan", "suv", "van"] as const;
export type CarType = (typeof CAR_TYPES)[number];

type Segment = "body" | "side" | "pillar" | "screen";

interface Station {
  z: number;
  /** Bottom of the body. */
  yb: number;
  /** Belt line (top of the doors / bonnet). */
  belt: number;
  /** Roof height, or null where there is no cabin (bonnet, boot). */
  roof: number | null;
  /** Width factor (narrower at the ends). */
  w: number;
}

interface CarSpec {
  length: number;
  width: number;
  wheelR: number;
  axles: readonly [number, number];
  stations: readonly Station[];
  /** One per pair of neighbouring stations. */
  segments: readonly Segment[];
  /** Glass in the upper rear face (hatchback, SUV, van doors). */
  rearGlass: boolean;
  mirrorZ: number;
}

const st = (z: number, yb: number, belt: number, roof: number | null, w = 1): Station => ({ z, yb, belt, roof, w });

const SPECS: Record<CarType, CarSpec> = {
  hatchback: {
    length: 4.1,
    width: 1.76,
    wheelR: 0.3,
    axles: [-1.25, 1.28],
    stations: [st(-2.05, 0.34, 0.86, 1.28, 0.94), st(-1.92, 0.28, 0.9, 1.44, 0.99), st(-0.62, 0.26, 0.92, 1.47), st(-0.52, 0.26, 0.92, 1.47), st(0.42, 0.26, 0.92, 1.46), st(1.15, 0.26, 0.88, null), st(1.9, 0.28, 0.78, null, 0.97), st(2.05, 0.34, 0.66, null, 0.93)],
    segments: ["screen", "side", "pillar", "side", "screen", "body", "body"],
    rearGlass: true,
    mirrorZ: 0.5,
  },
  sedan: {
    length: 4.6,
    width: 1.8,
    wheelR: 0.32,
    axles: [-1.38, 1.36],
    stations: [st(-2.3, 0.34, 0.74, null, 0.92), st(-2.18, 0.28, 0.86, null, 0.97), st(-1.55, 0.26, 0.9, null), st(-0.95, 0.26, 0.92, 1.4), st(0.05, 0.26, 0.92, 1.44), st(0.15, 0.26, 0.92, 1.44), st(0.75, 0.26, 0.92, 1.42), st(1.45, 0.26, 0.9, null), st(2.15, 0.28, 0.8, null, 0.97), st(2.3, 0.34, 0.68, null, 0.92)],
    segments: ["body", "body", "screen", "side", "pillar", "side", "screen", "body", "body"],
    rearGlass: false,
    mirrorZ: 0.85,
  },
  suv: {
    length: 4.6,
    width: 1.88,
    wheelR: 0.37,
    axles: [-1.4, 1.38],
    stations: [st(-2.3, 0.42, 0.98, 1.62, 0.95), st(-2.22, 0.38, 1.02, 1.74, 0.99), st(-0.95, 0.36, 1.04, 1.78), st(-0.85, 0.36, 1.04, 1.78), st(0.55, 0.36, 1.04, 1.78), st(1.2, 0.36, 1.02, null), st(2.1, 0.38, 0.94, null, 0.98), st(2.3, 0.44, 0.8, null, 0.94)],
    segments: ["screen", "side", "pillar", "side", "screen", "body", "body"],
    rearGlass: true,
    mirrorZ: 0.62,
  },
  van: {
    length: 4.9,
    width: 1.92,
    wheelR: 0.34,
    axles: [-1.6, 1.45],
    stations: [st(-2.45, 0.4, 1.05, 1.92, 0.96), st(-2.38, 0.36, 1.06, 2.0, 0.99), st(0.6, 0.36, 1.06, 2.0), st(1.3, 0.36, 1.06, 1.98), st(2.0, 0.36, 1.0, null), st(2.33, 0.38, 0.9, null, 0.98), st(2.45, 0.44, 0.76, null, 0.95)],
    segments: ["body", "body", "side", "screen", "body", "body"],
    rearGlass: true,
    mirrorZ: 1.38,
  },
};

/** Length of a body type relative to CAR_BASE_LENGTH is kept: the layout's car length scales all types alike. */
export function carTypeLength(type: CarType): number {
  return SPECS[type].length;
}

/** Height of a type's roof (for the roof sign and the shadow bounds). */
export function carRoofHeight(type: CarType): number {
  let h = 0;
  for (const s of SPECS[type].stations) h = Math.max(h, s.roof ?? s.belt);
  return h;
}

const WHITE: Rgb = [1, 1, 1];
const GLASS = linear(0x1b2530);
const TYRE = linear(0x19191b);
const HUB = linear(0xa9afb5);
const TRIM = linear(0x2a2c30);
const UNDER = linear(0x1a1b1d);

/** Cross-section of a station: 12 points, right side bottom → roof, then the left side roof → bottom. */
function section(s: Station, hw: number): number[][] {
  const w = hw * s.w;
  const cab = s.roof !== null;
  const roof = s.roof ?? s.belt;
  const cw = w * 0.84;
  const right: number[][] = [
    [w * 0.9, s.yb],
    [w, s.yb + 0.16],
    [w * 0.975, s.belt],
    cab ? [cw, s.belt + 0.03] : [w * 0.8, s.belt + 0.025],
    cab ? [cw * 0.9, roof - 0.06] : [w * 0.55, s.belt + 0.04],
    cab ? [cw * 0.72, roof] : [w * 0.25, s.belt + 0.05],
  ];
  const left = right.map(([x, y]) => [-(x as number), y as number]).reverse();
  return [...right, ...left].map(([x, y]) => [x as number, y as number, s.z]);
}

function glassBand(seg: Segment, band: number, bothCab: boolean): boolean {
  if (!bothCab) return false;
  if (seg === "side") return band === 3 || band === 7;
  if (seg === "screen") return band === 4 || band === 5 || band === 6;
  return false;
}

export function buildCarGeometry(type: CarType = "sedan"): THREE.BufferGeometry {
  const spec = SPECS[type];
  const b = new GeoBuilder({ aTag: 4, aPivot: 2 });
  const hw = spec.width / 2;
  const L = spec.length;
  const paint = new TriList();
  const glass = new TriList();
  const under = new TriList();
  const secs = spec.stations.map((s) => section(s, hw));

  // Body panels between neighbouring stations.
  for (let i = 0; i + 1 < secs.length; i++) {
    const s0 = secs[i] as number[][];
    const s1 = secs[i + 1] as number[][];
    const seg = spec.segments[i] ?? "body";
    const bothCab = (spec.stations[i] as Station).roof !== null && (spec.stations[i + 1] as Station).roof !== null;
    for (let j = 0; j < 12; j++) {
      const j1 = (j + 1) % 12;
      const quad = [s0[j], s0[j1], s1[j1], s1[j]] as number[][];
      if (j === 11) under.quad(quad[0] as number[], quad[1] as number[], quad[2] as number[], quad[3] as number[]);
      else if (glassBand(seg, j, bothCab)) glass.quad(quad[0] as number[], quad[1] as number[], quad[2] as number[], quad[3] as number[]);
      else paint.quad(quad[0] as number[], quad[1] as number[], quad[2] as number[], quad[3] as number[], j === 0 || j === 10 ? 0.8 : 1);
    }
  }
  // Ends: the lower face is paint; the upper face is glass at a hatch or van rear.
  const endFaces = (sec: number[][], front: boolean, cab: boolean): void => {
    const lower = [sec[0], sec[1], sec[2], sec[9], sec[10], sec[11]] as number[][];
    const upper = [sec[2], sec[3], sec[4], sec[5], sec[6], sec[7], sec[8], sec[9]] as number[][];
    const order = (pts: number[][]): number[][] => (front ? pts : [...pts].reverse());
    paint.fan(order(lower));
    (cab && !front && spec.rearGlass ? glass : paint).fan(order(upper));
  };
  endFaces(secs[0] as number[][], false, (spec.stations[0] as Station).roof !== null);
  endFaces(secs[secs.length - 1] as number[][], true, false);

  const tag = (tint: number, part: number, rough: number, pivot: readonly [number, number] = [0, 0]) => ({ aTag: [tint, part, rough, 0], aPivot: pivot });
  b.add(paint.geometry(), WHITE, tag(1, CarPart.Static, 0.42));
  b.add(glass.geometry(), GLASS, tag(0, CarPart.Static, 0.1));
  b.add(under.geometry(), UNDER, tag(0, CarPart.Static, 0.9));

  // Wheels with a sidewall and a hub (they turn: part Wheel, pivot at the axle), and dark wheel arches.
  const R = spec.wheelR;
  for (const az of spec.axles) {
    for (const sx of [1, -1]) {
      const x = sx * (hw - 0.09);
      const pivot = [R, az] as const;
      const tyre = new THREE.CylinderGeometry(R, R, 0.22, 10, 1, true);
      tyre.rotateZ(Math.PI / 2);
      tyre.translate(x, R, az);
      b.add(tyre.toNonIndexed(), TYRE, tag(0, CarPart.Wheel, 0.9, pivot));
      tyre.dispose();
      const wall = new THREE.CircleGeometry(R, 10);
      wall.rotateY((sx * Math.PI) / 2);
      wall.translate(x + sx * 0.11, R, az);
      b.add(wall, TYRE, tag(0, CarPart.Wheel, 0.9, pivot));
      const hub = new THREE.CircleGeometry(R * 0.6, 6);
      hub.rotateY((sx * Math.PI) / 2);
      hub.translate(x + sx * 0.113, R, az);
      b.add(hub, HUB, tag(0, CarPart.Wheel, 0.35, pivot));
      const arch = new THREE.CircleGeometry(R + 0.06, 7, 0, Math.PI);
      arch.rotateY((sx * Math.PI) / 2);
      arch.translate(sx * (hw + 0.004), R, az);
      b.add(arch, TRIM, tag(0, CarPart.Static, 0.8));
    }
  }

  const box = (w: number, h: number, d: number, x: number, y: number, z: number, color: Rgb, tint: number, part: number, rough: number): void => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y, z);
    b.add(g, color, tag(tint, part, rough));
  };
  const front = spec.stations[spec.stations.length - 1] as Station;
  const rear = spec.stations[0] as Station;
  // Bumpers, grille, plates.
  box(spec.width * 0.9, 0.16, 0.12, 0, front.yb + 0.08, L / 2 - 0.03, TRIM, 0, CarPart.Static, 0.6);
  box(spec.width * 0.9, 0.16, 0.12, 0, rear.yb + 0.08, -L / 2 + 0.03, TRIM, 0, CarPart.Static, 0.6);
  box(hw * 0.8, 0.12, 0.04, 0, front.belt - 0.17, L / 2 + 0.005, TRIM, 0, CarPart.Static, 0.5);
  box(0.46, 0.11, 0.02, 0, front.yb + 0.08, L / 2 + 0.035, linear(0xe9e9e4), 0, CarPart.Static, 0.5);
  box(0.46, 0.11, 0.02, 0, rear.belt - 0.2, -L / 2 - 0.005, linear(0xe9e9e4), 0, CarPart.Static, 0.5);
  // Lights: head lights glow while moving, brake lights while standing.
  for (const sx of [1, -1]) {
    box(0.3, 0.1, 0.06, sx * hw * front.w * 0.66, front.belt - 0.06, L / 2 - 0.005, linear(0xf4f1e6), 0, CarPart.Headlight, 0.15);
    box(0.28, 0.1, 0.06, sx * hw * rear.w * 0.72, rear.belt - 0.07, -L / 2 + 0.005, linear(0x6e0e10), 0, CarPart.BrakeLight, 0.2);
  }
  // Mirrors (paint) at the base of the windscreen.
  const mz = spec.mirrorZ;
  let mirrorBelt = front.belt;
  for (const s of spec.stations) if (s.z <= mz) mirrorBelt = s.belt;
  for (const sx of [1, -1]) box(0.1, 0.08, 0.13, sx * (hw * 0.84 + 0.07), mirrorBelt + 0.1, mz, WHITE, 1, CarPart.Static, 0.42);
  // "Diverted" roof sign: a white board with a dark band, collapsed unless the car is diverted.
  const roofH = carRoofHeight(type);
  box(0.95, 0.16, 0.42, 0, roofH + 0.09, -0.2, linear(0xf2f2f2), 0, CarPart.DivertedSign, 0.5);
  box(0.97, 0.06, 0.44, 0, roofH + 0.09, -0.2, linear(0x1e1e22), 0, CarPart.DivertedSign, 0.5);
  // Indicators: amber lamps at the four corners, blinking while the car turns (shaders.ts).
  for (const sx of [1, -1]) {
    box(0.1, 0.07, 0.05, sx * hw * front.w * 0.9, front.belt - 0.06, L / 2 - 0.01, linear(0x8a5a10), 0, CarPart.Indicator, 0.2);
    box(0.1, 0.07, 0.05, sx * hw * rear.w * 0.92, rear.belt - 0.07, -L / 2 + 0.01, linear(0x8a5a10), 0, CarPart.Indicator, 0.2);
  }
  return fitToBody(b.build());
}

/**
 * Shrinks a car model (never stretches it) so that everything, bumpers, plates and mirrors
 * included, fits inside the engine's car body: CAR_BASE_LENGTH long (the layout's car length scales
 * it) and CAR_BODY_WIDTH wide. Then a car drawn at the engine's position never reaches into the
 * car in front or the next lane (D-083 R8). The wheel pivots follow the length scale.
 */
export function fitToBody(g: THREE.BufferGeometry): THREE.BufferGeometry {
  g.computeBoundingBox();
  const box = g.boundingBox as THREE.Box3;
  const sx = Math.min(1, CAR_BODY_WIDTH / (box.max.x - box.min.x));
  const sz = Math.min(1, CAR_BASE_LENGTH / (box.max.z - box.min.z));
  // Centre along the car (the shapes are symmetric across it already).
  const cz = (box.max.z + box.min.z) / 2;
  if (sx === 1 && sz === 1 && Math.abs(cz) < 1e-6) return g;
  const pos = g.getAttribute("position") as THREE.BufferAttribute;
  const nrm = g.getAttribute("normal") as THREE.BufferAttribute;
  const pivot = g.getAttribute("aPivot") as THREE.BufferAttribute | undefined;
  for (let i = 0; i < pos.count; i++) {
    pos.setXYZ(i, pos.getX(i) * sx, pos.getY(i), (pos.getZ(i) - cz) * sz);
    // Normals transform with the inverse scale.
    const nx = nrm.getX(i) / sx;
    const ny = nrm.getY(i);
    const nz = nrm.getZ(i) / sz;
    const l = Math.hypot(nx, ny, nz) || 1;
    nrm.setXYZ(i, nx / l, ny / l, nz / l);
    if (pivot) pivot.setY(i, (pivot.getY(i) - cz) * sz);
  }
  pos.needsUpdate = true;
  nrm.needsUpdate = true;
  if (pivot) pivot.needsUpdate = true;
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}
