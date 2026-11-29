/**
 * Editing a car park's settings (D-075): how its barriers work, where drivers pay, which stall a car
 * takes and what happens when it is full. Pure: each function returns a new venue.
 */

import type { ParkingLot, PayStation, Point, Venue, VehicleBarrier } from "@bottleneck/schema";

export type ServiceType = VehicleBarrier["serviceType"];
export type PaymentMode = NonNullable<ParkingLot["paymentMode"]>;
export type StallChoice = NonNullable<ParkingLot["stallChoice"]>;
export type OverflowRule = NonNullable<ParkingLot["overflow"]>["rule"];

export const SERVICE_TYPES: readonly ServiceType[] = ["ticket", "plate", "card", "payAtBarrier"];
export const PAYMENT_MODES: readonly PaymentMode[] = ["prepaid", "payAtBarrier", "payStation"];
export const STALL_CHOICES: readonly StallChoice[] = ["nearestWalkingExit", "nearestEntry"];
export const OVERFLOW_RULES: readonly OverflowRule[] = ["divert", "queue", "leave"];

export interface LotSettings {
  lot: ParkingLot;
  stalls: number;
  entry: VehicleBarrier[];
  exit: VehicleBarrier[];
}

export function stallCount(l: ParkingLot): number {
  return (l.stallRows ?? []).reduce((n, r) => n + r.count * (r.side === "both" ? 2 : 1), 0) + (l.stalls?.length ?? 0);
}

export function lotSettings(v: Venue, id: string): LotSettings | null {
  const lot = (v.parkingLots ?? []).find((l) => l.id === id);
  if (!lot) return null;
  const barriers = v.vehicleBarriers ?? [];
  const pick = (ids: readonly string[]) => ids.flatMap((b) => barriers.filter((x) => x.id === b));
  return { lot, stalls: stallCount(lot), entry: pick(lot.entryBarrierIds), exit: pick(lot.exitBarrierIds) };
}

export function updateLot(v: Venue, id: string, patch: Partial<ParkingLot>): Venue {
  return { ...v, parkingLots: (v.parkingLots ?? []).map((l) => (l.id === id ? { ...l, ...patch } : l)) };
}

/** Changes every entry (or exit) barrier of a lot. A plate barrier keeps its misread settings; others drop them. */
export function updateLotBarriers(v: Venue, lotId: string, kind: "entry" | "exit", patch: { serviceType?: ServiceType; laneCount?: number }): Venue {
  const s = lotSettings(v, lotId);
  if (!s) return v;
  const ids = new Set((kind === "entry" ? s.entry : s.exit).map((b) => b.id));
  const laneCount = patch.laneCount === undefined ? undefined : Math.max(1, Math.min(8, Math.round(patch.laneCount)));
  return {
    ...v,
    vehicleBarriers: (v.vehicleBarriers ?? []).map((b) => {
      if (!ids.has(b.id)) return b;
      const next: VehicleBarrier = { ...b, ...(patch.serviceType ? { serviceType: patch.serviceType } : {}), ...(laneCount ? { laneCount } : {}) };
      if (patch.serviceType && patch.serviceType !== b.serviceType) {
        // A service time set for the old kind would not fit the new one.
        delete next.serviceTime;
        if (patch.serviceType !== "plate") delete next.misread;
      }
      return next;
    }),
  };
}

export function setOverflow(v: Venue, lotId: string, rule: OverflowRule, divertTo?: string): Venue {
  if (rule !== "divert") return updateLot(v, lotId, { overflow: { rule } });
  const others = (v.parkingLots ?? []).filter((l) => l.id !== lotId);
  const to = others.find((l) => l.id === divertTo) ?? [...others].sort((a, b) => stallCount(b) - stallCount(a))[0];
  return updateLot(v, lotId, { overflow: to ? { rule, divertTo: to.id } : { rule: "leave" } });
}

const centroid = (ring: readonly Point[]): Point => ({ x: ring.reduce((s, p) => s + p.x, 0) / ring.length, y: ring.reduce((s, p) => s + p.y, 0) / ring.length });
const r2 = (p: Point): Point => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 });

/**
 * A pay station for a lot: 2 machines on a 6 m line, 5 m outside the walking exit, facing the car
 * park (people pass from the venue side towards the lot, so the queue forms on the venue side).
 */
export function defaultPayStation(lot: ParkingLot, id: string): PayStation {
  const c = centroid(lot.outline.outer);
  const w = lot.walkingExit;
  let dx = w.x - c.x;
  let dy = w.y - c.y;
  const l = Math.hypot(dx, dy) || 1;
  dx /= l;
  dy /= l;
  // Centre 5 m out from the walking exit; the line runs across that direction.
  const m = { x: w.x + dx * 5, y: w.y + dy * 5 };
  const tx = -dy;
  const ty = dx;
  // Inside (right of a→b, y down) must point back towards the lot: cross(b − a, lot − m) > 0.
  let a = { x: m.x - tx * 3, y: m.y - ty * 3 };
  let b = { x: m.x + tx * 3, y: m.y + ty * 3 };
  if ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) < 0) [a, b] = [b, a];
  return { id, name: `${lot.name}: pay machines`, line: { a: r2(a), b: r2(b) }, laneCount: 2, queueLength: 15 };
}

/** Sets where drivers pay; choosing pay machines adds a pay station by the walking exit if there is none. */
export function setPaymentMode(v: Venue, lotId: string, mode: PaymentMode): Venue {
  const lot = (v.parkingLots ?? []).find((l) => l.id === lotId);
  if (!lot) return v;
  const patch: Partial<ParkingLot> = { paymentMode: mode };
  if (mode === "payStation" && !lot.payStation) patch.payStation = defaultPayStation(lot, `${lot.id}-pay`);
  return updateLot(v, lotId, patch);
}

export function setPayMachines(v: Venue, lotId: string, laneCount: number): Venue {
  const lot = (v.parkingLots ?? []).find((l) => l.id === lotId);
  if (!lot?.payStation) return v;
  return updateLot(v, lotId, { payStation: { ...lot.payStation, laneCount: Math.max(1, Math.min(32, Math.round(laneCount))) } });
}

/**
 * Deletes a car park with everything that only serves it: its barriers, the roads only those
 * barriers stand on (its way in and way out), and the car sources sending cars to it. Other car
 * parks that diverted to it turn cars away instead.
 */
export function deleteLot(v: Venue, lotId: string): Venue {
  const s = lotSettings(v, lotId);
  if (!s) return v;
  const mine = new Set([...s.lot.entryBarrierIds, ...s.lot.exitBarrierIds]);
  const keptBarriers = (v.vehicleBarriers ?? []).filter((b) => !mine.has(b.id));
  const theirRoads = new Set((v.vehicleBarriers ?? []).filter((b) => mine.has(b.id)).map((b) => b.roadId));
  for (const b of keptBarriers) theirRoads.delete(b.roadId);
  return {
    ...v,
    parkingLots: (v.parkingLots ?? [])
      .filter((l) => l.id !== lotId)
      .map((l) => (l.overflow?.divertTo === lotId ? { ...l, overflow: { rule: "leave" as const } } : l)),
    vehicleBarriers: keptBarriers,
    roads: (v.roads ?? []).filter((r) => !theirRoads.has(r.id)),
    vehicleSources: (v.vehicleSources ?? []).filter((x) => x.lotId !== lotId),
  };
}
