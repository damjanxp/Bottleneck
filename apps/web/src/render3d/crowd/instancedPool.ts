/**
 * An InstancedMesh that grows (by doubling) when more instances are needed, with optional
 * per-instance colour and extra per-instance float attributes. The caller writes straight into the
 * typed arrays and then calls commit(count), which uploads only the used part.
 *
 * Optionally a second, coarser geometry (level of detail): both share the same instance
 * attributes, and `setLowDetail` swaps which one is drawn.
 */

import * as THREE from "three";

export interface PoolOptions {
  name: string;
  geometry: THREE.BufferGeometry;
  /** A coarser geometry with the same vertex attributes (drawn when `setLowDetail(true)`). */
  lowGeometry?: THREE.BufferGeometry;
  material: THREE.Material;
  depthMaterial?: THREE.Material;
  color?: boolean;
  /** Extra per-instance attributes: name → item size. */
  attributes?: Readonly<Record<string, number>>;
  castShadow?: boolean;
  receiveShadow?: boolean;
  renderOrder?: number;
}

export class InstancedPool {
  mesh: THREE.InstancedMesh;
  capacity = 0;
  /** instanceMatrix.array (16 floats per instance). */
  matrices: Float32Array = new Float32Array(0);
  /** instanceColor.array (3 floats per instance), empty without colour. */
  colors: Float32Array = new Float32Array(0);
  readonly extra = new Map<string, THREE.InstancedBufferAttribute>();
  private readonly group: THREE.Group;
  private readonly opts: PoolOptions;
  private high!: THREE.BufferGeometry;
  private low: THREE.BufferGeometry | null = null;
  private lowDetail = false;

  constructor(group: THREE.Group, opts: PoolOptions, initialCapacity = 64) {
    this.group = group;
    this.opts = opts;
    this.mesh = this.create(Math.max(1, initialCapacity));
  }

  /** Makes room for `n` instances (recreates the mesh when it grows; contents are not kept). */
  ensure(n: number): void {
    if (n <= this.capacity) return;
    let cap = this.capacity;
    while (cap < n) cap *= 2;
    this.release();
    this.mesh = this.create(cap);
  }

  /** Draw the coarse geometry (when there is one). */
  setLowDetail(low: boolean): void {
    this.lowDetail = low;
    this.mesh.geometry = low && this.low ? this.low : this.high;
  }

  /** The array of an extra attribute. */
  array(name: string): Float32Array {
    const a = this.extra.get(name);
    if (!a) throw new Error(`no instance attribute ${name}`);
    return a.array as Float32Array;
  }

  /** Draw `count` instances and upload what was written. */
  commit(count: number): void {
    const m = this.mesh;
    m.count = count;
    if (count === 0) return;
    mark(m.instanceMatrix, count);
    if (m.instanceColor) mark(m.instanceColor, count);
    for (const a of this.extra.values()) mark(a, count);
  }

  dispose(): void {
    this.release();
  }

  private release(): void {
    this.group.remove(this.mesh);
    this.high.dispose();
    this.low?.dispose();
    this.mesh.dispose();
  }

  private create(cap: number): THREE.InstancedMesh {
    const o = this.opts;
    this.high = o.geometry.clone();
    this.low = o.lowGeometry ? o.lowGeometry.clone() : null;
    this.extra.clear();
    for (const [name, size] of Object.entries(o.attributes ?? {})) {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      this.high.setAttribute(name, a);
      this.low?.setAttribute(name, a);
      this.extra.set(name, a);
    }
    const mesh = new THREE.InstancedMesh(this.lowDetail && this.low ? this.low : this.high, o.material, cap);
    mesh.name = o.name;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (o.color) {
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    if (o.depthMaterial) mesh.customDepthMaterial = o.depthMaterial;
    mesh.castShadow = o.castShadow ?? false;
    mesh.receiveShadow = o.receiveShadow ?? false;
    mesh.renderOrder = o.renderOrder ?? 0;
    // Instances spread over the whole venue; the geometry's own bounds would cull them wrongly.
    mesh.frustumCulled = false;
    mesh.count = 0;
    this.group.add(mesh);
    this.capacity = cap;
    this.matrices = mesh.instanceMatrix.array as Float32Array;
    this.colors = mesh.instanceColor ? (mesh.instanceColor.array as Float32Array) : new Float32Array(0);
    return mesh;
  }
}

function mark(a: THREE.BufferAttribute, count: number): void {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count * a.itemSize);
  a.needsUpdate = true;
}
