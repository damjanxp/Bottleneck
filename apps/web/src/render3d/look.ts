/**
 * The 3D view's look (D-083 R8): "flow" (night, the landing page's scene: dark ground with a faint
 * grid, dark glass buildings with cyan edges, glowing road markings, lanes lit by their pressure and
 * a glow on the ground under crowds) or "daylight" (the sun follows the scenario's clock). Flow is
 * the default: events run in the evening, and it matches the brand. The choice is remembered in
 * this browser.
 */

export type Look3D = "flow" | "daylight";

export const LOOK_STORAGE_KEY = "bottleneck.look3d.v1";

/** The look chosen in this browser (flow unless daylight was chosen; storage may be unavailable). */
export function storedLook3D(): Look3D {
  try {
    return window.localStorage.getItem(LOOK_STORAGE_KEY) === "daylight" ? "daylight" : "flow";
  } catch {
    return "flow";
  }
}

export function storeLook3D(look: Look3D): void {
  try {
    window.localStorage.setItem(LOOK_STORAGE_KEY, look);
  } catch {
    // Blocked storage: the choice lasts until the page is reloaded.
  }
}

/** Clock time the flow look shows (minutes after midnight): full night, the moon as the key light. */
export const FLOW_NIGHT_MINUTES = 23 * 60;

/** The landing page's scene colours (landing/LandingScene.ts), for the flow look. */
export const FLOW = {
  ground: 0x070a12,
  grid: 0x1a2440,
  floor: 0x0d1322,
  floorLine: 0x1d2944,
  accent: 0x22d3ee,
  violet: 0xa78bfa,
  glass: 0x1a2436,
  /** The pressure ramp, flowing → jammed (cyan, teal, amber, orange, pink). */
  ramp: [0x22d3ee, 0x5eead4, 0xfbbf24, 0xfb923c, 0xfb4d7a] as const,
} as const;
