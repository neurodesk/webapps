/**
 * Topology correction (Bazin et al., MICCAI 2005 / CMPB 2007) as
 * re-implemented in SimCortex (simcortex/utils/tca.py, `topology().apply`,
 * i.e. tca_mask_fill + tca_fill): fast-marching fill from the mask border in
 * decreasing level-set order, accepting only non-critical points.
 *
 * Numerics follow the Numba original exactly: every scalar there is float32
 * (`np.array(c, dtype=float32).item()` stays float32 under Numba), so level
 * arithmetic and the final fills round to float32. One consequence is kept on
 * purpose: unprocessed voxels inside the mask end at
 * fround(1e11 + fround(mainval − 1e11)), which is 0 for |mainval| < 4096,
 * rather than at mainval.
 */
import { isNonCritical } from "./simplePoint";
import { binaryDilation, type Dims3 } from "./volume";

const f32 = Math.fround;
const MIN_DISTANCE = f32(1e-5);
const UNKNOWN = f32(1e11);
const MAINVAL0 = f32(1e15);

/** Min-heap keyed by (priority, linear index), matching heapq on (prio, (x, y, z)) tuples. */
class Heap {
  private p = new Float64Array(1024);
  private i = new Int32Array(1024);
  size = 0;

  private less(a: number, b: number): boolean {
    return this.p[a] < this.p[b] || (this.p[a] === this.p[b] && this.i[a] < this.i[b]);
  }

  private swap(a: number, b: number): void {
    const tp = this.p[a];
    this.p[a] = this.p[b];
    this.p[b] = tp;
    const ti = this.i[a];
    this.i[a] = this.i[b];
    this.i[b] = ti;
  }

  push(prio: number, idx: number): void {
    if (this.size === this.p.length) {
      const p = new Float64Array(this.size * 2);
      p.set(this.p);
      this.p = p;
      const i = new Int32Array(this.size * 2);
      i.set(this.i);
      this.i = i;
    }
    let c = this.size++;
    this.p[c] = prio;
    this.i[c] = idx;
    while (c > 0) {
      const par = (c - 1) >> 1;
      if (!this.less(c, par)) break;
      this.swap(c, par);
      c = par;
    }
  }

  /** Pop the minimum; returns its index and sets `lastPrio`. */
  lastPrio = 0;
  pop(): number {
    const idx = this.i[0];
    this.lastPrio = this.p[0];
    const n = --this.size;
    if (n > 0) {
      this.p[0] = this.p[n];
      this.i[0] = this.i[n];
      let c = 0;
      for (;;) {
        const l = 2 * c + 1;
        if (l >= n) break;
        const r = l + 1;
        const m = r < n && this.less(r, l) ? r : l;
        if (!this.less(m, c)) break;
        this.swap(m, c);
        c = m;
      }
    }
    return idx;
  }
}

/** tca_mask_fill: interior (2-voxel margin) below threshold, dilated (26); seeds = dilation ring. */
export function tcaMask(levelset: Float32Array, dims: Dims3, threshold: number): { mask: Uint8Array; seeds: Int32Array } {
  const [D, H, W] = dims;
  const thr = f32(threshold);
  const init = new Uint8Array(levelset.length);
  for (let z = 2; z < D - 2; z++)
    for (let y = 2; y < H - 2; y++)
      for (let x = 2; x < W - 2; x++) {
        const i = (z * H + y) * W + x;
        if (levelset[i] <= thr) init[i] = 1;
      }
  const mask = binaryDilation(init, dims, 26);
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] && !init[i]) n++;
  const seeds = new Int32Array(n);
  n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] && !init[i]) seeds[n++] = i;
  return { mask, seeds };
}

/** SimCortex `topology().apply(levelset, threshold)`. Returns a new float32 volume. */
export function topologyCorrect(levelset: Float32Array, dims: Dims3, threshold: number): Float32Array {
  const [D, H, W] = dims;
  const HW = H * W;
  const { mask, seeds } = tcaMask(levelset, dims, threshold);
  const n = levelset.length;
  const corrected = new Float32Array(n).fill(UNKNOWN);
  const processed = new Uint8Array(n);
  const inheap = new Uint8Array(n);
  let mainval = MAINVAL0;
  let maskval = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = mask[i] ? levelset[i] : 0;
    if (v > maskval) maskval = v;
  }
  const C6 = [-HW, HW, -W, W, -1, 1];
  const heap = new Heap();
  for (let s = 0; s < seeds.length; s++) {
    const i = seeds[s];
    processed[i] = 1;
    corrected[i] = levelset[i];
    if (corrected[i] < mainval) mainval = corrected[i];
    for (const o of C6) {
      const j = i + o;
      if (mask[j] && !processed[j]) {
        heap.push(-levelset[j], j);
        inheap[j] = 1;
      }
    }
  }
  while (heap.size > 0) {
    const i = heap.pop();
    const val = -heap.lastPrio;
    inheap[i] = 0;
    if (processed[i]) continue;
    // 26-neighbourhood key of the processed set (centre excluded)
    let key = 0;
    let bit = 0;
    for (let dz = -1; dz <= 1; dz++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          if (dz === 0 && dy === 0 && dx === 0) continue;
          if (processed[i + dz * HW + dy * W + dx]) key |= 1 << bit;
          bit++;
        }
    if (!isNonCritical(key)) continue;
    corrected[i] = val;
    processed[i] = 1;
    mainval = val;
    for (const o of C6) {
      const j = i + o;
      if (mask[j] && !processed[j] && !inheap[j]) {
        // prio = -min(levelset, val - minDistance), all float32
        heap.push(-Math.min(levelset[j], f32(val - MIN_DISTANCE)), j);
        inheap[j] = 1;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    let c = corrected[i];
    c = f32(c + f32(mainval - c) * (1 - processed[i]));
    c = f32(c + f32(maskval - c) * (1 - mask[i]));
    corrected[i] = c;
  }
  void D;
  return corrected;
}
