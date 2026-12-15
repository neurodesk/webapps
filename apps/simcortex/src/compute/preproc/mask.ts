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
  const HW = H * W;
  const offs = ballOffsets(r).filter(([a, b, c]) => a !== 0 || b !== 0 || c !== 0);
  const nOff = offs.length;
  const oa = new Int32Array(nOff);
  const ob = new Int32Array(nOff);
  const oc = new Int32Array(nOff);
  const lin = new Int32Array(nOff);
  for (let o = 0; o < nOff; o++) {
    const [a, b, c] = offs[o];
    oa[o] = a;
    ob[o] = b;
    oc[o] = c;
    lin[o] = a * HW + b * W + c;
  }
  const out = new Uint8Array(mask.length);
  const iMax = D - r, jMax = H - r, kMax = W - r;
  for (let i = 0; i < D; i++) {
    const inI = i >= r && i < iMax;
    for (let j = 0; j < H; j++) {
      const inIJ = inI && j >= r && j < jMax;
      const row = (i * H + j) * W;
      for (let k = 0; k < W; k++) {
        const p = row + k;
        if (!mask[p]) continue;
        let keep = 1;
        if (inIJ && k >= r && k < kMax) {
          for (let o = 0; o < nOff; o++) {
            if (!mask[p + lin[o]]) {
              keep = 0;
              break;
            }
          }
        } else {
          for (let o = 0; o < nOff; o++) {
            const ii = i + oa[o], jj = j + ob[o], kk = k + oc[o];
            if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue; // outside = foreground
            if (!mask[p + lin[o]]) {
              keep = 0;
              break;
            }
          }
        }
        out[p] = keep;
      }
    }
  }
  return out;
}

/** BinaryDilateImageFilter (dilate value 1, outside = background). */
export function dilateBall(mask: Uint8Array, dims: Dims3, r: number): Uint8Array {
  const [D, H, W] = dims;
  const HW = H * W;
  const offs = ballOffsets(r);
  const nOff = offs.length;
  const oa = new Int32Array(nOff);
  const ob = new Int32Array(nOff);
  const oc = new Int32Array(nOff);
  const lin = new Int32Array(nOff);
  for (let o = 0; o < nOff; o++) {
    const [a, b, c] = offs[o];
    oa[o] = a;
    ob[o] = b;
    oc[o] = c;
    lin[o] = a * HW + b * W + c;
  }
  const out = new Uint8Array(mask.length);
  const iMax = D - r, jMax = H - r, kMax = W - r;
  for (let i = 0; i < D; i++) {
    const inI = i >= r && i < iMax;
    for (let j = 0; j < H; j++) {
      const inIJ = inI && j >= r && j < jMax;
      const row = (i * H + j) * W;
      for (let k = 0; k < W; k++) {
        const p = row + k;
        if (!mask[p]) continue;
        if (inIJ && k >= r && k < kMax) {
          for (let o = 0; o < nOff; o++) out[p + lin[o]] = 1;
        } else {
          for (let o = 0; o < nOff; o++) {
            const ii = i + oa[o], jj = j + ob[o], kk = k + oc[o];
            if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue;
            out[p + lin[o]] = 1;
          }
        }
      }
    }
  }
  return out;
}

/**
 * 6-connected component labeling via two-pass union-find (no N-element DFS stack).
 * Labels voxels whose binary state matches `target` (0 or 1); `root` maps every
 * provisional label to its canonical root, and `sizes[root]` holds the voxel count.
 */
function components6(
  mask: Uint8Array,
  dims: Dims3,
  target: 0 | 1,
): { labels: Int32Array; root: Int32Array; sizes: Int32Array } {
  const [D, H, W] = dims;
  const HW = H * W;
  const N = mask.length;
  const labels = new Int32Array(N);
  let parent = new Int32Array(Math.min(Math.max(65536, W * 4), N + 1));
  let nextLabel = 1;

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (x !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  };

  for (let i = 0; i < D; i++) {
    const hasI = i > 0;
    for (let j = 0; j < H; j++) {
      const hasJ = j > 0;
      const row = (i * H + j) * W;
      let prevK = 0;
      for (let k = 0; k < W; k++) {
        const p = row + k;
        if ((mask[p] ? 1 : 0) !== target) {
          prevK = 0;
          continue;
        }
        const lI = hasI ? labels[p - HW] : 0;
        const lJ = hasJ ? labels[p - W] : 0;
        const lK = prevK;
        if (lI === 0 && lJ === 0 && lK === 0) {
          if (nextLabel >= parent.length) {
            const grown = new Int32Array(Math.min(N + 1, parent.length * 2));
            grown.set(parent);
            parent = grown;
          }
          const l = nextLabel++;
          parent[l] = l;
          labels[p] = l;
          prevK = l;
        } else if (lK !== 0 && (lI === 0 || lI === lK) && (lJ === 0 || lJ === lK)) {
          labels[p] = lK;
        } else {
          let r = 0;
          let rI = 0, rJ = 0, rK = 0;
          if (lI !== 0) {
            rI = find(lI);
            r = rI;
          }
          if (lJ !== 0) {
            rJ = find(lJ);
            if (r === 0 || rJ < r) r = rJ;
          }
          if (lK !== 0) {
            rK = find(lK);
            if (r === 0 || rK < r) r = rK;
          }
          if (rI !== 0 && rI !== r) parent[rI] = r;
          if (rJ !== 0 && rJ !== r) parent[rJ] = r;
          if (rK !== 0 && rK !== r) parent[rK] = r;
          labels[p] = r;
          prevK = r;
        }
      }
    }
  }

  // Because every union attaches the larger root to the smaller root (parent[l] <= l),
  // one forward pass flattens every provisional label directly to its canonical root.
  const root = parent.subarray(0, nextLabel);
  for (let l = 1; l < nextLabel; l++) root[l] = root[root[l]];
  const sizes = new Int32Array(nextLabel);
  for (let p = 0; p < N; p++) {
    const l = labels[p];
    if (l !== 0) sizes[root[l]]++;
  }
  return { labels, root, sizes };
}

/** iMath GetLargestComponent (min size 50): keep every 6-component of maximal size. */
export function getLargestComponent(mask: Uint8Array, dims: Dims3, minSize = 50): Uint8Array {
  const { labels, root, sizes } = components6(mask, dims, 1);
  let max = 0;
  for (let l = 1; l < sizes.length; l++) if (sizes[l] >= minSize && sizes[l] > max) max = sizes[l];
  const out = new Uint8Array(mask.length);
  for (let p = 0; p < out.length; p++) {
    const l = labels[p];
    const s = l !== 0 ? sizes[root[l]] : 0;
    const kept = s >= minSize ? s : 0;
    out[p] = kept >= max ? 1 : 0; // ANTs: all zero sizes ≥ 0 when nothing survives → everything becomes 1
  }
  return out;
}

/** iMath FillHoles (hole parameter 2): fill all background 6-components except the largest. */
export function fillHoles(mask: Uint8Array, dims: Dims3): Uint8Array {
  const { labels, root, sizes } = components6(mask, dims, 0);
  let maxSize = 0;
  let largest = 0;
  let tieCount = 0;
  for (let l = 1; l < sizes.length; l++) {
    const s = sizes[l];
    if (s > maxSize) {
      maxSize = s;
      largest = l;
      tieCount = 1;
    } else if (s > 0 && s === maxSize) {
      tieCount++;
    }
  }
  if (tieCount > 1) {
    // Preserve ITK raster order (i fastest, then j, then k) on exact size ties.
    const [D, H, W] = dims;
    outer: for (let k = 0; k < W; k++) {
      for (let j = 0; j < H; j++) {
        for (let i = 0; i < D; i++) {
          const l = labels[(i * H + j) * W + k];
          if (l !== 0 && sizes[root[l]] === maxSize) {
            largest = root[l];
            break outer;
          }
        }
      }
    }
  }
  const out = new Uint8Array(mask.length);
  for (let p = 0; p < out.length; p++) {
    const l = labels[p];
    out[p] = mask[p] || (l !== 0 && root[l] !== largest) ? 1 : 0;
  }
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
