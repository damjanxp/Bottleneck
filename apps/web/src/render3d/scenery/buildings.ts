/**
 * Buildings and other obstacles (D-079 polish): extruded to `obstacle.height` (else a default by
 * kind) with
 * - façades from one of four material families (concrete, brick, glass, metal cladding), chosen
 *   from the obstacle id: window rows from a procedural atlas, with per-building bay width, floor
 *   height and offsets; windows light up at night (emissive map scaled by `setNight`);
 * - a shop-front ground floor on taller buildings, an entrance door with a canopy on the wall
 *   facing the nearest walkable area, a parapet with coping, roof membranes, and rooftop units on
 *   large roofs;
 * - halls (names like hall, Hala, arena) with metal or glass façades and a standing-seam roof with
 *   a skylight band along the long axis;
 * - free-standing walls in cast concrete; water and flat obstacles as before.
 *
 * Static geometry goes through the Batcher (one draw call per material).
 */

import * as THREE from "three";
import type { Obstacle, Polygon } from "@bottleneck/schema";
import { Batcher, TriangleSink, flatPolygon, prism, ribbon, signedArea, type Pt } from "../map/geometry.ts";
import { LAYER, matte, obstacleHeight, obstacleKind, type Palette3D } from "../map/style.ts";
import { hashString, Rng } from "./hash.ts";
import { ColorSink } from "./props.ts";
import { centroid, closestOnSeg, inPolygon, polygonArea, type SiteMap } from "./site.ts";
import {
  FACADE_BAYS,
  FACADE_FLOORS,
  FACADE_GRID,
  HALL_ROOF_METRES,
  SHOPFRONT_BAYS,
  concreteTexture,
  facadeTextures,
  hallRoofTextures,
  roofTexture,
  shopfrontTextures,
  type FacadeFamily,
} from "./textures.ts";

const HALL = /\b(hall|halls|hala|hale|arena|dvorana|stadium|stadion|expo|exhibition|pavilion|paviljon|sports? ?(centre|center))\b/i;

/** A hall: named like one and at least 400 m² on the ground. */
export function isHall(o: Pick<Obstacle, "name" | "polygon">): boolean {
  return HALL.test(o.name ?? "") && Math.abs(polygonArea(o.polygon.outer)) >= 400;
}

/** The façade family of a building, from its id (halls: metal or glass; small buildings: no curtain walls). */
export function facadeFamily(o: Pick<Obstacle, "id" | "name" | "polygon">, height: number): FacadeFamily {
  const r = (hashString(o.id) % 1000) / 1000;
  if (isHall(o)) return r < 0.7 ? "metal" : "glass";
  const area = Math.abs(polygonArea(o.polygon.outer));
  if (area < 150 || height < 6) return r < 0.6 ? "concrete" : "brick";
  return r < 0.35 ? "concrete" : r < 0.6 ? "brick" : r < 0.75 ? "glass" : "metal";
}

/** Height of the shop-front band at the bottom: the whole wall for kiosks, a ground floor for about half the buildings, none for halls. */
function bandHeight(h: number, kind: "building" | "small", shop: boolean, hall: boolean): number {
  if (kind === "small" || h < 4) return h;
  if (hall || !shop || h < 5.5) return 0;
  return Math.min(4, h * 0.42);
}
const PARAPET = 0.5;

/** Non-indexed triangles with uv, wound to face their normal. */
class UvSink {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  get empty(): boolean {
    return this.positions.length === 0;
  }
  private tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, ua: number[], ub: number[], uc: number[], n: THREE.Vector3): void {
    const facing = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).dot(n);
    const [p, q, up, uq] = facing >= 0 ? [b, c, ub, uc] : [c, b, uc, ub];
    this.positions.push(a.x, a.y, a.z, p.x, p.y, p.z, q.x, q.y, q.z);
    for (let k = 0; k < 3; k++) this.normals.push(n.x, n.y, n.z);
    this.uvs.push(ua[0] as number, ua[1] as number, up[0] as number, up[1] as number, uq[0] as number, uq[1] as number);
  }
  /** A vertical wall quad from venue a to b, y0 … y1, with uv (u at a/b, v at y0/y1). */
  wall(a: Pt, b: Pt, y0: number, y1: number, n: THREE.Vector3, ua: number, ub: number, v0: number, v1: number): void {
    const A0 = new THREE.Vector3(a.x, y0, a.y);
    const B0 = new THREE.Vector3(b.x, y0, b.y);
    const B1 = new THREE.Vector3(b.x, y1, b.y);
    const A1 = new THREE.Vector3(a.x, y1, a.y);
    this.tri(A0, B0, B1, [ua, v0], [ub, v0], [ub, v1], n);
    this.tri(A0, B1, A1, [ua, v0], [ub, v1], [ua, v1], n);
  }
  geometry(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    return geo;
  }
}

function clean(ring: readonly Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (last && Math.abs(last.x - p.x) < 1e-6 && Math.abs(last.y - p.y) < 1e-6) continue;
    out.push(p);
  }
  const f = out[0];
  const l = out[out.length - 1];
  if (out.length > 1 && f && l && Math.abs(f.x - l.x) < 1e-6 && Math.abs(f.y - l.y) < 1e-6) out.pop();
  return out;
}

interface Edge {
  a: Pt;
  b: Pt;
  len: number;
  /** Outward unit normal (venue). */
  o: Pt;
}

/** Edges of the outer ring and holes, each with its outward normal (away from the solid). */
function edgesOf(poly: Polygon): Edge[][] {
  const out: Edge[][] = [];
  const rings: [Pt[], boolean][] = [[clean(poly.outer), true], ...(poly.holes ?? []).map((h): [Pt[], boolean] => [clean(h), false])];
  for (const [ring, outer] of rings) {
    if (ring.length < 3) continue;
    const area = signedArea(ring);
    if (Math.abs(area) < 1e-6) continue;
    const s = (outer ? 1 : -1) * Math.sign(area);
    const list: Edge[] = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as Pt;
      const b = ring[(i + 1) % ring.length] as Pt;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 1e-6) continue;
      list.push({ a, b, len, o: { x: (s * (b.y - a.y)) / len, y: (-s * (b.x - a.x)) / len } });
    }
    out.push(list);
  }
  return out;
}

const n3 = (o: Pt) => new THREE.Vector3(o.x, 0, o.y);

export interface BuildingStats {
  buildings: number;
  halls: number;
  doors: number;
  roofUnits: number;
}

/**
 * Adds every obstacle to the batch (and props to `props`, glowing parts to `glow`); returns a
 * night function for the lit windows.
 */
export function buildObstacles(obstacles: readonly Obstacle[], site: SiteMap, pal: Palette3D, batch: Batcher, props: ColorSink, glow: ColorSink, textures: THREE.Texture[]): { setNight: (level: number) => void; stats: BuildingStats } {
  const stats: BuildingStats = { buildings: 0, halls: 0, doors: 0, roofUnits: 0 };
  const kinds = obstacles.map((o) => obstacleKind(o));
  const anyBuilding = kinds.some((k) => k === "building" || k === "small");
  const anyWall = kinds.includes("wall");

  // ---- Materials (only those used are created).
  const facadeMats = new Map<FacadeFamily, THREE.MeshStandardMaterial>();
  const facadeSinks = new Map<FacadeFamily, UvSink>();
  const facade = (f: FacadeFamily) => {
    let m = facadeMats.get(f);
    if (!m) {
      const t = facadeTextures(f);
      m = new THREE.MeshStandardMaterial({
        map: t.map,
        emissiveMap: t.emissive,
        emissive: new THREE.Color(1, 1, 1),
        emissiveIntensity: 0,
        roughness: f === "glass" ? 0.3 : f === "metal" ? 0.5 : 0.85,
        metalness: f === "glass" ? 0.25 : f === "metal" ? 0.3 : 0,
      });
      // Flow: every façade reads as dark glass (the windows still light up).
      if (pal.flow) {
        m.color.setHex(pal.buildingWall);
        m.roughness = 0.28;
        m.metalness = 0.45;
      }
      facadeMats.set(f, m);
      facadeSinks.set(f, new UvSink());
      batch.define(m, { castShadow: true, receiveShadow: true, uv: true, name: `building-walls-${f}` });
    }
    return facadeSinks.get(f) as UvSink;
  };
  let shopMat: THREE.MeshStandardMaterial | null = null;
  const shopSink = new UvSink();
  let roofMat: THREE.MeshStandardMaterial | null = null;
  let copingMat: THREE.MeshStandardMaterial | null = null;
  let hallRoofMat: THREE.MeshStandardMaterial | null = null;
  const copings = new TriangleSink();
  if (anyBuilding) {
    const s = shopfrontTextures();
    shopMat = new THREE.MeshStandardMaterial({ map: s.map, emissiveMap: s.emissive, emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 0, roughness: 0.4, metalness: 0.15 });
    if (pal.flow) shopMat.color.setHex(0x3a4660);
    batch.define(shopMat, { castShadow: true, receiveShadow: true, uv: true, name: "building-ground-floors" });
    roofMat = matte(0xffffff, 0, { map: roofTexture(), color: pal.flow ? new THREE.Color(pal.roof) : new THREE.Color(pal.roof).lerp(new THREE.Color(0x9aa0a8), 0.35) });
    batch.define(roofMat, { castShadow: true, receiveShadow: true, uv: true, name: "building-roofs" });
    copingMat = matte(pal.flow ? 0x2a3550 : 0xd9d6cf, 0, { roughness: 0.7 });
    batch.define(copingMat, { castShadow: true, receiveShadow: true, name: "building-copings" });
  }
  let wallMat: THREE.MeshStandardMaterial | null = null;
  let wallTopMat: THREE.MeshStandardMaterial | null = null;
  const wallSink = new UvSink();
  if (anyWall) {
    wallMat = matte(0xffffff, 0, { map: concreteTexture(), color: pal.flow ? new THREE.Color(pal.wallBlock) : new THREE.Color(pal.wallBlock).lerp(new THREE.Color(0xd8d4cc), 0.55) });
    wallTopMat = matte(pal.flow ? 0x34405a : 0xcfcac0);
    batch.define(wallMat, { castShadow: true, receiveShadow: true, uv: true, name: "wall-walls" });
    batch.define(wallTopMat, { castShadow: true, receiveShadow: true, name: "wall-roofs" });
  }
  const waterMats = { wall: matte(pal.water, 0, { roughness: 0.25, metalness: 0.1 }), roof: matte(pal.water, 0, { roughness: 0.15, metalness: 0.15 }) };
  const flatMats = { wall: matte(pal.flatObstacle), roof: matte(pal.flatObstacle) };
  const usedWater = kinds.includes("water");
  const usedFlat = kinds.includes("flat");
  if (usedWater) {
    batch.define(waterMats.wall, { receiveShadow: true, name: "water-walls" });
    batch.define(waterMats.roof, { receiveShadow: true, name: "water-roofs" });
  } else {
    waterMats.wall.dispose();
    waterMats.roof.dispose();
  }
  if (usedFlat) {
    batch.define(flatMats.wall, { receiveShadow: true, name: "flat-walls" });
    batch.define(flatMats.roof, { receiveShadow: true, name: "flat-roofs" });
  } else {
    flatMats.wall.dispose();
    flatMats.roof.dispose();
  }

  const unitColors = [0xaeb4ba, 0x9aa1a8, 0xc3c7cb];
  obstacles.forEach((o, idx) => {
    const kind = kinds[idx] as ReturnType<typeof obstacleKind>;
    const h = obstacleHeight(o);
    if (kind === "water" && /fountain/i.test(o.name ?? "")) {
      // A fountain: a stone rim around the basin and a spray column in the middle.
      const rim = 0.5;
      const p = prism(o.polygon, LAYER.floor - 0.02, LAYER.floor + 0.3);
      if (!p) return;
      batch.add(waterMats.roof, p.top);
      const rings = edgesOf(o.polygon);
      const rimSink = new TriangleSink();
      for (const ring of rings) {
        for (const e of ring) {
          const n = n3(e.o);
          const A0 = new THREE.Vector3(e.a.x, 0, e.a.y);
          const B0 = new THREE.Vector3(e.b.x, 0, e.b.y);
          const B1 = new THREE.Vector3(e.b.x, rim, e.b.y);
          const A1 = new THREE.Vector3(e.a.x, rim, e.a.y);
          rimSink.quad(A0, B0, B1, A1, n);
          rimSink.quad(A0, B0, B1, A1, n.clone().negate());
        }
        ribbon(ring.map((e) => e.a), 0.45, rim, true, rimSink);
      }
      props.add(rimSink.geometry(), 0xcfc8bb);
      const c = centroid(o.polygon.outer);
      if (inPolygon(c, o.polygon)) {
        props.cylinder(0.9, 0.7, 0.6, c.x, 0, c.y, 0xcfc8bb, 12);
        props.cylinder(0.35, 0.05, 2.6, c.x, 0.6, c.y, 0xdff1fb, 10);
        props.cylinder(1.6, 0.4, 0.8, c.x, 0.3, c.y, 0xe8f6fd, 12);
      }
      return;
    }
    if (kind === "water" || kind === "flat") {
      const p = prism(o.polygon, LAYER.floor - 0.02, LAYER.floor + h);
      if (!p) return;
      const m = kind === "water" ? waterMats : flatMats;
      batch.add(m.roof, p.top);
      batch.add(m.wall, p.walls);
      return;
    }
    const rings = edgesOf(o.polygon);
    if (rings.length === 0) return;
    if (kind === "wall") {
      const sink = wallSink;
      for (const ring of rings) {
        let u = 0;
        for (const e of ring) {
          sink.wall(e.a, e.b, 0, h, n3(e.o), u, u + e.len, 0, h);
          u += e.len;
        }
      }
      const top = flatPolygon(o.polygon, h);
      batch.add(wallTopMat as THREE.Material, top);
      return;
    }

    // ---- Buildings and kiosks.
    stats.buildings++;
    const rng = new Rng(hashString(o.id || `obstacle-${idx}`));
    const hall = isHall(o);
    if (hall) stats.halls++;
    const family = facadeFamily({ id: o.id || `obstacle-${idx}`, name: o.name, polygon: o.polygon }, h);
    const grid = FACADE_GRID[family];
    const band = bandHeight(h, kind, rng.next() < 0.55, hall);
    const parapet = h >= 4 ? Math.min(PARAPET, h * 0.08) : 0;
    const wallTop = h - parapet;
    const bayW = grid.bay * (0.88 + 0.28 * rng.next()) * (hall ? 1.25 : 1);
    const upper = Math.max(0, wallTop - band);
    const floors = upper > 0.5 ? Math.max(1, Math.round(upper / (grid.floor * (hall ? 1.6 : 1)))) : 0;
    const bayOffset = Math.floor(rng.next() * FACADE_BAYS);
    const floorOffset = Math.floor(rng.next() * FACADE_FLOORS);
    const pierU = (bayOffset + 0.06) / FACADE_BAYS;
    const sink = floors > 0 ? facade(family) : null;
    for (const ring of rings) {
      let bays = 0;
      let shopBays = 0;
      for (const e of ring) {
        const n = n3(e.o);
        // Shop front band (bays of about 4 m); short edges get a plain frame column.
        if (band > 0) {
          const nb = e.len >= 2 ? Math.max(1, Math.round(e.len / 4)) : 0;
          const u0 = nb > 0 ? shopBays / SHOPFRONT_BAYS : 0.004;
          const u1 = nb > 0 ? (shopBays + nb) / SHOPFRONT_BAYS : 0.004;
          shopSink.wall(e.a, e.b, 0, Math.min(band, wallTop), n, u0, u1, 0, Math.min(1, wallTop / band));
          shopBays += nb;
        }
        if (sink && floors > 0) {
          const nb = e.len >= bayW * 0.6 ? Math.max(1, Math.round(e.len / bayW)) : 0;
          const u0 = nb > 0 ? (bays + bayOffset) / FACADE_BAYS : pierU;
          const u1 = nb > 0 ? (bays + bayOffset + nb) / FACADE_BAYS : pierU;
          sink.wall(e.a, e.b, band, wallTop, n, u0, u1, floorOffset / FACADE_FLOORS, (floorOffset + floors) / FACADE_FLOORS);
          bays += nb;
        }
        // Parapet: outer face, inner face, coping on top.
        if (parapet > 0) {
          const A0 = new THREE.Vector3(e.a.x, wallTop, e.a.y);
          const B0 = new THREE.Vector3(e.b.x, wallTop, e.b.y);
          const B1 = new THREE.Vector3(e.b.x, h, e.b.y);
          const A1 = new THREE.Vector3(e.a.x, h, e.a.y);
          copings.quad(A0, B0, B1, A1, n);
          copings.quad(A0, B0, B1, A1, n.clone().negate());
        }
      }
      if (parapet > 0 || kind === "small") ribbon(ring.map((e) => e.a), kind === "small" && parapet === 0 ? 0.5 : 0.32, h, true, copings);
    }

    // Roof.
    const roofY = parapet > 0 ? wallTop + 0.04 : h;
    const roof = flatPolygon(o.polygon, roofY, 1);
    if (roof) {
      if (hall) {
        // Standing seams and a skylight along the long axis: u across it, v along it.
        let axis = { x: 1, y: 0 };
        let best = 0;
        for (const e of rings[0] as Edge[]) {
          if (e.len > best) {
            best = e.len;
            axis = { x: (e.b.x - e.a.x) / e.len, y: (e.b.y - e.a.y) / e.len };
          }
        }
        const c = centroid(o.polygon.outer);
        const pos = roof.getAttribute("position");
        const uv = roof.getAttribute("uv");
        for (let i = 0; i < pos.count; i++) {
          const dx = pos.getX(i) - c.x;
          const dz = pos.getZ(i) - c.y;
          uv.setXY(i, -dx * axis.y + dz * axis.x + HALL_ROOF_METRES / 2, dx * axis.x + dz * axis.y);
        }
        if (!hallRoofMat) {
          const t = hallRoofTextures();
          hallRoofMat = new THREE.MeshStandardMaterial({ map: t.map, emissiveMap: t.emissive, emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 0, roughness: 0.45, metalness: 0.35 });
          if (pal.flow) hallRoofMat.color.setHex(0x1c2538);
          batch.define(hallRoofMat, { castShadow: true, receiveShadow: true, uv: true, name: "hall-roofs" });
        }
        batch.add(hallRoofMat, roof);
      } else batch.add(roofMat as THREE.Material, roof);
    }

    // Rooftop units on large flat roofs (not halls).
    const area = Math.abs(polygonArea(o.polygon.outer));
    const longest = (rings[0] as Edge[]).reduce((m, e) => (e.len > m.len ? e : m), (rings[0] as Edge[])[0] as Edge);
    const ax = { x: (longest.b.x - longest.a.x) / longest.len, y: (longest.b.y - longest.a.y) / longest.len };
    const axYaw = Math.atan2(-ax.y, ax.x);
    /** Venue point at local (lx along the long axis, lz across it) from p. */
    const local = (p: Pt, lx: number, lz: number): Pt => ({ x: p.x + lx * ax.x - lz * ax.y, y: p.y + lx * ax.y + lz * ax.x });
    if (!hall && area > 250 && h >= 6) {
      const want = Math.min(5, Math.max(1, Math.floor(area / 450)));
      const bb = bbox(o.polygon.outer);
      let placed = 0;
      for (let tries = 0; tries < 30 && placed < want; tries++) {
        const w = rng.range(1.6, 3.6);
        const d = rng.range(1.2, 2.2);
        const p = { x: rng.range(bb.minX, bb.maxX), y: rng.range(bb.minY, bb.maxY) };
        const ok = [
          [1, 1],
          [1, -1],
          [-1, 1],
          [-1, -1],
        ].every(([sx, sy]) => inPolygon(local(p, (sx as number) * (w / 2 + 1.2), (sy as number) * (d / 2 + 1.2)), o.polygon));
        if (!ok) continue;
        const uh = rng.range(0.9, 1.6);
        const c = unitColors[placed % unitColors.length] as number;
        props.box(w, uh, d, p.x, roofY, p.y, axYaw, c);
        props.box(w * 0.8, 0.12, d * 0.8, p.x, roofY + uh, p.y, axYaw, 0x6d747b);
        if (w > 2.4) {
          // Two fan grilles on top.
          for (const k of [1, -1]) {
            const f = local(p, (k * w) / 4, 0);
            props.cylinder(0.38, 0.38, 0.1, f.x, roofY + uh + 0.12, f.y, 0x3d4349, 10);
          }
        }
        placed++;
        stats.roofUnits++;
      }
    } else if (hall) {
      // Roof vents in a row along the hall's long axis, beside the skylight.
      const c = centroid(o.polygon.outer);
      for (const k of [-1, 0, 1]) {
        const p = local(c, k * longest.len * 0.28, HALL_ROOF_METRES * 0.25);
        if (!inPolygon(p, o.polygon)) continue;
        props.box(2.2, 0.9, 2.2, p.x, roofY, p.y, axYaw, 0xb9bfc5);
        stats.roofUnits++;
      }
    }

    // Entrance: on the longest wall that faces the nearest walkable area.
    const door = chooseDoorEdge(rings[0] as Edge[], o.polygon, site, hall ? 6 : kind === "small" ? 1.4 : 2.5);
    if (door) {
      stats.doors++;
      const e = door;
      const m = { x: (e.a.x + e.b.x) / 2, y: (e.a.y + e.b.y) / 2 };
      const yaw = Math.atan2(-(e.b.y - e.a.y), e.b.x - e.a.x);
      const dw = Math.min(e.len * 0.6, hall ? 6 : kind === "small" ? 1.2 : 2.4);
      const dh = Math.min(hall ? 4.2 : kind === "small" ? 2.1 : 2.4, h - 0.3);
      const at = (out: number): Pt => ({ x: m.x + e.o.x * out, y: m.y + e.o.y * out });
      const f = at(0.04);
      props.box(dw + 0.3, dh + 0.15, 0.1, f.x, 0, f.y, yaw, 0x59616a);
      const g = at(0.07);
      props.box(dw, dh, 0.1, g.x, 0, g.y, yaw, 0x26303a);
      const s = at(0.12);
      props.box(0.05, dh, 0.03, s.x, 0, s.y, yaw, 0x8a939c);
      if (h > dh + 0.8) {
        const cp = at(0.75);
        props.box(dw + 1.2, 0.18, 1.5, cp.x, dh + 0.35, cp.y, yaw, 0x4a525b);
        const gl = at(1.0);
        glow.box(dw * 0.8, 0.04, 0.25, gl.x, dh + 0.31, gl.y, yaw, 0xfff1d6);
      }
    }
  });

  for (const [f, sink] of facadeSinks) if (!sink.empty) batch.add(facadeMats.get(f) as THREE.Material, sink.geometry());
  if (shopMat && !shopSink.empty) batch.add(shopMat, shopSink.geometry());
  if (copingMat) batch.add(copingMat, copings);
  if (wallMat && !wallSink.empty) batch.add(wallMat, wallSink.geometry());
  for (const m of [...facadeMats.values(), shopMat, roofMat, wallMat, hallRoofMat]) {
    const mm = m as THREE.MeshStandardMaterial | null;
    if (mm?.map) textures.push(mm.map);
    if (mm?.emissiveMap) textures.push(mm.emissiveMap);
  }

  const lit = [...facadeMats.values()];
  return {
    stats,
    setNight(level) {
      const n = Math.max(0, Math.min(1, level));
      // Windows come on through dusk: barely at 0.2, fully at night.
      const w = Math.max(0, Math.min(1, (n - 0.12) / 0.6));
      for (const m of lit) m.emissiveIntensity = 1.5 * w;
      if (shopMat) shopMat.emissiveIntensity = 1.3 * w;
      if (hallRoofMat) hallRoofMat.emissiveIntensity = 0.9 * w;
    },
  };
}

function bbox(ring: readonly Pt[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * The wall for the entrance: among edges at least `minLen` long, the one whose outward side
 * faces the nearest walkable floor best (an edge opening straight onto a floor wins), longer
 * edges preferred.
 */
export function chooseDoorEdge(edges: readonly Edge[], poly: Polygon, site: SiteMap, minLen: number): Edge | null {
  const c = centroid(poly.outer);
  // Nearest walkable boundary point to the building (searched within 80 m).
  let target: Pt | null = null;
  let bd = Infinity;
  site.walk.query(c, 80, (it) => {
    for (const ring of [it.poly.outer]) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const q = closestOnSeg(c, ring[j] as Pt, ring[i] as Pt);
        const d = Math.hypot(q.x - c.x, q.y - c.y);
        if (d < bd) {
          bd = d;
          target = q;
        }
      }
    }
  });
  let best: Edge | null = null;
  let score = -Infinity;
  for (const e of edges) {
    if (e.len < minLen) continue;
    const m = { x: (e.a.x + e.b.x) / 2, y: (e.a.y + e.b.y) / 2 };
    const out = { x: m.x + e.o.x * 2, y: m.y + e.o.y * 2 };
    if (site.inObstacle(out)) continue; // another building or wall right in front
    let s = Math.sqrt(e.len);
    if (site.inWalkable(out)) s += 100;
    else if (target) {
      const t = target as Pt;
      const dx = t.x - m.x;
      const dy = t.y - m.y;
      const dl = Math.hypot(dx, dy) || 1;
      s += 20 * ((dx * e.o.x + dy * e.o.y) / dl);
    }
    if (s > score) {
      score = s;
      best = e;
    }
  }
  return best;
}
