/**
 * The sky for the 3D view: a gradient dome (zenith → horizon → a fog-coloured band below the
 * horizon), a sun disc with a glow that hugs the horizon at sunset, and a moon and stars at night.
 * One small ShaderMaterial (plain GLSL strings, nothing evaluated at run time) on a sphere drawn
 * first, without depth, and pinned to the camera in the vertex shader (rotation only), so it never
 * clips and needs no per-frame update.
 *
 * The same shader in "environment" mode (no disc, no stars, a ground-bounce colour below the
 * horizon) is rendered into a PMREM environment map for soft image-based light (lighting.ts).
 */
import * as THREE from "three";

const VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
  // On the far plane (just inside it), whatever the camera's near and far.
  gl_Position = vec4(p.xy, p.w * 0.99999, p.w);
}
`;

const FRAGMENT = /* glsl */ `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uGlowColor;
uniform float uGlow;
uniform vec3 uMoonDir;
uniform vec3 uMoonColor;
uniform float uStars;
uniform float uEnv;
varying vec3 vDir;

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float up = clamp(h, 0.0, 1.0);
  vec3 col = mix(uHorizon, uZenith, pow(up, 0.55));
  // Below the horizon: the fog colour in the view (the fogged ground meets it), the ground bounce
  // in the environment map.
  vec3 below = mix(uHorizon, uGround, uEnv);
  col = mix(col, below, smoothstep(0.0, -0.08, h));

  // Sun glow: wide and warm along the horizon, tighter towards the disc.
  float cs = max(dot(d, uSunDir), 0.0);
  float horizonBand = 1.0 - smoothstep(0.0, 0.45, abs(h));
  float glow = (pow(cs, 6.0) * 0.6 * horizonBand + pow(cs, 48.0) * 0.8 + pow(cs, 600.0) * 2.0) * uGlow;
  col += uGlowColor * glow * step(-0.12, h);

  if (uEnv < 0.5) {
    // Sun disc (about 0.7 degrees across), above the horizon only.
    float disc = smoothstep(0.99990, 0.99994, dot(d, uSunDir)) * smoothstep(-0.01, 0.005, h);
    col += uSunColor * disc;

    // Moon: a disc with a soft halo, and a faint shading across it.
    float cm = dot(d, uMoonDir);
    float moon = smoothstep(0.99980, 0.99985, cm);
    float halo = pow(max(cm, 0.0), 400.0) * 0.12 + pow(max(cm, 0.0), 30.0) * 0.03;
    col += uMoonColor * (moon * (0.85 + 0.15 * d.y) + halo) * uStars;

    // Stars: one in a few hundred cells of a direction lattice, fading near the horizon.
    vec3 p = d * 140.0;
    vec3 c = floor(p);
    float n = hash13(c);
    if (n > 0.99) {
      vec3 j = vec3(hash13(c + 17.0), hash13(c + 41.0), hash13(c + 73.0)) - 0.5;
      float r = length(fract(p) - 0.5 - j * 0.4);
      float b = (n - 0.99) / 0.01;
      float star = smoothstep(0.3, 0.0, r) * (0.9 + 3.0 * b * b);
      col += vec3(0.85, 0.9, 1.0) * star * uStars * smoothstep(0.02, 0.2, h);
    }
    // A hint of dither against banding in the gradient.
    col *= 1.0 + (hash13(vec3(gl_FragCoord.xy, 7.0)) - 0.5) * 0.02;
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export interface SkyUniforms {
  [name: string]: THREE.IUniform;
  uZenith: THREE.IUniform<THREE.Color>;
  uHorizon: THREE.IUniform<THREE.Color>;
  uGround: THREE.IUniform<THREE.Color>;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uSunColor: THREE.IUniform<THREE.Color>;
  uGlowColor: THREE.IUniform<THREE.Color>;
  uGlow: THREE.IUniform<number>;
  uMoonDir: THREE.IUniform<THREE.Vector3>;
  uMoonColor: THREE.IUniform<THREE.Color>;
  uStars: THREE.IUniform<number>;
  uEnv: THREE.IUniform<number>;
}

export function newSkyUniforms(): SkyUniforms {
  return {
    uZenith: { value: new THREE.Color(0x3f7cce) },
    uHorizon: { value: new THREE.Color(0xbcd6ee) },
    uGround: { value: new THREE.Color(0x55584c) },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color(20, 18, 15) },
    uGlowColor: { value: new THREE.Color(1, 0.6, 0.3) },
    uGlow: { value: 0.3 },
    uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonColor: { value: new THREE.Color(1.6, 1.65, 1.8) },
    uStars: { value: 0 },
    uEnv: { value: 0 },
  };
}

export function skyMaterial(uniforms: SkyUniforms, env: boolean): THREE.ShaderMaterial {
  // The environment copy shares every uniform but its own mode flag.
  const u: SkyUniforms = env ? { ...uniforms, uEnv: { value: 1 } } : uniforms;
  return new THREE.ShaderMaterial({
    name: env ? "bottleneck-sky-env" : "bottleneck-sky",
    uniforms: u,
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    fog: false,
  });
}

/** A sphere around the camera, drawn before everything else. */
export function skyMesh(geometry: THREE.BufferGeometry, material: THREE.ShaderMaterial): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "sky";
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // Not something to click on.
  mesh.raycast = () => {};
  return mesh;
}

export function skyGeometry(): THREE.BufferGeometry {
  return new THREE.SphereGeometry(10, 48, 24);
}
