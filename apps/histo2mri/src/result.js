// Reads a histo2mri result (<base>_transform_grid.npz, version 5) and turns its curved sheet into
// pictures: the 2D registered sheet (histology and MRI on the common canvas) and an RGBA32 NIfTI
// that places the histology in the MRI volume. DOM-free; test/result.test.js covers it.
//
// The sheet's MRI position is xyz_norm_final × (mri_size − 1): an index (x, y, z) into the volume
// as histo2mri.io.load_mri lays it out. voxelIndex() (section-geometry.js) turns that into the
// stored NIfTI voxel (i, j, k), so the overlay is written on the MRI's own voxel grid and never
// depends on how a viewer reads qform or sform.
import { mriViewGeometry, voxelIndex } from "./section-geometry.js";

export const TRANSFORM_VERSION = 5;
export const DT_RGBA32 = 2304;
// Sample spacing inside a sheet quad, in voxels: under 0.5 hits every voxel column it covers.
const QUAD_STEP = 0.45;
const MAX_QUAD_STEPS = 256;

const basename = (path) => String(path ?? "").split(/[\\/]/).pop();

function scalar(array) {
  if (!array) return null;
  return typeof array.data === "string" ? array.data : Array.isArray(array.data) ? array.data[0] : array.data[0];
}

function vector(arrays, name, length) {
  const array = arrays[name];
  if (!array) throw new Error(`The transform grid lacks ${name}.`);
  const values = Array.from(array.data, Number);
  if (values.length !== length) throw new Error(`${name} holds ${values.length} values, not ${length}.`);
  return values;
}

/** An optional vector: null when the grid does not store it (simulated grids). */
function optionalVector(arrays, name, length) {
  return arrays[name] ? vector(arrays, name, length) : null;
}

function matrix(arrays, name) {
  const values = vector(arrays, name, 16);
  return [0, 1, 2, 3].map((row) => values.slice(row * 4, row * 4 + 4));
}

function plane(arrays, name, height, width, channels = 1) {
  const array = arrays[name];
  if (!array) throw new Error(`The transform grid lacks ${name}.`);
  const shape = array.shape[0] === 1 && array.shape.length === (channels === 1 ? 3 : 4) ? array.shape.slice(1) : array.shape;
  const want = channels === 1 ? [height, width] : [height, width, channels];
  if (shape.length !== want.length || shape.some((value, i) => value !== want[i])) {
    throw new Error(`${name} is ${array.shape.join("×")}, expected ${want.join("×")}.`);
  }
  return Float32Array.from(array.data);
}

/**
 * Validate the arrays of a transform grid and return what the viewer needs.
 * @param {Record<string, { dtype: string, shape: number[], data: any }>} arrays from readNpz
 */
export function readTransformGrid(arrays) {
  if (!arrays.version) throw new Error("This .npz has no version field: it is not a histo2mri transform grid.");
  const version = Number(scalar(arrays.version));
  if (version !== TRANSFORM_VERSION) {
    throw new Error(`This transform grid is version ${version}; the viewer reads version ${TRANSFORM_VERSION} (histo2mri 0.2.0). Re-run histo2mri to rewrite it.`);
  }
  const xyzArray = arrays.xyz_norm_final;
  if (!xyzArray || xyzArray.shape.length !== 3 || xyzArray.shape[2] !== 3) throw new Error("xyz_norm_final must be a height × width × 3 array.");
  const [height, width] = xyzArray.shape;
  const valid = Uint8Array.from(plane(arrays, "valid_surf", height, width), (value) => (value ? 1 : 0));
  const orientation = String(scalar(arrays.mri_orientation) ?? "");
  if (!["axial", "coronal", "sagittal"].includes(orientation)) throw new Error(`mri_orientation ${JSON.stringify(orientation)} is not axial, coronal or sagittal.`);
  const crop = vector(arrays, "crop_origin_xy", 2);
  const shape = vector(arrays, "source_shape_hw", 2);
  const grid = {
    version,
    height,
    width,
    xyz: plane(arrays, "xyz_norm_final", height, width, 3),
    xyHist: plane(arrays, "xy_hist_map", height, width, 2),
    valid,
    // valid_surf as stored (histo2mri's valid_display): the MRI on histology inverts xy_hist_map
    // over these pixels, as histo2mri.inverse does; `valid` below also drops pixels off the volume.
    validSurf: Uint8Array.from(valid),
    histo: plane(arrays, "histo_on_surface", height, width),
    mri: plane(arrays, "mri_on_surface", height, width),
    mriSize: vector(arrays, "mri_size", 3),
    mriSpacing: vector(arrays, "mri_spacing", 3),
    mriPermute: vector(arrays, "mri_permute", 3),
    mriViewFlip: vector(arrays, "mri_view_flip", 3).map(Boolean),
    // World (LPS mm) origin and direction cosines of the permuted volume: they tell a translated
    // crop of the same voxel shape (a different MRI preparation) from the run's own MRI.
    mriOrigin: optionalVector(arrays, "mri_origin", 3),
    mriDirection: optionalVector(arrays, "mri_direction", 9),
    orientation,
    commonToHr: matrix(arrays, "A_common_to_hr"),
    hrToTif: matrix(arrays, "A_hr_to_tif"),
    cropOriginXy: crop.every((value) => value >= 0) ? crop : null,
    sourceShapeHw: shape.every((value) => value > 0) ? shape : null,
    sectionId: String(scalar(arrays.section_id) ?? ""),
    histoSource: basename(scalar(arrays.histo_source)),
    mriSource: basename(scalar(arrays.mri_source)),
    validCount: 0,
  };
  if (grid.mriSize.some((value) => !Number.isInteger(value) || value < 1)) throw new Error("mri_size must hold three positive integers.");
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    const x = grid.xyz[3 * i];
    const y = grid.xyz[3 * i + 1];
    const z = grid.xyz[3 * i + 2];
    // Off the volume or undefined: drop it from the sheet rather than draw it at the edge.
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1 && z >= 0 && z <= 1)) valid[i] = 0;
    else grid.validCount++;
  }
  if (!grid.validCount) throw new Error("The transform grid has no valid sheet pixels.");
  return grid;
}

const formatSize = (values) => values.join("×");
const formatMm = (values) => values.map((v) => Number(v.toFixed(2))).join(", ");
// The prepared T1w of --preprocess-mri / preprocess-mri: `section_T1w.nii.gz` from a compute
// server job, `<section>_T1w.nii.gz` from `histo2mri register --preprocess-mri`, and
// `<stem>_preproc_T1w.nii.gz` as this app names a downloaded one.
const PREPARED_SOURCE = /(^section_T1w|_preproc_T1w|_sample-[^/\\]*_T1w)\.nii(\.gz)?$/i;

/** True when the grid was registered to an MRI prepared by histo2mri --preprocess-mri. */
export function preparedMriSource(grid) {
  return PREPARED_SOURCE.test(grid?.mriSource ?? "");
}

/** What to load instead, naming the grid's MRI; the prepared T1w lives in the run's outputs. */
export function runMriHint(grid) {
  if (!grid?.mriSource) return "";
  if (preparedMriSource(grid)) {
    return ` The run registered to the prepared MRI ${grid.mriSource}: load preproc_T1w.nii.gz from the run's outputs or ZIP, or check "Preprocess raw MRI" with the raw MRI it was prepared from.`;
  }
  return ` The run registered to ${grid.mriSource}.`;
}

/**
 * The world origin (LPS mm) and direction cosines (row-major, columns are the axes) of the volume
 * histo2mri.io.load_mri makes from this MRI, as the grid's mri_origin and mri_direction store them.
 * @param {ReturnType<typeof mriViewGeometry>} geometry
 * @param {ArrayLike<ArrayLike<number>>} affine Rows of the voxel-to-RAS matrix (4 columns).
 * @param {ArrayLike<number>} dims
 */
export function permutedWorldFrame(geometry, affine, dims) {
  const lps = (voxel) => {
    const [r, a, s] = voxelToWorld(affine, voxel);
    return [-r, -a, s];
  };
  const origin = lps(voxelIndex(geometry, dims, 0, 0, 0));
  const columns = [0, 1, 2].map((axis) => {
    const step = [0, 0, 0];
    step[axis] = 1;
    const end = lps(voxelIndex(geometry, dims, ...step));
    const d = end.map((value, i) => value - origin[i]);
    const length = Math.hypot(...d) || 1;
    return d.map((value) => value / length);
  });
  const direction = [0, 1, 2].flatMap((row) => columns.map((column) => column[row]));
  return { origin, direction };
}
/**
 * Whether an MRI is the one the run used: load_mri's layout of it (size, spacing, permutation
 * and view flips for the run's cutting plane) must equal what the grid recorded.
 * @param {ReturnType<typeof readTransformGrid>} grid
 * @param {ArrayLike<ArrayLike<number>>} affine
 * @param {ArrayLike<number>} dims
 */
export function matchMri(grid, affine, dims) {
  const hint = runMriHint(grid);
  let geometry;
  try {
    geometry = mriViewGeometry(affine, dims, grid.orientation);
  } catch (error) {
    return { ok: false, geometry: null, reason: `This MRI cannot be laid out as the run's ${grid.orientation} volume: ${error.message}${hint}` };
  }
  const problems = [];
  if (geometry.size.some((value, i) => value !== grid.mriSize[i])) problems.push(`grid ${formatSize(geometry.size)}, run ${formatSize(grid.mriSize)}`);
  if (geometry.spacing.some((value, i) => Math.abs(value - grid.mriSpacing[i]) > 1e-4 * Math.max(1, grid.mriSpacing[i]))) {
    problems.push(`spacing ${geometry.spacing.map((v) => v.toFixed(3)).join("×")} mm, run ${grid.mriSpacing.map((v) => v.toFixed(3)).join("×")} mm`);
  }
  if (geometry.permute.some((value, i) => value !== grid.mriPermute[i])) problems.push(`axis order ${geometry.permute.join(",")}, run ${grid.mriPermute.join(",")}`);
  if (geometry.viewFlip.some((value, i) => value !== grid.mriViewFlip[i])) problems.push("its axes point differently");
  // Same voxel grid: the world placement must agree too, to within half a voxel, so a crop of
  // the same shape taken elsewhere (another MRI preparation) is not taken for the run's MRI.
  const placed = affine?.length >= 3 && Array.from(affine).slice(0, 3).every((row) => row?.length >= 4 && Array.from(row).every(Number.isFinite));
  if (!problems.length && placed && (grid.mriOrigin || grid.mriDirection)) {
    const frame = permutedWorldFrame(geometry, affine, dims);
    const tolerance = Math.max(1e-3, 0.5 * Math.min(...grid.mriSpacing));
    if (grid.mriOrigin && frame.origin.some((value, i) => Math.abs(value - grid.mriOrigin[i]) > tolerance)) {
      problems.push(`origin ${formatMm(frame.origin)} mm, run ${formatMm(grid.mriOrigin)} mm (LPS)`);
    }
    if (grid.mriDirection && frame.direction.some((value, i) => Math.abs(value - grid.mriDirection[i]) > 1e-3)) {
      problems.push("its direction cosines differ");
    }
  }
  if (problems.length) return { ok: false, geometry, reason: `This MRI is not the run's MRI: ${problems.join("; ")}.${hint}` };
  return { ok: true, geometry, reason: "" };
}

/** The 1st and 99th percentile of the finite values where mask is set. */
export function robustRange(values, mask, low = 0.01, high = 0.99) {
  const sample = [];
  for (let i = 0; i < values.length; i++) if ((!mask || mask[i]) && Number.isFinite(values[i])) sample.push(values[i]);
  if (!sample.length) return [0, 1];
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor((sample.length - 1) * low)];
  const hi = sample[Math.ceil((sample.length - 1) * high)];
  return [lo, hi > lo ? hi : lo + 1];
}

function windowed(values, mask, invert = false) {
  const [lo, hi] = robustRange(values, mask);
  const scale = 255 / (hi - lo);
  return Uint8Array.from(values, (value) => {
    if (!Number.isFinite(value)) return 0;
    const level = Math.max(0, Math.min(255, Math.round((value - lo) * scale)));
    return invert ? 255 - level : level;
  });
}

/** The MRI sampled on the sheet, windowed over the valid pixels (one byte per canvas pixel). */
export function mriGrey(grid) {
  return windowed(grid.mri, grid.valid);
}

/** Histology windowed over the valid pixels (one byte per canvas pixel). */
export function histoGrey(grid, { invert = false } = {}) {
  return windowed(grid.histo, grid.valid, invert);
}

/** histo_on_surface as RGB greys, windowed over the valid pixels; zero off the sheet. */
export function greyColours(grid, options) {
  const grey = histoGrey(grid, options);
  const colours = new Uint8Array(grid.height * grid.width * 3);
  for (let i = 0; i < grey.length; i++) {
    if (!grid.valid[i]) continue;
    colours[3 * i] = colours[3 * i + 1] = colours[3 * i + 2] = grey[i];
  }
  return colours;
}

/** True when an RGBA image has visible colour rather than equal channels. */
export function isColourImage(rgba) {
  let coloured = 0;
  const pixels = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    const max = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
    const min = Math.min(rgba[i], rgba[i + 1], rgba[i + 2]);
    if (max - min > 12) coloured++;
  }
  return coloured > pixels * 0.005;
}

function apply(matrix4, x, y) {
  return [matrix4[0][0] * x + matrix4[0][1] * y + matrix4[0][3], matrix4[1][0] * x + matrix4[1][1] * y + matrix4[1][3]];
}

/**
 * The stain colour of each sheet pixel, read from a downsampled copy of a slide: canvas →
 * xy_hist_map → A_common_to_hr → A_hr_to_tif (+ crop_origin_xy when the slide is the raw one,
 * recognised by source_shape_hw). `image` is the slide's full size and its preview. The preview
 * is read bilinearly between its pixel centres, clamped to its edge pixels.
 * @returns {{ colours: Uint8Array, coverage: number, frame: string }}
 */
export function stainColours(grid, image) {
  const { width: fullWidth, height: fullHeight, preview } = image;
  const raw = Boolean(grid.cropOriginXy && grid.sourceShapeHw && fullWidth === grid.sourceShapeHw[1] && fullHeight === grid.sourceShapeHw[0]);
  const [ox, oy] = raw ? grid.cropOriginXy : [0, 0];
  const sx = preview.width / fullWidth;
  const sy = preview.height / fullHeight;
  const colours = new Uint8Array(grid.height * grid.width * 3);
  let inside = 0;
  for (let i = 0; i < grid.valid.length; i++) {
    if (!grid.valid[i]) continue;
    const [hx, hy] = apply(grid.commonToHr, grid.xyHist[2 * i], grid.xyHist[2 * i + 1]);
    const [tx, ty] = apply(grid.hrToTif, hx, hy);
    const fx = tx + ox;
    const fy = ty + oy;
    if (!(fx > -0.5 && fy > -0.5 && fx < fullWidth - 0.5 && fy < fullHeight - 0.5)) continue;
    const px = Math.min(preview.width - 1, Math.max(0, (fx + 0.5) * sx - 0.5));
    const py = Math.min(preview.height - 1, Math.max(0, (fy + 0.5) * sy - 0.5));
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const x1 = Math.min(preview.width - 1, x0 + 1);
    const y1 = Math.min(preview.height - 1, y0 + 1);
    const u = px - x0;
    const v = py - y0;
    const a = 4 * (y0 * preview.width + x0);
    const b = 4 * (y0 * preview.width + x1);
    const c = 4 * (y1 * preview.width + x0);
    const d = 4 * (y1 * preview.width + x1);
    for (let k = 0; k < 3; k++) {
      const top = preview.data[a + k] + u * (preview.data[b + k] - preview.data[a + k]);
      const bottom = preview.data[c + k] + u * (preview.data[d + k] - preview.data[c + k]);
      colours[3 * i + k] = Math.round(top + v * (bottom - top));
    }
    inside++;
  }
  return { colours, coverage: inside / grid.validCount, frame: raw ? "raw slide + crop origin" : "slide as loaded" };
}

/** histo2mri.qc's checkerboard tile size, in sheet pixels. */
export const CHECKER_TILE = 24;

/**
 * Whether sheet position (r, c) lies on a histology tile of a checkerboard of `tile` pixels:
 * odd tile parity, as qc.plot_mri_on_sheet (np.where(~checker_mask, histology, MRI)).
 */
export function histologyTile(r, c, tile) {
  return (Math.floor(r / tile) + Math.floor(c / tile)) % 2 === 1;
}

/**
 * The 2D registered sheet as RGBA, row 0 at the top, every mode masked to valid_surf (black
 * outside it): "blend" (histology over MRI with weight), "checkerboard" (histo2mri.qc's: both
 * images are zero outside valid_surf, so the tiles alternate only on the tissue), "mri" (the MRI
 * sampled on the sheet) or "histology" (the histology on the sheet, the right-hand panel).
 */
export function composeSheet(grid, { colours, mri, mode = "blend", weight = 0.5, tile = CHECKER_TILE }) {
  const { width, height, valid } = grid;
  const out = new Uint8ClampedArray(width * height * 4);
  const size = Math.max(1, Math.round(tile) || CHECKER_TILE);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const i = r * width + c;
      const m = mri[i];
      let rgb;
      const histology = valid[i] ? [colours[3 * i], colours[3 * i + 1], colours[3 * i + 2]] : [0, 0, 0];
      if (mode === "mri") rgb = valid[i] ? [m, m, m] : [0, 0, 0];
      else if (mode === "histology") rgb = histology;
      else if (mode === "checkerboard") rgb = !valid[i] ? [0, 0, 0] : histologyTile(r, c, size) ? histology : [m, m, m];
      else rgb = valid[i] ? histology.map((h) => (1 - weight) * m + weight * h) : [0, 0, 0];
      out[4 * i] = rgb[0];
      out[4 * i + 1] = rgb[1];
      out[4 * i + 2] = rgb[2];
      out[4 * i + 3] = 255;
    }
  }
  return out;
}

/**
 * composeSheet's picture resampled for display at outWidth × outHeight pixels; composeSheet stays
 * the per-pixel picture. Sheet pixel (r, c) covers [c, c + 1) × [r, r + 1), and each output pixel
 * reads the sheet at its centre:
 * - histology and MRI are bilinear between sheet-pixel centres, weighted by valid_surf, so no
 *   off-tissue black bleeds into the tissue;
 * - the tissue edge is the 0.5 level of the bilinear valid_surf, which lies on the pixel boundary
 *   along straight runs (corners are cut, notches filled), with coverage ramped over one output
 *   pixel and composited over black, as off the tissue in composeSheet;
 * - checkerboard tiles take histologyTile at the continuous position, so tile edges stay hard.
 * @param {ReturnType<typeof readTransformGrid>} grid
 * @param {{ colours: Uint8Array, mri: Uint8Array, mode?: string, weight?: number, tile?: number }} options as composeSheet
 * @param {number} outWidth
 * @param {number} outHeight
 * @returns {Uint8ClampedArray} RGBA, opaque
 */
export function renderSheet(grid, { colours, mri, mode = "blend", weight = 0.5, tile = CHECKER_TILE }, outWidth, outHeight) {
  const { width, height, valid } = grid;
  const W = Math.max(1, Math.round(outWidth));
  const H = Math.max(1, Math.round(outHeight));
  const out = new Uint8ClampedArray(W * H * 4);
  const size = Math.max(1, Math.round(tile) || CHECKER_TILE);
  const scaleX = W / width;
  const scaleY = H / height;
  // Per output column and row: the sheet position, the sheet pixel left of / above it, the fraction.
  const axis = (count, scale) => {
    const pos = new Float64Array(count);
    const first = new Int32Array(count);
    const frac = new Float64Array(count);
    for (let n = 0; n < count; n++) {
      pos[n] = (n + 0.5) / scale;
      first[n] = Math.floor(pos[n] - 0.5);
      frac[n] = pos[n] - 0.5 - first[n];
    }
    return { pos, first, frac };
  };
  const cols = axis(W, scaleX);
  const rows = axis(H, scaleY);
  const at = (r, c) => (r >= 0 && c >= 0 && r < height && c < width && valid[r * width + c] ? r * width + c : -1);
  const corner = new Int32Array(4);
  const share = new Float64Array(4);
  for (let Y = 0; Y < H; Y++) {
    const r0 = rows.first[Y];
    const fy = rows.frac[Y];
    for (let X = 0; X < W; X++) {
      const c0 = cols.first[X];
      const fx = cols.frac[X];
      const o = 4 * (Y * W + X);
      out[o + 3] = 255;
      corner[0] = at(r0, c0);
      corner[1] = at(r0, c0 + 1);
      corner[2] = at(r0 + 1, c0);
      corner[3] = at(r0 + 1, c0 + 1);
      share[0] = (1 - fx) * (1 - fy);
      share[1] = fx * (1 - fy);
      share[2] = (1 - fx) * fy;
      share[3] = fx * fy;
      const a = corner[0] >= 0 ? 1 : 0;
      const b = corner[1] >= 0 ? 1 : 0;
      const c = corner[2] >= 0 ? 1 : 0;
      const d = corner[3] >= 0 ? 1 : 0;
      const level = share[0] * a + share[1] * b + share[2] * c + share[3] * d;
      if (level <= 0) continue;
      // Coverage: the signed distance to the 0.5 level, in output pixels, plus a half.
      const gx = ((1 - fy) * (b - a) + fy * (d - c)) / scaleX;
      const gy = ((1 - fx) * (c - a) + fx * (d - b)) / scaleY;
      const slope = Math.hypot(gx, gy);
      const alpha = slope > 1e-12 ? Math.min(1, Math.max(0, 0.5 + (level - 0.5) / slope)) : level >= 0.5 ? 1 : 0;
      if (alpha <= 0) continue;
      let m = 0;
      let h0 = 0;
      let h1 = 0;
      let h2 = 0;
      for (let k = 0; k < 4; k++) {
        const i = corner[k];
        if (i < 0) continue;
        const w = share[k] / level;
        m += w * mri[i];
        h0 += w * colours[3 * i];
        h1 += w * colours[3 * i + 1];
        h2 += w * colours[3 * i + 2];
      }
      if (mode === "mri" || (mode === "checkerboard" && !histologyTile(rows.pos[Y], cols.pos[X], size))) h0 = h1 = h2 = m;
      else if (mode !== "histology" && mode !== "checkerboard") {
        h0 = (1 - weight) * m + weight * h0;
        h1 = (1 - weight) * m + weight * h1;
        h2 = (1 - weight) * m + weight * h2;
      }
      out[o] = alpha * h0;
      out[o + 1] = alpha * h1;
      out[o + 2] = alpha * h2;
    }
  }
  return out;
}

/** Mean sheet position of the valid pixels, as an index into load_mri's volume. */
export function sheetCentre(grid) {
  const sum = [0, 0, 0];
  for (let i = 0; i < grid.valid.length; i++) {
    if (!grid.valid[i]) continue;
    for (let k = 0; k < 3; k++) sum[k] += grid.xyz[3 * i + k] * (grid.mriSize[k] - 1);
  }
  return sum.map((value) => value / grid.validCount);
}

/**
 * The slices along the cutting axis (0-based z of grid.mriSize[2]) that the valid sheet spans:
 * the lowest and highest (rounded to the nearest slice) and the mean, as sheetCentre gives it.
 * @param {ReturnType<typeof readTransformGrid>} grid
 * @returns {{ min: number, max: number, centre: number }}
 */
export function sheetSliceSpan(grid) {
  const scale = grid.mriSize[2] - 1;
  let low = Infinity;
  let high = -Infinity;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < grid.valid.length; i++) {
    if (!grid.valid[i]) continue;
    const z = grid.xyz[3 * i + 2] * scale;
    if (z < low) low = z;
    if (z > high) high = z;
    sum += z;
    count++;
  }
  if (!count) throw new Error("The transform grid has no valid sheet pixels.");
  const clamp = (value) => Math.min(grid.mriSize[2] - 1, Math.max(0, value));
  return { min: clamp(Math.round(low)), max: clamp(Math.round(high)), centre: sum / count };
}

// The curved sheet as columns over the cutting plane of load_mri's volume: per (x, y) column, the
// z range [lo, hi] the sheet covers there and the sum of `values` (`channels` per canvas pixel)
// over the samples that hit it (`hits`). The sheet is a height field over the cutting plane: every
// valid canvas quad is sampled finer than half a voxel, each sample marks the voxel nearest to it
// in the column under it, and neighbouring columns are joined so the sheet stays 6-connected.
function traceSheet(grid, values, channels) {
  const [nx, ny, nz] = grid.mriSize;
  const { width, height, valid, xyz } = grid;
  const pos = new Float64Array(width * height * 3);
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    for (let k = 0; k < 3; k++) pos[3 * i + k] = xyz[3 * i + k] * (grid.mriSize[k] - 1);
  }
  const columns = nx * ny;
  const lo = new Int32Array(columns).fill(nz);
  const hi = new Int32Array(columns).fill(-1);
  const sum = new Float64Array(columns * channels);
  const hits = new Uint32Array(columns);
  const sample = new Float64Array(channels);
  const splat = (x, y, z) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || iy < 0 || ix >= nx || iy >= ny || !(z > -0.5 && z < nz - 0.5)) return;
    const column = iy * nx + ix;
    const iz = Math.min(nz - 1, Math.max(0, Math.round(z)));
    if (iz < lo[column]) lo[column] = iz;
    if (iz > hi[column]) hi[column] = iz;
    for (let k = 0; k < channels; k++) sum[channels * column + k] += sample[k];
    hits[column]++;
  };

  for (let r = 0; r + 1 < height; r++) {
    for (let c = 0; c + 1 < width; c++) {
      const corners = [r * width + c, r * width + c + 1, (r + 1) * width + c, (r + 1) * width + c + 1];
      if (!corners.every((i) => valid[i])) continue;
      const [a, b, d, e] = corners;
      let edge = 0;
      for (const [p, q] of [[a, b], [d, e], [a, d], [b, e]]) {
        edge = Math.max(edge, Math.abs(pos[3 * p] - pos[3 * q]), Math.abs(pos[3 * p + 1] - pos[3 * q + 1]));
      }
      const steps = Math.min(MAX_QUAD_STEPS, Math.max(1, Math.ceil(edge / QUAD_STEP)));
      for (let s = 0; s <= steps; s++) {
        const v = s / steps;
        for (let t = 0; t <= steps; t++) {
          const u = t / steps;
          const w = [(1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v];
          const at = (k, data, stride) => w[0] * data[stride * a + k] + w[1] * data[stride * b + k] + w[2] * data[stride * d + k] + w[3] * data[stride * e + k];
          for (let k = 0; k < channels; k++) sample[k] = at(k, values, channels);
          splat(at(0, pos, 3), at(1, pos, 3), at(2, pos, 3));
        }
      }
    }
  }
  // Valid pixels on no full quad (thin rims, single pixels) are marked on their own.
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    for (let k = 0; k < channels; k++) sample[k] = values[channels * i + k];
    splat(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]);
  }

  // Columns touching only at a corner get a shared side neighbour, copied from the first.
  const hit = (x, y) => x >= 0 && y >= 0 && x < nx && y < ny && hits[y * nx + x] > 0;
  const copy = (from, to) => {
    lo[to] = lo[from];
    hi[to] = hi[from];
    for (let k = 0; k < channels; k++) sum[channels * to + k] = sum[channels * from + k] / hits[from];
    hits[to] = 1;
  };
  for (let y = 0; y + 1 < ny; y++) {
    for (let x = 0; x < nx; x++) {
      if (!hit(x, y)) continue;
      if (hit(x + 1, y + 1) && !hit(x + 1, y) && !hit(x, y + 1)) copy(y * nx + x, (y + 1) * nx + x);
      if (hit(x - 1, y + 1) && !hit(x - 1, y) && !hit(x, y + 1)) copy(y * nx + x, (y + 1) * nx + x);
    }
  }
  // Side neighbours must share a z, or the sheet tears where it is steep.
  let zMin = nz;
  let zMax = -1;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const column = y * nx + x;
      if (!hits[column]) continue;
      for (const next of [x + 1 < nx ? column + 1 : -1, y + 1 < ny ? column + nx : -1]) {
        if (next < 0 || !hits[next]) continue;
        if (hi[column] < lo[next]) hi[column] = lo[next];
        else if (hi[next] < lo[column]) hi[next] = lo[column];
      }
    }
  }
  const box = [[nx, -1], [ny, -1], [nz, -1]];
  let voxels = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const column = y * nx + x;
      if (!hits[column]) continue;
      zMin = Math.min(zMin, lo[column]);
      zMax = Math.max(zMax, hi[column]);
      box[0] = [Math.min(box[0][0], x), Math.max(box[0][1], x)];
      box[1] = [Math.min(box[1][0], y), Math.max(box[1][1], y)];
      voxels += hi[column] - lo[column] + 1;
    }
  }
  if (zMax < 0) throw new Error("The sheet does not cross the MRI volume.");
  box[2] = [zMin, zMax];
  return { lo, hi, sum, hits, channels, box, voxels, zRange: [zMin, zMax] };
}

// Where load_mri's voxel (x, y, z) lands in the output: the stored NIfTI grid (`full`), or a box
// of it around the sheet (`tight`, load_mri's box padded by a voxel, through the axis map).
// visit(index, column) is called for every sheet voxel, in column order, with its output index.
function placeSheet(grid, geometry, dims, trace, extent) {
  const origin = [0, 0, 0];
  const size = [dims[0], dims[1], dims[2]];
  if (extent === "tight") {
    geometry.axes.forEach((axis, i) => {
      const first = Math.max(0, trace.box[i][0] - 1);
      const last = Math.min(grid.mriSize[i] - 1, trace.box[i][1] + 1);
      origin[axis] = geometry.reversed[i] ? dims[axis] - 1 - last : first;
      size[axis] = last - first + 1;
    });
  }
  const strides = [1, size[0], size[0] * size[1]];
  // Output index value v along axis i lands at stored voxel (reversed ? dims-1-v : v) - origin.
  const term = geometry.axes.map((axis, i) => {
    const sign = geometry.reversed[i] ? -1 : 1;
    const base = (geometry.reversed[i] ? dims[axis] - 1 : 0) - origin[axis];
    return { base: base * strides[axis], step: sign * strides[axis] };
  });
  const [nx, ny] = grid.mriSize;
  const forEach = (visit) => {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const column = y * nx + x;
        if (!trace.hits[column]) continue;
        const plane2 = term[0].base + term[0].step * x + term[1].base + term[1].step * y + term[2].base;
        for (let z = trace.lo[column]; z <= trace.hi[column]; z++) visit(plane2 + term[2].step * z, column);
      }
    }
  };
  return { origin, size, forEach };
}

/**
 * Rasterise the curved sheet into the MRI's voxel grid as RGBA (alpha 255 on the sheet, 0 off it).
 * The sheet is a height field over the cutting plane: every valid canvas quad is sampled finer
 * than half a voxel, each sample marks the voxel nearest to it in the column under it, and
 * neighbouring columns are joined so the sheet stays 6-connected.
 * @param {ReturnType<typeof readTransformGrid>} grid
 * @param {ReturnType<typeof mriViewGeometry>} geometry the MRI's layout (from matchMri)
 * @param {ArrayLike<number>} dims the stored NIfTI voxel counts
 * @param {Uint8Array} colours RGB per canvas pixel
 * @param {{ extent?: "tight"|"full", reserve?: number }} [options]
 *   `reserve` bytes are left free before the voxels in the same buffer, for a NIfTI header.
 */
export function rasterizeSheet(grid, geometry, dims, colours, { extent = "tight", reserve = 0 } = {}) {
  const trace = traceSheet(grid, colours, 3);
  const { origin, size, forEach } = placeSheet(grid, geometry, dims, trace, extent);
  const length = size[0] * size[1] * size[2] * 4;
  const rgba = new Uint8Array(new ArrayBuffer(reserve + length), reserve, length);
  const { sum, hits } = trace;
  let voxels = 0;
  let last = -1;
  let colour = [0, 0, 0];
  forEach((index, column) => {
    if (column !== last) {
      const n = hits[column];
      colour = [sum[3 * column] / n, sum[3 * column + 1] / n, sum[3 * column + 2] / n].map(Math.round);
      last = column;
    }
    const at = 4 * index;
    rgba[at] = colour[0];
    rgba[at + 1] = colour[1];
    rgba[at + 2] = colour[2];
    rgba[at + 3] = 255;
    voxels++;
  });
  const centre = sheetCentre(grid);
  return { rgba, origin, size, voxels, zRange: trace.zRange, centreVoxel: voxelIndex(geometry, dims, ...centre) };
}

/** voxel → world through a 4×4 (rows) affine. */
export function voxelToWorld(affine, voxel) {
  return [0, 1, 2].map((row) => affine[row][0] * voxel[0] + affine[row][1] * voxel[1] + affine[row][2] * voxel[2] + affine[row][3]);
}

/**
 * The inverse of voxelToWorld: the stored (fractional) voxel index at a world position (mm).
 * NiiVue reports locations in mm and in its own RAS-reoriented voxels, so the app maps the mm
 * back through the affine it placed the MRI with. Returns null for a singular affine.
 * @param {ArrayLike<ArrayLike<number>>} affine Rows of the voxel-to-world matrix.
 * @param {ArrayLike<number>} world
 */
export function worldToVoxel(affine, world) {
  const [[a, b, c], [d, e, f], [g, h, k]] = affine;
  const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inverse = [
    [e * k - f * h, c * h - b * k, b * f - c * e],
    [f * g - d * k, a * k - c * g, c * d - a * f],
    [d * h - e * g, b * g - a * h, a * e - b * d],
  ];
  const offset = [0, 1, 2].map((row) => world[row] - affine[row][3]);
  return inverse.map((row) => (row[0] * offset[0] + row[1] * offset[1] + row[2] * offset[2]) / det);
}

const NIFTI_HEADER_BYTES = 352;

// The 352 header bytes of a single-file NIfTI-1 in `buffer`, as rgbaNifti describes
// them. Returns whether the data are little-endian (a verbatim big-endian header keeps
// its byte order, so the voxels must follow it).
function writeNiftiHeader(buffer, { size, affine, origin, description, sourceHeader, datatype, bitpix }) {
  const bytes = new Uint8Array(buffer, 0, NIFTI_HEADER_BYTES);
  const view = new DataView(buffer, 0, NIFTI_HEADER_BYTES);
  const verbatim = Boolean(sourceHeader) && origin.every((value) => value === 0);
  let little = true;
  if (verbatim) {
    const source = ArrayBuffer.isView(sourceHeader) ? new Uint8Array(sourceHeader.buffer, sourceHeader.byteOffset, sourceHeader.byteLength) : new Uint8Array(sourceHeader);
    if (source.length < 348) throw new Error("The MRI header is incomplete.");
    bytes.set(source.subarray(0, 348));
    little = view.getInt32(0, true) === 348;
    if (!little && view.getInt32(0, false) !== 348) throw new Error("The MRI header is not NIfTI-1.");
    view.setInt16(68, 0, little);
    view.setFloat32(124, 0, little);
    view.setFloat32(128, 0, little);
    bytes.fill(0, 148, 228);
  } else {
    view.setInt32(0, 348, true);
    const spacing = [0, 1, 2].map((column) => Math.hypot(affine[0][column], affine[1][column], affine[2][column]));
    [1, ...spacing, 0, 0, 0, 0].forEach((value, i) => view.setFloat32(76 + 4 * i, value, true));
    view.setUint8(123, 10);
    view.setInt16(252, 0, true);
    view.setInt16(254, 1, true);
    const shift = voxelToWorld(affine, origin);
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 3; column++) view.setFloat32(280 + 16 * row + 4 * column, affine[row][column], true);
      view.setFloat32(280 + 16 * row + 12, shift[row], true);
    }
  }
  [3, size[0], size[1], size[2], 1, 1, 1, 1].forEach((value, i) => view.setInt16(40 + 2 * i, value, little));
  view.setInt16(70, datatype, little);
  view.setInt16(72, bitpix, little);
  view.setFloat32(108, NIFTI_HEADER_BYTES, little);
  view.setFloat32(112, 1, little);
  view.setFloat32(116, 0, little);
  bytes.set(new TextEncoder().encode(description.slice(0, 79)), 148);
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  bytes.fill(0, 348, NIFTI_HEADER_BYTES);
  return little;
}

/**
 * An RGBA32 NIfTI-1 (datatype 2304) of `size` voxels whose voxel (0,0,0) is the MRI's voxel
 * `origin`. On the MRI's whole grid with `sourceHeader` (the MRI's own header bytes), that header
 * is kept verbatim (qform, sform, codes, units) and only the data fields change, so a reader
 * places it exactly as it places the MRI. Otherwise the sform is the given voxel-to-world affine
 * moved to `origin`, and qform is unset so a reader can only take the sform.
 * @param {Uint8Array} rgba
 * @param {number[]} size
 * @param {ArrayLike<ArrayLike<number>>} affine
 * @param {number[]} [origin]
 * @param {{ description?: string, sourceHeader?: ArrayBuffer | ArrayBufferView | null }} [options]
 */
export function rgbaNifti(rgba, size, affine, origin = [0, 0, 0], { description = "histo2mri sheet overlay", sourceHeader = null } = {}) {
  // Voxels rasterised behind a reserved header are used where they are, not copied.
  const inPlace = rgba.byteOffset === NIFTI_HEADER_BYTES && rgba.buffer.byteLength === NIFTI_HEADER_BYTES + rgba.byteLength;
  const buffer = inPlace ? rgba.buffer : new ArrayBuffer(NIFTI_HEADER_BYTES + rgba.length);
  writeNiftiHeader(buffer, { size, affine, origin, description, sourceHeader, datatype: DT_RGBA32, bitpix: 32 });
  if (!inPlace) new Uint8Array(buffer).set(rgba, NIFTI_HEADER_BYTES);
  return buffer;
}
