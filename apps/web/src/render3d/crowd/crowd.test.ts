import { AgentState, type LaneLayout } from "@bottleneck/engine";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { Snapshot } from "../../sim/SimController.ts";
import { CROWD_MESH, buildCrowdLayer } from "../crowd.ts";
import { CAR_TYPES, buildCarGeometry } from "./carGeometry.ts";
import { carPaint, carTypeIndex } from "./carLook.ts";
import { triangleCount } from "./geometryKit.ts";
import { LaneFacing } from "./laneFacing.ts";
import { PersonGroup, buildPersonGeometry } from "./personGeometry.ts";
import { LOOK_STRIDE, Look, hasBit, writePersonLook } from "./personLook.ts";
import { PATCHES, patchSources } from "./shaders.ts";

interface P {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  state: number;
}
interface C extends P {
  hx?: number;
  hy?: number;
}

function snapshot(people: readonly P[], cars: readonly C[] = [], time = 0): Snapshot {
  const n = people.length;
  const buffer = new Float32Array(5 * n);
  people.forEach((p, i) => {
    buffer[i] = p.x;
    buffer[n + i] = p.y;
    buffer[2 * n + i] = p.vx ?? 0;
    buffer[3 * n + i] = p.vy ?? 0;
    buffer[4 * n + i] = p.state;
  });
  const m = cars.length;
  const vehicles = new Float32Array(7 * m);
  cars.forEach((c, i) => {
    vehicles[i] = c.x;
    vehicles[m + i] = c.y;
    vehicles[2 * m + i] = c.vx ?? 0;
    vehicles[3 * m + i] = c.vy ?? 0;
    vehicles[4 * m + i] = c.hx ?? 1;
    vehicles[5 * m + i] = c.hy ?? 0;
    vehicles[6 * m + i] = c.state;
  });
  return { buffer, agentCount: n, vehicles, vehicleCount: m, time, receivedAt: 0 };
}

function mesh(group: THREE.Group, name: string): THREE.InstancedMesh {
  const m = group.getObjectByName(name);
  if (!(m instanceof THREE.InstancedMesh)) throw new Error(`no mesh ${name}`);
  return m;
}

function opacities(group: THREE.Group): number[] {
  const m = mesh(group, CROWD_MESH.people);
  const a = m.geometry.getAttribute("aAnim").array as Float32Array;
  return Array.from({ length: m.count }, (_, k) => a[4 * k + 2] as number);
}

/** All drawn cars over the body-type meshes: x position and the aCar flags. */
function drawnCars(group: THREE.Group): { x: number; flags: number[] }[] {
  const out: { x: number; flags: number[] }[] = [];
  for (const t of CAR_TYPES) {
    const m = mesh(group, CROWD_MESH.cars[t]);
    const f = m.geometry.getAttribute("aCar").array as Float32Array;
    for (let k = 0; k < m.count; k++) out.push({ x: m.instanceMatrix.array[16 * k + 12] as number, flags: [f[4 * k] as number, f[4 * k + 1] as number, f[4 * k + 2] as number] });
  }
  return out.sort((a, b) => a.x - b.x);
}

function lane(id: number, tail: [number, number], head: [number, number], service: [number, number]): LaneLayout {
  return {
    laneId: id,
    elementId: `g${id}`,
    elementKind: "gate",
    laneIndex: 0,
    manual: false,
    service: { x: service[0], y: service[1] },
    exit: { x: service[0], y: service[1] + 1 },
    queueHead: { x: head[0], y: head[1] },
    queueTail: { x: tail[0], y: tail[1] },
    capacity: 1,
  };
}

/** Heading of person k (venue x, y) from the instance matrix: local +z is column 2. */
function heading(group: THREE.Group, k: number): [number, number] {
  const a = mesh(group, CROWD_MESH.people).instanceMatrix.array;
  const x = a[16 * k + 8] as number;
  const y = a[16 * k + 10] as number;
  const l = Math.hypot(x, y);
  return [x / l, y / l];
}

describe("3D crowd layer", () => {
  it("hides people who are pending, departed or aboard a car, and cars that are not on the map", () => {
    const layer = buildCrowdLayer({ dark: false });
    const people: P[] = [
      { x: 1, y: 1, state: AgentState.Pending },
      { x: 2, y: 1, vx: 1, state: AgentState.Walking },
      { x: 3, y: 1, state: AgentState.Departed },
      { x: 4, y: 1, state: AgentState.Driving },
      { x: 5, y: 1, state: AgentState.Queuing },
      { x: 6, y: 1, state: AgentState.InService },
      { x: 7, y: 1, vx: -1, state: AgentState.TurnedAway },
    ];
    const cars: C[] = [
      { x: 0, y: 0, state: AgentState.Pending },
      { x: 10, y: 0, vx: 5, state: AgentState.Driving },
      { x: 20, y: 0, state: AgentState.Departed },
      { x: 30, y: 0, state: AgentState.TurnedAway },
      { x: 40, y: 0, state: AgentState.Parked },
      { x: 50, y: 0, state: AgentState.Driving }, // standing in traffic
      { x: 60, y: 0, vx: 3, state: AgentState.Diverted },
    ];
    layer.update(snapshot(people, cars), 0, 0);
    const g = layer.group;
    const pm = mesh(g, CROWD_MESH.people);
    expect(pm.count).toBe(4);
    const xs = Array.from({ length: pm.count }, (_, k) => pm.instanceMatrix.array[16 * k + 12]);
    expect(xs).toEqual([2, 5, 6, 7]);
    // Rings under walking and queuing people, a double ring in service, a cross when turned away.
    expect(mesh(g, CROWD_MESH.rings).count).toBe(2);
    expect(mesh(g, CROWD_MESH.serviceMarkers).count).toBe(1);
    expect(mesh(g, CROWD_MESH.turnedAwayMarkers).count).toBe(1);
    // The walker's ring is faint, the queuing one solid.
    const ra = mesh(g, CROWD_MESH.rings).geometry.getAttribute("aRing").array as Float32Array;
    expect(ra[0]).toBeLessThan(ra[2] as number);
    // On the road: head lights (also standing in traffic, with brake lights); parked: none; diverted: roof sign.
    expect(drawnCars(g).map((c) => c.flags)).toEqual([
      [1, 0, 0],
      [0, 0, 0],
      [1, 1, 0],
      [1, 0, 1],
    ]);
    expect(mesh(g, CROWD_MESH.carOutlines).count).toBe(4);
    // Walking people stride; queuing and in-service people stand (idle instead).
    const anim = pm.geometry.getAttribute("aAnim").array as Float32Array;
    const move = pm.geometry.getAttribute("aMove").array as Float32Array;
    expect(anim[1]).toBeGreaterThan(0);
    expect(anim[5]).toBe(0);
    expect(anim[9]).toBe(0);
    expect(move[4]).toBe(1);
    expect(move[8]).toBe(1);
    expect(anim[11]).toBeGreaterThan(0); // in service glows
    layer.dispose();
  });

  it("faces people along their velocity and keeps the heading when they stop", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(snapshot([{ x: 0, y: 0, vx: 1.2, state: AgentState.Walking }]), 0, 0);
    const m = () => mesh(layer.group, CROWD_MESH.people).instanceMatrix.array;
    // local +z (column 2) maps to world +x for a person walking east.
    expect(m()[8]).toBeGreaterThan(0.8);
    expect(Math.abs(m()[10] as number)).toBeLessThan(1e-6);
    layer.update(snapshot([{ x: 0.1, y: 0, state: AgentState.Queuing }], [], 0.1), 0, 0);
    expect(m()[8]).toBeGreaterThan(0.8);
    layer.dispose();
  });

  it("turns walkers smoothly instead of snapping round", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(snapshot([{ x: 0, y: 0, vx: 1.2, state: AgentState.Walking }]), 0, 0);
    const south = snapshot([{ x: 0, y: 0, vy: 1.2, state: AgentState.Walking }], [], 0.05);
    layer.update(south, 0.01, 1 / 60);
    const [hx, hy] = heading(layer.group, 0);
    expect(hx).toBeGreaterThan(0.8); // still mostly east after one frame
    expect(hy).toBeGreaterThan(0);
    for (let f = 0; f < 120; f++) layer.update(south, 0.01, 1 / 60);
    expect(heading(layer.group, 0)[1]).toBeCloseTo(1, 2);
    layer.dispose();
  });

  it("faces queuing people along their lane and served people toward the service point", () => {
    const layer = buildCrowdLayer({ dark: false });
    // Lane 1: queue from (0, 10) north to (0, 2), served at (0, 0). Lane 2 far east, queue running east.
    layer.setLanes([lane(2, [40, 0], [48, 0], [50, 0]), lane(1, [0, 10], [0, 2], [0, 0])]);
    layer.update(
      snapshot([
        { x: 0.2, y: 6, state: AgentState.Queuing },
        { x: 0.3, y: 0.2, state: AgentState.InService },
        { x: 44, y: 0.3, state: AgentState.Queuing },
      ]),
      0,
      0,
    );
    const [ax, ay] = heading(layer.group, 0);
    expect(ay).toBeCloseTo(-1, 3); // north, toward the head
    expect(Math.abs(ax)).toBeLessThan(1e-3);
    const [bx, by] = heading(layer.group, 1);
    expect(bx).toBeLessThan(0); // toward (0, 0)
    expect(by).toBeLessThan(0);
    expect(heading(layer.group, 2)[0]).toBeCloseTo(1, 3); // east, the other lane
    layer.dispose();
  });

  it("eases positions between snapshots and snaps after a seek", () => {
    const layer = buildCrowdLayer({ dark: false });
    const x = () => mesh(layer.group, CROWD_MESH.people).instanceMatrix.array[12] as number;
    layer.update(snapshot([{ x: 0, y: 0, vx: 1, state: AgentState.Walking }]), 0, 1 / 60);
    expect(x()).toBe(0); // appears: snapped
    const s2 = snapshot([{ x: 1, y: 0, vx: 1, state: AgentState.Walking }], [], 0.05);
    layer.update(s2, 0, 1 / 60);
    expect(x()).toBeGreaterThan(0);
    expect(x()).toBeLessThan(1);
    for (let f = 0; f < 60; f++) layer.update(s2, 0, 1 / 60);
    expect(x()).toBeCloseTo(1, 3);
    layer.update(snapshot([{ x: 80, y: 0, vx: 1, state: AgentState.Walking }], [], 30), 0, 1 / 60);
    expect(x()).toBe(80);
    layer.dispose();
  });

  it("moves people steadily between far-apart snapshots at 100× instead of jumping", () => {
    const layer = buildCrowdLayer({ dark: false });
    const x = () => mesh(layer.group, CROWD_MESH.people).instanceMatrix.array[12] as number;
    const dtFrame = 1 / 60;
    // A snapshot every 3 frames (20 per second), each 5 simulated seconds (6.5 m) further.
    const xs: number[] = [];
    for (let s = 0; s < 8; s++) {
      const snap = snapshot([{ x: 6.5 * s, y: 0, vx: 1.3, state: AgentState.Walking }], [], 5 * s);
      for (let f = 0; f < 3; f++) {
        layer.update(snap, 0, dtFrame);
        xs.push(x());
      }
    }
    const steps = xs.slice(6).map((v, k) => v - (xs[k + 5] as number));
    for (const d of steps) {
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThan(4.5); // a third of a 6.5 m segment, roughly, never a whole jump
    }
    layer.dispose();
  });

  it("fades people out over 30 s from their first snapshot inside", () => {
    const layer = buildCrowdLayer({ dark: false });
    const inside = (t: number) => snapshot([{ x: 0, y: 0, state: AgentState.Walking }, { x: 1, y: 0, state: AgentState.Inside }], [], t);
    layer.update(snapshot([{ x: 0, y: 0, state: AgentState.Walking }, { x: 1, y: 0, state: AgentState.Walking }], [], 0), 0, 0);
    layer.update(inside(1), 0, 0);
    expect(opacities(layer.group)).toEqual([1, 1]);
    layer.update(inside(16), 0, 0);
    expect(opacities(layer.group)[1]).toBeCloseTo(0.5, 5);
    layer.update(inside(40), 0, 0);
    expect(mesh(layer.group, CROWD_MESH.people).count).toBe(1);
    layer.dispose();
  });

  it("hides people already inside after a seek", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.update(snapshot([{ x: 1, y: 0, state: AgentState.Inside }], [], 500), 0, 0);
    expect(mesh(layer.group, CROWD_MESH.people).count).toBe(0);
    layer.dispose();
  });

  it("grows instance buffers by doubling and reuses them otherwise", () => {
    const layer = buildCrowdLayer({ dark: false });
    const walkers = (n: number) => Array.from({ length: n }, (_, i): P => ({ x: i, y: 0, vx: 1, state: AgentState.Walking }));
    layer.update(snapshot(walkers(10)), 0, 0);
    const small = mesh(layer.group, CROWD_MESH.people);
    layer.update(snapshot(walkers(20)), 0, 0);
    expect(mesh(layer.group, CROWD_MESH.people)).toBe(small);
    layer.update(snapshot(walkers(300)), 0, 0);
    const big = mesh(layer.group, CROWD_MESH.people);
    expect(big).not.toBe(small);
    expect(big.count).toBe(300);
    expect(big.instanceMatrix.count).toBeGreaterThanOrEqual(300);
    expect(big.instanceMatrix.count).toBeLessThan(600);
    expect(layer.group.children.filter((c) => c.name === CROWD_MESH.people)).toHaveLength(1);
    layer.update(snapshot(walkers(100)), 0, 0);
    expect(mesh(layer.group, CROWD_MESH.people)).toBe(big);
    expect(big.count).toBe(100);
    layer.update(null, 0, 0);
    expect(big.count).toBe(0);
    layer.dispose();
    expect(layer.group.children).toHaveLength(0);
  });

  it("draws the coarse people for a far camera, sharing the instance data", () => {
    const layer = buildCrowdLayer({ dark: false });
    const s = snapshot([{ x: 0, y: 0, vx: 1, state: AgentState.Walking }]);
    layer.update(s, 0, 0);
    const m = mesh(layer.group, CROWD_MESH.people);
    const near = m.geometry;
    layer.setViewScale(3, 3);
    layer.update(s, 0, 0);
    expect(m.geometry).not.toBe(near);
    expect(triangleCount(m.geometry)).toBeLessThan(triangleCount(near));
    expect(m.geometry.getAttribute("aAnim")).toBe(near.getAttribute("aAnim"));
    expect(m.instanceMatrix.array[5]).toBeGreaterThan(2.5); // enlarged
    layer.setViewScale(0.2, 0.2);
    layer.update(s, 0, 0);
    expect(m.geometry).toBe(near);
    layer.dispose();
  });

  it("scales cars to the layout's car length", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.setCarLength(9);
    layer.update(snapshot([], [{ x: 0, y: 0, vx: 0, hx: 0, hy: 1, state: AgentState.Parked }]), 0, 0);
    const m = CAR_TYPES.map((t) => mesh(layer.group, CROWD_MESH.cars[t])).find((x) => x.count === 1);
    expect(m).toBeDefined();
    expect(m?.instanceMatrix.array[10]).toBeCloseTo(2, 5); // facing +y (world +z), twice the 4.5 m reference
    layer.dispose();
  });

  it("patches the three.js shader chunks it relies on", () => {
    const std = THREE.ShaderLib.standard;
    const depth = THREE.ShaderLib.depth;
    const basic = THREE.ShaderLib.basic;
    for (const [p, src] of [
      [PATCHES.PERSON, std],
      [PATCHES.CAR, std],
      [PATCHES.PERSON_DEPTH, depth],
      [PATCHES.CAR_DEPTH, depth],
      [PATCHES.MARKER, basic],
    ] as const) {
      const out = patchSources(p, src.vertexShader, src.fragmentShader);
      expect(out.vertexShader.length).toBeGreaterThan(src.vertexShader.length);
    }
    const person = patchSources(PATCHES.PERSON, std.vertexShader, std.fragmentShader);
    expect(person.vertexShader).toContain("crowdPose(crowdPos, objectNormal)");
    expect(person.vertexShader).toContain("transformed = crowdPos");
    expect(person.vertexShader).toContain("vColor.rgb = color * sc");
    expect(person.fragmentShader).toContain("discard");
    expect(person.fragmentShader).toContain("vCrowdGlow");
    // The pose runs before the normal is transformed, and the position after begin_vertex.
    expect(person.vertexShader.indexOf("crowdPose(crowdPos")).toBeLessThan(person.vertexShader.indexOf("#include <defaultnormal_vertex>"));
    const car = patchSources(PATCHES.CAR, std.vertexShader, std.fragmentShader);
    expect(car.fragmentShader).toContain("roughnessFactor = vCarRough");
    const marker = patchSources(PATCHES.MARKER, basic.vertexShader, basic.fragmentShader);
    expect(marker.fragmentShader).toContain("diffuseColor.a *= vRingA");
  });

  it("keeps the models low-poly", () => {
    const high = buildPersonGeometry("high");
    const low = buildPersonGeometry("low");
    const pt = triangleCount(high);
    const lt = triangleCount(low);
    const cars = CAR_TYPES.map((t) => {
      const g = buildCarGeometry(t);
      const n = triangleCount(g);
      g.dispose();
      return n;
    });
    console.log(`crowd: ${pt} triangles per person (${lt} far), ${high.getAttribute("position").count} vertices; cars ${CAR_TYPES.map((t, k) => `${t} ${cars[k]}`).join(", ")}`);
    expect(pt).toBeLessThanOrEqual(900);
    expect(lt).toBeLessThanOrEqual(400);
    for (const c of cars) expect(c).toBeLessThanOrEqual(700);
    // Every vertex has a bone, a slot and a group.
    expect(high.getAttribute("aPart").count).toBe(high.getAttribute("position").count);
    high.dispose();
    low.dispose();
  });

  it("updates 10,000 people and 2,000 cars quickly", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.setLanes(Array.from({ length: 40 }, (_, k) => lane(k, [k * 3, 30], [k * 3, 20], [k * 3, 19])));
    const states = [AgentState.Walking, AgentState.Walking, AgentState.Queuing, AgentState.InService, AgentState.Inside, AgentState.TurnedAway, AgentState.Departed];
    const make = (t: number) =>
      snapshot(
        Array.from({ length: 10_000 }, (_, i): P => ({ x: (i % 100) + t, y: Math.floor(i / 100), vx: 1.2, vy: 0.1, state: states[i % states.length] as number })),
        Array.from({ length: 2_000 }, (_, i): C => ({ x: i * 6 + t * 5, y: 200, vx: i % 3 === 0 ? 0 : 5, hx: 1, hy: 0, state: i % 10 === 0 ? AgentState.Parked : AgentState.Driving })),
        t,
      );
    const snaps = [make(0), make(0.05), make(0.1), make(0.15)];
    for (let f = 0; f < 30; f++) layer.update(snaps[f % 4] as Snapshot, 0, 1 / 60); // warm up
    const frames = 120;
    const t0 = performance.now();
    // A new snapshot every 3 frames (the shell's rate), extrapolating in between.
    for (let f = 0; f < frames; f++) layer.update(snaps[Math.floor(f / 3) % 4] as Snapshot, 0.01, 1 / 60);
    const ms = (performance.now() - t0) / frames;
    const t1 = performance.now();
    for (let f = 0; f < frames; f++) layer.update(snaps[Math.floor(f / 3) % 4] as Snapshot, 0, 1 / 60);
    const ms100 = (performance.now() - t1) / frames;
    console.log(`crowd: update for 10,000 people + 2,000 cars: ${ms.toFixed(2)} ms per frame (extrapolating), ${ms100.toFixed(2)} ms (interpolating, >= 10x)`);
    expect(drawnCars(layer.group)).toHaveLength(2_000);
    expect(ms).toBeLessThan(40); // generous: a loaded CI machine; the target is ~4 ms on a laptop
    layer.dispose();
  });
});

describe("crowd looks", () => {
  it("dresses people deterministically and with variety", () => {
    const n = 2000;
    const a = new Float32Array(n * LOOK_STRIDE);
    const b = new Float32Array(n * LOOK_STRIDE);
    for (let i = 0; i < n; i++) {
      writePersonLook(i, a, i * LOOK_STRIDE);
      writePersonLook(i, b, i * LOOK_STRIDE);
    }
    expect(Array.from(a)).toEqual(Array.from(b));
    const at = (i: number, f: number) => a[i * LOOK_STRIDE + f] as number;
    const skins = new Set<number>();
    const tops = new Set<number>();
    let skirts = 0;
    let bald = 0;
    let backpacks = 0;
    for (let i = 0; i < n; i++) {
      skins.add(at(i, Look.ColA));
      tops.add(at(i, Look.ColA + 2));
      const mask = at(i, Look.ColB + 2);
      if (hasBit(mask, PersonGroup.Skirt)) skirts++;
      if (!hasBit(mask, PersonGroup.Hair)) bald++;
      if (hasBit(mask, PersonGroup.Backpack)) backpacks++;
      expect(at(i, Look.Height)).toBeGreaterThan(0.85);
      expect(at(i, Look.Height)).toBeLessThan(1.1);
      for (let c = 0; c < 8; c++) if (c !== 6) expect(at(i, c)).toBeLessThanOrEqual(0xffffff);
    }
    expect(skins.size).toBeGreaterThan(50);
    expect(tops.size).toBeGreaterThan(50);
    for (const count of [skirts, bald, backpacks]) {
      expect(count).toBeGreaterThan(n * 0.03);
      expect(count).toBeLessThan(n * 0.4);
    }
  });

  it("mixes car body types and paints", () => {
    const types = new Set<number>();
    const paints = new Set<number>();
    for (let i = 0; i < 500; i++) {
      types.add(carTypeIndex(i));
      paints.add(carPaint(i));
      expect(carTypeIndex(i)).toBe(carTypeIndex(i));
    }
    expect(types.size).toBe(CAR_TYPES.length);
    expect(paints.size).toBeGreaterThan(8);
  });

  it("finds the nearest lane through the grid and without one", () => {
    const f = new LaneFacing();
    const out = [0, 0];
    expect(f.queueFacing(0, 0, out)).toBe(false);
    f.setLanes([lane(1, [0, 10], [0, 2], [0, 0]), lane(2, [100, 0], [108, 0], [110, 0])]);
    expect(f.queueFacing(0.5, 7, out)).toBe(true);
    expect(out).toEqual([0, -1]);
    // At the head of the queue they look at the service point.
    f.queueFacing(0.3, 2.1, out);
    expect(out[0] as number).toBeLessThan(0);
    expect(out[1] as number).toBeLessThan(-0.9);
    // Far from every lane (no grid cell): the nearest lane still answers.
    expect(f.queueFacing(300, 300, out)).toBe(true);
    expect(out).toEqual([1, 0]);
    f.serviceFacing(110, 3, out);
    expect(out[1] as number).toBeCloseTo(-1, 5);
  });
});
