/**
 * Pure helpers between pipeline stages, following the reference exactly:
 *   - seg: robust_normalize + replicate pad to ×16 at the far end, crop after argmax
 *     (simcortex/seg/data/dataloader.py);
 *   - deform: normalize_mri_mean_std, centre crop/pad to 184×224×184 (MRI replicate,
 *     probability zeros), IJK vertices with the shift (simcortex/deform/data/dataloader.py);
 *   - surface transforms: ANTs LPS affine → RAS (mri_to_mni_inference.py).
 * Volumes are C-ordered (i, j, k).
 */
import type { Dims3 } from "../geometry/volume";
import type { ItkGeometry, Mat4 } from "../io/volume";

const f32 = Math.fround;

/** k-th smallest (0-based) of a copy, quickselect. */
function select(a: Float32Array, k: number): number {
  let lo = 0, hi = a.length - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}

/** numpy.percentile (linear interpolation). */
export function percentile(values: Float32Array, q: number): number {
  const n = values.length;
  const pos = (q / 100) * (n - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  const copy = values.slice();
  const a = select(copy, lo);
  if (hi === lo) return a;
  const b = select(copy, hi);
  return a + (b - a) * (pos - lo);
}

/** robust_normalize: clip to the foreground 99th percentile and scale to [0, 1]. */
export function robustNormalize(vol: Float32Array): Float32Array {
  const v = vol.map((x) => (Number.isFinite(x) ? x : 0));
  let n = 0;
  for (const x of v) if (x > 0) n++;
  if (n === 0) return v;
  const pos = new Float32Array(n);
  n = 0;
  for (const x of v) if (x > 0) pos[n++] = x;
  const p99 = f32(percentile(pos, 99));
  if (!(p99 > 0)) return v;
  for (let i = 0; i < v.length; i++) v[i] = f32(Math.min(Math.max(v[i], 0), p99) / p99);
  return v;
}

/** Pad at the far end of each axis to a multiple of `mult`, replicating the edge. */
export function padReplicateEnd(vol: Float32Array, dims: Dims3, mult: number): { data: Float32Array; dims: Dims3 } {
  const P = dims.map((n) => Math.ceil(n / mult) * mult) as Dims3;
  const out = new Float32Array(P[0] * P[1] * P[2]);
  for (let i = 0; i < P[0]; i++)
    for (let j = 0; j < P[1]; j++)
      for (let k = 0; k < P[2]; k++) {
        const si = Math.min(i, dims[0] - 1), sj = Math.min(j, dims[1] - 1), sk = Math.min(k, dims[2] - 1);
        out[(i * P[1] + j) * P[2] + k] = vol[(si * dims[1] + sj) * dims[2] + sk];
      }
  return { data: out, dims: P };
}

export function cropStart<T extends Uint8Array | Float32Array>(vol: T, dims: Dims3, to: Dims3): T {
  const out = new (vol.constructor as { new (n: number): T })(to[0] * to[1] * to[2]);
  for (let i = 0; i < to[0]; i++)
    for (let j = 0; j < to[1]; j++)
      for (let k = 0; k < to[2]; k++) out[(i * to[1] + j) * to[2] + k] = vol[(i * dims[1] + j) * dims[2] + k];
  return out;
}

/** normalize_mri_mean_std: z-score over nonzero voxels (whole volume if fewer than 100). */
export function normalizeMeanStd(vol: Float32Array): Float32Array {
  let n = 0;
  for (const x of vol) if (x !== 0) n++;
  const useAll = n < 100;
  let s = 0, c = 0;
  for (const x of vol) if (useAll || x !== 0) (s += x), c++;
  const m = s / c;
  let q = 0;
  for (const x of vol) if (useAll || x !== 0) q += (x - m) * (x - m);
  const sd = Math.max(Math.sqrt(q / c), 1e-6);
  const mf = f32(m), sf = f32(sd);
  return vol.map((x) => f32(f32(x - mf) / sf));
}

/** make_center_crop_pad_slices per axis → crop start, pad before. */
export function centreCropPad(src: Dims3, tgt: Dims3): { cropBefore: Dims3; padBefore: Dims3 } {
  const cb: number[] = [], pb: number[] = [];
  for (let d = 0; d < 3; d++) {
    if (src[d] >= tgt[d]) {
      cb.push(Math.floor((src[d] - tgt[d]) / 2));
      pb.push(0);
    } else {
      cb.push(0);
      pb.push(Math.floor((tgt[d] - src[d]) / 2));
    }
  }
  return { cropBefore: cb as Dims3, padBefore: pb as Dims3 };
}

/** Centre crop/pad to `tgt`: replicate padding (MRI) or zeros (probability). */
export function toShape(vol: Float32Array, src: Dims3, tgt: Dims3, mode: "replicate" | "zeros"): Float32Array {
  const { cropBefore, padBefore } = centreCropPad(src, tgt);
  const out = new Float32Array(tgt[0] * tgt[1] * tgt[2]);
  const kept = src.map((n, d) => Math.min(n - cropBefore[d], tgt[d] - padBefore[d])) as Dims3;
  for (let i = 0; i < tgt[0]; i++)
    for (let j = 0; j < tgt[1]; j++)
      for (let k = 0; k < tgt[2]; k++) {
        const idx = [i, j, k].map((t, d) => t - padBefore[d]);
        const inside = idx.every((t, d) => t >= 0 && t < kept[d]);
        if (!inside && mode === "zeros") continue;
        const [a, b, c] = idx.map((t, d) => Math.min(Math.max(t, 0), kept[d] - 1) + cropBefore[d]);
        out[(i * tgt[1] + j) * tgt[2] + k] = vol[(a * src[1] + b) * src[2] + c];
      }
  return out;
}

// ---------------------------------------------------------------- transforms

export function mat4Mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const o = new Float64Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) o[4 * r + c] += a[4 * r + k] * b[4 * k + c];
  return o;
}

export function mat4Inv(m: ArrayLike<number>): Float64Array {
  const a = Array.from({ length: 4 }, (_, r) => [...Array.from({ length: 4 }, (_, c) => m[4 * r + c]), ...[0, 1, 2, 3].map((c) => (c === r ? 1 : 0))]);
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    if (d === 0) throw new Error("singular matrix");
    for (let k = 0; k < 8; k++) a[c][k] /= d;
    for (let r = 0; r < 4; r++) if (r !== c) {
      const f = a[r][c];
      for (let k = 0; k < 8; k++) a[r][k] -= f * a[c][k];
    }
  }
  const o = new Float64Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[4 * r + c] = a[r][4 + c];
  return o;
}

const LPS = new Float64Array([-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** ants_lps_matrix_to_ras_matrix: L · M · L with L = diag(−1, −1, 1, 1). */
export function lpsToRas(m: ArrayLike<number>): Float64Array {
  return mat4Mul(mat4Mul(LPS, m), LPS);
}

/** Voxel → RAS affine of an ITK geometry (what ITK writes as the NIfTI sform). */
export function rasAffineOf(g: ItkGeometry): Mat4 {
  const A = new Float64Array(16);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) A[4 * r + c] = g.direction[3 * r + c] * g.spacing[c] * (r < 2 ? -1 : 1);
  A[3] = -g.origin[0];
  A[7] = -g.origin[1];
  A[11] = g.origin[2];
  A[15] = 1;
  return A;
}

export function applyMat4(m: ArrayLike<number>, v: Float64Array | Float32Array): Float64Array {
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    const x = v[i], y = v[i + 1], z = v[i + 2];
    for (let r = 0; r < 3; r++) out[i + r] = m[4 * r] * x + m[4 * r + 1] * y + m[4 * r + 2] * z + m[4 * r + 3];
  }
  return out;
}

/**
 * world_to_voxel as the deformation dataloader computes it: float32 vertices
 * (read from PLY) through the float32 inverse affine, plus the crop/pad shift.
 */
export function worldToShiftedVoxel(verts: Float64Array, affine: Mat4, shift: Dims3): Float32Array {
  const A32 = Float64Array.from(affine, f32);
  const inv = mat4Inv(A32).map(f32);
  const out = new Float32Array(verts.length);
  for (let i = 0; i < verts.length; i += 3) {
    const x = f32(verts[i]), y = f32(verts[i + 1]), z = f32(verts[i + 2]);
    for (let r = 0; r < 3; r++) out[i + r] = f32(f32(inv[4 * r] * x + inv[4 * r + 1] * y + inv[4 * r + 2] * z + inv[4 * r + 3]) + shift[r]);
  }
  return out;
}

/** voxel_to_world after removing the shift (float32, as the reference exports). */
export function shiftedVoxelToWorld(vox: Float32Array, affine: Mat4, shift: Dims3): Float32Array {
  const A = Float64Array.from(affine, f32);
  const out = new Float32Array(vox.length);
  for (let i = 0; i < vox.length; i += 3) {
    const x = f32(vox[i] - shift[0]), y = f32(vox[i + 1] - shift[1]), z = f32(vox[i + 2] - shift[2]);
    for (let r = 0; r < 3; r++) out[i + r] = f32(A[4 * r] * x + A[4 * r + 1] * y + A[4 * r + 2] * z + A[4 * r + 3]);
  }
  return out;
}
