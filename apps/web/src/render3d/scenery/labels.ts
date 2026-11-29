/**
 * Text for signs and banners (D-079 polish): every label is drawn into one canvas atlas in code
 * (no fonts or images are fetched; the system sans-serif is used), so all sign faces share one
 * material and one draw call. Without a DOM (Node tests) the atlas is a plain DataTexture and the
 * faces show their background colour only.
 */

import * as THREE from "three";

export interface LabelSpec {
  text: string;
  /** Background and text colours (sRGB hex). */
  bg: number;
  fg: number;
  /** Aspect ratio width / height of the face. */
  aspect: number;
  /** Round plate (a bus-stop sign) instead of a rectangle. */
  round?: boolean;
}

export interface LabelRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

const CELL_H = 64;
const ATLAS_W = 1024;

function hex(c: number): string {
  return `#${c.toString(16).padStart(6, "0")}`;
}

/** Lays out labels in rows and draws them; returns the texture and each label's UV rectangle (same order). */
export function labelAtlas(specs: readonly LabelSpec[]): { texture: THREE.Texture; rects: LabelRect[] } {
  // Shelf packing: cells CELL_H tall, width from the aspect ratio (at most the atlas width).
  const placed: { x: number; y: number; w: number }[] = [];
  let x = 0;
  let y = 0;
  for (const s of specs) {
    const w = Math.min(ATLAS_W, Math.max(CELL_H, Math.round(CELL_H * s.aspect)));
    if (x + w > ATLAS_W) {
      x = 0;
      y += CELL_H;
    }
    placed.push({ x, y, w });
    x += w;
  }
  const used = y + CELL_H;
  let H = 64;
  while (H < used) H *= 2;
  const rects = placed.map((p) => ({ u0: (p.x + 1) / ATLAS_W, u1: (p.x + p.w - 1) / ATLAS_W, v0: 1 - (p.y + CELL_H - 1) / H, v1: 1 - (p.y + 1) / H }));

  const canvas = makeCanvas(ATLAS_W, H);
  const ctx = canvas?.getContext("2d") ?? null;
  if (!canvas || !ctx) {
    // No DOM: a 2 × 2 white texture (faces show their vertex colour only).
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]), 2, 2, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return { texture: tex, rects: rects.map(() => ({ u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 })) };
  }
  ctx.fillStyle = "#808080";
  ctx.fillRect(0, 0, ATLAS_W, H);
  specs.forEach((s, i) => {
    const p = placed[i] as { x: number; y: number; w: number };
    ctx.save();
    ctx.translate(p.x, p.y);
    if (s.round) {
      ctx.fillStyle = "#e8e8e8";
      ctx.fillRect(0, 0, p.w, CELL_H);
      ctx.beginPath();
      ctx.arc(p.w / 2, CELL_H / 2, CELL_H / 2 - 2, 0, Math.PI * 2);
      ctx.fillStyle = hex(s.bg);
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    } else {
      ctx.fillStyle = hex(s.bg);
      ctx.fillRect(0, 0, p.w, CELL_H);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.strokeRect(4, 4, p.w - 8, CELL_H - 8);
    }
    ctx.fillStyle = hex(s.fg);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let size = s.round ? 22 : 38;
    ctx.font = `700 ${size}px system-ui, "Segoe UI", Roboto, Arial, sans-serif`;
    const maxW = p.w - (s.round ? 14 : 20);
    while (size > 10 && ctx.measureText(s.text).width > maxW) {
      size -= 2;
      ctx.font = `700 ${size}px system-ui, "Segoe UI", Roboto, Arial, sans-serif`;
    }
    ctx.fillText(s.text, p.w / 2, CELL_H / 2 + 2);
    ctx.restore();
  });
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return { texture: tex, rects };
}

function makeCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas | null {
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      return c;
    }
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  } catch {
    // fall through
  }
  return null;
}

/** Collects sign faces (quads with atlas UVs and a colour), built into one mesh. */
export class LabelFaces {
  readonly specs: LabelSpec[] = [];
  private readonly faces: { spec: number; corners: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3]; normal: THREE.Vector3; flip: boolean }[] = [];

  /**
   * A face centred at world `c`, `w` × `h` metres, facing venue direction (fx, fy); `twoSided`
   * adds a back face reading correctly from behind.
   */
  add(spec: LabelSpec, c: THREE.Vector3, w: number, h: number, fx: number, fy: number, twoSided = true): void {
    const i = this.specs.push(spec) - 1;
    const len = Math.hypot(fx, fy) || 1;
    const n = new THREE.Vector3(fx / len, 0, fy / len);
    // Right of the reader standing in front (looking along −n): r = up × n … in world (x, z).
    const r = new THREE.Vector3(-n.z, 0, n.x).multiplyScalar(-1);
    const hw = w / 2;
    const hh = h / 2;
    const off = n.clone().multiplyScalar(0.03);
    const corner = (sx: number, sy: number, o: THREE.Vector3) => c.clone().addScaledVector(r, sx * hw).add(new THREE.Vector3(0, sy * hh, 0)).add(o);
    this.faces.push({ spec: i, corners: [corner(-1, -1, off), corner(1, -1, off), corner(1, 1, off), corner(-1, 1, off)], normal: n, flip: false });
    if (twoSided) {
      const back = off.clone().negate();
      const nb = n.clone().negate();
      this.faces.push({ spec: i, corners: [corner(1, -1, back), corner(-1, -1, back), corner(-1, 1, back), corner(1, 1, back)], normal: nb, flip: false });
    }
  }

  get empty(): boolean {
    return this.faces.length === 0;
  }

  /** The mesh of every face, with its atlas texture (also used as a faint glow at night). */
  build(name: string): { mesh: THREE.Mesh; material: THREE.MeshStandardMaterial } | null {
    if (this.faces.length === 0) return null;
    const { texture, rects } = labelAtlas(this.specs);
    const pos: number[] = [];
    const nor: number[] = [];
    const uv: number[] = [];
    for (const f of this.faces) {
      const r = rects[f.spec] as LabelRect;
      const [a, b, c, d] = f.corners;
      const uvs = [
        [r.u0, r.v0],
        [r.u1, r.v0],
        [r.u1, r.v1],
        [r.u0, r.v1],
      ] as const;
      for (const k of [0, 1, 2, 0, 2, 3]) {
        const p = [a, b, c, d][k] as THREE.Vector3;
        pos.push(p.x, p.y, p.z);
        nor.push(f.normal.x, f.normal.y, f.normal.z);
        uv.push(uvs[k]?.[0] as number, uvs[k]?.[1] as number);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    geo.computeBoundingSphere();
    const material = new THREE.MeshStandardMaterial({ map: texture, emissiveMap: texture, emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 0.05, roughness: 0.55, side: THREE.FrontSide });
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = name;
    mesh.matrixAutoUpdate = false;
    return { mesh, material };
  }
}
