/**
 * Street furniture (D-079 polish): street lamps along the walkable edges, roads and car parks
 * (instanced posts, heads that glow with `setNight`, and soft light pools on the ground that fade
 * in at night), benches with bins along the walkable edges, bollards where a walkway meets a road
 * and at car-park walking exits, and signposts at gates ("GATE 1"), screening, car parks ("P")
 * and sources (a bus or tram stop sign). Decoration only.
 */

import * as THREE from "three";
import type { VenueInput } from "../contracts.ts";
import type { Pt } from "../map/geometry.ts";
import { LAYER } from "../map/style.ts";
import { rand01 } from "./hash.ts";
import type { LabelFaces, LabelSpec } from "./labels.ts";
import { ColorSink, instanced, propMaterial, type Placement } from "./props.ts";
import { centroid, segDist, type SiteMap, type Spacing } from "./site.ts";
import { lightPoolTexture } from "./textures.ts";

export interface LampPlan {
  x: number;
  y: number;
  /** Direction the arm reaches (unit, venue). */
  ax: number;
  ay: number;
  kind: "walk" | "road" | "lot";
}
export interface SignPlan {
  x: number;
  y: number;
  /** Direction the face looks (venue). */
  fx: number;
  fy: number;
  pole: number;
  label: LabelSpec;
  /** Face size (metres). */
  w: number;
  h: number;
  /** Optional second, smaller panel under the first. */
  sub?: LabelSpec;
}
export interface FurniturePlan {
  lamps: LampPlan[];
  benches: { x: number; y: number; yaw: number }[];
  bins: { x: number; y: number }[];
  bollards: { x: number; y: number }[];
  signs: SignPlan[];
}

const LAMP_HEIGHT = 6;
const ARM = 1.2;
const MAX_LAMPS = 700;
const MAX_BOLLARDS = 900;
const MAX_BENCHES = 300;

/** The edges of a ring with outward normals (y-down picture, any winding). */
function ringEdges(ring: readonly Pt[]): { a: Pt; b: Pt; len: number; o: Pt; e: Pt; s: number }[] {
  let a2 = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a2 += (ring[j] as Pt).x * (ring[i] as Pt).y - (ring[i] as Pt).x * (ring[j] as Pt).y;
  const s = Math.sign(a2) || 1;
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Pt;
    const b = ring[(i + 1) % ring.length] as Pt;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.5) continue;
    out.push({ a, b, len, o: { x: (s * (b.y - a.y)) / len, y: (-s * (b.x - a.x)) / len }, e: { x: (b.x - a.x) / len, y: (b.y - a.y) / len }, s });
  }
  return out;
}

/** Calls `fn` at every `step` metres along a polyline (closed ring or open line), from `start`. */
function along(edges: readonly { a: Pt; len: number; e: Pt }[], step: number, start: number, fn: (p: Pt, edge: number, k: number) => void): void {
  let acc = 0;
  let next = start;
  let k = 0;
  edges.forEach((ed, i) => {
    while (next <= acc + ed.len) {
      const t = next - acc;
      fn({ x: ed.a.x + ed.e.x * t, y: ed.a.y + ed.e.y * t }, i, k++);
      next += step;
    }
    acc += ed.len;
  });
}

function lineEdges(points: readonly Pt[]): { a: Pt; b: Pt; len: number; e: Pt; n: Pt }[] {
  const out = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Pt;
    const b = points[i] as Pt;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.5) continue;
    const e = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    out.push({ a, b, len, e, n: { x: -e.y, y: e.x } });
  }
  return out;
}

export function planFurniture(input: VenueInput, site: SiteMap, spacing: Spacing, seed: number): FurniturePlan {
  const { venue, vehicleLayout } = input;
  const plan: FurniturePlan = { lamps: [], benches: [], bins: [], bollards: [], signs: [] };
  const crossings = vehicleLayout?.crossings ?? [];
  const nearCrossing = (p: Pt, d: number) => crossings.some((c) => segDist(p, c.a, c.b) < c.width / 2 + d);
  const okOnFloor = (p: Pt, clearLane: number) => site.inWalkable(p) && !site.inObstacle(p, 0.6) && !site.inDestination(p, 0.3) && site.laneDistance(p, clearLane + 1) > clearLane && site.lineDistance(p, 4) > 3 && site.roadDistance(p, 2) > 0.6;

  // ---- Along the real outer edges of the walkable floors (where the floor ends).
  site.walk.items.forEach((area, ai) => {
    const edges = ringEdges(area.poly.outer);
    const isRealEdge = (p: Pt, o: Pt) => !site.inWalkable({ x: p.x + o.x * 2, y: p.y + o.y * 2 });
    along(edges, 24, 6, (q, ei) => {
      if (plan.lamps.length >= MAX_LAMPS) return;
      const ed = edges[ei] as (typeof edges)[number];
      if (!isRealEdge(q, ed.o)) return;
      const p = { x: q.x - ed.o.x * 0.8, y: q.y - ed.o.y * 0.8 };
      if (!okOnFloor(p, 2) || !spacing.claim(p, 2.5)) return;
      plan.lamps.push({ x: p.x, y: p.y, ax: -ed.o.x, ay: -ed.o.y, kind: "walk" });
    });
    along(edges, 24, 18, (q, ei, k) => {
      if (plan.benches.length >= MAX_BENCHES || rand01(seed, ai, k, 1) > 0.75) return;
      const ed = edges[ei] as (typeof edges)[number];
      if (!isRealEdge(q, ed.o)) return;
      const p = { x: q.x - ed.o.x * 0.9, y: q.y - ed.o.y * 0.9 };
      if (!okOnFloor(p, 3) || site.pathDistance(p, 3) < 2 || !spacing.claim(p, 1.2)) return;
      // Bench along the edge, seat facing into the floor (local +z inward).
      const yaw = Math.atan2(-ed.e.y, ed.e.x) + (ed.s > 0 ? 0 : Math.PI);
      plan.benches.push({ x: p.x, y: p.y, yaw });
      const bin = { x: p.x + ed.e.x * 1.9, y: p.y + ed.e.y * 1.9 };
      if (okOnFloor(bin, 3) && spacing.claim(bin, 0.5)) plan.bins.push(bin);
    });
    // Bollards where the walkway borders a road (not across crossings).
    along(edges, 2.2, 1.1, (q, ei) => {
      if (plan.bollards.length >= MAX_BOLLARDS) return;
      const ed = edges[ei] as (typeof edges)[number];
      if (!isRealEdge(q, ed.o)) return;
      if (site.roadDistance({ x: q.x + ed.o.x * 1.0, y: q.y + ed.o.y * 1.0 }, 3) > 1.5) return;
      const p = { x: q.x - ed.o.x * 0.35, y: q.y - ed.o.y * 0.35 };
      if (nearCrossing(p, 2.5) || site.laneDistance(p, 3) < 1.5 || site.inObstacle(p, 0.3) || !spacing.claim(p, 0.3)) return;
      plan.bollards.push(p);
    });
  });

  // ---- Roads: one row of lamps beside each road.
  const roads = vehicleLayout ? vehicleLayout.roads.map((r) => ({ points: r.points, half: (Math.max(1, r.laneCount) * vehicleLayout.laneWidth * (r.direction === "twoWay" ? 2 : 1)) / 2 })) : (venue.roads ?? []).map((r) => ({ points: r.points, half: (Math.max(1, r.laneCount) * 3 * (r.direction === "twoWay" ? 2 : 1)) / 2 }));
  roads.forEach((r, ri) => {
    const edges = lineEdges(r.points);
    along(edges, 30, 8 + 10 * rand01(seed, ri, 2), (q, ei) => {
      if (plan.lamps.length >= MAX_LAMPS) return;
      const ed = edges[ei] as (typeof edges)[number];
      for (const side of [1, -1]) {
        const p = { x: q.x + ed.n.x * side * (r.half + 1.3), y: q.y + ed.n.y * side * (r.half + 1.3) };
        if (site.roadDistance(p, 2) < 0.6 || site.inObstacle(p, 0.5) || site.laneDistance(p, 3) < 2 || site.inLot(p) || nearCrossing(p, 2)) continue;
        if (!spacing.claim(p, 5)) continue;
        plan.lamps.push({ x: p.x, y: p.y, ax: -ed.n.x * side, ay: -ed.n.y * side, kind: "road" });
        break;
      }
    });
  });

  // ---- Car parks: lamps just inside the outline (clear of stalls and aisles), bollards at the walking exit, a P sign at each entry.
  const lots = vehicleLayout?.lots ?? [];
  for (const lot of lots) {
    const c = centroid(lot.outline);
    const edges = ringEdges(lot.outline);
    const stallClear = (p: Pt) => lot.stalls.every((s) => Math.hypot(s.x - p.x, s.y - p.y) > 2.4);
    along(edges, 28, 10, (q, ei) => {
      if (plan.lamps.length >= MAX_LAMPS) return;
      const ed = edges[ei] as (typeof edges)[number];
      const p = { x: q.x - ed.o.x * 0.9, y: q.y - ed.o.y * 0.9 };
      if (!stallClear(p) || site.roadDistance(p, 2) < 0.3 || site.inObstacle(p, 0.4) || !spacing.claim(p, 4)) return;
      const dl = Math.hypot(c.x - p.x, c.y - p.y) || 1;
      plan.lamps.push({ x: p.x, y: p.y, ax: (c.x - p.x) / dl, ay: (c.y - p.y) / dl, kind: "lot" });
    });
    const w = lot.walkingExit;
    const dl = Math.hypot(w.x - c.x, w.y - c.y) || 1;
    const across = { x: -(w.y - c.y) / dl, y: (w.x - c.x) / dl };
    for (const k of [-2.5, -1.7, 1.7, 2.5]) {
      const p = { x: w.x + across.x * k, y: w.y + across.y * k };
      if (!site.inObstacle(p, 0.2) && site.roadDistance(p, 2) > 0.3 && spacing.claim(p, 0.3)) plan.bollards.push(p);
    }
  }
  const lotName = new Map(lots.map((l) => [l.id, l.name]));
  for (const b of vehicleLayout?.barriers ?? []) {
    if (b.kind !== "entry") continue;
    const hl = Math.hypot(b.heading.x, b.heading.y) || 1;
    const h = { x: b.heading.x / hl, y: b.heading.y / hl };
    const right = { x: -h.y, y: h.x };
    const off = (b.laneCount * (vehicleLayout?.laneWidth ?? 3)) / 2 + 1.6;
    for (const side of [1, -1]) {
      const p = { x: b.stopLine.x - h.x * 9 + right.x * side * off, y: b.stopLine.y - h.y * 9 + right.y * side * off };
      if (site.roadDistance(p, 2) < 0.4 || site.inObstacle(p, 0.3) || !spacing.claim(p, 0.8)) continue;
      const name = (b.lotId ? lotName.get(b.lotId) : undefined) ?? "Car park";
      plan.signs.push({ x: p.x, y: p.y, fx: -h.x, fy: -h.y, pole: 2.2, label: { text: "P", bg: 0x1f5fbf, fg: 0xffffff, aspect: 1 }, w: 0.9, h: 0.9, sub: { text: short(name, 18), bg: 0xffffff, fg: 0x1f3a66, aspect: 3.2 } });
      break;
    }
  }

  // ---- Gates and screening: a signpost beyond one end of the line, facing arriving people.
  const elems = [...venue.gateGroups.map((g, i) => ({ line: g.line, text: `GATE ${i + 1}`, bg: 0x0f4c81 })), ...venue.screeningStages.map((s) => ({ line: s.line, text: "SECURITY", bg: 0x7a2e8c }))];
  for (const el of elems) {
    const { a, b } = el.line;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.5) continue;
    const d = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    const out = { x: d.y, y: -d.x };
    for (const [end, sgn] of [
      [a, -1],
      [b, 1],
    ] as const) {
      const p = { x: end.x + d.x * sgn * 2.6 + out.x * 2.2, y: end.y + d.y * sgn * 2.6 + out.y * 2.2 };
      if (site.inObstacle(p, 0.3) || site.laneDistance(p, 2) < 0.8 || !spacing.claim(p, 0.6)) continue;
      plan.signs.push({ x: p.x, y: p.y, fx: out.x, fy: out.y, pole: 2.6, label: { text: el.text, bg: el.bg, fg: 0xffffff, aspect: 3 }, w: 1.5, h: 0.5 });
      break;
    }
  }

  // ---- Sources: a stop sign beside the shelter.
  const bc = { x: (site.gatePoints[0]?.x ?? 0), y: site.gatePoints[0]?.y ?? 0 };
  for (const s of venue.sources) {
    const p0 = s.position;
    const name = s.name;
    const text = /tram/i.test(name) ? "TRAM" : /bus/i.test(name) ? "BUS" : /metro|subway|underground/i.test(name) ? "METRO" : /train|rail|station/i.test(name) ? "TRAIN" : /taxi/i.test(name) ? "TAXI" : "ENTRY";
    const dl = Math.hypot(bc.x - p0.x, bc.y - p0.y) || 1;
    const f = site.gatePoints.length > 0 ? { x: (bc.x - p0.x) / dl, y: (bc.y - p0.y) / dl } : { x: 1, y: 0 };
    const n = { x: -f.y, y: f.x };
    for (const side of [1, -1]) {
      const p = { x: p0.x + n.x * side * 2.3 - f.x * 0.6, y: p0.y + n.y * side * 2.3 - f.y * 0.6 };
      if (site.inObstacle(p, 0.3) || !spacing.claim(p, 0.5)) continue;
      plan.signs.push({ x: p.x, y: p.y, fx: f.x, fy: f.y, pole: 2.5, label: { text, bg: text === "ENTRY" ? 0x0f766e : 0x1d6b2f, fg: 0xffffff, aspect: 1, round: true }, w: 0.75, h: 0.75 });
      break;
    }
  }
  return plan;
}

export function short(s: string, n: number): string {
  const t = s.toUpperCase().trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
}

function lampTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.cylinder(0.2, 0.17, 0.45, 0, 0, 0, 0x2f343a, 8);
  s.cylinder(0.09, 0.06, LAMP_HEIGHT, 0, 0, 0, 0x3b4148, 8);
  s.box(ARM + 0.1, 0.08, 0.08, ARM / 2, LAMP_HEIGHT - 0.12, 0, 0, 0x3b4148);
  s.box(0.6, 0.14, 0.3, ARM, LAMP_HEIGHT - 0.2, 0, 0, 0x2b3036);
  return s.geometry();
}
function lampHeadTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.box(0.5, 0.04, 0.22, ARM, LAMP_HEIGHT - 0.24, 0, 0, 0xfff1d0);
  return s.geometry();
}
function benchTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  const wood = 0xa8743f;
  const metal = 0x3b4148;
  for (const x of [-0.75, 0.75]) {
    s.box(0.07, 0.44, 0.5, x, 0, 0, 0, metal);
    s.box(0.07, 0.5, 0.07, x, 0.44, -0.22, 0, metal);
  }
  s.box(1.8, 0.06, 0.2, 0, 0.44, 0.12, 0, wood);
  s.box(1.8, 0.06, 0.2, 0, 0.44, -0.11, 0, wood);
  s.box(1.8, 0.14, 0.05, 0, 0.62, -0.24, 0, wood);
  s.box(1.8, 0.14, 0.05, 0, 0.8, -0.24, 0, wood);
  return s.geometry();
}
function binTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.cylinder(0.24, 0.26, 0.85, 0, 0, 0, 0x2e5b3c, 10);
  s.cylinder(0.28, 0.28, 0.06, 0, 0.85, 0, 0x1f2328, 10);
  return s.geometry();
}
function bollardTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.cylinder(0.1, 0.1, 0.72, 0, 0, 0, 0x3a4048, 8);
  s.cylinder(0.105, 0.105, 0.08, 0, 0.72, 0, 0xe9ecef, 8);
  s.cylinder(0.1, 0.07, 0.12, 0, 0.8, 0, 0x3a4048, 8);
  return s.geometry();
}
function poleTemplate(): THREE.BufferGeometry {
  const s = new ColorSink();
  s.cylinder(0.045, 0.045, 1, 0, 0, 0, 0x8d949c, 6);
  return s.geometry();
}

export interface FurnitureParts {
  setNight(level: number): void;
}

/** Builds the furniture meshes; sign faces go into `labels`. */
export function buildFurniture(plan: FurniturePlan, group: THREE.Group, labels: LabelFaces, glowMat: THREE.MeshBasicMaterial): FurnitureParts {
  const mat = propMaterial({ roughness: 0.6, metalness: 0.25 });
  let used = false;
  const add = (m: THREE.InstancedMesh | null) => {
    if (m) {
      group.add(m);
      used = true;
    }
  };
  const base = LAYER.floor;
  const yawOfDir = (x: number, y: number) => Math.atan2(-y, x);
  add(instanced(lampTemplate(), mat, plan.lamps.map((l) => ({ x: l.x, y: l.y, base: l.kind === "walk" ? base : LAYER.ground, yaw: yawOfDir(l.ax, l.ay), scale: 1 })), "lamp-posts"));
  const heads = instanced(lampHeadTemplate(), glowMat, plan.lamps.map((l) => ({ x: l.x, y: l.y, base: l.kind === "walk" ? base : LAYER.ground, yaw: yawOfDir(l.ax, l.ay), scale: 1 })), "lamp-heads", false);
  if (heads) group.add(heads);

  // Light pools under the heads (additive, only at night).
  let poolMat: THREE.MeshBasicMaterial | null = null;
  if (plan.lamps.length > 0) {
    poolMat = new THREE.MeshBasicMaterial({ map: lightPoolTexture(), color: new THREE.Color(1, 0.86, 0.62), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -14, polygonOffsetUnits: -14 });
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const pools = instanced(geo, poolMat, plan.lamps.map((l) => ({ x: l.x + l.ax * ARM, y: l.y + l.ay * ARM, base: LAYER.marking + 0.01, yaw: 0, scale: 11 })), "lamp-pools", false);
    if (pools) {
      pools.receiveShadow = false;
      pools.renderOrder = 2;
      pools.visible = false;
      group.add(pools);
    }
  }
  add(instanced(benchTemplate(), mat, plan.benches.map((b) => ({ x: b.x, y: b.y, base, yaw: b.yaw, scale: 1 })), "benches"));
  add(instanced(binTemplate(), mat, plan.bins.map((b) => ({ x: b.x, y: b.y, base, yaw: 0, scale: 1 })), "bins"));
  add(instanced(bollardTemplate(), mat, plan.bollards.map((b) => ({ x: b.x, y: b.y, base, yaw: 0, scale: 1 })), "bollards"));
  const poles: Placement[] = [];
  for (const s of plan.signs) {
    poles.push({ x: s.x, y: s.y, base: LAYER.ground, yaw: 0, scale: 1, scaleY: s.pole + s.h + (s.sub ? s.h * 0.45 : 0) });
    const top = LAYER.ground + s.pole + (s.sub ? s.h * 0.45 : 0);
    const fl = Math.hypot(s.fx, s.fy) || 1;
    const off = { x: (s.fx / fl) * 0.06, y: (s.fy / fl) * 0.06 };
    labels.add(s.label, new THREE.Vector3(s.x + off.x, top + s.h / 2, s.y + off.y), s.w, s.h, s.fx, s.fy);
    if (s.sub) labels.add(s.sub, new THREE.Vector3(s.x + off.x, top - s.h * 0.22, s.y + off.y), s.w * 1.4, s.h * 0.42, s.fx, s.fy);
  }
  add(instanced(poleTemplate(), mat, poles, "sign-posts"));
  if (!used) mat.dispose();

  return {
    setNight(level) {
      const n = Math.max(0, Math.min(1, level));
      if (poolMat) {
        poolMat.opacity = 0.55 * n;
        const pools = group.getObjectByName("lamp-pools");
        if (pools) pools.visible = n > 0.02;
      }
    },
  };
}
