/**
 * Importing an OpenStreetMap export (.osm XML, from "Export" on openstreetmap.org) as a venue
 * (redesign 5, D-073). OpenStreetMap says what every line and area *is* (road, footway, sidewalk,
 * crossing, building, car park, fence, water, rail), so nothing is guessed from colours:
 *
 * - roads for cars become venue roads (lanes, one-way and speed from the tags; streets public,
 *   service roads and car-park aisles not);
 * - buildings, water and rail lines become obstacles;
 * - walkable ground is worked out on a grid: the site (exhibition grounds, squares, parks, car
 *   parks; the whole box if the export has no site), minus buildings, public streets, rail, water
 *   and fences (service roads and car-park aisles are shared with people), plus every footway, sidewalk, path, step and crossing (so crossings join the blocks
 *   that roads separate);
 * - where a footway or a driveway crosses a fence (or at a mapped gate or entrance), a gate group
 *   is suggested, with the fence left open there;
 * - public-transport stops become sources; with no stop in the box, people walk in where footways
 *   and sidewalks leave the map (D-075).
 *
 * Everything is clipped to the export's bounding box. Venue coordinates: metres, x east, y south,
 * the box's north-west corner at (0, 0). Pure: XML text in, venue out (a small regex reader; OSM
 * XML is simple and regular).
 */

import type { Point, Polygon, Road, Venue } from "@bottleneck/schema";
import { SERVICE_TIME_PRESETS } from "@bottleneck/engine";
import { gridToPolygons, makeGrid, paintStroke, rasterizePolygon, type Grid } from "./raster.ts";
import { buildCarParks, edgeSources } from "./osmParking.ts";
import { simplifyPath } from "./trace.ts";
import {
  GATE_BARRIERS, ReportBuilder, alongPath, clipRingToSide, dist, distToPath, distToSegment, footwayWidth, guessesSidewalk, isCanopy, isLinearBarrier, offGround, offsetLine, osmMetres, pointInRing, pointObstacle, rectAt, ringArea, roadWidthOf, sidewalkSides,
  type ReportItem,
} from "./osmDetail.ts";

export interface OsmData {
  bounds: { minlat: number; minlon: number; maxlat: number; maxlon: number };
  nodes: Map<string, { lat: number; lon: number; tags: Record<string, string> }>;
  ways: { id: string; refs: string[]; tags: Record<string, string> }[];
  relations: { id: string; members: { type: string; ref: string; role: string }[]; tags: Record<string, string> }[];
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");
const attr = (s: string, k: string) => {
  const m = new RegExp(`\\b${k}="([^"]*)"`).exec(s);
  return m ? unescape(m[1] as string) : undefined;
};
function tagsOf(body: string): Record<string, string> {
  const t: Record<string, string> = {};
  for (const m of body.matchAll(/<tag\s+([^>]*?)\/>/g)) {
    const k = attr(m[1] as string, "k");
    const v = attr(m[1] as string, "v");
    if (k !== undefined && v !== undefined) t[k] = v;
  }
  return t;
}

export class OsmError extends Error {}

/** Reads OSM XML. Throws OsmError if it is not an OSM file or has no bounding box. */
export function parseOsm(xml: string): OsmData {
  if (!/<osm[\s>]/.test(xml)) throw new OsmError("This is not an OpenStreetMap (.osm) file.");
  const b = /<bounds\s+([^>]*?)\/>/.exec(xml);
  if (!b) throw new OsmError("The file has no bounding box (<bounds>). Export it with “Export” on openstreetmap.org.");
  const bounds = { minlat: Number(attr(b[1] as string, "minlat")), minlon: Number(attr(b[1] as string, "minlon")), maxlat: Number(attr(b[1] as string, "maxlat")), maxlon: Number(attr(b[1] as string, "maxlon")) };
  if (![bounds.minlat, bounds.minlon, bounds.maxlat, bounds.maxlon].every(Number.isFinite) || bounds.maxlat <= bounds.minlat || bounds.maxlon <= bounds.minlon) throw new OsmError("The file's bounding box is not valid.");
  const nodes: OsmData["nodes"] = new Map();
  for (const m of xml.matchAll(/<node\s+([^>]*?)(\/>|>([\s\S]*?)<\/node>)/g)) {
    const a = m[1] as string;
    const id = attr(a, "id");
    const lat = Number(attr(a, "lat"));
    const lon = Number(attr(a, "lon"));
    if (id && Number.isFinite(lat) && Number.isFinite(lon)) nodes.set(id, { lat, lon, tags: m[3] ? tagsOf(m[3]) : {} });
  }
  const ways: OsmData["ways"] = [];
  for (const m of xml.matchAll(/<way\s+([^>]*?)>([\s\S]*?)<\/way>/g)) {
    const id = attr(m[1] as string, "id");
    if (!id) continue;
    ways.push({ id, refs: [...(m[2] as string).matchAll(/<nd\s+ref="(\d+)"/g)].map((r) => r[1] as string), tags: tagsOf(m[2] as string) });
  }
  const relations: OsmData["relations"] = [];
  for (const m of xml.matchAll(/<relation\s+([^>]*?)>([\s\S]*?)<\/relation>/g)) {
    const id = attr(m[1] as string, "id");
    if (!id) continue;
    const members = [...(m[2] as string).matchAll(/<member\s+([^>]*?)\/>/g)].map((x) => ({ type: attr(x[1] as string, "type") ?? "", ref: attr(x[1] as string, "ref") ?? "", role: attr(x[1] as string, "role") ?? "" }));
    relations.push({ id, members, tags: tagsOf(m[2] as string) });
  }
  return { bounds, nodes, ways, relations };
}

// ---- What a feature is, for a venue

export type OsmKind = "road" | "path" | "crossing" | "walkArea" | "site" | "building" | "canopy" | "water" | "blocked" | "pitch" | "rail" | "fence" | "bollards" | "parking" | "green" | "none";

const CAR_ROADS = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "service", "living_street", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "road", "busway"]);
const PUBLIC_ROADS = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "road", "busway"]);
const FOOT = new Set(["footway", "pedestrian", "path", "steps", "corridor", "cycleway", "bridleway", "track"]);
/** `area:highway` values that are ground people walk on (OSM wiki: Key:area:highway). */
const WALK_AREA_HIGHWAY = new Set(["footway", "pedestrian", "steps", "cycleway"]);

export function osmKind(t: Record<string, string>, closed: boolean): OsmKind {
  const h = t.highway;
  // Pedestrian areas: area:highway details, squares, and any highway drawn as a closed area=yes way.
  if (WALK_AREA_HIGHWAY.has(t["area:highway"] ?? "") || t.place === "square" || (h !== undefined && t.area === "yes") || (h === "pedestrian" && closed)) return "walkArea";
  if (h === "footway" && (t.footway === "crossing" || t.crossing !== undefined)) return "crossing";
  if (h && FOOT.has(h)) return "path";
  if (h && CAR_ROADS.has(h)) return "road";
  if (isCanopy(t)) return "canopy";
  if (t.building || t["building:part"]) return "building";
  if (t.natural === "water" || t.waterway === "riverbank" || t.landuse === "basin" || t.landuse === "reservoir") return "water";
  if (t.railway && !["platform", "abandoned", "razed", "disused"].includes(t.railway)) return "rail";
  if (t.railway === "platform" || t.public_transport === "platform") return closed ? "walkArea" : "path";
  if (closed && t.leisure === "pitch") return "pitch";
  if (isLinearBarrier(t)) return "fence";
  if (t.barrier === "bollard" || t.barrier === "block") return "bollards";
  if (t.amenity === "parking" || (t.parking && closed)) return "parking";
  // Land people cannot walk across (grass stays walkable).
  if (closed && (["wood", "scrub", "wetland"].includes(t.natural ?? "") || ["construction", "flowerbed"].includes(t.landuse ?? ""))) return "blocked";
  if (["park", "garden", "playground", "dog_park"].includes(t.leisure ?? "") || ["grass", "recreation_ground", "village_green", "meadow"].includes(t.landuse ?? "")) return "green";
  if (closed && (["exhibition_centre", "events_venue", "conference_centre", "university", "school", "hospital", "marketplace"].includes(t.amenity ?? "") || ["stadium", "sports_centre"].includes(t.leisure ?? "") || ["commercial", "retail"].includes(t.landuse ?? "") || t.tourism === "theme_park" || t.tourism === "zoo")) return "site";
  return "none";
}

/** Free-speed factor of a walkway: steps 0.6, ramps 0.9 (R2 and R10 item 13); null for level ground. */
export function slowFactor(t: Record<string, string>): number | null {
  if (t.highway === "steps" || t["area:highway"] === "steps") return 0.6;
  if (t.ramp === "yes" && (t.highway !== undefined || t["area:highway"] !== undefined)) return 0.9;
  return null;
}

// ---- Geometry: projection and clipping

export interface Box {
  w: number;
  h: number;
}

/** Projects lat/lon to metres from the box's north-west corner (x east, y south). */
export function projector(b: OsmData["bounds"]): { box: Box; at: (lat: number, lon: number) => Point } {
  const lat0 = (b.minlat + b.maxlat) / 2;
  const kx = Math.cos((lat0 * Math.PI) / 180) * 111_320;
  const ky = 110_574;
  const at = (lat: number, lon: number): Point => ({ x: (lon - b.minlon) * kx, y: (b.maxlat - lat) * ky });
  return { box: { w: (b.maxlon - b.minlon) * kx, h: (b.maxlat - b.minlat) * ky }, at };
}

/** Clips a polyline to the box; returns the pieces inside (Liang–Barsky per segment). */
export function clipPolyline(line: readonly Point[], box: Box): Point[][] {
  const pieces: Point[][] = [];
  let cur: Point[] = [];
  const flush = () => {
    if (cur.length >= 2) pieces.push(cur);
    cur = [];
  };
  for (let k = 1; k < line.length; k++) {
    const a = line[k - 1] as Point;
    const b = line[k] as Point;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let t0 = 0;
    let t1 = 1;
    let inside = true;
    for (const [p, q] of [
      [-dx, a.x],
      [dx, box.w - a.x],
      [-dy, a.y],
      [dy, box.h - a.y],
    ] as const) {
      if (p === 0) {
        if (q < 0) inside = false;
      } else {
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (!inside || t0 > t1) {
      flush();
      continue;
    }
    const s = { x: a.x + t0 * dx, y: a.y + t0 * dy };
    const e = { x: a.x + t1 * dx, y: a.y + t1 * dy };
    const last = cur[cur.length - 1];
    if (!last || Math.hypot(last.x - s.x, last.y - s.y) > 1e-6) {
      flush();
      cur.push(s);
    }
    cur.push(e);
    if (t1 < 1) flush();
  }
  flush();
  return pieces;
}

/** Clips a polygon ring to the box (Sutherland–Hodgman); [] if nothing is left. */
export function clipRing(ring: readonly Point[], box: Box): Point[] {
  let out = [...ring];
  const edges: [(p: Point) => boolean, (a: Point, b: Point) => Point][] = [
    [(p) => p.x >= 0, (a, b) => ({ x: 0, y: a.y + ((b.y - a.y) * (0 - a.x)) / (b.x - a.x) })],
    [(p) => p.x <= box.w, (a, b) => ({ x: box.w, y: a.y + ((b.y - a.y) * (box.w - a.x)) / (b.x - a.x) })],
    [(p) => p.y >= 0, (a, b) => ({ x: a.x + ((b.x - a.x) * (0 - a.y)) / (b.y - a.y), y: 0 })],
    [(p) => p.y <= box.h, (a, b) => ({ x: a.x + ((b.x - a.x) * (box.h - a.y)) / (b.y - a.y), y: box.h })],
  ];
  for (const [inside, cut] of edges) {
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const a = input[i] as Point;
      const b = input[(i + 1) % input.length] as Point;
      if (inside(b)) {
        if (!inside(a)) out.push(cut(a, b));
        out.push(b);
      } else if (inside(a)) out.push(cut(a, b));
    }
    if (out.length === 0) return [];
  }
  return out.length >= 3 ? out : [];
}

const r2 = (p: Point): Point => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 });
const pathLength = (p: readonly Point[]) => p.slice(1).reduce((s, q, k) => s + Math.hypot(q.x - (p[k] as Point).x, q.y - (p[k] as Point).y), 0);
const simplify = (p: readonly Point[], eps: number) => simplifyPath(p.map((q) => ({ px: q.x, py: q.y })), eps).map((q) => ({ x: q.px, y: q.py }));
const name120 = (s: string) => s.slice(0, 120);

/** Height of one storey when only `building:levels` is mapped (metres). */
export const LEVEL_HEIGHT = 3.2;

/**
 * Display height of a building for the 3D view (metres, schema `obstacle.height`): the `height`
 * tag, else `building:levels` (+ `roof:levels`) × LEVEL_HEIGHT; null when neither is mapped.
 * Clamped to the schema's 500 m.
 */
export function buildingHeight(t: Record<string, string>): number | null {
  const h = osmMetres(t.height);
  if (h !== null) return Math.min(500, Math.round(h * 10) / 10);
  const levels = Number.parseFloat(t["building:levels"] ?? "");
  if (!(levels > 0)) return null;
  const roof = Number.parseFloat(t["roof:levels"] ?? "");
  const total = levels + (roof > 0 ? roof : 0);
  return Math.min(500, Math.round(total * LEVEL_HEIGHT * 10) / 10);
}

// ---- The venue

export interface OsmReport {
  roads: number;
  walkable: number;
  obstacles: number;
  gates: number;
  sources: number;
  sourcesAtEdges: boolean;
  footways: number;
  buildings: number;
  carParks: number;
  stalls: number;
  carSources: number;
  width: number;
  height: number;
  /** What was imported, approximated and skipped, in groups (R10 item 14). */
  items: ReportItem[];
}

export interface OsmImport {
  venue: Venue;
  report: OsmReport;
}

export interface OsmOptions {
  id: string;
  name?: string;
  /** Width of one lane of car roads, metres. */
  laneWidth?: number;
  /** Width of footways of an unknown kind, metres. */
  footwayWidth?: number;
}

interface Feature {
  kind: OsmKind;
  tags: Record<string, string>;
  /** Closed areas: the outer ring, clipped. */
  rings: Point[][];
  /** Holes of that ring (multipolygon inner rings), clipped. */
  holes: Point[][];
  /** Open lines: the pieces inside the box. */
  lines: Point[][];
  osmId: string;
}

interface RoadMeta {
  width: number;
  /** False in tunnels and on other levels: the road stays, the ground above it stays walkable. */
  carve: boolean;
  raw: Point[];
  tags: Record<string, string>;
}

interface GateSpot {
  p: Point;
  dir: Point;
  lanes: number;
  half: number;
}

const GATE_HALF = 4;
/** The obstacle list's limit in the venue schema. */
const MAX_OBSTACLES = 2000;
/** Tag keys that say a way is something this import could have used: the rest is ignored silently. */
const INTERESTING_KEYS = ["highway", "building", "barrier", "natural", "landuse", "amenity", "leisure", "railway", "waterway", "area:highway"];

/** Builds a venue from an OSM export. */
export function osmToVenue(osm: OsmData, options: OsmOptions): OsmImport {
  const { box, at } = projector(osm.bounds);
  const laneWidth = options.laneWidth ?? 3;
  const footwayFallback = options.footwayWidth ?? 2;
  const rep = new ReportBuilder();
  const pos = (ref: string) => {
    const n = osm.nodes.get(ref);
    return n ? at(n.lat, n.lon) : null;
  };
  const wayPts = (refs: readonly string[]) => refs.map(pos).filter((p): p is Point => p !== null);
  const inBox = (p: Point) => p.x >= 0 && p.y >= 0 && p.x <= box.w && p.y <= box.h;

  // Ways, and multipolygon relations (outer rings joined end to end, inner rings as holes).
  const features: Feature[] = [];
  const inRelation = new Set<string>();
  const claimed = new Set<string>();
  const wayById = new Map(osm.ways.map((w) => [w.id, w]));
  const outside = (what: string) => rep.add("outside", "skipped", "Outside the export box", undefined, `${what} lies wholly outside the box.`);
  for (const r of osm.relations) {
    if (r.tags.type !== "multipolygon") continue;
    const wayOf = (m: { type: string; ref: string }) => wayById.get(m.ref);
    const outers = r.members.filter((m) => m.type === "way" && m.role !== "inner").map(wayOf).filter((w): w is OsmData["ways"][number] => !!w);
    const inners = r.members.filter((m) => m.type === "way" && m.role === "inner").map(wayOf).filter((w): w is OsmData["ways"][number] => !!w);
    // Old-style multipolygons carry the tags on their single outer way.
    const oldStyle = Object.keys(r.tags).every((k) => k === "type") && outers.length === 1;
    const tags = oldStyle ? (outers[0] as OsmData["ways"][number]).tags : r.tags;
    if (oldStyle) claimed.add((outers[0] as OsmData["ways"][number]).id);
    const kind = osmKind(tags, true);
    if (kind === "none") continue;
    outers.forEach((w) => inRelation.add(w.id));
    inners.forEach((w) => inRelation.add(w.id));
    const innerRings = joinRings(inners.map((w) => w.refs)).map((ring) => {
      const raw = wayPts(ring);
      return { raw, clipped: clipRing(raw, box) };
    }).filter((h) => h.clipped.length > 0);
    for (const ring of joinRings(outers.map((w) => w.refs))) {
      const raw = wayPts(ring);
      const clipped = clipRing(raw, box);
      if (!clipped.length) {
        outside("A multipolygon");
        continue;
      }
      const holes = innerRings.filter((h) => pointInRing(h.raw[0] as Point, raw)).map((h) => h.clipped);
      features.push({ kind, tags, rings: [clipped], holes, lines: [], osmId: `relation/${r.id}` });
    }
  }
  const unusedTags = new Map<string, number>();
  const unusedShapes: Point[][] = [];
  for (const w of osm.ways) {
    if (claimed.has(w.id)) continue;
    const closed = w.refs.length > 3 && w.refs[0] === w.refs[w.refs.length - 1];
    const kind = osmKind(w.tags, closed);
    const pts = wayPts(w.refs);
    if (kind === "none") {
      const key = INTERESTING_KEYS.find((k) => w.tags[k] !== undefined && w.tags[k] !== "no");
      if (key) {
        const label = `${key}=${w.tags[key]}`;
        unusedTags.set(label, (unusedTags.get(label) ?? 0) + 1);
        const piece = clipPolyline(pts, box)[0];
        if (piece && unusedShapes.length < 300) unusedShapes.push(piece);
      }
      continue;
    }
    if (inRelation.has(w.id) && Object.keys(w.tags).length === 0) continue;
    const isArea = closed && ["walkArea", "site", "building", "canopy", "water", "blocked", "pitch", "parking", "green"].includes(kind);
    if (isArea) {
      const ring = clipRing(pts.slice(0, -1), box);
      if (ring.length) features.push({ kind, tags: w.tags, rings: [ring], holes: [], lines: [], osmId: `way/${w.id}` });
      else outside("A way");
    } else {
      const lines = clipPolyline(pts, box);
      if (lines.length) features.push({ kind, tags: w.tags, rings: [], holes: [], lines, osmId: `way/${w.id}` });
      else outside("A way");
    }
  }
  if (unusedTags.size > 0) {
    const top = [...unusedTags.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 6);
    for (const n of unusedTags.values()) rep.add("unused", "skipped", "Ways with tags this import does not use", undefined, undefined, n);
    const it = rep.list().find((i) => i.id === "unused");
    if (it) {
      it.note = `${top.map(([l, n]) => `${l} (${n})`).join(", ")}${unusedTags.size > top.length ? ", …" : ""}`;
      it.shapes = unusedShapes;
    }
  }

  // Paths and crossings on other levels (tunnels, indoor, layers below ground) are not painted over the ground.
  const grounded: Feature[] = [];
  for (const f of features) {
    if ((f.kind === "path" || f.kind === "crossing" || f.kind === "walkArea") && offGround(f.tags)) {
      for (const l of f.lines.length ? f.lines : f.rings) rep.add("levels", "skipped", "Paths on another level", l, "Tunnels, indoor ways and other levels are not painted over the ground.");
      continue;
    }
    if (f.kind === "building" && (f.tags.location === "underground" || Number.parseFloat(f.tags.layer ?? "") < 0)) {
      rep.add("levels", "skipped", "Paths on another level", f.rings[0], "Underground buildings are not obstacles.");
      continue;
    }
    if (f.kind === "canopy") {
      rep.add("canopies", "approximated", "Canopies and roofs", f.rings[0], "People can walk under them, so they are not obstacles. They are not drawn in 3D yet (the venue format has no canopy).");
      continue;
    }
    grounded.push(f);
  }
  // A pitch with a fence round it is closed to walkers; open pitches stay as they are.
  const fenceLines = grounded.filter((f) => f.kind === "fence").flatMap((f) => f.lines);
  const fenced = (ring: readonly Point[]) => ring.filter((p) => fenceLines.some((l) => distToPath(p, l) < 1.5)).length >= Math.ceil(ring.length / 2);
  const all = grounded.map((f) => (f.kind === "pitch" ? ({ ...f, kind: f.tags.barrier !== undefined || fenced(f.rings[0] ?? []) ? "blocked" : "none" } as Feature) : f)).filter((f) => f.kind !== "none");
  const of = (k: OsmKind) => all.filter((f) => f.kind === k);

  // Roads (with their OSM service type, to recognise car-park aisles) and their widths.
  let roads: Road[] = [];
  const serviceType = new Map<string, string>();
  const roadMeta = new Map<string, RoadMeta>();
  for (const f of of("road")) {
    const t = f.tags;
    const lanesTag = Number.parseInt(t.lanes ?? "", 10);
    const oneWay = t.oneway === "yes" || t.oneway === "1" || t.oneway === "-1" || t.junction === "roundabout";
    const perDirection = Number.isFinite(lanesTag) && lanesTag > 0 ? (oneWay ? lanesTag : Math.max(1, Math.round(lanesTag / 2))) : t.highway === "primary" || t.highway === "trunk" ? 2 : 1;
    const laneCount = Math.max(1, Math.min(4, perDirection));
    const speed = Number.parseFloat(t.maxspeed ?? "");
    for (const piece of f.lines) {
      const line = simplify(t.oneway === "-1" ? [...piece].reverse() : piece, 0.4).map(r2);
      if (line.length < 2 || pathLength(line) < 5) {
        rep.add("shortRoads", "skipped", "Roads shorter than 5 m", piece, "Too short to model.");
        continue;
      }
      const id = `road-${roads.length + 1}`;
      if (t.service) serviceType.set(id, t.service);
      roadMeta.set(id, { width: roadWidthOf(t, laneCount * (oneWay ? 1 : 2), laneWidth), carve: !offGround(t), raw: piece, tags: t });
      roads.push({
        id,
        name: name120(t.name ?? (t.service === "parking_aisle" ? "Car park aisle" : t.service === "driveway" ? "Driveway" : `Road ${roads.length + 1}`)),
        points: line.slice(0, 500),
        direction: oneWay ? "oneWay" : "twoWay",
        laneCount,
        ...(Number.isFinite(speed) && speed > 0 && speed <= 130 ? { freeSpeed: speed } : {}),
        ...(PUBLIC_ROADS.has(t.highway ?? "") ? { publicRoad: true } : {}),
      });
    }
  }
  // Car parks: lots with aisles, stalls and barriers on one-way connector roads (osmParking.ts).
  const siteRing = of("site")[0]?.rings[0];
  const focus = siteRing ? { x: siteRing.reduce((a, p) => a + p.x, 0) / siteRing.length, y: siteRing.reduce((a, p) => a + p.y, 0) / siteRing.length } : { x: box.w / 2, y: box.h / 2 };
  const parks = of("parking").flatMap((f, k) =>
    f.rings.map((ring) => ({ name: name120(f.tags.name ?? `Car park ${k + 1}`), outline: simplify(ring, 0.3).map(r2), capacity: Number.parseInt(f.tags.capacity ?? "", 10) || null })),
  );
  const carParks = buildCarParks(parks, roads, (id) => serviceType.get(id), focus, box);
  roads = [...roads.filter((r) => !carParks.dropRoads.has(r.id)), ...carParks.connectors];
  const carSources = carParks.lots.length > 0 ? edgeSources(roads, carParks.lots, carParks.barriers, box) : [];

  const roadWidth = (r: Road) => roadMeta.get(r.id)?.width ?? r.laneCount * laneWidth * (r.direction === "twoWay" ? 2 : 1);
  const roadCarves = (r: Road) => roadMeta.get(r.id)?.carve ?? true;

  const cell = Math.max(0.5, Math.min(2, Math.max(box.w, box.h) / 800));
  const g = makeGrid({ minX: 0, minY: 0, maxX: box.w, maxY: box.h }, cell, 0);
  const walkableAt = (p: Point) => {
    const i = Math.floor((p.x - g.x0) / g.cell);
    const j = Math.floor((p.y - g.y0) / g.cell);
    return i >= 0 && j >= 0 && i < g.w && j < g.h && g.data[j * g.w + i] === 1;
  };

  // Gates: where a footway, path or driveway crosses a fence, and at mapped gate, turnstile or entrance nodes.
  const fences = of("fence").flatMap((f) => f.lines);
  const crossers = [...of("path"), ...of("crossing"), ...of("road").filter((f) => f.tags.service === "driveway" || f.tags.highway === "service")].flatMap((f) => f.lines.map((l) => ({ line: l, foot: f.kind !== "road" })));
  const gatePoints: GateSpot[] = [];
  for (const fence of fences)
    for (let k = 1; k < fence.length; k++) {
      const a = fence[k - 1] as Point;
      const b = fence[k] as Point;
      for (const c of crossers)
        for (let j = 1; j < c.line.length; j++) {
          const x = intersect(a, b, c.line[j - 1] as Point, c.line[j] as Point);
          if (x) gatePoints.push({ p: x, dir: unit(a, b), lanes: 3, half: GATE_HALF });
        }
    }
  const buildings = of("building");
  const nearestFence = (p: Point, within: number) => {
    let best: { d: number; dir: Point } | null = null;
    for (const fence of fences)
      for (let k = 1; k < fence.length; k++) {
        const d = distToSegment(p, fence[k - 1] as Point, fence[k] as Point);
        if (d < within && (!best || d < best.d)) best = { d, dir: unit(fence[k - 1] as Point, fence[k] as Point) };
      }
    return best;
  };
  const siteEdge = (p: Point, within: number) => {
    for (const f of [...of("site")])
      for (const ring of f.rings) {
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k] as Point;
          const b = ring[(k + 1) % ring.length] as Point;
          if (distToSegment(p, a, b) < within) return unit(a, b);
        }
      }
    return null;
  };
  // Main entrances on named buildings are destination doors, not gates.
  const doors: { p: Point; building: Feature }[] = [];
  const doorNodes = new Set<string>();
  const turnstiles: Point[] = [];
  for (const [id, n] of osm.nodes) {
    const p = at(n.lat, n.lon);
    if (!inBox(p)) continue;
    const gateTag = n.tags.barrier !== undefined && GATE_BARRIERS.has(n.tags.barrier);
    if (n.tags.entrance === undefined && !gateTag) continue;
    if (n.tags.entrance === "main" || n.tags.entrance === "yes") {
      const b = buildings.find((f) => f.tags.name !== undefined && distToPath(p, f.rings[0] ?? [], true) <= 1.5);
      if (b) {
        doors.push({ p, building: b });
        doorNodes.add(id);
        continue;
      }
    }
    if (n.tags.barrier === "turnstile" || n.tags.barrier === "full-height_turnstile") {
      turnstiles.push(p);
      continue;
    }
    if (n.tags.barrier === "lift_gate" && roads.some((r) => distToPath(p, r.points) < 3)) {
      rep.add("liftGates", "skipped", "Lift gates on roads", [p], "They stop cars, not people, so no gate is suggested.");
      continue;
    }
    const along = nearestFence(p, 3);
    const edge = along ? null : siteEdge(p, 3);
    const dir = along?.dir ?? edge;
    if (dir && !gatePoints.some((gp) => dist(gp.p, p) < 8)) gatePoints.push({ p, dir, lanes: 3, half: GATE_HALF });
  }
  // Turnstiles within 6 m of each other are one gate with that many lanes.
  const used = new Set<number>();
  for (let i = 0; i < turnstiles.length; i++) {
    if (used.has(i)) continue;
    const group = [turnstiles[i] as Point];
    used.add(i);
    for (let j = i + 1; j < turnstiles.length; j++) if (!used.has(j) && group.some((q) => dist(q, turnstiles[j] as Point) < 6)) {
      group.push(turnstiles[j] as Point);
      used.add(j);
    }
    const c = { x: group.reduce((s, q) => s + q.x, 0) / group.length, y: group.reduce((s, q) => s + q.y, 0) / group.length };
    const far = group.reduce((best, q) => (dist(q, c) > dist(best, c) ? q : best), group[0] as Point);
    const row = group.length > 1 ? unit(c, far) : null;
    const dir = nearestFence(c, 6)?.dir ?? siteEdge(c, 6) ?? row ?? { x: 1, y: 0 };
    const lanes = Math.min(64, group.length);
    gatePoints.unshift({ p: c, dir, lanes, half: Math.max(GATE_HALF, Math.min(15, lanes * 0.6 + 1.5)) });
  }
  // One gate per spot (crossings closer than 8 m are the same gate).
  const gates: GateSpot[] = [];
  for (const gp of gatePoints) if (!gates.some((h) => dist(h.p, gp.p) < 8)) gates.push(gp);

  // Walkable ground on a grid.
  const sites = [...of("site"), ...of("walkArea"), ...of("green"), ...of("parking")];
  const hasSite = of("site").length > 0 || of("walkArea").some((f) => slowFactor(f.tags) === null);
  const polyOf = (f: Feature, ring: Point[]): Polygon => ({ outer: ring, ...(f.holes.length ? { holes: f.holes } : {}) });
  // Steps and ramps are also painted on their own grids: they become slower walkable areas on top.
  const slow = new Map<number, Grid>();
  const slowGrid = (factor: number) => {
    let s = slow.get(factor);
    if (!s) {
      s = { ...g, data: new Uint8Array(g.data.length) };
      slow.set(factor, s);
    }
    return s;
  };
  if (hasSite) for (const f of sites) for (const ring of f.rings) rasterizePolygon(g, polyOf(f, ring), 1);
  else g.data.fill(1);
  for (const f of of("walkArea")) {
    const factor = slowFactor(f.tags);
    if (factor !== null) for (const ring of f.rings) rasterizePolygon(slowGrid(factor), polyOf(f, ring), 1);
    rep.add("walkAreas", "imported", "Pedestrian areas (plazas, squares)", f.rings[0]);
  }
  const paintLines = (lines: Point[][], width: number, value: 0 | 1) => {
    for (const l of lines) paintStroke(g, l, width / 2, value);
  };
  // Public streets are not walkable (tunnels excepted); service roads, driveways and car-park aisles are shared with people.
  for (const r of roads) if (r.publicRoad && roadCarves(r)) paintLines([r.points], roadWidth(r), 0);
  for (const f of of("rail")) paintLines(f.lines, 3, 0);
  for (const f of of("fence")) paintLines(f.lines, Math.max(0.6, cell * 1.2), 0);
  const solid = () => {
    for (const f of [...of("water"), ...buildings, ...of("blocked")]) for (const ring of f.rings) rasterizePolygon(g, polyOf(f, ring), 0);
  };
  solid();

  // Sidewalks along public streets: mapped ones, and guessed ones where no footway runs beside a calm street.
  const footLines = of("path").flatMap((f) => f.lines);
  const sidewalkWidth = Math.max(2, cell * 2);
  for (const r of roads) {
    const meta = roadMeta.get(r.id);
    if (!meta || !r.publicRoad || !meta.carve) continue;
    let sides = sidewalkSides(meta.tags).sides;
    let guessed = false;
    if (sides.length === 0 && guessesSidewalk(meta.tags)) {
      const len = pathLength(meta.raw);
      let near = 0;
      let n = 0;
      for (let d = 0; d <= len; d += 4) {
        n++;
        const { p } = alongPath(meta.raw, d);
        if (footLines.some((l) => distToPath(p, l) <= 6)) near++;
      }
      if (n > 0 && near / n < 0.4) {
        sides = ["left", "right"];
        guessed = true;
      }
    }
    for (const side of sides) {
      const strip = offsetLine(meta.raw, (side === "left" ? 1 : -1) * (meta.width / 2 + sidewalkWidth / 2));
      paintStroke(g, strip, sidewalkWidth / 2, 1);
      if (guessed) rep.add("guessedSidewalks", "approximated", "Guessed sidewalks", strip, "No sidewalk is mapped and no footway runs beside these streets (50 km/h or less): both sides get a 2 m strip.");
      else rep.add("sidewalks", "imported", "Sidewalk strips from road tags", strip);
    }
  }

  // Footways, paths, steps, crossings: walkable, over roads and fences too. Thin ways cover at least 2 cells.
  const passages: Point[][] = [];
  for (const f of [...of("path"), ...of("crossing")]) {
    const w = Math.max(footwayWidth(f.tags, footwayFallback), 2 * cell);
    paintLines(f.lines, w, 1);
    const factor = slowFactor(f.tags);
    if (factor !== null) {
      for (const l of f.lines) paintStroke(slowGrid(factor), l, w / 2, 1);
      rep.add(factor < 0.7 ? "steps" : "ramps", "imported", factor < 0.7 ? "Steps (walked at 0.6 speed)" : "Ramps (walked at 0.9 speed)", f.lines[0]);
    }
    if (f.tags.tunnel === "building_passage") passages.push(...f.lines);
  }
  // Crossings: footway crossings and mapped crossing nodes become venue crossings (cars yield there).
  const crossings: NonNullable<Venue["crossings"]> = [];
  const addCrossing = (a: Point, b: Point, width?: number) => {
    if (crossings.length >= 200 || dist(a, b) < 1.5) return;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (crossings.some((c) => dist({ x: (c.a.x + c.b.x) / 2, y: (c.a.y + c.b.y) / 2 }, mid) < 5)) return;
    const id = `crossing-${crossings.length + 1}`;
    crossings.push({ id, name: `Crossing ${crossings.length + 1}`, a: r2(a), b: r2(b), ...(width !== undefined && width <= 20 ? { width } : {}) });
    rep.add("crossings", "imported", "Crossings (cars yield to people)", [a, b]);
  };
  for (const f of of("crossing"))
    for (const l of f.lines) {
      const a = l[0] as Point;
      const b = l[l.length - 1] as Point;
      if (roads.some((r) => r.points.some((p, k) => k > 0 && intersect(a, b, r.points[k - 1] as Point, p) !== null))) addCrossing(a, b);
      else rep.add("crossingsNoRoad", "skipped", "Crossings over no modelled road", l, "They stay walkable strips; there is no road for cars to stop on.");
    }
  for (const n of osm.nodes.values()) {
    if (n.tags.highway !== "crossing") continue;
    const p = at(n.lat, n.lon);
    if (!inBox(p)) continue;
    let best: { r: Road; k: number; d: number } | null = null;
    for (const r of roads)
      for (let k = 1; k < r.points.length; k++) {
        const d = distToSegment(p, r.points[k - 1] as Point, r.points[k] as Point);
        if (d < 2.5 && (!best || d < best.d)) best = { r, k, d };
      }
    if (!best) {
      rep.add("crossingsNoRoad", "skipped", "Crossings over no modelled road", [p], "They stay walkable strips; there is no road for cars to stop on.");
      continue;
    }
    const dir = unit(best.r.points[best.k - 1] as Point, best.r.points[best.k] as Point);
    const half = roadWidth(best.r) / 2 + 1;
    const a = { x: p.x + dir.y * half, y: p.y - dir.x * half };
    const b = { x: p.x - dir.y * half, y: p.y + dir.x * half };
    paintStroke(g, [a, b], 1.5, 1);
    addCrossing(a, b);
  }
  // Open the fence at every gate.
  for (const gt of gates) paintStroke(g, [{ x: gt.p.x - gt.dir.x * gt.half, y: gt.p.y - gt.dir.y * gt.half }, { x: gt.p.x + gt.dir.x * gt.half, y: gt.p.y + gt.dir.y * gt.half }], 2, 1);
  // Buildings, water and closed land stay solid even where a footway was painted over them, except building passages.
  solid();
  for (const l of passages) paintStroke(g, l, Math.max(1.2, cell), 1);
  const walkPolys = gridToPolygons(g as Grid, 10, 1.2);
  const walkableAreas: Venue["walkableAreas"] = walkPolys.map((polygon, k) => ({ id: `area-${k + 1}`, name: `Walkable area ${k + 1}`, polygon: { outer: polygon.outer, ...(polygon.holes?.length ? { holes: polygon.holes } : {}) } }));
  // Slower areas on top (the later area wins where they overlap): only cells that are walkable in the end.
  for (const [factor, s] of [...slow.entries()].sort((a, b) => a[0] - b[0])) {
    for (let k = 0; k < s.data.length; k++) s.data[k] = (s.data[k] as number) & (g.data[k] as number);
    for (const polygon of gridToPolygons(s, 2, 0.8))
      if (walkableAreas.length < 500) walkableAreas.push({ id: `area-${walkableAreas.length + 1}`, name: factor < 0.7 ? `Steps ${walkableAreas.length + 1}` : `Ramp ${walkableAreas.length + 1}`, polygon: { outer: polygon.outer, ...(polygon.holes?.length ? { holes: polygon.holes } : {}) }, speedFactor: factor });
  }

  // Obstacles: buildings (named, with courtyards), water, closed land, bollard rows, small objects.
  type Ob = { id: string; name: string; polygon: Polygon; height?: number };
  const obstacles: Ob[] = [];
  const shape = (f: Feature, eps: number): Polygon => {
    const outer = simplify(f.rings[0] ?? [], eps).map(r2);
    const holes = f.holes.map((h) => simplify(h, eps).map(r2)).filter((h) => h.length >= 3);
    return { outer, ...(holes.length ? { holes } : {}) };
  };
  const cutPassages = (outer: Point[]): Point[][] => {
    let pieces = [outer];
    for (const l of passages) {
      pieces = pieces.flatMap((ring) => {
        let cut: { a: Point; b: Point } | null = null;
        for (let k = 1; k < l.length; k++) {
          const a = l[k - 1] as Point;
          const b = l[k] as Point;
          if (pointInRing({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, ring) && (!cut || dist(a, b) > dist(cut.a, cut.b))) cut = { a, b };
        }
        if (!cut) return [ring];
        rep.add("passages", "approximated", "Building passages", l, "A walkable strip is cut through the building along the straight part of the passage.");
        const dir = unit(cut.a, cut.b);
        const hw = Math.max(1.2, footwayWidth({ highway: "footway" }) / 2);
        return [clipRingToSide(ring, cut.a, dir, hw, 1), clipRingToSide(ring, cut.a, dir, hw, -1)].filter((p) => p.length >= 3 && ringArea(p) > 1);
      });
    }
    return pieces;
  };
  buildings.forEach((f, k) => {
    const height = buildingHeight(f.tags);
    const name = name120(f.tags.name ?? f.tags["addr:housename"] ?? `Building ${k + 1}`);
    const base = shape(f, 0.2);
    const pieces = passages.length && !f.holes.length ? cutPassages(base.outer) : [base.outer];
    for (const ring of pieces) if (ring.length >= 3) obstacles.push({ id: "", name, polygon: pieces.length === 1 ? base : { outer: ring }, ...(height !== null ? { height } : {}) });
  });
  for (const f of of("water")) obstacles.push({ id: "", name: name120(f.tags.name ?? "Water"), polygon: shape(f, 0.5) });
  for (const f of of("blocked")) {
    const label = f.tags.natural ?? f.tags.landuse ?? "closed land";
    obstacles.push({ id: "", name: name120(f.tags.name ?? `Not walkable (${label})`), polygon: shape(f, 0.5) });
    rep.add("blocked", "imported", "Non-walkable land (wood, scrub, wetland, construction, flowerbeds, fenced pitches)", f.rings[0]);
  }
  for (const f of of("bollards")) {
    for (const l of f.lines) {
      const len = pathLength(l);
      for (let d = 0.75, n = 0; d < len && n < 200; d += 1.5, n++) {
        const { p } = alongPath(l, d);
        obstacles.push({ id: "", name: f.tags.barrier === "block" ? "Block" : "Bollard", polygon: { outer: rectAt(p, 0.3, 0.3).map(r2) } });
      }
      rep.add("bollardRows", "approximated", "Bollard and block rows", l, "Posts 1.5 m apart leave 1.2 m gaps for people. Cars are not blocked by them (the road model has no barrier for this).");
    }
  }
  for (const [, n] of osm.nodes) {
    const o = pointObstacle(n.tags);
    if (!o) continue;
    const p = at(n.lat, n.lon);
    if (!inBox(p)) continue;
    if (!walkableAt(p)) {
      rep.add("pointsOff", "skipped", "Small objects outside walkable ground", [p], "Trees, benches, bollards and the like only matter on ground people walk on.");
      continue;
    }
    if (obstacles.length >= MAX_OBSTACLES) {
      rep.add("pointsOver", "skipped", "Small objects over the limit of 2000 obstacles", [p], "The venue format holds at most 2000 obstacles.");
      continue;
    }
    obstacles.push({ id: "", name: o.name, polygon: { outer: rectAt(p, o.w, o.d).map(r2) } });
    rep.add(n.tags.natural === "tree" ? "trees" : "points", "imported", n.tags.natural === "tree" ? "Trees (as 0.6 m trunks; the crown is not modelled)" : "Small obstacles (benches, bins, bollards, kiosks, planters, columns)", [p]);
  }
  if (obstacles.length > MAX_OBSTACLES) {
    rep.add("obstaclesOver", "skipped", "Obstacles over the limit of 2000", undefined, "The venue format holds at most 2000 obstacles; the rest were dropped.", obstacles.length - MAX_OBSTACLES);
    obstacles.length = MAX_OBSTACLES;
  }
  const finalObstacles = obstacles.filter((o) => o.polygon.outer.length >= 3).map((o, k) => ({ ...o, id: `obstacle-${k + 1}` }));

  // Destinations: main entrances of named buildings, the event building's first.
  const eventBuilding = (f: Feature) => ["events_venue", "theatre", "arts_centre"].includes(f.tags.amenity ?? "") || f.tags.leisure === "stadium";
  const doorList = [...doors.filter((d) => eventBuilding(d.building)), ...doors.filter((d) => !eventBuilding(d.building))];
  const destinations: Venue["destinations"] = [];
  for (const d of doorList) {
    if (destinations.length >= 100) break;
    const ring = d.building.rings[0] as Point[];
    // Outward: the side of the building edge that is not inside the building.
    let out: Point | null = null;
    for (const s of [-1, 1]) {
      const near = ring.map((q, k) => ({ a: q, b: ring[(k + 1) % ring.length] as Point })).reduce((best, e) => (distToSegment(d.p, e.a, e.b) < distToSegment(d.p, best.a, best.b) ? e : best));
      const u = unit(near.a, near.b);
      const q = { x: d.p.x + s * u.y * 2.5, y: d.p.y - s * u.x * 2.5 };
      if (!pointInRing(q, ring) && walkableAt(q)) {
        out = q;
        break;
      }
    }
    if (!out) {
      rep.add("doorsOff", "skipped", "Main entrances with no walkable ground in front", [d.p], "No destination door is offered.");
      continue;
    }
    destinations.push({ id: `destination-${destinations.length + 1}`, name: name120(`${d.building.tags.name ?? "Building"} entrance`), area: { outer: rectAt(out, 4, 4).map(r2) } });
    rep.add("doors", "imported", "Destination doors (main entrances of named buildings)", [d.p]);
  }
  const preselected = doorList.length > 0 && eventBuilding((doorList[0] as (typeof doors)[number]).building) ? destinations[0]?.name : undefined;
  if (preselected) rep.add("preselect", "approximated", "Event building entrance", undefined, `“${preselected}” is the first destination. The venue format has no preselected destination: choose it in the scenario.`);

  // Sources: public-transport stops in the box.
  const stops = [...osm.nodes.values()].filter((n) => n.tags.highway === "bus_stop" || n.tags.railway === "tram_stop" || n.tags.public_transport === "platform" || n.tags.public_transport === "stop_position");
  const stopPts: { p: Point; name: string }[] = [];
  for (const n of stops) {
    const p = at(n.lat, n.lon);
    if (!inBox(p)) continue;
    if (stopPts.some((s) => dist(s.p, p) < 25)) continue;
    stopPts.push({ p, name: name120(n.tags.name ?? "Public transport stop") });
  }
  // No stop in the box: people walk in where footways and sidewalks leave the map (at most 6
  // places, 40 m apart), on walkable ground just inside the edge.
  const stopsInBox = stopPts.length;
  if (stopPts.length === 0) {
    const edgeDist = (p: Point) => Math.min(p.x, p.y, box.w - p.x, box.h - p.y);
    for (const f of of("path")) {
      for (const line of f.lines) {
        for (const [end, next] of [
          [line[0], line[1]],
          [line[line.length - 1], line[line.length - 2]],
        ] as [Point | undefined, Point | undefined][]) {
          if (!end || !next || edgeDist(end) > 1) continue;
          const l = Math.hypot(next.x - end.x, next.y - end.y) || 1;
          const inside = { x: end.x + ((next.x - end.x) / l) * Math.min(2, l / 2), y: end.y + ((next.y - end.y) / l) * Math.min(2, l / 2) };
          if (!walkableAt(inside) || stopPts.some((s) => dist(s.p, inside) < 40)) continue;
          stopPts.push({ p: inside, name: name120(`${f.tags.name ?? (f.tags.footway === "sidewalk" ? "Sidewalk" : "Footway")} (edge of the map)`) });
        }
      }
    }
    // Keep only the places connected on foot to the gates (or, without gates, to the largest walkable part).
    const label = new Int32Array(g.w * g.h).fill(-1);
    const sizes: number[] = [];
    for (let start = 0; start < label.length; start++) {
      if (g.data[start] !== 1 || label[start] !== -1) continue;
      const id = sizes.length;
      let n = 0;
      const stack = [start];
      label[start] = id;
      while (stack.length) {
        const c = stack.pop() as number;
        n++;
        const ci = c % g.w;
        for (const d of [ci > 0 ? c - 1 : -1, ci < g.w - 1 ? c + 1 : -1, c - g.w, c + g.w]) {
          if (d >= 0 && d < label.length && g.data[d] === 1 && label[d] === -1) {
            label[d] = id;
            stack.push(d);
          }
        }
      }
      sizes.push(n);
    }
    const labelAt = (p: Point) => {
      const i = Math.floor((p.x - g.x0) / g.cell);
      const j = Math.floor((p.y - g.y0) / g.cell);
      return i >= 0 && j >= 0 && i < g.w && j < g.h ? (label[j * g.w + i] as number) : -1;
    };
    const wanted = new Set(gates.map((gt) => labelAt(gt.p)).filter((l) => l >= 0));
    if (wanted.size === 0 && sizes.length) wanted.add(sizes.indexOf(Math.max(...sizes)));
    const keep = stopPts.filter((s) => wanted.has(labelAt(s.p)));
    stopPts.length = 0;
    stopPts.push(...keep.slice(0, 6));
  }
  const share = stopPts.length ? Math.floor(10000 / stopPts.length) / 10000 : 0;

  const site = of("site")[0];
  const venue: Venue = {
    schemaVersion: 1,
    id: options.id,
    name: name120(options.name ?? site?.tags.name ?? "OpenStreetMap import"),
    attribution: "Map data © OpenStreetMap contributors (ODbL)",
    walkableAreas,
    obstacles: finalObstacles,
    sources: stopPts.map((s, k) => ({ id: `source-${k + 1}`, name: s.name, position: r2(s.p), share: k === stopPts.length - 1 ? Math.round((1 - share * (stopPts.length - 1)) * 10000) / 10000 : share })),
    screeningStages: [],
    gateGroups: gates.map((gt, k) => ({
      id: `gate-${k + 1}`,
      name: `Gate ${k + 1}`,
      line: { a: r2({ x: gt.p.x - gt.dir.x * gt.half, y: gt.p.y - gt.dir.y * gt.half }), b: r2({ x: gt.p.x + gt.dir.x * gt.half, y: gt.p.y + gt.dir.y * gt.half }) },
      laneCount: gt.lanes,
      queueLength: 15,
      serviceTime: SERVICE_TIME_PRESETS.turnstile,
      scanFailure: { rate: 0.03, retryTime: { kind: "uniform", min: 5, max: 15 } },
    })),
    destinations,
    ...(roads.length ? { roads } : {}),
    ...(carParks.lots.length ? { parkingLots: carParks.lots, vehicleBarriers: carParks.barriers, vehicleSources: carSources } : {}),
    ...(crossings.length ? { crossings } : {}),
  };
  // The counted groups of the report.
  for (const gt of gates) rep.add("gates", "imported", "Suggested gates (fence crossings, gate and turnstile nodes)", [gt.p]);
  for (const s of stopPts) rep.add("sources", "imported", stopsInBox > 0 ? "Sources at public-transport stops" : "Sources where footways leave the map", [s.p]);
  for (const r of roads) rep.add("roads", "imported", "Roads for cars", r.points);
  for (const f of buildings) rep.add("buildings", "imported", "Buildings (obstacles)", f.rings[0]);
  for (const f of of("water")) rep.add("water", "imported", "Water (obstacles)", f.rings[0]);
  for (const f of of("fence")) for (const l of f.lines) rep.add("fences", "imported", "Fences, walls, hedges, guard rails and other linear barriers", l);
  for (const l of carParks.lots) rep.add("carParks", "imported", "Car parks with stalls and barriers", l.outline.outer);
  return {
    venue,
    report: {
      roads: roads.length,
      walkable: venue.walkableAreas.length,
      obstacles: venue.obstacles.length,
      gates: venue.gateGroups.length,
      sources: venue.sources.length,
      sourcesAtEdges: stopsInBox === 0 && venue.sources.length > 0,
      footways: of("path").length + of("crossing").length,
      buildings: buildings.length,
      carParks: carParks.lots.length,
      stalls: carParks.stalls,
      carSources: new Set(carSources.map((c) => `${c.position.x},${c.position.y}`)).size,
      width: Math.round(box.w),
      height: Math.round(box.h),
      items: rep.list(),
    },
  };
}

/** Joins way node lists end to end into closed rings (multipolygon outers). */
function joinRings(parts: string[][]): string[][] {
  const rings: string[][] = [];
  const left = parts.map((p) => [...p]);
  while (left.length) {
    let ring = left.shift() as string[];
    let grew = true;
    while (ring[0] !== ring[ring.length - 1] && grew) {
      grew = false;
      for (let i = 0; i < left.length; i++) {
        const p = left[i] as string[];
        const end = ring[ring.length - 1];
        if (p[0] === end) ring = [...ring, ...p.slice(1)];
        else if (p[p.length - 1] === end) ring = [...ring, ...[...p].reverse().slice(1)];
        else continue;
        left.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring.length > 3 && ring[0] === ring[ring.length - 1]) rings.push(ring.slice(0, -1));
  }
  return rings;
}

function unit(a: Point, b: Point): Point {
  const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
}

function intersect(a: Point, b: Point, c: Point, d: Point): Point | null {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const den = r.x * s.y - r.y * s.x;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c.x - a.x) * s.y - (c.y - a.y) * s.x) / den;
  const u = ((c.x - a.x) * r.y - (c.y - a.y) * r.x) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { x: a.x + t * r.x, y: a.y + t * r.y } : null;
}
