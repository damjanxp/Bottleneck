/**
 * People and cars in the 3D view (3D trial, D-079): stylised low-poly figures and cars made in code,
 * drawn as a handful of instanced meshes (see crowd/). The colours and shapes mean the same as in
 * the 2D view (render/palette.ts):
 *
 * - walking: blue, legs and arms swing with speed (vertex shader);
 * - queuing: orange, standing still facing the way they came in, a square outline on the ground;
 * - in service: pink, a little larger and glowing, a diamond outline;
 * - inside: green, dissolving over 30 simulated seconds from arrival (insideFade);
 * - turned away: grey, a cross on the ground;
 * - cars: blue with head lights while moving; orange with brake lights when standing in traffic;
 *   bright yellow when parked; pink with a roof sign when diverted.
 *
 * Positions ease toward the snapshot in real time (smoothing.ts), so playback at ≥ 10×, where the
 * shell does not extrapolate and snapshots arrive ~20 per second, still moves smoothly.
 */

import * as THREE from "three";
import { AgentState, SnapshotField, VehicleSnapshotField } from "@bottleneck/engine";
import { CAR_STYLES, STATE_STYLES, carStyleIndex, styleIndex } from "../render/palette.ts";
import type { BuildCrowdLayer, CrowdLayer, Theme3D } from "./contracts.ts";
import { CAR_BASE_LENGTH, buildCarGeometry } from "./crowd/carGeometry.ts";
import { InstancedPool } from "./crowd/instancedPool.ts";
import { InsideTracker } from "./crowd/insideTracker.ts";
import { MARKER_Y, buildCrossMarker, buildDiamondMarker, buildSquareMarker } from "./crowd/markerGeometry.ts";
import { linear } from "./crowd/meshBuilder.ts";
import { buildPersonGeometry } from "./crowd/personGeometry.ts";
import { makeCarMaterials, makePersonMaterials } from "./crowd/shaders.ts";
import { HEADING_MIN_SPEED, HEADING_TAU, SMOOTH_TAU, SmoothedTracks, easeFactor, hash01 } from "./crowd/smoothing.ts";

/** Metres of walking per full walk cycle (two steps). */
const STRIDE = 1.5;
/** Fastest walk cycle shown (cycles per real second), so fast playback does not flicker. */
const MAX_CYCLES_PER_SECOND = 2.6;
/** Walking speed (m/s) at which the swing is full. */
const FULL_SWING_SPEED = 0.9;
/** Glow of people in service. */
const SERVICE_GLOW = 0.35;
/** Cars jump further between snapshots at fast playback than people do. */
const CAR_SNAP_DISTANCE = 15;
const TWO_PI = Math.PI * 2;

/** Mesh names (for tests and debugging). */
export const CROWD_MESH = {
  people: "crowd-people",
  queueMarkers: "crowd-marker-queuing",
  serviceMarkers: "crowd-marker-service",
  turnedAwayMarkers: "crowd-marker-turned-away",
  cars: "crowd-cars",
} as const;

export const buildCrowdLayer: BuildCrowdLayer = (theme: Theme3D) => new Crowd(theme);

class Crowd implements CrowdLayer {
  readonly group = new THREE.Group();
  private readonly personGeometry = buildPersonGeometry();
  private readonly carGeometry = buildCarGeometry();
  private readonly markerGeometries = [buildSquareMarker(), buildDiamondMarker(), buildCrossMarker()];
  private readonly personMat: ReturnType<typeof makePersonMaterials>;
  private readonly carMat = makeCarMaterials();
  private readonly markerMats: THREE.MeshBasicMaterial[];
  private readonly people: InstancedPool;
  private readonly markers: InstancedPool[];
  private readonly cars: InstancedPool;

  private readonly tracks = new SmoothedTracks();
  private readonly carTracks = new SmoothedTracks(CAR_SNAP_DISTANCE);
  private readonly inside = new InsideTracker();
  private phase = new Float32Array(0);
  private amp = new Float32Array(0);
  /** Per person: shirt shade, height factor, width factor (deterministic from the index). */
  private vary = new Float32Array(0);
  private agentCount = -1;
  private vehicleCount = -1;
  private carScale = 1;
  /** Enlargement for a far camera (people and cars at least a few pixels on screen), set by the renderer. */
  private viewScale = 1;
  private carViewScale = 1;

  /** Linear RGB per STATE_STYLES and CAR_STYLES entry. */
  private readonly stateRgb = STATE_STYLES.map((s) => linear(s.color));
  private readonly carRgb = CAR_STYLES.map((s) => linear(s.color));

  constructor(theme: Theme3D) {
    this.group.name = "crowd";
    this.personMat = makePersonMaterials(theme.dark);
    this.people = new InstancedPool(this.group, {
      name: CROWD_MESH.people,
      geometry: this.personGeometry,
      material: this.personMat.material,
      depthMaterial: this.personMat.depth,
      color: true,
      attributes: { aAnim: 4 },
      castShadow: true,
      receiveShadow: true,
    });
    const markerStyles = [STATE_STYLES[1], STATE_STYLES[2], STATE_STYLES[4]];
    this.markerMats = markerStyles.map(
      (s) => new THREE.MeshBasicMaterial({ color: s?.color ?? 0xffffff, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    );
    const names = [CROWD_MESH.queueMarkers, CROWD_MESH.serviceMarkers, CROWD_MESH.turnedAwayMarkers];
    this.markers = this.markerGeometries.map(
      (geometry, k) => new InstancedPool(this.group, { name: names[k] as string, geometry, material: this.markerMats[k] as THREE.Material, renderOrder: 1 }),
    );
    this.cars = new InstancedPool(this.group, {
      name: CROWD_MESH.cars,
      geometry: this.carGeometry,
      material: this.carMat.material,
      depthMaterial: this.carMat.depth,
      color: true,
      attributes: { aCar: 4 },
      castShadow: true,
      receiveShadow: true,
    });
  }

  setLanes(): void {
    // Facing the lane: added with the realistic people (D-080).
  }

  setViewScale(people: number, cars: number): void {
    this.viewScale = Math.max(1, people);
    this.carViewScale = Math.max(1, cars);
  }

  setCarLength(metres: number): void {
    this.carScale = metres > 0 ? metres / CAR_BASE_LENGTH : 1;
  }

  update(snapshot: Parameters<CrowdLayer["update"]>[0], dt: number, realDt: number): void {
    if (!snapshot) {
      this.people.commit(0);
      for (const m of this.markers) m.commit(0);
      this.cars.commit(0);
      return;
    }
    const k = easeFactor(realDt, SMOOTH_TAU);
    const kh = easeFactor(realDt, HEADING_TAU);
    this.updatePeople(snapshot, dt, realDt, k, kh);
    this.updateCars(snapshot, dt, k, kh);
  }

  private ensureAgents(n: number): void {
    if (n !== this.agentCount) {
      this.tracks.ensure(n);
      this.tracks.reset();
      this.agentCount = n;
    }
    if (this.vary.length < n * 3) {
      const cap = this.tracks.capacity;
      const old = this.vary.length / 3;
      const vary = new Float32Array(cap * 3);
      vary.set(this.vary);
      for (let i = old; i < cap; i++) {
        vary[3 * i] = 0.86 + 0.2 * hash01(i, 1);
        vary[3 * i + 1] = 0.92 + 0.16 * hash01(i, 2);
        vary[3 * i + 2] = 0.93 + 0.14 * hash01(i, 3);
      }
      this.vary = vary;
      const phase = new Float32Array(cap);
      phase.set(this.phase);
      for (let i = this.phase.length; i < cap; i++) phase[i] = hash01(i, 4) * TWO_PI;
      this.phase = phase;
      const amp = new Float32Array(cap);
      amp.set(this.amp);
      this.amp = amp;
    }
    this.people.ensure(n);
    for (const m of this.markers) m.ensure(n);
  }

  private updatePeople(snap: NonNullable<Parameters<CrowdLayer["update"]>[0]>, dt: number, realDt: number, k: number, kh: number): void {
    const n = snap.agentCount;
    this.ensureAgents(n);
    this.inside.track(snap);
    const b = snap.buffer;
    const oX = SnapshotField.X * n;
    const oY = SnapshotField.Y * n;
    const oVX = SnapshotField.VX * n;
    const oVY = SnapshotField.VY * n;
    const oS = SnapshotField.State * n;
    const t = this.tracks;
    const px = t.x;
    const py = t.y;
    const hxs = t.hx;
    const hys = t.hy;
    const seen = t.seen;
    const phase = this.phase;
    const amp = this.amp;
    const vary = this.vary;
    const mat = this.people.matrices;
    const col = this.people.colors;
    const anim = this.people.array("aAnim");
    const mk0 = this.markers[0] as InstancedPool;
    const mk1 = this.markers[1] as InstancedPool;
    const mk2 = this.markers[2] as InstancedPool;
    const mkMat = [mk0.matrices, mk1.matrices, mk2.matrices];
    const mkCount = [0, 0, 0];
    const maxPhaseStep = MAX_CYCLES_PER_SECOND * TWO_PI * realDt;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const state = b[oS + i] as number;
      const si = styleIndex(state);
      if (si < 0) {
        seen[i] = 0;
        continue;
      }
      let opacity = 1;
      if (state === AgentState.Inside) {
        opacity = this.inside.fade(i);
        if (opacity <= 0) {
          seen[i] = 0;
          continue;
        }
      }
      const vx = b[oVX + i] as number;
      const vy = b[oVY + i] as number;
      const wasSeen = seen[i] === 1;
      const moved = t.step(i, (b[oX + i] as number) + vx * dt, (b[oY + i] as number) + vy * dt, k);
      t.turn(i, vx, vy, kh, HEADING_MIN_SPEED, !wasSeen);

      // Walk cycle: standing states do not swing; the phase follows the distance drawn.
      const standing = state === AgentState.Queuing || state === AgentState.InService;
      const speed = Math.sqrt(vx * vx + vy * vy);
      const target = standing ? 0 : Math.min(1, speed / FULL_SWING_SPEED);
      const a = wasSeen ? (amp[i] as number) + (target - (amp[i] as number)) * kh : target;
      amp[i] = a;
      if (realDt > 0 && a > 0.01) {
        let ph = (phase[i] as number) + Math.min((moved / STRIDE) * TWO_PI, maxPhaseStep);
        if (ph > TWO_PI) ph -= TWO_PI * Math.floor(ph / TWO_PI);
        phase[i] = ph;
      }

      const style = STATE_STYLES[si] as (typeof STATE_STYLES)[number];
      const size = style.size * this.viewScale;
      const wxz = size * (vary[3 * i + 2] as number);
      const hy = size * (vary[3 * i + 1] as number);
      const s = hxs[i] as number;
      const c = hys[i] as number;
      const x = px[i] as number;
      const z = py[i] as number;
      const o = count * 16;
      mat[o] = c * wxz;
      mat[o + 1] = 0;
      mat[o + 2] = -s * wxz;
      mat[o + 3] = 0;
      mat[o + 4] = 0;
      mat[o + 5] = hy;
      mat[o + 6] = 0;
      mat[o + 7] = 0;
      mat[o + 8] = s * wxz;
      mat[o + 9] = 0;
      mat[o + 10] = c * wxz;
      mat[o + 11] = 0;
      mat[o + 12] = x;
      mat[o + 13] = 0;
      mat[o + 14] = z;
      mat[o + 15] = 1;
      const rgb = this.stateRgb[si] as readonly [number, number, number];
      const shade = vary[3 * i] as number;
      const oc = count * 3;
      col[oc] = rgb[0] * shade;
      col[oc + 1] = rgb[1] * shade;
      col[oc + 2] = rgb[2] * shade;
      const oa = count * 4;
      anim[oa] = phase[i] as number;
      anim[oa + 1] = a;
      anim[oa + 2] = opacity;
      anim[oa + 3] = state === AgentState.InService ? SERVICE_GLOW : 0;
      count++;

      const mi = si === 1 ? 0 : si === 2 ? 1 : si === 4 ? 2 : -1;
      if (mi >= 0) {
        const mm = mkMat[mi] as Float32Array;
        const mo = (mkCount[mi] as number) * 16;
        mm[mo] = c * size;
        mm[mo + 1] = 0;
        mm[mo + 2] = -s * size;
        mm[mo + 3] = 0;
        mm[mo + 4] = 0;
        mm[mo + 5] = 1;
        mm[mo + 6] = 0;
        mm[mo + 7] = 0;
        mm[mo + 8] = s * size;
        mm[mo + 9] = 0;
        mm[mo + 10] = c * size;
        mm[mo + 11] = 0;
        mm[mo + 12] = x;
        mm[mo + 13] = MARKER_Y;
        mm[mo + 14] = z;
        mm[mo + 15] = 1;
        mkCount[mi] = (mkCount[mi] as number) + 1;
      }
    }
    this.people.commit(count);
    mk0.commit(mkCount[0] as number);
    mk1.commit(mkCount[1] as number);
    mk2.commit(mkCount[2] as number);
  }

  private updateCars(snap: NonNullable<Parameters<CrowdLayer["update"]>[0]>, dt: number, k: number, kh: number): void {
    const n = snap.vehicleCount;
    if (n !== this.vehicleCount) {
      this.carTracks.ensure(n);
      this.carTracks.reset();
      this.vehicleCount = n;
    }
    this.cars.ensure(n);
    const b = snap.vehicles;
    const F = VehicleSnapshotField;
    const t = this.carTracks;
    const seen = t.seen;
    const mat = this.cars.matrices;
    const col = this.cars.colors;
    const flags = this.cars.array("aCar");
    const cv = this.carViewScale;
    const len = this.carScale * cv;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const vx = b[F.VX * n + i] as number;
      const vy = b[F.VY * n + i] as number;
      const si = carStyleIndex(b[F.State * n + i] as number, vx, vy);
      if (si < 0) {
        seen[i] = 0;
        continue;
      }
      const wasSeen = seen[i] === 1;
      t.step(i, (b[F.X * n + i] as number) + vx * dt, (b[F.Y * n + i] as number) + vy * dt, k);
      t.turn(i, b[F.HX * n + i] as number, b[F.HY * n + i] as number, kh, 0.01, !wasSeen);
      const s = t.hx[i] as number;
      const c = t.hy[i] as number;
      const o = count * 16;
      mat[o] = c * cv;
      mat[o + 1] = 0;
      mat[o + 2] = -s * cv;
      mat[o + 3] = 0;
      mat[o + 4] = 0;
      mat[o + 5] = cv;
      mat[o + 6] = 0;
      mat[o + 7] = 0;
      mat[o + 8] = s * len;
      mat[o + 9] = 0;
      mat[o + 10] = c * len;
      mat[o + 11] = 0;
      mat[o + 12] = t.x[i] as number;
      mat[o + 13] = 0;
      mat[o + 14] = t.y[i] as number;
      mat[o + 15] = 1;
      const rgb = this.carRgb[si] as readonly [number, number, number];
      const oc = count * 3;
      col[oc] = rgb[0];
      col[oc + 1] = rgb[1];
      col[oc + 2] = rgb[2];
      const of = count * 4;
      flags[of] = si === 0 || si === 3 ? 1 : 0; // head lights: while moving
      flags[of + 1] = si === 1 ? 1 : 0; // brake lights: standing in traffic
      flags[of + 2] = si === 3 ? 1 : 0; // roof sign: diverted
      flags[of + 3] = 0;
      count++;
    }
    this.cars.commit(count);
  }

  dispose(): void {
    this.people.dispose();
    for (const m of this.markers) m.dispose();
    this.cars.dispose();
    this.personGeometry.dispose();
    this.carGeometry.dispose();
    for (const g of this.markerGeometries) g.dispose();
    this.personMat.material.dispose();
    this.personMat.depth.dispose();
    this.carMat.material.dispose();
    this.carMat.depth.dispose();
    for (const m of this.markerMats) m.dispose();
  }
}
