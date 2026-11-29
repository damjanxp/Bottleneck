/**
 * Shader patches for the crowd, via onBeforeCompile string patching of three.js's own chunks (GLSL
 * compiled by WebGL, not eval, so fine under the CSP). Everything per person runs on the GPU, so
 * 10,000 animated people are one draw call.
 *
 * People (personGeometry.ts): the vertex shader poses the figure from per-instance values:
 * - walking: legs swing from the hip with the knee bending on the forward swing, arms swing
 *   opposite to the legs with a little elbow bend, the pelvis turns with the legs and the chest
 *   counter-rotates, the body bobs (lowest when the legs are spread) and sways over the standing
 *   leg; the head stays level. Driven by the walk phase (advanced by distance on the CPU) and the
 *   stride amplitude (eased, so starts and stops blend);
 * - idle (queuing, in service, standing): weight shifts from leg to leg with a relaxed knee,
 *   breathing, arms hang loosely, occasional head turns, and some look at their phone (right arm
 *   raised, head down). Timed by a shared clock uniform and a per-person seed;
 * - variant parts (hair styles, cap, skirt, coat, bags, phone) collapse to a point unless the
 *   person's mask has them; colours come from packed per-person sRGB colours by material slot.
 * The fragment shader dissolves people fading out (screen-door dither, no sorting) and adds a
 * glow with a rim highlight to the person in service.
 *
 * Cars (carGeometry.ts): wheels turn, head and brake lights glow per instance, the "diverted"
 * roof sign only shows on diverted cars, glass is glossy and tyres matte (per-vertex roughness).
 *
 * Markers (ringGeometry.ts): per-vertex opacity times per-instance opacity; the service ring pulses.
 */

import * as THREE from "three";
import { JOINT, PersonBone as B, PersonFlag, PersonGroup, PersonSlot as S } from "./personGeometry.ts";
import { CarPart } from "./carGeometry.ts";

interface Patch {
  key: string;
  vertexPars: string;
  beginNormal?: string;
  beginVertex: string;
  /** Only for colour materials. */
  colorVertex?: string;
  fragmentPars: string;
  fragmentStart?: string;
  /** After color_fragment (basic and standard materials). */
  color?: string;
  roughness?: string;
  emissive?: string;
}

/** The clock uniform shared by every crowd material (real seconds). */
export interface CrowdUniforms {
  uCrowdTime: { value: number };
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

function applyPatch(material: THREE.Material, p: Patch, uniforms: CrowdUniforms): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCrowdTime = uniforms.uCrowdTime;
    let vs = shader.vertexShader;
    vs = after(vs, "common", p.vertexPars);
    if (p.beginNormal) vs = after(vs, "beginnormal_vertex", p.beginNormal);
    vs = after(vs, "begin_vertex", p.beginVertex);
    if (p.colorVertex) vs = after(vs, "color_vertex", p.colorVertex);
    shader.vertexShader = vs;
    let fs = shader.fragmentShader;
    fs = after(fs, "common", p.fragmentPars);
    fs = after(fs, "clipping_planes_fragment", p.fragmentStart);
    fs = after(fs, "color_fragment", p.color);
    fs = after(fs, "roughnessmap_fragment", p.roughness);
    fs = after(fs, "emissivemap_fragment", p.emissive);
    shader.fragmentShader = fs;
  };
  material.customProgramCacheKey = () => p.key;
}

// ---------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------

/** Gait amplitudes (radians or metres) at stride amplitude 1 (a normal walk, ~1.3 m/s). */
const GAIT = {
  thigh: 0.4,
  kneeSwing: 0.95,
  kneeBase: 0.08,
  arm: 0.34,
  pelvisYaw: 0.11,
  chestYaw: 0.09,
  lean: 0.05,
  bob: 0.026,
  sway: 0.018,
} as const;

const J = JOINT;

const PERSON_PARS = /* glsl */ `
uniform float uCrowdTime;
attribute vec4 aPart; // bone, colour slot, variant group, -
attribute vec4 aAnim; // walk phase, stride amplitude, opacity, glow
attribute vec4 aMove; // idle amount, seed, shoulder width, hip width
attribute vec4 aColA; // packed sRGB: skin, hair, top, bottom
attribute vec4 aColB; // packed sRGB: shoes, bag; variant mask; packed legwear
varying float vCrowdOpacity;
varying float vCrowdGlow;

bool crowdHas(float mask, float bit) { return mod(floor(mask / exp2(bit)), 2.0) > 0.5; }
vec3 crowdRgb(float v) {
  float r = floor(v / 65536.0);
  float g = floor((v - r * 65536.0) / 256.0);
  float b = v - r * 65536.0 - g * 256.0;
  return pow(vec3(r, g, b) / 255.0, vec3(2.2));
}
// Rotations about axes through a pivot (x: pitch in y-z, y: yaw, z: roll in x-y).
vec3 crowdRotX(vec3 v, float py, float a) {
  float c = cos(a); float s = sin(a); float y = v.y - py;
  return vec3(v.x, py + y * c - v.z * s, y * s + v.z * c);
}
vec3 crowdRotY(vec3 v, float px, float a) {
  float c = cos(a); float s = sin(a); float x = v.x - px;
  return vec3(px + x * c + v.z * s, v.y, -x * s + v.z * c);
}
vec3 crowdRotZ(vec3 v, float px, float py, float a) {
  float c = cos(a); float s = sin(a); float x = v.x - px; float y = v.y - py;
  return vec3(px + x * c - y * s, py + x * s + y * c, v.z);
}
float crowdPhone() {
  if (!crowdHas(aColB.z, ${f(PersonGroup.Phone)})) return 0.0;
  float t = uCrowdTime * 0.045 + aMove.y * 6.2831;
  return aMove.x * smoothstep(0.1, 0.5, sin(t));
}

// Poses position p and normal n of this vertex; returns false when the part is not worn.
bool crowdPose(inout vec3 p, inout vec3 n) {
  float bone = aPart.x;
  float group = aPart.z;
  float phone = crowdPhone();
  if (group > 0.5) {
    bool show = crowdHas(aColB.z, group);
    if (abs(group - ${f(PersonGroup.Phone)}) < 0.5) show = show && phone > 0.3;
    if (!show) { p = vec3(0.0); return false; }
  }
  float phase = aAnim.x;
  float walk = aAnim.y;
  float idle = aMove.x;
  float t = uCrowdTime + aMove.y * 157.0;
  bool isLeg = bone > ${f(B.ThighL - 0.5)} && bone < ${f(B.ShinR + 0.5)};
  bool isArm = bone > ${f(B.UpperArmL - 0.5)};
  bool isHead = abs(bone - ${f(B.Head)}) < 0.5;
  bool isChest = abs(bone - ${f(B.Chest)}) < 0.5;
  bool upper = isArm || isHead || isChest;
  float side = (abs(bone - ${f(B.ThighL)}) < 0.5 || abs(bone - ${f(B.ShinL)}) < 0.5 || abs(bone - ${f(B.UpperArmL)}) < 0.5 || abs(bone - ${f(B.ForearmL)}) < 0.5) ? 1.0 : -1.0;

  // Build: shoulders for the chest and arms, hips for the pelvis and legs.
  if (isArm || isChest) p.x *= aMove.z;
  else if (!isHead) p.x *= aMove.w;

  float sw = sin(phase);
  // Weight shift while standing: > 0 puts the weight on the right leg (the left relaxes).
  float shift = idle * sin(t * 0.43);
  float relaxed = max(shift * side, 0.0);

  if (isLeg) {
    float lp = phase + (side > 0.0 ? 0.0 : 3.14159265);
    float thigh = -${f(GAIT.thigh)} * walk * sin(lp) - 0.05 * relaxed;
    float kc = max(cos(lp + 0.5), 0.0);
    float knee = walk * (${f(GAIT.kneeBase)} + ${f(GAIT.kneeSwing)} * kc * kc) + 0.17 * relaxed;
    bool shin = abs(bone - ${f(B.ShinL)}) < 0.5 || abs(bone - ${f(B.ShinR)}) < 0.5;
    if (shin) {
      p = crowdRotX(p, ${f(J.knee)}, knee);
      n = crowdRotX(n, 0.0, knee);
    }
    p = crowdRotX(p, ${f(J.hip)}, thigh);
    n = crowdRotX(n, 0.0, thigh);
  }

  if (isArm) {
    float ax = side * ${f(J.armX)} * aMove.z;
    float shoulder = ${f(GAIT.arm)} * walk * sw * side + idle * 0.035 * sin(t * 0.7 + side);
    float elbow = -(0.12 + 0.18 * walk + 0.8 * max(-shoulder, 0.0)) - idle * 0.06;
    float inward = 0.0;
    if (side < 0.0 && phone > 0.0) {
      shoulder = mix(shoulder, -0.5, phone);
      elbow = mix(elbow, -1.6, phone);
      inward = 0.6 * phone;
    }
    bool fore = abs(bone - ${f(B.ForearmL)}) < 0.5 || abs(bone - ${f(B.ForearmR)}) < 0.5;
    if (fore) {
      p = crowdRotX(p, ${f(J.elbow)}, elbow);
      n = crowdRotX(n, 0.0, elbow);
      if (inward > 0.0) {
        p = crowdRotY(p, ax, -side * inward);
        n = crowdRotY(n, 0.0, -side * inward);
      }
    }
    p = crowdRotX(p, ${f(J.shoulder)}, shoulder);
    n = crowdRotX(n, 0.0, shoulder);
    // Arms hang slightly away from the body.
    p = crowdRotZ(p, ax, ${f(J.shoulder)}, side * (0.05 + 0.02 * walk));
  }

  if (isHead) {
    // Occasional glances (mostly forward, now and then a turn), down at the phone.
    float g = sin(t * 0.19 + aMove.y * 3.0);
    float look = idle * (0.75 * g * g * g * g * g + 0.07 * sin(t * 0.53));
    float nod = phone * 0.4 + idle * 0.04 * sin(t * 0.31);
    p = crowdRotX(p, ${f(J.neck)}, nod);
    n = crowdRotX(n, 0.0, nod);
    p = crowdRotY(p, 0.0, look);
    n = crowdRotY(n, 0.0, look);
  }

  // Pelvis turns with the legs, the chest counter-rotates, the head keeps its own direction.
  float yaw = upper ? (isHead ? 0.0 : ${f(GAIT.chestYaw)} * walk * sw) : -${f(GAIT.pelvisYaw)} * walk * sw;
  p = crowdRotY(p, 0.0, yaw);
  n = crowdRotY(n, 0.0, yaw);
  if (upper) {
    float lean = ${f(GAIT.lean)} * walk + idle * 0.012 * sin(t * 1.7) + phone * 0.05;
    p = crowdRotX(p, ${f(J.waist)}, lean);
    n = crowdRotX(n, 0.0, lean);
  }
  // Bob (lowest with the legs spread), sway over the standing leg, weight shift.
  p.y += ${f(GAIT.bob)} * walk * (cos(2.0 * phase) - 0.6);
  p.x += -${f(GAIT.sway)} * walk * cos(phase) - 0.025 * shift;
  return true;
}
`;

const PERSON_BEGIN_NORMAL = /* glsl */ `
vec3 crowdPos = position;
crowdPose(crowdPos, objectNormal);
vCrowdOpacity = aAnim.z;
vCrowdGlow = aAnim.w;`;

const PERSON_BEGIN_VERTEX = /* glsl */ `
transformed = crowdPos;`;

/** The depth pass has no normal chunk: pose in begin_vertex. */
const PERSON_DEPTH_BEGIN_VERTEX = /* glsl */ `
{
  vec3 crowdN = vec3(0.0, 1.0, 0.0);
  vec3 crowdPos = position;
  crowdPose(crowdPos, crowdN);
  transformed = crowdPos;
  vCrowdOpacity = aAnim.z;
  vCrowdGlow = aAnim.w;
}`;

const PERSON_COLOR = /* glsl */ `
{
  float slot = aPart.y;
  vec3 sc = vec3(1.0);
  if (slot > 0.5) {
    if (slot < ${f(S.Skin + 0.5)}) sc = crowdRgb(aColA.x);
    else if (slot < ${f(S.Hair + 0.5)}) sc = crowdRgb(aColA.y);
    else if (slot < ${f(S.Top + 0.5)}) sc = crowdRgb(aColA.z);
    else if (slot < ${f(S.Bottom + 0.5)}) sc = crowdRgb(aColA.w);
    else if (slot < ${f(S.Legwear + 0.5)}) sc = crowdRgb(aColB.w);
    else if (slot < ${f(S.Shoes + 0.5)}) sc = crowdRgb(aColB.x);
    else if (slot < ${f(S.Bag + 0.5)}) sc = crowdRgb(aColB.y);
    else sc = crowdHas(aColB.z, ${f(PersonFlag.LongSleeves)}) ? crowdRgb(aColA.z) : crowdRgb(aColA.x);
  }
  vColor.rgb = color * sc;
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

/** Glow of the person in service (linear RGB): the in-service pink, as light. */
function glowGlsl(rgb: readonly [number, number, number]): string {
  return `vec3(${f(rgb[0])}, ${f(rgb[1])}, ${f(rgb[2])})`;
}

function personPatch(glow: readonly [number, number, number]): Patch {
  return {
    key: "bottleneck-crowd-person-v2",
    vertexPars: PERSON_PARS,
    beginNormal: PERSON_BEGIN_NORMAL,
    beginVertex: PERSON_BEGIN_VERTEX,
    colorVertex: PERSON_COLOR,
    fragmentPars: DITHER_PARS,
    fragmentStart: DITHER_START,
    emissive: /* glsl */ `
if (vCrowdGlow > 0.0) {
  float rim = 1.0 - abs(dot(normal, normalize(vViewPosition)));
  totalEmissiveRadiance += ${glowGlsl(glow)} * vCrowdGlow * (0.04 + 0.9 * rim * rim * rim);
}`,
  };
}

function personDepthPatch(): Patch {
  return { key: "bottleneck-crowd-person-depth-v2", vertexPars: PERSON_PARS, beginVertex: PERSON_DEPTH_BEGIN_VERTEX, fragmentPars: DITHER_PARS, fragmentStart: DITHER_START };
}

export function makePersonMaterials(
  glow: readonly [number, number, number],
  uniforms: CrowdUniforms,
): { material: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial } {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 });
  applyPatch(material, personPatch(glow), uniforms);
  const depth = new THREE.MeshDepthMaterial();
  applyPatch(depth, personDepthPatch(), uniforms);
  return { material, depth };
}

// ---------------------------------------------------------------------------------------------
// Cars
// ---------------------------------------------------------------------------------------------

/** Glow colours (linear, above 1 so they read as lit). */
const HEADLIGHT = "vec3(1.7, 1.55, 1.2)";
const BRAKE = "vec3(2.4, 0.08, 0.04)";
const TAIL = "vec3(0.45, 0.02, 0.01)";

const CAR_PARS = /* glsl */ `
attribute vec4 aTag;   // paint tint, part, roughness, -
attribute vec2 aPivot; // wheel axle (y, z)
attribute vec4 aCar;   // head lights on, brake lights on, diverted sign shown, wheel angle
varying vec3 vCarGlow;
varying float vCarRough;
vec3 carRotX(vec3 v, vec2 pivot, float a) {
  float c = cos(a); float s = sin(a); float y = v.y - pivot.x; float z = v.z - pivot.y;
  return vec3(v.x, pivot.x + y * c - z * s, pivot.y + y * s + z * c);
}`;

const CAR_WHEEL = `aTag.y > ${f(CarPart.Wheel - 0.5)}`;
const CAR_SIGN = `abs(aTag.y - ${f(CarPart.DivertedSign)}) < 0.5`;

const CAR_BEGIN_NORMAL = /* glsl */ `
if (${CAR_WHEEL}) objectNormal = carRotX(objectNormal, vec2(0.0), aCar.w);`;

const CAR_BEGIN_VERTEX = /* glsl */ `
if (${CAR_SIGN} && aCar.z < 0.5) transformed = vec3(0.0);
if (${CAR_WHEEL}) transformed = carRotX(transformed, aPivot, aCar.w);
vCarRough = aTag.z;
vCarGlow = vec3(0.0);
if (abs(aTag.y - ${f(CarPart.Headlight)}) < 0.5) vCarGlow = ${HEADLIGHT} * aCar.x;
else if (abs(aTag.y - ${f(CarPart.BrakeLight)}) < 0.5) vCarGlow = ${BRAKE} * aCar.y + ${TAIL} * aCar.x;`;

const CAR_COLOR = /* glsl */ `
#ifdef USE_INSTANCING_COLOR
  vColor.rgb = color * mix(vec3(1.0), instanceColor.rgb, aTag.x);
#endif`;

const CAR: Patch = {
  key: "bottleneck-crowd-car-v2",
  vertexPars: CAR_PARS,
  beginNormal: CAR_BEGIN_NORMAL,
  beginVertex: CAR_BEGIN_VERTEX,
  colorVertex: CAR_COLOR,
  fragmentPars: "varying vec3 vCarGlow;\nvarying float vCarRough;",
  roughness: "roughnessFactor = vCarRough;",
  emissive: "totalEmissiveRadiance += vCarGlow;",
};

const CAR_DEPTH: Patch = {
  key: "bottleneck-crowd-car-depth-v2",
  vertexPars: CAR_PARS,
  beginVertex: `if (${CAR_SIGN} && aCar.z < 0.5) transformed = vec3(0.0);`,
  fragmentPars: "",
};

export function makeCarMaterials(uniforms: CrowdUniforms): { material: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial } {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.12 });
  applyPatch(material, CAR, uniforms);
  const depth = new THREE.MeshDepthMaterial();
  applyPatch(depth, CAR_DEPTH, uniforms);
  return { material, depth };
}

// ---------------------------------------------------------------------------------------------
// Ground markers
// ---------------------------------------------------------------------------------------------

const MARKER: Patch = {
  key: "bottleneck-crowd-marker-v2",
  vertexPars: /* glsl */ `
uniform float uCrowdTime;
attribute float aRingA;
attribute vec2 aRing; // opacity, pulse
varying float vRingA;`,
  beginVertex: /* glsl */ `
vRingA = aRingA * aRing.x;
if (aRing.y > 0.5) transformed.xz *= 1.0 + 0.07 * sin(uCrowdTime * 3.4);`,
  fragmentPars: "varying float vRingA;",
  color: "diffuseColor.a *= vRingA;",
};

export function makeMarkerMaterial(uniforms: CrowdUniforms): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  applyPatch(material, MARKER, uniforms);
  return material;
}

/** The patches' GLSL, for tests (that the chunks they hook exist in this three.js version). */
export const PATCHES = {
  PERSON: personPatch([1, 0.4, 0.6]),
  PERSON_DEPTH: personDepthPatch(),
  CAR,
  CAR_DEPTH,
  MARKER,
} as const;

/** Exposed for tests: patch a shader source pair the way onBeforeCompile does. */
export function patchSources(p: Patch, vertexShader: string, fragmentShader: string): { vertexShader: string; fragmentShader: string } {
  const m = new THREE.MeshBasicMaterial();
  applyPatch(m, p, { uCrowdTime: { value: 0 } });
  const shader = { vertexShader, fragmentShader, uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(shader, undefined as unknown as THREE.WebGLRenderer);
  m.dispose();
  return { vertexShader: shader.vertexShader, fragmentShader: shader.fragmentShader };
}
