/**
 * Quality levels for the 3D view's image (post-processing, shadows, resolution), the first guess
 * from the device, and the frame-time monitor that lowers the level when frames get slow.
 * Pure (no DOM, no three.js), so it is easy to test.
 */

export type Quality = "high" | "medium" | "low";
export const QUALITIES: readonly Quality[] = ["high", "medium", "low"];

export interface QualitySettings {
  /** Highest device pixel ratio rendered. */
  pixelRatioCap: number;
  /** Post-processing on (composer); off = straight to the canvas with its own MSAA. */
  post: boolean;
  /** MSAA samples of the scene render target (0 = none, FXAA instead). */
  msaa: number;
  /** Ambient occlusion (GTAO) on, its sample count and its resolution as a fraction of the frame. */
  ao: boolean;
  aoSamples: number;
  aoScale: number;
  /** Samples of the AO denoise pass. */
  aoDenoiseSamples: number;
  /** Bloom on lamps, lit windows and stage lights; resolution of its first level as a fraction of the frame. */
  bloom: boolean;
  bloomScale: number;
  /** Shadow map size for a large venue, and the PCF blur radius (texels). */
  shadowMapSize: number;
  shadowRadius: number;
  /** The city round the venue in full (parked and moving cars, lamp pools, trees); off keeps its streets and buildings. */
  cityDetail: boolean;
}

export const QUALITY: Readonly<Record<Quality, Readonly<QualitySettings>>> = {
  high: { pixelRatioCap: 2, post: true, msaa: 4, ao: true, aoSamples: 16, aoScale: 0.5, aoDenoiseSamples: 16, bloom: true, bloomScale: 1, shadowMapSize: 4096, shadowRadius: 3, cityDetail: true },
  medium: { pixelRatioCap: 1, post: true, msaa: 0, ao: true, aoSamples: 6, aoScale: 0.35, aoDenoiseSamples: 4, bloom: true, bloomScale: 0.5, shadowMapSize: 2048, shadowRadius: 2.5, cityDetail: true },
  low: { pixelRatioCap: 1, post: false, msaa: 0, ao: false, aoSamples: 0, aoScale: 0.5, aoDenoiseSamples: 0, bloom: false, bloomScale: 0.5, shadowMapSize: 1024, shadowRadius: 1.5, cityDetail: false },
};

export function lowerQuality(q: Quality): Quality {
  return q === "high" ? "medium" : "low";
}

export function isQuality(s: unknown): s is Quality {
  return s === "high" || s === "medium" || s === "low";
}

export interface DeviceInfo {
  devicePixelRatio: number;
  /** Unmasked GPU name if the browser tells it (WEBGL_debug_renderer_info), else null. */
  gpu: string | null;
  maxSamples: number;
  /** Touch device with a small screen (phone or small tablet). */
  mobile: boolean;
  /** CSS pixels of the screen (width × height). */
  screenPixels: number;
}

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/i;
const DISCRETE = /nvidia|geforce|quadro|rtx|gtx|radeon (rx|pro)|rx \d{3,4}|apple m\d (pro|max|ultra)/i;
const INTEGRATED = /intel|uhd|iris|mali|adreno|powervr|apple|vega|radeon\(tm\) graphics|radeon graphics/i;

/** The first guess: discrete GPUs high, integrated medium, software rendering and phones low. */
export function initialQuality(d: DeviceInfo): Quality {
  const gpu = d.gpu ?? "";
  if (SOFTWARE.test(gpu)) return "low";
  if (d.mobile) return "low";
  if (d.maxSamples < 1) return "low";
  if (DISCRETE.test(gpu)) return "high";
  if (INTEGRATED.test(gpu)) return "medium";
  // Unknown GPU name (browsers may hide it): medium, the monitor lowers it if needed.
  return "medium";
}

/** p95 frame interval above which a level is too slow (ms). High needs headroom; medium and low a steady 30 fps. */
export const SLOW_P95_MS: Readonly<Record<Quality, number>> = { high: 24, medium: 36, low: Infinity };
/** How long the frames must have been slow (ms of animated frames) before lowering. */
export const SLOW_WINDOW_MS = 3000;
/** Intervals longer than this are pauses (tab switch, a dropped frame burst), not frame times. */
const MAX_INTERVAL_MS = 250;
const MIN_SAMPLES = 40;

/** Collects frame intervals while the view animates and says when to lower the quality. */
export class FrameMonitor {
  private readonly times: number[] = [];
  private readonly intervals: number[] = [];
  private readonly sorted: number[] = [];

  /** Adds one frame interval (ms) at time `now` (ms); true when `quality` should be lowered now. */
  add(intervalMs: number, now: number, quality: Quality): boolean {
    if (!(intervalMs > 0) || intervalMs > MAX_INTERVAL_MS) return false;
    this.times.push(now);
    this.intervals.push(intervalMs);
    while (this.times.length > 0 && now - (this.times[0] as number) > SLOW_WINDOW_MS) {
      this.times.shift();
      this.intervals.shift();
    }
    const span = now - (this.times[0] as number);
    if (this.intervals.length < MIN_SAMPLES || span < SLOW_WINDOW_MS * 0.8) return false;
    if (this.p95() <= SLOW_P95_MS[quality]) return false;
    this.reset();
    return true;
  }

  p95(): number {
    const s = this.sorted;
    s.length = 0;
    for (const v of this.intervals) s.push(v);
    if (s.length === 0) return 0;
    s.sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] as number;
  }

  reset(): void {
    this.times.length = 0;
    this.intervals.length = 0;
  }
}
