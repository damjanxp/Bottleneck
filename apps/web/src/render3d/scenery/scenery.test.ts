import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { createRun } from "@bottleneck/engine";
import { exampleVenues } from "@bottleneck/examples";
import type { Venue } from "@bottleneck/schema";
import type { VenueInput } from "../contracts.ts";
import { buildVenueScene, planScenery } from "../venueScene.ts";
import { facadeFamily, isHall } from "./buildings.ts";
import { hashString, rand01 } from "./hash.ts";
import { inPolygon, segDist, SiteMap } from "./site.ts";

function inputOf(id: string, last = true): VenueInput {
  const ex = exampleVenues.find((e) => e.id === id);
  if (!ex) throw new Error(id);
  const sc = last ? ex.scenarios[ex.scenarios.length - 1] : ex.scenarios[0];
  if (!sc) throw new Error("scenario");
  const r = createRun(ex.venue, sc);
  return { venue: ex.venue, lanes: r.lanes, vehicleLayout: r.vehicleLayout, theme: { dark: false } };
}

const inputs = exampleVenues.map((e) => inputOf(e.id));
const concert = inputOf("belgrade-fair-concert");

const rect = (x: number, y: number, w: number, h: number) => ({ outer: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });
const town: Venue = {
  schemaVersion: 1,
  name: "Town",
  walkableAreas: [{ id: "w", polygon: rect(0, 0, 200, 120) }],
  obstacles: [
    { id: "b1", name: "Office", polygon: rect(10, 130, 30, 20), height: 18 },
    { id: "b2", polygon: rect(50, 130, 25, 15), height: 9 },
    { id: "b3", polygon: rect(85, 130, 40, 25), height: 24 },
    { id: "hall", name: "Hala 1", polygon: rect(130, 130, 40, 30), height: 14 },
    { id: "k", name: "Kiosk", polygon: rect(100, 60, 6, 4) },
    { id: "f", name: "Fountain", polygon: rect(60, 50, 14, 14) },
  ],
  sources: [{ id: "s", name: "Tram stop", position: { x: 5, y: 60 }, share: 1 }],
  screeningStages: [],
  gateGroups: [],
  destinations: [{ id: "d", name: "Arena", area: rect(150, 20, 40, 60) }],
};

describe("scenery hashing", () => {
  it("is deterministic and spread out", () => {
    expect(hashString("gate-a")).toBe(hashString("gate-a"));
    expect(hashString("gate-a")).not.toBe(hashString("gate-b"));
    let sum = 0;
    for (let i = 0; i < 1000; i++) sum += rand01(1, i, 2, 3);
    expect(sum / 1000).toBeGreaterThan(0.45);
    expect(sum / 1000).toBeLessThan(0.55);
  });
});

describe("scenery placement", () => {
  it("is the same for the same venue", () => {
    for (const input of inputs) expect(JSON.stringify(planScenery(input))).toBe(JSON.stringify(planScenery(input)));
  });

  it("trees and bushes stand on open ground only: never on roads, car parks, floors, lanes, destinations or in buildings", () => {
    for (const input of inputs) {
      const site = new SiteMap(input);
      const plan = planScenery(input);
      expect(plan.nature.trees.length, input.venue.name).toBeGreaterThan(50);
      for (const t of [...plan.nature.trees, ...plan.nature.bushes]) {
        expect(site.inWalkable(t)).toBe(false);
        expect(site.inObstacle(t)).toBe(false);
        expect(site.inDestination(t)).toBe(false);
        expect(site.inLot(t)).toBe(false);
        expect(site.roadDistance(t, 3)).toBeGreaterThan(0.5);
        for (const l of input.lanes) expect(segDist(t, l.queueTail, l.service)).toBeGreaterThan(1);
        for (const r of input.vehicleLayout?.roads ?? []) {
          for (let k = 1; k < r.points.length; k++) expect(segDist(t, r.points[k - 1] as { x: number; y: number }, r.points[k] as { x: number; y: number })).toBeGreaterThan(1);
        }
      }
    }
  });

  it("food stands and toilets stand on open floor, away from lanes, gate lines, sources and walking paths", () => {
    for (const input of inputs) {
      const site = new SiteMap(input);
      const { stands } = planScenery(input).event;
      expect(stands.filter((s) => s.kind !== "toilets").length, input.venue.name).toBeGreaterThanOrEqual(2);
      for (const s of stands) {
        expect(site.deepInWalkable(s, 3)).toBe(true);
        expect(site.inObstacle(s, 3)).toBe(false);
        expect(site.inDestination(s)).toBe(false);
        expect(site.pathDistance(s, 20)).toBeGreaterThan(6);
        expect(site.laneDistance(s, 20)).toBeGreaterThanOrEqual(8);
        for (const src of input.venue.sources) expect(Math.hypot(src.position.x - s.x, src.position.y - s.y)).toBeGreaterThanOrEqual(10);
      }
    }
  });

  it("puts a stage inside each destination, on the side away from the gates", () => {
    const { stages } = planScenery(concert).event;
    expect(stages).toHaveLength(1);
    const hall = concert.venue.destinations[0];
    if (!hall) throw new Error("hall");
    for (const c of stages[0]?.corners ?? []) expect(inPolygon(c, hall.area)).toBe(true);
    // The gates are on the west (x = 210); the hall spans x 250–290: the stage is on its east half, facing west.
    expect(stages[0]?.x).toBeGreaterThan(270);
    expect(stages[0]?.fx).toBeLessThan(-0.9);
    const fair = planScenery(inputOf("belgrade-fair-fair-day")).event.stages;
    expect(fair).toHaveLength(2);
  });

  it("one steward per two lanes, beside the lanes; arches span the gate lines", () => {
    const plan = planScenery(concert).event;
    const byElement = new Map<string, number>();
    for (const l of concert.lanes) if (l.elementKind !== "payStation") byElement.set(l.elementId, (byElement.get(l.elementId) ?? 0) + 1);
    const want = [...byElement.values()].reduce((s, n) => s + Math.ceil(n / 2), 0);
    expect(plan.staff).toHaveLength(want);
    expect(plan.arches).toHaveLength(concert.venue.gateGroups.length + concert.venue.screeningStages.length);
    for (const a of plan.arches) {
      // Pylons beyond the line ends, not in a lane.
      for (const l of concert.lanes) {
        expect(segDist(a.p, l.queueTail, l.service), JSON.stringify([a.p, l])).toBeGreaterThan(0.6);
        expect(segDist(a.q, l.queueTail, l.service)).toBeGreaterThan(0.6);
      }
    }
  });

  it("lamps, benches and signs: lamps on floors or beside roads, signs at gates, car parks and sources", () => {
    const input = inputOf("belgrade-fair-concert");
    const site = new SiteMap(input);
    const f = planScenery(input).furniture;
    expect(f.lamps.length).toBeGreaterThan(20);
    for (const l of f.lamps) expect(site.roadDistance(l, 3)).toBeGreaterThan(0.2);
    for (const b of f.benches) expect(site.inWalkable(b)).toBe(true);
    const texts = f.signs.map((s) => s.label.text);
    expect(texts).toContain("GATE 1");
    expect(texts).toContain("P");
    expect(texts).toContain("TRAM");
    expect(texts).toContain("SECURITY");
  });
});

describe("buildings", () => {
  it("choose a façade family from the id; halls get metal or glass", () => {
    const b = { id: "b1", name: "Office", polygon: rect(0, 0, 30, 20) };
    expect(facadeFamily(b, 18)).toBe(facadeFamily(b, 18));
    expect(isHall({ name: "Hala 1", polygon: rect(0, 0, 40, 30) })).toBe(true);
    expect(isHall({ name: "Hala 1", polygon: rect(0, 0, 10, 10) })).toBe(false);
    expect(["metal", "glass"]).toContain(facadeFamily({ id: "x", name: "Arena", polygon: rect(0, 0, 40, 30) }, 14));
    const families = new Set(Array.from({ length: 40 }, (_, i) => facadeFamily({ id: `b${i}`, polygon: rect(0, 0, 30, 30) }, 20)));
    expect(families.size).toBe(4);
  });

  it("a town: façades, ground floors, a hall roof, a fountain, roof units; windows light up at night", () => {
    const vs = buildVenueScene({ venue: town, lanes: [], vehicleLayout: null, theme: { dark: false } });
    const names = vs.group.children.map((o) => o.name);
    expect(names.filter((n) => n.startsWith("building-walls-")).length).toBeGreaterThan(0);
    for (const n of ["hall-roofs", "building-roofs", "building-copings", "props", "glow", "water-roofs"]) expect(names, n).toContain(n);
    const walls = vs.group.children.filter((o) => o.name.startsWith("building-walls-")) as THREE.Mesh[];
    const mat = walls[0]?.material as THREE.MeshStandardMaterial;
    expect(mat.emissiveIntensity).toBe(0);
    vs.setNight(1);
    expect(mat.emissiveIntensity).toBeGreaterThan(1);
    const glow = vs.group.getObjectByName("glow") as THREE.Mesh;
    expect((glow.material as THREE.MeshBasicMaterial).color.r).toBeGreaterThan(2);
    vs.setNight(0);
    expect((glow.material as THREE.MeshBasicMaterial).color.r).toBeLessThan(0.85);
    vs.dispose();
  });
});

describe("night", () => {
  it("lamp pools and stage beams appear only at night", () => {
    const vs = buildVenueScene(concert);
    const pools = vs.group.getObjectByName("lamp-pools") as THREE.InstancedMesh;
    const beams = vs.group.getObjectByName("stage-beams") as THREE.Mesh;
    expect(pools.visible).toBe(false);
    expect(beams.visible).toBe(false);
    vs.setNight(1);
    expect(pools.visible).toBe(true);
    expect(beams.visible).toBe(true);
    expect((pools.material as THREE.MeshBasicMaterial).opacity).toBeGreaterThan(0.3);
    vs.setNight(0);
    expect(pools.visible).toBe(false);
    vs.dispose();
  });
});
