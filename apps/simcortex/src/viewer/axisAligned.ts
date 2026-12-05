/**
 * Display-only resampling of an oblique MRI onto an axis-aligned grid in the same
 * world (scanner RAS mm) frame.
 *
 * Why: NiiVue 0.69 draws a world-space ("isSliceMM") 2-D slice of an oblique volume as
 * the tilted voxel plane through the crosshair (sliceMM shader: texPos.z = slice), while
 * a slice in scanner RAS is a world plane: its Crosscut mesh shader cut surfaces with the
 * world plane, so away from the crosshair the two disagreed by distance × tan(obliquity).
 * On an axis-aligned grid the voxel plane is the world plane, so the MRI, the crosshair
 * readout and the surface contours (contours.ts, which cuts NiiVue's own tile plane) are
 * all the same axial, coronal or sagittal plane of scanner space.
 *
 * Only the viewer's preview is resampled. The scientific pipeline, the exported native
 * T1w and every surface keep reading the original file.
 */
export type Dims3 = [number, number, number];

// Two float32 voxel payloads can coexist during resampling and NIfTI serialization;
// the 352-byte NIfTI-1 header is additional so a standard 256×256×256 scan fits.
const PREVIEW_WORK_BYTES = 128 * 1024 * 1024;
export const MAX_PREVIEW_VOXELS = PREVIEW_WORK_BYTES / (2 * Float32Array.BYTES_PER_ELEMENT);
// Bound the longest axis well below NIfTI-1's signed 16-bit limit. The actual
// WebGL context can impose a smaller texture limit, checked before attachment.
export const MAX_PREVIEW_AXIS = 512;

export function previewFits(dims: Dims3): boolean {
  return dims.every(d => Number.isSafeInteger(d) && d > 0 && d <= MAX_PREVIEW_AXIS)
    && dims[0] * dims[1] * dims[2] <= MAX_PREVIEW_VOXELS;
}

export function assertPreviewAffine(affine: ArrayLike<number>): void {
  const stored = Float32Array.from(affine);
  const inverse = invertAffine(stored);
  if (!stored.every(Number.isFinite) || !Float32Array.from(inverse).every(Number.isFinite)
      || [0, 1, 2].some(j => !Number.isFinite(Math.fround(Math.hypot(...column(stored, j)))))) {
    throw new Error("MRI preview geometry exceeds NIfTI-1 precision");
  }
}

/** Obliquity below which the slice/contour mismatch is negligible (< 0.15 mm at 150 mm). */
export const OBLIQUE_TOLERANCE_DEG = 0.05;

function column(a: ArrayLike<number>, j: number): [number, number, number] {
  return [a[j]!, a[4 + j]!, a[8 + j]!];
}

/** Largest angle (degrees) between a voxel axis and its nearest world axis. */
export function obliqueAngleDeg(affine: ArrayLike<number>): number {
  let worst = 0;
  for (let j = 0; j < 3; j++) {
    const c = column(affine, j);
    const norm = Math.hypot(...c);
    if (!(norm > 0)) return 90;
    const cos = Math.min(1, Math.max(...c.map((v) => Math.abs(v))) / norm);
    worst = Math.max(worst, (Math.acos(cos) * 180) / Math.PI);
  }
  return worst;
}

function apply(a: ArrayLike<number>, p: readonly number[]): [number, number, number] {
  return [0, 1, 2].map((r) => a[4 * r]! * p[0]! + a[4 * r + 1]! * p[1]! + a[4 * r + 2]! * p[2]! + a[4 * r + 3]!) as [number, number, number];
}

/** Inverse of a 4×4 row-major affine (last row 0 0 0 1). */
export function invertAffine(a: ArrayLike<number>): Float64Array {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = [a[0]!, a[1]!, a[2]!, a[4]!, a[5]!, a[6]!, a[8]!, a[9]!, a[10]!];
  const det = m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20);
  if (!Number.isFinite(det) || det === 0) throw new Error("MRI affine is not invertible");
  const r = [
    (m11 * m22 - m12 * m21) / det, (m02 * m21 - m01 * m22) / det, (m01 * m12 - m02 * m11) / det,
    (m12 * m20 - m10 * m22) / det, (m00 * m22 - m02 * m20) / det, (m02 * m10 - m00 * m12) / det,
    (m10 * m21 - m11 * m20) / det, (m01 * m20 - m00 * m21) / det, (m00 * m11 - m01 * m10) / det,
  ];
  const t = [a[3]!, a[7]!, a[11]!];
  const out = new Float64Array(16);
  for (let i = 0; i < 3; i++) {
    out[4 * i] = r[3 * i]!;
    out[4 * i + 1] = r[3 * i + 1]!;
    out[4 * i + 2] = r[3 * i + 2]!;
    out[4 * i + 3] = -(r[3 * i]! * t[0]! + r[3 * i + 1]! * t[1]! + r[3 * i + 2]! * t[2]!);
  }
  out[15] = 1;
  return out;
}

function multiply(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) out[4 * i + j]! += a[4 * i + k]! * b[4 * k + j]!;
  return out;
}

/**
 * Axis-aligned RAS grid covering the whole oblique volume. The spacing is the finest
 * source voxel size, coarsened only if the grid would exceed `maxVoxels`.
 */
export function axisAlignedGrid(affine: ArrayLike<number>, dims: Dims3, maxVoxels = 2 * dims[0] * dims[1] * dims[2]): { affine: Float64Array; dims: Dims3 } {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const i of [-0.5, dims[0] - 0.5]) for (const j of [-0.5, dims[1] - 0.5]) for (const k of [-0.5, dims[2] - 0.5]) {
    const p = apply(affine, [i, j, k]);
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a]!, p[a]!);
      hi[a] = Math.max(hi[a]!, p[a]!);
    }
  }
  const extents = hi.map((end, a) => end - lo[a]!);
  const finest = Math.min(...[0, 1, 2].map((j) => Math.hypot(...column(affine, j))));
  if (!(finest > 0) || !Number.isFinite(finest) || extents.some(d => !Number.isFinite(d) || d <= 0)
      || !(maxVoxels >= 1)) throw new Error("Invalid MRI preview geometry");
  const cap = Math.min(maxVoxels, MAX_PREVIEW_VOXELS);
  let spacing = Math.max(finest, ...extents.map(d => d / MAX_PREVIEW_AXIS));
  const size = (s: number) => [0, 1, 2].map((a) => Math.max(1, Math.ceil((hi[a]! - lo[a]!) / s))) as Dims3;
  let out = size(spacing);
  const voxels = (d: Dims3) => d[0] * d[1] * d[2];
  if (voxels(out) > cap) spacing *= Math.cbrt(voxels(out) / cap);
  out = size(spacing);
  // Rounding each axis up can still overshoot the cap slightly.
  while (!previewFits(out) || voxels(out) > cap) {
    spacing *= 1.01;
    out = size(spacing);
  }
  const grid = new Float64Array(16);
  for (let a = 0; a < 3; a++) {
    grid[5 * a] = spacing;
    // Centre the grid on the volume's world bounding box.
    grid[4 * a + 3] = lo[a]! + extents[a]! / 2 - ((out[a]! - 1) * spacing) / 2;
  }
  grid[15] = 1;
  assertPreviewAffine(grid);
  return { affine: grid, dims: out };
}

/**
 * Trilinear resampling of `data` (layout (i * nj + j) * nk + k, as readVolume and
 * writeNifti use) onto `grid`. Points outside the source volume are 0.
 */
export function resampleToGrid(data: ArrayLike<number>, dims: Dims3, affine: ArrayLike<number>, grid: { affine: ArrayLike<number>; dims: Dims3 }): Float32Array {
  const [ni, nj, nk] = dims;
  const [oi, oj, ok] = grid.dims;
  const m = multiply(invertAffine(affine), grid.affine);
  if (!previewFits(grid.dims) || !m.every(Number.isFinite)) throw new Error("Invalid MRI preview grid");
  const out = new Float32Array(oi * oj * ok);
  const at = (i: number, j: number, k: number) => data[(i * nj + j) * nk + k]!;
  let o = 0;
  for (let i = 0; i < oi; i++) {
    for (let j = 0; j < oj; j++) {
      for (let k = 0; k < ok; k++, o++) {
        const x = m[0]! * i + m[1]! * j + m[2]! * k + m[3]!;
        const y = m[4]! * i + m[5]! * j + m[6]! * k + m[7]!;
        const z = m[8]! * i + m[9]! * j + m[10]! * k + m[11]!;
        if (x < -0.5 || y < -0.5 || z < -0.5 || x > ni - 0.5 || y > nj - 0.5 || z > nk - 0.5) continue;
        const xc = Math.min(Math.max(x, 0), ni - 1);
        const yc = Math.min(Math.max(y, 0), nj - 1);
        const zc = Math.min(Math.max(z, 0), nk - 1);
        const x0 = Math.min(Math.floor(xc), ni - 2 < 0 ? 0 : ni - 2);
        const y0 = Math.min(Math.floor(yc), nj - 2 < 0 ? 0 : nj - 2);
        const z0 = Math.min(Math.floor(zc), nk - 2 < 0 ? 0 : nk - 2);
        const x1 = Math.min(x0 + 1, ni - 1);
        const y1 = Math.min(y0 + 1, nj - 1);
        const z1 = Math.min(z0 + 1, nk - 1);
        const fx = xc - x0;
        const fy = yc - y0;
        const fz = zc - z0;
        const c00 = at(x0, y0, z0) * (1 - fx) + at(x1, y0, z0) * fx;
        const c10 = at(x0, y1, z0) * (1 - fx) + at(x1, y1, z0) * fx;
        const c01 = at(x0, y0, z1) * (1 - fx) + at(x1, y0, z1) * fx;
        const c11 = at(x0, y1, z1) * (1 - fx) + at(x1, y1, z1) * fx;
        out[o] = (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
      }
    }
  }
  return out;
}
