/**
 * Sun position, sky colour and light levels for the 3D view's time of day (pure, no three.js).
 *
 * A simple solar model for Belgrade (44.8° N) on a mid-season day (late April / mid-August):
 * declination 11.1°, solar noon at 12:45 local clock time, which gives sunrise at about 6:00 and
 * sunset at about 19:30. Good enough for a picture; nothing in the simulation depends on it.
 *
 * Every function writes into an `out` object so the per-frame callers allocate nothing.
 */

const DEG = Math.PI / 180;
export const LATITUDE_DEG = 44.8;
export const DECLINATION_DEG = 11.1;
/** Solar noon in minutes after midnight (local clock time). */
export const SOLAR_NOON_MIN = 12 * 60 + 45;

const SIN_LAT = Math.sin(LATITUDE_DEG * DEG);
const COS_LAT = Math.cos(LATITUDE_DEG * DEG);
const SIN_DEC = Math.sin(DECLINATION_DEG * DEG);
const COS_DEC = Math.cos(DECLINATION_DEG * DEG);

export interface SunPosition {
  /** Degrees above the horizon (negative below). */
  elevation: number;
  /** Degrees clockwise from north. */
  azimuth: number;
  /** Unit vector towards the sun in world space (x east, y up, z south). */
  x: number;
  y: number;
  z: number;
}

export function newSunPosition(): SunPosition {
  return { elevation: 0, azimuth: 0, x: 0, y: 1, z: 0 };
}

/** Sun position at `minutes` after midnight. */
export function solarPosition(minutes: number, out: SunPosition): SunPosition {
  const hourAngle = ((minutes - SOLAR_NOON_MIN) / 4) * DEG; // 15° per hour
  const sinAlt = SIN_LAT * SIN_DEC + COS_LAT * COS_DEC * Math.cos(hourAngle);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  const cosAlt = Math.cos(alt);
  let cosAz = cosAlt > 1e-9 ? (SIN_DEC - sinAlt * SIN_LAT) / (cosAlt * COS_LAT) : 1;
  cosAz = Math.max(-1, Math.min(1, cosAz));
  let az = Math.acos(cosAz);
  // Afternoon (and evening): the sun is in the west.
  const h = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle));
  if (h > 0) az = 2 * Math.PI - az;
  out.elevation = alt / DEG;
  out.azimuth = az / DEG;
  out.x = cosAlt * Math.sin(az);
  out.y = sinAlt;
  out.z = -cosAlt * Math.cos(az);
  return out;
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function newRgb(): Rgb {
  return { r: 0, g: 0, b: 0 };
}

function hexRgb(hex: number): Rgb {
  return { r: ((hex >> 16) & 255) / 255, g: ((hex >> 8) & 255) / 255, b: (hex & 255) / 255 };
}

/** Sky keyframes by sun elevation (degrees), sRGB. */
const SKY: readonly { e: number; c: Rgb }[] = [
  { e: -90, c: hexRgb(0x070d1d) },
  { e: -16, c: hexRgb(0x0b1430) }, // night navy
  { e: -9, c: hexRgb(0x232a58) }, // late dusk, deep indigo
  { e: -4, c: hexRgb(0x5a4272) }, // dusk, mauve
  { e: 0, c: hexRgb(0xd9805a) }, // sunset orange
  { e: 4, c: hexRgb(0xeeae7c) }, // golden hour
  { e: 11, c: hexRgb(0xadcbe3) }, // pale blue
  { e: 25, c: hexRgb(0x88bde8) }, // day blue
  { e: 90, c: hexRgb(0x78b2e6) },
];

function lerpRgb(a: Rgb, b: Rgb, t: number, out: Rgb): Rgb {
  out.r = a.r + (b.r - a.r) * t;
  out.g = a.g + (b.g - a.g) * t;
  out.b = a.b + (b.b - a.b) * t;
  return out;
}

/** Sky (and fog) colour, sRGB 0..1, for a sun elevation. Dark page theme: a little darker. */
export function skyColor(elevation: number, dark: boolean, out: Rgb): Rgb {
  const e = Math.max(-90, Math.min(90, elevation));
  let k = 1;
  while (k < SKY.length - 1 && (SKY[k] as { e: number }).e < e) k++;
  const a = SKY[k - 1] as { e: number; c: Rgb };
  const b = SKY[k] as { e: number; c: Rgb };
  lerpRgb(a.c, b.c, (e - a.e) / (b.e - a.e), out);
  if (dark) {
    out.r *= 0.82;
    out.g *= 0.82;
    out.b *= 0.86;
  }
  return out;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Light intensities and colours (linear-ish 0..1 factors) for a sun elevation. */
export interface LightLevels {
  /** Key directional light: follows the sun by day and the moon by night. */
  keyIsSun: boolean;
  keyIntensity: number;
  key: Rgb;
  /** Sky/ground fill light. */
  hemiIntensity: number;
  hemiSky: Rgb;
  hemiGround: Rgb;
  /** Warm "street lamps" fill (0 by day). */
  lampIntensity: number;
}

export function newLightLevels(): LightLevels {
  return { keyIsSun: true, keyIntensity: 0, key: newRgb(), hemiIntensity: 0, hemiSky: newRgb(), hemiGround: newRgb(), lampIntensity: 0 };
}

const SUN_HIGH = hexRgb(0xfff4e6);
const SUN_LOW = hexRgb(0xff8a45);
const MOON = hexRgb(0xa9b8ff);
const HEMI_DAY = hexRgb(0xdce9ff);
const HEMI_DUSK = hexRgb(0xffc7a8);
const HEMI_NIGHT = hexRgb(0x7d8fcc);
const GROUND_DAY = hexRgb(0x77705f);
const GROUND_NIGHT = hexRgb(0x2c2e3c);
const tmp = newRgb();

/** Peak intensities (three.js physical units, tuned for ACES tone mapping at exposure 1). */
export const SUN_PEAK = 2.8;
export const MOON_PEAK = 0.5;
export const HEMI_DAY_INTENSITY = 1.05;
export const HEMI_NIGHT_INTENSITY = 0.6;
export const LAMP_PEAK = 0.75;
/** Below this elevation the key light switches from the sun to the moon (both are dark there). */
export const KEY_SWITCH_DEG = -3;

export function lightLevels(elevation: number, dark: boolean, out: LightLevels): LightLevels {
  const e = elevation;
  out.keyIsSun = e >= KEY_SWITCH_DEG;
  if (out.keyIsSun) {
    out.keyIntensity = SUN_PEAK * smoothstep(KEY_SWITCH_DEG, 14, e);
    lerpRgb(SUN_HIGH, SUN_LOW, 1 - smoothstep(0, 25, e), out.key);
  } else {
    out.keyIntensity = MOON_PEAK * (1 - smoothstep(-12, KEY_SWITCH_DEG, e));
    out.key.r = MOON.r;
    out.key.g = MOON.g;
    out.key.b = MOON.b;
  }
  const day = smoothstep(-10, 10, e);
  out.hemiIntensity = HEMI_NIGHT_INTENSITY + (HEMI_DAY_INTENSITY - HEMI_NIGHT_INTENSITY) * day;
  // Sky fill: night blue → warm dusk (around the horizon) → day.
  const dusk = 1 - Math.min(1, Math.abs(e - 1) / 9);
  lerpRgb(HEMI_NIGHT, HEMI_DAY, day, tmp);
  lerpRgb(tmp, HEMI_DUSK, Math.max(0, dusk) * 0.7, out.hemiSky);
  lerpRgb(GROUND_NIGHT, GROUND_DAY, day, out.hemiGround);
  out.lampIntensity = LAMP_PEAK * (1 - smoothstep(-7, 0, e));
  if (dark) out.hemiIntensity *= 0.92;
  return out;
}
