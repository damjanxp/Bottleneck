/**
 * The landing page's 3D scroll story (D-082): the Belgrade Fair concert venue (real geometry from
 * the example venue, simplified) with one glowing dot per person, replaying the precomputed engine
 * runs in traceData.ts. Its own lazily loaded module: it never touches the app's renderers.
 *
 * Venue metres map to scene units as X = (x - 160) / 2, Z = (y - 70) / 2, Y up.
 * Performance: pixel ratio capped at 1.75, one Points draw for every person, the loop runs only
 * while the stage is on screen and the tab is visible, and under reduced motion it renders still
 * frames on demand (no loop, no camera drift).
 */

import * as THREE from "three";
import type { Venue } from "@bottleneck/schema";
import { SERVICE_SECONDS, TRACES, sampleTrace, sum, waitMinutes, type LaneChoice, type Moment } from "./model.ts";

export interface StoryFrame {
  /** Scenario time, seconds from the event start. */
  t: number;
  lanes: LaneChoice;
  /** False before the crowd arrives (the empty venue). */
  crowd: boolean;
  /** Continuous story position 0..4 (step + progress within it), for the camera. */
  camera: number;
}

export interface SceneLabel {
  el: HTMLElement;
  /** Venue coordinates (metres) and height above the ground (scene units). */
  x: number;
  y: number;
  h: number;
}

export interface LandingScene {
  setFrame(frame: StoryFrame): void;
  /** Pointer position over the stage, -1..1 on each axis. */
  setPointer(x: number, y: number): void;
  resize(width: number, height: number): void;
  /** Runs the animation loop while true (on screen and the tab visible). */
  setActive(active: boolean): void;
  dispose(): void;
}

const MAX_POINTS = 7600;
const COLORS = {
  ground: 0x05070d,
  grid: 0x1a2440,
  line: 0x2b3a60,
  accent: 0x22d3ee,
  violet: 0xa78bfa,
  wall: 0x0b1020,
  fg: 0xe6edf7,
};
/** The pressure ramp p0..p4 and the waits (minutes) where each colour is reached. */
const RAMP = [0x22d3ee, 0x5eead4, 0xfbbf24, 0xfb923c, 0xfb4d7a].map((c) => new THREE.Color(c));
const RAMP_AT = [0, 1, 3, 8, 15];

function rampColor(minutes: number, out: THREE.Color): THREE.Color {
  if (minutes <= 0) return out.copy(RAMP[0] as THREE.Color);
  for (let i = 1; i < RAMP_AT.length; i++) {
    const hi = RAMP_AT[i] as number;
    if (minutes <= hi) {
      const lo = RAMP_AT[i - 1] as number;
      return out.copy(RAMP[i - 1] as THREE.Color).lerp(RAMP[i] as THREE.Color, (minutes - lo) / (hi - lo));
    }
  }
  return out.copy(RAMP[4] as THREE.Color);
}

/** A small integer hash to 0..1 (stable jitter and phases, no Math.random). */
function hash(n: number, salt = 0): number {
  let h = (n * 374761393 + salt * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const sx = (x: number) => (x - 160) / 2;
const sz = (y: number) => (y - 70) / 2;

type P2 = { x: number; y: number };

/** Grid cells in a rectangle (venue metres), nearest to `origin` first: where a growing crowd stands. */
function cells(x0: number, x1: number, y0: number, y1: number, step: number, origin: P2, yWeight: number, skip?: (p: P2) => boolean): P2[] {
  const out: (P2 & { d: number })[] = [];
  let k = 0;
  for (let x = x0; x <= x1; x += step)
    for (let y = y0; y <= y1; y += step) {
      const p = { x: x + (hash(k, 1) - 0.5) * step * 0.5, y: y + (hash(k, 2) - 0.5) * step * 0.5 };
      k++;
      if (skip?.(p)) continue;
      const dx = origin.x - p.x;
      const dy = (origin.y - p.y) * yWeight;
      out.push({ ...p, d: dx * dx + dy * dy + hash(k, 3) * 0.6 });
    }
  return out.sort((a, b) => a.d - b.d);
}

function line(points: P2[], color: number, opacity: number, closed = false, y = 0.02): THREE.Line {
  const g = new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(sx(p.x), y, sz(p.y))));
  const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
  return closed ? new THREE.LineLoop(g, m) : new THREE.Line(g, m);
}

/** An extruded block from a venue polygon (walls, the kiosk, the hall) with glowing edges. */
function block(poly: P2[], height: number, fill: number, fillOpacity: number, edge: number, edgeOpacity: number): THREE.Group {
  const shape = new THREE.Shape(poly.map((p) => new THREE.Vector2(sx(p.x), -sz(p.y))));
  const geo = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
  geo.rotateX(-Math.PI / 2);
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: fill, transparent: fillOpacity < 1, opacity: fillOpacity, depthWrite: fillOpacity >= 1 })));
  group.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: edge, transparent: true, opacity: edgeOpacity })));
  return group;
}

const VERTEX = /* glsl */ `
attribute vec3 aColor;
attribute float aSize;
uniform float uScale;
varying vec3 vColor;
void main() {
  vColor = aColor;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = max(1.5, aSize * uScale / -mv.z);
  gl_Position = projectionMatrix * mv;
}`;
const FRAGMENT = /* glsl */ `
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float core = smoothstep(0.5, 0.18, d);
  gl_FragColor = vec4(vColor * (0.65 + 0.6 * core), core);
}`;

/** Camera poses per story step: position and look-at, in scene units. */
const POSES = [
  { pos: [-30, 105, 92], at: [-6, 0, 2] },
  { pos: [-62, 46, 52], at: [-8, 0, 4] },
  { pos: [-4, 32, 42], at: [22, 0, -3] },
  { pos: [-12, 42, 54], at: [24, 0, -3] },
] as const;

export function createLandingScene(canvas: HTMLCanvasElement, venue: Venue, labels: SceneLabel[], reducedMotion: boolean): LandingScene | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "low-power" });
  } catch {
    return null; // No WebGL: the page shows its still fallback.
  }
  renderer.setPixelRatio(Math.min(1.75, window.devicePixelRatio || 1));
  renderer.setClearColor(COLORS.ground, 1);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(COLORS.ground, 90, 230);
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 600);

  // ---- The venue, from the example venue's geometry.
  const grid = new THREE.GridHelper(240, 120, COLORS.grid, COLORS.grid);
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = 0.55;
  grid.position.set(0, 0, 0);
  scene.add(grid);

  const polyOf = (p: { outer: P2[] } | undefined) => p?.outer ?? [];
  for (const area of venue.walkableAreas ?? []) if (area.id !== "plaza") scene.add(line(polyOf(area.polygon), COLORS.accent, 0.22, true));
  for (const o of venue.obstacles ?? []) {
    if (o.id.startsWith("exit-road")) continue; // car park roads: not part of this story
    scene.add(block(polyOf(o.polygon), o.id === "kiosk" ? 1.6 : 1.1, COLORS.wall, 1, o.id === "kiosk" ? COLORS.line : COLORS.accent, o.id === "kiosk" ? 0.8 : 0.45));
  }
  const hall = venue.destinations?.[0];
  const hallPoly = polyOf(hall?.area);
  if (hallPoly.length) scene.add(block(hallPoly, 5, 0x111830, 0.35, COLORS.violet, 0.75));

  // Sources (tram, bus, street) and faint flow lines converging on the bag check.
  const screen = venue.screeningStages?.[0];
  const gate = venue.gateGroups?.[0];
  const screenX = screen ? (screen.line.a.x + screen.line.b.x) / 2 : 185;
  const gateX = gate ? (gate.line.a.x + gate.line.b.x) / 2 : 210;
  const midY = screen ? (screen.line.a.y + screen.line.b.y) / 2 : 70;
  const sources = (venue.sources ?? []).map((s) => ({ x: s.position.x, y: s.position.y, share: s.share ?? 1 }));
  const shareTotal = sources.reduce((a, s) => a + s.share, 0) || 1;
  for (const s of sources) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.5, 40), new THREE.MeshBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.8, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(sx(s.x), 0.05, sz(s.y));
    scene.add(ring);
    const beam = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(sx(s.x), 0, sz(s.y)), new THREE.Vector3(sx(s.x), 7, sz(s.y))]), new THREE.LineBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.5 }));
    scene.add(beam);
    const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(sx(s.x), 0.03, sz(s.y)), new THREE.Vector3(sx((s.x + screenX) / 2), 0.03, sz((s.y + midY * 2) / 3)), new THREE.Vector3(sx(screenX - 2), 0.03, sz(midY)));
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve.getPoints(48)), new THREE.LineBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.16 })));
  }

  // Lane posts and a light per lane, pooled (3 or 5 bag-check lanes, 4 or 6 turnstile lanes).
  const lights: { stage: "screening" | "gate"; mesh: THREE.Mesh }[] = [];
  const posts: { stage: "screening" | "gate"; mesh: THREE.Mesh }[] = [];
  const postGeo = new THREE.BoxGeometry(0.18, 1.3, 1.2);
  const lightGeo = new THREE.BoxGeometry(0.5, 0.12, 0.5);
  const postMat = new THREE.MeshBasicMaterial({ color: 0x9aa8c2 });
  for (const stage of ["screening", "gate"] as const) {
    for (let i = 0; i < 7; i++) {
      const m = new THREE.Mesh(postGeo, postMat);
      scene.add(m);
      posts.push({ stage, mesh: m });
    }
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(lightGeo, new THREE.MeshBasicMaterial({ color: COLORS.accent }));
      scene.add(m);
      lights.push({ stage, mesh: m });
    }
  }
  /** Lane centres (venue y) for n lanes across a stage line, at least 1.3 m per lane. */
  const laneYs = (n: number, l: { a: P2; b: P2 } | undefined) => {
    const lo = Math.min(l?.a.y ?? midY - 3, l?.b.y ?? midY + 3);
    const hi = Math.max(l?.a.y ?? midY - 3, l?.b.y ?? midY + 3);
    const width = Math.max(hi - lo, n * 1.3);
    const c = (lo + hi) / 2;
    return Array.from({ length: n }, (_, k) => c - width / 2 + ((k + 0.5) * width) / n);
  };

  // ---- People: one point each.
  const positions = new Float32Array(MAX_POINTS * 3);
  const colors = new Float32Array(MAX_POINTS * 3);
  const sizes = new Float32Array(MAX_POINTS);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1).setUsage(THREE.DynamicDrawUsage));
  const uScale = { value: 400 };
  const material = new THREE.ShaderMaterial({ vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: { uScale }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const points = new THREE.Points(geo, material);
  points.frustumCulled = false;
  scene.add(points);

  const screenFile = Math.floor((screen?.queueLength ?? 15) / 0.75);
  const gateFile = Math.floor((gate?.queueLength ?? 10) / 0.75);
  const screenCells = cells(96, screenX - 1 - screenFile * 0.75, 2, 138, 0.8, { x: screenX - 1 - screenFile * 0.75, y: midY }, 0.75, (p) => p.x > 78 && p.x < 102 && p.y > 58 && p.y < 82);
  const gateCells = cells(191, gateX - 1.2 - gateFile * 0.75, 2, 138, 0.8, { x: gateX - 1 - gateFile * 0.75, y: midY }, 0.55);
  const hallBox = hallPoly.length ? { x0: Math.min(...hallPoly.map((p) => p.x)), x1: Math.max(...hallPoly.map((p) => p.x)), y0: Math.min(...hallPoly.map((p) => p.y)), y1: Math.max(...hallPoly.map((p) => p.y)) } : { x0: 250, x1: 290, y0: 30, y1: 110 };
  const hallCells = cells(hallBox.x0 + 1, hallBox.x1 - 1, hallBox.y0 + 1, hallBox.y1 - 1, 0.75, { x: hallBox.x1, y: (hallBox.y0 + hallBox.y1) / 2 }, 1);

  // ---- State.
  let frame: StoryFrame = { t: -5400, lanes: 3, crowd: false, camera: 0 };
  const shown = { screening: [0, 0, 0, 0, 0, 0], gate: [0, 0, 0, 0, 0, 0], walking: 0, inside: 0, entering: 0 };
  let target: Moment = sampleTrace(TRACES[3], -5400);
  const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
  const cam = { pos: new THREE.Vector3(...POSES[0].pos), at: new THREE.Vector3(...POSES[0].at) };
  let width = 1;
  let height = 1;
  let active = false;
  let raf = 0;
  let last = performance.now();
  let clockT = 0; // animation seconds (walkers move along their paths)
  const tmp = new THREE.Color();
  const tmpV = new THREE.Vector3();

  const poseAt = (c: number) => {
    const i = Math.max(0, Math.min(POSES.length - 1, Math.floor(c)));
    const j = Math.min(POSES.length - 1, i + 1);
    const f = c - i;
    const w = f < 0.55 ? 0 : (f - 0.55) / 0.45;
    const e = w * w * (3 - 2 * w);
    const a = POSES[i] ?? POSES[0];
    const b = POSES[j] ?? POSES[0];
    return {
      pos: new THREE.Vector3(...a.pos).lerp(new THREE.Vector3(...b.pos), e),
      at: new THREE.Vector3(...a.at).lerp(new THREE.Vector3(...b.at), e),
    };
  };

  const ease = (dt: number, rate: number) => (reducedMotion ? 1 : 1 - Math.exp(-dt * rate));

  function update(dt: number): void {
    // Ease the shown numbers towards the trace (so switching 3 → 5 lanes visibly clears the jam).
    const k = ease(dt, 2.2);
    const crowd = frame.crowd ? 1 : 0;
    for (const stage of ["screening", "gate"] as const) {
      const tgt = target[stage];
      const cur = shown[stage];
      for (let i = 0; i < cur.length; i++) cur[i] = (cur[i] ?? 0) + ((tgt[i] ?? 0) * crowd - (cur[i] ?? 0)) * k;
    }
    shown.walking += (target.walking * crowd - shown.walking) * k;
    shown.inside += (target.inside * crowd - shown.inside) * k;
    shown.entering += (target.entering * crowd - shown.entering) * k;

    // Camera: the story pose plus a little drift towards the pointer.
    const pose = poseAt(frame.camera);
    const kc = ease(dt, 3);
    pointer.sx += (pointer.x - pointer.sx) * ease(dt, 4);
    pointer.sy += (pointer.y - pointer.sy) * ease(dt, 4);
    const drift = reducedMotion ? 0 : 1;
    cam.pos.lerp(tmpV.copy(pose.pos).add(new THREE.Vector3(pointer.sx * 6 * drift, -pointer.sy * 4 * drift, 0)), kc);
    cam.at.lerp(pose.at, kc);
    camera.position.copy(cam.pos);
    camera.lookAt(cam.at);
  }

  function fillPoints(): void {
    let n = 0;
    const put = (x: number, y: number, h: number, c: THREE.Color, size: number) => {
      if (n >= MAX_POINTS) return;
      positions[n * 3] = sx(x);
      positions[n * 3 + 1] = h;
      positions[n * 3 + 2] = sz(y);
      colors[n * 3] = c.r;
      colors[n * 3 + 1] = c.g;
      colors[n * 3 + 2] = c.b;
      sizes[n] = size;
      n++;
    };
    const lanesShown = { screening: target.screening.length, gate: target.gate.length };

    // Queues: a single file per lane, the overflow as a crowd in front of the stage.
    const stages = [
      { key: "screening" as const, x: screenX, file: screenFile, cells: screenCells, line: screen?.line, service: SERVICE_SECONDS.screening },
      { key: "gate" as const, x: gateX, file: gateFile, cells: gateCells, line: gate?.line, service: SERVICE_SECONDS.gate },
    ];
    for (const st of stages) {
      const nLanes = lanesShown[st.key];
      const queues = shown[st.key].slice(0, nLanes);
      const ys = laneYs(nLanes, st.line);
      const stageWait = waitMinutes(queues, st.service);
      let overflow = 0;
      queues.forEach((q, l) => {
        const people = Math.round(q);
        const laneWait = (q * st.service) / 60;
        rampColor(laneWait, tmp);
        for (let j = 0; j < Math.min(people, st.file); j++) put(st.x - 0.9 - j * 0.75, (ys[l] ?? midY) + (hash(j, l + 7) - 0.5) * 0.25, 0.35, tmp, 0.75);
        overflow += Math.max(0, people - st.file);
      });
      rampColor(stageWait, tmp);
      for (let j = 0; j < Math.min(overflow, st.cells.length); j++) {
        const c = st.cells[j] as P2;
        put(c.x, c.y, 0.35, tmp, 0.72);
      }
      // Lane lights and posts.
      const pool = lights.filter((x) => x.stage === st.key);
      pool.forEach((li, i) => {
        li.mesh.visible = i < nLanes;
        if (i >= nLanes) return;
        li.mesh.position.set(sx(st.x), 1.45, sz(ys[i] ?? midY));
        rampColor(((queues[i] ?? 0) * st.service) / 60, (li.mesh.material as THREE.MeshBasicMaterial).color);
      });
      const postPool = posts.filter((x) => x.stage === st.key);
      const step = nLanes > 1 ? (ys[1] ?? 0) - (ys[0] ?? 0) : 1.3;
      postPool.forEach((p, i) => {
        p.mesh.visible = i <= nLanes;
        if (i > nLanes) return;
        p.mesh.position.set(sx(st.x), 0.65, sz((ys[0] ?? midY) - step / 2 + i * step));
      });
    }

    // Walkers from the tram, the bus and the street to the back of the bag-check crowd.
    const screenOverflow = Math.max(0, Math.round(sum(shown.screening.slice(0, lanesShown.screening))) - screenFile * lanesShown.screening);
    const front = screenCells[Math.min(screenCells.length - 1, screenOverflow)] ?? { x: screenX - 12, y: midY };
    const enteringWalkers = Math.min(400, shown.entering * 26);
    const approach = Math.min(900, Math.max(0, shown.walking - enteringWalkers));
    const walkColor = tmp.setRGB(0.55, 0.82, 0.95).clone();
    for (let i = 0; i < Math.round(approach); i++) {
      const r = hash(i, 11) * shareTotal;
      let acc = 0;
      let src = sources[0] ?? { x: 10, y: 70, share: 1 };
      for (const s of sources) {
        acc += s.share;
        if (r <= acc) {
          src = s;
          break;
        }
      }
      const tx = Math.min(front.x, screenX - 2) - 2;
      const length = Math.hypot(tx - src.x, midY - src.y) || 1;
      const u = (hash(i, 12) + (clockT * 8) / length) % 1;
      const off = (hash(i, 13) - 0.5) * 9 * (1 - u * 0.8);
      // Quadratic Bézier: start, a control point pulled towards the centre line, the target.
      const cx = (src.x + tx) / 2;
      const cy = (src.y + midY * 2) / 3;
      const a = (1 - u) * (1 - u);
      const b = 2 * (1 - u) * u;
      const c = u * u;
      put(a * src.x + b * cx + c * tx, a * src.y + b * cy + c * (front.y + (hash(i, 14) - 0.5) * 6) + off, 0.35, walkColor, 0.62);
    }
    // Through the turnstiles and on to the hall.
    for (let i = 0; i < Math.round(enteringWalkers); i++) {
      const u = (hash(i, 21) + clockT * 0.22) % 1;
      const ty = hallBox.y0 + 4 + hash(i, 22) * (hallBox.y1 - hallBox.y0 - 8);
      put(gateX + 2 + (hallBox.x0 - gateX - 2) * u, midY + (ty - midY) * u * u, 0.35, rampColor(0, tmp), 0.6);
    }
    // Inside the hall: filling from the stage end.
    const insideColor = tmp.setRGB(0.42, 0.36, 0.78).clone();
    for (let i = 0; i < Math.min(Math.round(shown.inside), hallCells.length); i++) {
      const c = hallCells[i] as P2;
      put(c.x, c.y, 0.3, insideColor, 0.5);
    }

    geo.setDrawRange(0, n);
    (geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (geo.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (geo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
  }

  function placeLabels(): void {
    for (const l of labels) {
      tmpV.set(sx(l.x), l.h, sz(l.y)).project(camera);
      const visible = tmpV.z < 1 && Math.abs(tmpV.x) < 1.1 && Math.abs(tmpV.y) < 1.1;
      l.el.style.opacity = visible ? "1" : "0";
      l.el.style.transform = `translate(${((tmpV.x + 1) / 2) * width}px, ${((1 - tmpV.y) / 2) * height}px) translate(-50%, -100%)`;
    }
  }

  function render(dt: number): void {
    update(dt);
    fillPoints();
    renderer.render(scene, camera);
    placeLabels();
  }

  function loop(now: number): void {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    clockT += dt;
    render(dt);
    raf = active ? requestAnimationFrame(loop) : 0;
  }

  const kick = () => {
    if (reducedMotion) render(1);
    else if (active && raf === 0) {
      last = performance.now();
      raf = requestAnimationFrame(loop);
    }
  };

  return {
    setFrame(f) {
      frame = f;
      target = sampleTrace(TRACES[f.lanes], f.t);
      if (reducedMotion || !active) render(1);
    },
    setPointer(x, y) {
      pointer.x = Math.max(-1, Math.min(1, x));
      pointer.y = Math.max(-1, Math.min(1, y));
    },
    resize(w, h) {
      width = Math.max(1, w);
      height = Math.max(1, h);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      // Narrow screens: widen the view so the venue still fits.
      camera.fov = width < 700 ? 52 : 38;
      camera.updateProjectionMatrix();
      uScale.value = (height * renderer.getPixelRatio()) / (2 * Math.tan((camera.fov * Math.PI) / 360));
      render(reducedMotion ? 1 : 0);
    },
    setActive(on) {
      if (active === on) return;
      active = on && !reducedMotion;
      if (!active && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      kick();
    },
    dispose() {
      active = false;
      if (raf) cancelAnimationFrame(raf);
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
        else mat?.dispose();
      });
      renderer.dispose();
    },
  };
}
