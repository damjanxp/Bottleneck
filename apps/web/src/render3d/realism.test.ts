/**
 * The 3D view's realism round (D-083 R8): the flow look and its toggle, figures by person kind,
 * facing the engine's heading, models no bigger than their engine bodies, cars rounding corners
 * between far-apart snapshots, brake lights from the engine's acceleration, the density glow.
 */

import { AgentState, PersonKind, SNAPSHOT_FIELDS, SnapshotField, VEHICLE_SNAPSHOT_FIELDS, VehicleSnapshotField, createRun, diamondAngle, headingFromDiamond } from "@bottleneck/engine";
import { exampleVenues } from "@bottleneck/examples";
import * as THREE from "three";
import { afterEach, describe, expect, it } from "vitest";
import type { Snapshot } from "../sim/SimController.ts";
import { CROWD_MESH, KIND_RADIUS, PERSON_HALF_WIDTH, buildCrowdLayer, diamondToUnit } from "./crowd.ts";
import { buildPramGeometry, buildWheelchairGeometry } from "./crowd/aidGeometry.ts";
import { CAR_BASE_LENGTH, CAR_BODY_WIDTH, CAR_TYPES, buildCarGeometry } from "./crowd/carGeometry.ts";
import { SmoothedTracks } from "./crowd/smoothing.ts";
import { LOOK_STORAGE_KEY, storeLook3D, storedLook3D } from "./look.ts";
import { palette3D } from "./map/style.ts";
import { buildVenueScene } from "./venueScene.ts";
import { DensityGlow, binDensity, glowGrid, glowRgba, losOf } from "./view/densityGlow.ts";

interface P {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  state: number;
  kind?: number;
  /** Facing (venue x, y). */
  face?: [number, number];
}
interface C {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  hx?: number;
  hy?: number;
  state: number;
  accel?: number;
}

function snapshot(people: readonly P[], cars: readonly C[] = [], time = 0): Snapshot {
  const n = people.length;
  const buffer = new Float32Array(SNAPSHOT_FIELDS * n);
  people.forEach((p, i) => {
    buffer[SnapshotField.X * n + i] = p.x;
    buffer[SnapshotField.Y * n + i] = p.y;
    buffer[SnapshotField.VX * n + i] = p.vx ?? 0;
    buffer[SnapshotField.VY * n + i] = p.vy ?? 0;
    buffer[SnapshotField.State * n + i] = p.state;
    buffer[SnapshotField.Kind * n + i] = p.kind ?? PersonKind.Adult;
    buffer[SnapshotField.Heading * n + i] = diamondAngle(p.face?.[0] ?? 1, p.face?.[1] ?? 0);
  });
  const m = cars.length;
  const vehicles = new Float32Array(VEHICLE_SNAPSHOT_FIELDS * m);
  cars.forEach((c, i) => {
    vehicles[VehicleSnapshotField.X * m + i] = c.x;
    vehicles[VehicleSnapshotField.Y * m + i] = c.y;
    vehicles[VehicleSnapshotField.VX * m + i] = c.vx ?? 0;
    vehicles[VehicleSnapshotField.VY * m + i] = c.vy ?? 0;
    vehicles[VehicleSnapshotField.HX * m + i] = c.hx ?? 1;
    vehicles[VehicleSnapshotField.HY * m + i] = c.hy ?? 0;
    vehicles[VehicleSnapshotField.State * m + i] = c.state;
    vehicles[VehicleSnapshotField.Accel * m + i] = c.accel ?? 0;
  });
  return { buffer, agentCount: n, vehicles, vehicleCount: m, time, receivedAt: 0 };
}

function mesh(group: THREE.Object3D, name: string): THREE.InstancedMesh {
  const m = group.getObjectByName(name);
  if (!(m instanceof THREE.InstancedMesh)) throw new Error(`no mesh ${name}`);
  return m;
}

function bbox(g: THREE.BufferGeometry): THREE.Box3 {
  g.computeBoundingBox();
  return g.boundingBox as THREE.Box3;
}

describe("models fit their engine bodies", () => {
  it("every car body type fits the engine's car length and 1.8 m width, mirrors and bumpers included", () => {
    for (const t of CAR_TYPES) {
      const b = bbox(buildCarGeometry(t));
      expect(b.max.z - b.min.z, t).toBeLessThanOrEqual(CAR_BASE_LENGTH + 1e-6);
      expect(b.max.x - b.min.x, t).toBeLessThanOrEqual(CAR_BODY_WIDTH + 1e-6);
      expect(Math.abs(b.max.z + b.min.z), t).toBeLessThan(1e-6); // centred on the engine's position
    }
  });

  it("a wheelchair fits its 0.4 m disc and a pram stays within reach of its pusher", () => {
    const w = bbox(buildWheelchairGeometry());
    expect(Math.max(-w.min.x, w.max.x)).toBeLessThanOrEqual(KIND_RADIUS[PersonKind.Wheelchair]);
    expect(Math.max(-w.min.z, w.max.z)).toBeLessThanOrEqual(KIND_RADIUS[PersonKind.Wheelchair]);
    const p = bbox(buildPramGeometry());
    expect(Math.max(-p.min.x, p.max.x)).toBeLessThanOrEqual(KIND_RADIUS[PersonKind.ReducedMobility]);
    expect(p.max.z).toBeLessThanOrEqual(0.35);
  });

  it("draws each person kind no wider than its engine radius; children smaller; aids under their people", () => {
    const layer = buildCrowdLayer({ dark: false });
    const kinds = [PersonKind.Adult, PersonKind.Child, PersonKind.Older, PersonKind.ReducedMobility, PersonKind.Wheelchair];
    const people: P[] = [];
    // Many of each, so every build and height is covered.
    for (let k = 0; k < 40; k++) for (const kind of kinds) people.push({ x: people.length, y: 0, state: AgentState.Walking, vx: 1, kind });
    layer.update(snapshot(people), 0, 0);
    const pm = mesh(layer.group, CROWD_MESH.people);
    const a = pm.instanceMatrix.array;
    for (let i = 0; i < pm.count; i++) {
      const kind = people[i]?.kind as number;
      const sx = Math.hypot(a[16 * i] as number, a[16 * i + 2] as number);
      const sy = a[16 * i + 5] as number;
      // Shoulders are at most 1.065 (personLook); the cap uses the actual build.
      expect(sx * PERSON_HALF_WIDTH, `person ${i}`).toBeLessThanOrEqual((KIND_RADIUS[kind] as number) + 1e-6);
      if (kind === PersonKind.Child) expect(sy).toBeLessThan(0.76);
      else expect(sy).toBeGreaterThan(0.85);
    }
    expect(mesh(layer.group, CROWD_MESH.wheelchairs).count).toBe(40);
    const prams = mesh(layer.group, CROWD_MESH.prams).count;
    expect(prams).toBeGreaterThan(5); // about 40 % of reduced mobility push a pram, the rest walk with a cane
    expect(prams).toBeLessThan(35);
    // The figure code reaches the shader.
    const beh = pm.geometry.getAttribute("aBeh").array as Float32Array;
    expect(new Set(Array.from({ length: pm.count }, (_, i) => beh[4 * i + 3]))).toEqual(new Set([0, 1, 2, 3, 4, 5]));
    layer.dispose();
  });

  it("never lengthens cars for a far camera (only wider, up to 1.5×)", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.setViewScale(4, 4);
    layer.update(snapshot([], [{ x: 0, y: 0, hx: 0, hy: 1, state: AgentState.Parked }]), 0, 0);
    const m = CAR_TYPES.map((t) => mesh(layer.group, CROWD_MESH.cars[t])).find((x) => x.count === 1) as THREE.InstancedMesh;
    expect(m.instanceMatrix.array[10]).toBeCloseTo(1, 5); // length: the layout's car length
    expect(m.instanceMatrix.array[0]).toBeCloseTo(1.5, 5); // width
    expect(m.instanceMatrix.array[13]).toBeGreaterThan(0.03); // on the road surface, not sunk into it
    layer.dispose();
  });
});

describe("facing and car lights from the new snapshot fields", () => {
  it("diamondToUnit matches the engine's headingFromDiamond", () => {
    const out = new Float32Array(2);
    for (let d = 0; d < 4; d += 0.07) {
      diamondToUnit(d, out);
      const h = headingFromDiamond(d);
      expect(out[0]).toBeCloseTo(h.x, 5);
      expect(out[1]).toBeCloseTo(h.y, 5);
    }
  });

  it("people face the engine's heading, not their velocity (a queue faces the service point)", () => {
    const layer = buildCrowdLayer({ dark: false });
    // Standing in a line facing +y; sidestepping along x.
    layer.update(snapshot([{ x: 0, y: 0, vx: 0.4, state: AgentState.Queuing, face: [0, 1] }]), 0, 0);
    const a = mesh(layer.group, CROWD_MESH.people).instanceMatrix.array;
    const hx = a[8] as number;
    const hy = a[10] as number;
    expect(hy / Math.hypot(hx, hy)).toBeCloseTo(1, 4);
    layer.dispose();
  });

  it("brake lights while braking (Accel below −0.5) and in traffic, not while cruising", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(
      snapshot([], [
        { x: 0, y: 0, vx: 5, state: AgentState.Driving, accel: 0.2 },
        { x: 10, y: 0, vx: 5, state: AgentState.Driving, accel: -1.5 },
      ]),
      0,
      0,
    );
    const brakes: number[] = [];
    for (const t of CAR_TYPES) {
      const m = mesh(layer.group, CROWD_MESH.cars[t]);
      const f = m.geometry.getAttribute("aCar").array as Float32Array;
      for (let k = 0; k < m.count; k++) brakes[(m.instanceMatrix.array[16 * k + 12] as number) > 5 ? 1 : 0] = f[4 * k + 1] as number;
    }
    expect(brakes).toEqual([0, 1]);
    layer.dispose();
  });

  it("head-light beams show on the road at night only", () => {
    const layer = buildCrowdLayer({ dark: false });
    const s = snapshot([], [{ x: 0, y: 0, vx: 5, state: AgentState.Driving }]);
    layer.update(s, 0, 0);
    expect(mesh(layer.group, CROWD_MESH.beams).visible).toBe(false);
    layer.setNight(1);
    layer.update(s, 0, 0);
    const beams = mesh(layer.group, CROWD_MESH.beams);
    expect(beams.visible).toBe(true);
    expect(beams.count).toBe(1);
    layer.dispose();
  });
});

describe("following far-apart snapshots along a curve", () => {
  it("a car turning a corner between two snapshots rounds it instead of cutting across, facing along the curve", () => {
    const t = new SmoothedTracks(1000);
    t.ensure(1);
    // Heading east at (0, 0); the next snapshot, 20 m on, after a left turn: heading north at (10, 10).
    t.followCurve(0, 0, 0, 1, 0, 1, 1000);
    t.beginSegment(0);
    t.followCurve(0, 10, 10, 0, 1, 0.5, 1000);
    // The chord's midpoint is (5, 5); the corner is at (10, 0): the curve stays near the road.
    expect((t.x[0] as number) - (t.y[0] as number)).toBeGreaterThan(2.5);
    // Halfway round: heading north-east.
    expect(t.dirX[0]).toBeCloseTo(Math.SQRT1_2, 1);
    expect(t.dirY[0]).toBeCloseTo(Math.SQRT1_2, 1);
    t.followCurve(0, 10, 10, 0, 1, 1, 1000);
    expect(t.x[0]).toBeCloseTo(10, 6);
    expect(t.y[0]).toBeCloseTo(10, 6);
    expect(t.dirY[0]).toBeCloseTo(1, 6);
  });

  it("straight driving stays a straight line at an even speed", () => {
    const t = new SmoothedTracks(1000);
    t.ensure(1);
    t.followCurve(0, 0, 0, 1, 0, 1, 1000);
    t.beginSegment(0);
    for (const p of [0.25, 0.5, 0.75]) {
      t.followCurve(0, 8, 0, 1, 0, p, 1000);
      expect(t.x[0]).toBeCloseTo(8 * p, 6);
      expect(t.y[0]).toBeCloseTo(0, 6);
    }
  });

  it("reversing out of a stall counts the heading backwards (no loop)", () => {
    const t = new SmoothedTracks(1000);
    t.ensure(1);
    // Parked facing +y (into the stall), backs out to −y.
    t.followCurve(0, 0, 0, 0, 1, 1, 1000);
    t.beginSegment(0);
    t.followCurve(0, 0, -4, 0, 1, 0.5, 1000);
    expect(t.x[0]).toBeCloseTo(0, 6);
    expect(t.y[0]).toBeCloseTo(-2, 6);
  });
});

describe("the density glow", () => {
  it("bins people on foot by cell and colours by Fruin's level of service", () => {
    const g = glowGrid({ minX: 0, minY: 0, maxX: 20, maxY: 20 });
    const people: P[] = [];
    for (let k = 0; k < 40; k++) people.push({ x: 10 + (k % 6) * 0.3, y: 10 + Math.floor(k / 6) * 0.3, state: AgentState.Queuing });
    people.push({ x: 2, y: 2, state: AgentState.Inside });
    const rho = new Float32Array(g.cols * g.rows);
    binDensity(snapshot(people), g, new Float32Array(g.cols * g.rows), rho);
    const at = (x: number, y: number) => rho[Math.floor((y - g.originY) / g.cell) * g.cols + Math.floor((x - g.originX) / g.cell)] as number;
    expect(at(10.5, 10.5)).toBeCloseTo(40 / 36, 5);
    expect(at(2, 2)).toBe(0); // inside: not on the ground
    expect(losOf(0.1).level).toBe(0);
    expect(losOf(1).level).toBe(4); // E: 0.71-1.33 per m²
    expect(losOf(3).level).toBe(5);
    const px = new Uint8Array(4);
    glowRgba(0.1, px, 0);
    expect([px[0], px[1], px[2]]).toEqual([0, 0, 0]);
    glowRgba(3, px, 0);
    expect(px[0] as number).toBeGreaterThan(px[2] as number); // pink at F
  });

  it("throttles updates and applies the last one later", () => {
    const glow = new DensityGlow({ minX: 0, minY: 0, maxX: 10, maxY: 10 });
    glow.update(snapshot([]), 1000);
    expect(glow.hasPending).toBe(false);
    glow.update(snapshot([{ x: 5, y: 5, state: AgentState.Walking }]), 1010);
    expect(glow.hasPending).toBe(true);
    expect(glow.tick(1050)).toBe(true);
    expect(glow.tick(1300)).toBe(false);
    expect(glow.hasPending).toBe(false);
    glow.dispose();
  });
});

describe("the flow look", () => {
  const store = new Map<string, string>();
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => {
    delete g.window;
    store.clear();
  });

  it("is the default and the daylight choice is remembered", () => {
    g.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } };
    expect(storedLook3D()).toBe("flow");
    storeLook3D("daylight");
    expect(store.get(LOOK_STORAGE_KEY)).toBe("daylight");
    expect(storedLook3D()).toBe("daylight");
    storeLook3D("flow");
    expect(storedLook3D()).toBe("flow");
  });

  it("falls back to flow when storage is blocked", () => {
    g.window = {
      localStorage: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
      },
    };
    expect(storedLook3D()).toBe("flow");
    expect(() => storeLook3D("daylight")).not.toThrow();
  });

  it("builds the venue in the night palette with glowing edges and lane pressure, within 6 extra draw calls", () => {
    const concert = exampleVenues.find((e) => e.id === "belgrade-fair-concert");
    if (!concert) throw new Error("concert example missing");
    const scenario = concert.scenarios.find((s) => s.name.includes("cars")) ?? concert.scenarios[3];
    if (!scenario) throw new Error("scenario missing");
    const run = createRun(concert.venue, scenario);
    expect(palette3D(false, true).flow).toBe(true);
    const base = { venue: concert.venue, lanes: run.lanes, vehicleLayout: run.vehicleLayout };
    const day = buildVenueScene({ ...base, theme: { dark: false } });
    const night = buildVenueScene({ ...base, theme: { dark: false, flow: true } });
    expect(day.group.getObjectByName("flow-edges")).toBeUndefined();
    expect(night.group.getObjectByName("flow-edges")).toBeInstanceOf(THREE.LineSegments);
    const pressure = mesh(night.group, "lane-pressure");
    expect(pressure.count).toBe(run.lanes.length);
    // Open lanes with long queues glow warmer than empty ones.
    night.setLaneStates(run.lanes.map((l, i) => ({ laneId: l.laneId, queueLength: i === 0 ? l.capacity : 0, inService: false, open: true, failed: false })));
    const c0 = new THREE.Color();
    const c1 = new THREE.Color();
    pressure.getColorAt(0, c0);
    pressure.getColorAt(1, c1);
    expect(c0.r).toBeGreaterThan(c1.r);
    const count = (root: THREE.Object3D) => {
      let n = 0;
      root.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) n++;
      });
      return n;
    };
    // The venue's edge lines, the lane pressure and the city's (fainter) edge lines.
    expect(count(night.group) - count(day.group)).toBeLessThanOrEqual(3);
    day.dispose();
    night.dispose();
  });
});
