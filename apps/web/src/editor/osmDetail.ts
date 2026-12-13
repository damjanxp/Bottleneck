/**
 * Small pure helpers for the OpenStreetMap import (D-083 R10): tag rules (widths, sidewalks,
 * levels, canopies), a little geometry, and the import report. Kept apart from `osm.ts` so the
 * rules can be tested one by one.
 */

import type { Point } from "@bottleneck/schema";

// ---- The import report

export type ReportKind = "imported" | "approximated" | "skipped";

/** One line of the import report: a group of features and what happened to them. */
export interface ReportItem {
  id: string;
  kind: ReportKind;
  label: string;
  count: number;
  /** Why they were skipped or how they were approximated. */
  note?: string;
  /** Where they are, in venue metres, for "Show on map": a one-point shape is a spot, longer ones a line or ring. */
  shapes: Point[][];
}

const MAX_SHAPES = 300;

export class ReportBuilder {
  private readonly items = new Map<string, ReportItem>();

  add(id: string, kind: ReportKind, label: string, shape?: readonly Point[], note?: string, by = 1): void {
    let it = this.items.get(id);
    if (!it) {
      it = { id, kind, label, count: 0, ...(note ? { note } : {}), shapes: [] };
      this.items.set(id, it);
    }
    it.count += by;
    if (shape && shape.length > 0 && it.shapes.length < MAX_SHAPES) it.shapes.push(shape.map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })));
  }

  list(): ReportItem[] {
    const order: Record<ReportKind, number> = { imported: 0, approximated: 1, skipped: 2 };
    return [...this.items.values()].filter((i) => i.count > 0).sort((a, b) => order[a.kind] - order[b.kind]);
  }
}

// ---- Tag rules

/** Parses an OSM length such as "12", "12 m", "12.5m" or "40'" (feet) to metres; null if not a positive length. */
export function osmMetres(v: string | undefined): number | null {
  if (v === undefined) return null;
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(m|metres?|meters?|ft|')?\s*$/i.exec(v);
  if (!m) return null;
  const n = Number.parseFloat((m[1] as string).replace(",", "."));
  const unit = (m[2] ?? "m").toLowerCase();
  const metres = unit === "ft" || unit === "'" ? n * 0.3048 : n;
  return metres > 0 ? metres : null;
}

/** Walking width of a path by kind when no `width` is mapped (metres; R10 item 3). */
export const FOOT_WIDTH: Record<string, number> = { footway: 2, path: 1.5, steps: 2, pedestrian: 5, cycleway: 2, corridor: 2, track: 2.5, bridleway: 2 };

export function footwayWidth(t: Record<string, string>, fallback = 2): number {
  return osmMetres(t.width) ?? FOOT_WIDTH[t.highway ?? ""] ?? fallback;
}

const NO_PARKING = new Set(["no", "no_parking", "no_stopping", "separate", "none"]);

/** How many sides of a road have a parking lane mapped (0, 1 or 2). */
export function parkingSides(t: Record<string, string>): number {
  const has = (k: string) => t[k] !== undefined && !NO_PARKING.has(t[k] as string);
  if (has("parking:lane:both") || has("parking:both") || has("parking:lane")) return 2;
  return (has("parking:lane:left") || has("parking:left") ? 1 : 0) + (has("parking:lane:right") || has("parking:right") ? 1 : 0);
}

/**
 * Width of a road in metres: the `width` tag, else `lanes` (or the modelled lane count) × 3 m plus
 * 2 m per side with a parking lane.
 */
export function roadWidthOf(t: Record<string, string>, modelledLanes: number, laneWidth = 3): number {
  const tagged = osmMetres(t.width);
  if (tagged !== null) return tagged;
  const lanes = Number.parseInt(t.lanes ?? "", 10);
  return (Number.isFinite(lanes) && lanes > 0 ? lanes : modelledLanes) * laneWidth + parkingSides(t) * 2;
}

type SideState = "yes" | "no" | "separate" | undefined;

function sideState(t: Record<string, string>, side: "left" | "right"): SideState {
  const own = t[`sidewalk:${side}`] ?? t["sidewalk:both"];
  if (own !== undefined) return own === "no" || own === "none" ? "no" : own === "separate" ? "separate" : "yes";
  const s = t.sidewalk;
  if (s === undefined) return undefined;
  if (s === "both" || s === "yes") return "yes";
  if (s === side) return "yes";
  if (s === "left" || s === "right" || s === "no" || s === "none") return "no";
  if (s === "separate") return "separate";
  return undefined;
}

/**
 * Sides (relative to the way's direction) that need a sidewalk strip: `sidewalk=both|left|right`
 * (and `sidewalk:left=yes` …) except where it is mapped separately. `mapped` is true when the road
 * says anything about sidewalks, so no sidewalk is guessed for it.
 */
export function sidewalkSides(t: Record<string, string>): { sides: ("left" | "right")[]; mapped: boolean } {
  const l = sideState(t, "left");
  const r = sideState(t, "right");
  return { sides: [...(l === "yes" ? (["left"] as const) : []), ...(r === "yes" ? (["right"] as const) : [])], mapped: l !== undefined || r !== undefined };
}

/** Speed limit in km/h from `maxspeed` ("50", "30 mph"); null when unknown. */
export function maxspeedKmh(t: Record<string, string>): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(mph)?\s*$/i.exec(t.maxspeed ?? "");
  if (!m) return null;
  const v = Number.parseFloat(m[1] as string);
  return m[2] ? v * 1.609 : v;
}

/** Streets where people expect a sidewalk when it is not mapped, at 50 km/h or less. */
const GUESS_SIDEWALK = new Set(["residential", "living_street", "unclassified", "tertiary", "tertiary_link", "road"]);
export function guessesSidewalk(t: Record<string, string>): boolean {
  if (sidewalkSides(t).mapped) return false;
  if (t.highway === "motorway" || t.highway === "trunk" || t.highway === "motorway_link" || t.highway === "trunk_link") return false;
  const v = maxspeedKmh(t);
  return v !== null ? v <= 50 : GUESS_SIDEWALK.has(t.highway ?? "");
}

/** Not on the ground: tunnels (except building passages), negative layers, indoor ways, other levels. */
export function offGround(t: Record<string, string>): boolean {
  if (t.tunnel !== undefined && t.tunnel !== "no" && t.tunnel !== "building_passage") return true;
  if (t.highway === "corridor") return true;
  if (t.indoor !== undefined && t.indoor !== "no") return true;
  if (Number.parseFloat(t.layer ?? "") < 0) return true;
  const level = Number.parseFloat(t.level ?? "");
  return Number.isFinite(level) && level !== 0;
}

/** A roof people walk under: building=roof|carport, or a building part that starts above the ground. */
export function isCanopy(t: Record<string, string>): boolean {
  if (t.building === "roof" || t.building === "carport") return true;
  if (t.building !== undefined || t["building:part"] === undefined) return false;
  const minLevel = Number.parseFloat(t.min_level ?? t["building:min_level"] ?? "");
  const minHeight = osmMetres(t.min_height);
  return minLevel > 0 || (minHeight !== null && minHeight > 2);
}

/** Linear barriers that people cannot cross. */
export function isLinearBarrier(t: Record<string, string>): boolean {
  const b = t.barrier;
  if (b === undefined) return false;
  if (["fence", "wall", "retaining_wall", "city_wall", "hedge", "guard_rail", "handrail", "jersey_barrier", "cable_barrier", "ditch"].includes(b)) return true;
  if (b === "kerb") return t.kerb === "raised";
  return false;
}

export const GATE_BARRIERS = new Set(["gate", "lift_gate", "swing_gate", "turnstile", "full-height_turnstile", "kissing_gate"]);

/** Point obstacles: [width, depth] in metres. Anything under 0.3 m is negligible at a 0.5 to 2 m grid. */
export function pointObstacle(t: Record<string, string>): { name: string; w: number; d: number } | null {
  const width = osmMetres(t.width);
  let o: { name: string; w: number; d: number } | null = null;
  if (t.barrier === "bollard") o = { name: "Bollard", w: 0.3, d: 0.3 };
  else if (t.barrier === "block") o = { name: "Block", w: 1, d: 1 };
  else if (t.natural === "tree") o = { name: "Tree", w: 0.6, d: 0.6 };
  else if (t.amenity === "bench") o = { name: "Bench", w: 1.6, d: 0.5 };
  else if (t.amenity === "waste_basket") o = { name: "Waste basket", w: 0.4, d: 0.4 };
  else if (t.amenity === "bicycle_parking") o = { name: "Bicycle parking", w: 1.6, d: 0.6 };
  else if (t.amenity === "fountain") o = { name: "Fountain", w: 3, d: 3 };
  else if (t.amenity === "kiosk") o = { name: "Kiosk", w: 2.5, d: 2.5 };
  else if (t.amenity === "vending_machine") o = { name: "Vending machine", w: 0.8, d: 0.8 };
  else if (t.man_made === "planter") o = { name: "Planter", w: 1, d: 1 };
  else if (t.advertising === "column") o = { name: "Advertising column", w: 1, d: 1 };
  if (!o) return null;
  if (width !== null && width < 0.3) return null;
  return o;
}

// ---- Geometry

export const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export function pointInRing(p: Point, ring: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
    const a = ring[i] as Point;
    const b = ring[k] as Point;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}

/** Distance from p to a polyline (or, with `closed`, a ring). */
export function distToPath(p: Point, path: readonly Point[], closed = false): number {
  let best = Infinity;
  const n = closed ? path.length : path.length - 1;
  for (let k = 0; k < n; k++) best = Math.min(best, distToSegment(p, path[k] as Point, path[(k + 1) % path.length] as Point));
  return best;
}

/** The point at distance `d` along a polyline, and the direction there. */
export function alongPath(path: readonly Point[], d: number): { p: Point; dir: Point } {
  let left = d;
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1] as Point;
    const b = path[k] as Point;
    const l = dist(a, b);
    if (left <= l || k === path.length - 1) {
      const t = l > 0 ? Math.min(1, left / l) : 0;
      return { p: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, dir: l > 0 ? { x: (b.x - a.x) / l, y: (b.y - a.y) / l } : { x: 1, y: 0 } };
    }
    left -= l;
  }
  return { p: path[0] as Point, dir: { x: 1, y: 0 } };
}

/**
 * The polyline moved sideways by `d` metres (positive = left of the direction of travel, in the
 * venue's y-down picture). Corners are mitred, with the mitre length limited.
 */
export function offsetLine(line: readonly Point[], d: number): Point[] {
  const seg = (k: number) => {
    const a = line[k] as Point;
    const b = line[k + 1] as Point;
    const l = dist(a, b) || 1;
    return { x: (b.y - a.y) / l, y: -(b.x - a.x) / l }; // left normal
  };
  return line.map((p, k) => {
    const n0 = k > 0 ? seg(k - 1) : seg(0);
    const n1 = k < line.length - 1 ? seg(k) : seg(line.length - 2);
    let nx = n0.x + n1.x;
    let ny = n0.y + n1.y;
    const l = Math.hypot(nx, ny) || 1;
    nx /= l;
    ny /= l;
    const miter = 1 / Math.max(0.5, nx * n0.x + ny * n0.y);
    return { x: p.x + nx * d * miter, y: p.y + ny * d * miter };
  });
}

/** Keeps the part of a ring on one side of a line (Sutherland–Hodgman against a half-plane). */
export function clipRingToSide(ring: readonly Point[], origin: Point, dir: Point, offset: number, side: 1 | -1): Point[] {
  // Signed distance from the line (left of `dir` is positive); inside is `offset` metres or more away on `side`.
  const s = (p: Point) => side * ((p.x - origin.x) * dir.y - (p.y - origin.y) * dir.x) - offset;
  const out: Point[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Point;
    const b = ring[(i + 1) % ring.length] as Point;
    const sa = s(a);
    const sb = s(b);
    if (sb >= 0) {
      if (sa < 0) out.push(cross(a, b, sa, sb));
      out.push(b);
    } else if (sa >= 0) out.push(cross(a, b, sa, sb));
  }
  return out;
}

function cross(a: Point, b: Point, sa: number, sb: number): Point {
  const t = sa / (sa - sb);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

export function ringArea(ring: readonly Point[]): number {
  let a = 0;
  for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) a += ((ring[k] as Point).x + (ring[i] as Point).x) * ((ring[k] as Point).y - (ring[i] as Point).y);
  return Math.abs(a) / 2;
}

/** An axis-aligned rectangle of w × d metres centred on p. */
export function rectAt(p: Point, w: number, d: number): Point[] {
  return [
    { x: p.x - w / 2, y: p.y - d / 2 },
    { x: p.x + w / 2, y: p.y - d / 2 },
    { x: p.x + w / 2, y: p.y + d / 2 },
    { x: p.x - w / 2, y: p.y + d / 2 },
  ];
}
