/** STUB (to be replaced by the "camera" agent): OrbitControls only. */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BuildCameraRig, CameraRig } from "./contracts.ts";

export const buildCameraRig: BuildCameraRig = (dom, onChange) => {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.5, 5000);
  const controls = new OrbitControls(camera, dom);
  controls.addEventListener("change", onChange);
  const rig: CameraRig = {
    camera,
    fit(b) {
      const cx = (b.minX + b.maxX) / 2;
      const cz = (b.minY + b.maxY) / 2;
      const r = Math.max(b.maxX - b.minX, b.maxY - b.minY);
      controls.target.set(cx, 0, cz);
      camera.position.set(cx, r * 0.8, cz + r * 0.8);
      controls.update();
    },
    goTo() {},
    setAspect(w, h) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    tick: () => false,
    userMoved: false,
    dispose: () => controls.dispose(),
  };
  return rig;
};
