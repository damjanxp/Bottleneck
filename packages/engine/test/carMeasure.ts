/**
 * Measuring car realism tick by tick (D-083 R5, the owner's 3D complaints): overlapping car bodies,
 * cars off the road and aisle surface, jumps between ticks, and the order in which stalls fill.
 *
 * - A car body is a carLength × 1.8 m rectangle at the car's (x, y) with its heading (hx, hy).
 *   Every car on the map counts: driving, turning into or out of a stall, and parked.
 * - Off the road: a driving car (not turning into or out of a stall) whose centre is more than
 *   half a lane width plus `tolerance` from every lane centreline of the road network (lanes as the
 *   engine draws them, barrier approaches widened). "Off the surface" is the looser measure: further
 *   than the road's half width plus `tolerance` from every road or aisle centreline.
 */

import { AgentState, CarPhase, LANE_WIDTH, type Run } from "../src/index.ts";

export interface CarMeasure {
  ticks: number;
  /** Sum over ticks of overlapping pairs, the worst tick, and distinct pairs. */
  overlapPairTicks: number;
  maxOverlapPairs: number;
  distinctPairs: number;
  /** Overlapping pair-ticks by the phases of the two cars (e.g. "ToStall+Parked"). */
  overlapKinds: Record<string, number>;
  /** Driving car-ticks checked, and those off every lane / off the surface. */
  drivingChecked: number;
  offLane: number;
  offSurface: number;
  /** Driving car-ticks whose centre is off the roads, aisles and widened barrier approaches of the layout (what a view draws). */
  offDrawn: number;
  maxOffLane: number;
  /** Car-ticks that moved more than 1.5 × the fastest edge's distance per tick. */
  jumps: number;
  maxJump: number;
  /** Per lot: stall indices in the order they were first taken. */
  fillOrder: number[][];
  /** Per lot: the search time (entry barrier to parked, s) of each car, in the order they parked. */
  searchTimes: number[][];
  /** Every car that parked: its lot, stall and search time, in the order they parked. */
  parked: { car: number; lot: number; stall: number; search: number }[];
  examples: string[];
}

const PHASE_NAMES = Object.fromEntries(Object.entries(CarPhase).map(([k, v]) => [v, k])) as Record<number, string>;
const CAR_WIDTH = 1.8;

/** True if two car rectangles overlap by more than `eps` (separating axes). */
export function bodiesOverlap(ax: number, ay: number, ahx: number, ahy: number, bx: number, by: number, bhx: number, bhy: number, length: number, eps = 0.02): boolean {
  const hl = length / 2 - eps;
  const hw = CAR_WIDTH / 2 - eps;
  const dx = bx - ax;
  const dy = by - ay;
  if (dx * dx + dy * dy >= 4 * (hl * hl + hw * hw)) return false;
  const axes = [ahx, ahy, -ahy, ahx, bhx, bhy, -bhy, bhx];
  for (let k = 0; k < 8; k += 2) {
    const ux = axes[k] as number;
    const uy = axes[k + 1] as number;
    const ra = hl * Math.abs(ahx * ux + ahy * uy) + hw * Math.abs(-ahy * ux + ahx * uy);
    const rb = hl * Math.abs(bhx * ux + bhy * uy) + hw * Math.abs(-bhy * ux + bhx * uy);
    if (Math.abs(dx * ux + dy * uy) >= ra + rb) return false;
  }
  return true;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  const qx = ax + dx * t - px;
  const qy = ay + dy * t - py;
  return Math.sqrt(qx * qx + qy * qy);
}

interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Half width of the surface around this segment (centreline segments only), −1 for lane centrelines. */
  half: number;
}

/** Lane centrelines (offset like RoadNetwork.pointAt) and road centrelines of the run's network. */
function networkSegments(run: Run): { lanes: Seg[]; surface: Seg[] } {
  const net = run.debug.vehicles!.network;
  const lanes: Seg[] = [];
  const surface: Seg[] = [];
  for (const e of net.edges) {
    for (let k = 1; k < e.xs.length; k++) {
      const ax = e.xs[k - 1] as number;
      const ay = e.ys[k - 1] as number;
      const bx = e.xs[k] as number;
      const by = e.ys[k] as number;
      const len = Math.hypot(bx - ax, by - ay);
      if (len <= 0) continue;
      const hx = (bx - ax) / len;
      const hy = (by - ay) / len;
      surface.push({ ax, ay, bx, by, half: e.twoWay ? e.lanes * LANE_WIDTH : (e.lanes * LANE_WIDTH) / 2 });
      for (let l = 0; l < e.lanes; l++) {
        const side = e.twoWay ? (l + 0.5) * LANE_WIDTH : (l - (e.lanes - 1) / 2) * LANE_WIDTH;
        lanes.push({ ax: ax - hy * side, ay: ay + hx * side, bx: bx - hy * side, by: by + hx * side, half: -1 });
      }
    }
  }
  return { lanes, surface };
}

/** Steps the run to its end, measuring after every tick. `each` is called after the measurement. */
export function measureCars(run: Run, opts: { tolerance?: number; maxTicks?: number; each?: (run: Run) => void; exampleKind?: string } = {}): CarMeasure {
  const tol = opts.tolerance ?? 0.3;
  const world = run.debug.vehicles!;
  const cars = world.cars;
  const length = world.settings.carLength;
  const { lanes, surface } = networkSegments(run);
  const drawn: Seg[] = [];
  const layout = run.vehicleLayout!;
  const ox = run.debug.model.frame.originX;
  const oy = run.debug.model.frame.originY;
  const addDrawn = (pts: readonly { x: number; y: number }[], half: number) => {
    for (let k = 1; k < pts.length; k++) drawn.push({ ax: pts[k - 1]!.x - ox, ay: pts[k - 1]!.y - oy, bx: pts[k]!.x - ox, by: pts[k]!.y - oy, half });
  };
  for (const r of layout.roads) addDrawn(r.points, (Math.max(1, r.laneCount) * LANE_WIDTH * (r.direction === "twoWay" ? 2 : 1)) / 2);
  for (const a of layout.aisles) addDrawn(a.points, LANE_WIDTH);
  // Barrier approaches wider than their road are part of the drawn surface (VehicleLayout.approaches).
  for (const a of layout.approaches) addDrawn(a.points, a.width / 2);
  let vmax = 0;
  for (const e of world.network.edges) vmax = Math.max(vmax, e.speed);
  const jumpLimit = 1.5 * vmax * world.settings.tickSeconds + 0.5;
  const m: CarMeasure = {
    ticks: 0,
    overlapPairTicks: 0,
    maxOverlapPairs: 0,
    distinctPairs: 0,
    overlapKinds: {},
    drivingChecked: 0,
    offLane: 0,
    offSurface: 0,
    offDrawn: 0,
    maxOffLane: 0,
    jumps: 0,
    maxJump: 0,
    fillOrder: world.lots.map(() => []),
    searchTimes: world.lots.map(() => []),
    parked: [],
    examples: [],
  };
  const seenPairs = new Set<number>();
  const seenStall = world.lots.map((l) => new Uint8Array(l.stallCount));
  const parkedSeen = new Uint8Array(world.carCount);
  const n = world.carCount;
  const lastX = new Float64Array(n).fill(NaN);
  const lastY = new Float64Array(n).fill(NaN);
  const cell = 8;
  const grid = new Map<number, number[]>();
  const live: number[] = [];
  while (!run.done && (opts.maxTicks === undefined || m.ticks < opts.maxTicks)) {
    run.step();
    m.ticks++;
    live.length = 0;
    grid.clear();
    for (let c = 0; c < n; c++) {
      const st = cars.state[c];
      const onMap = st === AgentState.Driving || st === AgentState.Diverted || st === AgentState.Parked;
      if (!onMap || Number.isNaN(cars.x[c] as number) || cars.phase[c] === CarPhase.Backlog || cars.phase[c] === CarPhase.Done) {
        lastX[c] = NaN;
        continue;
      }
      live.push(c);
      const x = cars.x[c] as number;
      const y = cars.y[c] as number;
      const key = Math.floor(x / cell) * 100003 + Math.floor(y / cell);
      const list = grid.get(key);
      if (list === undefined) grid.set(key, [c]);
      else list.push(c);
      // Stall fill order.
      const phase = cars.phase[c] as number;
      if (phase === CarPhase.ParkingIn || phase === CarPhase.Parked) {
        const lot = cars.lot[c] as number;
        const s = cars.stall[c] as number;
        const seen = seenStall[lot] as Uint8Array;
        if (s >= 0 && seen[s] === 0) {
          seen[s] = 1;
          (m.fillOrder[lot] as number[]).push(s);
        }
        if (phase === CarPhase.Parked && parkedSeen[c] === 0) {
          parkedSeen[c] = 1;
          (m.searchTimes[lot] as number[]).push(run.time - (cars.passedEntryAt[c] as number));
          m.parked.push({ car: c, lot, stall: s, search: run.time - (cars.passedEntryAt[c] as number) });
        }
      }
      // Jumps between ticks.
      if (!Number.isNaN(lastX[c] as number) && phase !== CarPhase.Parked) {
        const d = Math.hypot(x - (lastX[c] as number), y - (lastY[c] as number));
        if (d > m.maxJump) m.maxJump = d;
        if (d > jumpLimit) {
          m.jumps++;
          if (m.examples.length < 30) m.examples.push(`jump t=${m.ticks} car ${c} ${PHASE_NAMES[phase]} ${d.toFixed(2)} m`);
        }
      }
      lastX[c] = x;
      lastY[c] = y;
      // Off the road.
      if ((st === AgentState.Driving || st === AgentState.Diverted) && phase !== CarPhase.ParkingIn && phase !== CarPhase.PullOut && phase !== CarPhase.Parked) {
        m.drivingChecked++;
        let dLane = Infinity;
        for (const s of lanes) {
          const d = segDist(x, y, s.ax, s.ay, s.bx, s.by);
          if (d < dLane) dLane = d;
        }
        let surfaceOk = false;
        for (const s of surface) {
          if (segDist(x, y, s.ax, s.ay, s.bx, s.by) <= s.half + tol) {
            surfaceOk = true;
            break;
          }
        }
        if (dLane > m.maxOffLane) m.maxOffLane = dLane;
        if (dLane > LANE_WIDTH / 2 + tol) {
          m.offLane++;
          if (m.examples.length < 30 && opts.exampleKind === undefined) m.examples.push(`offLane t=${m.ticks} car ${c} ${PHASE_NAMES[phase]} edge ${cars.edge[c]} pos ${(cars.pos[c] as number).toFixed(2)} prev ${cars.prevEdge[c]} d=${dLane.toFixed(2)}`);
        }
        if (!surfaceOk) m.offSurface++;
        let drawnOk = false;
        for (const s of drawn) {
          if (segDist(x, y, s.ax, s.ay, s.bx, s.by) <= s.half + tol) {
            drawnOk = true;
            break;
          }
        }
        if (!drawnOk) m.offDrawn++;
      }
    }
    // Overlapping pairs (neighbouring grid cells).
    let pairs = 0;
    for (const a of live) {
      const ax = cars.x[a] as number;
      const ay = cars.y[a] as number;
      const gx = Math.floor(ax / cell);
      const gy = Math.floor(ay / cell);
      for (let ix = -1; ix <= 1; ix++) {
        for (let iy = -1; iy <= 1; iy++) {
          const list = grid.get((gx + ix) * 100003 + gy + iy);
          if (list === undefined) continue;
          for (const b of list) {
            if (b <= a) continue;
            if (!bodiesOverlap(ax, ay, cars.hx[a] as number, cars.hy[a] as number, cars.x[b] as number, cars.y[b] as number, cars.hx[b] as number, cars.hy[b] as number, length)) continue;
            pairs++;
            const pa = PHASE_NAMES[cars.phase[a] as number] as string;
            const pb = PHASE_NAMES[cars.phase[b] as number] as string;
            const kind = pa < pb ? `${pa}+${pb}` : `${pb}+${pa}`;
            m.overlapKinds[kind] = (m.overlapKinds[kind] ?? 0) + 1;
            const key = a * 1_000_003 + b;
            if (!seenPairs.has(key)) {
              seenPairs.add(key);
              if (m.examples.length < 30 && (opts.exampleKind === undefined || kind === opts.exampleKind)) m.examples.push(`overlap t=${m.ticks} cars ${a}/${b} ${kind} edges ${cars.edge[a]}@${(cars.pos[a] as number).toFixed(1)}(prev ${cars.prevEdge[a]}) ${cars.edge[b]}@${(cars.pos[b] as number).toFixed(1)}(prev ${cars.prevEdge[b]}) d=${Math.hypot(ax - (cars.x[b] as number), ay - (cars.y[b] as number)).toFixed(2)}`);
            }
          }
        }
      }
    }
    m.overlapPairTicks += pairs;
    if (pairs > m.maxOverlapPairs) m.maxOverlapPairs = pairs;
    opts.each?.(run);
  }
  m.distinctPairs = seenPairs.size;
  return m;
}

/** Spearman rank correlation of two equally long lists of numbers (ties get their mean rank). */
export function spearman(a: readonly number[], b: readonly number[]): number {
  const rank = (v: readonly number[]) => {
    const idx = v.map((_, i) => i).sort((i, j) => (v[i] as number) - (v[j] as number) || i - j);
    const r = new Array<number>(v.length);
    for (let k = 0; k < idx.length; ) {
      let e = k;
      while (e + 1 < idx.length && v[idx[e + 1] as number] === v[idx[k] as number]) e++;
      for (let q = k; q <= e; q++) r[idx[q] as number] = (k + e) / 2;
      k = e + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const n = a.length;
  const ma = ra.reduce((s, x) => s + x, 0) / n;
  const mb = rb.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += ((ra[i] as number) - ma) * ((rb[i] as number) - mb);
    da += ((ra[i] as number) - ma) ** 2;
    db += ((rb[i] as number) - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 1;
}

/** A one-line summary for logs. */
export function summary(name: string, m: CarMeasure): string {
  const kinds = Object.entries(m.overlapKinds)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}:${v}`)
    .join(" ");
  return `${name}: ticks=${m.ticks} overlapPairTicks=${m.overlapPairTicks} maxPerTick=${m.maxOverlapPairs} distinctPairs=${m.distinctPairs} | driving=${m.drivingChecked} offLane=${m.offLane} (max ${m.maxOffLane.toFixed(2)} m) offSurface=${m.offSurface} offDrawn=${m.offDrawn} | jumps=${m.jumps} (max ${m.maxJump.toFixed(2)} m)\n    kinds: ${kinds}`;
}
