/**
 * Camera maths for the 3D view (pure apart from three.js vector types; no DOM): framing a box
 * for a given view direction and field of view, the preset poses, easing.
 */
import * as THREE from "three";

export interface GroundBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Overview: 38° above the horizon, seen from the south (north stays roughly up, as in the 2D map). */
export const OVERVIEW_POLAR = (52 * Math.PI) / 180;
/**
 * Overview heading: 14° east of due south. A three-quarter view shows two faces of every building
 * and lets midday shadows (which fall north, away from a camera due south) show; it reads as
 * depth rather than a flat plan.
 */
export const OVERVIEW_AZIMUTH = (14 * Math.PI) / 180;
/** Straight down (a hair off vertical so the camera's "up" is well defined: north up). */
export const TOP_POLAR = 1e-3;
/** Close view of the worst queue: 35 m away, 40° above the horizon. */
export const CLOSE_DISTANCE = 35;
export const CLOSE_POLAR = (50 * Math.PI) / 180;
/** Never below this angle from vertical (85°: the camera stays above the ground). */
export const MAX_POLAR = (85 * Math.PI) / 180;
/** Fraction of the screen the framed venue may use (the rest is margin). */
export const FIT_MARGIN = 0.9;
/** Heights included when framing (so walls near the edge stay in view). */
const FIT_HEIGHTS = [0, 4] as const;
export const PRESET_SECONDS = 0.8;

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _q = new THREE.Vector3();

/**
 * Unit offset from the target to the camera for spherical angles, as three.js `Spherical` does:
 * polar from +y, azimuth around y from +z (azimuth 0 = camera south of the target).
 */
export function offsetDirection(polar: number, azimuth: number, out: THREE.Vector3): THREE.Vector3 {
  const s = Math.sin(polar);
  return out.set(s * Math.sin(azimuth), Math.cos(polar), s * Math.cos(azimuth));
}

/**
 * The smallest distance along `back` (unit vector from the target to the camera) at which every
 * point projects inside the screen (`margin` of it) for a perspective camera looking at `target`
 * with world up +y. Closed form per point: with camera axes x, y, z (z = back) and the point at
 * q = p − target, its depth is d − q·z and it fits when |q·x| ≤ tanH·m·(d − q·z) and likewise for y.
 */
export function fitDistance(target: THREE.Vector3, back: THREE.Vector3, fovDeg: number, aspect: number, points: readonly THREE.Vector3[], margin = FIT_MARGIN): number {
  const tanV = Math.tan((fovDeg * Math.PI) / 360) * margin;
  const tanH = tanV * aspect;
  _x.crossVectors(WORLD_UP, back);
  if (_x.lengthSq() < 1e-12) _x.set(1, 0, 0);
  _x.normalize();
  _y.crossVectors(back, _x);
  let d = 0;
  for (const p of points) {
    _q.subVectors(p, target);
    const need = _q.dot(back) + Math.max(Math.abs(_q.dot(_x)) / tanH, Math.abs(_q.dot(_y)) / tanV);
    if (need > d) d = need;
  }
  return d;
}

/** The corners used to frame a venue (ground rectangle, at a couple of heights). */
export function boundsCorners(b: GroundBounds, out: THREE.Vector3[] = []): THREE.Vector3[] {
  let i = 0;
  for (const h of FIT_HEIGHTS)
    for (const x of [b.minX, b.maxX])
      for (const z of [b.minY, b.maxY]) {
        const v = out[i] ?? new THREE.Vector3();
        out[i++] = v.set(x, h, z);
      }
  out.length = i;
  return out;
}

export function boundsCentre(b: GroundBounds, out: THREE.Vector3): THREE.Vector3 {
  return out.set((b.minX + b.maxX) / 2, 0, (b.minY + b.maxY) / 2);
}

export function boundsSize(b: GroundBounds): number {
  return Math.max(1, b.maxX - b.minX, b.maxY - b.minY);
}

export interface Pose {
  target: THREE.Vector3;
  radius: number;
  polar: number;
  azimuth: number;
}

const _dir = new THREE.Vector3();
const _corners: THREE.Vector3[] = [];

/** The pose that frames the whole venue at a polar angle and heading (azimuth 0: from the south). */
export function framePose(b: GroundBounds, polar: number, fovDeg: number, aspect: number, out: Pose, azimuth = 0): Pose {
  boundsCentre(b, out.target);
  offsetDirection(polar, azimuth, _dir);
  out.radius = Math.max(5, fitDistance(out.target, _dir, fovDeg, aspect, boundsCorners(b, _corners)));
  out.polar = polar;
  out.azimuth = azimuth;
  return out;
}

export function newPose(): Pose {
  return { target: new THREE.Vector3(), radius: 1, polar: 0, azimuth: 0 };
}

/** Places a camera at a pose (position and orientation, world matrix updated). */
export function applyPose(camera: THREE.PerspectiveCamera, target: THREE.Vector3, radius: number, polar: number, azimuth: number): void {
  offsetDirection(polar, azimuth, _dir);
  camera.position.copy(target).addScaledVector(_dir, radius);
  camera.lookAt(target);
  camera.updateMatrixWorld();
}

/** Ease-in-out (cubic) on 0..1. */
export function easeInOut(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return u < 0.5 ? 4 * u * u * u : 1 - ((-2 * u + 2) * (-2 * u + 2) * (-2 * u + 2)) / 2;
}

/** Shortest signed angle from a to b (radians, in −π..π). */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}
