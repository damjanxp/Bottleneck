import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { createRun } from "@bottleneck/engine";
import { exampleVenues } from "@bottleneck/examples";
import type { Venue } from "@bottleneck/schema";
import { buildVenueScene, disposeTree, venueBounds } from "../venueScene.ts";
import { flatPolygon, polygonWalls, prism } from "./geometry.ts";
import { laneFrames, nearestLane } from "./lanes.ts";
import { DEFAULT_HEIGHTS, obstacleHeight, obstacleKind } from "./style.ts";
import { ARM_UP } from "./vehicles.ts";

const concert = exampleVenues.find((e) => e.id === "belgrade-fair-concert");
if (!concert) throw new Error("concert example missing");
const withCars = concert.scenarios.find((s) => s.name.includes("cars")) ?? concert.scenarios[3];
if (!withCars) throw new Error("scenario missing");
const run = createRun(concert.venue, withCars);

/** Draw calls of the static scene (one per visible mesh, line set or non-empty instanced mesh; shadows not counted). */
function drawCalls(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    if (!o.visible) return;
    if (o instanceof THREE.InstancedMesh) n += o.count > 0 ? 1 : 0;
    else if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) n += 1;
  });
  return n;
}

function byName(root: THREE.Object3D, name: string): THREE.Object3D | undefined {
  return root.getObjectByName(name);
}

function triangleArea(geo: THREE.BufferGeometry): number {
  const p = geo.getAttribute("position");
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  let area = 0;
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i);
    b.fromBufferAttribute(p, i + 1);
    c.fromBufferAttribute(p, i + 2);
    area += b.sub(a).cross(c.sub(a)).length() / 2;
  }
  return area;
}

describe("3D map geometry", () => {
  const tri = { outer: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 20 }] };

  it("a building of height 12 reaches y = 12 and covers its polygon at world (x, ·, y)", () => {
    const p = prism(tri, 0, 12);
    expect(p).not.toBeNull();
    p?.top.computeBoundingBox();
    p?.walls.computeBoundingBox();
    const top = p?.top.boundingBox as THREE.Box3;
    const walls = p?.walls.boundingBox as THREE.Box3;
    expect(top.max.y).toBeCloseTo(12);
    expect(walls.max.y).toBeCloseTo(12);
    expect(walls.min.y).toBeCloseTo(0);
    // Venue y is world +z (not −z).
    expect(top.min.x).toBeCloseTo(0);
    expect(top.max.x).toBeCloseTo(10);
    expect(top.min.z).toBeCloseTo(0);
    expect(top.max.z).toBeCloseTo(20);
    expect(triangleArea(p?.top as THREE.BufferGeometry)).toBeCloseTo(100);
  });

  it("roofs face up and walls face outwards, whichever way the ring is wound", () => {
    for (const ring of [tri.outer, [...tri.outer].reverse()]) {
      const top = flatPolygon({ outer: ring }, 1) as THREE.BufferGeometry;
      const n = top.getAttribute("normal");
      for (let i = 0; i < n.count; i++) expect(n.getY(i)).toBeCloseTo(1);
      // Geometric winding agrees with the normal (front faces seen from above).
      const p = top.getAttribute("position");
      const a = new THREE.Vector3().fromBufferAttribute(p, 0);
      const b = new THREE.Vector3().fromBufferAttribute(p, 1);
      const c = new THREE.Vector3().fromBufferAttribute(p, 2);
      expect(b.sub(a).cross(c.sub(a)).y).toBeGreaterThan(0);
      // The wall along y = 0 (edge (0,0)–(10,0)) faces −z, away from the triangle.
      const walls = polygonWalls({ outer: ring }, 0, 3).geometry();
      const wp = walls.getAttribute("position");
      const wn = walls.getAttribute("normal");
      let found = false;
      for (let i = 0; i < wp.count; i += 3) {
        if (Math.abs(wp.getZ(i)) < 1e-9 && Math.abs(wp.getZ(i + 1)) < 1e-9 && Math.abs(wp.getZ(i + 2)) < 1e-9) {
          found = true;
          expect(wn.getZ(i)).toBeCloseTo(-1);
          const q0 = new THREE.Vector3().fromBufferAttribute(wp, i);
          const q1 = new THREE.Vector3().fromBufferAttribute(wp, i + 1);
          const q2 = new THREE.Vector3().fromBufferAttribute(wp, i + 2);
          expect(q1.sub(q0).cross(q2.sub(q0)).z).toBeLessThan(0);
        }
      }
      expect(found).toBe(true);
    }
  });

  it("floors keep their holes", () => {
    const square = { outer: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], holes: [[{ x: 2, y: 2 }, { x: 4, y: 2 }, { x: 4, y: 4 }, { x: 2, y: 4 }]] };
    expect(triangleArea(flatPolygon(square, 0) as THREE.BufferGeometry)).toBeCloseTo(96);
  });

  it("obstacle heights: the schema field first, else a default by kind", () => {
    expect(obstacleHeight({ name: "Hall 1", height: 12 })).toBe(12);
    expect(obstacleHeight({ name: "Hall 1" })).toBe(DEFAULT_HEIGHTS.building);
    expect(obstacleKind({ name: "Screening funnel wall north" })).toBe("wall");
    expect(obstacleKind({ name: "Exit road Car park (no walking)" })).toBe("flat");
    expect(obstacleKind({ name: "Fountain" })).toBe("water");
    expect(obstacleKind({ name: "Kiosk" })).toBe("small");
    expect(obstacleKind({})).toBe("building");
  });
});

describe("3D venue scene", () => {
  const input = { venue: concert.venue, lanes: run.lanes, vehicleLayout: run.vehicleLayout, theme: { dark: false } };

  it("builds the concert venue with cars in well under 120 draw calls", () => {
    const vs = buildVenueScene(input);
    const calls = drawCalls(vs.group);
    expect(calls).toBeGreaterThan(15);
    expect(calls).toBeLessThan(120);
    for (const name of ["ground", "floors", "destinations", "building-ground-floors", "building-roofs", "wall-walls", "props", "glow", "sign-faces", "lamp-posts", "lamp-heads", "security-staff", "trees-deciduous", "bushes", "turnstile-arms", "arch-beams", "pay-screens", "rope-posts", "roads", "public-roads", "stall-lines", "road-markings", "barrier-arms", "source-shelters"]) {
      expect(byName(vs.group, name), name).toBeDefined();
    }
    vs.dispose();
  });

  it("bounds include the walkable areas, the site roads and the car park, not the public road", () => {
    const b = venueBounds(input);
    expect(b.minX).toBeLessThanOrEqual(-30); // the entry roads start at the boulevard
    expect(b.maxX).toBeGreaterThanOrEqual(300);
    expect(b.minY).toBeLessThanOrEqual(0);
    expect(b.maxY).toBeGreaterThanOrEqual(324); // the car park
    expect(b.minY).toBeGreaterThan(-100); // the boulevard runs from y = −100
  });

  it("the city round the venue: its own meshes, and low quality hides its cars and trees", () => {
    const vs = buildVenueScene(input);
    const names = vs.group.children.map((o) => o.name);
    expect(names.some((n) => n.startsWith("city-building-walls-"))).toBe(true);
    expect(names).toContain("city-streets");
    const parked = vs.group.children.filter((o) => o.name.startsWith("city-parked-"));
    expect(parked.length).toBeGreaterThan(0);
    vs.setDetail(false);
    expect(parked.every((o) => !o.visible)).toBe(true);
    expect(vs.group.getObjectByName("city-streets")?.visible).toBe(true);
    expect(vs.tick(0.1, true)).toBe(false);
    vs.setDetail(true);
    expect(parked.every((o) => o.visible)).toBe(true);
    vs.dispose();
  });

  it("an obstacle with height 12 is drawn 12 m tall", () => {
    const venue: Venue = { ...concert.venue, obstacles: [{ id: "tall", name: "Hall", polygon: { outer: [{ x: 100, y: 10 }, { x: 120, y: 10 }, { x: 120, y: 30 }, { x: 100, y: 30 }] }, height: 12 }] };
    const vs = buildVenueScene({ ...input, venue });
    // A 400 m² "Hall" is a hall: a metal or glass façade, parapet and standing-seam roof, all within 12 m.
    const parts = vs.group.children.filter((o) => /^(building-|hall-roofs)/.test(o.name)) as THREE.Mesh[];
    const walls = parts.find((m) => m.name.startsWith("building-walls-"));
    expect(walls).toBeDefined();
    expect(byName(vs.group, "hall-roofs")).toBeDefined();
    const all = new THREE.Box3();
    for (const m of parts) {
      m.geometry.computeBoundingBox();
      all.union(m.geometry.boundingBox as THREE.Box3);
    }
    expect(all.max.y).toBeCloseTo(12);
    const bb = (walls as THREE.Mesh).geometry.boundingBox as THREE.Box3;
    expect(bb.min.x).toBeCloseTo(100);
    expect(bb.max.x).toBeCloseTo(120);
    expect(bb.min.z).toBeCloseTo(10);
    expect(bb.max.z).toBeCloseTo(30);
    vs.dispose();
  });

  it("pickLane finds the lane under a ray, from above and at an angle, and nothing far away", () => {
    const vs = buildVenueScene(input);
    const lane = run.lanes.find((l) => l.elementKind === "gate" && l.laneIndex === 2);
    if (!lane) throw new Error("no gate lane");
    const mid = { x: (lane.queueTail.x + lane.service.x) / 2, y: (lane.queueTail.y + lane.service.y) / 2 };
    const down = new THREE.Ray(new THREE.Vector3(mid.x, 100, mid.y), new THREE.Vector3(0, -1, 0));
    expect(vs.pickLane(down)).toBe(lane.laneId);
    const from = new THREE.Vector3(mid.x - 60, 80, mid.y + 40);
    const oblique = new THREE.Ray(from, new THREE.Vector3(mid.x, 0.05, mid.y).sub(from).normalize());
    expect(vs.pickLane(oblique)).toBe(lane.laneId);
    expect(vs.pickLane(new THREE.Ray(new THREE.Vector3(100, 100, 100), new THREE.Vector3(0, -1, 0)))).toBeNull();
    expect(vs.pickLane(new THREE.Ray(new THREE.Vector3(0, 100, 0), new THREE.Vector3(0, 1, 0)))).toBeNull();
    vs.dispose();
  });

  it("nearestLane picks the closest of neighbouring lanes", () => {
    const frames = laneFrames(run.lanes);
    const gates = run.lanes.filter((l) => l.elementKind === "gate");
    for (const l of gates) expect(nearestLane(frames, { x: (l.queueTail.x + l.service.x) / 2, y: l.service.y + 0.1 })?.laneId).toBe(l.laneId);
    // Gate lanes are 1.2 m apart: the rope offset is half of that.
    expect(frames.find((f) => f.laneId === gates[0]?.laneId)?.half).toBeCloseTo(0.6);
  });

  it("lane states: a failed lane shows a cross, a closed lane a bar, an open lane neither", () => {
    const vs = buildVenueScene(input);
    const crosses = byName(vs.group, "failure-crosses") as THREE.InstancedMesh;
    const bars = byName(vs.group, "closed-bars") as THREE.InstancedMesh;
    const arms = byName(vs.group, "turnstile-arms") as THREE.InstancedMesh;
    const scaleOf = (mesh: THREE.InstancedMesh, i: number) => {
      const m = new THREE.Matrix4();
      mesh.getMatrixAt(i, m);
      const e = m.elements;
      return Math.hypot(e[0] as number, e[1] as number, e[2] as number, e[4] as number, e[5] as number, e[6] as number, e[8] as number, e[9] as number, e[10] as number);
    };
    const gate = run.lanes.filter((l) => l.elementKind === "gate");
    const [a, b, c] = gate.map((l) => l.laneId);
    const ia = run.lanes.findIndex((l) => l.laneId === a);
    const ib = run.lanes.findIndex((l) => l.laneId === b);
    const ic = run.lanes.findIndex((l) => l.laneId === c);
    vs.setLaneStates([
      { laneId: a as number, queueLength: 3, inService: true, open: true, failed: false },
      { laneId: b as number, queueLength: 0, inService: false, open: false, failed: true },
      { laneId: c as number, queueLength: 0, inService: false, open: false, failed: false },
    ]);
    expect(scaleOf(crosses, ia)).toBe(0);
    expect(scaleOf(bars, ia)).toBe(0);
    expect(scaleOf(crosses, ib)).toBeGreaterThan(0);
    expect(scaleOf(bars, ib)).toBe(0);
    expect(scaleOf(crosses, ic)).toBe(0);
    expect(scaleOf(bars, ic)).toBeGreaterThan(0);
    const col = new THREE.Color();
    arms.getColorAt(0, col);
    expect(col.getHex()).toBe(new THREE.Color(0x15803d).getHex());
    arms.getColorAt(1, col);
    expect(col.getHex()).toBe(new THREE.Color(0xd55e00).getHex());
    vs.setSelectedLane(a as number);
    expect((byName(vs.group, "selected-lane") as THREE.Mesh).visible).toBe(true);
    vs.setSelectedLane(null);
    expect((byName(vs.group, "selected-lane") as THREE.Mesh).visible).toBe(false);
    vs.dispose();
  });

  it("barrier arms rise while their lane serves a car, and fall again", () => {
    const vs = buildVenueScene(input);
    const barrier = run.vehicleLayout?.barriers[0];
    const laneId = barrier?.laneIds[0] as number;
    const arms = byName(vs.group, "barrier-arms") as THREE.InstancedMesh;
    const tipY = () => {
      const m = new THREE.Matrix4();
      arms.getMatrixAt(0, m);
      return new THREE.Vector3(1, 0, 0).applyMatrix4(m).y;
    };
    const down = tipY();
    vs.setBarrierStates([{ laneId, barrierId: barrier?.id ?? "", laneIndex: 0, queueLength: 0, inService: true }]);
    vs.tick(0.2);
    const part = tipY();
    expect(part).toBeGreaterThan(down);
    for (let k = 0; k < 20; k++) vs.tick(0.1);
    const up = tipY();
    expect(up).toBeGreaterThan(part);
    expect(up - down).toBeCloseTo(Math.sin(ARM_UP) * (run.vehicleLayout?.laneWidth ?? 3) * 0.9, 3);
    vs.setBarrierStates([{ laneId, barrierId: barrier?.id ?? "", laneIndex: 0, queueLength: 0, inService: false }]);
    vs.tick(0);
    expect(tipY()).toBeCloseTo(down);
    vs.dispose();
  });

  it("dispose frees every geometry, material and texture", () => {
    const vs = buildVenueScene({ ...input, theme: { dark: true } });
    const freed = new Set<object>();
    const all = new Set<THREE.EventDispatcher<{ dispose: object }>>();
    vs.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) all.add(m.geometry as THREE.EventDispatcher<{ dispose: object }>);
      for (const mat of m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : []) {
        all.add(mat as THREE.EventDispatcher<{ dispose: object }>);
        const sm = mat as THREE.MeshStandardMaterial;
        for (const t of [sm.map, sm.normalMap, sm.emissiveMap]) if (t) all.add(t as THREE.EventDispatcher<{ dispose: object }>);
      }
    });
    for (const x of all) x.addEventListener("dispose", () => freed.add(x));
    expect(all.size).toBeGreaterThan(20);
    vs.dispose();
    expect(freed.size).toBe(all.size);
    // A second call is harmless.
    vs.dispose();
    expect(disposeTree(new THREE.Group()).geometries).toBe(0);
  });

  it("builds every example venue, with and without cars", () => {
    for (const ex of exampleVenues) {
      const sc = ex.scenarios[ex.scenarios.length - 1];
      if (!sc) continue;
      const r = createRun(ex.venue, sc);
      const vs = buildVenueScene({ venue: ex.venue, lanes: r.lanes, vehicleLayout: r.vehicleLayout, theme: { dark: false } });
      expect(drawCalls(vs.group), ex.id).toBeLessThan(120);
      vs.dispose();
      const bare = buildVenueScene({ venue: ex.venue, lanes: [], vehicleLayout: null, theme: { dark: true } });
      expect(bare.pickLane(new THREE.Ray(new THREE.Vector3(0, 10, 0), new THREE.Vector3(0, -1, 0)))).toBeNull();
      bare.tick(0.1);
      bare.dispose();
    }
  });
});
