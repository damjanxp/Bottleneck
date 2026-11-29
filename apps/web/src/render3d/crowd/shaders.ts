/**
 * Shader patches for the crowd (via onBeforeCompile string patching of three.js's own chunks; this
 * is GLSL compiled by WebGL, not eval, so it is fine under the CSP).
 *
 * People: the walk cycle (legs and arms swing about hip and shoulder, a little bob), driven by a
 * per-instance phase and amplitude, so 10,000 animated people are one draw call; a per-instance
 * opacity done as screen-door dithering (opaque pass, no sorting; people fading inside dissolve);
 * a per-instance glow (people in service). Cars: head/brake lights that glow per instance and a
 * roof sign that only diverted cars show. Both: vertices tagged with aTag.x < 1 keep their own
 * colour instead of the per-instance state colour (faces, glass, tyres).
 */

import * as THREE from "three";
import { HIP_Y, SHOULDER_Y } from "./personGeometry.ts";

interface Patch {
  key: string;
  vertexPars: string;
  beginNormal?: string;
  beginVertex: string;
  /** Only for colour materials. */
  colorVertex?: string;
  fragmentPars: string;
  fragmentStart?: string;
  emissive?: string;
}

function f(n: number): string {
  return Number.isInteger(n) ? `${n}.0` : `${n}`;
}

function after(src: string, chunk: string, add: string | undefined): string {
  if (!add) return src;
  const inc = `#include <${chunk}>`;
  if (!src.includes(inc)) throw new Error(`crowd shader: chunk ${chunk} not found`);
  return src.replace(inc, `${inc}\n${add}`);
}

function applyPatch(material: THREE.Material, p: Patch): void {
  material.onBeforeCompile = (shader) => {
    let vs = shader.vertexShader;
    vs = after(vs, "common", p.vertexPars);
    if (vs.includes("#include <beginnormal_vertex>")) vs = after(vs, "beginnormal_vertex", p.beginNormal);
    vs = after(vs, "begin_vertex", p.beginVertex);
    if (p.colorVertex && vs.includes("#include <color_vertex>")) vs = after(vs, "color_vertex", p.colorVertex);
    shader.vertexShader = vs;
    let fs = shader.fragmentShader;
    fs = after(fs, "common", p.fragmentPars);
    fs = after(fs, "clipping_planes_fragment", p.fragmentStart);
    if (p.emissive && fs.includes("#include <emissivemap_fragment>")) fs = after(fs, "emissivemap_fragment", p.emissive);
    shader.fragmentShader = fs;
  };
  material.customProgramCacheKey = () => p.key;
}

const TINT_COLOR = /* glsl */ `
#ifdef USE_INSTANCING_COLOR
  vColor.rgb = color * mix(vec3(1.0), instanceColor.rgb, aTag.x);
#endif`;

/** Maximum swing angles (radians) at amplitude 1. */
const LEG_SWING = 0.5;
const ARM_SWING = 0.42;
/** Vertical bob at amplitude 1 (metres). */
const BOB = 0.035;

const PERSON_VERTEX_PARS = /* glsl */ `
attribute vec2 aTag;
attribute vec4 aAnim; // x: walk phase, y: swing amplitude, z: opacity, w: glow
varying float vCrowdOpacity;
varying float vCrowdGlow;
vec2 crowdLimb() {
  float part = aTag.y;
  if (part < 0.5) return vec2(0.0);
  float s = sin(aAnim.x) * aAnim.y;
  if (part < 1.5) return vec2(s * ${f(LEG_SWING)}, ${f(HIP_Y)});
  if (part < 2.5) return vec2(-s * ${f(LEG_SWING)}, ${f(HIP_Y)});
  if (part < 3.5) return vec2(-s * ${f(ARM_SWING)}, ${f(SHOULDER_Y)});
  return vec2(s * ${f(ARM_SWING)}, ${f(SHOULDER_Y)});
}
vec3 crowdRotX(vec3 v, float a, float py) {
  float c = cos(a);
  float s = sin(a);
  float y = v.y - py;
  return vec3(v.x, py + y * c - v.z * s, y * s + v.z * c);
}`;

const PERSON_BEGIN_NORMAL = /* glsl */ `
{
  vec2 limbN = crowdLimb();
  if (limbN.x != 0.0) objectNormal = crowdRotX(objectNormal, limbN.x, 0.0);
}`;

const PERSON_BEGIN_VERTEX = /* glsl */ `
{
  vec2 limb = crowdLimb();
  if (limb.x != 0.0) transformed = crowdRotX(transformed, limb.x, limb.y);
  transformed.y += abs(sin(aAnim.x)) * aAnim.y * ${f(BOB)};
  vCrowdOpacity = aAnim.z;
  vCrowdGlow = aAnim.w;
}`;

const DITHER_PARS = /* glsl */ `
varying float vCrowdOpacity;
varying float vCrowdGlow;
float crowdNoise() {
  // Interleaved gradient noise: a stable screen-space dither pattern.
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
}`;

const DITHER_START = /* glsl */ `
if (vCrowdOpacity < 0.999 && vCrowdOpacity <= crowdNoise()) discard;`;

const PERSON: Patch = {
  key: "bottleneck-crowd-person",
  vertexPars: PERSON_VERTEX_PARS,
  beginNormal: PERSON_BEGIN_NORMAL,
  beginVertex: PERSON_BEGIN_VERTEX,
  colorVertex: TINT_COLOR,
  fragmentPars: DITHER_PARS,
  fragmentStart: DITHER_START,
  emissive: /* glsl */ `
#ifdef USE_COLOR
  totalEmissiveRadiance += vColor.rgb * vCrowdGlow;
#endif`,
};

const PERSON_DEPTH: Patch = { ...PERSON, key: "bottleneck-crowd-person-depth", beginNormal: undefined, colorVertex: undefined, emissive: undefined };

/** Glow colours (linear, above 1 so they read as lit). */
const HEADLIGHT = "vec3(1.6, 1.45, 1.1)";
const BRAKE = "vec3(2.2, 0.08, 0.04)";

const CAR: Patch = {
  key: "bottleneck-crowd-car",
  vertexPars: /* glsl */ `
attribute vec2 aTag;
attribute vec4 aCar; // x: head lights on, y: brake lights on, z: diverted sign shown
varying vec3 vCarGlow;`,
  beginVertex: /* glsl */ `
if (aTag.y > 2.5 && aCar.z < 0.5) transformed = vec3(0.0);
vCarGlow = vec3(0.0);
if (aTag.y > 0.5 && aTag.y < 1.5) vCarGlow = ${HEADLIGHT} * aCar.x;
else if (aTag.y > 1.5 && aTag.y < 2.5) vCarGlow = ${BRAKE} * aCar.y;`,
  colorVertex: TINT_COLOR,
  fragmentPars: "varying vec3 vCarGlow;",
  emissive: "totalEmissiveRadiance += vCarGlow;",
};

const CAR_DEPTH: Patch = { ...CAR, key: "bottleneck-crowd-car-depth", colorVertex: undefined, emissive: undefined, fragmentPars: "" };

export function makePersonMaterials(dark: boolean): { material: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial } {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, emissive: dark ? 0x0b0d12 : 0x000000 });
  applyPatch(material, PERSON);
  const depth = new THREE.MeshDepthMaterial();
  applyPatch(depth, PERSON_DEPTH);
  return { material, depth };
}

export function makeCarMaterials(): { material: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial } {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.15 });
  applyPatch(material, CAR);
  const depth = new THREE.MeshDepthMaterial();
  applyPatch(depth, CAR_DEPTH);
  return { material, depth };
}

/** The patches' GLSL, for tests (that the chunks they hook exist in this three.js version). */
export const PATCHES = { PERSON, PERSON_DEPTH, CAR, CAR_DEPTH } as const;
/** Exposed for tests: patch a shader source pair the way onBeforeCompile does. */
export function patchSources(p: Patch, vertexShader: string, fragmentShader: string): { vertexShader: string; fragmentShader: string } {
  const m = new THREE.MeshBasicMaterial();
  applyPatch(m, p);
  const shader = { vertexShader, fragmentShader, uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(shader, undefined as unknown as THREE.WebGLRenderer);
  m.dispose();
  return { vertexShader: shader.vertexShader, fragmentShader: shader.fragmentShader };
}
