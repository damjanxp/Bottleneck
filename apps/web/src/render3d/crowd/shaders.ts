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
 *   breathing, arms hang loosely, occasional head turns. Timed by a shared clock uniform and a
 *   per-person seed (rates differ per person, so a crowd never moves in sync);
 * - activities (eased weights from crowd/behaviour.ts): phone in the right hand (forearm up, head
 *   down), looking around (slow head and torso sweep), waiting (stronger weight shift, glances,
 *   now and then the phone), greeting (a wave, or a hug with both arms), talking (hand gestures,
 *   nods); without engine activities, idle phone owners check their phone now and then;
 * - pace: hurried people pump their arms, lean in and stride out; relaxed ones swing loosely and
 *   saunter, half of them with hands in their pockets;
 * - figure (D-083 R8, aBeh.w = PersonFigure): older people stoop a little with softer knees; a cane
 *   in the right hand; both hands on a pram's handle, a step behind it; seated in a wheelchair,
 *   pushing the rims (the chair and the pram are their own instanced meshes, aidGeometry.ts);
 * - variant parts (hair styles, cap, skirt, coat, bags, phone) collapse to a point unless the
 *   person's mask has them; colours come from packed per-person sRGB colours by material slot.
 * The fragment shader dissolves people fading out (screen-door dither, no sorting) and adds a
 * glow with a rim highlight to the person in service.
 *
 * Cars (carGeometry.ts): wheels turn, head and brake lights glow per instance, indicators blink on
 * the side a car turns to, the "diverted" roof sign only shows on diverted cars, glass is glossy
 * and tyres matte (per-vertex roughness).
 *
 * Markers (ringGeometry.ts): per-vertex opacity times per-instance opacity; the service ring pulses.
 */

import * as THREE from "three";
import { JOINT, PersonBone as B, PersonFigure, PersonFlag, PersonGroup, PersonSlot as S } from "./personGeometry.ts";
import { PRAM_PUSHER_BACK, SEAT_BACK, SEAT_DROP } from "./aidGeometry.ts";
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
  /** 1 while the snapshots carry no activities: idle phone owners then check their phone now and then. */
  uCrowdAutoPhone: { value: number };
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
    shader.uniforms.uCrowdAutoPhone = uniforms.uCrowdAutoPhone;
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
uniform float uCrowdAutoPhone;
attribute vec4 aPart; // bone, colour slot, variant group, -
attribute vec4 aAnim; // walk phase, stride amplitude, opacity, glow
attribute vec4 aMove; // idle amount, seed, shoulder width, hip width
attribute vec4 aColA; // packed sRGB: skin, hair, top, bottom
attribute vec4 aColB; // packed sRGB: shoes, bag; variant mask; packed legwear
attribute vec4 aAct;  // eased activity weights: phone, looking around, greeting, talking
attribute vec4 aBeh;  // eased weights: waiting for someone, hurried, relaxed; figure (PersonFigure)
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
// How much the phone is in hand: the engine's Phone activity, a glance now and then while waiting
// for someone, and (only without engine activities) idle phone owners checking it.
float crowdPhone() {
  // Hands on a cane, a pram or the wheels: no phone.
  if (aBeh.w > ${f(PersonFigure.Older + 0.5)}) return 0.0;
  float p = aAct.x;
  if (aBeh.x > 0.0) p = max(p, aBeh.x * smoothstep(0.35, 0.8, sin(uCrowdTime * 0.11 + aMove.y * 40.0)));
  if (uCrowdAutoPhone > 0.5 && crowdHas(aColB.z, ${f(PersonGroup.Phone)})) {
    float t = uCrowdTime * 0.045 + aMove.y * 6.2831;
    p = max(p, aMove.x * smoothstep(0.1, 0.5, sin(t)));
  }
  return p;
}

// Poses position p and normal n of this vertex; returns false when the part is not worn.
bool crowdPose(inout vec3 p, inout vec3 n) {
  float bone = aPart.x;
  float group = aPart.z;
  float phone = crowdPhone();
  float figure = aBeh.w;
  bool chair = abs(figure - ${f(PersonFigure.Wheelchair)}) < 0.5;
  bool cane = abs(figure - ${f(PersonFigure.Cane)}) < 0.5;
  bool pram = abs(figure - ${f(PersonFigure.Pram)}) < 0.5;
  bool older = abs(figure - ${f(PersonFigure.Older)}) < 0.5;
  if (group > 0.5) {
    bool show = abs(group - ${f(PersonGroup.Phone)}) < 0.5 ? phone > 0.3 : abs(group - ${f(PersonGroup.Cane)}) < 0.5 ? cane : crowdHas(aColB.z, group);
    if (!show) { p = vec3(0.0); return false; }
  }
  float phase = aAnim.x;
  float walk = aAnim.y;
  float idle = aMove.x;
  float seed = aMove.y;
  float seed2 = fract(seed * 7.13 + 0.37);
  float seed3 = fract(seed * 13.7 + 0.11);
  float lookW = aAct.y;
  float greet = aAct.z;
  float talk = aAct.w;
  float waitW = aBeh.x;
  float hurried = aBeh.y;
  float relaxed = aBeh.z;
  float t = uCrowdTime + seed * 157.0;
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
  // Weight shift while standing (> 0: weight on the right leg, the left relaxes): two slow waves
  // with per-person rates, so it never looks metronomic; stronger while waiting for someone.
  float rate = 0.8 + 0.4 * seed2;
  float wave = clamp(sin(t * 0.43 * rate) + 0.45 * sin(t * 0.17 * rate + seed * 9.0), -1.0, 1.0);
  float shift = idle * (1.0 + 0.5 * waitW) * wave;
  float relaxedLeg = max(shift * side, 0.0);
  float breath = sin(t * (1.45 + 0.3 * seed3));

  if (isLeg) {
    float lp = phase + (side > 0.0 ? 0.0 : 3.14159265);
    float thigh = -${f(GAIT.thigh)} * walk * sin(lp) - 0.05 * relaxedLeg;
    float kc = max(cos(lp + 0.5), 0.0);
    float knee = walk * (${f(GAIT.kneeBase)} + ${f(GAIT.kneeSwing)} * (1.0 + 0.15 * hurried) * kc * kc) + 0.17 * relaxedLeg;
    if (older) knee += 0.07;
    // Seated in a wheelchair: thighs forward, shins hanging to the footrest.
    if (chair) {
      thigh = -1.5;
      knee = 1.65;
    }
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
    // Arm swing: brisk and pumping when hurried, loose when relaxed, a little different per person.
    float amp = ${f(GAIT.arm)} * (1.0 + 0.5 * hurried - 0.15 * relaxed) * (0.86 + 0.28 * seed2);
    float shoulder = amp * walk * sw * side + idle * 0.035 * sin(t * 0.7 + side) + 0.012 * breath;
    float elbow = -(0.12 + 0.18 * walk + 0.55 * hurried * walk + 0.8 * max(-shoulder, 0.0)) - idle * 0.06;
    float inward = 0.0;
    float roll = 0.05 + 0.02 * walk + 0.015 * relaxed;
    float bendZ = 0.0;
    // Some relaxed people walk and stand with their hands in their pockets.
    float pockets = relaxed * step(0.5, seed2) * clamp(1.0 - greet - talk, 0.0, 1.0);
    if (pockets > 0.0) {
      shoulder = mix(shoulder, 0.1 + 0.06 * walk * sw * side, pockets);
      elbow = mix(elbow, -0.52, pockets);
      inward = 0.3 * pockets;
      roll = mix(roll, 0.02, pockets);
    }
    // Talking: hands come up now and then in small gestures, one hand at a time.
    if (talk > 0.0) {
      float e = talk * smoothstep(-0.1, 0.7, sin(t * 0.63 + side * 1.9 + seed * 4.0));
      shoulder = mix(shoulder, -0.22, e);
      elbow = mix(elbow, -1.0 - 0.25 * sin(t * 2.7 + side * 1.3), e);
      inward = mix(inward, 0.45 + 0.15 * sin(t * 1.9 + side), e);
    }
    // The phone in the right hand: forearm raised in front of the chest.
    if (side < 0.0 && phone > 0.0) {
      shoulder = mix(shoulder, -0.5, phone);
      elbow = mix(elbow, -1.6, phone);
      inward = mix(inward, 0.6, phone);
    }
    // Greeting: most wave (usually with the right hand); some hug, elbows out and forearms
    // wrapping round at chest height.
    if (greet > 0.0) {
      bool hug = seed3 < 0.2;
      float waveSide = seed3 < 0.85 ? -1.0 : 1.0;
      float g = (hug || side == waveSide) ? greet : 0.0;
      if (hug) {
        shoulder = mix(shoulder, -0.95, g);
        elbow = mix(elbow, -1.25, g);
        inward = mix(inward, 1.15, g);
        roll = mix(roll, 0.32, g);
      } else if (g > 0.0) {
        shoulder = mix(shoulder, -0.3, g);
        elbow = mix(elbow, -0.15, g);
        inward = mix(inward, 0.0, g);
        roll = mix(roll, 1.3, g);
        bendZ = g * (1.4 + 0.38 * sin(t * 8.5));
      }
    }
    // Mobility aids: both hands push the wheel rims, or the pram's handle; the right hand on a cane.
    if (chair) {
      float push = 0.5 + 0.5 * sin(phase);
      shoulder = -0.25 - 0.4 * walk * push;
      elbow = -0.95 + 0.45 * walk * push;
      inward = 0.0;
      roll = 0.2;
    } else if (pram) {
      shoulder = -0.12;
      elbow = -0.55;
      inward = 0.1;
      roll = 0.03;
    } else if (cane && side < 0.0) {
      // The hand rests on the cane's handle (aidGeometry: beside the right hip, a little forward).
      shoulder = -0.05;
      elbow = -0.3;
      inward = 0.0;
      roll = 0.12;
    }
    bool fore = abs(bone - ${f(B.ForearmL)}) < 0.5 || abs(bone - ${f(B.ForearmR)}) < 0.5;
    if (fore) {
      p = crowdRotX(p, ${f(J.elbow)}, elbow);
      n = crowdRotX(n, 0.0, elbow);
      if (inward > 0.0) {
        p = crowdRotY(p, ax, -side * inward);
        n = crowdRotY(n, 0.0, -side * inward);
      }
      if (bendZ > 0.0) {
        p = crowdRotZ(p, ax, ${f(J.elbow)}, side * bendZ);
        n = crowdRotZ(n, 0.0, 0.0, side * bendZ);
      }
    }
    p = crowdRotX(p, ${f(J.shoulder)}, shoulder);
    n = crowdRotX(n, 0.0, shoulder);
    // Arms hang slightly away from the body (or rise to the side for a wave).
    p = crowdRotZ(p, ax, ${f(J.shoulder)}, side * roll);
    n = crowdRotZ(n, 0.0, 0.0, side * roll);
  }

  // Looking around: a slow sweep of the head, the upper body turning with it.
  float sweep = sin(t * 0.5 * (0.8 + 0.4 * seed2));
  if (isHead) {
    // Occasional glances (mostly forward, now and then a turn), down at the phone; nods while talking.
    float g = sin(t * 0.19 + seed * 3.0);
    float g3 = g * g * g;
    float calm = clamp(1.0 - lookW - talk, 0.0, 1.0);
    float look = (idle + 0.4 * walk) * calm * (0.75 * g3 * g * g + 0.07 * sin(t * 0.53))
      + lookW * 0.8 * sweep + waitW * 0.35 * g3 + talk * 0.15 * sin(t * 0.37);
    float nods = talk * 0.09 * sin(t * 4.6) * smoothstep(0.2, 0.8, sin(t * 0.71 + 1.0));
    float nod = phone * 0.45 + idle * 0.04 * sin(t * 0.31) + nods - lookW * (0.08 + 0.07 * sin(t * 0.29)) - 0.05 * greet - (older ? 0.17 : 0.0);
    p = crowdRotX(p, ${f(J.neck)}, nod);
    n = crowdRotX(n, 0.0, nod);
    p = crowdRotY(p, 0.0, look);
    n = crowdRotY(n, 0.0, look);
  }

  // Pelvis turns with the legs, the chest counter-rotates, the head keeps its own direction; the
  // whole upper body turns a little toward where they look.
  float torso = lookW * 0.3 * sweep + talk * 0.07 * sin(t * 0.43);
  float gait = chair ? 0.0 : walk;
  float yaw = upper ? (isHead ? 0.0 : ${f(GAIT.chestYaw)} * gait * sw) + torso : -${f(GAIT.pelvisYaw)} * gait * sw;
  p = crowdRotY(p, 0.0, yaw);
  n = crowdRotY(n, 0.0, yaw);
  if (upper) {
    // Breathing: the chest rises a little, the shoulders with it.
    p.y += 0.004 * breath * smoothstep(${f(J.waist)}, ${f(J.shoulder)}, p.y);
    float lean = ${f(GAIT.lean)} * gait * (1.0 + 1.3 * hurried - 0.7 * relaxed) + idle * 0.012 * sin(t * 1.7) + phone * 0.05 + 0.02 * talk;
    // An older person's stoop; a little forward over a cane or a pram; upright in a chair.
    lean += older ? 0.22 : cane ? 0.1 : pram ? 0.1 : chair ? 0.04 * walk : 0.0;
    p = crowdRotX(p, ${f(J.waist)}, lean);
    n = crowdRotX(n, 0.0, lean);
  }
  // Bob (lowest with the legs spread), sway over the standing leg (more of a saunter when
  // relaxed), weight shift.
  p.y += ${f(GAIT.bob)} * gait * (1.0 + 0.2 * hurried) * (cos(2.0 * phase) - 0.6);
  p.x += -${f(GAIT.sway)} * gait * (1.0 + 0.7 * relaxed) * cos(phase) - (chair ? 0.0 : 0.025 * shift);
  // Seated: down onto the chair's seat, back against its backrest. Pushing a pram: a step behind it.
  if (chair) {
    p.y -= ${f(SEAT_DROP)};
    p.z -= ${f(SEAT_BACK)};
  } else if (pram) p.z -= ${f(PRAM_PUSHER_BACK)};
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
    key: "bottleneck-crowd-person-v4",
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
  return { key: "bottleneck-crowd-person-depth-v4", vertexPars: PERSON_PARS, beginVertex: PERSON_DEPTH_BEGIN_VERTEX, fragmentPars: DITHER_PARS, fragmentStart: DITHER_START };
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
const INDICATOR = "vec3(2.2, 0.9, 0.05)";

const CAR_PARS = /* glsl */ `
uniform float uCrowdTime;
attribute vec4 aTag;   // paint tint, part, roughness, -
attribute vec2 aPivot; // wheel axle (y, z)
attribute vec4 aCar;   // head lights on, brake lights on, diverted sign shown, wheel angle
attribute vec4 aCar2;  // indicator side (+1 left, -1 right, 0 off), -, -, -
varying vec3 vCarGlow;
varying float vCarRough;
vec3 carRotX(vec3 v, vec2 pivot, float a) {
  float c = cos(a); float s = sin(a); float y = v.y - pivot.x; float z = v.z - pivot.y;
  return vec3(v.x, pivot.x + y * c - z * s, pivot.y + y * s + z * c);
}`;

const CAR_WHEEL = `abs(aTag.y - ${f(CarPart.Wheel)}) < 0.5`;
const CAR_SIGN = `abs(aTag.y - ${f(CarPart.DivertedSign)}) < 0.5`;

const CAR_BEGIN_NORMAL = /* glsl */ `
if (${CAR_WHEEL}) objectNormal = carRotX(objectNormal, vec2(0.0), aCar.w);`;

const CAR_BEGIN_VERTEX = /* glsl */ `
if (${CAR_SIGN} && aCar.z < 0.5) transformed = vec3(0.0);
if (${CAR_WHEEL}) transformed = carRotX(transformed, aPivot, aCar.w);
vCarRough = aTag.z;
vCarGlow = vec3(0.0);
if (abs(aTag.y - ${f(CarPart.Headlight)}) < 0.5) vCarGlow = ${HEADLIGHT} * aCar.x;
else if (abs(aTag.y - ${f(CarPart.BrakeLight)}) < 0.5) vCarGlow = ${BRAKE} * aCar.y + ${TAIL} * aCar.x;
else if (abs(aTag.y - ${f(CarPart.Indicator)}) < 0.5 && aCar2.x * position.x > 0.0) vCarGlow = ${INDICATOR} * step(0.5, fract(uCrowdTime * 1.5));`;

const CAR_COLOR = /* glsl */ `
#ifdef USE_INSTANCING_COLOR
  vColor.rgb = color * mix(vec3(1.0), instanceColor.rgb, aTag.x);
#endif`;

const CAR: Patch = {
  key: "bottleneck-crowd-car-v3",
  vertexPars: CAR_PARS,
  beginNormal: CAR_BEGIN_NORMAL,
  beginVertex: CAR_BEGIN_VERTEX,
  colorVertex: CAR_COLOR,
  fragmentPars: "varying vec3 vCarGlow;\nvarying float vCarRough;",
  roughness: "roughnessFactor = vCarRough;",
  emissive: "totalEmissiveRadiance += vCarGlow;",
};

const CAR_DEPTH: Patch = {
  key: "bottleneck-crowd-car-depth-v3",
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
  applyPatch(m, p, { uCrowdTime: { value: 0 }, uCrowdAutoPhone: { value: 1 } });
  const shader = { vertexShader, fragmentShader, uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(shader, undefined as unknown as THREE.WebGLRenderer);
  m.dispose();
  return { vertexShader: shader.vertexShader, fragmentShader: shader.fragmentShader };
}
