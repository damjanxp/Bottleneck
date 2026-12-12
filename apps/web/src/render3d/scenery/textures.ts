/**
 * Procedural textures for the 3D venue (D-079 polish), all made in code as DataTextures (no files,
 * no fetches, CSP D-009; DataTextures also build in the Node tests): grass, paving, asphalt,
 * roofs, concrete, building façades with lit windows, shop fronts, and a soft light pool.
 *
 * Every texture tiles seamlessly (periodic noise) and is meant for world-space UVs in metres, with
 * `repeat` set to 1 / (metres per tile).
 */

import * as THREE from "three";
import { hash3 } from "./hash.ts";

type Rgb = [number, number, number];

function rgb(hex: number): Rgb {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}

function lerp3(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** Hash noise in [0, 1) for integer lattice points. */
function h01(seed: number, x: number, y: number): number {
  return hash3(seed, x, y) / 4294967296;
}

/** Smooth value noise with period `period` lattice cells over the texture (seamless). */
function vnoise(seed: number, u: number, v: number, period: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const w = (k: number) => ((k % period) + period) % period;
  const a = h01(seed, w(x0), w(y0));
  const b = h01(seed, w(x0 + 1), w(y0));
  const c = h01(seed, w(x0), w(y0 + 1));
  const d = h01(seed, w(x0 + 1), w(y0 + 1));
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Fractal noise (seamless): octaves of vnoise from `period` upwards. */
function fbm(seed: number, u: number, v: number, period: number, octaves: number): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    sum += amp * vnoise(seed + o * 101, u, v, p);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

export interface TexOptions {
  srgb?: boolean;
  /** Metres per tile in u and v (sets `repeat`). */
  metres?: [number, number];
}

function finish(data: Uint8Array, w: number, h: number, opts: TexOptions): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.colorSpace = opts.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  if (opts.metres) tex.repeat.set(1 / opts.metres[0], 1 / opts.metres[1]);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Pixel data of every texture made so far, by name: the textures are the same for every venue, so
 * a rebuild (a new venue, the editor preview) only wraps the cached pixels in new DataTextures
 * (about 2 MB in all). Each build still owns, and disposes, its own texture objects.
 */
const pixelCache = new Map<string, { data: Uint8Array; w: number; h: number; srgb: boolean; repeat: [number, number]; clamp: boolean }[]>();

function reuse(key: string, make: () => THREE.DataTexture[]): THREE.DataTexture[] {
  const hit = pixelCache.get(key);
  if (hit) {
    return hit.map((e) => {
      const t = finish(e.data, e.w, e.h, { srgb: e.srgb });
      t.repeat.set(e.repeat[0], e.repeat[1]);
      if (e.clamp) {
        t.wrapS = THREE.ClampToEdgeWrapping;
        t.wrapT = THREE.ClampToEdgeWrapping;
      }
      return t;
    });
  }
  const made = make();
  pixelCache.set(
    key,
    made.map((t) => ({ data: t.image.data as Uint8Array, w: t.image.width, h: t.image.height, srgb: t.colorSpace === THREE.SRGBColorSpace, repeat: [t.repeat.x, t.repeat.y], clamp: t.wrapS === THREE.ClampToEdgeWrapping })),
  );
  return made;
}

/** Fills an RGBA texture from a per-pixel function (u, v in [0, 1), y = 0 at the bottom row). */
function paint(w: number, h: number, fn: (x: number, y: number, u: number, v: number) => Rgb, opts: TexOptions = {}): THREE.DataTexture {
  return finish(paintData(w, h, fn), w, h, opts);
}

function paintData(w: number, h: number, fn: (x: number, y: number, u: number, v: number) => Rgb): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y, x / w, y / h);
      const k = 4 * (y * w + x);
      data[k] = clamp255(c[0]);
      data[k + 1] = clamp255(c[1]);
      data[k + 2] = clamp255(c[2]);
      data[k + 3] = 255;
    }
  }
  return data;
}

/** A tangent-space normal map from a height function (seamless if the heights are). */
function normalsFrom(w: number, h: number, height: Float32Array, strength: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  const at = (x: number, y: number) => height[((y + h) % h) * w + ((x + w) % w)] as number;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const len = Math.sqrt(dx * dx + dy * dy + 1);
      const k = 4 * (y * w + x);
      data[k] = clamp255((-dx / len) * 127.5 + 127.5);
      data[k + 1] = clamp255((-dy / len) * 127.5 + 127.5);
      data[k + 2] = clamp255((1 / len) * 127.5 + 127.5);
      data[k + 3] = 255;
    }
  }
  return data;
}

// ---------------------------------------------------------------------------------------------
// Ground
// ---------------------------------------------------------------------------------------------

export const GRASS_METRES = 20;

/** Grass with clumps, dry patches and speckle (colour map; tiles every GRASS_METRES). */
function makeGrass(): THREE.DataTexture {
  const lush = rgb(0x7c9a5c);
  const mid = rgb(0x8aa465);
  const dry = rgb(0x9ca86e);
  const S = 256;
  return paint(
    S,
    S,
    (x, y, u, v) => {
      const n = fbm(11, u, v, 4, 4);
      const base = n < 0.5 ? lerp3(lush, mid, n * 2) : lerp3(mid, dry, (n - 0.5) * 2);
      const blade = h01(12, x, y);
      const f = 0.95 + 0.08 * blade + 0.05 * (vnoise(13, u, v, 64) - 0.5);
      return [base[0] * f, base[1] * f, base[2] * f];
    },
    { metres: [GRASS_METRES, GRASS_METRES] },
  );
}

/** Paving: 1 m × 0.5 m slabs in running bond, joints, a stronger joint every 5 m (one tile). Near white: tint with the material colour. */
function makePaving(tileMetres: number): { map: THREE.DataTexture; normal: THREE.DataTexture } {
  const S = 256;
  const cols = Math.max(1, Math.round(tileMetres)); // 1 m slabs
  const rows = cols * 2; // 0.5 m courses
  const cw = S / cols;
  const rh = S / rows;
  const height = new Float32Array(S * S);
  const lum = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const row = Math.floor(y / rh);
      const off = row % 2 === 1 ? cw / 2 : 0;
      const xs = (x + off) % S;
      const col = Math.floor(xs / cw);
      const fx = xs - col * cw;
      const fy = y - row * rh;
      const jx = Math.min(fx, cw - fx);
      const jy = Math.min(fy, rh - fy);
      const edge = x < 1.5 || y < 1.5 || x > S - 1.5 || y > S - 1.5;
      const joint = Math.min(jx, jy) < 1.1;
      const tone = 0.93 + 0.07 * h01(21, (col + cols) % cols, row);
      const grain = 0.025 * (h01(22, x, y) - 0.5) + 0.04 * (vnoise(23, x / S, y / S, 16) - 0.5);
      const v = edge ? 0.74 : joint ? 0.82 : tone + grain;
      lum[y * S + x] = v;
      height[y * S + x] = edge || joint ? 0 : 1 - 0.15 * h01(24, x, y);
    }
  }
  const map = paint(S, S, (x, y) => {
    const v = (lum[y * S + x] as number) * 255;
    return [v, v, v * 0.985];
  }, { metres: [tileMetres, tileMetres] });
  return { map, normal: finish(normalsFrom(S, S, height, 1.2), S, S, { srgb: false, metres: [tileMetres, tileMetres] }) };
}

export const ASPHALT_METRES = 6;

/** Asphalt grain with light aggregate, near white (tint with the road colour). */
function makeAsphalt(): { map: THREE.DataTexture; normal: THREE.DataTexture } {
  const S = 128;
  const height = new Float32Array(S * S);
  const map = paint(S, S, (x, y, u, v) => {
    const n = fbm(31, u, v, 4, 3);
    const s = h01(32, x, y);
    const agg = s > 0.93 ? 0.1 : s < 0.06 ? -0.08 : 0;
    height[y * S + x] = s;
    const l = (0.84 + 0.14 * n + agg + 0.04 * (h01(33, x, y) - 0.5)) * 255;
    return [l, l, l * 1.01];
  }, { metres: [ASPHALT_METRES, ASPHALT_METRES] });
  return { map, normal: finish(normalsFrom(S, S, height, 0.35), S, S, { srgb: false, metres: [ASPHALT_METRES, ASPHALT_METRES] }) };
}

/** A soft round pool of light (additive): bright centre fading to black. */
function makePool(): THREE.DataTexture {
  // A Gaussian falloff shifted to reach exactly 0 at the rim (and 0 in the corners), so no pool
  // shows a cut edge where its quad ends; 128 px so the soft tail does not band.
  const S = 128;
  const K = 3.2;
  const rim = Math.exp(-K);
  const t = paint(S, S, (x, y) => {
    const dx = (x + 0.5) / S - 0.5;
    const dy = (y + 0.5) / S - 0.5;
    const r = Math.min(1, Math.sqrt(dx * dx + dy * dy) * 2);
    const f = Math.max(0, (Math.exp(-K * r * r) - rim) / (1 - rim));
    return [255 * f, 230 * f, 190 * f];
  });
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** Metres per tile of the flow ground grid. */
export const GRID_TILE_METRES = 5;

function makeFlowGrid(): THREE.DataTexture {
  const S = 128;
  const ground = rgb(0x070a12);
  const line = rgb(0x1f2c4d);
  return paint(
    S,
    S,
    (x, y) => {
      // A 2 px line (of 128 per 5 m, about 8 cm) with a soft 1 px shoulder.
      const d = Math.min(x, S - 1 - x, y, S - 1 - y);
      const w = d < 1 ? 1 : d < 2 ? 0.35 : 0;
      return lerp3(ground, line, w);
    },
    { metres: [GRID_TILE_METRES, GRID_TILE_METRES] },
  );
}

// ---------------------------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------------------------

export const ROOF_METRES = 10;

/** Flat roof membrane with seams and stains. */
function makeRoof(): THREE.DataTexture {
  const S = 128;
  return paint(S, S, (x, y, u, v) => {
    const seam = x % 32 === 0 ? -0.1 : 0;
    const l = (0.86 + 0.1 * fbm(41, u, v, 3, 3) + 0.03 * (h01(42, x, y) - 0.5) + seam) * 255;
    return [l, l, l * 1.02];
  }, { metres: [ROOF_METRES, ROOF_METRES] });
}

/** Width of one standing-seam roof tile across the hall (metres); a skylight runs along its middle. */
export const HALL_ROOF_METRES = 24;

/** Standing-seam metal for hall roofs (u across the ribs), with a skylight band; plus its night glow map. */
function makeHallRoof(): { map: THREE.DataTexture; emissive: THREE.DataTexture } {
  const W = 256;
  const H = 32;
  const sky = (x: number) => x >= 118 && x < 138;
  const map = paint(W, H, (x, _y, u, v) => {
    if (sky(x)) {
      const frame = x === 118 || x === 137 || _y % 8 === 0;
      return frame ? [70, 76, 84] : [120 + 40 * v, 150 + 30 * v, 170 + 20 * v];
    }
    const r = x % 10;
    const l = (r === 0 ? 1.0 : r === 1 ? 0.8 : 0.9) * (0.92 + 0.08 * fbm(51, u, v, 2, 2));
    return [196 * l, 202 * l, 208 * l];
  }, { metres: [HALL_ROOF_METRES, 8] });
  const emissive = paint(W, H, (x, y) => (sky(x) && x !== 118 && x !== 137 && y % 8 !== 0 ? [255, 214, 160] : [0, 0, 0]), { metres: [HALL_ROOF_METRES, 8] });
  return { map, emissive };
}

export const WALL_METRES = 4;

/** Cast concrete panels (free-standing walls), 2 m wide with tie holes; near white. */
function makeConcrete(): THREE.DataTexture {
  const S = 128;
  return paint(S, S, (x, y, u, v) => {
    const joint = x % 64 < 1 || y % 64 < 1;
    const tie = (x % 32 === 16 || x % 32 === 17) && (y % 32 === 16 || y % 32 === 17);
    const l = joint ? 0.78 : tie ? 0.7 : 0.9 + 0.08 * fbm(61, u, v, 4, 3) + 0.03 * (h01(62, x, y) - 0.5);
    return [l * 255, l * 252, l * 246];
  }, { metres: [WALL_METRES, WALL_METRES] });
}

/** Façade families: one is chosen per building from its id. */
export type FacadeFamily = "concrete" | "brick" | "glass" | "metal";
export const FACADE_FAMILIES: readonly FacadeFamily[] = ["concrete", "brick", "glass", "metal"];

/** The façade atlas: 8 bays × 4 floors, each bay 32 px wide and each floor 64 px tall. */
export const FACADE_BAYS = 8;
export const FACADE_FLOORS = 4;
const BAY_PX = 32;
const FLOOR_PX = 64;

/** Typical bay width and floor height (metres) per family; buildings vary these a little. */
export const FACADE_GRID: Record<FacadeFamily, { bay: number; floor: number }> = {
  concrete: { bay: 3.4, floor: 3.3 },
  brick: { bay: 3.0, floor: 3.2 },
  glass: { bay: 1.8, floor: 3.8 },
  metal: { bay: 3.6, floor: 3.6 },
};

/**
 * A façade colour map and its night window map (lit windows warm or cool, about a third lit).
 * Each window's lit state comes from a hash of (bay, floor), so the pattern repeats only every
 * 8 × 4 windows; buildings start at different offsets.
 */
function makeFacade(family: FacadeFamily): { map: THREE.DataTexture; emissive: THREE.DataTexture } {
  const W = FACADE_BAYS * BAY_PX;
  const H = FACADE_FLOORS * FLOOR_PX;
  const seed = { concrete: 71, brick: 72, glass: 73, metal: 74 }[family];
  const glassAt = (y: number, x: number, bay: number): Rgb => {
    // Sky reflection: lighter at the top, a diagonal sheen that differs per bay.
    const t = y / FLOOR_PX;
    const sheen = Math.max(0, 1 - Math.abs(((x + y * 0.6 + bay * 9) % 40) - 20) / 6) * 0.25;
    const base = family === "glass" ? lerp3(rgb(0x4f7d93), rgb(0x9cc4d6), t) : lerp3(rgb(0x55697a), rgb(0x9db1c0), t);
    return [base[0] + 255 * sheen * 0.5, base[1] + 255 * sheen * 0.5, base[2] + 255 * sheen * 0.5];
  };
  // Per window: inside window? (returns the window cell index or -1) and the colour.
  const px = (x: number, y: number): { c: Rgb; win: number } => {
    const bay = Math.floor(x / BAY_PX);
    const floor = Math.floor(y / FLOOR_PX);
    const bx = x % BAY_PX;
    const by = y % FLOOR_PX;
    const n = 0.04 * (h01(seed, x, y) - 0.5) + 0.06 * (vnoise(seed + 1, x / W, y / H, 8) - 0.5);
    const cell = (sub = 0) => (floor * FACADE_BAYS + bay) * 4 + sub;
    if (family === "concrete") {
      const wall = rgb(0xd7d2c8);
      if (by < 3) return { c: lerp3(wall, rgb(0xa9a49a), 0.6), win: -1 };
      if (bx >= 7 && bx <= 25 && by >= 14 && by <= 52) {
        if (bx === 7 || bx === 25 || by === 14 || by === 52 || bx === 16) return { c: rgb(0x474c54), win: -1 };
        return { c: glassAt(by, bx, bay), win: cell() };
      }
      if (bx >= 6 && bx <= 26 && by >= 11 && by <= 13) return { c: rgb(0xefede8), win: -1 };
      return { c: [wall[0] * (1 + n), wall[1] * (1 + n), wall[2] * (1 + n)], win: -1 };
    }
    if (family === "brick") {
      if (bx >= 9 && bx <= 23 && by >= 12 && by <= 49) {
        if (bx <= 10 || bx >= 22 || by <= 13 || by >= 48 || by === 32) return { c: rgb(0xe9e5dc), win: -1 };
        return { c: glassAt(by, bx, bay), win: cell() };
      }
      if (bx >= 8 && bx <= 24 && by >= 50 && by <= 54) return { c: rgb(0x7a3c2c), win: -1 };
      if (bx >= 8 && bx <= 24 && by >= 10 && by <= 11) return { c: rgb(0xd8d2c6), win: -1 };
      const course = Math.floor(y / 4);
      const off = course % 2 === 1 ? 4 : 0;
      const brick = Math.floor((x + off) / 8);
      const mortar = y % 4 === 0 || (x + off) % 8 === 0;
      if (mortar) return { c: rgb(0xc9bda9), win: -1 };
      const t = h01(seed + 2, brick, course);
      const b = lerp3(rgb(0x9c4b35), rgb(0xb8664a), t);
      return { c: [b[0] * (1 + n), b[1] * (1 + n), b[2] * (1 + n)], win: -1 };
    }
    if (family === "glass") {
      if (by < 10) return { c: lerp3(rgb(0x34404b), rgb(0x3f4c58), by / 10), win: -1 };
      if (bx < 2 || by === 10 || by === 63) return { c: rgb(0x2b343d), win: -1 };
      return { c: glassAt(by, bx, bay), win: cell() };
    }
    // metal cladding with a ribbon window per floor
    if (by >= 22 && by <= 46) {
      if (bx % 16 === 0 || by === 22 || by === 46) return { c: rgb(0x30363d), win: -1 };
      return { c: glassAt(by - 22, bx, bay), win: cell(bx < 16 ? 0 : 1) };
    }
    const seam = by % 8 === 0;
    const panel = lerp3(rgb(0xb4bcc4), rgb(0xc4cbd2), h01(seed + 3, bay, Math.floor(y / 8)));
    const s = seam ? 0.85 : 1 + n;
    return { c: [panel[0] * s, panel[1] * s, panel[2] * s], win: -1 };
  };
  const lit = (win: number): Rgb | null => {
    if (win < 0) return null;
    const r = h01(seed + 9, win, 0);
    if (r > (family === "glass" ? 0.45 : 0.36)) return null;
    const warm = h01(seed + 10, win, 1) < (family === "glass" ? 0.35 : 0.8);
    const k = 0.55 + 0.45 * h01(seed + 11, win, 2);
    const c = warm ? rgb(0xffcf8a) : rgb(0xd8e6ff);
    return [c[0] * k, c[1] * k, c[2] * k];
  };
  const wins = new Int32Array(W * H);
  const map = paint(W, H, (x, y) => {
    const p = px(x, y);
    wins[y * W + x] = p.win;
    return p.c;
  }, { metres: [1, 1] });
  const emissive = paint(W, H, (x, y) => {
    const l = lit(wins[y * W + x] as number);
    if (!l) return [0, 0, 0];
    // A little falloff towards the window bottom for depth.
    const f = 0.75 + 0.25 * ((y % FLOOR_PX) / FLOOR_PX);
    return [l[0] * f, l[1] * f, l[2] * f];
  }, { metres: [1, 1] });
  return { map, emissive };
}

/** The shop-front band: 4 bays (64 px each) of tall glass under a fascia; plus its night map. */
export const SHOPFRONT_BAYS = 4;
function makeShopfront(): { map: THREE.DataTexture; emissive: THREE.DataTexture } {
  const W = 256;
  const H = 64;
  const inGlass = (bx: number, y: number) => bx >= 5 && bx <= 58 && y >= 4 && y <= 47;
  const map = paint(W, H, (x, y) => {
    const bx = x % 64;
    if (y < 4) return rgb(0x8f8a82);
    if (y >= 50) return y === 50 || y === 63 ? rgb(0x2a2e34) : rgb(0x3b424b);
    if (bx < 5 || bx > 58 || y > 47) return rgb(0x5b626b);
    if (inGlass(bx, y)) {
      if (bx === 31 || bx === 32 || y === 34) return rgb(0x2a2e34);
      const t = y / 48;
      const sheen = Math.max(0, 1 - Math.abs(((x + y) % 48) - 24) / 5) * 40;
      const g = lerp3(rgb(0x2f3d49), rgb(0x5f7889), t);
      return [g[0] + sheen, g[1] + sheen, g[2] + sheen];
    }
    return rgb(0x2a2e34);
  }, { metres: [1, 1] });
  const emissive = paint(W, H, (x, y) => {
    const bx = x % 64;
    const bay = Math.floor(x / 64);
    if (!inGlass(bx, y) || bx === 31 || bx === 32 || y === 34) return [0, 0, 0];
    if (h01(81, bay, 0) > 0.7) return [0, 0, 0];
    const k = 0.6 + 0.4 * (1 - y / 48);
    return [255 * k, 214 * k, 160 * k];
  }, { metres: [1, 1] });
  return { map, emissive };
}

// ---------------------------------------------------------------------------------------------
// Public makers (pixels cached across builds; new texture objects each call)
// ---------------------------------------------------------------------------------------------

type Pair<K extends string> = Record<K, THREE.DataTexture>;
function pair<A extends string, B extends string>(key: string, a: A, b: B, make: () => Pair<A | B>): Pair<A | B> {
  const [x, y] = reuse(key, () => {
    const m = make();
    return [m[a], m[b]];
  }) as [THREE.DataTexture, THREE.DataTexture];
  return { [a]: x, [b]: y } as Pair<A | B>;
}

/** Grass with clumps, dry patches and speckle (colour map; tiles every GRASS_METRES). */
export const grassTexture = (): THREE.DataTexture => reuse("grass", () => [makeGrass()])[0] as THREE.DataTexture;
/** Paving slabs with a 5 m joint grid, near white (tint with the material colour), and its normal map. */
export const pavingTextures = (tileMetres: number) => pair(`paving${tileMetres}`, "map", "normal", () => makePaving(tileMetres)) as { map: THREE.DataTexture; normal: THREE.DataTexture };
/** Asphalt grain, near white (tint with the road colour), and its normal map. */
export const asphaltTextures = () => pair("asphalt", "map", "normal", makeAsphalt) as { map: THREE.DataTexture; normal: THREE.DataTexture };
/** A soft round pool of light (additive). */
export const lightPoolTexture = (): THREE.DataTexture => reuse("pool2", () => [makePool()])[0] as THREE.DataTexture;
/** The flow look's ground (D-083 R8): near black with a faint line every GRID_TILE_METRES (one tile). */
export const flowGridTexture = (): THREE.DataTexture => reuse("flowGrid", () => [makeFlowGrid()])[0] as THREE.DataTexture;
/** Flat roof membrane. */
export const roofTexture = (): THREE.DataTexture => reuse("roof", () => [makeRoof()])[0] as THREE.DataTexture;
/** Standing-seam hall roof with a skylight, and its night map. */
export const hallRoofTextures = () => pair("hallRoof", "map", "emissive", makeHallRoof) as { map: THREE.DataTexture; emissive: THREE.DataTexture };
/** Cast concrete wall panels. */
export const concreteTexture = (): THREE.DataTexture => reuse("concrete", () => [makeConcrete()])[0] as THREE.DataTexture;
/** A façade family's colour map and lit-window map. */
export const facadeTextures = (family: FacadeFamily) => pair(`facade-${family}`, "map", "emissive", () => makeFacade(family)) as { map: THREE.DataTexture; emissive: THREE.DataTexture };
/** The shop-front band and its night map. */
export const shopfrontTextures = () => pair("shopfront", "map", "emissive", makeShopfront) as { map: THREE.DataTexture; emissive: THREE.DataTexture };
