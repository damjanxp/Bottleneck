/**
 * Colours, heights and materials for the 3D map. Colours keep the meaning of the 2D view
 * (render/palette.ts: MAP_LIGHT/MAP_DARK, LANE_COLORS, ROAD_COLORS), toned for lit materials.
 */

import * as THREE from "three";
import type { Obstacle } from "@bottleneck/schema";
import { LANE_COLORS, MAP_DARK, MAP_LIGHT, ROAD_COLORS } from "../../render/palette.ts";
import { FLOW } from "../look.ts";

export interface Palette3D {
  /** The night "flow" look (look.ts): dark surfaces, glowing markings, cyan edges. */
  flow: boolean;
  ground: number;
  floor: number;
  floorLine: number;
  kerb: number;
  destination: number;
  destinationEdge: number;
  buildingWall: number;
  roof: number;
  roofEdge: number;
  wallBlock: number;
  water: number;
  flatObstacle: number;
  fence: number;
  laneFloor: number;
  rope: number;
  post: number;
  cabinet: number;
  armOpen: number;
  armClosed: number;
  armFailed: number;
  selected: number;
  source: number;
  road: number;
  publicRoad: number;
  aisle: number;
  lot: number;
  lotEdge: number;
  stall: number;
  marking: number;
  boundary: number;
  booth: number;
  boothRoof: number;
  barrierIdle: number;
  barrierBusy: number;
}

export function palette3D(dark: boolean, flow = false): Palette3D {
  const m = dark ? MAP_DARK : MAP_LIGHT;
  const r = ROAD_COLORS;
  const base = basePalette(dark, m, r);
  if (!flow) return base;
  // Flow: the landing page's night scene. Surfaces go dark (lit by lamps and the moon), markings
  // and lane status stay bright so they glow.
  return {
    ...base,
    flow: true,
    ground: FLOW.ground,
    floor: 0x1b2436,
    floorLine: FLOW.floorLine,
    kerb: 0x2a3550,
    destination: 0x123a3a,
    buildingWall: FLOW.glass,
    roof: 0x141b2a,
    wallBlock: 0x263044,
    flatObstacle: 0x161d2b,
    laneFloor: 0x1d2840,
    rope: 0x5f6f8f,
    road: 0x262a33,
    publicRoad: 0x1f232b,
    aisle: 0x2b3039,
    lot: 0x30353f,
    lotEdge: 0x7dd3fc,
    stall: 0xbfe9f5,
    marking: 0xe6f6ff,
  };
}

function basePalette(dark: boolean, m: typeof MAP_DARK | typeof MAP_LIGHT, r: typeof ROAD_COLORS): Palette3D {
  return {
    flow: false,
    ground: dark ? 0x1a2119 : 0xc3cfa9,
    floor: dark ? 0x2a2f38 : 0xe2ddd3,
    floorLine: dark ? 0x353b46 : 0xdcd7cc,
    kerb: dark ? 0x3b414c : 0xc9c4ba,
    destination: dark ? 0x17513a : 0xbfe6cf,
    destinationEdge: m.destinationEdge,
    buildingWall: dark ? 0x3a414d : m.obstacle,
    roof: dark ? 0x2c323c : 0xb6bcc6,
    roofEdge: m.obstacleEdge,
    wallBlock: dark ? 0x4a5261 : 0x8c929b,
    water: dark ? 0x1e3a5f : 0x8ec3e0,
    flatObstacle: dark ? 0x30363f : 0xc8ccd2,
    fence: m.wall,
    laneFloor: dark ? 0x323946 : 0xdfe3ea,
    rope: dark ? 0x8a93a3 : 0x4b5563,
    post: m.post,
    cabinet: dark ? 0x6b7585 : 0x8b95a3,
    armOpen: m.armOpen,
    armClosed: m.armClosed,
    armFailed: m.armFailed,
    selected: LANE_COLORS.selected,
    source: m.source,
    // Asphalt tones (the 3D surfaces carry a grain texture): site roads lighter than the public
    // road, car parks lightest, as in 2D; stall lines painted white.
    road: dark ? r.roadDark : 0x7d838b,
    publicRoad: dark ? r.publicRoadDark : 0x646a72,
    aisle: dark ? r.aisleDark : 0x8d939a,
    lot: dark ? r.lotDark : 0x9ba1a8,
    lotEdge: dark ? 0x94a3b8 : 0xe9ecef,
    stall: dark ? 0x94a3b8 : 0xf1f3f5,
    marking: r.marking,
    boundary: r.boundary,
    booth: dark ? 0x9ca3af : 0xe5e7eb,
    boothRoof: dark ? 0x334155 : 0x1e293b,
    barrierIdle: dark ? r.barrierIdleDark : r.barrierIdle,
    barrierBusy: r.barrierBusy,
  };
}

/**
 * Heights of the flat layers (metres, top surfaces). Small steps plus a polygon offset keep them
 * from z-fighting; the order follows the 2D drawing order (floor, destinations, lanes, then lots,
 * aisles, roads and markings on top).
 */
export const LAYER = {
  ground: -0.05,
  floor: 0.05,
  destination: 0.056,
  laneFloor: 0.06,
  selection: 0.064,
  floorMark: 0.066,
  lot: 0.07,
  lotLine: 0.074,
  aisle: 0.078,
  publicRoad: 0.082,
  road: 0.086,
  marking: 0.092,
} as const;

/** Floor grid spacing (metres): one texture tile. */
export const GRID_METRES = 5;

export type ObstacleKind = "building" | "wall" | "small" | "water" | "flat";

const WATER = /\b(water|lake|pond|river|canal|fountain|pool|basin|stream|reservoir)\b/i;
const FLAT = /\b(road|street|parking|car park|track|rail(way)?|no walking|lawn|grass|flower ?bed|planting|meadow)\b/i;
const WALL = /\b(wall|fence|barrier|hedge|railing|funnel)\b/i;
const SMALL = /\b(kiosk|booth|stand|stall|tent|container|cabin|toilets?|wc|shelter|bench|planter|pillar|column|bar|stage)\b/i;

/** How an obstacle is drawn, from its name (no name: a building). */
export function obstacleKind(o: Pick<Obstacle, "name">): ObstacleKind {
  const name = o.name ?? "";
  if (WATER.test(name)) return "water";
  if (FLAT.test(name)) return "flat";
  if (WALL.test(name)) return "wall";
  if (SMALL.test(name)) return "small";
  return "building";
}

export const DEFAULT_HEIGHTS: Record<ObstacleKind, number> = { building: 6, wall: 2.6, small: 3, water: 0.12, flat: 0.015 };

/** Drawn height of an obstacle (metres): `height` when set, else a default for its kind. */
export function obstacleHeight(o: Pick<Obstacle, "name" | "height">): number {
  if (o.height !== undefined && o.height > 0 && Number.isFinite(o.height)) return o.height;
  return DEFAULT_HEIGHTS[obstacleKind(o)];
}

/** Lit, matte material. `layer` > 0 adds a polygon offset for flat overlays (higher draws on top). */
export function matte(color: number, layer = 0, extra: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.88,
    metalness: 0,
    ...(layer > 0 ? { polygonOffset: true, polygonOffsetFactor: -layer, polygonOffsetUnits: -layer } : {}),
    ...extra,
  });
}
