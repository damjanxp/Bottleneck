/**
 * The venue as a stylised low-poly 3D scene (3D trial, D-079; contract in contracts.ts):
 *
 * - a large ground plane, the walkable areas as slightly raised paved floors (with holes and a
 *   5 m paving grid made in code), destinations as green floors with an edge;
 * - obstacles extruded to `obstacle.height` (else a default by kind: building, wall, kiosk,
 *   water, flat), with a darker roof and edge lines; walls cast and receive shadows;
 * - the queueing furniture per lane (map/lanes.ts) and roads, car parks, crossings and barriers
 *   (map/vehicles.ts);
 * - sources as bus-stop shelters with a ring on the floor.
 *
 * Static geometry is merged into one mesh per material (map/geometry.ts Batcher); repeated small
 * parts are instanced. Everything is built in code (no loaders, no fetches; D-009).
 */

import * as THREE from "three";
import type { BuildVenueScene, VenueScene } from "./contracts.ts";
import { Batcher, Bounds2, TriangleSink, boxAt, flatPolygon, flatRing, polygonWalls, prism, ribbon, ringEdges, yawOf } from "./map/geometry.ts";
import { buildLanes } from "./map/lanes.ts";
import { GRID_METRES, LAYER, matte, obstacleHeight, obstacleKind, palette3D, type ObstacleKind } from "./map/style.ts";
import { floorGridTexture } from "./map/textures.ts";
import { buildVehicles } from "./map/vehicles.ts";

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

export const buildVenueScene: BuildVenueScene = (input) => {
  const { venue, lanes, vehicleLayout, theme } = input;
  const pal = palette3D(theme.dark);
  const group = new THREE.Group();
  group.name = "venue";
  const batch = new Batcher();
  const textures: THREE.Texture[] = [];
  const bounds = venueBounds(input);

  // ---- Ground: beyond the venue and every road.
  const all = new Bounds2();
  all.add({ x: bounds.minX, y: bounds.minY });
  all.add({ x: bounds.maxX, y: bounds.maxY });
  for (const r of vehicleLayout?.roads ?? venue.roads ?? []) all.addAll(r.points);
  const size = Math.max(all.maxX - all.minX, all.maxY - all.minY);
  const margin = Math.max(GROUND_MARGIN, size);
  const groundMat = matte(pal.ground, 0, { roughness: 1 });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(all.maxX - all.minX + 2 * margin, all.maxY - all.minY + 2 * margin), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set((all.minX + all.maxX) / 2, LAYER.ground, (all.minY + all.maxY) / 2);
  ground.receiveShadow = true;
  ground.name = "ground";
  ground.updateMatrix();
  ground.matrixAutoUpdate = false;
  group.add(ground);

  // ---- Walkable floors: paved slabs with a kerb; destinations on top.
  const grid = floorGridTexture(pal.floor, pal.floorLine);
  textures.push(grid);
  const floorMat = matte(0xffffff, 1, { map: grid });
  const kerbMat = matte(pal.kerb);
  const destMat = matte(pal.destination, 2);
  const destEdgeMat = matte(pal.destinationEdge, 3);
  batch.define(floorMat, { receiveShadow: true, uv: true, name: "floors" });
  batch.define(kerbMat, { receiveShadow: true, name: "kerbs" });
  batch.define(destMat, { receiveShadow: true, name: "destinations" });
  batch.define(destEdgeMat, { receiveShadow: true, name: "destination-edges" });
  const kerbs = new TriangleSink();
  for (const a of venue.walkableAreas) {
    batch.add(floorMat, flatPolygon(a.polygon, LAYER.floor, GRID_METRES));
    polygonWalls(a.polygon, LAYER.ground, LAYER.floor, kerbs);
  }
  batch.add(kerbMat, kerbs);
  const destEdges = new TriangleSink();
  for (const d of venue.destinations) {
    batch.add(destMat, flatPolygon(d.area, LAYER.destination));
    ribbon(d.area.outer, 0.35, LAYER.destination, true, destEdges);
  }
  batch.add(destEdgeMat, destEdges);

  // ---- Obstacles: extruded blocks by kind.
  const wallMats: Record<ObstacleKind, { wall: THREE.MeshStandardMaterial; roof: THREE.MeshStandardMaterial }> = {
    building: { wall: matte(pal.buildingWall), roof: matte(pal.roof) },
    small: { wall: matte(pal.buildingWall), roof: matte(pal.roof) },
    wall: { wall: matte(pal.wallBlock), roof: matte(pal.wallBlock) },
    water: { wall: matte(pal.water, 0, { roughness: 0.25, metalness: 0.1 }), roof: matte(pal.water, 0, { roughness: 0.2, metalness: 0.1 }) },
    flat: { wall: matte(pal.flatObstacle), roof: matte(pal.flatObstacle) },
  };
  // Buildings and kiosks share materials (one draw call each).
  wallMats.small.wall.dispose();
  wallMats.small.roof.dispose();
  wallMats.small = wallMats.building;
  for (const kind of ["building", "wall", "water", "flat"] as const) {
    const m = wallMats[kind];
    const tall = kind === "building" || kind === "wall";
    batch.define(m.wall, { castShadow: tall, receiveShadow: true, name: `${kind}-walls` });
    batch.define(m.roof, { castShadow: tall, receiveShadow: true, name: `${kind}-roofs` });
  }
  const edgePositions: number[] = [];
  for (const o of venue.obstacles) {
    const kind = obstacleKind(o);
    const h = obstacleHeight(o);
    const base = kind === "water" || kind === "flat" ? LAYER.floor - 0.02 : 0;
    const top = kind === "water" || kind === "flat" ? LAYER.floor + h : h;
    const p = prism(o.polygon, base, top);
    if (!p) continue;
    const m = wallMats[kind];
    batch.add(m.roof, p.top);
    batch.add(m.wall, p.walls);
    if (kind !== "water" && kind !== "flat") ringEdges(o.polygon, top + 0.01, edgePositions);
  }
  if (edgePositions.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(edgePositions, 3));
    const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: pal.roofEdge }));
    lines.name = "roof-edges";
    lines.matrixAutoUpdate = false;
    group.add(lines);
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
    // Panel across the facing direction (local z), roof over it, two posts.
    batch.add(sourceMat, boxAt(0.08, 2.1, 2.6, back.x, LAYER.floor, back.y, yaw));
    batch.add(sourceMat, boxAt(1.5, 0.12, 3.0, back.x + f.x * 0.6, LAYER.floor + 2.3, back.y + f.y * 0.6, yaw));
    for (const side of [1, -1]) {
      const n = { x: -f.y * side * 1.35, y: f.x * side * 1.35 };
      batch.add(shelterPostMat, boxAt(0.08, 2.3, 0.08, back.x + f.x * 1.2 + n.x, LAYER.floor, back.y + f.y * 1.2 + n.y));
    }
  }

  // ---- Lanes and vehicles.
  const laneParts = buildLanes(venue, lanes, pal, batch, group);
  const vehicles = vehicleLayout ? buildVehicles(vehicleLayout, pal, batch, group) : null;

  batch.build(group);
  group.updateMatrixWorld(true);

  let disposed = false;
  const scene: VenueScene = {
    group,
    bounds,
    setLaneStates: (states) => laneParts.setStates(states),
    setNight: () => {},
    setBarrierStates: (states) => vehicles?.setBarrierStates(states),
    setSelectedLane: (laneId) => laneParts.setSelected(laneId),
    pickLane: (ray) => laneParts.pick(ray),
    tick: (dt) => vehicles?.tick(dt) ?? false,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      disposeTree(group, textures);
    },
  };
  return scene;
};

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
