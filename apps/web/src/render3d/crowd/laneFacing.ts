/**
 * Which way people waiting or being served face (pure, no three.js): a person queuing faces along
 * the nearest lane's queue (tail → head; at the head, toward the service point), a person in
 * service faces the nearest service point. Lanes are bucketed in a coarse grid so the lookup is a
 * few segment tests per person.
 */

import type { LaneLayout } from "@bottleneck/engine";

/** Grid cell size (metres). */
const CELL = 4;
/** Lanes are found up to this far from their queue segment or service point (metres). */
const REACH = 4;
/** Within this distance of the queue head a person faces the service point (metres). */
const HEAD_ZONE = 0.6;

interface LaneGeo {
  tx: number;
  ty: number;
  hx: number;
  hy: number;
  sx: number;
  sy: number;
  /** Unit queue direction (tail → head, or head → service for a zero-length queue). */
  dx: number;
  dy: number;
}

export class LaneFacing {
  private lanes: LaneGeo[] = [];
  private readonly cells = new Map<number, number[]>();

  get size(): number {
    return this.lanes.length;
  }

  setLanes(lanes: readonly LaneLayout[]): void {
    this.lanes = [];
    this.cells.clear();
    // Sort by lane id: iteration order then never depends on the caller's array order.
    const sorted = [...lanes].sort((a, b) => a.laneId - b.laneId);
    for (const l of sorted) {
      let dx = l.queueHead.x - l.queueTail.x;
      let dy = l.queueHead.y - l.queueTail.y;
      let len = Math.sqrt(dx * dx + dy * dy);
      if (len < 0.05) {
        dx = l.service.x - l.queueHead.x;
        dy = l.service.y - l.queueHead.y;
        len = Math.sqrt(dx * dx + dy * dy);
      }
      if (len < 1e-6) {
        dx = 0;
        dy = 1;
        len = 1;
      }
      const idx = this.lanes.length;
      this.lanes.push({ tx: l.queueTail.x, ty: l.queueTail.y, hx: l.queueHead.x, hy: l.queueHead.y, sx: l.service.x, sy: l.service.y, dx: dx / len, dy: dy / len });
      const minX = Math.min(l.queueTail.x, l.queueHead.x, l.service.x) - REACH;
      const maxX = Math.max(l.queueTail.x, l.queueHead.x, l.service.x) + REACH;
      const minY = Math.min(l.queueTail.y, l.queueHead.y, l.service.y) - REACH;
      const maxY = Math.max(l.queueTail.y, l.queueHead.y, l.service.y) + REACH;
      for (let cx = Math.floor(minX / CELL); cx <= Math.floor(maxX / CELL); cx++) {
        for (let cy = Math.floor(minY / CELL); cy <= Math.floor(maxY / CELL); cy++) {
          const key = cellKey(cx, cy);
          const list = this.cells.get(key);
          if (list) list.push(idx);
          else this.cells.set(key, [idx]);
        }
      }
    }
  }

  /**
   * Facing for a person queuing at (x, y): writes a unit vector into out[0], out[1] and returns
   * true, or returns false when there are no lanes.
   */
  queueFacing(x: number, y: number, out: Float32Array | number[]): boolean {
    const k = this.nearest(x, y, false);
    if (k < 0) return false;
    const l = this.lanes[k] as LaneGeo;
    const ex = x - l.hx;
    const ey = y - l.hy;
    if (ex * ex + ey * ey < HEAD_ZONE * HEAD_ZONE) return this.towardService(l, x, y, out);
    out[0] = l.dx;
    out[1] = l.dy;
    return true;
  }

  /** Facing for a person in service at (x, y): toward the nearest service point. */
  serviceFacing(x: number, y: number, out: Float32Array | number[]): boolean {
    const k = this.nearest(x, y, true);
    if (k < 0) return false;
    return this.towardService(this.lanes[k] as LaneGeo, x, y, out);
  }

  private towardService(l: LaneGeo, x: number, y: number, out: Float32Array | number[]): boolean {
    const dx = l.sx - x;
    const dy = l.sy - y;
    const d2 = dx * dx + dy * dy;
    if (d2 < 0.05 * 0.05) {
      out[0] = l.dx;
      out[1] = l.dy;
    } else {
      const inv = 1 / Math.sqrt(d2);
      out[0] = dx * inv;
      out[1] = dy * inv;
    }
    return true;
  }

  /** Index of the nearest lane: by distance to its queue segment, or to its service point. */
  private nearest(x: number, y: number, service: boolean): number {
    if (this.lanes.length === 0) return -1;
    const list = this.cells.get(cellKey(Math.floor(x / CELL), Math.floor(y / CELL)));
    let best = -1;
    let bestD = Infinity;
    const n = list ? list.length : this.lanes.length;
    for (let j = 0; j < n; j++) {
      const k = list ? (list[j] as number) : j;
      const l = this.lanes[k] as LaneGeo;
      const d = service ? dist2(x, y, l.sx, l.sy) : segDist2(x, y, l.tx, l.ty, l.hx, l.hy);
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    }
    return best;
  }
}

function cellKey(cx: number, cy: number): number {
  return (cx + 32768) * 65536 + (cy + 32768);
}

function dist2(x: number, y: number, ax: number, ay: number): number {
  const dx = x - ax;
  const dy = y - ay;
  return dx * dx + dy * dy;
}

function segDist2(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy;
  let t = l2 > 0 ? ((x - ax) * vx + (y - ay) * vy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return dist2(x, y, ax + vx * t, ay + vy * t);
}
