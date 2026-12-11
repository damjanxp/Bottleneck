/**
 * three.js view of a venue and its crowd (3D trial, D-079). Same public API as the 2D
 * VenueRenderer (render/VenueRenderer.ts), so the simulation view can switch between them.
 *
 * This file owns the WebGL renderer, the scene, the render loop (on demand: continuously while
 * playing or while the camera moves), resizing, clicks on lanes, the density overlay and the map
 * image on the ground. The scene's content comes from the parts in contracts.ts:
 * venueScene.ts (the map), crowd.ts (people and cars), cameraRig.ts and lighting.ts. Frames are
 * drawn through post/pipeline.ts (ambient occlusion, bloom, tone mapping; adaptive quality).
 */

import * as THREE from "three";
import { DARK_THEME } from "../ui/theme.ts";
import type { BarrierLaneLive, LaneLayout, LaneLive, VehicleLayout } from "@bottleneck/engine";
import type { Point, Venue } from "@bottleneck/schema";
import type { DensityFrame, FrameStats } from "../render/VenueRenderer.ts";
import { HEATMAP_MAX, heatColor } from "../render/palette.ts";
import { EXTRAPOLATE_BELOW_SPEED, extrapolationSeconds } from "../sim/extrapolate.ts";
import { RollingSamples } from "../sim/rolling.ts";
import type { Snapshot } from "../sim/SimController.ts";
import { buildCameraRig } from "./cameraRig.ts";
import { FLOOR_Y, type CameraPreset, type CameraRig, type CrowdLayer, type Theme3D, type VenueScene } from "./contracts.ts";
import { buildCrowdLayer } from "./crowd.ts";
import { buildLighting, type SkyLighting } from "./lighting.ts";
import { PostPipeline, TONE_MAPPING } from "./post/pipeline.ts";
import { buildVenueScene } from "./venueScene.ts";

const CLICK_SLOP_PX = 5;
const MIN_PERSON_PX = 4;
const WORLD_THEME: Theme3D = { dark: false };
const MIN_CAR_PX = 10;
/** Height of overlays above the ground, to avoid z-fighting (metres). */
const OVERLAY_Y = 0.03;

/** "20:00" → minutes after midnight. */
export function clockMinutes(referenceClock: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(referenceClock);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 12 * 60;
}

export class Venue3DRenderer {
  private readonly host: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly theme: Theme3D;
  private readonly rig: CameraRig;
  private readonly lighting: SkyLighting;
  /** Post-processing and the quality level (dev: `__bottleneck3d.post.setQuality("low", true)`). */
  readonly post: PostPipeline;
  private readonly crowd: CrowdLayer;
  private venueScene: VenueScene | null = null;
  private lanes: LaneLayout[] = [];
  private laneStates: readonly LaneLive[] = [];
  private snapshot: Snapshot | null = null;
  private referenceMinutes = 12 * 60;
  private playing = false;
  private speed = 1;
  private dirty = true;
  private rafId = 0;
  private lastFrameAt = 0;
  private lastTickAt = 0;
  /** Time of the previous frame while animating continuously (0 otherwise), for the quality monitor. */
  private lastAnimatedAt = 0;
  private destroyed = false;
  private readonly frameIntervals = new RollingSamples(300);
  private readonly renderTimes = new RollingSamples(300);
  private readonly resizeObserver: ResizeObserver;
  private heat: { mesh: THREE.Mesh; canvas: HTMLCanvasElement; texture: THREE.CanvasTexture } | null = null;
  private mapImage: THREE.Mesh | null = null;
  private pressStart: { x: number; y: number } | null = null;
  onLaneClick: ((laneId: number) => void) | null = null;

  private constructor(host: HTMLElement, renderer: THREE.WebGLRenderer, dark: boolean) {
    this.host = host;
    this.renderer = renderer;
    this.theme = { dark };
    this.rig = buildCameraRig(renderer.domElement, () => this.markDirty());
    this.lighting = buildLighting(this.theme);
    // The world keeps its daylight colours in a dark page; only the sky and light follow the theme (and the clock).
    this.crowd = buildCrowdLayer(WORLD_THEME);
    this.crowd.group.position.y = FLOOR_Y;
    this.scene.add(this.lighting.group, this.crowd.group);
    this.post = new PostPipeline(renderer, this.scene, this.rig.camera);
    this.post.onQualityChange = () => {
      this.applyQuality();
      this.handleResize();
    };
    this.applyQuality();
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
  }

  static async create(host: HTMLElement): Promise<Venue3DRenderer> {
    const canvas = document.createElement("canvas");
    canvas.className = "block h-full w-full touch-none select-none";
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1)); // the post pipeline caps it per quality level
    renderer.shadowMap.enabled = true;
    // PCF with a blur radius (light.shadow.radius) gives soft edges; PCFSoftShadowMap is gone in three r18x.
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Neutral keeps the lane and state colours true (ACES shifts saturated reds and greens).
    renderer.toneMapping = TONE_MAPPING;
    host.appendChild(canvas);
    const dark = DARK_THEME; // redesign 2 is dark only (D-082)
    const r = new Venue3DRenderer(host, renderer, dark);
    r.setup();
    return r;
  }

  private setup(): void {
    const c = this.renderer.domElement;
    c.addEventListener("pointerdown", this.onPointerDown);
    c.addEventListener("pointerup", this.onPointerUp);
    this.resizeObserver.observe(this.host);
    this.handleResize();
    this.requestFrame();
  }

  // ---------------------------------------------------------------------------------------------
  // The same API as the 2D renderer
  // ---------------------------------------------------------------------------------------------

  setVenue(venue: Venue, lanes: LaneLayout[], vehicleLayout: VehicleLayout | null = null): void {
    if (import.meta.env.DEV) (window as unknown as { __bottleneck3d?: unknown }).__bottleneck3d = this;
    this.lanes = lanes;
    if (this.venueScene) {
      this.scene.remove(this.venueScene.group);
      this.venueScene.dispose();
    }
    const vs = buildVenueScene({ venue, lanes, vehicleLayout, theme: WORLD_THEME });
    this.venueScene = vs;
    this.scene.add(vs.group);
    vs.setLaneStates(this.laneStates);
    this.crowd.setCarLength(vehicleLayout?.carLength ?? 4.5);
    this.crowd.setLanes(lanes);
    this.lighting.attach(this.scene, vs.bounds);
    this.rig.fit(vs.bounds);
    this.updateTimeOfDay();
    this.markDirty();
  }

  /** The scenario's reference clock ("20:00" at scenario time 0), for the time of day. */
  setReferenceClock(referenceClock: string): void {
    this.referenceMinutes = clockMinutes(referenceClock);
    this.updateTimeOfDay();
    this.markDirty();
  }

  setLaneStates(states: LaneLive[]): void {
    this.laneStates = states;
    this.venueScene?.setLaneStates(states);
    this.markDirty();
  }

  setBarrierStates(states: readonly BarrierLaneLive[]): void {
    this.venueScene?.setBarrierStates(states);
    this.markDirty();
  }

  setSelectedLane(laneId: number | null): void {
    this.venueScene?.setSelectedLane(laneId);
    this.markDirty();
  }

  setSnapshot(snapshot: Snapshot | null): void {
    this.snapshot = snapshot;
    this.updateTimeOfDay();
    this.markDirty();
  }

  setPlayback(playing: boolean, speed: number): void {
    this.playing = playing;
    this.speed = speed;
    this.markDirty();
  }

  /** Density on the ground, as a coloured overlay. */
  setDensity(frame: DensityFrame | null): void {
    if (!frame) {
      if (this.heat) this.heat.mesh.visible = false;
      this.markDirty();
      return;
    }
    if (!this.heat || this.heat.canvas.width !== frame.cols || this.heat.canvas.height !== frame.rows) {
      this.disposeHeat();
      const canvas = document.createElement("canvas");
      canvas.width = frame.cols;
      canvas.height = frame.rows;
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.magFilter = THREE.LinearFilter;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }));
      mesh.rotation.x = -Math.PI / 2;
      mesh.renderOrder = 2;
      this.scene.add(mesh);
      this.heat = { mesh, canvas, texture };
    }
    const h = this.heat;
    const w = frame.cols * frame.cellSize;
    const d = frame.rows * frame.cellSize;
    h.mesh.scale.set(w, d, 1);
    h.mesh.position.set(frame.originX + w / 2, OVERLAY_Y * 4, frame.originY + d / 2);
    h.mesh.visible = true;
    const ctx = h.canvas.getContext("2d");
    if (ctx) {
      const img = ctx.createImageData(frame.cols, frame.rows);
      for (let k = 0; k < frame.cols * frame.rows; k++) heatColor(frame.data[k] as number, img.data, k * 4);
      ctx.putImageData(img, 0, 0);
      h.texture.needsUpdate = true;
    }
    this.markDirty();
  }

  get heatmapMax(): number {
    return HEATMAP_MAX;
  }

  fit(): void {
    if (this.venueScene) this.rig.fit(this.venueScene.bounds);
    this.markDirty();
  }

  /** Camera presets; "worstQueue" looks at the lane with the longest queue right now. */
  goTo(preset: CameraPreset): void {
    let focus: { x: number; y: number } | undefined;
    if (preset === "worstQueue") {
      let best: LaneLive | null = null;
      for (const s of this.laneStates) if (!best || s.queueLength > best.queueLength) best = s;
      const lane = best ? this.lanes.find((l) => l.laneId === best.laneId) : undefined;
      focus = lane ? { x: (lane.queueHead.x + lane.queueTail.x) / 2, y: (lane.queueHead.y + lane.queueTail.y) / 2 } : undefined;
    }
    this.rig.goTo(preset, focus);
    this.markDirty();
  }

  frameStats(): FrameStats {
    return {
      frameIntervalP50: this.frameIntervals.percentile(0.5),
      frameIntervalP95: this.frameIntervals.percentile(0.95),
      renderP50: this.renderTimes.percentile(0.5),
      renderP95: this.renderTimes.percentile(0.95),
    };
  }

  /** A calibrated map image on the ground, under the venue. */
  async setBackgroundImage(url: string | null, bg: { widthPx: number; heightPx: number; metresPerPixel: number; origin: Point } | null): Promise<void> {
    if (this.mapImage) {
      this.scene.remove(this.mapImage);
      this.mapImage.geometry.dispose();
      const m = this.mapImage.material as THREE.MeshBasicMaterial;
      m.map?.dispose();
      m.dispose();
      this.mapImage = null;
    }
    if (url && bg) {
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
      } catch {
        this.markDirty();
        return;
      }
      if (this.destroyed) return;
      const texture = new THREE.Texture(img);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      const w = bg.widthPx * bg.metresPerPixel;
      const d = bg.heightPx * bg.metresPerPixel;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: texture, transparent: true, opacity: this.theme.dark ? 0.6 : 0.9, depthWrite: false }));
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(bg.origin.x + w / 2, -OVERLAY_Y, bg.origin.y + d / 2);
      mesh.renderOrder = -1;
      this.scene.add(mesh);
      this.mapImage = mesh;
    }
    this.markDirty();
  }

  markDirty(): void {
    this.dirty = true;
    this.requestFrame();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    const c = this.renderer.domElement;
    c.removeEventListener("pointerdown", this.onPointerDown);
    c.removeEventListener("pointerup", this.onPointerUp);
    this.venueScene?.dispose();
    this.crowd.dispose();
    this.lighting.dispose();
    this.post.dispose();
    this.rig.dispose();
    this.disposeHeat();
    void this.setBackgroundImage(null, null);
    this.renderer.dispose();
    c.remove();
  }

  // ---------------------------------------------------------------------------------------------
  // Loop
  // ---------------------------------------------------------------------------------------------

  private updateTimeOfDay(): void {
    const t = this.snapshot?.time ?? 0;
    this.lighting.setTimeOfDay((((this.referenceMinutes + t / 60) % 1440) + 1440) % 1440);
    this.venueScene?.setNight(this.lighting.night);
    this.renderer.toneMappingExposure = this.lighting.exposure;
    this.post.setNight(this.lighting.night);
  }

  /** Shadow map size and blur for the current quality level. */
  private applyQuality(): void {
    const s = this.post.qualitySettings;
    this.lighting.setShadowQuality({ mapSize: s.shadowMapSize, radius: s.shadowRadius });
    this.markDirty();
  }

  private requestFrame(): void {
    if (this.rafId !== 0 || this.destroyed) return;
    this.rafId = requestAnimationFrame(this.frame);
  }

  private readonly frame = (now: number): void => {
    this.rafId = 0;
    if (this.destroyed) return;
    const realDt = this.lastTickAt > 0 ? Math.min(0.1, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    const cameraMoving = this.rig.tick(realDt);
    const sceneMoving = this.venueScene?.tick(realDt) ?? false;
    const animating = this.playing || cameraMoving || sceneMoving;
    if (!this.dirty && !animating) {
      this.lastFrameAt = 0;
      this.lastTickAt = 0;
      this.lastAnimatedAt = 0;
      return;
    }
    if (animating && this.lastAnimatedAt > 0) this.post.recordFrameInterval(now - this.lastAnimatedAt, now);
    this.lastAnimatedAt = animating ? now : 0;
    if (this.playing && this.lastFrameAt > 0) this.frameIntervals.add(now - this.lastFrameAt);
    this.lastFrameAt = this.playing ? now : 0;
    const t0 = performance.now();
    const snap = this.snapshot;
    const dt = snap && this.speed < EXTRAPOLATE_BELOW_SPEED ? extrapolationSeconds((now - snap.receivedAt) / 1000, this.speed, this.playing) : 0;
    this.updateViewScale();
    this.crowd.update(snap, dt, this.playing ? realDt : 0);
    this.lighting.setViewDistance(this.rig.camera.position.distanceTo(this.rig.target));
    this.lighting.updateEnvironment(this.renderer);
    this.post.render();
    this.renderTimes.add(performance.now() - t0);
    this.dirty = false;
    if (animating) this.requestFrame();
  };

  /** People at least MIN_PERSON_PX wide on screen (0.5 m real), cars at least MIN_CAR_PX long. */
  private updateViewScale(): void {
    const cam = this.rig.camera;
    const target = this.rig.target;
    const dist = Math.max(1, cam.position.distanceTo(target));
    const h = this.renderer.domElement.clientHeight || 600;
    const pxPerMetre = h / (2 * dist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)));
    this.crowd.setViewScale(MIN_PERSON_PX / (0.5 * pxPerMetre), MIN_CAR_PX / (4.5 * pxPerMetre));
  }

  private handleResize(): void {
    const r = this.host.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    this.renderer.setSize(r.width, r.height, false);
    this.post.setSize(r.width, r.height);
    this.rig.setAspect(r.width, r.height);
    this.markDirty();
  }

  // ---------------------------------------------------------------------------------------------
  // Clicks on lanes (the camera rig handles dragging)
  // ---------------------------------------------------------------------------------------------

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.pressStart = { x: e.clientX, y: e.clientY };
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    const s = this.pressStart;
    this.pressStart = null;
    if (!s || Math.hypot(e.clientX - s.x, e.clientY - s.y) > CLICK_SLOP_PX || !this.venueScene) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.rig.camera);
    const lane = this.venueScene.pickLane(ray.ray);
    if (lane !== null) this.onLaneClick?.(lane);
  };

  private disposeHeat(): void {
    if (!this.heat) return;
    this.scene.remove(this.heat.mesh);
    this.heat.mesh.geometry.dispose();
    (this.heat.mesh.material as THREE.Material).dispose();
    this.heat.texture.dispose();
    this.heat = null;
  }
}
