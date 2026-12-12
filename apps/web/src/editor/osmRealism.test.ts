/**
 * OpenStreetMap import fixes (D-083 R10): one small generated export per item. Each imported venue
 * must be schema-valid and the engine must run it.
 */
import { describe, expect, it } from "vitest";
import type { Point, Scenario, Venue } from "@bottleneck/schema";
import { createRun } from "@bottleneck/engine";
import commonSchema from "../../../../schema/common.schema.json";
import scenarioSchema from "../../../../schema/scenario.schema.json";
import venueSchema from "../../../../schema/venue.schema.json";
import type { SchemaError, SchemaValidator } from "../library/validate.ts";
import { buildScenarioValidatorSource } from "../validation/buildValidator.ts";
import { osmToVenue, parseOsm } from "./osm.ts";
import { footwayWidth, guessesSidewalk, isCanopy, offGround, offsetLine, parkingSides, roadWidthOf, sidewalkSides } from "./osmDetail.ts";
import { checkVenue } from "./venueChecks.ts";

const source = buildScenarioValidatorSource({ "common.schema.json": commonSchema as object, "scenario.schema.json": scenarioSchema as object, "venue.schema.json": venueSchema as object });
const standalone = new Function(`${source.replace(/export const (validateScenario|validateVenue)/g, "const $1")}\nreturn validateVenue;`)() as ((d: unknown) => boolean) & { errors?: SchemaError[] | null };
const validateVenue: SchemaValidator = (d) => {
  const ok = standalone(d);
  return { ok, errors: ok ? [] : (standalone.errors ?? []) };
};

// ---- A tiny OSM builder in venue metres (x east, y south, the box's north-west corner at 0, 0).
const W = 120;
const H = 80;
const lat = (y: number) => 45 + (H - y) / 110574;
const lon = (x: number) => 20 + x / (Math.cos((45 * Math.PI) / 180) * 111320);
type Tags = Record<string, string>;

class Osm {
  private id = 0;
  private readonly parts: string[] = [];
  private readonly rels: string[] = [];
  node(x: number, y: number, tags: Tags = {}): number {
    const id = ++this.id;
    const t = Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("");
    this.parts.push(`<node id="${id}" lat="${lat(y).toFixed(8)}" lon="${lon(x).toFixed(8)}">${t}</node>`);
    return id;
  }
  way(pts: [number, number][], tags: Tags = {}, close = false): number {
    const refs = pts.map(([x, y]) => this.node(x, y));
    if (close) refs.push(refs[0] as number);
    return this.wayOf(refs, tags);
  }
  wayOf(refs: number[], tags: Tags): number {
    const id = ++this.id;
    this.parts.push(`<way id="${id}">${refs.map((r) => `<nd ref="${r}"/>`).join("")}${Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("")}</way>`);
    return id;
  }
  rect(x0: number, y0: number, x1: number, y1: number, tags: Tags): number {
    return this.way([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], tags, true);
  }
  multipolygon(outer: number, inner: number[], tags: Tags) {
    this.rels.push(`<relation id="${++this.id}"><member type="way" ref="${outer}" role="outer"/>${inner.map((i) => `<member type="way" ref="${i}" role="inner"/>`).join("")}<tag k="type" v="multipolygon"/>${Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("")}</relation>`);
  }
  xml(): string {
    return `<?xml version="1.0"?><osm version="0.6"><bounds minlat="${lat(H)}" minlon="${lon(0)}" maxlat="${lat(0)}" maxlon="${lon(W)}"/>${this.parts.join("")}${this.rels.join("")}</osm>`;
  }
}
/** The whole box as one site, so that everything not carved out is walkable. */
const withSite = (o: Osm) => o.rect(1, 1, W - 1, H - 1, { amenity: "exhibition_centre", landuse: "commercial", name: "Test site" });
const imp = (o: Osm) => osmToVenue(parseOsm(o.xml()), { id: "osm-r10" });

// ---- Looking at a venue
const inRing = (p: Point, r: readonly Point[]) => {
  let c = false;
  for (let i = 0, k = r.length - 1; i < r.length; k = i++) {
    const a = r[i] as Point;
    const b = r[k] as Point;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
};
const walkableAt = (v: Venue, x: number, y: number) => v.walkableAreas.some((a) => inRing({ x, y }, a.polygon.outer) && !(a.polygon.holes ?? []).some((h) => inRing({ x, y }, h)));
const blockedAt = (v: Venue, x: number, y: number) => v.obstacles.some((o) => inRing({ x, y }, o.polygon.outer) && !(o.polygon.holes ?? []).some((h) => inRing({ x, y }, h)));
const item = (r: ReturnType<typeof imp>, id: string) => r.report.items.find((i) => i.id === id);

/** Adds a destination and a source on walkable ground if the import has none, so the venue can run. */
function runnable(v: Venue): Venue {
  const spots: Point[] = [];
  for (let x = 4; x < W - 4 && spots.length < 2; x += 2) for (let y = 4; y < H - 4 && spots.length < 2; y += 2) if ([[-2, -2], [2, -2], [2, 2], [-2, 2], [0, 0]].every(([dx, dy]) => walkableAt(v, x + (dx as number), y + (dy as number))) && !spots.some((s) => Math.hypot(s.x - x, s.y - y) < 30)) spots.push({ x, y });
  const dest = spots[spots.length - 1] ?? { x: 10, y: 10 };
  return {
    ...v,
    destinations: v.destinations.length ? v.destinations : [{ id: "dest", name: "Hall", area: { outer: [{ x: dest.x - 2, y: dest.y - 2 }, { x: dest.x + 2, y: dest.y - 2 }, { x: dest.x + 2, y: dest.y + 2 }, { x: dest.x - 2, y: dest.y + 2 }] } }],
    sources: v.sources.length ? v.sources : [{ id: "src", name: "Entry", position: spots[0] ?? { x: 10, y: 10 }, share: 1 }],
  };
}
const scenario: Scenario = {
  schemaVersion: 1,
  venueId: "osm-r10",
  name: "R10",
  eventType: "concert",
  timeline: { referenceClock: "20:00", gatesOpen: -300, eventStart: 0, eventEnd: 600, horizon: 1200 },
  attendance: 40,
  carShare: 0,
  arrivals: { preset: "concert" },
  departures: { preset: "concert" },
  seed: 1,
};
/** The imported venue validates against the schema and the engine runs it for a few hundred ticks. */
function expectSound(v: Venue) {
  const full = runnable(v);
  expect(validateVenue(full).errors).toEqual([]);
  expect(checkVenue(full, validateVenue).filter((p) => p.severity === "error" && !/gate|source|connect|reach|destination/i.test(p.message))).toEqual([]);
  const run = createRun(full, { ...scenario, venueId: full.id as string });
  for (let k = 0; k < 300; k++) run.step();
  expect(run.metrics().deadlock).toBe(false);
}

describe("R10 tag rules", () => {
  it("widths: footway 2, path 1.5, pedestrian street 5, width tag wins; roads lanes × 3 plus 2 per parking side", () => {
    expect(footwayWidth({ highway: "footway" })).toBe(2);
    expect(footwayWidth({ highway: "path" })).toBe(1.5);
    expect(footwayWidth({ highway: "steps" })).toBe(2);
    expect(footwayWidth({ highway: "pedestrian" })).toBe(5);
    expect(footwayWidth({ highway: "footway", width: "3.5" })).toBe(3.5);
    expect(roadWidthOf({ highway: "residential", lanes: "2" }, 2)).toBe(6);
    expect(roadWidthOf({ highway: "residential", lanes: "2", "parking:lane:both": "parallel" }, 2)).toBe(10);
    expect(roadWidthOf({ highway: "residential", "parking:lane:right": "parallel" }, 2)).toBe(8);
    expect(roadWidthOf({ highway: "primary", width: "12" }, 4)).toBe(12);
    expect(parkingSides({ "parking:lane:both": "no" })).toBe(0);
  });
  it("sidewalk tags, guessing, levels and canopies", () => {
    expect(sidewalkSides({ sidewalk: "both" }).sides).toEqual(["left", "right"]);
    expect(sidewalkSides({ sidewalk: "left" }).sides).toEqual(["left"]);
    expect(sidewalkSides({ "sidewalk:right": "yes" }).sides).toEqual(["right"]);
    expect(sidewalkSides({ sidewalk: "separate" })).toEqual({ sides: [], mapped: true });
    expect(guessesSidewalk({ highway: "residential" })).toBe(true);
    expect(guessesSidewalk({ highway: "residential", sidewalk: "no" })).toBe(false);
    expect(guessesSidewalk({ highway: "primary" })).toBe(false);
    expect(guessesSidewalk({ highway: "primary", maxspeed: "50" })).toBe(true);
    expect(guessesSidewalk({ highway: "tertiary", maxspeed: "70" })).toBe(false);
    expect(offGround({ highway: "footway", tunnel: "yes" })).toBe(true);
    expect(offGround({ highway: "footway", tunnel: "building_passage" })).toBe(false);
    expect(offGround({ highway: "footway", layer: "-1" })).toBe(true);
    expect(offGround({ highway: "footway", level: "1" })).toBe(true);
    expect(offGround({ highway: "footway", bridge: "yes", layer: "1" })).toBe(false);
    expect(isCanopy({ building: "roof" })).toBe(true);
    expect(isCanopy({ "building:part": "yes", min_level: "1" })).toBe(true);
    expect(isCanopy({ "building:part": "yes" })).toBe(false);
    expect(isCanopy({ building: "yes", min_level: "1" })).toBe(false);
  });
  it("offsetLine moves a polyline to its left (y down)", () => {
    expect(offsetLine([{ x: 0, y: 0 }, { x: 10, y: 0 }], 2)).toEqual([{ x: 0, y: -2 }, { x: 10, y: -2 }]);
  });
});

describe("R10.1 pedestrian areas", () => {
  it("a closed highway=footway with area=yes is a filled plaza, not a ring", () => {
    const o = new Osm();
    o.rect(20, 20, 60, 50, { highway: "footway", area: "yes" });
    const r = imp(o);
    expect(walkableAt(r.venue, 40, 35)).toBe(true);
    expect(walkableAt(r.venue, 10, 10)).toBe(false);
    expectSound(r.venue);
  });
  it("area:highway=footway|steps|cycleway polygons are walkable too", () => {
    const o = new Osm();
    o.rect(10, 10, 40, 40, { "area:highway": "footway" });
    o.rect(60, 10, 90, 40, { "area:highway": "cycleway" });
    const r = imp(o);
    expect(walkableAt(r.venue, 25, 25)).toBe(true);
    expect(walkableAt(r.venue, 75, 25)).toBe(true);
    expectSound(r.venue);
  });
});

describe("R10.2 holes", () => {
  it("a pedestrian multipolygon keeps its inner ring as a hole", () => {
    const o = new Osm();
    const outer = o.rect(10, 10, 100, 70, {});
    const planter = o.rect(40, 30, 60, 50, {});
    o.multipolygon(outer, [planter], { place: "square" });
    const r = imp(o);
    expect(walkableAt(r.venue, 20, 20)).toBe(true);
    expect(walkableAt(r.venue, 50, 40)).toBe(false);
    expectSound(r.venue);
  });
  it("a building with a courtyard leaves the courtyard walkable when the site covers it", () => {
    const o = new Osm();
    withSite(o);
    const outer = o.rect(20, 15, 100, 65, {});
    const yard = o.rect(50, 30, 70, 50, {});
    o.multipolygon(outer, [yard], { building: "yes", name: "Ring hall" });
    const r = imp(o);
    expect(r.venue.obstacles).toHaveLength(1);
    expect(r.venue.obstacles[0]?.polygon.holes).toHaveLength(1);
    expect(blockedAt(r.venue, 30, 25)).toBe(true);
    expect(blockedAt(r.venue, 60, 40)).toBe(false);
    expect(walkableAt(r.venue, 60, 40)).toBe(true);
    expect(walkableAt(r.venue, 30, 25)).toBe(false);
    expectSound(r.venue);
  });
});

describe("R10.3 widths", () => {
  it("a footway with width=6 is painted 6 m wide; a plain footway 2 m; a thin one at least two cells", () => {
    const o = new Osm();
    o.rect(1, 1, 30, 30, { amenity: "exhibition_centre", landuse: "commercial" });
    o.way([[40, 20], [110, 20]], { highway: "footway", width: "6" });
    o.way([[40, 50], [110, 50]], { highway: "footway" });
    const r = imp(o);
    expect(walkableAt(r.venue, 75, 22.5)).toBe(true);
    expect(walkableAt(r.venue, 75, 16.5)).toBe(false);
    expect(walkableAt(r.venue, 75, 50.5)).toBe(true);
    expect(walkableAt(r.venue, 75, 52)).toBe(false);
    expectSound(r.venue);
  });
  it("a public road is carved by its lanes × 3 m width", () => {
    const o = new Osm();
    withSite(o);
    o.way([[-10, 40], [130, 40]], { highway: "primary", lanes: "4", sidewalk: "no" });
    const r = imp(o);
    expect(walkableAt(r.venue, 60, 45)).toBe(false); // 12 m wide: 6 m either side
    expect(walkableAt(r.venue, 60, 47)).toBe(true);
    expectSound(r.venue);
  });
});

describe("R10.4 sidewalks", () => {
  it("sidewalk=both gives a 2 m strip at each road edge; sidewalk=separate none", () => {
    const o = new Osm();
    o.rect(1, 1, 30, 10, { amenity: "exhibition_centre", landuse: "commercial" });
    o.way([[-10, 40], [130, 40]], { highway: "primary", lanes: "2", sidewalk: "both" });
    o.way([[-10, 70], [130, 70]], { highway: "primary", lanes: "2", sidewalk: "separate" });
    const r = imp(o);
    expect(walkableAt(r.venue, 60, 40 - 4)).toBe(true);
    expect(walkableAt(r.venue, 60, 40 + 4)).toBe(true);
    expect(walkableAt(r.venue, 60, 40)).toBe(false);
    expect(walkableAt(r.venue, 60, 70 - 4)).toBe(false);
    expect(item(r, "sidewalks")?.kind).toBe("imported");
    expectSound(r.venue);
  });
  it("a calm street with no sidewalk tag and no footway beside it gets guessed sidewalks; with a footway beside it, none", () => {
    const o = new Osm();
    o.rect(1, 1, 30, 10, { amenity: "exhibition_centre", landuse: "commercial" });
    o.way([[-10, 30], [130, 30]], { highway: "residential" });
    o.way([[-10, 65], [130, 65]], { highway: "residential" });
    o.way([[-10, 70], [130, 70]], { highway: "footway" });
    const r = imp(o);
    expect(walkableAt(r.venue, 60, 30 - 4)).toBe(true);
    expect(walkableAt(r.venue, 60, 30 + 4)).toBe(true);
    expect(item(r, "guessedSidewalks")?.kind).toBe("approximated");
    expect(walkableAt(r.venue, 60, 65 - 4)).toBe(false);
    expectSound(r.venue);
  });
});

describe("R10.5 linear barriers", () => {
  it("guard rails, handrails and raised kerbs block walking; a flat kerb does not", () => {
    const o = new Osm();
    withSite(o);
    o.way([[30, 10], [30, 70]], { barrier: "guard_rail" });
    o.way([[60, 10], [60, 70]], { barrier: "kerb", kerb: "raised" });
    o.way([[90, 10], [90, 70]], { barrier: "kerb", kerb: "flush" });
    const r = imp(o);
    expect(walkableAt(r.venue, 30, 40)).toBe(false);
    expect(walkableAt(r.venue, 60, 40)).toBe(false);
    expect(walkableAt(r.venue, 90, 40)).toBe(true);
    expectSound(r.venue);
  });
  it("a bollard line becomes posts 1.5 m apart (1.2 m gaps)", () => {
    const o = new Osm();
    withSite(o);
    o.way([[20, 40], [50, 40]], { barrier: "bollard" });
    const r = imp(o);
    const posts = r.venue.obstacles.filter((b) => b.name === "Bollard");
    expect(posts.length).toBe(20);
    const xs = posts.map((p) => (p.polygon.outer[0] as Point).x).sort((a, b) => a - b);
    expect((xs[1] as number) - (xs[0] as number)).toBeCloseTo(1.5, 1);
    expect(item(r, "bollardRows")?.kind).toBe("approximated");
    expectSound(r.venue);
  });
});

describe("R10.6 point obstacles", () => {
  it("trees, benches and bins on walkable ground become small obstacles; ones inside a building are skipped", () => {
    const o = new Osm();
    withSite(o);
    o.rect(70, 20, 100, 50, { building: "yes", name: "Hall" });
    o.node(20, 20, { natural: "tree" });
    o.node(30, 20, { amenity: "bench" });
    o.node(40, 20, { amenity: "waste_basket" });
    o.node(50, 20, { man_made: "planter" });
    o.node(85, 35, { natural: "tree" });
    o.node(20, 60, { barrier: "bollard" });
    o.node(30, 60, { amenity: "post_box" });
    const r = imp(o);
    expect(r.venue.obstacles.map((x) => x.name).sort()).toEqual(["Bench", "Bollard", "Hall", "Planter", "Tree", "Waste basket"]);
    expect(blockedAt(r.venue, 20, 20)).toBe(true);
    expect(item(r, "pointsOff")?.count).toBe(1);
    expectSound(r.venue);
  });
});

describe("R10.7 non-walkable land", () => {
  it("woods, scrub, construction and flowerbeds are obstacles; grass stays walkable; a fenced pitch is closed, an open pitch is not", () => {
    const o = new Osm();
    withSite(o);
    o.rect(10, 10, 30, 30, { natural: "wood" });
    o.rect(40, 10, 60, 30, { landuse: "flowerbed" });
    o.rect(70, 10, 90, 30, { landuse: "grass" });
    o.rect(10, 45, 30, 65, { leisure: "pitch", sport: "soccer", barrier: "fence" });
    o.rect(50, 45, 70, 65, { leisure: "pitch", sport: "soccer" });
    const r = imp(o);
    expect(blockedAt(r.venue, 20, 20)).toBe(true);
    expect(blockedAt(r.venue, 50, 20)).toBe(true);
    expect(walkableAt(r.venue, 80, 20)).toBe(true);
    expect(blockedAt(r.venue, 20, 55)).toBe(true);
    expect(blockedAt(r.venue, 60, 55)).toBe(false);
    expect(walkableAt(r.venue, 60, 55)).toBe(true);
    expectSound(r.venue);
  });
});

describe("R10.8 levels", () => {
  it("tunnels, negative layers, indoor ways and other levels are not painted over the ground; bridges are", () => {
    const o = new Osm();
    o.rect(1, 1, 30, 10, { amenity: "exhibition_centre", landuse: "commercial" });
    o.way([[40, 15], [110, 15]], { highway: "footway", tunnel: "yes" });
    o.way([[40, 30], [110, 30]], { highway: "footway", layer: "-1" });
    o.way([[40, 45], [110, 45]], { highway: "footway", level: "1" });
    o.way([[40, 60], [110, 60]], { highway: "footway", bridge: "yes", layer: "1" });
    const r = imp(o);
    expect(walkableAt(r.venue, 75, 15)).toBe(false);
    expect(walkableAt(r.venue, 75, 30)).toBe(false);
    expect(walkableAt(r.venue, 75, 45)).toBe(false);
    expect(walkableAt(r.venue, 75, 60)).toBe(true);
    expect(item(r, "levels")?.count).toBe(3);
    expect(item(r, "levels")?.kind).toBe("skipped");
    expectSound(r.venue);
  });
  it("a building passage cuts a walkable passage through its building", () => {
    const o = new Osm();
    withSite(o);
    o.rect(20, 20, 100, 60, { building: "yes", name: "Block" });
    o.way([[10, 40], [110, 40]], { highway: "footway", tunnel: "building_passage" });
    const r = imp(o);
    expect(walkableAt(r.venue, 60, 40)).toBe(true);
    expect(blockedAt(r.venue, 60, 40)).toBe(false);
    expect(blockedAt(r.venue, 60, 28)).toBe(true);
    expect(blockedAt(r.venue, 60, 52)).toBe(true);
    expect(r.venue.obstacles.length).toBe(2);
    expectSound(r.venue);
  });
});

describe("R10.9 canopies", () => {
  it("roofs, carports and raised building parts are not obstacles", () => {
    const o = new Osm();
    withSite(o);
    o.rect(10, 10, 30, 30, { building: "roof" });
    o.rect(40, 10, 60, 30, { building: "carport" });
    o.rect(70, 10, 90, 30, { "building:part": "yes", min_level: "2" });
    o.rect(10, 45, 40, 70, { building: "yes", name: "Real" });
    const r = imp(o);
    expect(r.venue.obstacles.map((x) => x.name)).toEqual(["Real"]);
    expect(walkableAt(r.venue, 20, 20)).toBe(true);
    expect(item(r, "canopies")?.count).toBe(3);
    expectSound(r.venue);
  });
});

describe("R10.10 gates", () => {
  it("turnstiles within 6 m make one gate with that many lanes; a lift gate on a road is vehicle-only; gates and entrances on the fence are suggested", () => {
    const o = new Osm();
    o.rect(10, 10, 100, 70, { amenity: "exhibition_centre", landuse: "commercial" });
    o.way([[10, 10], [100, 10]], { barrier: "fence" });
    o.node(30, 10, { barrier: "turnstile" });
    o.node(32, 10, { barrier: "turnstile" });
    o.node(34, 10, { barrier: "turnstile" });
    o.node(36, 10, { barrier: "full-height_turnstile" });
    o.node(70, 10, { entrance: "yes" });
    o.node(90, 10, { barrier: "swing_gate" });
    o.way([[50, -5], [50, 40]], { highway: "service", service: "driveway" });
    o.node(50, 25, { barrier: "lift_gate" });
    const r = imp(o);
    expect(r.venue.gateGroups.map((g) => g.laneCount).sort()).toEqual([3, 3, 3, 4]); // driveway crossing, entrance, swing gate, four turnstiles
    expect(r.venue.gateGroups.some((g) => g.laneCount === 4)).toBe(true);
    expect(item(r, "liftGates")?.count).toBe(1);
    expectSound(r.venue);
  });
});

describe("R10.11 crossings", () => {
  it("highway=crossing nodes on a road and crossing footways become venue crossings", () => {
    const o = new Osm();
    withSite(o);
    o.way([[-10, 40], [130, 40]], { highway: "primary", lanes: "2", sidewalk: "no" });
    o.node(30, 40, { highway: "crossing", crossing: "zebra" });
    o.way([[80, 30], [80, 50]], { highway: "footway", footway: "crossing", crossing: "zebra" });
    o.way([[100, 5], [100, 15]], { highway: "footway", footway: "crossing" }); // over no road
    const r = imp(o);
    expect(r.venue.crossings).toHaveLength(2);
    const mids = (r.venue.crossings ?? []).map((c) => Math.round((c.a.x + c.b.x) / 2)).sort((a, b) => a - b);
    expect(mids).toEqual([30, 80]);
    expect(walkableAt(r.venue, 30, 40)).toBe(true);
    expect(walkableAt(r.venue, 80, 40)).toBe(true);
    expect(item(r, "crossingsNoRoad")?.count).toBe(1);
    expectSound(r.venue);
  });
});

describe("R10.12 destinations", () => {
  it("main entrances on named buildings are destination doors; the event building's comes first", () => {
    const o = new Osm();
    withSite(o);
    o.rect(20, 20, 50, 50, { building: "yes", name: "Shop" });
    o.rect(70, 20, 100, 50, { building: "yes", name: "Grand Theatre", amenity: "theatre" });
    o.node(35, 50, { entrance: "main" });
    o.node(85, 50, { entrance: "yes" });
    o.node(20, 35, { entrance: "emergency" });
    const r = imp(o);
    expect(r.venue.destinations.map((d) => d.name)).toEqual(["Grand Theatre entrance", "Shop entrance"]);
    expect(r.venue.gateGroups).toHaveLength(0);
    expect(item(r, "preselect")).toBeDefined();
    expect(validateVenue(runnable(r.venue)).errors).toEqual([]);
    expectSound(r.venue);
  });
});

describe("R10.13 steps and ramps", () => {
  it("steps (lines and areas) get speed factor 0.6, ramps 0.9, as walkable areas on top", () => {
    const o = new Osm();
    withSite(o);
    o.way([[20, 20], [60, 20]], { highway: "steps" });
    o.rect(70, 30, 100, 50, { "area:highway": "steps" });
    o.way([[20, 60], [60, 60]], { highway: "footway", ramp: "yes" });
    const r = imp(o);
    const slow = r.venue.walkableAreas.filter((a) => a.speedFactor !== undefined);
    expect(slow.map((a) => a.speedFactor).sort()).toEqual([0.6, 0.6, 0.9]);
    expect(slow.every((a) => (a.speedFactor ?? 1) >= 0.2 && (a.speedFactor ?? 1) <= 1.5)).toBe(true);
    expect(r.venue.walkableAreas[r.venue.walkableAreas.length - 1]?.speedFactor).toBeDefined();
    expect(item(r, "steps")).toBeDefined();
    expectSound(r.venue);
  });
});

describe("R10.14 import report", () => {
  it("lists imported, approximated and skipped groups with counts and shapes, and the unknown tags", () => {
    const o = new Osm();
    withSite(o);
    o.rect(20, 20, 50, 50, { building: "yes", name: "Shop" });
    o.way([[60, 10], [60, 30]], { highway: "proposed" });
    o.way([[70, 10], [70, 30]], { highway: "proposed" });
    o.way([[80, 10], [80, 30]], { barrier: "retaining_wall_x" });
    o.rect(10, 60, 30, 70, { building: "roof" });
    const r = imp(o);
    expect(item(r, "buildings")).toMatchObject({ kind: "imported", count: 1 });
    expect(item(r, "buildings")?.shapes).toHaveLength(1);
    expect(item(r, "canopies")?.kind).toBe("approximated");
    const unused = item(r, "unused");
    expect(unused?.kind).toBe("skipped");
    expect(unused?.count).toBe(3);
    expect(unused?.note).toContain("highway=proposed (2)");
    const kinds = r.report.items.map((i) => i.kind);
    expect(kinds).toEqual([...kinds].sort((a, b) => ["imported", "approximated", "skipped"].indexOf(a) - ["imported", "approximated", "skipped"].indexOf(b)));
    expectSound(r.venue);
  });
});
