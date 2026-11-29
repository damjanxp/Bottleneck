/** STUB (to be replaced by the "crowd" agent): people as instanced boxes. */
import * as THREE from "three";
import type { BuildCrowdLayer, CrowdLayer } from "./contracts.ts";

export const buildCrowdLayer: BuildCrowdLayer = () => {
  const group = new THREE.Group();
  let mesh: THREE.InstancedMesh | null = null;
  const m = new THREE.Matrix4();
  const layer: CrowdLayer = {
    group,
    update(snapshot, dt) {
      const n = snapshot?.agentCount ?? 0;
      if (!mesh || mesh.count < n) {
        if (mesh) {
          group.remove(mesh);
          mesh.geometry.dispose();
          (mesh.material as THREE.Material).dispose();
        }
        mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 1.7, 0.5), new THREE.MeshStandardMaterial({ color: 0x2563eb }), Math.max(1, n));
        group.add(mesh);
      }
      if (!snapshot) return;
      const b = snapshot.buffer;
      for (let i = 0; i < n; i++) {
        m.makeTranslation((b[i] as number) + (b[2 * n + i] as number) * dt, 0.85, (b[n + i] as number) + (b[3 * n + i] as number) * dt);
        mesh.setMatrixAt(i, m);
      }
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
    },
    setCarLength: () => {},
    dispose: () => {
      if (mesh) {
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
    },
  };
  return layer;
};
