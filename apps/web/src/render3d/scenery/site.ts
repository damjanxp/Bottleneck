/**
 * Where things are on the venue ground, for placing scenery (D-079 polish): walkable floors,
 * obstacles, destinations, car parks, roads, lanes and the straight walking paths between sources,
 * screening, gates and destinations. A uniform grid index keeps queries cheap on large imports
 * (2,000 obstacles, 500 roads). Pure (no DOM): tested in Node.
 *
 * Scenery is decoration only: nothing here feeds back into the simulation.
 */

import type { Polygon } from "@bottleneck/schema";
import type { VenueInput } from "../contracts.ts";
import { obstacleKind, type ObstacleKind } from "../map/style.ts";
import type { Pt } from "../map/geometry.ts";

/** Lane width used for roads when there is no vehicle layout (metres, as the engine's default). */
const DEFAULT_LANE_WIDTH = 3;

export function segDist(p: Pt, a: Pt, b: Pt): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2)) : 0;
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t));
}

export function closestOnSeg(p: Pt, a: Pt, b: Pt): Pt {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2)) : 0;
  return { x: a.x + vx * t, y: a.y + vy * t };
}

/** Even-odd point in ring. */
export function inRing(p: Pt, ring: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i] as Pt;
    const b = ring[j] as Pt;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function inPolygon(p: Pt, poly: Polygon): boolean {
  if (!inRing(p, poly.outer)) return false;
  for (const h of poly.holes ?? []) if (inRing(p, h)) return false;
  return true;
}

/** Distance from p to the nearest edge of any ring of the polygon. */
export function edgeDist(p: Pt, poly: Polygon): number {
  let d = Infinity;
  for (const ring of [poly.outer, ...(poly.holes ?? [])]) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) d = Math.min(d, segDist(p, ring[j] as Pt, ring[i] as Pt));
  }
  return d;
}

export function polygonArea(ring: readonly Pt[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j] as Pt).x * (ring[i] as Pt).y - (ring[i] as Pt).x * (ring[j] as Pt).y;
  return a / 2;
}

export function centroid(ring: readonly Pt[]): Pt {
  let x = 0;
  let y = 0;
  for (const p of ring) {
    x += p.x;
    y += p.y;
  }
  return ring.length > 0 ? { x: x / ring.length, y: y / ring.length } : { x: 0, y: 0 };
}

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function ringBox(ring: readonly Pt[]): Box {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of ring) {
    if (p.x < b.minX) b.minX = p.x;
    if (p.y < b.minY) b.minY = p.y;
    if (p.x > b.maxX) b.maxX = p.x;
    if (p.y > b.maxY) b.maxY = p.y;
  }
  return b;
}

interface Entry<T> {
  item: T;
  stamp: number;
}

/** A uniform grid of items by bounding box. Query order is insertion order within a cell (deterministic). */
export class Grid<T> {
  private readonly cells = new Map<number, Entry<T>[]>();
  private stamp = 0;
  readonly items: T[] = [];
  constructor(private readonly cell = 24) {}

  private key(ix: number, iy: number): number {
    return (ix + 50000) * 100000 + (iy + 50000);
  }

  insert(b: Box, item: T): void {
    if (!Number.isFinite(b.minX) || !Number.isFinite(b.maxX)) return;
    this.items.push(item);
    const e: Entry<T> = { item, stamp: -1 };
    const c = this.cell;
    for (let ix = Math.floor(b.minX / c); ix <= Math.floor(b.maxX / c); ix++) {
      for (let iy = Math.floor(b.minY / c); iy <= Math.floor(b.maxY / c); iy++) {
        const k = this.key(ix, iy);
        const list = this.cells.get(k);
        if (list) list.push(e);
        else this.cells.set(k, [e]);
      }
    }
  }

  /** Calls `fn` once per item whose box may be within `r` of p; stop early by returning true. */
  query(p: Pt, r: number, fn: (item: T) => boolean | void): boolean {
    const s = ++this.stamp;
    const c = this.cell;
    for (let ix = Math.floor((p.x - r) / c); ix <= Math.floor((p.x + r) / c); ix++) {
      for (let iy = Math.floor((p.y - r) / c); iy <= Math.floor((p.y + r) / c); iy++) {
        const list = this.cells.get(this.key(ix, iy));
        if (!list) continue;
        for (const e of list) {
          if (e.stamp === s) continue;
          e.stamp = s;
          if (fn(e.item)) return true;
        }
      }
    }
    return false;
  }
}

export interface AreaItem {
  id: string;
  poly: Polygon;
  box: Box;
  /** Ring edges, indexed separately so distances stay local on big polygons. */
  edges: Grid<SegItem>;
}
export interface ObstacleItem extends AreaItem {
  kind: ObstacleKind;
}
export interface SegItem {
  a: Pt;
  b: Pt;
  /** Half width (capsule radius). */
  r: number;
}

/** Spatial queries over one venue. */
export class SiteMap {
  readonly walk = new Grid<AreaItem>();
  readonly obstacles = new Grid<ObstacleItem>();
  readonly dests = new Grid<AreaItem>();
  readonly lots = new Grid<AreaItem>();
  /** Edges of the floors, car parks and obstacles together (for "distance to anything built"). */
  readonly builtEdges = new Grid<SegItem>(16);
  /** Roads and car-park aisles (r = half the carriageway). */
  readonly roads = new Grid<SegItem>();
  /** Lane corridors, tail → service → exit. */
  readonly lanes = new Grid<SegItem>();
  /** Straight walking lines between sources, screening, gates and destinations. */
  readonly paths = new Grid<SegItem>();
  /** Gate and screening lines. */
  readonly lines = new Grid<SegItem>();
  readonly sources = new Grid<SegItem>();
  /** Gate centre points, for orienting things relative to the entrances. */
  readonly gatePoints: Pt[] = [];
  walkableArea = 0;

  constructor(input: VenueInput) {
    const { venue, lanes, vehicleLayout } = input;
    const edgeGrid = (poly: Polygon, built: boolean): Grid<SegItem> => {
      const g = new Grid<SegItem>(16);
      for (const ring of [poly.outer, ...(poly.holes ?? [])]) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j] as Pt;
          const b = ring[i] as Pt;
          const box = { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
          g.insert(box, { a, b, r: 0 });
          if (built) this.builtEdges.insert(box, { a, b, r: 0 });
        }
      }
      return g;
    };
    const area = (grid: Grid<AreaItem>, id: string, poly: Polygon, built: boolean) => {
      if (poly.outer.length < 3) return;
      grid.insert(ringBox(poly.outer), { id, poly, box: ringBox(poly.outer), edges: edgeGrid(poly, built) });
    };
    for (const a of venue.walkableAreas) {
      area(this.walk, a.id, a.polygon, true);
      this.walkableArea += Math.abs(polygonArea(a.polygon.outer));
    }
    for (const o of venue.obstacles) {
      if (o.polygon.outer.length < 3) continue;
      const box = ringBox(o.polygon.outer);
      this.obstacles.insert(box, { id: o.id, poly: o.polygon, box, kind: obstacleKind(o), edges: edgeGrid(o.polygon, true) });
    }
    for (const d of venue.destinations) area(this.dests, d.id, d.area, false);
    const seg = (grid: Grid<SegItem>, a: Pt, b: Pt, r: number) => {
      grid.insert({ minX: Math.min(a.x, b.x) - r, minY: Math.min(a.y, b.y) - r, maxX: Math.max(a.x, b.x) + r, maxY: Math.max(a.y, b.y) + r }, { a, b, r });
    };
    const polyline = (grid: Grid<SegItem>, pts: readonly Pt[], r: number) => {
      for (let k = 1; k < pts.length; k++) seg(grid, pts[k - 1] as Pt, pts[k] as Pt, r);
    };
    if (vehicleLayout) {
      for (const r of vehicleLayout.roads) polyline(this.roads, r.points, (Math.max(1, r.laneCount) * vehicleLayout.laneWidth * (r.direction === "twoWay" ? 2 : 1)) / 2);
      for (const a of vehicleLayout.aisles) polyline(this.roads, a.points, 3);
      for (const l of vehicleLayout.lots) area(this.lots, l.id, { outer: l.outline }, true);
    } else {
      for (const r of venue.roads ?? []) polyline(this.roads, r.points, (Math.max(1, r.laneCount) * DEFAULT_LANE_WIDTH * (r.direction === "twoWay" ? 2 : 1)) / 2);
      for (const l of venue.parkingLots ?? []) area(this.lots, l.id, l.outline, true);
    }
    for (const l of lanes) {
      seg(this.lanes, l.queueTail, l.service, 0.7);
      seg(this.lanes, l.service, l.exit, 0.7);
    }

    // Walking lines: sources (and car-park exits) → first stage → gates → destinations.
    const mid = (l: { a: Pt; b: Pt }): Pt => ({ x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 });
    const starts: Pt[] = [...venue.sources.map((s) => s.position), ...(vehicleLayout ? vehicleLayout.lots.map((l) => l.walkingExit) : (venue.parkingLots ?? []).map((l) => l.walkingExit))];
    const screened = new Set(venue.gateGroups.flatMap((g) => (g.screeningStageId ? [g.screeningStageId] : [])));
    const screens = venue.screeningStages.filter((s) => screened.has(s.id) || venue.gateGroups.length === 0);
    const gates = venue.gateGroups;
    const firsts: Pt[] = [...screens.map((s) => mid(s.line)), ...gates.filter((g) => !g.screeningStageId).map((g) => mid(g.line))];
    const destPts = venue.destinations.map((d) => centroid(d.area.outer));
    const targets = firsts.length > 0 ? firsts : gates.length > 0 ? gates.map((g) => mid(g.line)) : destPts;
    for (const s of starts) for (const t of targets) seg(this.paths, s, t, 0);
    for (const g of gates) {
      const gm = mid(g.line);
      this.gatePoints.push(gm);
      const sc = venue.screeningStages.find((s) => s.id === g.screeningStageId);
      if (sc) seg(this.paths, mid(sc.line), gm, 0);
      for (const d of destPts) seg(this.paths, gm, d, 0);
    }
    for (const e of [...venue.gateGroups, ...venue.screeningStages]) seg(this.lines, e.line.a, e.line.b, 0);
    for (const s of venue.sources) seg(this.sources, s.position, s.position, 0);
  }

  private inAreas(grid: Grid<AreaItem>, p: Pt, clear: number): boolean {
    return grid.query(p, clear, (it) => {
      if (p.x < it.box.minX - clear || p.x > it.box.maxX + clear || p.y < it.box.minY - clear || p.y > it.box.maxY + clear) return false;
      return (clear > 0 && SiteMap.nearEdge(it.edges, p, clear)) || inPolygon(p, it.poly);
    });
  }

  private static nearEdge(edges: Grid<SegItem>, p: Pt, d: number): boolean {
    return edges.query(p, d, (s) => segDist(p, s.a, s.b) < d);
  }

  /** Inside a walkable floor (and not in one of its holes). */
  inWalkable(p: Pt, clear = 0): boolean {
    return this.inAreas(this.walk, p, clear);
  }
  /** Inside a walkable floor with at least `margin` metres of floor all round. */
  deepInWalkable(p: Pt, margin: number): boolean {
    if (!this.inWalkable(p)) return false;
    // Every compass point at `margin` must be walkable too (floors may be several overlapping areas).
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      if (!this.inWalkable({ x: p.x + Math.cos(a) * margin, y: p.y + Math.sin(a) * margin })) return false;
    }
    return true;
  }
  inObstacle(p: Pt, clear = 0): boolean {
    return this.inAreas(this.obstacles as Grid<AreaItem>, p, clear);
  }
  inDestination(p: Pt, clear = 0): boolean {
    return this.inAreas(this.dests, p, clear);
  }
  inLot(p: Pt, clear = 0): boolean {
    return this.inAreas(this.lots, p, clear);
  }

  private segDistance(grid: Grid<SegItem>, p: Pt, max: number, edge: boolean): number {
    let best = Infinity;
    grid.query(p, max, (s) => {
      const d = segDist(p, s.a, s.b) - (edge ? s.r : 0);
      if (d < best) best = d;
    });
    return best;
  }
  /** Distance from p to the edge of the nearest road or aisle (negative on it), searched up to `max`. */
  roadDistance(p: Pt, max = 30): number {
    return this.segDistance(this.roads, p, max + 20, true);
  }
  laneDistance(p: Pt, max = 30): number {
    return this.segDistance(this.lanes, p, max, true);
  }
  pathDistance(p: Pt, max = 30): number {
    return this.segDistance(this.paths, p, max, false);
  }
  lineDistance(p: Pt, max = 30): number {
    return this.segDistance(this.lines, p, max, false);
  }
  sourceDistance(p: Pt, max = 30): number {
    return this.segDistance(this.sources, p, max, false);
  }
  /** Nearest point on any walking line within `max`, or null. */
  nearestPathPoint(p: Pt, max = 60): Pt | null {
    let best: Pt | null = null;
    let bd = Infinity;
    this.paths.query(p, max, (s) => {
      const c = closestOnSeg(p, s.a, s.b);
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < bd) {
        bd = d;
        best = c;
      }
    });
    return best;
  }

  /** Open ground (grass): not on a floor, obstacle, destination, car park, road or lane, with `clear` metres to spare. */
  isGrass(p: Pt, clear = 0): boolean {
    if (this.inWalkable(p, clear)) return false;
    if (this.inObstacle(p, clear)) return false;
    if (this.inDestination(p, clear)) return false;
    if (this.inLot(p, clear)) return false;
    if (this.roadDistance(p, clear + 1) < clear) return false;
    if (this.laneDistance(p, clear + 1) < clear) return false;
    return true;
  }

  /** Distance to the nearest built edge (floor, car park, building, road), searched up to `max`. */
  builtDistance(p: Pt, max: number): number {
    let best = this.roadDistance(p, max);
    this.builtEdges.query(p, Math.min(max, best), (s) => {
      const d = segDist(p, s.a, s.b);
      if (d < best) best = d;
    });
    return best;
  }
}

/** Keeps placed things apart: a coarse grid of discs. */
export class Spacing {
  private readonly grid = new Grid<{ p: Pt; r: number }>(8);
  free(p: Pt, r: number): boolean {
    return !this.grid.query(p, r + 8, (o) => Math.hypot(o.p.x - p.x, o.p.y - p.y) < o.r + r);
  }
  take(p: Pt, r: number): void {
    this.grid.insert({ minX: p.x - r, minY: p.y - r, maxX: p.x + r, maxY: p.y + r }, { p, r });
  }
  /** `free` then `take`; returns whether it was free. */
  claim(p: Pt, r: number): boolean {
    if (!this.free(p, r)) return false;
    this.take(p, r);
    return true;
  }
}
