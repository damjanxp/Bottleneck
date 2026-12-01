import { describe, expect, it } from "vitest";
import { lightLevels, newLightLevels, newRgb, newSunPosition, skyColor, solarPosition, zenithColor } from "./sun.ts";

const at = (h: number, m = 0) => h * 60 + m;
const sun = (minutes: number) => solarPosition(minutes, newSunPosition());
const luma = (c: { r: number; g: number; b: number }) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

describe("sun position (Belgrade, mid-season)", () => {
  it("is high at noon and below the horizon late in the evening", () => {
    const noon = sun(at(12, 45));
    expect(noon.elevation).toBeGreaterThan(50);
    expect(noon.elevation).toBeLessThan(60);
    expect(Math.abs(noon.azimuth - 180)).toBeLessThan(1); // due south
    expect(noon.z).toBeGreaterThan(0); // south is world +z
    expect(sun(at(12)).elevation).toBeGreaterThan(0);
    expect(sun(at(23)).elevation).toBeLessThan(-20);
  });

  it("rises around 6:00 in the east and sets around 19:30 in the west", () => {
    expect(sun(at(5, 50)).elevation).toBeLessThan(0);
    expect(sun(at(6, 10)).elevation).toBeGreaterThan(0);
    expect(sun(at(19, 20)).elevation).toBeGreaterThan(0);
    expect(sun(at(19, 40)).elevation).toBeLessThan(0);
    expect(sun(at(7)).x).toBeGreaterThan(0); // east = +x
    expect(sun(at(19)).x).toBeLessThan(0);
  });

  it("gives a unit direction", () => {
    for (const m of [0, at(9), at(15, 30), at(21)]) {
      const s = sun(m);
      expect(Math.hypot(s.x, s.y, s.z)).toBeCloseTo(1, 9);
    }
  });
});

describe("sky colour", () => {
  const sky = (m: number, dark = false) => skyColor(sun(m).elevation, dark, newRgb());

  it("is blue at noon, orange at sunset, dark at 20:30 and navy at 23:00", () => {
    const noon = sky(at(12, 45));
    expect(noon.b).toBeGreaterThan(noon.r);
    const sunset = sky(at(19, 25));
    expect(sunset.r).toBeGreaterThan(sunset.b);
    const dusk = sky(at(20, 30));
    const night = sky(at(23));
    expect(luma(noon)).toBeGreaterThan(luma(dusk));
    expect(luma(dusk)).toBeGreaterThan(luma(night));
    expect(night.b).toBeGreaterThan(night.r);
    expect(luma(night)).toBeLessThan(0.1);
  });

  it("is a little darker in the dark theme", () => {
    expect(luma(sky(at(12), true))).toBeLessThan(luma(sky(at(12), false)));
  });
});

describe("light levels", () => {
  const lv = (m: number) => lightLevels(sun(m).elevation, false, newLightLevels());

  it("uses the sun by day and the moon plus lamps at night, keeping the scene lit", () => {
    const noon = lv(at(13));
    expect(noon.keyIsSun).toBe(true);
    expect(noon.keyIntensity).toBeGreaterThan(2);
    expect(noon.lampIntensity).toBe(0);
    const night = lv(at(22));
    expect(night.keyIsSun).toBe(false);
    expect(night.lampIntensity).toBeGreaterThan(0.25);
    expect(night.night).toBe(1);
    expect(noon.night).toBe(0);
    // Legible at 22:00: total fill stays well above zero.
    expect(night.hemiIntensity + night.lampIntensity + night.keyIntensity).toBeGreaterThan(1.2);
  });

  it("changes continuously through dusk (no jump when the key light swaps to the moon)", () => {
    let prev = lv(at(18));
    for (let m = at(18) + 1; m <= at(22); m++) {
      const cur = lv(m);
      expect(Math.abs(cur.keyIntensity - prev.keyIntensity)).toBeLessThan(0.15);
      expect(Math.abs(cur.hemiIntensity - prev.hemiIntensity)).toBeLessThan(0.05);
      expect(Math.abs(cur.lampIntensity - prev.lampIntensity)).toBeLessThan(0.05);
      expect(Math.abs(cur.exposure - prev.exposure)).toBeLessThan(0.02);
      expect(Math.abs(cur.night - prev.night)).toBeLessThan(0.05);
      prev = cur;
    }
  });

  it("warms the sun near the horizon", () => {
    const evening = lv(at(18, 45));
    expect(evening.key.b).toBeLessThan(evening.key.r * 0.7);
  });
});

describe("sky gradient and exposure", () => {
  const el = (m: number) => sun(m).elevation;

  it("keeps the zenith blue and darker than the horizon at sunset", () => {
    const z = zenithColor(el(at(19, 25)), false, newRgb());
    const h = skyColor(el(at(19, 25)), false, newRgb());
    expect(z.b).toBeGreaterThan(z.r);
    expect(luma(z)).toBeLessThan(luma(h));
  });

  it("keeps the evening fill neutral or cool, never orange (no muddy ground)", () => {
    const l = lightLevels(el(at(19)), false, newLightLevels());
    expect(l.hemiSky.b).toBeGreaterThanOrEqual(l.hemiSky.r * 0.95);
    // The ground bounce is not brown: green at least as strong as red.
    expect(l.hemiGround.g).toBeGreaterThanOrEqual(l.hemiGround.r);
  });

  it("raises the exposure at dusk and night for legibility", () => {
    const noon = lightLevels(el(at(13)), false, newLightLevels());
    const night = lightLevels(el(at(22)), false, newLightLevels());
    expect(night.exposure).toBeGreaterThan(noon.exposure);
    expect(noon.exposure).toBeLessThan(1);
    expect(noon.envIntensity).toBeGreaterThan(night.envIntensity);
  });

  it("glows around the sun at sunset more than at noon, and not at all at midnight", () => {
    const g = (m: number) => lightLevels(el(m), false, newLightLevels()).sunGlow;
    expect(g(at(19, 20))).toBeGreaterThan(g(at(13)));
    expect(g(at(0))).toBe(0);
  });
});
