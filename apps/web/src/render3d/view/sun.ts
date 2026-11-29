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

/**
 * Sky keyframes by sun elevation (degrees), sRGB: the colour at the horizon (also the fog colour,
 * so the ground fades into the sky) and at the zenith. Overhead the sky stays blue through sunset;
 * only the horizon turns orange.
 */
const SKY: readonly { e: number; horizon: Rgb; zenith: Rgb }[] = [
  { e: -90, horizon: hexRgb(0x0a1430), zenith: hexRgb(0x03060f) },
  { e: -18, horizon: hexRgb(0x0c1834), zenith: hexRgb(0x040914) }, // night
  { e: -10, horizon: hexRgb(0x1f2c55), zenith: hexRgb(0x08112a) }, // late dusk, deep indigo
  { e: -5, horizon: hexRgb(0x5e4c78), zenith: hexRgb(0x16244c) }, // dusk, mauve
  { e: -1, horizon: hexRgb(0xd27e5c), zenith: hexRgb(0x2a4474) }, // sunset orange
  { e: 3, horizon: hexRgb(0xf0a36c), zenith: hexRgb(0x4670a6) }, // golden hour
  { e: 10, horizon: hexRgb(0xe3d2bd), zenith: hexRgb(0x5a8ccb) },
  { e: 25, horizon: hexRgb(0xc4dbef), zenith: hexRgb(0x4a86d2) }, // day blue
  { e: 90, horizon: hexRgb(0xbcd6ee), zenith: hexRgb(0x3f7cce) },
];

function lerpRgb(a: Rgb, b: Rgb, t: number, out: Rgb): Rgb {
  out.r = a.r + (b.r - a.r) * t;
  out.g = a.g + (b.g - a.g) * t;
  out.b = a.b + (b.b - a.b) * t;
  return out;
}

function skyKey(elevation: number): { a: (typeof SKY)[number]; b: (typeof SKY)[number]; t: number } {
  const e = Math.max(-90, Math.min(90, elevation));
  let k = 1;
  while (k < SKY.length - 1 && (SKY[k] as { e: number }).e < e) k++;
  const a = SKY[k - 1] as (typeof SKY)[number];
  const b = SKY[k] as (typeof SKY)[number];
  return { a, b, t: (e - a.e) / (b.e - a.e) };
}

function darken(dark: boolean, out: Rgb): Rgb {
  if (dark) {
    out.r *= 0.82;
    out.g *= 0.82;
    out.b *= 0.86;
  }
  return out;
}

/** Horizon (and fog) colour, sRGB 0..1, for a sun elevation. Dark page theme: a little darker. */
export function skyColor(elevation: number, dark: boolean, out: Rgb): Rgb {
  const { a, b, t } = skyKey(elevation);
  return darken(dark, lerpRgb(a.horizon, b.horizon, t, out));
}

/** Zenith colour, sRGB 0..1, for a sun elevation. */
export function zenithColor(elevation: number, dark: boolean, out: Rgb): Rgb {
  const { a, b, t } = skyKey(elevation);
  return darken(dark, lerpRgb(a.zenith, b.zenith, t, out));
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
  /** How dark it is, 0 (day) to 1 (night): lamps, lit windows, stars, bloom. */
  night: number;
  /** Tone-mapping exposure. */
  exposure: number;
  /** Strength of the sky's image-based light (scene.environmentIntensity). */
  envIntensity: number;
  /** Sun glow around the sun in the sky (0..1, strongest at sunset). */
  sunGlow: number;
}

export function newLightLevels(): LightLevels {
  return {
    keyIsSun: true,
    keyIntensity: 0,
    key: newRgb(),
    hemiIntensity: 0,
    hemiSky: newRgb(),
    hemiGround: newRgb(),
    lampIntensity: 0,
    night: 0,
    exposure: 1,
    envIntensity: 0,
    sunGlow: 0,
  };
}

/*
 * Balance: the key light warms towards sunset, but the fill stays a cool sky blue (the sky overhead
 * is still blue), and the ground bounce is a neutral green-grey rather than brown. A warm key plus
 * a warm fill on sage grass is what made the evening look muddy olive-brown.
 */
const SUN_HIGH = hexRgb(0xfff3e2);
const SUN_LOW = hexRgb(0xffcf9e);
const MOON = hexRgb(0xc4d4ff);
const HEMI_DAY = hexRgb(0xd6e6ff);
const HEMI_DUSK = hexRgb(0xcfd6e2);
const HEMI_NIGHT = hexRgb(0x4f78b0);
const GROUND_DAY = hexRgb(0x8c927e);
const GROUND_NIGHT = hexRgb(0x26323a);
const tmp = newRgb();

/** Peak intensities (three.js physical units, tuned for ACES tone mapping). */
export const SUN_PEAK = 2.7;
export const MOON_PEAK = 0.85;
export const HEMI_DAY_INTENSITY = 0.8;
export const HEMI_NIGHT_INTENSITY = 0.55;
export const LAMP_PEAK = 0.3;
/** Below this elevation the key light switches from the sun to the moon (both are dark there). */
export const KEY_SWITCH_DEG = -3;

export function lightLevels(elevation: number, dark: boolean, out: LightLevels): LightLevels {
  const e = elevation;
  out.keyIsSun = e >= KEY_SWITCH_DEG;
  if (out.keyIsSun) {
    out.keyIntensity = SUN_PEAK * smoothstep(KEY_SWITCH_DEG, 9, e);
    lerpRgb(SUN_HIGH, SUN_LOW, (1 - smoothstep(2, 30, e)) * 0.8, out.key);
  } else {
    out.keyIntensity = MOON_PEAK * (1 - smoothstep(-12, KEY_SWITCH_DEG, e));
    out.key.r = MOON.r;
    out.key.g = MOON.g;
    out.key.b = MOON.b;
  }
  const day = smoothstep(-10, 10, e);
  out.hemiIntensity = HEMI_NIGHT_INTENSITY + (HEMI_DAY_INTENSITY - HEMI_NIGHT_INTENSITY) * day;
  // Sky fill: night blue → soft lavender-blue at dusk → day; never orange.
  const dusk = Math.max(0, 1 - Math.abs(e - 1) / 10);
  lerpRgb(HEMI_NIGHT, HEMI_DAY, day, tmp);
  lerpRgb(tmp, HEMI_DUSK, dusk * 0.5, out.hemiSky);
  lerpRgb(GROUND_NIGHT, GROUND_DAY, day, out.hemiGround);
  out.night = 1 - smoothstep(-7, 0, e);
  out.lampIntensity = LAMP_PEAK * out.night;
  // Brighter exposure as the light drops, so dusk and night stay readable; a touch under 1 by day
  // for contrast.
  out.exposure = 0.85 + 0.3 * (1 - smoothstep(0, 20, e)) * smoothstep(-6, 0, e) + 0.28 * out.night;
  out.envIntensity = 0.2 + 0.15 * day;
  out.sunGlow = (0.25 + 0.75 * (1 - smoothstep(0, 18, e))) * smoothstep(-14, -3, e);
  if (dark) out.hemiIntensity *= 0.92;
  return out;
}
