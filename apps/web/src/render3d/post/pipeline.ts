/**
 * Post-processing for the 3D view (image-quality pass on D-079).
 *
 * high / medium (an EffectComposer):
 * 1. ScenePass: the scene renders once into a half-float target with MSAA and a depth texture.
 * 2. GTAO: soft contact shadows at a fraction of the resolution; normals are rebuilt from that
 *    depth, so it costs no second scene render.
 * 3. Bloom (only when on): a gentle UnrealBloom (threshold: only emissive things and the sun) adds
 *    its glow straight onto the scene target.
 * 4. FinalPass: scene × AO → exposure → Neutral tone mapping → sRGB, to the canvas: the only
 *    full-resolution pass after the scene.
 * 5. FXAA only when MSAA is not available.
 * low: no composer at all; the scene renders straight to the canvas (its own MSAA, tone mapping in
 * the materials).
 *
 * The level comes from the device (quality.ts) or `?q3d=high|medium|low`, and drops one step when
 * frames stay slow (FrameMonitor). Every shader is a plain GLSL string (three.js's own passes and
 * two small ones here); nothing is evaluated at run time. Rendering stays on demand: `render()` is
 * only called when the shell draws a frame.
 */
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { FXAAPass } from "three/examples/jsm/postprocessing/FXAAPass.js";
import { GTAOPass } from "three/examples/jsm/postprocessing/GTAOPass.js";
import { FullScreenQuad, Pass } from "three/examples/jsm/postprocessing/Pass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { FrameMonitor, QUALITY, initialQuality, isQuality, lowerQuality, type DeviceInfo, type Quality, type QualitySettings } from "./quality.ts";

/** The tone mapping used everywhere (the shell sets it on the renderer for the low path too). */
export const TONE_MAPPING = THREE.NeutralToneMapping;

/** Renders the scene into its own target (MSAA colour + a depth texture for the AO). Writes nothing to the composer's buffers. */
class ScenePass extends Pass {
  readonly target: THREE.WebGLRenderTarget;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;

  constructor(scene: THREE.Scene, camera: THREE.Camera, samples: number) {
    super();
    this.scene = scene;
    this.camera = camera;
    this.needsSwap = false;
    const depth = new THREE.DepthTexture(1, 1);
    depth.type = THREE.UnsignedIntType;
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples, depthTexture: depth, depthBuffer: true });
    this.target.texture.name = "bottleneck3d.scene";
  }

  setSamples(samples: number): void {
    if (this.target.samples === samples) return;
    this.target.samples = samples;
    this.target.dispose(); // re-created at the next use with the new sample count
  }

  override setSize(width: number, height: number): void {
    this.target.setSize(width, height);
  }

  override render(renderer: THREE.WebGLRenderer): void {
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
  }

  override dispose(): void {
    this.target.depthTexture?.dispose();
    this.target.dispose();
  }
}

/** GTAO at a fraction of the frame's resolution. */
class ScaledGTAOPass extends GTAOPass {
  scaleFactor = 0.5;
  override setSize(width: number, height: number): void {
    super.setSize(Math.max(1, Math.round(width * this.scaleFactor)), Math.max(1, Math.round(height * this.scaleFactor)));
  }
}

/**
 * Bloom at a fraction of the frame's resolution (its mip chain starts at half of that), reading
 * from and adding its glow onto the scene target (not the composer's buffers: no extra copy).
 */
class ScaledBloomPass extends UnrealBloomPass {
  scaleFactor = 1;
  source: THREE.WebGLRenderTarget | null = null;
  override setSize(width: number, height: number): void {
    super.setSize(Math.max(2, Math.round(width * this.scaleFactor)), Math.max(2, Math.round(height * this.scaleFactor)));
  }
  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean): void {
    super.render(renderer, writeBuffer, this.source ?? readBuffer, deltaTime, maskActive);
  }
}

const QUAD_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FINAL_FRAGMENT = /* glsl */ `
// toneMapped: false keeps three from adding its own tone mapping; colorspace functions
// (sRGBTransferOETF) are always in a ShaderMaterial's prefix.
#include <tonemapping_pars_fragment>
uniform sampler2D tDiffuse;
uniform sampler2D tAO;
uniform float uAO;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tDiffuse, vUv).rgb;
  c *= mix(1.0, texture2D(tAO, vUv).r, uAO);
  // NeutralToneMapping applies toneMappingExposure itself.
  gl_FragColor = sRGBTransferOETF(vec4(NeutralToneMapping(c), 1.0));
}
`;

function quadMaterial(name: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({ name, uniforms, vertexShader: QUAD_VERTEX, fragmentShader, depthTest: false, depthWrite: false, toneMapped: false });
}

/** Scene × AO, exposure, tone mapping and sRGB, to the canvas (or to FXAA). */
class FinalPass extends Pass {
  readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;

  constructor(sceneTexture: THREE.Texture, white: THREE.Texture) {
    super();
    this.material = quadMaterial("bottleneck3d.final", FINAL_FRAGMENT, {
      tDiffuse: { value: sceneTexture },
      tAO: { value: white },
      uAO: { value: 0 },
      toneMappingExposure: { value: 1 },
    });
    this.quad = new FullScreenQuad(this.material);
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget): void {
    this.material.uniforms.toneMappingExposure!.value = renderer.toneMappingExposure;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }

  override dispose(): void {
    this.material.dispose();
    this.quad.dispose();
  }
}

/** Bloom: strength and threshold by how dark it is (by day only the sun disc is bright enough). */
export function bloomParams(night: number): { strength: number; threshold: number; radius: number } {
  const n = Math.max(0, Math.min(1, night));
  return { strength: 0.22 + 0.5 * n, threshold: 2.2 - 1.35 * n, radius: 0.45 };
}

/** GTAO radius (world metres) for the camera's height: contact shadows that stay visible from far away. */
export function aoRadius(cameraHeight: number): number {
  return Math.max(0.8, Math.min(6, Math.abs(cameraHeight) * 0.02));
}

export function deviceInfo(renderer: THREE.WebGLRenderer): DeviceInfo {
  let gpu: string | null = null;
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
  } catch {
    gpu = null;
  }
  const coarse = typeof window !== "undefined" && (window.matchMedia?.("(pointer: coarse)").matches ?? false);
  const sw = typeof screen !== "undefined" ? screen.width : 1920;
  const sh = typeof screen !== "undefined" ? screen.height : 1080;
  return {
    devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
    gpu,
    maxSamples: renderer.capabilities.maxSamples,
    mobile: coarse && Math.min(sw, sh) < 820,
    screenPixels: sw * sh,
  };
}

function qualityFromUrl(): Quality | null {
  try {
    const q = new URLSearchParams(window.location.search).get("q3d");
    return isQuality(q) ? q : null;
  } catch {
    return null;
  }
}

export class PostPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly monitor = new FrameMonitor();
  private readonly white: THREE.DataTexture;
  private readonly maxSamples: number;
  private composer: EffectComposer | null = null;
  private scenePass: ScenePass | null = null;
  private gtao: ScaledGTAOPass | null = null;
  private bloom: ScaledBloomPass | null = null;
  private final: FinalPass | null = null;
  private fxaa: FXAAPass | null = null;
  private level: Quality;
  private settings: QualitySettings;
  /** Set by `?q3d=` or `setQuality(…, true)`: then the monitor never lowers it. */
  private pinned: boolean;
  private width = 1;
  private height = 1;
  private night = 0;
  private lastAoRadius = -1;
  /** Called after the quality changed (the shell re-applies shadows and redraws). */
  onQualityChange: ((q: Quality) => void) | null = null;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.maxSamples = renderer.capabilities.maxSamples;
    this.white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    this.white.needsUpdate = true;
    const fromUrl = qualityFromUrl();
    this.pinned = fromUrl !== null;
    this.level = fromUrl ?? initialQuality(deviceInfo(renderer));
    this.settings = QUALITY[this.level];
    this.configure();
  }

  get quality(): Quality {
    return this.level;
  }

  get qualitySettings(): Readonly<QualitySettings> {
    return this.settings;
  }

  /** Sets the level; `pin` stops the automatic lowering (e.g. a user's choice). */
  setQuality(q: Quality, pin = false): void {
    if (pin) this.pinned = true;
    if (q === this.level) return;
    this.level = q;
    this.settings = QUALITY[q];
    this.monitor.reset();
    this.configure();
    this.onQualityChange?.(q);
  }

  /** Canvas size in CSS pixels. */
  setSize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.composer?.setSize(this.width, this.height);
  }

  /** How dark it is (0..1): bloom strength and threshold, and whether bloom runs at all. */
  setNight(level: number): void {
    this.night = level;
    if (!this.bloom) return;
    const b = bloomParams(level);
    this.bloom.strength = b.strength;
    this.bloom.threshold = b.threshold;
    this.bloom.radius = b.radius;
    // By day only the sun disc would bloom: worth it on high, not on medium.
    this.bloom.enabled = this.settings.bloom && (this.level === "high" || level > 0.05);
  }

  /** One frame interval (ms) of continuous animation, at time `now`; may lower the quality. */
  recordFrameInterval(intervalMs: number, now: number): void {
    if (this.pinned || this.level === "low") return;
    if (this.monitor.add(intervalMs, now, this.level)) this.setQuality(lowerQuality(this.level));
  }

  render(): void {
    const composer = this.composer;
    if (!composer || !this.settings.post) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
      return;
    }
    if (this.gtao?.enabled) {
      const r = aoRadius(this.camera.position.y);
      if (Math.abs(r - this.lastAoRadius) > this.lastAoRadius * 0.05) {
        this.lastAoRadius = r;
        this.gtao.updateGtaoMaterial({ radius: r, thickness: r * 1.5 });
      }
    }
    composer.render();
  }

  dispose(): void {
    this.disposeComposer();
    this.white.dispose();
  }

  // ---------------------------------------------------------------------------------------------

  private configure(): void {
    const s = this.settings;
    const pr = Math.min(s.pixelRatioCap, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    this.renderer.setPixelRatio(pr);
    if (!s.post) {
      this.disposeComposer();
      return;
    }
    const samples = Math.min(s.msaa, this.maxSamples);
    if (!this.composer) this.buildComposer(samples);
    const composer = this.composer as unknown as EffectComposer;
    (this.scenePass as ScenePass).setSamples(samples);
    const gtao = this.gtao as ScaledGTAOPass;
    gtao.enabled = s.ao;
    gtao.scaleFactor = s.aoScale;
    gtao.updateGtaoMaterial({ samples: Math.max(4, s.aoSamples) });
    gtao.updatePdMaterial({ samples: Math.max(2, s.aoDenoiseSamples), rings: 2, radius: 6 });
    (this.bloom as ScaledBloomPass).scaleFactor = s.bloomScale;
    (this.fxaa as FXAAPass).enabled = samples === 0;
    const final = this.final as FinalPass;
    final.material.uniforms.tAO!.value = s.ao ? gtao.gtaoMap : this.white;
    final.material.uniforms.uAO!.value = s.ao ? 1 : 0;
    composer.setPixelRatio(pr);
    composer.setSize(this.width, this.height);
    this.setNight(this.night);
  }

  private buildComposer(samples: number): void {
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    rt.texture.name = "bottleneck3d.post";
    const composer = new EffectComposer(this.renderer, rt);
    const scenePass = new ScenePass(this.scene, this.camera, samples);
    const gtao = new ScaledGTAOPass(this.scene, this.camera, 1, 1, { depthTexture: scenePass.target.depthTexture as THREE.DepthTexture });
    gtao.output = GTAOPass.OUTPUT.Off; // the final pass applies the AO
    gtao.needsSwap = false;
    gtao.updateGtaoMaterial({ radius: 1.5, distanceExponent: 1.2, thickness: 2, distanceFallOff: 1, scale: 1.1, samples: 8 });
    const b = bloomParams(this.night);
    const bloom = new ScaledBloomPass(new THREE.Vector2(256, 256), b.strength, b.radius, b.threshold);
    bloom.source = scenePass.target;
    const final = new FinalPass(scenePass.target.texture, this.white);
    const fxaa = new FXAAPass();
    composer.addPass(scenePass);
    composer.addPass(gtao);
    composer.addPass(bloom);
    composer.addPass(final);
    composer.addPass(fxaa);
    this.composer = composer;
    this.scenePass = scenePass;
    this.gtao = gtao;
    this.bloom = bloom;
    this.final = final;
    this.fxaa = fxaa;
    this.lastAoRadius = -1;
  }

  private disposeComposer(): void {
    if (!this.composer) return;
    for (const p of this.composer.passes) p.dispose();
    this.composer.dispose();
    this.composer = null;
    this.scenePass = null;
    this.gtao = null;
    this.bloom = null;
    this.final = null;
    this.fxaa = null;
  }
}
