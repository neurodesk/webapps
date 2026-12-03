/**
 * `ants.get_mask(image)` (ANTsPy 0.6.1, cleanup = 2) with the ITK semantics of
 * the iMath operations it calls:
 *   threshold [mean, max] → ME 2 → GetLargestComponent → MD 2 → FillHoles.
 * Volumes are C-ordered (i, j, k); connectivity labels follow ITK raster order
 * (i fastest), which only matters for ties.
 */
import type { Dims3 } from "../geometry/volume";

/** ITK FlatStructuringElement::Ball(radius) offsets: |d|² ≤ (r + ½)². */
export function ballOffsets(r: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  const lim = (r + 0.5) * (r + 0.5);
  for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) for (let c = -r; c <= r; c++) if (a * a + b * b + c * c <= lim) out.push([a, b, c]);
  return out;
}

/** BinaryErodeImageFilter (erode value 1, BoundaryToForeground = true). */
export function erodeBall(mask: Uint8Array, dims: Dims3, r: number): Uint8Array {
  const [D, H, W] = dims;
  const offs = ballOffsets(r);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < D; i++)
    for (let j = 0; j < H; j++)
      for (let k = 0; k < W; k++) {
        const p = (i * H + j) * W + k;
        if (!mask[p]) continue;
        let keep = 1;
        for (const [a, b, c] of offs) {
          const ii = i + a, jj = j + b, kk = k + c;
          if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue; // outside = foreground
          if (!mask[(ii * H + jj) * W + kk]) {
            keep = 0;
            break;
          }
        }
        out[p] = keep;
      }
  return out;
}

/** BinaryDilateImageFilter (dilate value 1, outside = background). */
export function dilateBall(mask: Uint8Array, dims: Dims3, r: number): Uint8Array {
  const [D, H, W] = dims;
  const offs = ballOffsets(r);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < D; i++)
    for (let j = 0; j < H; j++)
      for (let k = 0; k < W; k++) {
        const p = (i * H + j) * W + k;
        if (!mask[p]) continue;
        for (const [a, b, c] of offs) {
          const ii = i + a, jj = j + b, kk = k + c;
          if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue;
          out[(ii * H + jj) * W + kk] = 1;
        }
      }
  return out;
}

/** 6-connected component sizes; returns labels (0 = background) and sizes[label]. */
function components6(mask: Uint8Array, dims: Dims3): { labels: Int32Array; sizes: number[] } {
  const [D, H, W] = dims;
  const labels = new Int32Array(mask.length);
  const sizes = [0];
  const stack = new Int32Array(mask.length);
  // ITK raster order: i (fastest), then j, then k
  for (let k = 0; k < W; k++)
    for (let j = 0; j < H; j++)
      for (let i = 0; i < D; i++) {
        const p = (i * H + j) * W + k;
        if (!mask[p] || labels[p]) continue;
        const l = sizes.length;
        sizes.push(0);
        let top = 0;
        stack[top++] = p;
        labels[p] = l;
        while (top) {
          const q = stack[--top];
          sizes[l]++;
          const qi = Math.floor(q / (H * W)), qj = Math.floor(q / W) % H, qk = q % W;
          const nb = [qi > 0 ? q - H * W : -1, qi < D - 1 ? q + H * W : -1, qj > 0 ? q - W : -1, qj < H - 1 ? q + W : -1, qk > 0 ? q - 1 : -1, qk < W - 1 ? q + 1 : -1];
          for (const n of nb) {
            if (n >= 0 && mask[n] && !labels[n]) {
              labels[n] = l;
              stack[top++] = n;
            }
          }
        }
      }
  return { labels, sizes };
}

/** iMath GetLargestComponent (min size 50): keep every 6-component of maximal size. */
export function getLargestComponent(mask: Uint8Array, dims: Dims3, minSize = 50): Uint8Array {
  const { labels, sizes } = components6(mask, dims);
  let max = 0;
  for (let l = 1; l < sizes.length; l++) if (sizes[l] >= minSize) max = Math.max(max, sizes[l]);
  const out = new Uint8Array(mask.length);
  for (let p = 0; p < out.length; p++) {
    const s = labels[p] && sizes[labels[p]] >= minSize ? sizes[labels[p]] : 0;
    out[p] = s >= max ? 1 : 0; // ANTs: all zero sizes ≥ 0 when nothing survives → everything becomes 1
  }
  return out;
}

/** iMath FillHoles (hole parameter 2): fill all background 6-components except the largest. */
export function fillHoles(mask: Uint8Array, dims: Dims3): Uint8Array {
  const bg = mask.map((v) => (v ? 0 : 1));
  const { labels, sizes } = components6(bg, dims);
  let largest = 0;
  for (let l = 1; l < sizes.length; l++) if (sizes[l] > (largest ? sizes[largest] : -1)) largest = l;
  const out = new Uint8Array(mask.length);
  for (let p = 0; p < out.length; p++) out[p] = mask[p] || (labels[p] && labels[p] !== largest) ? 1 : 0;
  return out;
}

function thresholdBetween(img: Float32Array, lo: number, hi: number): Uint8Array {
  const out = new Uint8Array(img.length);
  for (let p = 0; p < img.length; p++) out[p] = img[p] >= lo && img[p] <= hi ? 1 : 0;
  return out;
}

/** ants.get_mask(image) with default thresholds (image mean, max) and cleanup 2. */
export function getMask(img: Float32Array, dims: Dims3, cleanup = 2): Uint8Array {
  let sum = 0;
  let max = -Infinity;
  for (let p = 0; p < img.length; p++) {
    sum += img[p];
    if (img[p] > max) max = img[p];
  }
  const lo = Math.fround(sum / img.length);
  const hi = max;
  const same = (m: Uint8Array) => m.every((v) => v === m[0]);
  let m = thresholdBetween(img, lo, hi);
  if (cleanup > 0) {
    m = fillHoles(dilateBall(getLargestComponent(erodeBall(m, dims, cleanup), dims), dims, cleanup), dims);
    while (same(m) && cleanup > 0) {
      cleanup--;
      m = thresholdBetween(img, lo, hi);
      if (cleanup > 0) m = fillHoles(dilateBall(erodeBall(m, dims, cleanup), dims, cleanup), dims);
    }
  }
  return m;
}
