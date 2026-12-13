/**
 * The 3D view (three.js, 3D trial, D-079): the contracts between its parts, so they can be built
 * separately. Venue3DRenderer.ts owns the WebGL renderer, the render loop and the public API
 * (the same as the 2D VenueRenderer, see MapView); the parts below fill the scene.
 *
 * Coordinates: venue metres, x east, y south (y down in the 2D picture). In three.js the ground is
 * the x–z plane with y up: venue (x, y) is world (x, 0, y). One world unit is one metre.
 *
 * Rules for every part:
 * - no `eval`/`new Function`, no network, no loaders that fetch files: everything is built in
 *   code (the CSP allows scripts and connections from the own origin only, D-009);
 * - instanced meshes for anything there are many of (people, cars, stalls, posts);
 * - dispose every geometry, material and texture you create in `dispose()`;
 * - colours come from `Theme3D` (light and dark), and states must stay distinguishable by more than
 *   colour where the 2D view does (accessibility).
 */

import type * as THREE from "three";
import type { BarrierLaneLive, LaneLayout, LaneLive, VehicleLayout } from "@bottleneck/engine";
import type { Venue } from "@bottleneck/schema";
import type { Snapshot } from "../sim/SimController.ts";

/** Light or dark scheme for the 3D view (follows the page). */
export interface Theme3D {
  dark: boolean;
  /** The night "flow" look (look.ts): dark ground and glass, glowing markings and lanes. */
  flow?: boolean;
}

/** Everything the static venue needs: built once per venue (and again when the theme changes). */
export interface VenueInput {
  venue: Venue;
  lanes: readonly LaneLayout[];
  vehicleLayout: VehicleLayout | null;
  theme: Theme3D;
}

/**
 * The venue as a 3D scene (agent "map"): ground, walkable floor, buildings, destinations, roads,
 * car parks with stalls, crossings, and the queueing furniture (turnstiles, rope lines, security
 * lanes, pay machines, barriers with arms).
 */
export interface VenueScene {
  readonly group: THREE.Group;
  /** Axis-aligned bounds of the venue on the ground (venue metres). */
  readonly bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Lane status: open / not open yet / failed; queue length can tint the lane. */
  setLaneStates(states: readonly LaneLive[]): void;
  /** How dark it is, 0 (day) to 1 (night): street lamps, lit windows and stage lights glow with it. */
  setNight(level: number): void;
  /** Barrier arms: up while a car is in service. */
  setBarrierStates(states: readonly BarrierLaneLive[]): void;
  setSelectedLane(laneId: number | null): void;
  /** Lane id under a ray (for clicks), or null. */
  pickLane(ray: THREE.Ray): number | null;
  /** Animates moving parts (barrier arms, and the city's traffic while `playing`); `dt` in real seconds. Returns true while something is still moving. */
  tick(dt: number, playing?: boolean): boolean;
  /** Full detail in the city round the venue, or only its streets and buildings (low quality). */
  setDetail(full: boolean): void;
  dispose(): void;
}
export type BuildVenueScene = (input: VenueInput) => VenueScene;

/** Height of the walkable floor above y = 0 (metres): people and cars stand on it. */
export const FLOOR_Y = 0.05;

/** People and cars (agent "crowd"), drawn from snapshots. */
export interface CrowdLayer {
  readonly group: THREE.Group;
  /**
   * New positions. `dt` is the extrapolation in simulated seconds since the snapshot (0 when
   * paused). Called every frame while playing. `realDt` is the real time since the last call, for
   * walk-cycle animation.
   */
  update(snapshot: Snapshot | null, dt: number, realDt: number): void;
  /** Car length in metres (from the vehicle layout). */
  setCarLength(metres: number): void;
  /** The lanes of the venue, so people waiting or being served can face their lane (towards `service`). */
  setLanes(lanes: readonly LaneLayout[]): void;
  /** Enlargement factors (≥ 1) so people and cars stay visible from a far camera, like the 2D minimum pixel size. */
  setViewScale(people: number, cars: number): void;
  /** How dark it is, 0 (day) to 1 (night): head-light beams on the road. */
  setNight(level: number): void;
  dispose(): void;
}
export type BuildCrowdLayer = (theme: Theme3D) => CrowdLayer;

/** Camera presets (agent "camera"). */
export type CameraPreset = "overview" | "top" | "worstQueue";

/** Orbit camera with presets (agent "camera"). */
export interface CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  /** The point on the ground the camera orbits (world coordinates). */
  readonly target: THREE.Vector3;
  /** Frames the venue (called when a venue is set and on "fit"). */
  fit(bounds: VenueScene["bounds"]): void;
  /** Smoothly moves to a preset; `focus` is the point of interest for "worstQueue" (venue metres). */
  goTo(preset: CameraPreset, focus?: { x: number; y: number }): void;
  setAspect(width: number, height: number): void;
  /** Advances smooth moves and damping; returns true while the camera is still moving. */
  tick(dt: number): boolean;
  /** True once the user dragged or zoomed (then new venues still fit, but snapshots do not move the camera). */
  readonly userMoved: boolean;
  dispose(): void;
}
export type BuildCameraRig = (dom: HTMLElement, onChange: () => void) => CameraRig;

/** Sun, sky and night lighting (agent "camera"). */
export interface Lighting {
  readonly group: THREE.Group;
  /** Applies scene background/fog, and fits the shadow camera to the venue. */
  attach(scene: THREE.Scene, bounds: VenueScene["bounds"]): void;
  /**
   * Time of day as minutes after midnight (from the scenario's reference clock and the snapshot
   * time): sun direction and colour, sky colour, and lamps on after dusk.
   */
  setTimeOfDay(minutes: number): void;
  /** How dark it is now, 0 (full day) to 1 (night), for lamps and lit windows elsewhere in the scene. */
  readonly night: number;
  dispose(): void;
}
export type BuildLighting = (theme: Theme3D) => Lighting;
