/**
 * Sun, sky and night lighting for the 3D view (D-079; image-quality pass).
 *
 * One directional key light casts the shadows: it follows the sun by day and the moon by night
 * (it swaps over at a sun elevation of -3°, where both are dark, so there is no visible jump). A
 * hemisphere light is the sky/ground fill, and a second, warm hemisphere light stands in for the
 * street lamps after dusk. The lights are never toggled on and off (that changes the shader
 * programs); only their intensities and colours change.
 *
 * The sky is a gradient dome (view/skyDome.ts) with the sun, its glow, the moon and stars; the fog
 * has the horizon's colour so the ground fades into the sky. The same sky, rendered into a small
 * PMREM environment map, gives every standard material soft image-based light; it is rebuilt only
 * when the time of day moves by more than ENV_REBUILD_MINUTES (`updateEnvironment`, called by the
 * shell before a frame). `setTimeOfDay` allocates nothing.
 *
 * The flow look (`setFlow`, D-083 R8; the shell then holds the clock at night) deepens the night
 * sky towards the landing page's near-black blue and makes the moon a cooler, slightly stronger
 * key light, so people and cars read clearly against the dark ground.
 */
import * as THREE from "three";
import type { BuildLighting, Lighting, Theme3D, VenueScene } from "./contracts.ts";
import { newSkyUniforms, skyGeometry, skyMaterial, skyMesh } from "./view/skyDome.ts";
import { lightLevels, newLightLevels, newRgb, newSunPosition, skyColor, smoothstep, solarPosition, zenithColor } from "./view/sun.ts";

/** The moon's direction at night (a fixed point in the south-west, 38° up: side light for the overview). */
const MOON_ELEVATION = 38 * (Math.PI / 180);
const MOON_AZIMUTH = 215 * (Math.PI / 180);
const MOON_DIR = new THREE.Vector3(Math.cos(MOON_ELEVATION) * Math.sin(MOON_AZIMUTH), Math.sin(MOON_ELEVATION), -Math.cos(MOON_ELEVATION) * Math.cos(MOON_AZIMUTH));
/** Height range of things that cast shadows (metres), for the shadow camera. */
const SHADOW_MIN_Y = -1;
const SHADOW_MAX_Y = 25;
const SHADOW_PAD = 2;
/** The environment map follows the clock in steps of this many minutes. */
export const ENV_REBUILD_MINUTES = 10;
/** Lowest elevation of the key light (sine of 18°), see apply(). */
const KEY_MIN_SIN = Math.sin(18 * (Math.PI / 180));
/** Linear sky radiance scale (the dome's colours are sRGB keyframes). */
const SKY_RADIANCE = 1.0;

/** Shadow quality: the shadow map size for a large venue (smaller venues use half) and the PCF blur radius in texels. */
export interface ShadowQuality {
  mapSize: number;
  radius: number;
}

/** The lighting with the extras the shell uses (exposure, environment map, shadow quality). */
export interface SkyLighting extends Lighting {
  /** Tone-mapping exposure for the current time of day. */
  readonly exposure: number;
  setShadowQuality(q: ShadowQuality): void;
  /** The camera's distance to its orbit point: the fog starts beyond the venue as seen from there. */
  setViewDistance(metres: number): void;
  /** Rebuilds the environment map if the time of day moved enough; true when it did. */
  updateEnvironment(renderer: THREE.WebGLRenderer): boolean;
  /** The flow look: a deeper night sky and a cool key light. */
  setFlow(flow: boolean): void;
}

/** Flow look: sky, fog and key light (sRGB hex) and the key's intensity. */
const FLOW_HORIZON = 0x0a1124;
const FLOW_ZENITH = 0x03050c;
const FLOW_KEY = 0xb4d8ff;
const FLOW_KEY_INTENSITY = 1.05;
const FLOW_HEMI = 0x3a5a8c;

export const buildLighting = (theme: Theme3D): SkyLighting => {
  const group = new THREE.Group();
  group.name = "lighting";

  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
  const lamps = new THREE.HemisphereLight(0xffd6a6, 0x3a3634, 0);
  const key = new THREE.DirectionalLight(0xffffff, 1);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.04;
  key.shadow.radius = 2.5;

  const uniforms = newSkyUniforms();
  const geometry = skyGeometry();
  const viewMaterial = skyMaterial(uniforms, false);
  const envMaterial = skyMaterial(uniforms, true);
  const sky = skyMesh(geometry, viewMaterial);
  const envScene = new THREE.Scene();
  envScene.add(skyMesh(geometry, envMaterial));
  group.add(sky, hemi, lamps, key, key.target);

  const background = new THREE.Color();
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
  const glowLow = new THREE.Color(1.0, 0.5, 0.22);
  const glowHigh = new THREE.Color(1.0, 0.88, 0.72);
  let radius = 200;
  let venueSize = 200;
  let viewDistance = 300;
  let shadowQuality: ShadowQuality = { mapSize: 2048, radius: 2.5 };
  let attachedScene: THREE.Scene | null = null;
  let lastMinutes = Number.NaN;
  let night = 0;
  let exposure = 1;
  let envIntensity = 0.6;
  let pmrem: THREE.PMREMGenerator | null = null;
  let envTarget: THREE.WebGLRenderTarget | null = null;
  let envMinutes = Number.NaN;
  let currentMinutes = 12 * 60;
  let flow = false;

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
    // About one shadow-map texel (times the blur) of normal offset: no acne on the flat ground or box walls.
    const texel = Math.max(cam.right - cam.left, cam.top - cam.bottom) / key.shadow.mapSize.x;
    key.shadow.normalBias = Math.max(0.02, texel * (1 + 0.15 * key.shadow.radius));
  }

  function apply(minutes: number): void {
    currentMinutes = minutes;
    solarPosition(minutes, sun);
    lightLevels(sun.elevation, theme.dark, levels);

    // Sky dome and fog.
    skyColor(sun.elevation, theme.dark, rgb);
    background.setRGB(rgb.r, rgb.g, rgb.b, THREE.SRGBColorSpace);
    uniforms.uHorizon.value.copy(background).multiplyScalar(SKY_RADIANCE);
    fog.color.copy(uniforms.uHorizon.value);
    zenithColor(sun.elevation, theme.dark, rgb);
    uniforms.uZenith.value.setRGB(rgb.r, rgb.g, rgb.b, THREE.SRGBColorSpace).multiplyScalar(SKY_RADIANCE);
    uniforms.uGround.value.setRGB(levels.hemiGround.r, levels.hemiGround.g, levels.hemiGround.b, THREE.SRGBColorSpace).multiplyScalar(0.5);
    uniforms.uSunDir.value.set(sun.x, sun.y, sun.z);
    const low = 1 - smoothstep(0, 25, sun.elevation);
    uniforms.uGlowColor.value.copy(glowHigh).lerp(glowLow, low);
    uniforms.uGlow.value = levels.sunGlow;
    uniforms.uSunColor.value.setRGB(levels.key.r, levels.key.g, levels.key.b, THREE.SRGBColorSpace).multiplyScalar(16 * smoothstep(-2, 2, sun.elevation));
    uniforms.uMoonDir.value.copy(MOON_DIR);
    uniforms.uStars.value = smoothstep(0.35, 1, levels.night);

    if (levels.keyIsSun) {
      // The light stays at least KEY_MIN_ELEVATION up: a low sun still lights the ground warmly
      // (a grazing key leaves it to the fill alone, which looked flat), and shadows stay long but readable.
      const horiz = Math.hypot(sun.x, sun.z) || 1;
      const y = Math.max(KEY_MIN_SIN, sun.y);
      const k = Math.sqrt(1 - y * y) / horiz;
      dir.set(sun.x * k, y, sun.z * k);
    }
    else dir.copy(MOON_DIR);
    key.intensity = levels.keyIntensity;
    key.color.setRGB(levels.key.r, levels.key.g, levels.key.b, THREE.SRGBColorSpace);
    hemi.intensity = levels.hemiIntensity;
    hemi.color.setRGB(levels.hemiSky.r, levels.hemiSky.g, levels.hemiSky.b, THREE.SRGBColorSpace);
    hemi.groundColor.setRGB(levels.hemiGround.r, levels.hemiGround.g, levels.hemiGround.b, THREE.SRGBColorSpace);
    lamps.intensity = levels.lampIntensity;
    if (flow) {
      background.setHex(FLOW_HORIZON, THREE.SRGBColorSpace);
      uniforms.uHorizon.value.copy(background).multiplyScalar(SKY_RADIANCE);
      fog.color.copy(background);
      uniforms.uZenith.value.setHex(FLOW_ZENITH, THREE.SRGBColorSpace).multiplyScalar(SKY_RADIANCE);
      key.color.setHex(FLOW_KEY, THREE.SRGBColorSpace);
      key.intensity = Math.max(key.intensity, FLOW_KEY_INTENSITY * levels.night);
      hemi.color.setHex(FLOW_HEMI, THREE.SRGBColorSpace);
    }
    night = levels.night;
    exposure = levels.exposure;
    envIntensity = levels.envIntensity;
    if (attachedScene) attachedScene.environmentIntensity = envIntensity;
    placeKey();
  }

  function applyShadowSize(): void {
    const mapSize = venueSize < 120 ? Math.max(512, shadowQuality.mapSize / 2) : shadowQuality.mapSize;
    key.shadow.radius = shadowQuality.radius;
    if (key.shadow.mapSize.x !== mapSize) {
      key.shadow.mapSize.set(mapSize, mapSize);
      key.shadow.map?.dispose();
      key.shadow.map = null;
    }
  }

  function setBounds(b: VenueScene["bounds"]): void {
    const w = Math.max(1, b.maxX - b.minX);
    const d = Math.max(1, b.maxY - b.minY);
    centre.set((b.minX + b.maxX) / 2, 0, (b.minY + b.maxY) / 2);
    radius = Math.hypot(w, d, SHADOW_MAX_Y) / 2 + 50;
    let i = 0;
    for (const x of [b.minX, b.maxX]) for (const z of [b.minY, b.maxY]) for (const y of [SHADOW_MIN_Y, SHADOW_MAX_Y]) (corners[i++] as THREE.Vector3).set(x, y, z);
    venueSize = Math.max(w, d);
    applyShadowSize();
    applyFog();
  }

  /**
   * Fog fades the ground well beyond the venue into the horizon colour, never the venue itself:
   * it starts past the far side of the venue as seen from the camera (THREE.Fog works on depth).
   */
  function applyFog(): void {
    fog.near = viewDistance + venueSize * 0.9 + 80;
    fog.far = fog.near + venueSize * 2.2 + 350;
  }

  const l: SkyLighting = {
    group,
    get night() {
      return night;
    },
    get exposure() {
      return exposure;
    },
    attach(scene, bounds) {
      attachedScene = scene;
      setBounds(bounds);
      scene.background = background;
      scene.fog = fog;
      if (envTarget) scene.environment = envTarget.texture;
      apply(Number.isFinite(lastMinutes) ? lastMinutes : 12 * 60);
    },
    setTimeOfDay(minutes) {
      if (minutes === lastMinutes) return;
      lastMinutes = minutes;
      apply(minutes);
    },
    setViewDistance(metres) {
      if (Math.abs(metres - viewDistance) < viewDistance * 0.02) return;
      viewDistance = Math.max(0, metres);
      applyFog();
    },
    setFlow(f) {
      if (f === flow) return;
      flow = f;
      envMinutes = Number.NaN; // rebuild the environment map with the new sky
      apply(currentMinutes);
    },
    setShadowQuality(sq) {
      shadowQuality = { ...sq };
      applyShadowSize();
      placeKey();
    },
    updateEnvironment(renderer) {
      if (!attachedScene) return false;
      const d = Math.abs(currentMinutes - envMinutes);
      if (envTarget && Math.min(d, 1440 - d) < ENV_REBUILD_MINUTES) return false;
      pmrem ??= new THREE.PMREMGenerator(renderer);
      const old = envTarget;
      envTarget = pmrem.fromScene(envScene, 0.02, 0.1, 100);
      old?.dispose();
      envMinutes = currentMinutes;
      attachedScene.environment = envTarget.texture;
      attachedScene.environmentIntensity = envIntensity;
      return true;
    },
    dispose() {
      if (attachedScene) {
        if (attachedScene.background === background) attachedScene.background = null;
        if (attachedScene.fog === fog) attachedScene.fog = null;
        if (envTarget && attachedScene.environment === envTarget.texture) attachedScene.environment = null;
        attachedScene = null;
      }
      group.remove(sky, hemi, lamps, key, key.target);
      key.dispose();
      hemi.dispose();
      lamps.dispose();
      geometry.dispose();
      viewMaterial.dispose();
      envMaterial.dispose();
      envTarget?.dispose();
      envTarget = null;
      pmrem?.dispose();
      pmrem = null;
    },
  };
  apply(12 * 60);
  return l;
};

// The extended lighting still satisfies the part contract.
const _contract: BuildLighting = buildLighting;
void _contract;
