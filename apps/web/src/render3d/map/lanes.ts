/**
 * Queueing furniture in 3D: per lane a queue corridor between rope lines, and at its head a
 * turnstile (gate), a walk-through arch with an X-ray table (screening) or a pay machine
 * (payStation); a staff desk for manual lanes; a low fence along gate and screening lines.
 *
 * Lane status is shown by colour AND shape (as in 2D): open = green arm/beam/screen; not open yet
 * = grey, with a bar across the queue entrance; failed = orange-red with a red X over the lane and
 * on its floor. The selected lane gets a highlighted floor.
 *
 * In the flow look (D-083 R8) each queue corridor is also lit from the floor by its pressure: the
 * queue against the lane's capacity on the landing page's ramp (cyan flowing … pink jammed); a lane
 * not open yet is dim, a failed one pink.
 */

import * as THREE from "three";
import type { LaneLayout, LaneLive } from "@bottleneck/engine";
import type { Venue } from "@bottleneck/schema";
import { Batcher, TriangleSink, boxAt, flatQuad, ribbon, yawOf, type Pt } from "./geometry.ts";
import { LAYER, matte, type Palette3D } from "./style.ts";
import { FLOW } from "../look.ts";

/** Clicks within this distance (metres) of a lane's queue segment select it (like the 2D view). */
export const LANE_PICK_METRES = 2;
/** Default half-width of a queue corridor (rope offset from the centre line), metres. */
const MAX_HALF = 0.6;

export interface LaneFrame {
  laneId: number;
  kind: LaneLayout["elementKind"];
  manual: boolean;
  /** Service point, queue head and tail (venue metres). */
  s: Pt;
  head: Pt;
  tail: Pt;
  /** Unit direction of travel (tail → service) and its left normal. */
  u: Pt;
  n: Pt;
  /** Rope offset from the centre line. */
  half: number;
}

/** Corridor geometry of each lane, with the rope offset sized to the spacing of its element's lanes. */
export function laneFrames(lanes: readonly LaneLayout[]): LaneFrame[] {
  const frames = lanes.map((l): LaneFrame => {
    const dx = l.service.x - l.queueTail.x;
    const dy = l.service.y - l.queueTail.y;
    const len = Math.hypot(dx, dy);
    const u = len > 1e-6 ? { x: dx / len, y: dy / len } : { x: 1, y: 0 };
    return { laneId: l.laneId, kind: l.elementKind, manual: l.manual, s: l.service, head: l.queueHead, tail: l.queueTail, u, n: { x: -u.y, y: u.x }, half: MAX_HALF };
  });
  const byElement = new Map<string, number[]>();
  lanes.forEach((l, k) => {
    const list = byElement.get(l.elementId) ?? [];
    list.push(k);
    byElement.set(l.elementId, list);
  });
  for (const list of [...byElement.keys()].sort().map((k) => byElement.get(k) as number[])) {
    for (const i of list) {
      const f = frames[i] as LaneFrame;
      let spacing = Infinity;
      for (const j of list) {
        if (j === i) continue;
        const g = frames[j] as LaneFrame;
        const d = Math.abs((g.s.x - f.s.x) * f.n.x + (g.s.y - f.s.y) * f.n.y);
        if (d > 0.05) spacing = Math.min(spacing, d);
      }
      f.half = Math.min(MAX_HALF, Number.isFinite(spacing) ? spacing / 2 : MAX_HALF);
    }
  }
  return frames;
}

/** Distance from p to the segment a–b. */
export function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const l2 = vx * vx + vy * vy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2)) : 0;
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t));
}

/** The lane whose queue corridor (tail to service point) is nearest to a ground point, within LANE_PICK_METRES. */
export function nearestLane(frames: readonly LaneFrame[], p: Pt, tolerance = LANE_PICK_METRES): { laneId: number; distance: number } | null {
  let best: { laneId: number; distance: number } | null = null;
  for (const f of frames) {
    const d = segmentDistance(p, f.tail, f.s);
    if (d <= tolerance && (!best || d < best.distance)) best = { laneId: f.laneId, distance: d };
  }
  return best;
}

const at = (p: Pt, u: Pt, a: number, n: Pt, b: number): Pt => ({ x: p.x + u.x * a + n.x * b, y: p.y + u.y * a + n.y * b });
const key = (p: Pt, extra = "") => `${Math.round(p.x * 20)},${Math.round(p.y * 20)}${extra}`;

/** A status part per lane (an InstancedMesh whose instance colour shows the state). */
interface StatusMesh {
  mesh: THREE.InstancedMesh;
  index: Map<number, number>;
}

export interface LaneFurniture {
  setStates(states: readonly LaneLive[]): void;
  setSelected(laneId: number | null): void;
  pick(ray: THREE.Ray): number | null;
  readonly frames: readonly LaneFrame[];
}

export function buildLanes(venue: Venue, lanes: readonly LaneLayout[], pal: Palette3D, batch: Batcher, group: THREE.Group): LaneFurniture {
  const frames = laneFrames(lanes);
  const F = LAYER.floor;

  const laneFloorMat = matte(pal.laneFloor, 2);
  const postMat = matte(pal.post, 0, { roughness: 0.5, metalness: 0.4 });
  const ropeMat = matte(pal.rope);
  const cabinetMat = matte(pal.cabinet, 0, { roughness: 0.45, metalness: 0.35 });
  const fenceMat = matte(pal.fence);
  const lineMat = matte(pal.fence, 4);
  batch.define(laneFloorMat, { receiveShadow: true, name: "lane-floors" });
  batch.define(ropeMat, { castShadow: true, name: "ropes" });
  batch.define(cabinetMat, { castShadow: true, receiveShadow: true, name: "lane-furniture" });
  batch.define(fenceMat, { castShadow: true, receiveShadow: true, name: "gate-fences" });
  batch.define(lineMat, { receiveShadow: true, name: "pay-lines" });

  // ---- Static: corridor floors, ropes, cabinets, arches, machines, desks.
  const floors = new TriangleSink();
  const postAt = new Map<string, Pt>();
  const ropes = new Set<string>();
  const cabinets = new Set<string>();
  for (const f of frames) {
    const { s, head, tail, u, n, half } = f;
    const yaw = yawOf(u.x, u.y);
    const w = Math.max(0.2, half - 0.05);
    const a0 = at(tail, u, 0, n, w);
    const a1 = at(s, u, 0, n, w);
    const b1 = at(s, u, 0, n, -w);
    const b0 = at(tail, u, 0, n, -w);
    flatQuad([a0.x, a0.y, a1.x, a1.y, b1.x, b1.y, b0.x, b0.y], LAYER.laneFloor, floors);
    // Rope lines from the tail to the queue head, on both sides (shared with the neighbour lane).
    const len = Math.hypot(head.x - tail.x, head.y - tail.y);
    if (len > 0.3) {
      for (const side of [1, -1]) {
        const p0 = at(tail, u, 0, n, side * half);
        const p1 = at(head, u, 0, n, side * half);
        const mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
        const rk = key(mid, `:${Math.round(len * 10)}`);
        if (!ropes.has(rk)) {
          ropes.add(rk);
          batch.add(ropeMat, boxAt(len, 0.035, 0.035, mid.x, F + 0.86, mid.y, yaw));
        }
        const count = Math.max(2, Math.ceil(len / 2.5) + 1);
        for (let k = 0; k < count; k++) {
          const p = at(tail, u, (len * k) / (count - 1), n, side * half);
          postAt.set(key(p), p);
        }
      }
    }
    if (f.kind === "gate") {
      const thick = Math.min(0.26, half * 0.4);
      for (const side of [1, -1]) {
        const c = at(s, u, 0, n, side * half);
        const ck = key(c);
        if (cabinets.has(ck)) continue;
        cabinets.add(ck);
        batch.add(cabinetMat, boxAt(1.0, 1.0, thick, c.x, F, c.y, yaw));
      }
    } else if (f.kind === "screening") {
      for (const side of [1, -1]) {
        const c = at(s, u, 0, n, side * (half - 0.07));
        batch.add(cabinetMat, boxAt(0.35, 2.05, 0.12, c.x, F, c.y, yaw));
      }
      // X-ray table before the arch, under the rope on the left.
      const t = at(s, u, -1.7, n, half);
      batch.add(cabinetMat, boxAt(2.0, 0.8, Math.min(0.5, half * 0.8), t.x, F, t.y, yaw));
      batch.add(cabinetMat, boxAt(0.8, 0.45, Math.min(0.55, half * 0.9), t.x, F + 0.8, t.y, yaw));
    } else {
      // Pay machine beside the service point, screen towards the lane.
      const m = at(s, u, 0, n, 0.55);
      batch.add(cabinetMat, boxAt(0.6, 1.6, 0.35, m.x, F, m.y, yaw));
    }
    if (f.manual) {
      const d = at(s, u, 0.4, n, -(half + 0.3));
      batch.add(cabinetMat, boxAt(0.5, 0.9, 0.45, d.x, F, d.y, yaw));
    }
  }
  batch.add(laneFloorMat, floors);

  // Gate and screening lines: a low fence between the lanes; pay-machine lines: a floor line.
  const elementLines: { id: string; a: Pt; b: Pt; fence: boolean }[] = [
    ...venue.screeningStages.map((e) => ({ id: e.id, a: e.line.a, b: e.line.b, fence: true })),
    ...venue.gateGroups.map((e) => ({ id: e.id, a: e.line.a, b: e.line.b, fence: true })),
    ...(venue.parkingLots ?? []).flatMap((l) => (l.payStation ? [{ id: l.payStation.id, a: l.payStation.line.a, b: l.payStation.line.b, fence: false }] : [])),
  ];
  for (const el of elementLines) {
    const len = Math.hypot(el.b.x - el.a.x, el.b.y - el.a.y);
    if (len < 0.1) continue;
    const d = { x: (el.b.x - el.a.x) / len, y: (el.b.y - el.a.y) / len };
    const gaps = frames
      .filter((f, k) => lanes[k]?.elementId === el.id)
      .map((f) => {
        const t = (f.s.x - el.a.x) * d.x + (f.s.y - el.a.y) * d.y;
        return [t - f.half, t + f.half] as [number, number];
      })
      .sort((p, q) => p[0] - q[0]);
    const pieces: [number, number][] = [];
    let from = 0;
    for (const [g0, g1] of gaps) {
      if (g0 > from) pieces.push([from, Math.min(g0, len)]);
      from = Math.max(from, g1);
    }
    if (from < len) pieces.push([from, len]);
    for (const [t0, t1] of pieces) {
      if (t1 - t0 < 0.05) continue;
      const mid = { x: el.a.x + d.x * ((t0 + t1) / 2), y: el.a.y + d.y * ((t0 + t1) / 2) };
      if (el.fence) batch.add(fenceMat, boxAt(t1 - t0, 1.1, 0.08, mid.x, F, mid.y, yawOf(d.x, d.y)));
      else batch.add(lineMat, ribbon([{ x: el.a.x + d.x * t0, y: el.a.y + d.y * t0 }, { x: el.a.x + d.x * t1, y: el.a.y + d.y * t1 }], 0.15, LAYER.floorMark));
    }
  }

  // ---- Instanced: rope posts (static), status parts, blockers, failure crosses, selection.
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  const zero = new THREE.Vector3(0, 0, 0);
  const yAxis = new THREE.Vector3(0, 1, 0);
  const place = (mesh: THREE.InstancedMesh, i: number, p: Pt, y: number, yaw: number, scale: THREE.Vector3 = one) => {
    pos.set(p.x, y, p.y);
    q.setFromAxisAngle(yAxis, yaw);
    m4.compose(pos, q, scale);
    mesh.setMatrixAt(i, m4);
  };

  const posts = [...postAt.keys()].sort().map((k) => postAt.get(k) as Pt);
  if (posts.length > 0) {
    const postGeo = new THREE.CylinderGeometry(0.035, 0.05, 0.95, 8);
    postGeo.translate(0, 0.475, 0);
    const postMesh = new THREE.InstancedMesh(postGeo, postMat, posts.length);
    posts.forEach((p, i) => place(postMesh, i, p, F, 0));
    postMesh.castShadow = true;
    postMesh.name = "rope-posts";
    postMesh.computeBoundingSphere();
    group.add(postMesh);
  } else postMat.dispose();

  const statusMat = matte(0xffffff, 0, { roughness: 0.5 });
  const statusParts: StatusMesh[] = [];
  const statusOf = new Map<number, { part: StatusMesh; index: number }>();
  const makeStatus = (kind: LaneLayout["elementKind"], geo: THREE.BufferGeometry, placeLane: (mesh: THREE.InstancedMesh, i: number, f: LaneFrame) => void, name: string) => {
    const list = frames.filter((f) => f.kind === kind);
    if (list.length === 0) {
      geo.dispose();
      return;
    }
    const mesh = new THREE.InstancedMesh(geo, statusMat, list.length);
    mesh.name = name;
    mesh.castShadow = true;
    const part: StatusMesh = { mesh, index: new Map() };
    list.forEach((f, i) => {
      placeLane(mesh, i, f);
      mesh.setColorAt(i, new THREE.Color(pal.armClosed));
      part.index.set(f.laneId, i);
      statusOf.set(f.laneId, { part, index: i });
    });
    mesh.computeBoundingSphere();
    group.add(mesh);
    statusParts.push(part);
  };
  // Turnstile arm across the lane (local z = across).
  makeStatus("gate", new THREE.BoxGeometry(0.07, 0.07, 1), (mesh, i, f) => place(mesh, i, f.s, F + 0.85, yawOf(f.u.x, f.u.y), new THREE.Vector3(1, 1, Math.max(0.2, 2 * f.half - Math.min(0.26, f.half * 0.4) - 0.04))), "turnstile-arms");
  // The arch's top beam.
  makeStatus("screening", (() => {
    const g = new THREE.BoxGeometry(0.38, 0.18, 1);
    g.translate(0, 0.09, 0);
    return g;
  })(), (mesh, i, f) => place(mesh, i, f.s, F + 2.05, yawOf(f.u.x, f.u.y), new THREE.Vector3(1, 1, 2 * (f.half - 0.07) + 0.12)), "arch-beams");
  // The pay machine's screen, on its face towards the lane.
  makeStatus("payStation", new THREE.BoxGeometry(0.42, 0.34, 0.04), (mesh, i, f) => place(mesh, i, at(f.s, f.u, 0, f.n, 0.55 - 0.175 - 0.02), F + 1.05, yawOf(f.u.x, f.u.y)), "pay-screens");

  // Not open yet: a bar across the queue entrance.
  const blockerGeo = new THREE.BoxGeometry(0.06, 0.06, 1);
  const blockers = new THREE.InstancedMesh(blockerGeo, statusMat, Math.max(1, frames.length));
  blockers.name = "closed-bars";
  blockers.count = frames.length;
  // Failed: a red X above the lane head and one on its floor.
  const crossGeo = (() => {
    const parts: THREE.BufferGeometry[] = [];
    for (const sgn of [1, -1]) {
      const v = new THREE.BoxGeometry(0.07, 0.9, 0.07).toNonIndexed();
      v.rotateX((sgn * Math.PI) / 4);
      v.translate(0, 2.0, 0);
      parts.push(v);
      const h = new THREE.BoxGeometry(1.0, 0.02, 0.14).toNonIndexed();
      h.rotateY((sgn * Math.PI) / 4);
      h.translate(-0.7, 0.03, 0);
      parts.push(h);
    }
    for (const p of parts) p.deleteAttribute("uv");
    const merged = new THREE.BufferGeometry();
    const all = parts.flatMap((p) => [...(p.getAttribute("position").array as Float32Array)]);
    const nor = parts.flatMap((p) => [...(p.getAttribute("normal").array as Float32Array)]);
    merged.setAttribute("position", new THREE.Float32BufferAttribute(all, 3));
    merged.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    for (const p of parts) p.dispose();
    return merged;
  })();
  const crossMat = matte(pal.armFailed, 0, { emissive: new THREE.Color(pal.armFailed), emissiveIntensity: 0.35 });
  const crosses = new THREE.InstancedMesh(crossGeo, crossMat, Math.max(1, frames.length));
  crosses.name = "failure-crosses";
  crosses.count = frames.length;
  group.add(blockers, crosses);

  const selGeo = new TriangleSink();
  selGeo.quad(new THREE.Vector3(0, 0, -0.5), new THREE.Vector3(1, 0, -0.5), new THREE.Vector3(1, 0, 0.5), new THREE.Vector3(0, 0, 0.5), new THREE.Vector3(0, 1, 0));
  const selection = new THREE.Mesh(
    selGeo.geometry(),
    new THREE.MeshBasicMaterial({ color: pal.selected, transparent: true, opacity: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }),
  );
  selection.name = "selected-lane";
  selection.visible = false;
  selection.renderOrder = 1;
  group.add(selection);

  // ---- Flow: pressure light on each corridor's floor (additive, one instanced mesh).
  let pressure: THREE.InstancedMesh | null = null;
  if (pal.flow && frames.length > 0) {
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const tex = corridorGlowTexture();
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    pressure = new THREE.InstancedMesh(geo, mat, frames.length);
    pressure.name = "lane-pressure";
    pressure.renderOrder = 2;
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    frames.forEach((f, i) => {
      const len = Math.hypot(f.s.x - f.tail.x, f.s.y - f.tail.y) + 0.8;
      const mid = { x: (f.s.x + f.tail.x) / 2, y: (f.s.y + f.tail.y) / 2 };
      q.setFromAxisAngle(up, yawOf(f.u.x, f.u.y));
      m4.compose(new THREE.Vector3(mid.x, LAYER.selection, mid.y), q, new THREE.Vector3(len, 1, 2 * f.half));
      (pressure as THREE.InstancedMesh).setMatrixAt(i, m4);
    });
    pressure.computeBoundingSphere();
    group.add(pressure);
  }
  const ramp = FLOW.ramp.map((c) => new THREE.Color(c));

  let states = new Map<number, LaneLive>();
  const color = new THREE.Color();
  const apply = () => {
    frames.forEach((f, i) => {
      const live = states.get(f.laneId);
      const failed = live?.failed ?? false;
      const open = !failed && (live?.open ?? false);
      const st = statusOf.get(f.laneId);
      if (st) st.part.mesh.setColorAt(st.index, color.setHex(failed ? pal.armFailed : open ? pal.armOpen : pal.armClosed));
      const yaw = yawOf(f.u.x, f.u.y);
      place(blockers, i, f.tail, F + 0.86, yaw, !open && !failed ? new THREE.Vector3(1, 1, 2 * f.half) : zero);
      blockers.setColorAt(i, color.setHex(pal.armClosed));
      place(crosses, i, f.s, F, yaw, failed ? one : zero);
      if (pressure) {
        const cap = Math.max(1, lanes[i]?.capacity ?? 1);
        const u = (live?.queueLength ?? 0) / cap;
        if (failed) color.setHex(FLOW.ramp[4]).multiplyScalar(0.7);
        else if (!open) color.setRGB(0.08, 0.1, 0.14);
        else pressureColor(u, ramp, color).multiplyScalar(0.45 + 0.75 * Math.min(1, u));
        pressure.setColorAt(i, color);
      }
    });
    if (pressure?.instanceColor) pressure.instanceColor.needsUpdate = true;
    for (const p of statusParts) if (p.mesh.instanceColor) p.mesh.instanceColor.needsUpdate = true;
    blockers.instanceMatrix.needsUpdate = true;
    if (blockers.instanceColor) blockers.instanceColor.needsUpdate = true;
    crosses.instanceMatrix.needsUpdate = true;
    blockers.computeBoundingSphere();
    crosses.computeBoundingSphere();
  };
  apply();

  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  return {
    frames,
    setStates(list) {
      states = new Map(list.map((s) => [s.laneId, s]));
      apply();
    },
    setSelected(laneId) {
      const f = laneId === null ? undefined : frames.find((x) => x.laneId === laneId);
      if (!f) {
        selection.visible = false;
        return;
      }
      const len = Math.hypot(f.s.x - f.tail.x, f.s.y - f.tail.y) + 1.2;
      selection.position.set(f.tail.x - f.u.x * 0.4, LAYER.selection, f.tail.y - f.u.y * 0.4);
      selection.rotation.set(0, yawOf(f.u.x, f.u.y), 0);
      selection.scale.set(len, 1, 2 * f.half + 0.5);
      selection.visible = true;
    },
    pick(ray) {
      let best: { laneId: number; distance: number } | null = null;
      // The floor, and the height of the furniture (a click on a turnstile or an arch).
      for (const y of [F, F + 1]) {
        plane.constant = -y;
        if (!ray.intersectPlane(plane, hit)) continue;
        const r = nearestLane(frames, { x: hit.x, y: hit.z });
        if (r && (!best || r.distance < best.distance)) best = r;
      }
      return best ? best.laneId : null;
    },
  };
}

/** Colour on the pressure ramp for a queue at `u` of its lane's capacity (0 empty, 1 full). */
export function pressureColor(u: number, ramp: readonly THREE.Color[], out: THREE.Color): THREE.Color {
  const t = Math.max(0, Math.min(1, u)) * (ramp.length - 1);
  const i = Math.min(ramp.length - 2, Math.floor(t));
  return out.copy(ramp[i] as THREE.Color).lerp(ramp[i + 1] as THREE.Color, t - i);
}

/** Soft light across a corridor (bright in the middle, fading at the ropes and the two ends). */
function corridorGlowTexture(): THREE.DataTexture {
  const W = 16;
  const H = 32;
  const data = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H;
    const across = Math.sin(Math.PI * v) ** 1.5;
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W;
      const along = Math.min(1, u * 6, (1 - u) * 6);
      const a = Math.round(255 * across * along * 0.8);
      const o = (j * W + i) * 4;
      data[o] = a;
      data[o + 1] = a;
      data[o + 2] = a;
      data[o + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
