/**
 * Orbit camera with presets for the 3D view (3D trial, D-079).
 *
 * Controls (three.js OrbitControls, with damping): left-drag rotates around a point on the ground,
 * right-drag, Shift/Ctrl+left-drag or a two-finger drag pans along the ground, the wheel or a pinch
 * zooms towards the cursor. Keyboard panning is off (the page has its own shortcuts). The camera
 * never goes below 85° from vertical, the orbit point stays near the venue, and the zoom range
 * follows the venue's size.
 *
 * The lens is a slightly long 40° (less wide-angle distortion at the edges, a more "filmed" look),
 * the overview a three-quarter view from the south-south-east, and damping is gentle, so drags
 * glide to a stop.
 *
 * Presets move smoothly (0.8 s ease-in-out on the orbit point and the spherical offset); any drag
 * or zoom cancels them. The maths is in view/cameraMath.ts. Without a real DOM element (tests),
 * the rig works without OrbitControls.
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BuildCameraRig, CameraPreset, CameraRig, VenueScene } from "./contracts.ts";
import {
  CLOSE_DISTANCE,
  CLOSE_POLAR,
  MAX_POLAR,
  OVERVIEW_AZIMUTH,
  OVERVIEW_POLAR,
  PRESET_SECONDS,
  TOP_POLAR,
  angleDelta,
  applyPose,
  boundsCentre,
  boundsSize,
  easeInOut,
  framePose,
  newPose,
  type Pose,
} from "./view/cameraMath.ts";

const FOV = 40;
const MIN_DISTANCE = 4;
const NEAR_MIN = 0.5;

interface Flight {
  t: number;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  from: THREE.Spherical;
  to: THREE.Spherical;
}

class OrbitRig implements CameraRig {
  readonly camera = new THREE.PerspectiveCamera(FOV, 1, NEAR_MIN, 5000);
  private readonly controls: OrbitControls | null;
  readonly target: THREE.Vector3;
  private readonly onChange: () => void;
  private bounds: VenueScene["bounds"] | null = null;
  private size = 100;
  private moved = false;
  private interacting = false;
  /** The preset to re-frame on resize while the user has not moved the camera. */
  private framing: "overview" | "top" | null = null;
  private flight: Flight | null = null;
  private readonly flightStore: Flight = {
    t: 0,
    fromTarget: new THREE.Vector3(),
    toTarget: new THREE.Vector3(),
    from: new THREE.Spherical(),
    to: new THREE.Spherical(),
  };
  private readonly pose: Pose = newPose();
  private readonly offset = new THREE.Vector3();
  private readonly lerpTarget = new THREE.Vector3();

  constructor(dom: HTMLElement, onChange: () => void) {
    this.onChange = onChange;
    const real = typeof HTMLElement !== "undefined" && dom instanceof HTMLElement;
    this.controls = real ? new OrbitControls(this.camera, dom) : null;
    this.target = this.controls ? this.controls.target : new THREE.Vector3();
    const c = this.controls;
    if (c) {
      c.enableDamping = true;
      c.dampingFactor = 0.075;
      c.screenSpacePanning = false;
      c.zoomToCursor = true;
      c.zoomSpeed = 1.1;
      c.rotateSpeed = 0.7;
      c.minPolarAngle = 0;
      c.maxPolarAngle = MAX_POLAR;
      c.minDistance = MIN_DISTANCE;
      c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
      c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
      c.addEventListener("start", this.onStart);
      c.addEventListener("end", this.onEnd);
      c.addEventListener("change", this.onControlsChange);
    }
    applyPose(this.camera, this.target, 100, OVERVIEW_POLAR, OVERVIEW_AZIMUTH);
  }

  get userMoved(): boolean {
    return this.moved;
  }

  fit(b: VenueScene["bounds"]): void {
    this.bounds = b;
    this.size = boundsSize(b);
    this.flight = null;
    this.moved = false;
    this.framing = "overview";
    const c = this.controls;
    framePose(b, OVERVIEW_POLAR, FOV, this.camera.aspect, this.pose, OVERVIEW_AZIMUTH);
    if (c) {
      const top = framePose(b, TOP_POLAR, FOV, this.camera.aspect, newPose()).radius;
      c.maxDistance = Math.max(this.pose.radius, top) * 2.2;
      c.minDistance = MIN_DISTANCE;
      // The orbit point stays within the venue's circle plus a margin.
      boundsCentre(b, c.cursor);
      c.maxTargetRadius = Math.hypot(b.maxX - b.minX, b.maxY - b.minY) / 2 + Math.max(20, this.size * 0.15);
    }
    this.jumpTo(this.pose);
  }

  goTo(preset: CameraPreset, focus?: { x: number; y: number }): void {
    const b = this.bounds;
    if (!b) return;
    const aspect = this.camera.aspect;
    let polar: number;
    if (preset === "top") {
      framePose(b, TOP_POLAR, FOV, aspect, this.pose);
      polar = TOP_POLAR;
      this.framing = "top";
    } else if (preset === "worstQueue" && focus) {
      this.pose.target.set(focus.x, 0, focus.y);
      this.pose.radius = this.clampDistance(CLOSE_DISTANCE);
      this.pose.polar = polar = CLOSE_POLAR;
      // Keep the current heading so the view does not spin around.
      this.pose.azimuth = this.currentSpherical(this.flightStore.from).theta;
      this.framing = null;
    } else {
      framePose(b, OVERVIEW_POLAR, FOV, aspect, this.pose, OVERVIEW_AZIMUTH);
      polar = OVERVIEW_POLAR;
      this.framing = "overview";
    }
    this.pose.polar = polar;
    this.pose.radius = this.clampDistance(this.pose.radius);
    this.settleControls();
    const f = this.flightStore;
    f.t = 0;
    f.fromTarget.copy(this.target);
    this.currentSpherical(f.from);
    f.toTarget.copy(this.pose.target);
    f.to.set(this.pose.radius, this.pose.polar, f.from.theta + angleDelta(f.from.theta, this.pose.azimuth));
    this.flight = f;
    this.onChange();
  }

  setAspect(width: number, height: number): void {
    if (width < 1 || height < 1) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    // Keep the venue framed while the user has not taken over.
    if (this.bounds && !this.moved && !this.flight && this.framing) {
      const top = this.framing === "top";
      framePose(this.bounds, top ? TOP_POLAR : OVERVIEW_POLAR, FOV, this.camera.aspect, this.pose, top ? 0 : OVERVIEW_AZIMUTH);
      this.jumpTo(this.pose);
    }
  }

  tick(dt: number): boolean {
    const f = this.flight;
    if (f) {
      f.t += Math.max(0, dt);
      const done = f.t >= PRESET_SECONDS;
      const k = done ? 1 : easeInOut(f.t / PRESET_SECONDS);
      this.lerpTarget.lerpVectors(f.fromTarget, f.toTarget, k);
      this.target.copy(this.lerpTarget);
      const r = f.from.radius + (f.to.radius - f.from.radius) * k;
      const phi = f.from.phi + (f.to.phi - f.from.phi) * k;
      const theta = f.from.theta + (f.to.theta - f.from.theta) * k;
      applyPose(this.camera, this.target, r, phi, theta);
      if (done) {
        this.flight = null;
        this.controls?.update();
      }
      this.updateClipping();
      return true;
    }
    const moving = this.controls ? this.controls.update() : false;
    if (moving) this.updateClipping();
    return moving;
  }

  dispose(): void {
    const c = this.controls;
    if (!c) return;
    c.removeEventListener("start", this.onStart);
    c.removeEventListener("end", this.onEnd);
    c.removeEventListener("change", this.onControlsChange);
    c.dispose();
  }

  // ---------------------------------------------------------------------------------------------

  private readonly onStart = (): void => {
    this.interacting = true;
  };

  private readonly onEnd = (): void => {
    this.interacting = false;
  };

  private readonly onControlsChange = (): void => {
    if (this.interacting) {
      this.moved = true;
      this.flight = null;
      this.framing = null;
    }
    this.onChange();
  };

  /** Places the camera at once (no flight), and syncs the controls. */
  private jumpTo(p: Pose): void {
    this.settleControls();
    this.target.copy(p.target);
    applyPose(this.camera, this.target, this.clampDistance(p.radius), p.polar, p.azimuth);
    this.controls?.update();
    this.updateClipping();
    this.onChange();
  }

  /** Drops any damping still in flight, so it cannot nudge a preset or a fit afterwards. */
  private settleControls(): void {
    const c = this.controls;
    if (!c) return;
    c.enableDamping = false;
    c.update();
    c.enableDamping = true;
  }

  private currentSpherical(out: THREE.Spherical): THREE.Spherical {
    this.offset.subVectors(this.camera.position, this.target);
    return out.setFromVector3(this.offset);
  }

  private clampDistance(d: number): number {
    const c = this.controls;
    return c ? Math.max(c.minDistance, Math.min(c.maxDistance, d)) : d;
  }

  /**
   * Near and far planes follow the camera's distance: a near plane far from the camera keeps the
   * depth buffer precise on large maps (thin overlays on the ground), a close one keeps close views.
   */
  private updateClipping(): void {
    const dist = this.camera.position.distanceTo(this.target);
    const near = Math.max(NEAR_MIN, Math.min(20, dist * 0.015));
    const far = Math.max(this.size * 6 + 600, dist * 4);
    const cam = this.camera;
    if (Math.abs(cam.near - near) > near * 0.02 || Math.abs(cam.far - far) > far * 0.02) {
      cam.near = near;
      cam.far = far;
      cam.updateProjectionMatrix();
    }
  }
}

export const buildCameraRig: BuildCameraRig = (dom, onChange) => new OrbitRig(dom, onChange);
