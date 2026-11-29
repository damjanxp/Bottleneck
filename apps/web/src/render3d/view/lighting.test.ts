import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { buildLighting } from "../lighting.ts";

const B = { minX: 0, minY: 0, maxX: 400, maxY: 270 };

describe("lighting", () => {
  it("fits the shadow camera to the venue at every time of day and never adds or removes lights", () => {
    const l = buildLighting({ dark: false });
    const scene = new THREE.Scene();
    scene.add(l.group);
    l.attach(scene, B);
    expect(scene.background).toBeInstanceOf(THREE.Color);
    expect(scene.fog).toBeInstanceOf(THREE.Fog);
    const lights = () => l.group.children.filter((o) => (o as THREE.Light).isLight).length;
    const n = lights();
    const key = l.group.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    expect(key.castShadow).toBe(true);
    for (let m = 0; m < 1440; m += 30) {
      l.setTimeOfDay(m);
      expect(lights()).toBe(n);
      key.shadow.updateMatrices(key);
      const cam = key.shadow.camera;
      cam.updateMatrixWorld();
      for (const x of [B.minX, B.maxX])
        for (const z of [B.minY, B.maxY]) {
          const p = new THREE.Vector3(x, 0, z).project(cam);
          expect(Math.abs(p.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(p.y)).toBeLessThanOrEqual(1);
          expect(Math.abs(p.z)).toBeLessThanOrEqual(1);
        }
    }
    const bg = scene.background as THREE.Color;
    l.setTimeOfDay(13 * 60);
    const day = bg.r + bg.g + bg.b;
    l.setTimeOfDay(22 * 60);
    expect(bg.r + bg.g + bg.b).toBeLessThan(day * 0.3);
    // A sky dome (not a light) is part of the group; it is drawn first.
    expect(l.group.children.some((o) => o.name === "sky")).toBe(true);
    l.dispose();
    expect(scene.background).toBeNull();
    expect(scene.fog).toBeNull();
  });
});

describe("lighting extras", () => {
  it("keeps the key light at least 18° up at sunset, and exposes exposure and night", () => {
    const l = buildLighting({ dark: false });
    const scene = new THREE.Scene();
    l.attach(scene, B);
    l.setTimeOfDay(19 * 60 + 25);
    const key = l.group.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    const d = key.position.clone().sub(key.target.position).normalize();
    expect(Math.asin(d.y) * (180 / Math.PI)).toBeGreaterThan(17.9);
    expect(d.x).toBeLessThan(0); // still from the west
    const sunsetExposure = l.exposure;
    l.setTimeOfDay(13 * 60);
    expect(l.exposure).toBeLessThan(sunsetExposure);
    expect(l.night).toBe(0);
    l.setTimeOfDay(22 * 60);
    expect(l.night).toBe(1);
    l.dispose();
  });

  it("sizes the shadow map by quality and venue size", () => {
    const l = buildLighting({ dark: false });
    const scene = new THREE.Scene();
    const key = l.group.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    l.attach(scene, B);
    l.setShadowQuality({ mapSize: 4096, radius: 3 });
    expect(key.shadow.mapSize.x).toBe(4096);
    expect(key.shadow.radius).toBe(3);
    l.attach(scene, { minX: 0, minY: 0, maxX: 60, maxY: 60 });
    expect(key.shadow.mapSize.x).toBe(2048);
    l.setShadowQuality({ mapSize: 1024, radius: 1.5 });
    expect(key.shadow.mapSize.x).toBe(512);
    l.dispose();
  });

  it("builds no environment map before it is attached", () => {
    const l = buildLighting({ dark: false });
    expect(l.updateEnvironment({} as THREE.WebGLRenderer)).toBe(false);
    l.dispose();
  });
});
