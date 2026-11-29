import { describe, expect, it } from "vitest";
import type { Venue } from "@bottleneck/schema";
import commonSchema from "../../../../schema/common.schema.json";
import scenarioSchema from "../../../../schema/scenario.schema.json";
import venueSchema from "../../../../schema/venue.schema.json";
import type { SchemaError, SchemaValidator } from "../library/validate.ts";
import { buildScenarioValidatorSource } from "../validation/buildValidator.ts";
import { OsmError, buildingHeight, clipPolyline, clipRing, osmToVenue, parseOsm } from "./osm.ts";
import { checkVenue } from "./venueChecks.ts";
import { createRun, type Run } from "@bottleneck/engine";
import type { Scenario } from "@bottleneck/schema";
import { layoutCarPark } from "./osmParking.ts";
import { setOverflow, setPaymentMode, updateLotBarriers } from "./carParks.ts";
import { deleteElement } from "./edits.ts";
import { elementAt } from "./shapes.ts";

const source = buildScenarioValidatorSource({ "common.schema.json": commonSchema as object, "scenario.schema.json": scenarioSchema as object, "venue.schema.json": venueSchema as object });
const standalone = new Function(`${source.replace(/export const (validateScenario|validateVenue)/g, "const $1")}\nreturn validateVenue;`)() as ((d: unknown) => boolean) & { errors?: SchemaError[] | null };
const validateVenue: SchemaValidator = (d) => {
  const ok = standalone(d);
  return { ok, errors: ok ? [] : (standalone.errors ?? []) };
};

/**
 * A small fair, about 200 × 130 m: a two-way boulevard along the south edge, a fenced site north
 * of it with a hall, a footway from the boulevard's sidewalk through the fence to the hall, a
 * zebra crossing over the boulevard, a tram stop south of the road, and a car park.
 * Degrees: 0.001° lat ≈ 110.6 m, 0.001° lon ≈ 78.7 m at 45° N.
 */
const lat = (m: number) => 45 + m / 110574;
const lon = (m: number) => 20 + m / (Math.cos((45 * Math.PI) / 180) * 111320);
let nid = 0;
const nodes: string[] = [];
const node = (x: number, y: number, tags: Record<string, string> = {}) => {
  const id = ++nid;
  const t = Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("");
  nodes.push(t ? `<node id="${id}" lat="${lat(y).toFixed(8)}" lon="${lon(x).toFixed(8)}">${t}</node>` : `<node id="${id}" lat="${lat(y).toFixed(8)}" lon="${lon(x).toFixed(8)}"/>`);
  return id;
};
const way = (id: number, refs: number[], tags: Record<string, string>) => `<way id="${id}">${refs.map((r) => `<nd ref="${r}"/>`).join("")}${Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join("")}</way>`;

// y grows north here (latitude); the venue's y grows south.
const road = [node(-50, 20), node(250, 20)]; // runs out of the box on both sides
const site = [node(10, 40), node(190, 40), node(190, 120), node(10, 120)];
const fence = [node(10, 40), node(190, 40)];
const hall = [node(80, 80), node(130, 80), node(130, 110), node(80, 110)];
const foot = [node(100, 28), node(100, 80)]; // from the sidewalk through the fence to the hall
const sidewalk = [node(0, 28), node(200, 28)];
const crossing = [node(100, 12), node(100, 28)];
const lot = [node(140, 50), node(180, 50), node(180, 70), node(140, 70)];
node(100, 8, { railway: "tram_stop", name: "Sajam" });
const ways = [
  way(1, road, { highway: "primary", name: "Bulevar", lanes: "4", maxspeed: "50" }),
  way(2, [...site, site[0] as number], { landuse: "commercial", amenity: "exhibition_centre", name: "Fair" }),
  way(3, fence, { barrier: "fence" }),
  way(4, [...hall, hall[0] as number], { building: "yes", name: "Hall 1" }),
  way(5, foot, { highway: "footway" }),
  way(6, sidewalk, { highway: "footway", footway: "sidewalk" }),
  way(7, crossing, { highway: "footway", footway: "crossing", crossing: "zebra" }),
  way(8, [...lot, lot[0] as number], { amenity: "parking" }),
];
const OSM = `<?xml version="1.0" encoding="UTF-8"?><osm version="0.6"><bounds minlat="${lat(0)}" minlon="${lon(0)}" maxlat="${lat(130)}" maxlon="${lon(200)}"/>${nodes.join("")}${ways.join("")}</osm>`;

describe("OpenStreetMap import", () => {
  const osm = parseOsm(OSM);
  const { venue, report } = osmToVenue(osm, { id: "osm-test" });

  it("reads the file and keeps the box's size in metres", () => {
    expect(osm.ways).toHaveLength(8);
    expect(report.width).toBe(200);
    expect(report.height).toBe(130);
    expect(venue.name).toBe("Fair");
    expect(venue.attribution).toContain("OpenStreetMap");
  });

  it("the boulevard becomes a public two-way road, clipped to the box, with lanes and speed from the tags", () => {
    expect(venue.roads?.filter((x) => x.publicRoad)).toHaveLength(1);
    const r = venue.roads?.[0];
    expect(r?.direction).toBe("twoWay");
    expect(r?.laneCount).toBe(2);
    expect(r?.freeSpeed).toBe(50);
    expect(r?.publicRoad).toBe(true);
    expect(r?.points[0]?.x).toBeCloseTo(0, 1);
    expect(r?.points[1]?.x).toBeCloseTo(200, 1);
    expect(r?.points[0]?.y).toBeCloseTo(110, 1); // 20 m north of the south edge
  });

  it("the hall is a named obstacle, a gate is suggested where the footway crosses the fence, the tram stop is a source", () => {
    expect(venue.obstacles.map((o) => o.name)).toEqual(["Hall 1"]);
    expect(venue.gateGroups).toHaveLength(1);
    const gl = venue.gateGroups[0]?.line;
    expect(((gl?.a.x ?? 0) + (gl?.b.x ?? 0)) / 2).toBeCloseTo(100, 0);
    expect(((gl?.a.y ?? 0) + (gl?.b.y ?? 0)) / 2).toBeCloseTo(90, 0); // the fence, 40 m north of the south edge
    expect(venue.sources.map((s) => s.name)).toEqual(["Sajam"]);
  });

  it("walkable ground: the fenced site and the sidewalk, joined through the gate and over the road by the crossing", () => {
    // One connected area: tram stop → crossing → sidewalk → gate → site.
    expect(venue.walkableAreas).toHaveLength(1);
    const problems = checkVenue({ ...venue, destinations: [{ id: "hall", name: "Hall entrance", area: { outer: [ { x: 85, y: 18 }, { x: 125, y: 18 }, { x: 125, y: 48 }, { x: 85, y: 48 } ] } }] } satisfies Venue, validateVenue);
    expect(problems.filter((p) => p.severity === "error")).toEqual([]);
  });

  it("refuses a file that is not an OSM export", () => {
    expect(() => parseOsm("<html></html>")).toThrow(OsmError);
    expect(() => parseOsm('<osm version="0.6"></osm>')).toThrow(/bounding box/);
  });
});

describe("clipping to the export box", () => {
  const box = { w: 100, h: 50 };
  it("a line through the box keeps only the inside piece; a line leaving and re-entering gives two pieces", () => {
    expect(clipPolyline([{ x: -10, y: 25 }, { x: 110, y: 25 }], box)).toEqual([[{ x: 0, y: 25 }, { x: 100, y: 25 }]]);
    const pieces = clipPolyline([{ x: 10, y: 10 }, { x: 10, y: 80 }, { x: 50, y: 80 }, { x: 50, y: 10 }], box);
    expect(pieces).toHaveLength(2);
  });
  it("a polygon sticking out of the box is cut at the edge", () => {
    const ring = clipRing([{ x: 50, y: 20 }, { x: 150, y: 20 }, { x: 150, y: 40 }, { x: 50, y: 40 }], box);
    expect(Math.max(...ring.map((p) => p.x))).toBe(100);
    expect(clipRing([{ x: 200, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 10 }], box)).toEqual([]);
  });
});

describe("car parks from OpenStreetMap", () => {
  const { venue, report } = osmToVenue(parseOsm(OSM), { id: "osm-test" });
  const lot = venue.parkingLots?.[0];

  it("the 40 × 20 m car park becomes a lot with an aisle, stall rows both sides and entry/exit barriers", () => {
    expect(report.carParks).toBe(1);
    expect(lot?.aisles).toHaveLength(1);
    expect(lot?.stallRows?.map((r) => r.count)).toEqual([13, 13]);
    expect(report.stalls).toBe(26);
    expect(venue.vehicleBarriers?.map((b) => b.kind)).toEqual(["entry", "exit"]);
    // Entry and exit are one-way connector roads from the boulevard; cars come in where the boulevard leaves the map.
    const connectors = venue.roads?.filter((r) => r.id.startsWith("car-park-1-")) ?? [];
    expect(connectors.map((r) => r.direction)).toEqual(["oneWay", "oneWay"]);
    expect(venue.vehicleSources?.map((s) => s.position.x).sort((a, b) => a - b)).toEqual([0, 200]);
  });

  it("is schema-valid, and in a run cars drive in through the barrier, park and leave", () => {
    const withHall: Venue = { ...venue, destinations: [{ id: "hall", name: "Hall entrance", area: { outer: [ { x: 85, y: 18 }, { x: 125, y: 18 }, { x: 125, y: 48 }, { x: 85, y: 48 } ] } }] };
    expect(validateVenue(withHall).errors).toEqual([]);
    const scenario: Scenario = {
      schemaVersion: 1,
      venueId: "osm-test",
      name: "Small fair with cars",
      eventType: "concert",
      timeline: { referenceClock: "20:00", gatesOpen: -3600, eventStart: 0, eventEnd: 3600, horizon: 10800 },
      attendance: 60,
      carShare: 1,
      arrivals: { preset: "concert" },
      departures: { preset: "concert" },
      seed: 1,
    };
    const run: Run = createRun(withHall, scenario);
    while (!run.done) run.step();
    const m = run.metrics();
    const lotReport = m.parking?.lots[0];
    expect(m.deadlock).toBe(false);
    // 29 cars for 26 stalls: the lot fills up, 3 are turned away, and after the event it empties.
    expect(lotReport?.parked).toBe(26);
    expect(lotReport?.maxOccupancy).toBe(26);
    expect(m.parking?.turnedAwayCars).toBe(3);
    expect(lotReport?.emptyAt).not.toBeNull();
  });

  it("the way out leaves from the far end of the aisle, apart from the way in", () => {
    const roadIn = venue.roads?.find((r) => r.id === "car-park-1-in");
    const roadOut = venue.roads?.find((r) => r.id === "car-park-1-out");
    const inEnd = roadIn?.points[roadIn.points.length - 1];
    const outStart = roadOut?.points[0];
    expect(Math.hypot((inEnd?.x ?? 0) - (outStart?.x ?? 0), (inEnd?.y ?? 0) - (outStart?.y ?? 0))).toBeGreaterThan(25);
  });

  it("a long, slanted car park gets several aisles joined by a spine", () => {
    const outline = [ { x: 0, y: 0 }, { x: 80, y: 40 }, { x: 60, y: 80 }, { x: -20, y: 40 } ];
    const l = layoutCarPark(outline);
    expect(l).not.toBeNull();
    expect(l?.aisles.length).toBeGreaterThanOrEqual(3); // at least two aisles and the spine
    expect(l?.rows.length).toBeGreaterThanOrEqual(4);
  });
});

describe("car park settings in the editor (D-075)", () => {
  const { venue } = osmToVenue(parseOsm(OSM), { id: "osm-test" });
  const withHall: Venue = { ...venue, destinations: [{ id: "hall", name: "Hall entrance", area: { outer: [ { x: 85, y: 18 }, { x: 125, y: 18 }, { x: 125, y: 48 }, { x: 85, y: 48 } ] } }] };
  const scenario: Scenario = {
    schemaVersion: 1,
    venueId: "osm-test",
    name: "Small fair with cars",
    eventType: "concert",
    timeline: { referenceClock: "20:00", gatesOpen: -3600, eventStart: 0, eventEnd: 3600, horizon: 10800 },
    attendance: 40,
    carShare: 1,
    arrivals: { preset: "concert" },
    departures: { preset: "concert" },
    seed: 1,
  };
  const runToEnd = (v: Venue) => {
    const run: Run = createRun(v, scenario);
    while (!run.done) run.step();
    return run.metrics();
  };

  it("changes the entry barriers' kind and lanes, and drops settings that belong to the old kind", () => {
    const v = updateLotBarriers(withHall, "car-park-1", "entry", { serviceType: "plate", laneCount: 2 });
    const entry = v.vehicleBarriers?.find((b) => b.id === "car-park-1-entry");
    expect(entry?.serviceType).toBe("plate");
    expect(entry?.laneCount).toBe(2);
    expect(v.vehicleBarriers?.find((b) => b.id === "car-park-1-exit")?.serviceType).toBe("ticket");
    expect(validateVenue(v).errors).toEqual([]);
    expect(runToEnd(v).deadlock).toBe(false);
  });

  it("pay machines: choosing them adds a pay station by the walking exit, drivers pay there and the lot still empties", () => {
    const v = setPaymentMode(withHall, "car-park-1", "payStation");
    const lot = v.parkingLots?.[0];
    expect(lot?.paymentMode).toBe("payStation");
    expect(lot?.payStation?.laneCount).toBe(2);
    expect(validateVenue(v).errors).toEqual([]);
    expect(checkVenue(v, validateVenue).filter((p) => p.severity === "error")).toEqual([]);
    const m = runToEnd(v);
    expect(m.deadlock).toBe(false);
    expect(m.parking?.lots[0]?.emptyAt).not.toBeNull();
    const paid = m.lanes.filter((l) => l.elementKind === "payStation").reduce((n, l) => n + l.metrics.served, 0);
    expect(paid).toBeGreaterThan(0);
    // Switching back keeps the machines for later but stops using them.
    expect(setPaymentMode(v, "car-park-1", "prepaid").parkingLots?.[0]?.payStation).toBeDefined();
  });

  it("overflow: divert needs another car park, otherwise cars leave", () => {
    expect(setOverflow(withHall, "car-park-1", "divert").parkingLots?.[0]?.overflow).toEqual({ rule: "leave" });
    expect(setOverflow(withHall, "car-park-1", "queue").parkingLots?.[0]?.overflow).toEqual({ rule: "queue" });
  });

  it("deleting a car park removes its barriers, its way in and out and its car sources, and stays valid", () => {
    const v = deleteElement(withHall, "car-park-1");
    expect(v.parkingLots).toEqual([]);
    expect(v.vehicleBarriers).toEqual([]);
    expect(v.roads?.some((r) => r.id.startsWith("car-park-1-"))).toBe(false);
    expect(v.vehicleSources).toEqual([]);
    expect(v.roads?.length).toBe((withHall.roads?.length ?? 0) - 2);
  });

  it("a click on the car park selects it rather than the walkable ground under it", () => {
    const lot = withHall.parkingLots?.[0];
    const c = lot?.outline.outer.reduce((s, p) => ({ x: s.x + p.x / 4, y: s.y + p.y / 4 }), { x: 0, y: 0 }) ?? { x: 0, y: 0 };
    expect(elementAt(withHall, c)).toBe("car-park-1");
  });
});

describe("sources without a public-transport stop (D-075)", () => {
  // The same fair without its tram stop: people walk in along the sidewalk from both edges.
  const noStop = OSM.replace(/<node id="\d+"[^>]*><tag k="railway" v="tram_stop"\/><tag k="name" v="Sajam"\/><\/node>/, "");
  const { venue } = osmToVenue(parseOsm(noStop), { id: "osm-test" });

  it("puts a source where the sidewalk leaves the map on each side, connected to the gate", () => {
    expect(noStop).not.toContain("tram_stop");
    const xs = venue.sources.map((s) => Math.round(s.position.x)).sort((a, b) => a - b);
    expect(xs).toEqual([2, 198]);
    expect(venue.sources.every((s) => Math.abs(s.position.y - 102) < 0.5)).toBe(true);
    expect(venue.sources.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 6);
    const withHall: Venue = { ...venue, destinations: [{ id: "hall", name: "Hall entrance", area: { outer: [ { x: 85, y: 18 }, { x: 125, y: 18 }, { x: 125, y: 48 }, { x: 85, y: 48 } ] } }] };
    expect(checkVenue(withHall, validateVenue).filter((p) => p.severity === "error")).toEqual([]);
  });
});

describe("building heights for the 3D view", () => {
  it("reads the height tag in metres or feet, else building:levels (+ roof:levels) x 3.2 m", () => {
    expect(buildingHeight({ height: "12" })).toBe(12);
    expect(buildingHeight({ height: "12 m" })).toBe(12);
    expect(buildingHeight({ height: "7,5m" })).toBe(7.5);
    expect(buildingHeight({ height: "10 ft" })).toBeCloseTo(3, 1);
    expect(buildingHeight({ "building:levels": "3" })).toBe(9.6);
    expect(buildingHeight({ "building:levels": "3", "roof:levels": "1" })).toBe(12.8);
    expect(buildingHeight({ height: "20", "building:levels": "3" })).toBe(20);
    expect(buildingHeight({ height: "tall" })).toBeNull();
    expect(buildingHeight({ height: "0" })).toBeNull();
    expect(buildingHeight({})).toBeNull();
    expect(buildingHeight({ height: "900" })).toBe(500);
  });

  it("an imported building with levels gets a height; one without stays without (and the venue is still valid)", () => {
    const tall = OSM.replace('<tag k="building" v="yes"/>', '<tag k="building" v="yes"/><tag k="building:levels" v="2"/>');
    const { venue } = osmToVenue(parseOsm(tall), { id: "osm-test" });
    expect(venue.obstacles[0]?.height).toBe(6.4);
    expect(validateVenue(venue).ok).toBe(true);
    const plain = osmToVenue(parseOsm(OSM), { id: "osm-test" }).venue;
    expect(plain.obstacles[0]?.height).toBeUndefined();
  });
});
