/**
 * Voxel primitives with SciPy / scikit-image semantics. Volumes are flat,
 * C-ordered [D][H][W] (NumPy order), index (d·H + h)·W + w.
 */

export type Dims3 = [number, number, number];

/** Neighbour offsets of a 3×3×3 structuring element: 6 (faces), 18 (+edges) or 26 (+corners). */
export function offsets(conn: 6 | 18 | 26): Dims3[] {
  const out: Dims3[] = [];
  for (let dz = -1; dz <= 1; dz++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const n = Math.abs(dz) + Math.abs(dy) + Math.abs(dx);
        if (n === 0) continue;
        if (conn === 6 && n > 1) continue;
        if (conn === 18 && n > 2) continue;
        out.push([dz, dy, dx]);
      }
  return out;
}

/** scipy.ndimage.binary_dilation (border value 0), structure = centre + `conn` neighbours. */
export function binaryDilation(mask: Uint8Array, dims: Dims3, conn: 6 | 18 | 26, iterations = 1): Uint8Array {
  const [D, H, W] = dims;
  const offs = offsets(conn);
  let cur = mask;
  for (let it = 0; it < iterations; it++) {
    const out = new Uint8Array(cur.length);
    for (let z = 0; z < D; z++)
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const i = (z * H + y) * W + x;
          if (cur[i]) {
            out[i] = 1;
            continue;
          }
          for (const [dz, dy, dx] of offs) {
            const zz = z + dz, yy = y + dy, xx = x + dx;
            if (zz < 0 || zz >= D || yy < 0 || yy >= H || xx < 0 || xx >= W) continue;
            if (cur[(zz * H + yy) * W + xx]) {
              out[i] = 1;
              break;
            }
          }
        }
    cur = out;
  }
  return cur === mask ? mask.slice() : cur;
}

/** scipy.ndimage.binary_erosion (border value 0): a voxel stays only if its whole neighbourhood is set. */
export function binaryErosion(mask: Uint8Array, dims: Dims3, conn: 6 | 18 | 26, iterations = 1): Uint8Array {
  const [D, H, W] = dims;
  const offs = offsets(conn);
  let cur = mask;
  for (let it = 0; it < iterations; it++) {
    const out = new Uint8Array(cur.length);
    for (let z = 0; z < D; z++)
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const i = (z * H + y) * W + x;
          if (!cur[i]) continue;
          let keep = 1;
          for (const [dz, dy, dx] of offs) {
            const zz = z + dz, yy = y + dy, xx = x + dx;
            if (zz < 0 || zz >= D || yy < 0 || yy >= H || xx < 0 || xx >= W || !cur[(zz * H + yy) * W + xx]) {
              keep = 0;
              break;
            }
          }
          out[i] = keep;
        }
    cur = out;
  }
  return cur === mask ? mask.slice() : cur;
}

/**
 * Connected-component labelling of nonzero voxels (skimage.measure.label):
 * labels 1..n numbered in raster order of each component's first voxel.
 */
export function labelComponents(mask: Uint8Array, dims: Dims3, conn: 6 | 18 | 26): { labels: Int32Array; count: number } {
  const [D, H, W] = dims;
  const n = mask.length;
  const parent = new Int32Array(n).fill(-1);
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  // Only already-visited (raster-earlier) neighbours are needed for a union-find pass.
  const back = offsets(conn).filter(([dz, dy, dx]) => dz < 0 || (dz === 0 && (dy < 0 || (dy === 0 && dx < 0))));
  for (let z = 0; z < D; z++)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (z * H + y) * W + x;
        if (!mask[i]) continue;
        parent[i] = i;
        for (const [dz, dy, dx] of back) {
          const zz = z + dz, yy = y + dy, xx = x + dx;
          if (zz < 0 || yy < 0 || yy >= H || xx < 0 || xx >= W) continue;
          const j = (zz * H + yy) * W + xx;
          if (!mask[j]) continue;
          const a = find(i), b = find(j);
          if (a !== b) {
            // keep the raster-earliest root so that labels follow first appearance
            if (a < b) parent[b] = a;
            else parent[a] = b;
          }
        }
      }
  const labels = new Int32Array(n);
  const map = new Int32Array(n).fill(0);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    const r = find(i);
    if (!map[r]) map[r] = ++count;
    labels[i] = map[r];
  }
  return { labels, count };
}

/** Keep only the largest component (ties → lowest label, as np.argmax). */
export function largestComponent(mask: Uint8Array, dims: Dims3, conn: 6 | 18 | 26): Uint8Array {
  const { labels, count } = labelComponents(mask, dims, conn);
  if (count === 0) throw new Error("No connected components found");
  const vol = new Float64Array(count + 1);
  for (let i = 0; i < labels.length; i++) vol[labels[i]]++;
  let best = 1;
  for (let l = 2; l <= count; l++) if (vol[l] > vol[best]) best = l;
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < labels.length; i++) out[i] = labels[i] === best ? 1 : 0;
  return out;
}

/** 1-D squared distance transform (Felzenszwalb & Huttenlocher), in place over a strided line. */
function edt1d(f: Float64Array, n: number, v: Int32Array, zb: Float64Array, out: Float64Array): void {
  let k = 0;
  v[0] = 0;
  zb[0] = -Infinity;
  zb[1] = Infinity;
  for (let q = 1; q < n; q++) {
    if (f[q] === Infinity) continue;
    if (f[v[k]] === Infinity) {
      v[k] = q;
      continue;
    }
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= zb[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    zb[k] = s;
    zb[k + 1] = Infinity;
  }
  if (f[v[0]] === Infinity) {
    for (let q = 0; q < n; q++) out[q] = Infinity;
    return;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (zb[k + 1] < q) k++;
    const d = q - v[k];
    out[q] = d * d + f[v[k]];
  }
}

/**
 * Exact Euclidean distance of each nonzero voxel to the nearest zero voxel
 * (scipy.ndimage.distance_transform_edt, unit sampling), float64.
 */
export function edt(mask: Uint8Array, dims: Dims3): Float64Array {
  const [D, H, W] = dims;
  const g = new Float64Array(mask.length);
  for (let i = 0; i < mask.length; i++) g[i] = mask[i] ? Infinity : 0;
  const m = Math.max(D, H, W);
  const f = new Float64Array(m), o = new Float64Array(m), zb = new Float64Array(m + 1);
  const v = new Int32Array(m);
  const pass = (n: number, count: number, base: (j: number) => number, stride: number) => {
    for (let j = 0; j < count; j++) {
      const b = base(j);
      for (let q = 0; q < n; q++) f[q] = g[b + q * stride];
      edt1d(f, n, v, zb, o);
      for (let q = 0; q < n; q++) g[b + q * stride] = o[q];
    }
  };
  pass(W, D * H, (j) => j * W, 1);
  pass(H, D * W, (j) => Math.floor(j / W) * H * W + (j % W), W);
  pass(D, H * W, (j) => j, H * W);
  for (let i = 0; i < g.length; i++) g[i] = Math.sqrt(g[i]);
  return g;
}

/** Gaussian weights of scipy.ndimage._gaussian_kernel1d (order 0). */
export function scipyGaussianWeights(sigma: number, truncate = 4.0): Float64Array {
  const r = Math.trunc(truncate * sigma + 0.5);
  const s2 = sigma * sigma;
  const w = new Float64Array(2 * r + 1);
  let sum = 0;
  for (let i = 0; i < w.length; i++) {
    const x = i - r;
    w[i] = Math.exp((-0.5 / s2) * (x * x));
  }
  for (let i = 0; i < w.length; i++) sum += w[i];
  for (let i = 0; i < w.length; i++) w[i] /= sum;
  return w;
}

/**
 * scipy.ndimage.gaussian_filter(float32, sigma, mode="nearest", truncate)
 * as called by skimage.filters.gaussian(preserve_range=True): one pass per
 * axis (0, 1, 2), each accumulated in float64 in SciPy's symmetric order and
 * stored as float32.
 */
export function gaussianFilterF32(src: Float32Array, dims: Dims3, sigma: number, truncate = 4.0): Float32Array {
  const [D, H, W] = dims;
  const w = scipyGaussianWeights(sigma, truncate);
  const r = (w.length - 1) >> 1;
  let cur = src;
  const line = new Float64Array(Math.max(D, H, W) + 2 * r);
  for (let axis = 0; axis < 3; axis++) {
    const n = axis === 0 ? D : axis === 1 ? H : W;
    const stride = axis === 0 ? H * W : axis === 1 ? W : 1;
    const out = new Float32Array(cur.length);
    const lines = cur.length / n;
    for (let j = 0; j < lines; j++) {
      const b = axis === 0 ? j : axis === 1 ? Math.floor(j / W) * H * W + (j % W) : j * W;
      for (let q = 0; q < n; q++) line[r + q] = cur[b + q * stride];
      for (let q = 0; q < r; q++) {
        line[q] = line[r];
        line[r + n + q] = line[r + n - 1];
      }
      for (let q = 0; q < n; q++) {
        const c = r + q;
        let acc = line[c] * w[r];
        for (let jj = -r; jj < 0; jj++) acc += (line[c + jj] + line[c - jj]) * w[r + jj];
        out[b + q * stride] = acc;
      }
    }
    cur = out;
  }
  return cur;
}

/** SimCortex compute_sdf: largest 18-component (optional), −EDT(in) + EDT(out), Gaussian σ. */
export function computeSdf(mask: Uint8Array, dims: Dims3, sigma = 0.5, keepLargest = true): Float32Array {
  const bin = mask.map((v) => (v > 0 ? 1 : 0));
  if (!bin.some((v) => v)) throw new Error("No connected components found");
  const seg = keepLargest ? largestComponent(bin, dims, 18) : bin;
  const inside = edt(seg, dims);
  const outside = edt(seg.map((v) => 1 - v), dims);
  const sdf = new Float32Array(seg.length);
  for (let i = 0; i < sdf.length; i++) sdf[i] = -inside[i] + outside[i];
  return gaussianFilterF32(sdf, dims, sigma);
}
