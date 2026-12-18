// MRI on histology: the registered MRI resampled at any pixel of the full-resolution slide, the
// way histo2mri.inverse.resample_mri_to_hr pulls it back, but only where it is asked for (one
// visible tile at a time). DOM-free; test/mri-on-histo.test.js covers it.
//
// The chain for a slide pixel (x, y) of the file as loaded:
//   raw slide → cleaned slide (minus crop_origin_xy, when the loaded file is the raw slide, i.e.
//   its size is source_shape_hw) → inv(A_hr_to_tif) → HR histology pixel (rotated and flipped
//   as histo2mri loaded it) → inv(A_common_to_hr) → common-canvas (x, y) → the surface pixel
//   (row, col) whose xy_hist_map lands there → bilinear xyz_norm_final → MRI index
//   xyz · (size − 1), clipped to the volume → Catmull-Rom cubic sample with border padding
//   (histo2mri.sampling.sample_mri_cubic_3d).
//
// histo2mri inverts xy_hist_map with scipy's LinearNDInterpolator: linear inside the Delaunay
// triangles of the valid surface pixels' canvas positions, nearest-neighbour where the dense
// target mask says the section is. Here the triangles are those of the surface grid itself (each
// valid quad split along its Delaunay diagonal, plus the triangles of quads with three valid
// corners), and the nearest valid surface pixel is used within FALLBACK_RADIUS canvas pixels,
// where build_target_valid_mask's support (Gaussian sigma 0.35 canvas pixels, 5% of its peak)
// ends. The tissue mask itself is not applied: the histology under the overlay shows it.
//
// The slide is shown "as mounted": the frame of HR histology (rotation and flip applied, the MRI
// slice's orientation), at the loaded file's own pixel size, so a raw 4 µm slide is shown at
// 4 µm even when the grid was registered on a downsampled copy.
import { voxelIndex } from "./section-geometry.js";

export const TILE_SIZE = 512;
/** Canvas pixels past the outermost surface sample that still take the nearest one. */
export const FALLBACK_RADIUS = 0.85;
const EPS = 1e-9;

// --- Affines. A 4×4 is rows of numbers; a 2D affine is [a, b, c, d, e, f]:
// x' = a x + b y + c, y' = d x + e y + f.

/** The inverse of a 4×4 matrix (rows), by Gauss–Jordan elimination with partial pivoting. */
export function invert4(matrix) {
  const a = matrix.map((row, i) => [...row.map(Number), ...[0, 1, 2, 3].map((j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let row = col + 1; row < 4; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    if (Math.abs(a[pivot][col]) < 1e-15) throw new Error("The affine is singular.");
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const p = a[col][col];
    for (let j = 0; j < 8; j++) a[col][j] /= p;
    for (let row = 0; row < 4; row++) {
      if (row === col) continue;
      const f = a[row][col];
      if (f) for (let j = 0; j < 8; j++) a[row][j] -= f * a[col][j];
    }
  }
  return a.map((row) => row.slice(4));
}

/**
 * The 2D part of a 4×4 index affine acting on (x, y, 0, 1), as histo2mri applies them. Exact when
 * the bottom row is (0, 0, 0, 1), which holds for every histo2mri index affine; the homogeneous
 * w is divided out otherwise at the one point given to `projective`.
 */
export function affine2d(matrix) {
  const w = matrix[3];
  if (Math.abs(w[0]) > 1e-12 || Math.abs(w[1]) > 1e-12 || Math.abs(w[3] - 1) > 1e-12) throw new Error("The index affine is projective.");
  return [matrix[0][0], matrix[0][1], matrix[0][3], matrix[1][0], matrix[1][1], matrix[1][3]];
}

export function applyAffine(A, x, y) {
  return [A[0] * x + A[1] * y + A[2], A[3] * x + A[4] * y + A[5]];
}

/** A ∘ B: B first, then A. */
export function composeAffine(A, B) {
  return [
    A[0] * B[0] + A[1] * B[3], A[0] * B[1] + A[1] * B[4], A[0] * B[2] + A[1] * B[5] + A[2],
    A[3] * B[0] + A[4] * B[3], A[3] * B[1] + A[4] * B[4], A[3] * B[2] + A[4] * B[5] + A[5],
  ];
}

export function invertAffine(A) {
  const det = A[0] * A[4] - A[1] * A[3];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-15) throw new Error("The affine is singular.");
  const a = A[4] / det;
  const b = -A[1] / det;
  const d = -A[3] / det;
  const e = A[0] / det;
  return [a, b, -(a * A[2] + b * A[5]), d, e, -(d * A[2] + e * A[5])];
}

/**
 * How the loaded slide relates to the grid: whether it is the raw slide (its size is
 * source_shape_hw, so crop_origin_xy applies), the affines between its pixels, HR histology and
 * the common canvas, and the "as mounted" display frame: HR's rotation and flip at the file's
 * own pixel size, shifted so the slide's bounding box starts at display pixel 0.
 * @param {ReturnType<typeof import("./result.js").readTransformGrid>} grid
 * @param {{ width: number, height: number }} slide the loaded file's size in pixels
 */
export function slideFrame(grid, { width, height }) {
  if (!(width > 0 && height > 0)) throw new Error("The slide has no size.");
  const raw = Boolean(grid.cropOriginXy && grid.sourceShapeHw && width === grid.sourceShapeHw[1] && height === grid.sourceShapeHw[0]);
  const [cx, cy] = raw ? grid.cropOriginXy : [0, 0];
  // Slide pixel → cleaned-slide pixel → HR (the full 4×4 inverse, as histo2mri's np.linalg.inv).
  const tifToClean = [1, 0, -cx, 0, 1, -cy];
  const hrToTif = composeAffine(invertAffine(tifToClean), affine2d(grid.hrToTif));
  const tifToHr = composeAffine(affine2d(invert4(grid.hrToTif)), tifToClean);
  const commonToHr = affine2d(grid.commonToHr);
  const hrToCommon = affine2d(invert4(grid.commonToHr));
  // The display frame: the linear part of A_hr_to_tif divided by its scale, so a display pixel
  // is a slide pixel turned and flipped as HR is.
  const [a, b, , d, e] = hrToTif;
  const scale = Math.sqrt(Math.abs(a * e - b * d));
  const linear = [a / scale, b / scale, 0, d / scale, e / scale, 0];
  const inverse = invertAffine(linear);
  const corners = [[-0.5, -0.5], [width - 0.5, -0.5], [-0.5, height - 0.5], [width - 0.5, height - 0.5]].map(([x, y]) => applyAffine(inverse, x, y));
  const minU = Math.min(...corners.map((p) => p[0]));
  const minV = Math.min(...corners.map((p) => p[1]));
  const maxU = Math.max(...corners.map((p) => p[0]));
  const maxV = Math.max(...corners.map((p) => p[1]));
  const displayToTif = composeAffine(linear, [1, 0, minU + 0.5, 0, 1, minV + 0.5]);
  const tifToDisplay = invertAffine(displayToTif);
  return {
    raw,
    crop: [cx, cy],
    slide: { width, height },
    hrScale: scale,
    display: { width: Math.max(1, Math.round(maxU - minU)), height: Math.max(1, Math.round(maxV - minV)) },
    tifToHr,
    hrToTif,
    hrToCommon,
    commonToHr,
    displayToTif,
    tifToDisplay,
    displayToCommon: composeAffine(hrToCommon, composeAffine(tifToHr, displayToTif)),
    tifToCommon: composeAffine(hrToCommon, tifToHr),
    commonToTif: composeAffine(hrToTif, commonToHr),
  };
}

// --- The inverse of xy_hist_map: triangles of the surface grid on the common canvas.

function orient(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

// Whether d lies strictly inside the circumcircle of the triangle (a, b, c).
function inCircle(ax, ay, bx, by, cx, cy, dx, dy) {
  const adx = ax - dx;
  const ady = ay - dy;
  const bdx = bx - dx;
  const bdy = by - dy;
  const cdx = cx - dx;
  const cdy = cy - dy;
  const det = (adx * adx + ady * ady) * (bdx * cdy - cdx * bdy) - (bdx * bdx + bdy * bdy) * (adx * cdy - cdx * ady) + (cdx * cdx + cdy * cdy) * (adx * bdy - bdx * ady);
  return orient(ax, ay, bx, by, cx, cy) > 0 ? det > 1e-12 : det < -1e-12;
}

/**
 * Triangles over 2D points given per surface pixel (x, y at `xy[2 i]`, `xy[2 i + 1]`), with a
 * uniform cell grid for lookup. Each triangle carries what `locate` needs: an origin, the inverse
 * of its edge matrix, and its three pixel indices for barycentric interpolation.
 */
function triangleIndex(height, width, valid, xy) {
  const tris = [];
  const add = (i, j, k) => {
    const x0 = xy[2 * i];
    const y0 = xy[2 * i + 1];
    const det = (xy[2 * j] - x0) * (xy[2 * k + 1] - y0) - (xy[2 * k] - x0) * (xy[2 * j + 1] - y0);
    if (!(Math.abs(det) > 1e-12)) return;
    tris.push(i, j, k);
  };
  for (let r = 0; r + 1 < height; r++) {
    for (let c = 0; c + 1 < width; c++) {
      const a = r * width + c;
      const b = a + 1;
      const d = a + width;
      const e = d + 1;
      const n = valid[a] + valid[b] + valid[d] + valid[e];
      if (n < 3) continue;
      if (n === 3) {
        const corners = [a, b, e, d].filter((i) => valid[i]);
        add(corners[0], corners[1], corners[2]);
        continue;
      }
      // Both diagonals cover the same quad when it is convex; Delaunay picks the one whose
      // opposite corner lies outside the other triangle's circumcircle.
      const ax = xy[2 * a];
      const ay = xy[2 * a + 1];
      const bx = xy[2 * b];
      const by = xy[2 * b + 1];
      const dx = xy[2 * d];
      const dy = xy[2 * d + 1];
      const ex = xy[2 * e];
      const ey = xy[2 * e + 1];
      const convex = Math.sign(orient(ax, ay, bx, by, ex, ey)) === Math.sign(orient(ax, ay, ex, ey, dx, dy))
        && Math.sign(orient(bx, by, ex, ey, dx, dy)) === Math.sign(orient(bx, by, dx, dy, ax, ay));
      const flip = convex ? inCircle(ax, ay, bx, by, ex, ey, dx, dy) : Math.abs(orient(ax, ay, bx, by, ex, ey)) + Math.abs(orient(ax, ay, ex, ey, dx, dy)) > Math.abs(orient(ax, ay, bx, by, dx, dy)) + Math.abs(orient(bx, by, ex, ey, dx, dy)) + 1e-12;
      if (flip) {
        add(a, b, d);
        add(b, e, d);
      } else {
        add(a, b, e);
        add(a, e, d);
      }
    }
  }
  const count = tris.length / 3;
  const geom = new Float64Array(count * 6);
  const box = new Float64Array(count * 4);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let t = 0; t < count; t++) {
    const x0 = xy[2 * tris[3 * t]];
    const y0 = xy[2 * tris[3 * t] + 1];
    const x1 = xy[2 * tris[3 * t + 1]];
    const y1 = xy[2 * tris[3 * t + 1] + 1];
    const x2 = xy[2 * tris[3 * t + 2]];
    const y2 = xy[2 * tris[3 * t + 2] + 1];
    const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    const o = 6 * t;
    geom[o] = x0;
    geom[o + 1] = y0;
    geom[o + 2] = (y2 - y0) / det;
    geom[o + 3] = -(x2 - x0) / det;
    geom[o + 4] = -(y1 - y0) / det;
    geom[o + 5] = (x1 - x0) / det;
    box[4 * t] = Math.min(x0, x1, x2);
    box[4 * t + 1] = Math.min(y0, y1, y2);
    box[4 * t + 2] = Math.max(x0, x1, x2);
    box[4 * t + 3] = Math.max(y0, y1, y2);
    minX = Math.min(minX, box[4 * t]);
    minY = Math.min(minY, box[4 * t + 1]);
    maxX = Math.max(maxX, box[4 * t + 2]);
    maxY = Math.max(maxY, box[4 * t + 3]);
  }
  const grid = cellGrid(minX, minY, maxX, maxY, 1);
  const { start, items } = bucket(grid, count, (t, visit) => {
    const c0 = grid.col(box[4 * t]);
    const r0 = grid.row(box[4 * t + 1]);
    const c1 = grid.col(box[4 * t + 2]);
    const r1 = grid.row(box[4 * t + 3]);
    for (let rr = r0; rr <= r1; rr++) for (let cc = c0; cc <= c1; cc++) visit(rr * grid.cols + cc);
  });
  return {
    count,
    tris: Int32Array.from(tris),
    /**
     * The triangle containing (x, y) and its barycentric weights for corners 1 and 2, written
     * to `out` ([t, l1, l2]); false outside every triangle.
     */
    locate(x, y, out) {
      if (!grid.inside(x, y)) return false;
      const cell = grid.row(y) * grid.cols + grid.col(x);
      for (let k = start[cell]; k < start[cell + 1]; k++) {
        const t = items[k];
        const o = 6 * t;
        const px = x - geom[o];
        const py = y - geom[o + 1];
        const l1 = geom[o + 2] * px + geom[o + 3] * py;
        const l2 = geom[o + 4] * px + geom[o + 5] * py;
        if (l1 >= -EPS && l2 >= -EPS && l1 + l2 <= 1 + EPS) {
          out[0] = t;
          out[1] = l1;
          out[2] = l2;
          return true;
        }
      }
      return false;
    },
  };
}

function cellGrid(minX, minY, maxX, maxY, size) {
  if (!Number.isFinite(minX)) return { cols: 1, rows: 1, cells: 1, col: () => 0, row: () => 0, inside: () => false };
  const cols = Math.max(1, Math.ceil((maxX - minX) / size) + 1);
  const rows = Math.max(1, Math.ceil((maxY - minY) / size) + 1);
  return {
    cols,
    rows,
    cells: cols * rows,
    col: (x) => Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / size))),
    row: (y) => Math.min(rows - 1, Math.max(0, Math.floor((y - minY) / size))),
    inside: (x, y) => x >= minX - size && y >= minY - size && x <= maxX + size && y <= maxY + size,
  };
}

// Items 0..count−1 into the grid's cells (`cellsOf(item, visit)` calls visit(cell) per cell),
// as a counting sort: `items[start[c] .. start[c + 1]]` are cell c's, in item order.
function bucket(grid, count, cellsOf) {
  const start = new Int32Array(grid.cells + 1);
  for (let i = 0; i < count; i++) cellsOf(i, (cell) => { start[cell + 1]++; });
  for (let c = 0; c < grid.cells; c++) start[c + 1] += start[c];
  const fill = start.slice(0, grid.cells);
  const items = new Int32Array(start[grid.cells]);
  for (let i = 0; i < count; i++) cellsOf(i, (cell) => { items[fill[cell]++] = i; });
  return { start, items };
}

/** The nearest of the given points (indices into `xy`) within `radius`, by a cell grid of that size. */
function nearestIndex(indices, xy, radius) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const i of indices) {
    minX = Math.min(minX, xy[2 * i]);
    minY = Math.min(minY, xy[2 * i + 1]);
    maxX = Math.max(maxX, xy[2 * i]);
    maxY = Math.max(maxY, xy[2 * i + 1]);
  }
  const grid = cellGrid(minX, minY, maxX, maxY, radius);
  const { start, items: order } = bucket(grid, indices.length, (k, visit) => visit(grid.row(xy[2 * indices[k] + 1]) * grid.cols + grid.col(xy[2 * indices[k]])));
  const items = Int32Array.from(order, (k) => indices[k]);
  const r2 = radius * radius;
  return (x, y) => {
    if (!grid.inside(x, y)) return -1;
    const c = grid.col(x);
    const r = grid.row(y);
    let best = -1;
    let bestD = r2;
    for (let rr = Math.max(0, r - 1); rr <= Math.min(grid.rows - 1, r + 1); rr++) {
      for (let cc = Math.max(0, c - 1); cc <= Math.min(grid.cols - 1, c + 1); cc++) {
        const cell = rr * grid.cols + cc;
        for (let k = start[cell]; k < start[cell + 1]; k++) {
          const i = items[k];
          const dd = (xy[2 * i] - x) ** 2 + (xy[2 * i + 1] - y) ** 2;
          if (dd <= bestD) {
            if (dd === bestD && best >= 0 && i > best) continue;
            bestD = dd;
            best = i;
          }
        }
      }
    }
    return best;
  };
}

// --- Cubic MRI sampling, as histo2mri.sampling.sample_mri_cubic_3d (Keys a = −0.5, "border").

/** The four Catmull-Rom weights for taps −1, 0, +1, +2 at fractional offset t, into out[o..o+3]. */
export function catmullRomWeights(t, out = new Float64Array(4), o = 0) {
  const a = -0.5;
  const phi = (x) => {
    const ax = Math.abs(x);
    const ax2 = ax * ax;
    const ax3 = ax2 * ax;
    if (ax <= 1) return (a + 2) * ax3 - (a + 3) * ax2 + 1;
    if (ax < 2) return a * ax3 - 5 * a * ax2 + 8 * a * ax - 4 * a;
    return 0;
  };
  out[o] = phi(t + 1);
  out[o + 1] = phi(t);
  out[o + 2] = phi(1 - t);
  out[o + 3] = phi(2 - t);
  return out;
}

/**
 * An MRI volume in histo2mri.io.load_mri's layout (x fastest, then y, then z; numpy [Z, Y, X]),
 * held only over `box` (inclusive voxel ranges per axis) of a volume of `size` voxels.
 * @param {Float32Array} data the box's voxels
 * @param {number[]} size full [X, Y, Z]
 * @param {[[number, number], [number, number], [number, number]]} [box]
 */
export function mriVolume(data, size, box = [[0, size[0] - 1], [0, size[1] - 1], [0, size[2] - 1]]) {
  const [X, Y, Z] = size;
  const [[x0, x1], [y0, y1], [z0, z1]] = box;
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const nz = z1 - z0 + 1;
  if (data.length !== nx * ny * nz) throw new Error(`The MRI box holds ${data.length} voxels, not ${nx}×${ny}×${nz}.`);
  const w = new Float64Array(12);
  const ix = new Int32Array(4);
  const iy = new Int32Array(4);
  const iz = new Int32Array(4);
  const clampTo = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  return {
    size: [X, Y, Z],
    box: [[x0, x1], [y0, y1], [z0, z1]],
    data,
    /** The cubic sample at voxel index (x, y, z) in load_mri's layout, taps clamped to the volume. */
    sample(x, y, z) {
      const fx = Math.floor(x);
      const fy = Math.floor(y);
      const fz = Math.floor(z);
      catmullRomWeights(x - fx, w, 0);
      catmullRomWeights(y - fy, w, 4);
      catmullRomWeights(z - fz, w, 8);
      for (let k = 0; k < 4; k++) {
        ix[k] = clampTo(clampTo(fx - 1 + k, 0, X - 1), x0, x1) - x0;
        iy[k] = (clampTo(clampTo(fy - 1 + k, 0, Y - 1), y0, y1) - y0) * nx;
        iz[k] = (clampTo(clampTo(fz - 1 + k, 0, Z - 1), z0, z1) - z0) * nx * ny;
      }
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        const wz = w[8 + c];
        if (wz === 0) continue;
        for (let b = 0; b < 4; b++) {
          const wzy = wz * w[4 + b];
          if (wzy === 0) continue;
          const base = iz[c] + iy[b];
          sum += wzy * (w[0] * data[base + ix[0]] + w[1] * data[base + ix[1]] + w[2] * data[base + ix[2]] + w[3] * data[base + ix[3]]);
        }
      }
      return sum;
    },
  };
}

/**
 * The voxel box the sheet can sample, in load_mri's layout: every position bilinear xyz can take
 * (valid surface pixels and their 8 neighbours), clipped to the volume, widened by the cubic
 * kernel's taps (−1, +2). Taps clamped to the volume then stay inside it.
 */
export function sheetBox(grid) {
  const { height, width, xyz, mriSize } = grid;
  const valid = grid.validSurf ?? grid.valid;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      let near = false;
      for (let dr = -1; dr <= 1 && !near; dr++) {
        for (let dc = -1; dc <= 1 && !near; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          near = rr >= 0 && cc >= 0 && rr < height && cc < width && valid[rr * width + cc] > 0;
        }
      }
      if (!near) continue;
      const i = r * width + c;
      for (let k = 0; k < 3; k++) {
        const v = xyz[3 * i + k];
        if (!Number.isFinite(v)) continue;
        const p = Math.min(mriSize[k] - 1, Math.max(0, v * (mriSize[k] - 1)));
        lo[k] = Math.min(lo[k], p);
        hi[k] = Math.max(hi[k], p);
      }
    }
  }
  return [0, 1, 2].map((k) => {
    if (!Number.isFinite(lo[k])) return [0, mriSize[k] - 1];
    return [Math.max(0, Math.floor(lo[k]) - 1), Math.min(mriSize[k] - 1, Math.floor(hi[k]) + 2)];
  });
}

/**
 * The sheet's box of a stored NIfTI volume as an mriVolume: voxels read through the run's layout
 * (geometry.axes / reversed, as voxelIndex), so nothing but the box is copied.
 * @param {ArrayLike<number>} data the NIfTI voxels (i fastest), scaled as the file says
 * @param {ArrayLike<number>} dims stored voxel counts
 * @param {{ axes: number[], reversed: boolean[], size: number[] }} geometry mriViewGeometry
 * @param {number[][]} [box] from sheetBox; the whole volume otherwise
 */
export function mriVolumeFromNifti(data, dims, geometry, box) {
  const size = geometry.size;
  const b = box ?? size.map((n) => [0, n - 1]);
  const strides = [1, dims[0], dims[0] * dims[1]];
  const term = geometry.axes.map((axis, i) => ({ base: geometry.reversed[i] ? (dims[axis] - 1) * strides[axis] : 0, step: (geometry.reversed[i] ? -1 : 1) * strides[axis] }));
  const nx = b[0][1] - b[0][0] + 1;
  const ny = b[1][1] - b[1][0] + 1;
  const nz = b[2][1] - b[2][0] + 1;
  const out = new Float32Array(nx * ny * nz);
  let o = 0;
  for (let z = b[2][0]; z <= b[2][1]; z++) {
    const zBase = term[2].base + term[2].step * z + term[0].base + term[1].base;
    for (let y = b[1][0]; y <= b[1][1]; y++) {
      const base = zBase + term[1].step * y;
      for (let x = b[0][0]; x <= b[0][1]; x++) out[o++] = data[base + term[0].step * x];
    }
  }
  return mriVolume(out, size, b);
}

/**
 * The inverse mapping and MRI sampler for one grid and one loaded slide.
 * @param {ReturnType<typeof import("./result.js").readTransformGrid>} grid
 * @param {ReturnType<typeof mriVolume>} volume the run's MRI in load_mri's layout
 * @param {{ width: number, height: number }} slide the loaded file's size
 * @param {{ geometry?: object, dims?: ArrayLike<number>, affine?: number[][] }} [mri]
 *   the stored volume's layout and voxel-to-world affine, for world positions (crosshair)
 */
export function createMriOnHisto(grid, volume, slide, mri = {}) {
  const { height: Hs, width: Ws, xyz, xyHist, mriSize } = grid;
  const valid = grid.validSurf ?? grid.valid;
  const frame = slideFrame(grid, slide);

  const finiteCanvas = Uint8Array.from(valid, (v, i) => (v && Number.isFinite(xyHist[2 * i]) && Number.isFinite(xyHist[2 * i + 1]) ? 1 : 0));
  const canvasIndex = triangleIndex(Hs, Ws, finiteCanvas, xyHist);
  const validList = [];
  for (let i = 0; i < finiteCanvas.length; i++) if (finiteCanvas[i]) validList.push(i);
  const canvasNearest = nearestIndex(validList, xyHist, FALLBACK_RADIUS);
  const [X, Y, Z] = mriSize;
  // The sheet's in-plane MRI position, for the way back from an MRI point (crosshair).
  // The sheet's in-plane MRI position per surface pixel (x, y), built when first needed.
  const planeXy = () => {
    const out = new Float64Array(2 * Hs * Ws);
    for (let i = 0; i < Hs * Ws; i++) {
      out[2 * i] = xyz[3 * i] * (X - 1);
      out[2 * i + 1] = xyz[3 * i + 1] * (Y - 1);
    }
    return out;
  };
  const finitePlane = Uint8Array.from(valid, (v, i) => (v && [0, 1, 2].every((k) => Number.isFinite(xyz[3 * i + k])) ? 1 : 0));
  let planeIndex = null;
  let planeNearest = null;
  const hit = new Float64Array(3);

  // Surface (row, col) at a canvas position: the containing triangle, else the nearest valid
  // pixel within FALLBACK_RADIUS. Written to rc; false off the sheet.
  function surfaceAt(cx, cy, rc) {
    if (canvasIndex.locate(cx, cy, hit)) {
      const t = hit[0];
      const i = canvasIndex.tris[3 * t];
      const j = canvasIndex.tris[3 * t + 1];
      const k = canvasIndex.tris[3 * t + 2];
      const ri = Math.floor(i / Ws);
      const rj = Math.floor(j / Ws);
      const rk = Math.floor(k / Ws);
      rc[0] = ri + hit[1] * (rj - ri) + hit[2] * (rk - ri);
      rc[1] = (i % Ws) + hit[1] * ((j % Ws) - (i % Ws)) + hit[2] * ((k % Ws) - (i % Ws));
      return true;
    }
    const n = canvasNearest(cx, cy);
    if (n < 0) return false;
    rc[0] = Math.floor(n / Ws);
    rc[1] = n % Ws;
    return true;
  }

  // Bilinear xyz_norm_final at (row, col), clipped to the grid (map_coordinates order 1, mode
  // "nearest"), scaled to load_mri voxel indices and clipped to the volume. Into p.
  function voxelAt(row, col, p) {
    const r = Math.min(Hs - 1, Math.max(0, row));
    const c = Math.min(Ws - 1, Math.max(0, col));
    const r0 = Math.min(Hs - 1, Math.floor(r));
    const c0 = Math.min(Ws - 1, Math.floor(c));
    const r1 = Math.min(Hs - 1, r0 + 1);
    const c1 = Math.min(Ws - 1, c0 + 1);
    const fr = r - r0;
    const fc = c - c0;
    const a = 3 * (r0 * Ws + c0);
    const b = 3 * (r0 * Ws + c1);
    const d = 3 * (r1 * Ws + c0);
    const e = 3 * (r1 * Ws + c1);
    for (let k = 0; k < 3; k++) {
      const top = xyz[a + k] * (1 - fc) + xyz[b + k] * fc;
      const bottom = xyz[d + k] * (1 - fc) + xyz[e + k] * fc;
      const v = (top * (1 - fr) + bottom * fr) * (mriSize[k] - 1);
      p[k] = Math.min(mriSize[k] - 1, Math.max(0, v));
    }
    return Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
  }

  const rc = new Float64Array(2);
  const p = new Float64Array(3);
  /** The MRI at a common-canvas position: { value, voxel, row, col } or null off the sheet. */
  function atCanvas(cx, cy) {
    if (!surfaceAt(cx, cy, rc) || !voxelAt(rc[0], rc[1], p)) return null;
    return { value: volume.sample(p[0], p[1], p[2]), voxel: [p[0], p[1], p[2]], row: rc[0], col: rc[1] };
  }

  function worldOf(voxel) {
    if (!mri.geometry || !mri.dims) return { ijk: null, world: null };
    const ijk = voxelIndex(mri.geometry, mri.dims, voxel[0], voxel[1], voxel[2]);
    const A = mri.affine;
    const world = A ? [0, 1, 2].map((r) => A[r][0] * ijk[0] + A[r][1] * ijk[1] + A[r][2] * ijk[2] + A[r][3]) : null;
    return { ijk, world };
  }

  function ensurePlane() {
    if (planeIndex) return;
    const plane = planeXy();
    planeIndex = triangleIndex(Hs, Ws, finitePlane, plane);
    const list = [];
    for (let i = 0; i < finitePlane.length; i++) if (finitePlane[i]) list.push(i);
    planeNearest = nearestIndex(list, plane, 1);
  }

  /** The MRI value at a common-canvas position, NaN off the sheet (no allocation). */
  function valueAtCanvas(cx, cy) {
    if (!surfaceAt(cx, cy, rc) || !voxelAt(rc[0], rc[1], p)) return NaN;
    return volume.sample(p[0], p[1], p[2]);
  }

  return {
    frame,
    grid,
    volume,
    triangles: canvasIndex.count,
    atCanvas,
    valueAtCanvas,
    /** The MRI at HR histology pixel (x, y), as resample_mri_to_hr evaluates it. */
    atHr(x, y) {
      const [cx, cy] = applyAffine(frame.hrToCommon, x, y);
      return atCanvas(cx, cy);
    },
    /** The MRI at slide (file) pixel (x, y). */
    atSlide(x, y) {
      const [cx, cy] = applyAffine(frame.tifToCommon, x, y);
      return atCanvas(cx, cy);
    },
    displayToSlide: (u, v) => applyAffine(frame.displayToTif, u, v),
    slideToDisplay: (x, y) => applyAffine(frame.tifToDisplay, x, y),
    /**
     * Slide pixel (x, y) of the loaded file → the MRI there: load_mri voxel, stored voxel (i, j,
     * k), world millimetres (with the MRI's affine) and the cubic value; null off the sheet.
     */
    slidePixelToMriWorld(x, y) {
      const hitMri = this.atSlide(x, y);
      if (!hitMri) return null;
      return { ...hitMri, ...worldOf(hitMri.voxel) };
    },
    /**
     * World millimetres → the slide pixel whose sheet point lies over it along the cutting axis:
     * { x, y } in the loaded file, { u, v } on the display, the sheet's own voxel there and the
     * distance from the point to the sheet along the cutting axis (mm). Null off the sheet.
     */
    mriWorldToSlidePixel(world) {
      if (!mri.geometry || !mri.dims || !mri.affine) return null;
      const ijk = worldToVoxel3(mri.affine, world);
      if (!ijk) return null;
      const voxel = mri.geometry.axes.map((axis, i) => (mri.geometry.reversed[i] ? mri.dims[axis] - 1 - ijk[axis] : ijk[axis]));
      return this.mriVoxelToSlidePixel(voxel);
    },
    /** As mriWorldToSlidePixel, from a load_mri voxel index (x, y, z). */
    mriVoxelToSlidePixel(voxel) {
      ensurePlane();
      const [vx, vy, vz] = voxel;
      let corners;
      let weights;
      if (planeIndex.locate(vx, vy, hit)) {
        const t = hit[0];
        corners = [planeIndex.tris[3 * t], planeIndex.tris[3 * t + 1], planeIndex.tris[3 * t + 2]];
        weights = [1 - hit[1] - hit[2], hit[1], hit[2]];
      } else {
        const n = planeNearest(vx, vy);
        if (n < 0) return null;
        corners = [n];
        weights = [1];
      }
      let cx = 0;
      let cy = 0;
      let z = 0;
      corners.forEach((i, k) => {
        cx += weights[k] * xyHist[2 * i];
        cy += weights[k] * xyHist[2 * i + 1];
        z += weights[k] * xyz[3 * i + 2] * (Z - 1);
      });
      const [x, y] = applyAffine(frame.commonToTif, cx, cy);
      const [u, v] = applyAffine(frame.tifToDisplay, x, y);
      const spacing = grid.mriSpacing?.[2] ?? 1;
      return { x, y, u, v, canvas: [cx, cy], sheetVoxel: [vx, vy, z], distanceMm: Math.abs(vz - z) * spacing };
    },
  };
}

function worldToVoxel3(affine, world) {
  const [[a, b, c], [d, e, f], [g, h, k]] = affine;
  const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = [
    [e * k - f * h, c * h - b * k, b * f - c * e],
    [f * g - d * k, a * k - c * g, c * d - a * f],
    [d * h - e * g, b * g - a * h, a * e - b * d],
  ];
  const off = [0, 1, 2].map((r) => world[r] - affine[r][3]);
  return inv.map((row) => (row[0] * off[0] + row[1] * off[1] + row[2] * off[2]) / det);
}

function abortError() {
  const error = new Error("The tile is no longer wanted.");
  error.name = "AbortError";
  return error;
}

/**
 * The MRI over one tile of `width` × `height` pixels whose pixel (i, j) is centred on frame
 * position ((x + i + 0.5)·step − 0.5, (y + j + 0.5)·step − 0.5): the display frame ("display",
 * the default), HR histology ("hr") or the loaded file ("slide"). Rows are filled on demand
 * (`rows(j0, j1)`), so a caller can stop between rows; `signal` (an AbortSignal) is checked
 * before each row. `values` is NaN and `valid` 0 off the sheet.
 */
export function mriTile(mapper, { x, y, width, height, step = 1, frame = "display" }, { signal } = {}) {
  const toCanvas = frame === "hr" ? mapper.frame.hrToCommon : frame === "slide" ? mapper.frame.tifToCommon : mapper.frame.displayToCommon;
  const values = new Float32Array(width * height).fill(NaN);
  const valid = new Uint8Array(width * height);
  let done = 0;
  const tile = {
    values,
    valid,
    width,
    height,
    get done() {
      return done;
    },
    rows(j0 = done, j1 = height) {
      for (let j = j0; j < Math.min(height, j1); j++) {
        if (signal?.aborted) throw abortError();
        const v = (y + j + 0.5) * step - 0.5;
        for (let i = 0; i < width; i++) {
          const u = (x + i + 0.5) * step - 0.5;
          const cx = toCanvas[0] * u + toCanvas[1] * v + toCanvas[2];
          const cy = toCanvas[3] * u + toCanvas[4] * v + toCanvas[5];
          const value = mapper.valueAtCanvas(cx, cy);
          if (!Number.isFinite(value)) continue;
          values[j * width + i] = value;
          valid[j * width + i] = 1;
        }
        done = Math.max(done, j + 1);
      }
      return tile;
    },
  };
  return tile;
}

// --- Tile samples for NVSlide: four 16-bit planes per tile, histology R, G, B (0–255) and the
// MRI, stored as 1 + its position in `range` over 65534 steps, 0 off the sheet.
export const MRI_LEVELS = 65534;

/** The finite range of an mriVolume's voxels, the scale the MRI plane is stored on. */
export function volumeRange(volume) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of volume.data) {
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) return [0, 1];
  // Cubic interpolation overshoots the samples a little; keep room for it.
  const pad = 0.1 * (hi - lo || 1);
  return [lo - pad, hi + pad];
}

export function storeMri(value, [lo, hi]) {
  if (!Number.isFinite(value)) return 0;
  const t = (value - lo) / (hi - lo);
  return 1 + Math.round(Math.min(1, Math.max(0, t)) * MRI_LEVELS);
}

export function mriValue(stored, [lo, hi]) {
  return stored ? lo + ((stored - 1) / MRI_LEVELS) * (hi - lo) : NaN;
}

/** Pack RGB bytes and an mriTile into 4 planes of `width * height` Uint16 samples. */
export function packTileSamples(rgb, tile, range) {
  const n = tile.width * tile.height;
  const samples = new Uint16Array(4 * n);
  for (let i = 0; i < n; i++) {
    samples[i] = rgb[3 * i];
    samples[n + i] = rgb[3 * i + 1];
    samples[2 * n + i] = rgb[3 * i + 2];
    samples[3 * n + i] = tile.valid[i] ? storeMri(tile.values[i], range) : 0;
  }
  return samples;
}

/** The share of the sheet's valid pixels that land on the loaded slide (1 for the run's slide). */
export function sheetCoverage(grid, frame) {
  const valid = grid.validSurf ?? grid.valid;
  const { width, height } = frame.slide;
  let count = 0;
  let inside = 0;
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    const cx = grid.xyHist[2 * i];
    const cy = grid.xyHist[2 * i + 1];
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    count++;
    const [x, y] = applyAffine(frame.commonToTif, cx, cy);
    if (x > -0.5 && y > -0.5 && x < width - 0.5 && y < height - 0.5) inside++;
  }
  return count ? inside / count : 0;
}

/**
 * A display window for the MRI on the sheet: its 1st and 99th percentiles over the sheet's valid
 * pixels (at most `limit` of them), as the cubic sampler gives them.
 */
export function sheetWindow(mapper, { limit = 50000 } = {}) {
  const { grid } = mapper;
  const valid = grid.validSurf ?? grid.valid;
  const step = Math.max(1, Math.floor(valid.length / limit));
  const values = [];
  for (let i = 0; i < valid.length; i += step) {
    if (!valid[i]) continue;
    const value = mapper.valueAtCanvas(grid.xyHist[2 * i], grid.xyHist[2 * i + 1]);
    if (Number.isFinite(value)) values.push(value);
  }
  if (!values.length) return [0, 1];
  values.sort((a, b) => a - b);
  const lo = values[Math.floor(0.01 * (values.length - 1))];
  const hi = values[Math.ceil(0.99 * (values.length - 1))];
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

/** The stored byte of an MRI value under the window: 1–255 on the sheet, 0 off it. */
export function windowByte(value, [lo, hi]) {
  if (!Number.isFinite(value)) return 0;
  const span = hi - lo;
  const t = span > 0 ? (value - lo) / span : value >= hi ? 1 : 0;
  return 1 + Math.round((t < 0 ? 0 : t > 1 ? 1 : t) * 254);
}

/**
 * Rows y0 … y0 + rows − 1 of the MRI on the loaded slide, as bytes (`width` per row), every
 * slide pixel sampled at its centre. `signal` is checked before each row.
 */
export function renderStrip(mapper, { y0, rows, width = mapper.frame.slide.width, window, signal }) {
  const tile = mriTile(mapper, { x: 0, y: y0, width, height: rows, step: 1, frame: "slide" }, { signal }).rows();
  const out = new Uint8Array(width * rows);
  for (let i = 0; i < out.length; i++) out[i] = tile.valid[i] ? windowByte(tile.values[i], window) : 0;
  return out;
}
