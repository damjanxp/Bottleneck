import { exampleVenues } from "@bottleneck/examples";
import { describe, expect, it } from "vitest";
import { computeTrace } from "./trace.ts";
import { TRACE_3_LANES, TRACE_5_LANES, type ScenarioTrace } from "./traceData.ts";

const concert = exampleVenues.find((v) => v.id === "belgrade-fair-concert");
const scenario = (id: string) => {
  const s = concert?.scenarios.find((x) => x.id === id);
  if (!concert || !s) throw new Error(`missing example ${id}`);
  return { venue: concert.venue, scenario: s };
};

/** The first `n` samples of every series. */
function prefix(t: ScenarioTrace, n: number) {
  return { ...t, screening: t.screening.map((l) => l.slice(0, n)), gate: t.gate.map((l) => l.slice(0, n)), walking: t.walking.slice(0, n), inside: t.inside.slice(0, n) };
}

describe("landing trace (precomputed engine runs)", () => {
  // A full run takes several seconds; the first 35 minutes (gates open at -90 min) are cheap and
  // catch any change in the engine's numbers. Regenerate traceData.ts when this fails on purpose.
  const UNTIL = -55 * 60;
  for (const stored of [TRACE_3_LANES, TRACE_5_LANES]) {
    it(`${stored.id} still matches the engine`, () => {
      const { venue, scenario: s } = scenario(stored.id);
      const fresh = computeTrace(venue, s, UNTIL);
      expect(fresh.walking.length).toBeGreaterThan(30);
      expect(prefix(stored, fresh.walking.length)).toEqual(fresh);
    });
  }

  it("has the shape the scene expects", () => {
    for (const t of [TRACE_3_LANES, TRACE_5_LANES]) {
      const n = t.walking.length;
      expect(t.inside).toHaveLength(n);
      for (const lane of [...t.screening, ...t.gate]) expect(lane).toHaveLength(n);
    }
    // The story: three lanes jam (over a thousand people at the gate), five lanes do not.
    const peak = (t: ScenarioTrace) => Math.max(...t.walking.map((_, i) => t.gate.reduce((a, l) => a + (l[i] ?? 0), 0)));
    expect(peak(TRACE_3_LANES)).toBeGreaterThan(1000);
    expect(peak(TRACE_5_LANES)).toBeLessThan(150);
  });

  // To regenerate traceData.ts after an intended engine change: un-skip, run, paste the output.
  it.skip("prints full traces", () => {
    for (const id of ["concert-3-lanes", "concert-5-lanes"]) {
      const { venue, scenario: s } = scenario(id);
      console.log(JSON.stringify(computeTrace(venue, s)));
    }
  }, 120_000);
});
