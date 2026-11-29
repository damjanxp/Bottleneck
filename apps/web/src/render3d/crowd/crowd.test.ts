import { AgentState } from "@bottleneck/engine";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { Snapshot } from "../../sim/SimController.ts";
import { CROWD_MESH, buildCrowdLayer } from "../crowd.ts";
import { buildCarGeometry } from "./carGeometry.ts";
import { triangleCount } from "./meshBuilder.ts";
import { buildPersonGeometry } from "./personGeometry.ts";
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
    expect(mesh(g, CROWD_MESH.queueMarkers).count).toBe(1);
    expect(mesh(g, CROWD_MESH.serviceMarkers).count).toBe(1);
    expect(mesh(g, CROWD_MESH.turnedAwayMarkers).count).toBe(1);
    const cm = mesh(g, CROWD_MESH.cars);
    expect(cm.count).toBe(4);
    const flags = cm.geometry.getAttribute("aCar").array as Float32Array;
    // moving: head lights; standing: brake lights; parked: none; diverted: roof sign.
    const f = (k: number) => [flags[4 * k], flags[4 * k + 1], flags[4 * k + 2]];
    expect([f(0), f(1), f(2), f(3)]).toEqual([
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 0, 1],
    ]);
    // Walking people swing; queuing and in-service people stand still.
    const anim = pm.geometry.getAttribute("aAnim").array as Float32Array;
    expect(anim[1]).toBeGreaterThan(0);
    expect(anim[5]).toBe(0);
    expect(anim[9]).toBe(0);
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

  it("scales cars to the layout's car length", () => {
    const layer = buildCrowdLayer({ dark: false });
    layer.setCarLength(9);
    layer.update(snapshot([], [{ x: 0, y: 0, vx: 0, hx: 0, hy: 1, state: AgentState.Parked }]), 0, 0);
    const a = mesh(layer.group, CROWD_MESH.cars).instanceMatrix.array;
    expect(a[10]).toBeCloseTo(2, 5); // facing +y (world +z), twice the 4.5 m model
    layer.dispose();
  });

  it("patches the three.js shader chunks it relies on", () => {
    const std = THREE.ShaderLib.standard;
    const depth = THREE.ShaderLib.depth;
    for (const [p, src] of [
      [PATCHES.PERSON, std],
      [PATCHES.CAR, std],
      [PATCHES.PERSON_DEPTH, depth],
      [PATCHES.CAR_DEPTH, depth],
    ] as const) {
      const out = patchSources(p, src.vertexShader, src.fragmentShader);
      expect(out.vertexShader).toContain("aTag");
      expect(out.vertexShader.length).toBeGreaterThan(src.vertexShader.length);
    }
    const person = patchSources(PATCHES.PERSON, std.vertexShader, std.fragmentShader);
    expect(person.vertexShader).toContain("crowdRotX(objectNormal");
    expect(person.vertexShader).toContain("instanceColor.rgb, aTag.x");
    expect(person.fragmentShader).toContain("discard");
    expect(person.fragmentShader).toContain("vCrowdGlow");
  });

  it("keeps the models low-poly", () => {
    const person = buildPersonGeometry();
    const car = buildCarGeometry();
    const pt = triangleCount(person);
    const ct = triangleCount(car);
    console.log(`crowd: ${pt} triangles per person, ${ct} per car`);
    expect(pt).toBeLessThanOrEqual(200);
    expect(ct).toBeLessThanOrEqual(400);
    person.dispose();
    car.dispose();
  });

  it("updates 10,000 people and 2,000 cars quickly", () => {
    const layer = buildCrowdLayer({ dark: false });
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
    for (let f = 0; f < frames; f++) layer.update(snaps[f % 4] as Snapshot, 0.01, 1 / 60);
    const ms = (performance.now() - t0) / frames;
    console.log(`crowd: update for 10,000 people + 2,000 cars: ${ms.toFixed(2)} ms per frame`);
    expect(mesh(layer.group, CROWD_MESH.cars).count).toBe(2_000);
    expect(ms).toBeLessThan(40); // generous: a loaded CI machine; the target is ~4 ms on a laptop
    layer.dispose();
  });
});
