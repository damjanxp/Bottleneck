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
    l.dispose();
    expect(scene.background).toBeNull();
    expect(scene.fog).toBeNull();
  });
});
