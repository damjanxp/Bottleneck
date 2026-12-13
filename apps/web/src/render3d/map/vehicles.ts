/**
 * Roads and car parks in 3D: asphalt ribbons (width from the lane count), dashed centre lines or
 * one-way chevrons, car-park surfaces with painted stall lines (one merged geometry however many
 * stalls), aisles, zebra crossings, the public-road boundary, walking exits, and barriers with a
 * booth and an arm per lane that rises while the lane serves a car (animated in `tick`).
 */

import * as THREE from "three";
import type { BarrierLaneLive, VehicleLayout } from "@bottleneck/engine";
import { barrierArm, chevron, dashSegments, pointsAlong, publicRoadBoundaries, roadWidth, stallCorners, zebraStripes } from "../../render/vehicleGeometry.ts";
import { Batcher, TriangleSink, boxAt, flatPolygon, flatQuad, flatRing, ribbon, yawOf, type Pt } from "./geometry.ts";
import { LAYER, matte, type Palette3D } from "./style.ts";

/** Arm angle when raised (radians) and how fast it moves (radians per second). */
export const ARM_UP = (80 * Math.PI) / 180;
const ARM_SPEED = ARM_UP / 0.8;
const ARM_HEIGHT = 0.95;

export interface VehicleParts {
  setBarrierStates(states: readonly BarrierLaneLive[]): void;
  /** Moves the arms towards their targets; returns true while any arm is still moving. */
  tick(dt: number): boolean;
  /** Current arm angle per barrier lane id (for tests). */
  armAngle(laneId: number): number | undefined;
}

/** Asphalt surface textures (world-space UVs in metres; the textures carry their own repeat). */
export interface Asphalt {
  map: THREE.Texture;
  normal: THREE.Texture;
}

export function buildVehicles(L: VehicleLayout, pal: Palette3D, batch: Batcher, group: THREE.Group, asphalt?: Asphalt): VehicleParts {
  const surface = asphalt ? { map: asphalt.map, normalMap: asphalt.normal, normalScale: new THREE.Vector2(0.6, 0.6), roughness: 0.92 } : {};
  const lotMat = matte(pal.lot, 5, surface);
  const lotEdgeMat = matte(pal.lotEdge, 6);
  const aisleMat = matte(pal.aisle, 7, surface);
  const publicMat = matte(pal.publicRoad, 8, surface);
  const roadMat = matte(pal.road, 9, surface);
  const stallMat = matte(pal.stall, 10);
  const markMat = matte(pal.marking, 11, { roughness: 0.7 });
  // Flow: lane markings, stall lines and car-park edges glow faintly (the landing page's lines).
  if (pal.flow) {
    for (const [m, glow] of [
      [markMat, 0.55],
      [stallMat, 0.35],
      [lotEdgeMat, 0.6],
    ] as const) {
      m.emissive.setHex(m === lotEdgeMat ? pal.lotEdge : pal.marking);
      m.emissiveIntensity = glow;
    }
  }
  const boundaryMat = matte(pal.boundary, 12, { emissive: new THREE.Color(pal.boundary), emissiveIntensity: 0.2 });
  const boothMat = matte(pal.booth, 0, { roughness: 0.6 });
  const boothRoofMat = matte(pal.boothRoof);
  const exitMat = matte(pal.destinationEdge, 4);
  for (const [m, name] of [
    [lotMat, "lots"],
    [aisleMat, "aisles"],
    [publicMat, "public-roads"],
    [roadMat, "roads"],
  ] as const)
    batch.define(m, { receiveShadow: true, uv: asphalt !== undefined, name });
  for (const [m, name] of [
    [lotEdgeMat, "lot-edges"],
    [stallMat, "stall-lines"],
    [markMat, "road-markings"],
    [boundaryMat, "public-road-boundary"],
    [exitMat, "walking-exits"],
  ] as const)
    batch.define(m, { receiveShadow: true, name });
  batch.define(boothMat, { castShadow: true, receiveShadow: true, name: "barrier-booths" });
  batch.define(boothRoofMat, { castShadow: true, name: "barrier-booth-roofs" });

  // Lots: surface, edge line, stall lines (three painted sides each), walking exit.
  const stalls = new TriangleSink();
  const edges = new TriangleSink();
  for (const lot of L.lots) {
    batch.add(lotMat, flatPolygon({ outer: lot.outline }, LAYER.lot));
    ribbon(lot.outline, 0.4, LAYER.lotLine, true, edges);
    for (const st of lot.stalls) {
      const c = stallCorners(st);
      const p = (k: number): Pt => ({ x: c[2 * k] as number, y: c[2 * k + 1] as number });
      // Corners: 0 front-left (aisle), 1 back-left, 2 back-right, 3 front-right.
      ribbon([p(0), p(1)], 0.12, LAYER.lotLine, false, stalls);
      ribbon([p(1), p(2)], 0.12, LAYER.lotLine, false, stalls);
      ribbon([p(2), p(3)], 0.12, LAYER.lotLine, false, stalls);
    }
    const w = lot.walkingExit;
    batch.add(exitMat, flatRing(w.x, w.y, 1.0, 1.3, LAYER.lotLine));
    batch.add(boothRoofMat, boxAt(0.1, 2.2, 0.1, w.x - 0.9, LAYER.floor, w.y));
    batch.add(boothRoofMat, boxAt(0.1, 2.2, 0.1, w.x + 0.9, LAYER.floor, w.y));
    batch.add(exitMat, boxAt(1.9, 0.25, 0.12, w.x, LAYER.floor + 2.2, w.y));
  }
  batch.add(lotEdgeMat, edges);
  batch.add(stallMat, stalls);

  // Aisles and roads.
  const aisles = new TriangleSink();
  for (const a of L.aisles) ribbon(a.points, 6, LAYER.aisle, false, aisles);
  batch.add(aisleMat, aisles);
  const roads = new TriangleSink();
  const publicRoads = new TriangleSink();
  for (const r of L.roads) ribbon(r.points, roadWidth(r, L.laneWidth), r.publicRoad ? LAYER.publicRoad : LAYER.road, false, r.publicRoad ? publicRoads : roads);
  // Barrier approaches wider than their road (D-083 R5): cars queue there, so pave it.
  for (const a of L.approaches ?? []) ribbon(a.points, a.width, LAYER.road, false, roads);
  batch.add(roadMat, roads);
  batch.add(publicMat, publicRoads);

  // Markings: centre dashes (two-way), chevrons (one-way), stop lines, zebra crossings.
  const marks = new TriangleSink();
  for (const r of L.roads) {
    const y = LAYER.marking;
    if (r.direction === "twoWay") {
      for (const [x1, y1, x2, y2] of dashSegments(r.points, 3, 3)) ribbon([{ x: x1, y: y1 }, { x: x2, y: y2 }], 0.18, y, false, marks);
    } else {
      for (const c of pointsAlong(r.points, 12)) {
        const [ax, ay, tx, ty, bx, by] = chevron(c.x, c.y, c.dx, c.dy, 1.6) as [number, number, number, number, number, number];
        ribbon([{ x: ax, y: ay }, { x: tx, y: ty }], 0.25, y, false, marks);
        ribbon([{ x: bx, y: by }, { x: tx, y: ty }], 0.25, y, false, marks);
      }
    }
  }
  for (const c of L.crossings) for (const ring of zebraStripes(c.a, c.b, c.width)) flatQuad(ring, LAYER.marking, marks);
  for (const b of L.barriers) {
    for (const lane of b.lanes) {
      const [x1, y1, x2, y2] = barrierArm(lane, b.heading, L.laneWidth / 0.9);
      ribbon([{ x: x1, y: y1 }, { x: x2, y: y2 }], 0.3, LAYER.marking, false, marks);
    }
  }
  batch.add(markMat, marks);
  const boundary = new TriangleSink();
  for (const m of publicRoadBoundaries(L)) {
    const h = m.width / 2 + 1;
    ribbon(
      [
        { x: m.x + m.dy * h, y: m.y - m.dx * h },
        { x: m.x - m.dy * h, y: m.y + m.dx * h },
      ],
      0.8,
      LAYER.marking + 0.002,
      false,
      boundary,
    );
  }
  batch.add(boundaryMat, boundary);

  // Barriers: a pivot post per lane on the driver's left, a booth beside the leftmost lane, and the arms.
  interface Arm {
    laneId: number;
    pivot: Pt;
    yaw: number;
    length: number;
    angle: number;
    target: number;
  }
  const arms: Arm[] = [];
  for (const b of L.barriers) {
    const hl = Math.hypot(b.heading.x, b.heading.y) || 1;
    const h = { x: b.heading.x / hl, y: b.heading.y / hl };
    // Driver's left in the y-down venue picture.
    const left = { x: h.y, y: -h.x };
    const yawRight = yawOf(-left.x, -left.y);
    let leftmost: Pt | null = null;
    let best = -Infinity;
    b.lanes.forEach((lane, k) => {
      const pivot = { x: lane.x + left.x * L.laneWidth * 0.45, y: lane.y + left.y * L.laneWidth * 0.45 };
      batch.add(boothRoofMat, boxAt(0.3, 1.05, 0.3, pivot.x, LAYER.road, pivot.y, yawRight));
      arms.push({ laneId: b.laneIds[k] ?? -1, pivot, yaw: yawRight, length: L.laneWidth * 0.9, angle: 0, target: 0 });
      const side = lane.x * left.x + lane.y * left.y;
      if (side > best) {
        best = side;
        leftmost = lane;
      }
    });
    const lm = leftmost as Pt | null;
    if (lm) {
      const c = { x: lm.x + left.x * (L.laneWidth / 2 + 1.1), y: lm.y + left.y * (L.laneWidth / 2 + 1.1) };
      const yaw = yawOf(h.x, h.y);
      batch.add(boothMat, boxAt(1.4, 2.3, 1.4, c.x, LAYER.road, c.y, yaw));
      batch.add(boothRoofMat, boxAt(1.7, 0.15, 1.7, c.x, LAYER.road + 2.3, c.y, yaw));
    }
  }
  arms.sort((a, b) => a.laneId - b.laneId);
  const armGeo = new THREE.BoxGeometry(1, 0.1, 0.1);
  armGeo.translate(0.5, 0, 0);
  const armMesh = new THREE.InstancedMesh(armGeo, matte(0xffffff, 0, { roughness: 0.5 }), Math.max(1, arms.length));
  armMesh.name = "barrier-arms";
  armMesh.count = arms.length;
  armMesh.castShadow = true;
  const armIndex = new Map(arms.map((a, i) => [a.laneId, i]));
  const m4 = new THREE.Matrix4();
  const qYaw = new THREE.Quaternion();
  const qRaise = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const color = new THREE.Color();
  const yAxis = new THREE.Vector3(0, 1, 0);
  const zAxis = new THREE.Vector3(0, 0, 1);
  const placeArm = (i: number) => {
    const a = arms[i] as Arm;
    pos.set(a.pivot.x, LAYER.road + ARM_HEIGHT, a.pivot.y);
    qYaw.setFromAxisAngle(yAxis, a.yaw);
    qRaise.setFromAxisAngle(zAxis, a.angle);
    qYaw.multiply(qRaise);
    m4.compose(pos, qYaw, scale.set(a.length, 1, 1));
    armMesh.setMatrixAt(i, m4);
  };
  arms.forEach((_, i) => {
    placeArm(i);
    armMesh.setColorAt(i, color.setHex(pal.barrierIdle));
  });
  armMesh.computeBoundingSphere();
  group.add(armMesh);

  return {
    setBarrierStates(states) {
      for (const s of states) {
        const i = armIndex.get(s.laneId);
        if (i === undefined) continue;
        const a = arms[i] as Arm;
        a.target = s.inService ? ARM_UP : 0;
        armMesh.setColorAt(i, color.setHex(s.inService ? pal.barrierBusy : pal.barrierIdle));
      }
      if (armMesh.instanceColor) armMesh.instanceColor.needsUpdate = true;
    },
    tick(dt) {
      let moving = false;
      let changed = false;
      arms.forEach((a, i) => {
        if (a.angle === a.target) return;
        // No elapsed time (first frame after an idle loop): jump to the target.
        const step = dt > 0 ? ARM_SPEED * dt : Infinity;
        const d = a.target - a.angle;
        a.angle = Math.abs(d) <= step ? a.target : a.angle + Math.sign(d) * step;
        if (a.angle !== a.target) moving = true;
        placeArm(i);
        changed = true;
      });
      if (changed) {
        armMesh.instanceMatrix.needsUpdate = true;
        armMesh.computeBoundingSphere();
      }
      return moving;
    },
    armAngle(laneId) {
      const i = armIndex.get(laneId);
      return i === undefined ? undefined : (arms[i] as Arm).angle;
    },
  };
}
