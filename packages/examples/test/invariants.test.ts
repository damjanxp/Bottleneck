/**
 * Spec 7.1 invariants that need the file system or a whole example (Phase 6, D-078). The engine's
 * own tests cannot read files: its test build has no Node types on purpose (invariant 6).
 */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createRun } from "@bottleneck/engine";
import type { Scenario, Venue } from "@bottleneck/schema";
import { exampleVenues } from "../src/index.ts";

const engineSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../engine/src");

describe("invariant 6: engine purity", () => {
  const files = readdirSync(engineSrc).filter((f) => f.endsWith(".ts"));
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');

  it("the engine imports only its own files and the schema types", () => {
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) {
      const src = readFileSync(path.join(engineSrc, f), "utf8");
      for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gm)) {
        const spec = m[1] as string;
        expect(spec.startsWith("./") || spec === "@bottleneck/schema", `${f} imports ${spec}`).toBe(true);
      }
    }
  });

  it("the engine uses no DOM, network, clock, Node or Math.random", () => {
    const forbidden = /\b(window|document|navigator|localStorage|fetch|XMLHttpRequest|WebSocket|Worker|setTimeout|setInterval|performance|Date|process|require|Math\.random)\b/;
    // The scan sees real code (comments and strings removed, code kept) and would catch a use.
    expect(strip(readFileSync(path.join(engineSrc, "run.ts"), "utf8"))).toContain("export function createRun");
    expect(forbidden.test(strip('const t = Date.now(); // "x"'))).toBe(true);
    for (const f of files) {
      const code = strip(readFileSync(path.join(engineSrc, f), "utf8"));
      const hit = code.split("\n").find((line) => forbidden.test(line));
      expect(hit, `${f}: ${hit}`).toBeUndefined();
    }
  });
});

describe("invariant 2: the background image is display only", () => {
  it("a different map image (or none) gives a bit-identical metrics hash", () => {
    const ex = exampleVenues.find((v) => v.scenarioInfo.some((s) => s.id === "concert-5-lanes"));
    const venue = ex?.venue as Venue;
    const scenario: Scenario = { ...(ex?.scenarioInfo.find((s) => s.id === "concert-5-lanes")?.scenario as Scenario), attendance: 300 };
    const hash = (v: Venue) => {
      const run = createRun(v, scenario);
      while (!run.done) run.step();
      return run.metricsHash();
    };
    const withImage: Venue = { ...venue, background: { image: "other-map.png", widthPx: 1200, heightPx: 800, metresPerPixel: 0.37, origin: { x: -50, y: 20 } } };
    const { background: _drop, ...noImage } = venue;
    const a = hash(venue);
    expect(hash(withImage)).toBe(a);
    expect(hash(noImage as Venue)).toBe(a);
  }, 120_000);
});
