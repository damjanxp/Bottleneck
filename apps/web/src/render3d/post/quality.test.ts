import { describe, expect, it } from "vitest";
import { aoRadius, bloomParams } from "./pipeline.ts";
import { FrameMonitor, QUALITY, SLOW_WINDOW_MS, initialQuality, isQuality, lowerQuality, type DeviceInfo } from "./quality.ts";

const device = (over: Partial<DeviceInfo>): DeviceInfo => ({ devicePixelRatio: 1, gpu: null, maxSamples: 4, mobile: false, screenPixels: 1920 * 1080, ...over });

describe("quality levels", () => {
  it("guesses from the device", () => {
    expect(initialQuality(device({ gpu: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)" }))).toBe("high");
    expect(initialQuality(device({ gpu: "ANGLE (Intel, Intel(R) UHD Graphics (0x0000A7A8) Direct3D11)" }))).toBe("medium");
    expect(initialQuality(device({ gpu: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" }))).toBe("low");
    expect(initialQuality(device({ gpu: "Adreno (TM) 740", mobile: true }))).toBe("low");
    expect(initialQuality(device({ gpu: null }))).toBe("medium");
    expect(initialQuality(device({ gpu: "NVIDIA GeForce", maxSamples: 0 }))).toBe("low");
  });

  it("steps down and validates names", () => {
    expect(lowerQuality("high")).toBe("medium");
    expect(lowerQuality("medium")).toBe("low");
    expect(lowerQuality("low")).toBe("low");
    expect(isQuality("medium")).toBe(true);
    expect(isQuality("ultra")).toBe(false);
  });

  it("low has no post-processing, AO or bloom; higher levels only add", () => {
    expect(QUALITY.low.post || QUALITY.low.ao || QUALITY.low.bloom).toBe(false);
    expect(QUALITY.medium.ao && QUALITY.medium.bloom).toBe(true);
    expect(QUALITY.high.aoSamples).toBeGreaterThanOrEqual(QUALITY.medium.aoSamples);
    expect(QUALITY.high.shadowMapSize).toBeGreaterThanOrEqual(QUALITY.medium.shadowMapSize);
    expect(QUALITY.medium.shadowMapSize).toBeGreaterThan(QUALITY.low.shadowMapSize);
  });
});

describe("frame monitor", () => {
  function feed(m: FrameMonitor, ms: number, seconds: number, quality: "high" | "medium"): { lowered: boolean; at: number } {
    let t = 0;
    while (t < seconds * 1000) {
      t += ms;
      if (m.add(ms, t, quality)) return { lowered: true, at: t };
    }
    return { lowered: false, at: t };
  }

  it("lowers medium after about 3 s of 40 ms frames, not at 60 fps", () => {
    expect(feed(new FrameMonitor(), 16.7, 10, "medium").lowered).toBe(false);
    const slow = feed(new FrameMonitor(), 40, 10, "medium");
    expect(slow.lowered).toBe(true);
    expect(slow.at).toBeGreaterThan(SLOW_WINDOW_MS * 0.79);
    expect(slow.at).toBeLessThan(SLOW_WINDOW_MS * 1.2);
  });

  it("asks more headroom from high (30 ms frames are too slow there, fine on medium)", () => {
    expect(feed(new FrameMonitor(), 30, 6, "high").lowered).toBe(true);
    expect(feed(new FrameMonitor(), 30, 6, "medium").lowered).toBe(false);
  });

  it("ignores short hitches and pauses", () => {
    const m = new FrameMonitor();
    let t = 0;
    let lowered = false;
    for (let i = 0; i < 600; i++) {
      const ms = i % 100 === 0 ? 80 : 16.7; // 1 % hitches
      t += ms;
      if (m.add(ms, t, "medium")) lowered = true;
    }
    expect(m.add(5000, t + 5000, "medium")).toBe(false);
    expect(lowered).toBe(false);
  });
});

describe("post settings by time and camera", () => {
  it("blooms more and from dimmer pixels at night", () => {
    const day = bloomParams(0);
    const night = bloomParams(1);
    expect(night.strength).toBeGreaterThan(day.strength);
    expect(night.threshold).toBeLessThan(day.threshold);
    // By day only things far brighter than a lit white floor bloom.
    expect(day.threshold).toBeGreaterThan(1.5);
  });

  it("grows the AO radius with the camera height, within limits", () => {
    expect(aoRadius(20)).toBeLessThan(aoRadius(200));
    expect(aoRadius(0)).toBeGreaterThan(0);
    expect(aoRadius(1e6)).toBeLessThanOrEqual(6);
  });
});
