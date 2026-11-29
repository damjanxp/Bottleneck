/**
 * Sun, sky and night lighting for the 3D view (3D trial, D-079).
 *
 * One directional key light casts the shadows: it follows the sun by day and the moon by night
 * (it swaps over at a sun elevation of -3°, where both are dark, so there is no visible jump). A
 * hemisphere light is the sky/ground fill, and a second, warm hemisphere light stands in for the
 * street lamps after dusk. The lights are never toggled on and off (that changes the shader
 * programs); only their intensities and colours change. `setTimeOfDay` allocates nothing.
 */
import * as THREE from "three";
import type { BuildLighting, Lighting, VenueScene } from "./contracts.ts";
import { newLightLevels, newRgb, newSunPosition, skyColor, solarPosition, lightLevels } from "./view/sun.ts";

/** The moon's direction at night (a fixed point in the south-south-east, 38° up). */
const MOON_ELEVATION = 38 * (Math.PI / 180);
const MOON_AZIMUTH = 155 * (Math.PI / 180);
const MOON_DIR = new THREE.Vector3(Math.cos(MOON_ELEVATION) * Math.sin(MOON_AZIMUTH), Math.sin(MOON_ELEVATION), -Math.cos(MOON_ELEVATION) * Math.cos(MOON_AZIMUTH));
/** Height range of things that cast shadows (metres), for the shadow camera. */
const SHADOW_MIN_Y = -1;
const SHADOW_MAX_Y = 25;
const SHADOW_PAD = 2;

export const buildLighting: BuildLighting = (theme) => {
  const group = new THREE.Group();
  group.name = "lighting";

  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
  const lamps = new THREE.HemisphereLight(0xffc98a, 0x6b4a30, 0);
  const key = new THREE.DirectionalLight(0xffffff, 1);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.04;
  group.add(hemi, lamps, key, key.target);

  const sky = new THREE.Color();
  const fog = new THREE.Fog(0xffffff, 500, 2000);
  const sun = newSunPosition();
  const levels = newLightLevels();
  const rgb = newRgb();
  const dir = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const corners: THREE.Vector3[] = [];
  for (let i = 0; i < 8; i++) corners.push(new THREE.Vector3());
  const ax = new THREE.Vector3();
  const ay = new THREE.Vector3();
  const az = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Vector3();
  let radius = 200;
  let attachedScene: THREE.Scene | null = null;
  let lastMinutes = Number.NaN;

  /** Places the key light along `dir` and fits its orthographic shadow camera to the venue box. */
  function placeKey(): void {
    key.position.copy(centre).addScaledVector(dir, radius);
    key.target.position.copy(centre);
    key.updateMatrixWorld();
    key.target.updateMatrixWorld();
    // The shadow camera's basis, as Object3D.lookAt builds it (eye = key.position, looking at centre).
    az.copy(dir); // from target to eye
    ax.crossVectors(up, az);
    if (ax.lengthSq() < 1e-8) ax.set(1, 0, 0);
    ax.normalize();
    ay.crossVectors(az, ax);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minD = Infinity;
    let maxD = -Infinity;
    for (const c of corners) {
      q.subVectors(c, centre);
      const x = q.dot(ax);
      const y = q.dot(ay);
      const d = radius - q.dot(az);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    const cam = key.shadow.camera;
    cam.left = minX - SHADOW_PAD;
    cam.right = maxX + SHADOW_PAD;
    cam.bottom = minY - SHADOW_PAD;
    cam.top = maxY + SHADOW_PAD;
    cam.near = Math.max(0.1, minD - SHADOW_PAD);
    cam.far = maxD + SHADOW_PAD;
    cam.updateProjectionMatrix();
    // About one shadow-map texel of normal offset: no acne on the flat ground or box walls.
    const texel = Math.max(cam.right - cam.left, cam.top - cam.bottom) / key.shadow.mapSize.x;
    key.shadow.normalBias = Math.max(0.02, texel * 1.2);
  }

  let night = 0;

  function apply(minutes: number): void {
    solarPosition(minutes, sun);
    lightLevels(sun.elevation, theme.dark, levels);
    skyColor(sun.elevation, theme.dark, rgb);
    sky.setRGB(rgb.r, rgb.g, rgb.b, THREE.SRGBColorSpace);
    fog.color.copy(sky);

    if (levels.keyIsSun) dir.set(sun.x, Math.max(0.02, sun.y), sun.z).normalize();
    else dir.copy(MOON_DIR);
    key.intensity = levels.keyIntensity;
    key.color.setRGB(levels.key.r, levels.key.g, levels.key.b, THREE.SRGBColorSpace);
    hemi.intensity = levels.hemiIntensity;
    hemi.color.setRGB(levels.hemiSky.r, levels.hemiSky.g, levels.hemiSky.b, THREE.SRGBColorSpace);
    hemi.groundColor.setRGB(levels.hemiGround.r, levels.hemiGround.g, levels.hemiGround.b, THREE.SRGBColorSpace);
    lamps.intensity = levels.lampIntensity;
    night = Math.min(1, Math.max(0, levels.lampIntensity / 0.75));
    placeKey();
  }

  function setBounds(b: VenueScene["bounds"]): void {
    const w = Math.max(1, b.maxX - b.minX);
    const d = Math.max(1, b.maxY - b.minY);
    centre.set((b.minX + b.maxX) / 2, 0, (b.minY + b.maxY) / 2);
    radius = Math.hypot(w, d, SHADOW_MAX_Y) / 2 + 50;
    let i = 0;
    for (const x of [b.minX, b.maxX]) for (const z of [b.minY, b.maxY]) for (const y of [SHADOW_MIN_Y, SHADOW_MAX_Y]) (corners[i++] as THREE.Vector3).set(x, y, z);
    const size = Math.max(w, d);
    const mapSize = size < 120 ? 1024 : 2048;
    if (key.shadow.mapSize.x !== mapSize) {
      key.shadow.mapSize.set(mapSize, mapSize);
      key.shadow.map?.dispose();
      key.shadow.map = null;
    }
    // Fog fades the ground well beyond the venue, never the venue itself.
    fog.near = size * 1.6 + 150;
    fog.far = size * 5 + 600;
  }

  const l: Lighting = {
    group,
    get night() {
      return night;
    },
    attach(scene, bounds) {
      attachedScene = scene;
      setBounds(bounds);
      scene.background = sky;
      scene.fog = fog;
      apply(Number.isFinite(lastMinutes) ? lastMinutes : 12 * 60);
    },
    setTimeOfDay(minutes) {
      if (minutes === lastMinutes) return;
      lastMinutes = minutes;
      apply(minutes);
    },
    dispose() {
      if (attachedScene) {
        if (attachedScene.background === sky) attachedScene.background = null;
        if (attachedScene.fog === fog) attachedScene.fog = null;
        attachedScene = null;
      }
      group.remove(hemi, lamps, key, key.target);
      key.dispose();
      hemi.dispose();
      lamps.dispose();
    },
  };
  apply(12 * 60);
  return l;
};
