/** STUB (to be replaced by the "map" agent): a flat ground and the obstacles as boxes. */
import * as THREE from "three";
import type { BuildVenueScene, VenueScene } from "./contracts.ts";

export const buildVenueScene: BuildVenueScene = ({ venue, theme }) => {
  const group = new THREE.Group();
  const xs: number[] = [];
  const ys: number[] = [];
  for (const w of venue.walkableAreas)
    for (const p of w.polygon.outer) {
      xs.push(p.x);
      ys.push(p.y);
    }
  const bounds = { minX: Math.min(...xs, 0), minY: Math.min(...ys, 0), maxX: Math.max(...xs, 10), maxY: Math.max(...ys, 10) };
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY), new THREE.MeshStandardMaterial({ color: theme.dark ? 0x334155 : 0xe7e5e4 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set((bounds.minX + bounds.maxX) / 2, 0, (bounds.minY + bounds.maxY) / 2);
  ground.receiveShadow = true;
  group.add(ground);
  const scene: VenueScene = {
    group,
    bounds,
    setLaneStates: () => {},
    setBarrierStates: () => {},
    setSelectedLane: () => {},
    pickLane: () => null,
    tick: () => {},
    dispose: () => {
      group.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    },
  };
  return scene;
};
