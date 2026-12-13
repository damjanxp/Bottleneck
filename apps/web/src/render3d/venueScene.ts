/**
 * The venue as a 3D scene (D-079; contract in contracts.ts), polished to look like a real place:
 *
 * - ground: tiled grass with soft patches (scenery/ground.ts); walkable floors in paving with a
 *   faint 5 m joint grid; destinations in the same paving, tinted green; roads, aisles and car
 *   parks in asphalt (all procedural textures with world-space UVs, scenery/textures.ts);
 * - buildings with façades, windows that light up at night, shop fronts, doors, parapets and
 *   rooftop units; halls with a standing-seam roof; walls in cast concrete (scenery/buildings.ts);
 * - the queueing furniture per lane (map/lanes.ts) and roads, car parks, crossings and barriers
 *   (map/vehicles.ts); sources as bus-stop shelters with a ring on the floor;
 * - scenery (decoration only, never read by the simulation): trees and bushes, street lamps,
 *   benches, bins, bollards and signposts, a stage in each destination, entrance arches and flags,
 *   food stands and toilets, stewards at the lanes (scenery/*.ts).
 *
 * The flow look (theme.flow, D-083 R8) swaps the palette for the landing page's night scene: a near
 * black ground with a faint 5 m grid, dark glass buildings with glowing cyan edges (scenery/edges.ts),
 * glowing road markings and corridors lit by their queue pressure (map/lanes.ts).
 *
 * Static geometry is merged into one mesh per material (map/geometry.ts Batcher); props of many
 * colours share one vertex-coloured material; repeated things are instanced. Placement is
 * deterministic (hashes of the venue's ids). Everything is built in code (no loaders, no fetches;
 * D-009).
 */

import * as THREE from "three";
import type { BuildVenueScene, VenueScene } from "./contracts.ts";
import { Batcher, Bounds2, TriangleSink, boxAt, flatPolygon, flatRing, polygonWalls, ribbon, yawOf } from "./map/geometry.ts";
import { buildLanes } from "./map/lanes.ts";
import { GRID_METRES, LAYER, matte, palette3D } from "./map/style.ts";
import { buildVehicles } from "./map/vehicles.ts";
import { buildObstacles } from "./scenery/buildings.ts";
import { buildEdgeLines } from "./scenery/edges.ts";
import { buildEvent, planEntrances, planStaff, planStages, planStands, type EventPlan } from "./scenery/event.ts";
import { buildFurniture, planFurniture, type FurniturePlan } from "./scenery/furniture.ts";
import { buildCity, onCity, planCity, planParkland, type CityPlan } from "./scenery/city.ts";
import { buildGround } from "./scenery/ground.ts";
import { hashString } from "./scenery/hash.ts";
import { LabelFaces } from "./scenery/labels.ts";
import { buildNature, planNature, type NaturePlan } from "./scenery/nature.ts";
import { ColorSink, glowLevel, glowMaterial, propMaterial } from "./scenery/props.ts";
import { SiteMap, Spacing, inPolygon } from "./scenery/site.ts";
import { asphaltTextures, pavingTextures } from "./scenery/textures.ts";
import { dashSegments, roadWidth } from "../render/vehicleGeometry.ts";

/** Ground beyond the venue on every side (metres, at least). */
const GROUND_MARGIN = 250;

/** Bounds of the venue on the ground: walkable areas, obstacles, destinations, sources, site roads, aisles and lots (public roads may run off the view, as in 2D). */
export function venueBounds(input: Parameters<BuildVenueScene>[0]): VenueScene["bounds"] {
  const { venue, vehicleLayout } = input;
  const b = new Bounds2();
  for (const a of venue.walkableAreas) b.addAll(a.polygon.outer);
  for (const o of venue.obstacles) b.addAll(o.polygon.outer);
  for (const d of venue.destinations) b.addAll(d.area.outer);
  for (const s of venue.sources) b.add(s.position);
  for (const l of input.lanes) {
    b.add(l.service);
    b.add(l.queueTail);
  }
  if (vehicleLayout) {
    for (const r of vehicleLayout.roads) if (!r.publicRoad) b.addAll(r.points);
    for (const a of vehicleLayout.aisles) b.addAll(a.points);
    for (const l of vehicleLayout.lots) b.addAll(l.outline);
  } else {
    for (const r of venue.roads ?? []) if (!r.publicRoad) b.addAll(r.points);
    for (const l of venue.parkingLots ?? []) b.addAll(l.outline.outer);
  }
  return b.value();
}

/** Where the scenery goes (deterministic: the same venue gives the same plan). Exposed for tests. */
export interface SceneryPlan {
  nature: NaturePlan;
  furniture: FurniturePlan;
  event: EventPlan;
  city: CityPlan;
}

/** The box of everything the venue draws: its bounds and every road. */
export function usedBox(input: Parameters<BuildVenueScene>[0]): { minX: number; minY: number; maxX: number; maxY: number } {
  const bounds = venueBounds(input);
  const all = new Bounds2();
  all.add({ x: bounds.minX, y: bounds.minY });
  all.add({ x: bounds.maxX, y: bounds.maxY });
  for (const r of input.vehicleLayout?.roads ?? input.venue.roads ?? []) all.addAll(r.points);
  return all.value();
}

/** Road ends on the edge of the used box, pointing outwards: the city's streets continue them. */
function roadEnds(input: Parameters<BuildVenueScene>[0], box: ReturnType<typeof usedBox>): { p: { x: number; y: number }; dx: number; dy: number; width: number }[] {
  const out: { p: { x: number; y: number }; dx: number; dy: number; width: number }[] = [];
  const laneWidth = input.vehicleLayout?.laneWidth ?? 3;
  for (const r of input.vehicleLayout?.roads ?? input.venue.roads ?? []) {
    const pts = r.points;
    if (pts.length < 2) continue;
    for (const [end, prev] of [
      [pts[0], pts[1]],
      [pts[pts.length - 1], pts[pts.length - 2]],
    ] as const) {
      if (!end || !prev) continue;
      const onEdge = Math.min(Math.abs(end.x - box.minX), Math.abs(end.x - box.maxX), Math.abs(end.y - box.minY), Math.abs(end.y - box.maxY)) < 1.5;
      const l = Math.hypot(end.x - prev.x, end.y - prev.y);
      if (!onEdge || l < 1e-6) continue;
      out.push({ p: { x: end.x, y: end.y }, dx: (end.x - prev.x) / l, dy: (end.y - prev.y) / l, width: roadWidth({ direction: r.direction ?? "twoWay", laneCount: r.laneCount ?? 1 }, laneWidth) + 1 });
    }
  }
  return out;
}

export function planScenery(input: Parameters<BuildVenueScene>[0], site = new SiteMap(input)): SceneryPlan {
  const bounds = venueBounds(input);
  const seed = hashString(`${input.venue.id ?? ""}|${input.venue.name}`);
  const spacing = new Spacing();
  const entrances = planEntrances(input, site, spacing);
  const stages = planStages(input, site);
  const staff = planStaff(input.lanes, site);
  for (const s of staff) spacing.take(s, 0.5);
  const stands = planStands(site, spacing, seed);
  const furniture = planFurniture(input, site, spacing, seed);
  const used = usedBox(input);
  const city = planCity(used, roadEnds(input, used), seed);
  const planted = planNature(site, bounds, seed);
  // The venue's own trees stay off the streets that join its roads to the city.
  const trees = planted.trees.filter((t) => !onCity(city, t, 2));
  trees.push(...planParkland(site, city, trees.length, seed));
  const nature = { trees, bushes: planted.bushes.filter((b) => !onCity(city, b, 1)) };
  return { nature, furniture, event: { stages, arches: entrances.arches, flags: entrances.flags, stands, staff }, city };
}

export const buildVenueScene: BuildVenueScene = (input) => {
  const { venue, lanes, vehicleLayout, theme } = input;
  const flow = theme.flow === true;
  const pal = palette3D(theme.dark, flow);
  const group = new THREE.Group();
  group.name = "venue";
  const batch = new Batcher();
  const textures: THREE.Texture[] = [];
  const bounds = venueBounds(input);
  const site = new SiteMap(input);

  // ---- Ground: grass beyond the venue and every road.
  const allBox = usedBox(input);
  const size = Math.max(allBox.maxX - allBox.minX, allBox.maxY - allBox.minY);
  const plan = planScenery(input, site);
  // The ground reaches well past the city (into the fog).
  const cityReach = Math.max(allBox.minX - plan.city.outer.minX, plan.city.outer.maxX - allBox.maxX, allBox.minY - plan.city.outer.minY, plan.city.outer.maxY - allBox.maxY);
  group.add(buildGround(allBox, Math.max(GROUND_MARGIN, size, cityReach + 600), LAYER.ground, bounds, flow));

  // ---- Walkable floors: paved slabs with a kerb; destinations on top in tinted paving.
  const paving = pavingTextures(GRID_METRES);
  textures.push(paving.map, paving.normal);
  const floorMat = matte(pal.floor, 1, { map: paving.map, normalMap: paving.normal, normalScale: new THREE.Vector2(0.5, 0.5), roughness: 0.9 });
  const kerbMat = matte(pal.kerb);
  const destMat = matte(pal.destination, 2, { map: paving.map, normalMap: paving.normal, normalScale: new THREE.Vector2(0.4, 0.4), roughness: 0.85 });
  const destEdgeMat = matte(pal.destinationEdge, 3);
  batch.define(floorMat, { receiveShadow: true, uv: true, name: "floors" });
  batch.define(kerbMat, { receiveShadow: true, name: "kerbs" });
  batch.define(destMat, { receiveShadow: true, uv: true, name: "destinations" });
  batch.define(destEdgeMat, { receiveShadow: true, name: "destination-edges" });
  const kerbs = new TriangleSink();
  for (const a of venue.walkableAreas) {
    batch.add(floorMat, flatPolygon(a.polygon, LAYER.floor, 1));
    polygonWalls(a.polygon, LAYER.ground, LAYER.floor, kerbs);
  }
  batch.add(kerbMat, kerbs);
  const destEdges = new TriangleSink();
  for (const d of venue.destinations) {
    batch.add(destMat, flatPolygon(d.area, LAYER.destination, 1));
    ribbon(d.area.outer, 0.35, LAYER.destination, true, destEdges);
  }
  batch.add(destEdgeMat, destEdges);

  // ---- Props: one vertex-coloured material for everything static; one glow material for lamps, screens and lights.
  const props = new ColorSink();
  const glow = new ColorSink();
  const propMat = propMaterial();
  const glowMat = glowMaterial();
  const labels = new LabelFaces();

  // ---- Obstacles: buildings, halls, walls, water, flat areas.
  const buildings = buildObstacles(venue.obstacles, site, pal, batch, props, glow, textures);
  if (flow) {
    const edges = buildEdgeLines(venue.obstacles);
    if (edges) group.add(edges);
  }

  // ---- Sources: a bus-stop shelter facing the venue, a ring on the floor.
  const sourceMat = matte(pal.source, 0, { roughness: 0.5 });
  const sourceRingMat = matte(pal.source, 4);
  const shelterPostMat = matte(pal.post);
  batch.define(sourceMat, { castShadow: true, receiveShadow: true, name: "source-shelters" });
  batch.define(sourceRingMat, { receiveShadow: true, name: "source-rings" });
  batch.define(shelterPostMat, { castShadow: true, name: "source-posts" });
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  for (const s of venue.sources) {
    const p = s.position;
    const dl = Math.hypot(cx - p.x, cy - p.y);
    const f = dl > 1e-6 ? { x: (cx - p.x) / dl, y: (cy - p.y) / dl } : { x: 1, y: 0 };
    const back = { x: p.x - f.x * 1.6, y: p.y - f.y * 1.6 };
    const yaw = yawOf(f.x, f.y);
    batch.add(sourceRingMat, flatRing(p.x, p.y, 1.4, 1.8, LAYER.floorMark));
    // Panel across the facing direction (local z), roof over it, two posts, a bench inside.
    batch.add(sourceMat, boxAt(0.08, 2.1, 2.6, back.x, LAYER.floor, back.y, yaw));
    batch.add(sourceMat, boxAt(1.5, 0.12, 3.0, back.x + f.x * 0.6, LAYER.floor + 2.3, back.y + f.y * 0.6, yaw));
    for (const side of [1, -1]) {
      const n = { x: -f.y * side * 1.35, y: f.x * side * 1.35 };
      batch.add(shelterPostMat, boxAt(0.08, 2.3, 0.08, back.x + f.x * 1.2 + n.x, LAYER.floor, back.y + f.y * 1.2 + n.y));
    }
    props.box(0.4, 0.08, 2.0, back.x + f.x * 0.35, LAYER.floor + 0.45, back.y + f.y * 0.35, yaw, 0xa8743f);
    props.box(0.3, 0.45, 1.8, back.x + f.x * 0.35, LAYER.floor, back.y + f.y * 0.35, yaw, 0x3b4148);
    glow.box(0.6, 0.03, 2.2, back.x + f.x * 0.6, LAYER.floor + 2.27, back.y + f.y * 0.6, yaw, 0xf4f8ff);
  }

  // ---- Lanes and vehicles.
  const laneParts = buildLanes(venue, lanes, pal, batch, group);
  const asphalt = asphaltTextures();
  const vehicles = vehicleLayout ? buildVehicles(vehicleLayout, pal, batch, group, asphalt) : null;
  if (!vehicleLayout) {
    // No cars in this scenario: the venue's roads and car parks are still there, empty.
    const drawn = drawStaticRoads(venue, pal, batch, asphalt);
    if (!drawn) {
      asphalt.map.dispose();
      asphalt.normal.dispose();
    } else textures.push(asphalt.map, asphalt.normal);
  }

  // ---- Scenery.
  buildNature(plan.nature, group);
  const city = buildCity(plan.city, pal, site, batch, group, props, glow, glowMat, textures);
  const furniture = buildFurniture(plan.furniture, group, labels, glowMat);
  const event = buildEvent(plan.event, input, group, props, glow, labels);

  batch.define(propMat, { castShadow: true, receiveShadow: true, name: "props" });
  batch.define(glowMat, { name: "glow" });
  if (!props.empty) batch.add(propMat, props.geometry());
  if (!glow.empty) batch.add(glowMat, glow.geometry());
  const signs = labels.build("sign-faces");
  if (signs) {
    signs.mesh.castShadow = true;
    group.add(signs.mesh);
  }

  batch.build(group);
  // Materials defined but never given geometry are not in the tree: free them (and their textures) now.
  const inTree = new Set<THREE.Material>();
  group.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (m) for (const x of Array.isArray(m) ? m : [m]) inTree.add(x);
  });
  for (const m of [...batch.materials(), glowMat]) {
    if (inTree.has(m)) continue;
    for (const v of Object.values(m)) if (v instanceof THREE.Texture && !textures.includes(v)) v.dispose();
    m.dispose();
  }
  group.updateMatrixWorld(true);

  let disposed = false;
  let night = -1;
  const scene: VenueScene = {
    group,
    bounds,
    setLaneStates: (states) => laneParts.setStates(states),
    setNight: (level) => {
      const n = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      if (n === night) return;
      night = n;
      glowMat.color.setScalar(glowLevel(n));
      buildings.setNight(n);
      city.setNight(n);
      furniture.setNight(n);
      event.setNight(n);
      if (signs) signs.material.emissiveIntensity = 0.05 + 0.55 * n;
    },
    setBarrierStates: (states) => vehicles?.setBarrierStates(states),
    setSelectedLane: (laneId) => laneParts.setSelected(laneId),
    pickLane: (ray) => laneParts.pick(ray),
    setDetail: (full) => city.setDetail(full),
    tick: (dt, playing = false) => {
      const barriers = vehicles?.tick(dt) ?? false;
      // Street traffic moves only while the simulation plays (a paused view stays still).
      const traffic = playing ? city.tick(dt) : false;
      return barriers || traffic;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      disposeTree(group, textures);
    },
  };
  scene.setNight(0);
  return scene;
};

/** The venue's roads and car parks as plain asphalt with markings (scenarios without cars). False when there are none. */
function drawStaticRoads(venue: Parameters<BuildVenueScene>[0]["venue"], pal: ReturnType<typeof palette3D>, batch: Batcher, asphalt: { map: THREE.Texture; normal: THREE.Texture }): boolean {
  const roads = venue.roads ?? [];
  const lots = venue.parkingLots ?? [];
  if (roads.length === 0 && lots.length === 0) return false;
  const surface = { map: asphalt.map, normalMap: asphalt.normal, normalScale: new THREE.Vector2(0.6, 0.6), roughness: 0.92 };
  const lotMat = matte(pal.lot, 5, surface);
  const roadMat = matte(pal.road, 9, surface);
  const publicMat = matte(pal.publicRoad, 8, surface);
  const markMat = matte(pal.marking, 11, { roughness: 0.7 });
  const edgeMat = matte(pal.lotEdge, 6);
  if (pal.flow) {
    markMat.emissive.setHex(pal.marking);
    markMat.emissiveIntensity = 0.55;
    edgeMat.emissive.setHex(pal.lotEdge);
    edgeMat.emissiveIntensity = 0.6;
  }
  batch.define(lotMat, { receiveShadow: true, uv: true, name: "static-lots" });
  batch.define(roadMat, { receiveShadow: true, uv: true, name: "static-roads" });
  batch.define(publicMat, { receiveShadow: true, uv: true, name: "static-public-roads" });
  batch.define(markMat, { receiveShadow: true, name: "static-road-markings" });
  batch.define(edgeMat, { receiveShadow: true, name: "static-lot-edges" });
  const edges = new TriangleSink();
  for (const l of lots) {
    batch.add(lotMat, flatPolygon(l.outline, LAYER.lot));
    ribbon(l.outline.outer, 0.4, LAYER.lotLine, true, edges);
    // Painted stalls: back-to-back rows of 2.5 m × 5 m with 6 m aisles, where they fit inside the outline.
    const b = new Bounds2();
    b.addAll(l.outline.outer);
    const bb = b.value();
    for (let y = bb.minY + 7; y + 10 <= bb.maxY - 1; y += 16) {
      for (const ry of [y, y + 5]) {
        for (let x = bb.minX + 3; x <= bb.maxX - 3; x += 2.5) {
          const a = { x, y: ry };
          const c = { x, y: ry + 5 };
          if (inPolygon(a, l.outline) && inPolygon(c, l.outline)) ribbon([a, c], 0.12, LAYER.lotLine, false, edges);
        }
      }
    }
  }
  batch.add(edgeMat, edges);
  const plain = new TriangleSink();
  const pub = new TriangleSink();
  const marks = new TriangleSink();
  for (const r of roads) {
    const w = roadWidth({ direction: r.direction ?? "twoWay", laneCount: r.laneCount ?? 1 }, 3);
    ribbon(r.points, w, r.publicRoad ? LAYER.publicRoad : LAYER.road, false, r.publicRoad ? pub : plain);
    if ((r.direction ?? "twoWay") === "twoWay") for (const [x1, y1, x2, y2] of dashSegments(r.points, 3, 3)) ribbon([{ x: x1, y: y1 }, { x: x2, y: y2 }], 0.18, LAYER.marking, false, marks);
  }
  batch.add(roadMat, plain);
  batch.add(publicMat, pub);
  batch.add(markMat, marks);
  return true;
}

/** Frees every geometry, material and texture under `root` (shared ones once), plus `extra` textures. */
export function disposeTree(root: THREE.Object3D, extra: readonly THREE.Texture[] = []): { geometries: number; materials: number; textures: number } {
  const geos = new Set<THREE.BufferGeometry>();
  const mats = new Set<THREE.Material>();
  const texs = new Set<THREE.Texture>(extra);
  const meshes: THREE.Object3D[] = [];
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) geos.add(m.geometry);
    if (m.material) for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mats.add(mat);
    meshes.push(o);
  });
  for (const mat of mats) {
    for (const v of Object.values(mat)) if (v instanceof THREE.Texture) texs.add(v);
  }
  for (const o of meshes) if (o instanceof THREE.InstancedMesh) o.dispose();
  for (const g of geos) g.dispose();
  for (const m of mats) m.dispose();
  for (const t of texs) t.dispose();
  return { geometries: geos.size, materials: mats.size, textures: texs.size };
}
