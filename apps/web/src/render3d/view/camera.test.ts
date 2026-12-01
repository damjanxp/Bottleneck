import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { buildCameraRig } from "../cameraRig.ts";
import { angleDelta, easeInOut } from "./cameraMath.ts";

const B = { minX: 0, minY: 0, maxX: 400, maxY: 270 };
/** No DOM in Node: the rig runs without OrbitControls. */
const fakeDom = {} as HTMLElement;

function rig(w = 1600, h = 900) {
  const r = buildCameraRig(fakeDom, () => {});
  r.setAspect(w, h);
  return r;
}

function ndc(camera: THREE.PerspectiveCamera, x: number, y: number, z: number): THREE.Vector3 {
  camera.updateMatrixWorld();
  return new THREE.Vector3(x, y, z).project(camera);
}

function run(r: ReturnType<typeof rig>, seconds: number): void {
  for (let t = 0; t < seconds; t += 1 / 60) r.tick(1 / 60);
}

describe("camera rig: fit", () => {
  for (const [w, h] of [
    [1600, 900],
    [1200, 900],
    [900, 1200],
  ] as const) {
    it(`frames a 400 × 270 m venue at ${w}×${h}`, () => {
      const r = rig(w, h);
      r.fit(B);
      let maxAbs = 0;
      for (const x of [B.minX, B.maxX])
        for (const z of [B.minY, B.maxY]) {
          const p = ndc(r.camera, x, 0, z);
          expect(Math.abs(p.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(p.y)).toBeLessThanOrEqual(1);
          expect(p.z).toBeGreaterThan(-1);
          expect(p.z).toBeLessThan(1);
          maxAbs = Math.max(maxAbs, Math.abs(p.x), Math.abs(p.y));
        }
      // Tight: the venue fills most of the screen in at least one direction.
      expect(maxAbs).toBeGreaterThan(0.75);
      expect(r.userMoved).toBe(false);
      // Angled, from the south: the camera is above and on the +z side of the centre.
      expect(r.camera.position.y).toBeGreaterThan(50);
      expect(r.camera.position.z).toBeGreaterThan(135);
      expect(r.camera.near).toBeGreaterThanOrEqual(0.5);
      expect(r.camera.far).toBeGreaterThan(1500);
    });
  }

  it("frames small venues too", () => {
    const r = rig();
    r.fit({ minX: -30, minY: -30, maxX: 30, maxY: 30 });
    for (const x of [-30, 30])
      for (const z of [-30, 30]) {
        const p = ndc(r.camera, x, 0, z);
        expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThanOrEqual(1);
      }
    expect(r.camera.near).toBeGreaterThanOrEqual(0.5);
  });
});

describe("camera rig: presets", () => {
  it("top looks straight down with north up and +z down on screen", () => {
    const r = rig();
    r.fit(B);
    r.goTo("top");
    run(r, 1);
    const dir = r.camera.getWorldDirection(new THREE.Vector3());
    expect(dir.y).toBeLessThan(-0.9999);
    const c = ndc(r.camera, 200, 0, 135);
    const south = ndc(r.camera, 200, 0, 200);
    const east = ndc(r.camera, 300, 0, 135);
    expect(Math.abs(c.x)).toBeLessThan(1e-3);
    expect(Math.abs(c.y)).toBeLessThan(1e-3);
    expect(south.y).toBeLessThan(c.y - 0.1);
    expect(Math.abs(south.x - c.x)).toBeLessThan(1e-3);
    expect(east.x).toBeGreaterThan(c.x + 0.1);
    for (const x of [B.minX, B.maxX])
      for (const z of [B.minY, B.maxY]) {
        const p = ndc(r.camera, x, 0, z);
        expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThanOrEqual(1);
      }
  });

  it("animates for about 0.8 s, ends at the preset, then stops", () => {
    const r = rig();
    r.fit(B);
    const start = r.camera.position.clone();
    r.goTo("worstQueue", { x: 100, y: 50 });
    expect(r.tick(1 / 60)).toBe(true);
    const early = r.camera.position.clone();
    expect(early.distanceTo(start)).toBeGreaterThan(0);
    run(r, 1);
    const focus = new THREE.Vector3(100, 0, 50);
    expect(r.camera.position.distanceTo(focus)).toBeCloseTo(35, 6);
    const elevation = Math.asin(r.camera.position.y / 35) * (180 / Math.PI);
    expect(elevation).toBeCloseTo(40, 6);
    // Looking at the focus point.
    const p = ndc(r.camera, 100, 0, 50);
    expect(Math.abs(p.x)).toBeLessThan(1e-6);
    expect(Math.abs(p.y)).toBeLessThan(1e-6);
    expect(r.tick(1 / 60)).toBe(false);
    expect(r.userMoved).toBe(false);
  });

  it("worstQueue without a focus falls back to the overview", () => {
    const r = rig();
    r.fit(B);
    const overview = r.camera.position.clone();
    r.goTo("top");
    run(r, 1);
    r.goTo("worstQueue");
    run(r, 1);
    expect(r.camera.position.distanceTo(overview)).toBeLessThan(1e-6);
    expect(r.tick(1 / 60)).toBe(false);
  });

  it("is idle when nothing moves", () => {
    const r = rig();
    expect(r.tick(1 / 60)).toBe(false);
    r.goTo("top"); // no venue yet: nothing to do
    expect(r.tick(1 / 60)).toBe(false);
    r.dispose();
  });
});

describe("camera maths", () => {
  it("eases in and out", () => {
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 9);
    expect(easeInOut(0.1)).toBeLessThan(0.1);
  });

  it("takes the short way round", () => {
    expect(angleDelta(0.1, 2 * Math.PI - 0.1)).toBeCloseTo(-0.2, 9);
    expect(angleDelta(3, -3)).toBeCloseTo(2 * Math.PI - 6, 9);
  });
});

describe("camera rig: overview heading", () => {
  it("looks from the south-south-east (three-quarter view) and the lens is 40°", () => {
    const r = rig();
    r.fit(B);
    expect(r.camera.fov).toBe(40);
    const off = r.camera.position.clone().sub(new THREE.Vector3(200, 0, 135));
    const heading = Math.atan2(off.x, off.z) * (180 / Math.PI);
    expect(heading).toBeGreaterThan(10);
    expect(heading).toBeLessThan(20);
  });
});
