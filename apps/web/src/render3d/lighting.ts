/** STUB (to be replaced by the "camera" agent): a hemisphere light and a sun. */
import * as THREE from "three";
import type { BuildLighting, Lighting } from "./contracts.ts";

export const buildLighting: BuildLighting = (theme) => {
  const group = new THREE.Group();
  group.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(100, 200, 50);
  group.add(sun);
  const l: Lighting = {
    group,
    attach(scene) {
      scene.background = new THREE.Color(theme.dark ? 0x0f172a : 0xdbeafe);
    },
    setTimeOfDay: () => {},
    dispose: () => {},
  };
  return l;
};
