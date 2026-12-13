/**
 * People and cars in the 3D view (D-079, D-080): detailed low-poly figures and cars made in code,
 * drawn as a handful of instanced meshes (see crowd/).
 *
 * People wear ordinary, varied clothes (personLook.ts) and walk with a real gait (shaders.ts);
 * their state shows as a marker on the ground under them, in the colours and shape language of the
 * 2D view (render/palette.ts):
 * - walking: a faint blue ring; they face where they go, turning smoothly;
 * - queuing: an orange ring; they stand (idle sway, glances, some on their phone) facing along
 *   their lane's queue toward the service point;
 * - in service: a pink double ring that pulses, and a pink glow with a rim highlight; they face
 *   the service point;
 * - inside: a green ring; dissolving over 30 simulated seconds from arrival (insideFade);
 * - turned away: a grey ring with a cross.
 * Cars come in four body types and real paint colours; their state shows as an outline on the
 * ground (blue moving, orange standing in traffic, yellow parked, pink diverted), head lights while
 * moving, brake lights while standing, and a roof sign when diverted. Wheels turn.
 *
 * Positions follow the snapshots smoothly at every playback speed (smoothing.ts); between snapshots
 * far apart (fast playback) along a curve that leaves and arrives along the direction of travel,
 * so cars round corners instead of cutting across them, and their heading follows the curve.
 *
 * Who people are (D-083 R8, the snapshot's Kind field) shows in the figure: children smaller,
 * older people with a stoop and a shorter step, reduced mobility with a cane or pushing a pram,
 * wheelchair users seated in a chair (wheelchairs and prams are one instanced mesh each). Bodies
 * face the engine's Heading field (people in a line face the service point; talking groups face
 * each other); older snapshots without it fall back to the velocity and the lane.
 *
 * Every model fits its engine body: a person no wider than their kind's radius, a car within the
 * layout's car length and the engine's 1.8 m width (carGeometry.ts fitToBody). The far-camera
 * enlargement (setViewScale) never lengthens a car, so queued cars never seem to touch.
 *
 * What people are doing (the engine's Activity and Pace fields, crowd/behaviour.ts) shows in their
 * pose: a phone in hand, looking around, waiting with weight shifts, waving or hugging, talking
 * with small gestures and nods; hurried people walk briskly and lean in, relaxed ones amble, some
 * with hands in their pockets. Poses cross-fade in ~0.3 s. Dev builds can force them:
 * `__bottleneck3d.crowd.forceBehaviour("demo")` or `({ activity: [1, 4], pace: 2 })`; `(null)` clears.
 */

import * as THREE from "three";
import type { LaneLayout } from "@bottleneck/engine";
import { Activity, AgentState, BehaviourField, Pace, PersonKind, SnapshotField, VehicleSnapshotField } from "@bottleneck/engine";
import { CAR_STYLES, STATE_STYLES, carStyleIndex, styleIndex } from "../render/palette.ts";
import { FLOOR_Y, type BuildCrowdLayer, type CrowdLayer, type Theme3D } from "./contracts.ts";
import { aidMaterial, buildPramGeometry, buildWheelchairGeometry } from "./crowd/aidGeometry.ts";
import { CAR_BASE_LENGTH, CAR_BODY_WIDTH, CAR_TYPES, buildCarGeometry } from "./crowd/carGeometry.ts";
import { carPaint, carTypeIndex } from "./crowd/carLook.ts";
import { linear } from "./crowd/geometryKit.ts";
import {
  BEH_STRIDE,
  BEH_TAU,
  BehWeight,
  type BehaviourPattern,
  type ForcedBehaviour,
  compilePattern,
  easeBehaviour,
  forcedActivity,
  forcedPace,
  hasBehaviourFields,
  paceAmplitude,
  paceCycle,
  seed2,
} from "./crowd/behaviour.ts";
import { InstancedPool } from "./crowd/instancedPool.ts";
import { InsideTracker } from "./crowd/insideTracker.ts";
import { LaneFacing } from "./crowd/laneFacing.ts";
import { LOOK_STRIDE, Look, writePersonLook } from "./crowd/personLook.ts";
import { PersonFigure, buildPersonGeometry } from "./crowd/personGeometry.ts";
import { MARKER_Y, buildCarOutline, buildCrossMarker, buildRingMarker, buildServiceMarker } from "./crowd/ringGeometry.ts";
import { type CrowdUniforms, makeCarMaterials, makeMarkerMaterial, makePersonMaterials } from "./crowd/shaders.ts";
import { HEADING_MIN_SPEED, HEADING_TAU, PERSON_TURN_TAU, SMOOTH_TAU, SmoothedTracks, SnapshotClock, easeFactor, hash01 } from "./crowd/smoothing.ts";
import { LAYER } from "./map/style.ts";

const TWO_PI = Math.PI * 2;
/** Fastest walk cycle shown (cycles per real second), so fast playback does not flicker. */
const MAX_CYCLES_PER_SECOND = 2.2;
/** Time constant for gait and idle blending (real seconds): smooth starts and stops. */
const GAIT_TAU = 0.25;
/** Queuing people walking faster than this (m/s) face where they walk rather than along the lane. */
const QUEUE_WALK_SPEED = 0.5;
/** Cars jump further between snapshots at fast playback than people do. */
const CAR_SNAP_DISTANCE = 15;
/**
 * The coarse people are drawn once the shell's people factor passes this, i.e. when a person is
 * narrower than ~9 pixels (the factor is MIN_PERSON_PX / the on-screen width of 0.5 m).
 */
const LOW_DETAIL_SCALE = 0.45;
/** Wheel radius used for turning the wheels (metres). */
const WHEEL_RADIUS = 0.33;
/** Marker opacity by person state (STATE_STYLES order: walking, queuing, in service, inside, turned away). */
const MARKER_ALPHA = [0.38, 0.95, 1, 0.7, 0.9] as const;
/** Car outline opacity by CAR_STYLES order (moving, standing, parked, diverted). */
const CAR_OUTLINE_ALPHA = [0.4, 0.9, 0.95, 0.95] as const;
/** Glow of the person in service (pulsing a little). */
const SERVICE_GLOW = 0.45;
/** Engine body radius by PersonKind (run.ts KIND_RADIUS: adult, child, older, reduced mobility, wheelchair), metres. */
export const KIND_RADIUS = [0.25, 0.18, 0.25, 0.3, 0.4] as const;
/**
 * Half the width of the person model at scale 1 (shoulders 1): the arms' outer side with their
 * slight outward roll (personGeometry JOINT.armX + the arm's radius + the roll). The drawn width is
 * capped so this stays within the person's radius.
 */
export const PERSON_HALF_WIDTH = 0.28;
/** Half the depth of the person model (backpack to toes), metres at scale 1. */
export const PERSON_HALF_DEPTH = 0.26;
/** Step length factor by figure (PersonFigure order): older people and walking aids take shorter steps. */
const FIGURE_STRIDE = [1, 1, 0.78, 0.65, 1, 0.8] as const;
/** Share of people with reduced mobility pushing a pram (the rest walk with a cane). */
const PRAM_SHARE = 0.4;
/** Share of older people with grey hair. */
const GREY_SHARE = 0.7;
/** Packed sRGB greys for older people's hair (personLook packing: r·65536 + g·256 + b). */
const GREY_HAIR = [0xb9b7b2, 0x9c9a96, 0xd8d6d0] as const;
/** Height of the cars above the crowd group (which stands on the floor): on the road surface. */
const CAR_Y = LAYER.road - FLOOR_Y + 0.002;
/** Cars braking harder than this (m/s², the engine's Accel field) show brake lights. */
const BRAKE_ACCEL = -0.5;
/** A heading turning faster than this (radians per simulated second) sets the indicator. */
const INDICATE_RATE = 0.06;
/** Indicators keep blinking this long (real seconds) after the turn. */
const INDICATE_HOLD = 1.2;
/** The widest drawn car, as a multiple of its body width, for a far camera (never longer). */
const MAX_CAR_WIDEN = 1.5;
/** Head-light beams on the road: length and width (metres) and their brightness at full night. */
const BEAM_LENGTH = 11;
const BEAM_WIDTH = 3.6;
const BEAM_OPACITY = 0.5;

/** Mesh names (for tests and debugging). */
export const CROWD_MESH = {
  people: "crowd-people",
  /** Rings under people walking, queuing and inside. */
  rings: "crowd-marker-ring",
  serviceMarkers: "crowd-marker-service",
  turnedAwayMarkers: "crowd-marker-turned-away",
  carOutlines: "crowd-car-outline",
  wheelchairs: "crowd-wheelchairs",
  prams: "crowd-prams",
  beams: "crowd-headlight-beams",
  cars: Object.fromEntries(CAR_TYPES.map((t) => [t, `crowd-cars-${t}`])) as Record<(typeof CAR_TYPES)[number], string>,
} as const;

export const buildCrowdLayer: BuildCrowdLayer = (theme: Theme3D) => new Crowd(theme);

type Snap = NonNullable<Parameters<CrowdLayer["update"]>[0]>;

class Crowd implements CrowdLayer {
  readonly group = new THREE.Group();
  private readonly uniforms: CrowdUniforms = { uCrowdTime: { value: 0 }, uCrowdAutoPhone: { value: 1 } };
  /** Dev only: activity and pace forced by agent index (forceBehaviour). */
  private forced: ForcedBehaviour | null = null;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly people: InstancedPool;
  /** Ring (walking, queuing, inside), double ring (in service), cross (turned away). */
  private readonly markers: [InstancedPool, InstancedPool, InstancedPool];
  private readonly cars: InstancedPool[];
  private readonly carOutlines: InstancedPool;
  private readonly wheelchairs: InstancedPool;
  private readonly prams: InstancedPool;
  private readonly beams: InstancedPool;
  private readonly beamMaterial: THREE.MeshBasicMaterial;
  private readonly beamTexture: THREE.DataTexture;
  private night = 0;

  private readonly clock = new SnapshotClock();
  private readonly tracks = new SmoothedTracks();
  private readonly carTracks = new SmoothedTracks(CAR_SNAP_DISTANCE);
  private readonly inside = new InsideTracker();
  private readonly lanes = new LaneFacing();
  private readonly faceOut = new Float32Array(2);
  private readonly markerCount = new Int32Array(3);
  private readonly carCount = new Int32Array(CAR_TYPES.length);
  private readonly tmpColor = new THREE.Color();

  // Per person (by agent index).
  private phase = new Float32Array(0);
  private stride = new Float32Array(0);
  private idle = new Float32Array(0);
  private faceX = new Float32Array(0);
  private faceY = new Float32Array(0);
  /** 1 when faceX/faceY hold a lane facing for the current snapshot. */
  private faceOk = new Uint8Array(0);
  private look = new Float32Array(0);
  private looks = 0;
  /** Eased behaviour weights (BEH_STRIDE per person). */
  private beh = new Float32Array(0);
  // Per car (by vehicle index).
  private wheel = new Float32Array(0);
  private carType = new Uint8Array(0);
  private carRgb = new Float32Array(0);
  private carLooks = 0;
  /** Heading of the previous snapshot (for the indicators), the indicator side and until when it blinks (real seconds). */
  private carPrevHX = new Float32Array(0);
  private carPrevHY = new Float32Array(0);
  private indSide = new Float32Array(0);
  private indUntil = new Float32Array(0);

  private agentCount = -1;
  private vehicleCount = -1;
  private carScale = 1;
  /** Enlargement for a far camera (people and cars at least a few pixels on screen), set by the renderer. */
  private viewScale = 1;
  private carViewScale = 1;
  /** The shell's people factor before clamping to 1 (for the level of detail). */
  private rawViewScale = 0;

  /** Linear RGB per STATE_STYLES and CAR_STYLES entry. */
  private readonly stateRgb = STATE_STYLES.map((s) => linear(s.color));
  private readonly carStateRgb = CAR_STYLES.map((s) => linear(s.color));

  constructor(_theme: Theme3D) {
    this.group.name = "crowd";
    const own = <T extends THREE.BufferGeometry>(g: T): T => {
      this.geometries.push(g);
      return g;
    };
    const person = makePersonMaterials(this.stateRgb[2] ?? [1, 0.5, 0.7], this.uniforms);
    const car = makeCarMaterials(this.uniforms);
    const marker = makeMarkerMaterial(this.uniforms);
    this.materials.push(person.material, person.depth, car.material, car.depth, marker);

    this.people = new InstancedPool(this.group, {
      name: CROWD_MESH.people,
      geometry: own(buildPersonGeometry("high")),
      lowGeometry: own(buildPersonGeometry("low")),
      material: person.material,
      depthMaterial: person.depth,
      attributes: { aAnim: 4, aMove: 4, aColA: 4, aColB: 4, aAct: 4, aBeh: 4 },
      castShadow: true,
      receiveShadow: true,
    });
    const markerPool = (name: string, geometry: THREE.BufferGeometry): InstancedPool =>
      new InstancedPool(this.group, { name, geometry: own(geometry), material: marker, color: true, attributes: { aRing: 2 }, renderOrder: 1 });
    this.markers = [markerPool(CROWD_MESH.rings, buildRingMarker()), markerPool(CROWD_MESH.serviceMarkers, buildServiceMarker()), markerPool(CROWD_MESH.turnedAwayMarkers, buildCrossMarker())];
    this.carOutlines = markerPool(CROWD_MESH.carOutlines, buildCarOutline(CAR_BASE_LENGTH, CAR_BODY_WIDTH));
    this.cars = CAR_TYPES.map(
      (type) =>
        new InstancedPool(this.group, {
          name: CROWD_MESH.cars[type],
          geometry: own(buildCarGeometry(type)),
          material: car.material,
          depthMaterial: car.depth,
          color: true,
          attributes: { aCar: 4, aCar2: 4 },
          castShadow: true,
          receiveShadow: true,
        }),
    );
    const aids = aidMaterial();
    this.materials.push(aids);
    const aidPool = (name: string, geometry: THREE.BufferGeometry): InstancedPool => new InstancedPool(this.group, { name, geometry: own(geometry), material: aids, castShadow: true, receiveShadow: true }, 8);
    this.wheelchairs = aidPool(CROWD_MESH.wheelchairs, buildWheelchairGeometry());
    this.prams = aidPool(CROWD_MESH.prams, buildPramGeometry());
    const beamTex = beamTexture();
    this.beamMaterial = new THREE.MeshBasicMaterial({
      map: beamTex,
      color: new THREE.Color(1, 0.93, 0.8),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -12,
      polygonOffsetUnits: -12,
    });
    this.materials.push(this.beamMaterial);
    this.beamTexture = beamTex;
    const beamGeo = new THREE.PlaneGeometry(1, 1);
    beamGeo.rotateX(-Math.PI / 2);
    beamGeo.translate(0, 0, 0.5);
    this.beams = new InstancedPool(this.group, { name: CROWD_MESH.beams, geometry: own(beamGeo), material: this.beamMaterial, renderOrder: 2 });
    this.beams.mesh.visible = false;
    if (import.meta.env.DEV) {
      // Dev handle: `__bottleneck3d.crowd.forceBehaviour(...)` (stripped from production builds).
      (this as unknown as { forceBehaviour: (p: BehaviourPattern | "demo" | null) => void }).forceBehaviour = (p) => {
        this.forced = p ? compilePattern(p) : null;
      };
    }
  }

  setLanes(lanes: readonly LaneLayout[]): void {
    this.lanes.setLanes(lanes);
    this.faceOk.fill(0);
  }

  setViewScale(people: number, cars: number): void {
    this.rawViewScale = people;
    this.viewScale = Math.max(1, people);
    this.carViewScale = Math.max(1, cars);
  }

  setCarLength(metres: number): void {
    this.carScale = metres > 0 ? metres / CAR_BASE_LENGTH : 1;
  }

  setNight(level: number): void {
    const n = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    this.night = n;
    this.beamMaterial.opacity = BEAM_OPACITY * n;
  }

  update(snapshot: Parameters<CrowdLayer["update"]>[0], dt: number, realDt: number): void {
    const tick = this.clock.tick(snapshot, realDt);
    this.uniforms.uCrowdTime.value = this.clock.now % 10_000;
    if (!snapshot) {
      this.people.commit(0);
      for (const m of this.markers) m.commit(0);
      for (const c of this.cars) c.commit(0);
      this.carOutlines.commit(0);
      this.wheelchairs.commit(0);
      this.prams.commit(0);
      this.beams.commit(0);
      return;
    }
    if (tick === "seek") {
      this.tracks.reset();
      this.carTracks.reset();
    }
    this.updatePeople(snapshot, dt, realDt, tick !== "same");
    this.updateCars(snapshot, dt, realDt, tick !== "same");
  }

  private ensureAgents(n: number): void {
    if (n !== this.agentCount) {
      this.tracks.ensure(n);
      this.tracks.reset();
      this.agentCount = n;
    }
    const cap = this.tracks.capacity;
    if (this.phase.length < cap) {
      const grow = (a: Float32Array, size = 1): Float32Array<ArrayBuffer> => {
        const b = new Float32Array(cap * size);
        b.set(a);
        return b;
      };
      this.phase = grow(this.phase);
      this.stride = grow(this.stride);
      this.idle = grow(this.idle);
      this.faceX = grow(this.faceX);
      this.faceY = grow(this.faceY);
      const ok = new Uint8Array(cap);
      ok.set(this.faceOk);
      this.faceOk = ok;
      this.look = grow(this.look, LOOK_STRIDE);
      this.beh = grow(this.beh, BEH_STRIDE);
      for (let i = this.looks; i < cap; i++) {
        writePersonLook(i, this.look, i * LOOK_STRIDE);
        this.phase[i] = (this.look[i * LOOK_STRIDE + Look.Seed] as number) * TWO_PI;
      }
      this.looks = cap;
    }
    this.people.ensure(n);
    for (const m of this.markers) m.ensure(n);
  }

  /** Figure of person i from the snapshot's Kind field (Adult when the snapshot has none). */
  private figureOf(b: Float32Array, n: number, i: number, hasKind: boolean): number {
    if (!hasKind) return PersonFigure.Adult;
    switch (b[SnapshotField.Kind * n + i]) {
      case PersonKind.Child:
        return PersonFigure.Child;
      case PersonKind.Older:
        return PersonFigure.Older;
      case PersonKind.ReducedMobility:
        return hash01(i, 77) < PRAM_SHARE ? PersonFigure.Pram : PersonFigure.Cane;
      case PersonKind.Wheelchair:
        return PersonFigure.Wheelchair;
      default:
        return PersonFigure.Adult;
    }
  }

  private updatePeople(snap: Snap, dt: number, realDt: number, fresh: boolean): void {
    const n = snap.agentCount;
    this.ensureAgents(n);
    this.inside.track(snap);
    this.people.setLowDetail(this.rawViewScale > LOW_DETAIL_SCALE);
    const b = snap.buffer;
    const oX = SnapshotField.X * n;
    const oY = SnapshotField.Y * n;
    const oVX = SnapshotField.VX * n;
    const oVY = SnapshotField.VY * n;
    const oS = SnapshotField.State * n;
    const hasKind = n > 0 && b.length >= (SnapshotField.Kind + 1) * n;
    const hasHeading = n > 0 && b.length >= (SnapshotField.Heading + 1) * n;
    const oH = SnapshotField.Heading * n;
    this.updateBehaviour(snap, realDt);
    const beh = this.beh;
    const act = this.people.array("aAct");
    const bh = this.people.array("aBeh");
    const t = this.tracks;
    const seen = t.seen;
    const look = this.look;
    const mat = this.people.matrices;
    const anim = this.people.array("aAnim");
    const move = this.people.array("aMove");
    const colA = this.people.array("aColA");
    const colB = this.people.array("aColB");
    const mk = this.markers;
    const mkCount = this.markerCount;
    mkCount.fill(0);
    const ring0 = mk[0].array("aRing");
    const ring1 = mk[1].array("aRing");
    const ring2 = mk[2].array("aRing");
    const follow = dt === 0 && realDt > 0;
    const progress = this.clock.progress(realDt);
    const maxJump = 3 + 3 * this.clock.simGap;
    const k = easeFactor(realDt, SMOOTH_TAU);
    const kTurn = easeFactor(realDt, PERSON_TURN_TAU);
    const kGait = easeFactor(realDt, GAIT_TAU);
    const maxPhaseStep = MAX_CYCLES_PER_SECOND * TWO_PI * realDt;
    const face = this.faceOut;
    const glow = SERVICE_GLOW + 0.12 * Math.sin(this.clock.now * 2.6);
    const vs = this.viewScale;
    const chairs = this.wheelchairs;
    const prams = this.prams;
    chairs.ensure(n);
    prams.ensure(n);
    let chairCount = 0;
    let pramCount = 0;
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
      if (fresh) t.beginSegment(i);
      const tx = (b[oX + i] as number) + vx * dt;
      const ty = (b[oY + i] as number) + vy * dt;
      const speed = Math.sqrt(vx * vx + vy * vy);
      const moving = speed > HEADING_MIN_SPEED;
      const moved = follow ? t.followCurve(i, tx, ty, moving ? vx / speed : 0, moving ? vy / speed : 0, progress, maxJump) : t.step(i, tx, ty, k);
      const x = t.x[i] as number;
      const z = t.y[i] as number;

      // Facing: the engine's heading (a line faces the service point, a talking group its
      // leader). Older snapshots: where they walk; along the queue while queuing; the service point while served.
      const queuing = state === AgentState.Queuing;
      const served = state === AgentState.InService;
      let fx = vx;
      let fy = vy;
      if (hasHeading) {
        diamondToUnit(b[oH + i] as number, face);
        fx = face[0] as number;
        fy = face[1] as number;
      } else if ((queuing && speed < QUEUE_WALK_SPEED) || served) {
        if (fresh || this.faceOk[i] !== 1) {
          const ok = queuing ? this.lanes.queueFacing(x, z, face) : this.lanes.serviceFacing(x, z, face);
          this.faceOk[i] = ok ? 1 : 0;
          this.faceX[i] = face[0] as number;
          this.faceY[i] = face[1] as number;
        }
        if (this.faceOk[i] === 1) {
          fx = this.faceX[i] as number;
          fy = this.faceY[i] as number;
        }
      }
      t.turn(i, fx, fy, kTurn, hasHeading ? 0.5 : HEADING_MIN_SPEED, !wasSeen);
      const figure = this.figureOf(b, n, i, hasKind);
      const kind = hasKind ? Math.min(4, Math.max(0, (b[SnapshotField.Kind * n + i] as number) | 0)) : 0;
      const radius = KIND_RADIUS[kind] as number;

      const bo = i * BEH_STRIDE;
      const hurried = beh[bo + BehWeight.Hurried] as number;
      const relaxed = beh[bo + BehWeight.Relaxed] as number;

      // Gait: stride grows with speed; standing people idle. Both blend in and out.
      const lo = i * LOOK_STRIDE;
      const seedLook = look[lo + Look.Seed] as number;
      // Children are 1.1-1.3 m tall (a figure scale of about 0.62-0.74); older people a little shorter.
      const baseHeight = look[lo + Look.Height] as number;
      const height = figure === PersonFigure.Child ? 0.62 + 0.12 * seedLook : figure === PersonFigure.Older ? baseHeight * 0.97 : baseHeight;
      const seed = look[lo + Look.Seed] as number;
      const standing = (queuing || served) && speed < QUEUE_WALK_SPEED;
      const walking = !standing && speed > 0.12;
      const s = speed < 2.5 ? speed : 2.5;
      // Per person a little longer or shorter (nobody walks in lockstep), and by pace.
      const strideTarget = walking ? Math.min(1.25, 0.35 + 0.5 * s) * Math.min(1, s / 0.35) * paceAmplitude(hurried, relaxed) * (0.92 + 0.16 * seed2(seed)) * (FIGURE_STRIDE[figure] as number) : 0;
      const idleTarget = walking ? Math.max(0, 1 - s / 0.5) : 1;
      let stride = strideTarget;
      let idle = idleTarget;
      if (wasSeen) {
        stride = (this.stride[i] as number) + (strideTarget - (this.stride[i] as number)) * kGait;
        idle = (this.idle[i] as number) + (idleTarget - (this.idle[i] as number)) * kGait;
      }
      this.stride[i] = stride;
      this.idle[i] = idle;
      if (realDt > 0 && stride > 0.01) {
        // Distance per full cycle (two steps): longer for fast walkers and tall people.
        const cycle = 2 * (0.38 + 0.26 * s) * height * (0.94 + 0.12 * seed) * paceCycle(hurried, relaxed) * (FIGURE_STRIDE[figure] as number) * vs;
        let ph = (this.phase[i] as number) + Math.min((moved / cycle) * TWO_PI, maxPhaseStep);
        if (ph > TWO_PI) ph -= TWO_PI * Math.floor(ph / TWO_PI);
        this.phase[i] = ph;
      }

      // Never wider than the engine's body: the width (and for a child the depth) is capped by the radius.
      const shoulders = look[lo + Look.Shoulders] as number;
      const aid = figure === PersonFigure.Wheelchair || figure === PersonFigure.Pram;
      const sx = Math.min(height, (aid ? 0.3 : radius) / (PERSON_HALF_WIDTH * Math.max(1, shoulders)));
      const sz = aid ? Math.min(height, 1) : Math.min(height, radius / PERSON_HALF_DEPTH);
      const sn = t.hx[i] as number;
      const cs = t.hy[i] as number;
      writeYawMatrix(mat, count * 16, sn, cs, vs * sx, vs * height, vs * sz, x, 0, z);
      if (figure === PersonFigure.Wheelchair) writeYawMatrix(chairs.matrices, chairCount++ * 16, sn, cs, vs, vs, vs, x, 0, z);
      else if (figure === PersonFigure.Pram) writeYawMatrix(prams.matrices, pramCount++ * 16, sn, cs, vs, vs, vs, x, 0, z);
      const q = count * 4;
      anim[q] = this.phase[i] as number;
      anim[q + 1] = stride;
      anim[q + 2] = opacity;
      anim[q + 3] = served ? glow : 0;
      move[q] = idle;
      move[q + 1] = seed;
      move[q + 2] = look[lo + Look.Shoulders] as number;
      move[q + 3] = look[lo + Look.Hips] as number;
      colA[q] = look[lo + Look.ColA] as number;
      colA[q + 1] = figure === PersonFigure.Older && seed2(seedLook) < GREY_SHARE ? (GREY_HAIR[Math.floor(seedLook * 3) % 3] as number) : (look[lo + Look.ColA + 1] as number);
      colA[q + 2] = look[lo + Look.ColA + 2] as number;
      colA[q + 3] = look[lo + Look.ColA + 3] as number;
      colB[q] = look[lo + Look.ColB] as number;
      colB[q + 1] = look[lo + Look.ColB + 1] as number;
      colB[q + 2] = look[lo + Look.ColB + 2] as number;
      colB[q + 3] = look[lo + Look.ColB + 3] as number;
      act[q] = beh[bo + BehWeight.Phone] as number;
      act[q + 1] = beh[bo + BehWeight.Look] as number;
      act[q + 2] = beh[bo + BehWeight.Greet] as number;
      act[q + 3] = beh[bo + BehWeight.Talk] as number;
      bh[q] = beh[bo + BehWeight.Wait] as number;
      bh[q + 1] = hurried;
      bh[q + 2] = relaxed;
      bh[q + 3] = figure;
      count++;

      // Marker on the ground.
      const mi = si === 2 ? 1 : si === 4 ? 2 : 0;
      const pool = mk[mi] as InstancedPool;
      const c = mkCount[mi] as number;
      mkCount[mi] = c + 1;
      const mm = pool.matrices;
      const mo = c * 16;
      const ringScale = vs * (radius / KIND_RADIUS[0]);
      mm[mo] = ringScale;
      mm[mo + 1] = 0;
      mm[mo + 2] = 0;
      mm[mo + 3] = 0;
      mm[mo + 4] = 0;
      mm[mo + 5] = 1;
      mm[mo + 6] = 0;
      mm[mo + 7] = 0;
      mm[mo + 8] = 0;
      mm[mo + 9] = 0;
      mm[mo + 10] = ringScale;
      mm[mo + 11] = 0;
      mm[mo + 12] = x;
      mm[mo + 13] = MARKER_Y;
      mm[mo + 14] = z;
      mm[mo + 15] = 1;
      const rgb = this.stateRgb[si] as readonly [number, number, number];
      const mc = pool.colors;
      mc[c * 3] = rgb[0];
      mc[c * 3 + 1] = rgb[1];
      mc[c * 3 + 2] = rgb[2];
      const ra = mi === 0 ? ring0 : mi === 1 ? ring1 : ring2;
      ra[c * 2] = (MARKER_ALPHA[si] as number) * opacity;
      ra[c * 2 + 1] = served ? 1 : 0;
    }
    this.people.commit(count);
    chairs.commit(chairCount);
    prams.commit(pramCount);
    mk[0].commit(mkCount[0] as number);
    mk[1].commit(mkCount[1] as number);
    mk[2].commit(mkCount[2] as number);
  }

  /**
   * Eases everyone's behaviour weights toward their Activity and Pace (only when the engine writes
   * them, i.e. 7 fields; else None and Normal). Runs before the main loop: `seen` still says who
   * was drawn last frame, and new people snap to their pose.
   */
  private updateBehaviour(snap: Snap, realDt: number): void {
    const n = snap.agentCount;
    const b = snap.buffer;
    const behaviour = hasBehaviourFields(b, n);
    const forced = this.forced;
    this.uniforms.uCrowdAutoPhone.value = behaviour || forced ? 0 : 1;
    const oS = SnapshotField.State * n;
    const oAct = BehaviourField.Activity * n;
    const oPace = BehaviourField.Pace * n;
    const seen = this.tracks.seen;
    const beh = this.beh;
    const kBeh = easeFactor(realDt, BEH_TAU);
    const none: number = Activity.None;
    const normal: number = Pace.Normal;
    const inside: number = AgentState.Inside;
    for (let i = 0; i < n; i++) {
      let activity = none;
      let pace = normal;
      if (forced) {
        activity = forcedActivity(forced, i);
        pace = forcedPace(forced, i);
      } else if (behaviour) {
        activity = b[oAct + i] as number;
        pace = b[oPace + i] as number;
      }
      // Inside, people just fade out as they are.
      if (b[oS + i] === inside) activity = none;
      easeBehaviour(beh, i * BEH_STRIDE, activity, pace, seen[i] === 1 ? kBeh : 1);
    }
  }

  private ensureCars(n: number): void {
    if (n !== this.vehicleCount) {
      this.carTracks.ensure(n);
      this.carTracks.reset();
      this.vehicleCount = n;
    }
    const cap = this.carTracks.capacity;
    if (this.wheel.length < cap) {
      const wheel = new Float32Array(cap);
      wheel.set(this.wheel);
      this.wheel = wheel;
      const type = new Uint8Array(cap);
      type.set(this.carType);
      this.carType = type;
      const rgb = new Float32Array(cap * 3);
      rgb.set(this.carRgb);
      this.carRgb = rgb;
      const grow = (a: Float32Array): Float32Array<ArrayBuffer> => {
        const g = new Float32Array(cap);
        g.set(a);
        return g;
      };
      this.carPrevHX = grow(this.carPrevHX);
      this.carPrevHY = grow(this.carPrevHY);
      this.indSide = grow(this.indSide);
      this.indUntil = grow(this.indUntil);
      for (let i = this.carLooks; i < cap; i++) {
        this.carType[i] = carTypeIndex(i);
        this.tmpColor.setHex(carPaint(i));
        rgb[i * 3] = this.tmpColor.r;
        rgb[i * 3 + 1] = this.tmpColor.g;
        rgb[i * 3 + 2] = this.tmpColor.b;
      }
      this.carLooks = cap;
    }
    for (const c of this.cars) c.ensure(n);
    this.carOutlines.ensure(n);
    this.beams.ensure(n);
  }

  private updateCars(snap: Snap, dt: number, realDt: number, fresh: boolean): void {
    const n = snap.vehicleCount;
    this.ensureCars(n);
    const b = snap.vehicles;
    const F = VehicleSnapshotField;
    const hasAccel = n > 0 && b.length >= (F.Accel + 1) * n;
    const t = this.carTracks;
    const seen = t.seen;
    const counts = this.carCount;
    counts.fill(0);
    const outline = this.carOutlines;
    const om = outline.matrices;
    const oc = outline.colors;
    const oa = outline.array("aRing");
    const beams = this.beams;
    const showBeams = this.night > 0.02;
    beams.mesh.visible = showBeams;
    let beamCount = 0;
    const follow = dt === 0 && realDt > 0;
    const progress = this.clock.progress(realDt);
    const maxJump = 6 + 35 * this.clock.simGap;
    const k = easeFactor(realDt, SMOOTH_TAU);
    const kh = easeFactor(realDt, HEADING_TAU);
    const simGap = this.clock.simGap;
    const now = this.clock.now;
    // A far camera widens (and raises) cars so they stay visible, but never lengthens them.
    const cv = Math.min(MAX_CAR_WIDEN, this.carViewScale);
    const len = this.carScale;
    const front = (CAR_BASE_LENGTH * len) / 2;
    let outlines = 0;
    for (let i = 0; i < n; i++) {
      const vx = b[F.VX * n + i] as number;
      const vy = b[F.VY * n + i] as number;
      const si = carStyleIndex(b[F.State * n + i] as number, vx, vy);
      if (si < 0) {
        seen[i] = 0;
        this.indSide[i] = 0;
        continue;
      }
      const wasSeen = seen[i] === 1;
      const hx = b[F.HX * n + i] as number;
      const hy = b[F.HY * n + i] as number;
      if (fresh) {
        t.beginSegment(i);
        // Indicators: the side the heading turns to, held a moment after the turn.
        if (wasSeen && simGap > 0) {
          const px = this.carPrevHX[i] as number;
          const py = this.carPrevHY[i] as number;
          const turn = hx * py - hy * px; // > 0: towards the car's left (+x of the model)
          if (Math.abs(turn) > INDICATE_RATE * simGap && si !== 2) {
            this.indSide[i] = turn > 0 ? 1 : -1;
            this.indUntil[i] = now + INDICATE_HOLD;
          }
        }
        this.carPrevHX[i] = hx;
        this.carPrevHY[i] = hy;
      }
      if ((this.indUntil[i] as number) < now || si === 2) this.indSide[i] = 0;
      const tx = (b[F.X * n + i] as number) + vx * dt;
      const ty = (b[F.Y * n + i] as number) + vy * dt;
      let moved: number;
      if (follow) {
        // Along a curve that leaves and arrives along the heading; the car faces along the curve.
        moved = t.followCurve(i, tx, ty, hx, hy, progress, maxJump);
        let dx = t.dirX[i] as number;
        let dy = t.dirY[i] as number;
        if (dx !== 0 || dy !== 0) {
          if (dx * hx + dy * hy < 0) {
            // Reversing: the car faces against its direction of travel.
            dx = -dx;
            dy = -dy;
          }
          t.turn(i, dx, dy, 1, 0.01, !wasSeen);
        } else t.turn(i, hx, hy, kh, 0.01, !wasSeen);
      } else {
        moved = t.step(i, tx, ty, k);
        t.turn(i, hx, hy, kh, 0.01, !wasSeen);
      }
      let w = (this.wheel[i] as number) + moved / (WHEEL_RADIUS * this.carScale);
      if (w > TWO_PI) w -= TWO_PI * Math.floor(w / TWO_PI);
      this.wheel[i] = w;

      const s = t.hx[i] as number;
      const c = t.hy[i] as number;
      const x = t.x[i] as number;
      const z = t.y[i] as number;
      const type = this.carType[i] as number;
      const pool = this.cars[type] as InstancedPool;
      const slot = counts[type] as number;
      counts[type] = slot + 1;
      writeYawMatrix(pool.matrices, slot * 16, s, c, cv, cv, len, x, CAR_Y, z);
      const col = pool.colors;
      col[slot * 3] = this.carRgb[i * 3] as number;
      col[slot * 3 + 1] = this.carRgb[i * 3 + 1] as number;
      col[slot * 3 + 2] = this.carRgb[i * 3 + 2] as number;
      const flags = pool.array("aCar");
      const of = slot * 4;
      const lights = si === 0 || si === 1 || si === 3; // on the road (moving or standing in traffic)
      flags[of] = lights ? 1 : 0; // head lights
      // Brake lights: standing in traffic, or braking (the engine's acceleration, D-083 R5).
      flags[of + 1] = si === 1 || (hasAccel && lights && (b[F.Accel * n + i] as number) < BRAKE_ACCEL) ? 1 : 0;
      flags[of + 2] = si === 3 ? 1 : 0; // roof sign: diverted
      flags[of + 3] = w;
      const flags2 = pool.array("aCar2");
      flags2[of] = this.indSide[i] as number;
      flags2[of + 1] = 0;
      flags2[of + 2] = 0;
      flags2[of + 3] = 0;

      if (showBeams && lights) {
        writeYawMatrix(beams.matrices, beamCount * 16, s, c, BEAM_WIDTH, 1, BEAM_LENGTH, x + s * front, CAR_Y + 0.01, z + c * front);
        beamCount++;
      }

      writeYawMatrix(om, outlines * 16, s, c, cv, 1, len, x, MARKER_Y + CAR_Y, z);
      const rgb = this.carStateRgb[si] as readonly [number, number, number];
      oc[outlines * 3] = rgb[0];
      oc[outlines * 3 + 1] = rgb[1];
      oc[outlines * 3 + 2] = rgb[2];
      oa[outlines * 2] = CAR_OUTLINE_ALPHA[si] as number;
      oa[outlines * 2 + 1] = 0;
      outlines++;
    }
    for (let k2 = 0; k2 < this.cars.length; k2++) (this.cars[k2] as InstancedPool).commit(counts[k2] as number);
    outline.commit(outlines);
    beams.commit(beamCount);
  }

  dispose(): void {
    this.people.dispose();
    for (const m of this.markers) m.dispose();
    for (const c of this.cars) c.dispose();
    this.carOutlines.dispose();
    this.wheelchairs.dispose();
    this.prams.dispose();
    this.beams.dispose();
    this.beamTexture.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
  }
}

/** A matrix turning local +z to the heading (s, c) = (venue x, venue y), scaled per axis, then translated. */
function writeYawMatrix(m: Float32Array, o: number, s: number, c: number, sx: number, sy: number, sz: number, x: number, y: number, z: number): void {
  m[o] = c * sx;
  m[o + 1] = 0;
  m[o + 2] = -s * sx;
  m[o + 3] = 0;
  m[o + 4] = 0;
  m[o + 5] = sy;
  m[o + 6] = 0;
  m[o + 7] = 0;
  m[o + 8] = s * sz;
  m[o + 9] = 0;
  m[o + 10] = c * sz;
  m[o + 11] = 0;
  m[o + 12] = x;
  m[o + 13] = y;
  m[o + 14] = z;
  m[o + 15] = 1;
}

/** Writes the unit vector of a diamond angle (the engine's Heading field, run.ts diamondAngle) into `out`, allocating nothing. */
export function diamondToUnit(d: number, out: Float32Array): void {
  let x: number;
  let y: number;
  if (!(d >= 0 && d < 4)) d = 0;
  if (d < 1) {
    x = 1 - d;
    y = d;
  } else if (d < 2) {
    x = 1 - d;
    y = 2 - d;
  } else if (d < 3) {
    x = d - 3;
    y = 2 - d;
  } else {
    x = d - 3;
    y = d - 4;
  }
  const l = Math.sqrt(x * x + y * y) || 1;
  out[0] = x / l;
  out[1] = y / l;
}

/** The ground light of a head-light pair: bright near the car, widening and fading with distance (v = 1 at the car). */
function beamTexture(): THREE.DataTexture {
  const W = 32;
  const H = 64;
  const data = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H; // 1 at the car
    const d = 1 - v; // distance along the beam, 0..1
    const spread = 0.18 + 0.32 * d;
    const along = Math.pow(v, 1.4) * Math.min(1, d * 8);
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W - 0.5;
      const a = Math.exp(-((u / spread) ** 2) * 2.2) * along;
      const o = (j * W + i) * 4;
      const c = Math.round(255 * a);
      data[o] = c;
      data[o + 1] = c;
      data[o + 2] = c;
      data[o + 3] = c;
    }
  }
  const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
