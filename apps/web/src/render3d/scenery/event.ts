/**
 * Event dressing (D-079 polish), decoration only:
 * - a stage in each destination (deck, truss, roof, LED screen, speaker stacks, coloured lights
 *   and, at night, light beams), on the edge farthest from the gates, kept inside the polygon;
 * - entrance arches with a banner over each gate group and screening line (pylons beyond the
 *   line ends, beam above head height, so lanes stay clear) and feather flags beside them;
 * - food stands and tents and a row of portable toilets on open walkable floor, away from lanes,
 *   sources, gate lines and the straight walking paths;
 * - security staff in hi-vis vests beside the lanes (one per two lanes).
 */

import * as THREE from "three";
import type { LaneLayout } from "@bottleneck/engine";
import type { Polygon } from "@bottleneck/schema";
import type { VenueInput } from "../contracts.ts";
import type { Pt } from "../map/geometry.ts";
import { LAYER } from "../map/style.ts";
import { hashString, rand01, Rng } from "./hash.ts";
import { short } from "./furniture.ts";
import type { LabelFaces } from "./labels.ts";
import { ColorSink, col, instanced, propMaterial, type Placement } from "./props.ts";
import { centroid, inPolygon, polygonArea, type SiteMap, type Spacing } from "./site.ts";

// ---------------------------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------------------------

export interface StagePlan {
  destinationId: string;
  /** Centre of the deck, the direction the stage faces (into the destination) and the size. */
  x: number;
  y: number;
  fx: number;
  fy: number;
  width: number;
  depth: number;
  /** Deck corners (venue), for tests. */
  corners: Pt[];
}

function fits(poly: Polygon, c: Pt, f: Pt, w: number, d: number, site: SiteMap): Pt[] | null {
  const r = { x: -f.y, y: f.x };
  const corners: Pt[] = [];
  for (const [sw, sd] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ] as const) {
    const p = { x: c.x + r.x * sw * (w / 2 + 1.2) + f.x * sd * (d / 2 + 0.8), y: c.y + r.y * sw * (w / 2 + 1.2) + f.y * sd * (d / 2 + 0.8) };
    if (!inPolygon(p, poly) || site.inObstacle(p)) return null;
    if (Math.abs(sw) === 1 && Math.abs(sd) === 1) corners.push({ x: c.x + r.x * sw * (w / 2) + f.x * sd * (d / 2), y: c.y + r.y * sw * (w / 2) + f.y * sd * (d / 2) });
  }
  return corners;
}

/** Places a stage in each destination: against the edge farthest from the gates (longer edges preferred), facing inwards. */
export function planStages(input: VenueInput, site: SiteMap): StagePlan[] {
  const out: StagePlan[] = [];
  const venue = input.venue;
  const ref: Pt[] = site.gatePoints.length > 0 ? site.gatePoints : input.lanes.length > 0 ? input.lanes.map((l) => l.service) : venue.sources.map((s) => s.position);
  for (const d of venue.destinations) {
    const ring = d.area.outer;
    if (ring.length < 3) continue;
    const area = Math.abs(polygonArea(ring));
    if (area < 120) continue;
    const s = Math.sign(polygonArea(ring)) || 1;
    const g = ref.length > 0 ? centroid(ref) : centroid(ring);
    const edges = [];
    let maxLen = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as Pt;
      const b = ring[(i + 1) % ring.length] as Pt;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 6) continue;
      maxLen = Math.max(maxLen, len);
      // Inward normal (opposite of the outward s · (dy, −dx)).
      edges.push({ a, b, len, f: { x: (-s * (b.y - a.y)) / len, y: (s * (b.x - a.x)) / len } });
    }
    const scored = edges
      .map((e) => {
        const m = { x: (e.a.x + e.b.x) / 2, y: (e.a.y + e.b.y) / 2 };
        return { e, m, score: Math.hypot(m.x - g.x, m.y - g.y) * (0.55 + 0.45 * (e.len / maxLen)) };
      })
      .sort((p, q) => q.score - p.score);
    let placed: StagePlan | null = null;
    for (const { e, m } of scored) {
      let w = Math.min(e.len * 0.7, 26);
      let dep = Math.min(w * 0.45, 11);
      for (let k = 0; k < 10 && w >= 5 && !placed; k++) {
        const c = { x: m.x + e.f.x * (dep / 2 + 1.5), y: m.y + e.f.y * (dep / 2 + 1.5) };
        const corners = fits(d.area, c, e.f, w, dep, site);
        if (corners) placed = { destinationId: d.id, x: c.x, y: c.y, fx: e.f.x, fy: e.f.y, width: w, depth: dep, corners };
        w *= 0.85;
        dep *= 0.85;
      }
      if (placed) break;
    }
    if (placed) out.push(placed);
  }
  return out;
}

const LIGHT_COLOURS = [0xff3fb4, 0x3fd8ff, 0xffb02e, 0x7c5cff, 0x34e07a, 0xff5a3c];

function buildStage(st: StagePlan, props: ColorSink, glow: ColorSink, beams: ColorSink, labels: LabelFaces, eventName: string): void {
  const f = { x: st.fx, y: st.fy };
  const r = { x: -f.y, y: f.x };
  const yaw = Math.atan2(-r.y, r.x); // local x along the stage width, local z along f
  const F = LAYER.destination;
  const at = (sw: number, sd: number): Pt => ({ x: st.x + r.x * sw + f.x * sd, y: st.y + r.y * sw + f.y * sd });
  const W = st.width;
  const D = st.depth;
  const deckH = 1.3;
  const trussH = Math.min(9, 5.5 + W * 0.12);
  const metal = 0xc9ced4;
  const dark = 0x1d2025;
  // Deck with a skirt and steps.
  props.box(W, deckH, D, st.x, F, st.y, yaw, 0x2a2d33);
  props.box(W + 0.05, 0.1, D + 0.05, st.x, F + deckH - 0.1, st.y, yaw, 0x3a3e45);
  for (const k of [0, 1, 2]) {
    const p = at(W / 2 - 1.2, D / 2 + 0.35 + k * 0.35);
    props.box(1.6, deckH - (k + 1) * 0.4, 0.35, p.x, F, p.y, yaw, 0x34373d);
  }
  // Truss towers at the four corners and the roof grid.
  const tw = 0.45;
  for (const sw of [-1, 1]) {
    for (const sd of [-1, 1]) {
      const p = at(sw * (W / 2 + 0.3), sd * (D / 2 - 0.2));
      props.box(tw, trussH, tw, p.x, F, p.y, yaw, metal);
      for (let y = 1; y < trussH; y += 1.2) props.box(tw + 0.08, 0.06, tw + 0.08, p.x, F + y, p.y, yaw, 0x9aa1a8);
    }
  }
  for (const sd of [-1, 1]) {
    const p = at(0, sd * (D / 2 - 0.2));
    props.box(W + 1.1, tw, tw, p.x, F + trussH, p.y, yaw, metal);
  }
  for (const sw of [-1, 1]) {
    const p = at(sw * (W / 2 + 0.3), 0);
    props.box(tw, tw, D, p.x, F + trussH, p.y, yaw, metal);
  }
  // Roof canopy.
  props.box(W + 1.4, 0.18, D + 0.8, st.x, F + trussH + tw, st.y, yaw, 0x2b2f36);
  // Back wall with an LED screen (glows).
  const back = at(0, -D / 2 + 0.25);
  props.box(W, trussH - deckH, 0.3, back.x, F + deckH, back.y, yaw, dark);
  const sw = W * 0.62;
  const sh = Math.min(trussH - deckH - 1.6, sw * 0.5);
  const scr = at(0, -D / 2 + 0.42);
  const top = new THREE.Color(0x6a3dff);
  const bottom = new THREE.Color(0x1ec8ff);
  const steps = 6;
  for (let k = 0; k < steps; k++) {
    const c = bottom.clone().lerp(top, k / (steps - 1));
    glow.box(sw, sh / steps, 0.05, scr.x, F + deckH + 0.8 + (k * sh) / steps, scr.y, yaw, c);
  }
  // Event name on a banner across the top truss, facing the audience.
  const ban = at(0, D / 2 - 0.2);
  const bw = Math.min(W * 0.75, 18);
  labels.add({ text: eventName, bg: 0x111318, fg: 0xffffff, aspect: bw / 1.1 }, new THREE.Vector3(ban.x + f.x * 0.3, F + trussH - 0.7, ban.y + f.y * 0.3), bw, 1.1, f.x, f.y, false);
  // Speaker stacks beside the deck and line arrays hung from the front truss.
  for (const s of [-1, 1]) {
    const p = at(s * (W / 2 + 1.6), D / 2 - 1.0);
    props.box(1.3, 2.8, 1.2, p.x, F, p.y, yaw, dark);
    props.box(1.0, 0.5, 0.05, p.x + f.x * 0.61, F + 0.5, p.y + f.y * 0.61, yaw, 0x34383f);
    props.box(1.0, 0.5, 0.05, p.x + f.x * 0.61, F + 1.4, p.y + f.y * 0.61, yaw, 0x34383f);
    const q = at(s * (W / 2 - 0.4), D / 2 - 0.2);
    props.box(0.9, 3.2, 0.8, q.x, F + trussH - 3.6, q.y, yaw, dark);
  }
  // Moving-head lights on the front truss, with beams towards the audience.
  const n = Math.max(3, Math.floor(W / 2.6));
  for (let k = 0; k < n; k++) {
    const t = -W / 2 + 0.8 + ((W - 1.6) * k) / Math.max(1, n - 1);
    const p = at(t, D / 2 - 0.2);
    const c = new THREE.Color(LIGHT_COLOURS[(k + Math.floor(st.x)) % LIGHT_COLOURS.length] as number);
    props.box(0.4, 0.35, 0.4, p.x, F + trussH - 0.6, p.y, yaw, 0x22252a);
    glow.box(0.3, 0.12, 0.3, p.x, F + trussH - 0.72, p.y, yaw, c);
    // Beam: a cone from the light to a spot on the floor in front of the stage.
    const spread = (k / Math.max(1, n - 1) - 0.5) * 1.2;
    const to = at(t + spread * 6, D / 2 + 9 + 4 * ((k % 3) / 2));
    const from = new THREE.Vector3(p.x, F + trussH - 0.75, p.y);
    const end = new THREE.Vector3(to.x, F, to.y);
    const len = from.distanceTo(end);
    const cone = new THREE.CylinderGeometry(0.12, 1.6, len, 10, 1, true);
    cone.translate(0, -len / 2, 0);
    // Fade towards the floor: vertex colours from the light colour at the top to black.
    const dir = end.clone().sub(from).normalize();
    cone.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir));
    cone.translate(from.x, from.y, from.z);
    addBeam(beams, cone, c, from, len);
  }
}

/** A beam cone with colours fading with distance from `apex` (additive: black adds nothing). */
function addBeam(sink: ColorSink, geo: THREE.BufferGeometry, c: THREE.Color, apex: THREE.Vector3, len: number): void {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.getAttribute("position");
  const v = new THREE.Vector3();
  const tmp = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const t = Math.min(1, v.distanceTo(apex) / len);
    tmp.copy(c).multiplyScalar((1 - t) * (1 - t));
    sink.positions.push(v.x, v.y, v.z);
    sink.normals.push(0, 1, 0);
    sink.colors.push(tmp.r, tmp.g, tmp.b);
  }
  if (g !== geo) g.dispose();
  geo.dispose();
}

// ---------------------------------------------------------------------------------------------
// Entrances: arches, banners and flags
// ---------------------------------------------------------------------------------------------

export interface ArchPlan {
  /** Pylon positions (beyond the line ends). */
  p: Pt;
  q: Pt;
  /** Outward direction (towards arriving people). */
  out: Pt;
  text: string;
}
export interface FlagPlan {
  x: number;
  y: number;
  colour: number;
}

const FLAG_COLOURS = [0xe63946, 0xf1c40f, 0x1d8fe1, 0xffffff];

export function planEntrances(input: VenueInput, site: SiteMap, spacing: Spacing): { arches: ArchPlan[]; flags: FlagPlan[] } {
  const arches: ArchPlan[] = [];
  const flags: FlagPlan[] = [];
  const elems = [...input.venue.screeningStages.map((s) => ({ id: s.id, line: s.line, text: short(s.name, 24) })), ...input.venue.gateGroups.map((g) => ({ id: g.id, line: g.line, text: short(g.name, 24) }))];
  for (const el of elems) {
    const { a, b } = el.line;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.5) continue;
    const d = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    const out = { x: d.y, y: -d.x };
    // Lanes may sit beyond the line ends (manual lanes): keep the pylons clear of every lane.
    let t0 = -1.0;
    let t1 = len + 1.0;
    for (const l of input.lanes) {
      if (l.elementId !== el.id) continue;
      const t = (l.service.x - a.x) * d.x + (l.service.y - a.y) * d.y;
      t0 = Math.min(t0, t - 1.4);
      t1 = Math.max(t1, t + 1.4);
    }
    if (t1 - t0 <= 42) {
      const p = { x: a.x + d.x * t0, y: a.y + d.y * t0 };
      const q = { x: a.x + d.x * t1, y: a.y + d.y * t1 };
      arches.push({ p, q, out, text: el.text });
      spacing.take(p, 0.6);
      spacing.take(q, 0.6);
    }
    const rng = new Rng(hashString(el.id));
    for (const [end, sgn] of [
      [{ x: a.x + d.x * t0, y: a.y + d.y * t0 }, -1],
      [{ x: a.x + d.x * t1, y: a.y + d.y * t1 }, 1],
    ] as const) {
      for (let k = 0; k < 3; k++) {
        const p = { x: end.x + d.x * sgn * (3 + 1.8 * k) + out.x * 0.8, y: end.y + d.y * sgn * (3 + 1.8 * k) + out.y * 0.8 };
        if (!site.inWalkable(p) || site.inObstacle(p, 0.4) || site.laneDistance(p, 3) < 1.2 || !spacing.claim(p, 0.5)) break;
        flags.push({ x: p.x, y: p.y, colour: FLAG_COLOURS[(k + Math.floor(rng.next() * 4)) % FLAG_COLOURS.length] as number });
      }
    }
  }
  return { arches, flags };
}

function buildArch(a: ArchPlan, props: ColorSink, labels: LabelFaces): void {
  const F = LAYER.floor;
  const H = 4.6;
  const brand = 0x0f4c81;
  const yaw = Math.atan2(-(a.q.y - a.p.y), a.q.x - a.p.x);
  for (const p of [a.p, a.q]) {
    props.box(0.55, H + 1.0, 0.55, p.x, F, p.y, yaw, brand);
    props.box(0.7, 0.25, 0.7, p.x, F, p.y, yaw, 0x2b3036);
  }
  props.beam(a.p, a.q, F + H, 1.0, 0.4, brand);
  const len = Math.hypot(a.q.x - a.p.x, a.q.y - a.p.y);
  const c = { x: (a.p.x + a.q.x) / 2, y: (a.p.y + a.q.y) / 2 };
  const w = Math.max(1, len - 1.0);
  labels.add({ text: a.text, bg: brand, fg: 0xffffff, aspect: w / 0.8 }, new THREE.Vector3(c.x + a.out.x * 0.21, F + H + 0.5, c.y + a.out.y * 0.21), w, 0.8, a.out.x, a.out.y, false);
  labels.add({ text: "WELCOME", bg: brand, fg: 0xffffff, aspect: w / 0.8 }, new THREE.Vector3(c.x - a.out.x * 0.21, F + H + 0.5, c.y - a.out.y * 0.21), w, 0.8, -a.out.x, -a.out.y, false);
}

function buildFlag(f: FlagPlan, props: ColorSink): void {
  const F = LAYER.floor;
  props.cylinder(0.05, 0.035, 4.6, f.x, F, f.y, 0xd0d4d8, 6);
  props.box(0.5, 0.08, 0.5, f.x, F, f.y, 0, 0x2b3036);
  // A feather flag: a tall narrow panel beside the pole.
  props.box(0.04, 3.0, 0.75, f.x, F + 1.4, f.y + 0.4, 0, f.colour);
}

// ---------------------------------------------------------------------------------------------
// Food stands, tents and toilets
// ---------------------------------------------------------------------------------------------

export interface StandPlan {
  kind: "tent" | "truck" | "toilets";
  x: number;
  y: number;
  /** Direction the front faces (towards the nearest walking path). */
  fx: number;
  fy: number;
  seed: number;
}

/** Whether a stand of radius r can stand at p: open floor, away from lanes, paths, sources and gate lines. */
export function standSiteOk(site: SiteMap, p: Pt, r: number): boolean {
  // Cheap line checks first, polygon tests last.
  if (site.laneDistance(p, 10) < 8) return false;
  if (site.lineDistance(p, 12) < 10) return false;
  if (site.sourceDistance(p, 12) < 10) return false;
  if (site.pathDistance(p, 8) < r + 3.5) return false;
  if (site.roadDistance(p, r + 2) < r + 1.5) return false;
  if (!site.deepInWalkable(p, r)) return false;
  if (site.inObstacle(p, r) || site.inDestination(p, r + 1) || site.inLot(p, r)) return false;
  return true;
}

export function planStands(site: SiteMap, spacing: Spacing, seed: number): StandPlan[] {
  const total = site.walkableArea;
  if (total < 400) return [];
  const wantStands = Math.max(2, Math.min(4, Math.round(total / 6000)));
  const wantToilets = total > 6000 ? 2 : 1;
  const step = Math.max(5, Math.sqrt(total / 2500));
  const cands: { p: Pt; dPath: number; h: number }[] = [];
  site.walk.items.forEach((a, ai) => {
    const b = a.box;
    for (let y = Math.ceil(b.minY / step) * step; y <= b.maxY; y += step) {
      for (let x = Math.ceil(b.minX / step) * step; x <= b.maxX; x += step) {
        const h = rand01(seed, ai, Math.round(x / step), Math.round(y / step));
        const p = { x: x + (h - 0.5) * step * 0.6, y: y + (rand01(seed + 1, Math.round(x), Math.round(y)) - 0.5) * step * 0.6 };
        if (!standSiteOk(site, p, 3.2)) continue;
        cands.push({ p, dPath: site.pathDistance(p, 40), h });
      }
    }
  });
  const out: StandPlan[] = [];
  const face = (p: Pt): Pt => {
    const q = site.nearestPathPoint(p, 80);
    if (!q) return { x: 1, y: 0 };
    const l = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    return { x: (q.x - p.x) / l, y: (q.y - p.y) / l };
  };
  // Stands like to be near (but off) the walking lines; toilets prefer quieter spots.
  const byStand = [...cands].sort((a, b) => Math.abs(a.dPath - 10) + a.h * 2 - (Math.abs(b.dPath - 10) + b.h * 2));
  let made = 0;
  for (const c of byStand) {
    if (made >= wantStands) break;
    if (!spacing.free(c.p, 7)) continue;
    spacing.take(c.p, 7);
    const f = face(c.p);
    out.push({ kind: made % 2 === 0 ? "tent" : "truck", x: c.p.x, y: c.p.y, fx: f.x, fy: f.y, seed: Math.floor(c.h * 1e6) });
    made++;
  }
  const byQuiet = [...cands].sort((a, b) => Math.min(b.dPath, 30) - b.h - (Math.min(a.dPath, 30) - a.h));
  let toilets = 0;
  for (const c of byQuiet) {
    if (toilets >= wantToilets) break;
    if (!spacing.free(c.p, 7)) continue;
    spacing.take(c.p, 7);
    const f = face(c.p);
    out.push({ kind: "toilets", x: c.p.x, y: c.p.y, fx: f.x, fy: f.y, seed: Math.floor(c.h * 1e6) });
    toilets++;
  }
  return out;
}

const AWNINGS = [0xd62839, 0x1d8fe1, 0x2a9d48, 0xf4a300, 0x7b3fa0];

function buildStand(s: StandPlan, props: ColorSink, glow: ColorSink): void {
  const F = LAYER.floor;
  const f = { x: s.fx, y: s.fy };
  const r = { x: -f.y, y: f.x };
  const yaw = Math.atan2(-r.y, r.x); // local x across the front, local z towards f
  const at = (sx: number, sz: number): Pt => ({ x: s.x + r.x * sx + f.x * sz, y: s.y + r.y * sx + f.y * sz });
  const colour = AWNINGS[s.seed % AWNINGS.length] as number;
  if (s.kind === "tent") {
    // A 4 m pagoda tent with a counter.
    for (const sx of [-2, 2]) for (const sz of [-2, 2]) {
      const p = at(sx * 0.95, sz * 0.95);
      props.cylinder(0.05, 0.05, 2.4, p.x, F, p.y, 0xd8dce0, 6);
    }
    props.box(4, 0.35, 4, s.x, F + 2.3, s.y, yaw, colour);
    const roof = new THREE.ConeGeometry(2.95, 1.6, 4, 1);
    roof.rotateY(Math.PI / 4);
    roof.translate(0, F + 2.65 + 0.8, 0);
    roof.rotateY(yaw);
    roof.translate(s.x, 0, s.y);
    props.add(roof, 0xf4f4f2);
    const c = at(0, 1.5);
    props.box(3.4, 1.0, 0.7, c.x, F, c.y, yaw, 0xf0ece4);
    props.box(3.5, 0.06, 0.8, c.x, F + 1.0, c.y, yaw, 0x8a5a33);
    const back = at(0, -1.4);
    props.box(3.2, 1.4, 0.8, back.x, F, back.y, yaw, 0xb8bec4);
    glow.box(2.6, 0.05, 0.08, s.x, F + 2.2, s.y, yaw, 0xfff0d0);
  } else if (s.kind === "truck") {
    // A food truck: cab, box with a hatch and awning, serving side towards f.
    const body = 0xe9e4da;
    props.box(5.2, 2.7, 2.3, s.x, F + 0.45, s.y, yaw, body);
    const cab = at(3.1, 0);
    props.box(1.4, 2.0, 2.2, cab.x, F + 0.45, cab.y, yaw, colour);
    for (const sx of [-1.7, 1.6, 3.1]) {
      for (const sz of [-1.05, 1.05]) {
        const w = at(sx, sz);
        props.box(0.7, 0.7, 0.25, w.x, F + 0.1, w.y, yaw, 0x1c1f23);
      }
    }
    const hatch = at(-0.2, 1.16);
    props.box(3.4, 1.0, 0.04, hatch.x, F + 1.5, hatch.y, yaw, 0x2a3138);
    glow.box(3.2, 0.8, 0.02, hatch.x + f.x * 0.03, F + 1.6, hatch.y + f.y * 0.03, yaw, 0xffe0a8);
    const aw = at(-0.2, 1.8);
    props.box(3.8, 0.08, 1.3, aw.x, F + 2.6, aw.y, yaw, colour);
    const st = at(-0.2, 1.4);
    props.box(3.4, 0.08, 0.4, st.x, F + 1.35, st.y, yaw, 0x8a5a33);
    const stripe = at(0, 1.16);
    props.box(5.2, 0.25, 0.03, stripe.x, F + 0.8, stripe.y, yaw, colour);
  } else {
    // A row of four portable toilets, doors towards f.
    const colours = [0x2f6db5, 0x2f6db5, 0x2a8c5a, 0x2f6db5];
    for (let k = 0; k < 4; k++) {
      const p = at((k - 1.5) * 1.3, 0);
      props.box(1.2, 2.25, 1.2, p.x, F, p.y, yaw, colours[k] as number);
      props.box(1.25, 0.12, 1.25, p.x, F + 2.25, p.y, yaw, 0xf2f2f2);
      const door = at((k - 1.5) * 1.3, 0.61);
      props.box(0.8, 1.9, 0.03, door.x, F + 0.1, door.y, yaw, 0x245a96);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Security staff
// ---------------------------------------------------------------------------------------------

export interface StaffPlan {
  x: number;
  y: number;
  yaw: number;
}

/** One steward per two lanes of each gate group and screening stage, between the pair just past the service point, facing the queue. */
export function planStaff(lanes: readonly LaneLayout[], site: SiteMap): StaffPlan[] {
  const byElement = new Map<string, LaneLayout[]>();
  for (const l of lanes) {
    if (l.elementKind === "payStation") continue;
    const list = byElement.get(l.elementId) ?? [];
    list.push(l);
    byElement.set(l.elementId, list);
  }
  const out: StaffPlan[] = [];
  for (const id of [...byElement.keys()].sort()) {
    const list = (byElement.get(id) as LaneLayout[]).slice().sort((a, b) => a.laneIndex - b.laneIndex);
    for (let k = 0; k < list.length; k += 2) {
      const a = list[k] as LaneLayout;
      const b = list[k + 1];
      const dx = a.service.x - a.queueTail.x;
      const dy = a.service.y - a.queueTail.y;
      const len = Math.hypot(dx, dy) || 1;
      const u = { x: dx / len, y: dy / len };
      let p: Pt;
      if (b) p = { x: (a.service.x + b.service.x) / 2 + u.x * 1.4, y: (a.service.y + b.service.y) / 2 + u.y * 1.4 };
      else {
        const n = { x: -u.y, y: u.x };
        p = { x: a.service.x + u.x * 1.4 + n.x * 0.9, y: a.service.y + u.y * 1.4 + n.y * 0.9 };
      }
      if (site.inObstacle(p, 0.2)) continue;
      // Facing the queue (−u).
      out.push({ x: p.x, y: p.y, yaw: Math.atan2(u.y, -u.x) });
    }
  }
  return out;
}

/** A standing person in a hi-vis vest (faces local +x), about 1.8 m tall. */
function stewardTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  const trousers = 0x232a36;
  const vest = 0xd4f000;
  const stripe = 0xe8eef2;
  const skin = 0xd9a07c;
  for (const z of [-0.11, 0.11]) s.box(0.16, 0.85, 0.15, 0, 0, z, 0, trousers);
  s.box(0.26, 0.62, 0.44, 0, 0.85, 0, 0, vest);
  s.box(0.27, 0.06, 0.45, 0, 1.05, 0, 0, stripe);
  s.box(0.27, 0.06, 0.45, 0, 1.25, 0, 0, stripe);
  for (const z of [-0.28, 0.28]) s.box(0.13, 0.6, 0.12, 0, 0.88, z, 0, 0x2b3140);
  s.box(0.2, 0.24, 0.2, 0, 1.5, 0, 0, skin);
  s.box(0.24, 0.07, 0.24, 0.02, 1.72, 0, 0, 0x1b1f27);
  return s.geometry();
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

export interface EventPlan {
  stages: StagePlan[];
  arches: ArchPlan[];
  flags: FlagPlan[];
  stands: StandPlan[];
  staff: StaffPlan[];
}

export interface EventParts {
  setNight(level: number): void;
}

/** Adds the event dressing: static props to `props`, lights to `glow`, beams as their own additive mesh, stewards instanced. */
export function buildEvent(plan: EventPlan, input: VenueInput, group: THREE.Group, props: ColorSink, glow: ColorSink, labels: LabelFaces): EventParts {
  const beams = new ColorSink();
  const eventName = short(input.venue.name, 28);
  for (const st of plan.stages) buildStage(st, props, glow, beams, labels, eventName);
  for (const a of plan.arches) buildArch(a, props, labels);
  for (const f of plan.flags) buildFlag(f, props);
  for (const s of plan.stands) buildStand(s, props, glow);
  let beamMat: THREE.MeshBasicMaterial | null = null;
  let beamMesh: THREE.Mesh | null = null;
  if (!beams.empty) {
    beamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: true });
    beamMesh = new THREE.Mesh(beams.geometry(), beamMat);
    beamMesh.name = "stage-beams";
    beamMesh.renderOrder = 3;
    beamMesh.visible = false;
    beamMesh.matrixAutoUpdate = false;
    group.add(beamMesh);
  }
  const staffMat = propMaterial({ roughness: 0.8 });
  const staff = instanced(
    stewardTemplate(),
    staffMat,
    plan.staff.map((s): Placement => ({ x: s.x, y: s.y, base: LAYER.floor, yaw: s.yaw, scale: 1, tint: col(0xffffff) })),
    "security-staff",
    true,
  );
  if (staff) group.add(staff);
  else staffMat.dispose();
  return {
    setNight(level) {
      const n = Math.max(0, Math.min(1, level));
      if (beamMat && beamMesh) {
        beamMat.opacity = 0.32 * Math.max(0, (n - 0.15) / 0.85);
        beamMesh.visible = beamMat.opacity > 0.005;
      }
    },
  };
}
