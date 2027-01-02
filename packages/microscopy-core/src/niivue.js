// DOM-free microscopy-to-NIfTI display-volume builders, micrometre/millimetre spacing geometry,
// percentile display windowing, and discrete/channel colormaps for NiiVue.
import {
  createNiftiFromData,
  createNiftiFromVolume,
  createNiftiHeaderFromVolume,
} from '@neurodesk/webapp-components/file-io/nifti';
import { stemName } from './metadata.js';

export { stemName };

/** Maximum axis length representable in a signed 16-bit NIfTI-1 dim field. */
export const MAX_NIFTI_DIM = 32767;
/** Default largest display extent (mm) when rescaling microscopy volumes for NiiVue. */
export const DISPLAY_EXTENT_MM = 100;
/** Default NiiVue LUT label limit when wrapping arbitrary instance IDs for display. */
export const MAX_DISPLAY_LABELS = 4096;

/** Micrometres per unit of NIfTI `xyzt_units` (bits 0-2): unknown/mm -> 1000, m -> 1e6, µm -> 1. */
export const NIFTI_UNIT_UM = Object.freeze({ 0: 1000, 1: 1e6, 2: 1000, 3: 1 });

const NIFTI2_MAGIC = [0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a];
const DIM_OFFSET = 40;
const PIXDIM_OFFSET = 76;
const XYZT_UNITS = 123;
const QUATERN = 256;
const QOFFSET = 268;
const SROW = 280;

// --- Spacing & Geometry ---

/** Voxel spacing `{ x, y, z }` in micrometres from a parsed NIfTI header. */
export function niftiSpacingUm(header) {
  const factor = NIFTI_UNIT_UM[header.xyztUnits & 7] ?? 1000;
  const [x, y, z] = header.voxelSize.map((value) => Math.abs(value) * factor);
  return { x, y, z };
}

/** Ensures positive fallback spacing (1 µm) for uncalibrated stacks when creating NIfTI views. */
export function resolvedSpacingUm(spacingUm) {
  return {
    x: spacingUm?.x > 0 ? spacingUm.x : 1,
    y: spacingUm?.y > 0 ? spacingUm.y : 1,
    z: spacingUm?.z > 0 ? spacingUm.z : 1,
  };
}

/** Validates that every dimension fits NIfTI-1's signed 16-bit header fields (`1..32767`). */
export function assertValidNiftiDims(dims) {
  const [nz, ny, nx] = dims;
  for (const [axis, value] of [['X', nx], ['Y', ny], ['Z/T', nz]]) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_NIFTI_DIM) {
      throw new Error(`Image ${axis} dimension (${value}) exceeds the supported NIfTI-1 limit (${MAX_NIFTI_DIM}).`);
    }
  }
}

/**
 * NIfTI pixel spacing (mm) for a pixel size `{ x, y, z }` in micrometres.
 * Returns `[sx, sy]` when `dims === 2` (fallback `[1, 1]`) or `[sx, sy, sz]` when `dims === 3`
 * (fallback `[1, 1, 1]`).
 */
export function displaySpacing(pixelSize, dims = 2) {
  const x = pixelSize?.x;
  const y = pixelSize?.y ?? x;
  if (!(x && y)) return dims > 2 ? [1, 1, 1] : [1, 1];
  if (dims > 2) {
    const z = pixelSize?.z ?? x;
    return [x / 1000, y / 1000, z / 1000];
  }
  return [x / 1000, y / 1000];
}

/**
 * Physical voxel spacing `[sx, sy, sz]` in NIfTI units (mm when calibrated in µm, pixel-relative
 * otherwise). Mirrors single-axis XY calibration so pixels stay square.
 * When `preferAnisotropy` is true (Cellpose), 3D Z spacing follows `anisotropy * sx`;
 * otherwise (StarDist), calibrated Z spacing takes precedence over fallback `anisotropy`.
 */
export function resolveVoxelSpacingMm(spacing, { is3d = false, anisotropy = null, preferAnisotropy = false } = {}) {
  const hasX = spacing?.x > 0;
  const hasY = spacing?.y > 0;
  const hasXY = hasX || hasY;
  const unitScale = spacing?.unit === 'micron' ? 1e-3 : 1;
  const sx = hasXY ? (hasX ? spacing.x : spacing.y) * unitScale : 1;
  const sy = hasXY ? (hasY ? spacing.y : spacing.x) * unitScale : 1;
  let sz = 1;
  if (is3d) {
    if (preferAnisotropy) {
      sz = (anisotropy > 0 ? anisotropy : 1) * sx;
    } else if (spacing?.z > 0 && (hasXY || spacing?.unit !== 'micron')) {
      sz = spacing.z * unitScale;
    } else if (anisotropy > 0) {
      sz = anisotropy * sx;
    }
  }
  return [sx, sy, sz];
}

/** Standard microscopy top-origin affine (row 0 drawn at the top, y axis negated). */
export function displayAffine(height, [sx, sy, sz = 1]) {
  return [
    [sx, 0, 0, 0],
    [0, -sy, 0, (height - 1) * sy],
    [0, 0, sz, 0],
    [0, 0, 0, 1],
  ];
}

/** A NIfTI header for a TIFF-ordered `[nx, ny, nz]` grid with top-origin Y-flipped affine. */
export function rasterHeader(dims, spacing) {
  const [nx, ny, nz = 1] = dims;
  const [dx, dy, dz = 1] = spacing;
  return createNiftiHeaderFromVolume({
    hdr: {
      dims: [3, nx, ny, nz, 1, 1, 1, 1],
      pixDims: [1, dx, dy, dz, 1, 1, 1, 1],
      affine: displayAffine(ny, [dx, dy, dz]),
    },
  });
}

/**
 * NIfTI-1 geometry for a `[nz, ny, nx]` stack calibrated in micrometres (y-flipped to match ImageJ,
 * qform quaternion `(1, 0, 0)` with `qfac = -1` matching the sform affine).
 * When `axisKind === "t"` and `nz > 1`, stores frames along `dim[4]` with temporal spacing in
 * seconds and `xyzt_units = mm | sec` (`10`).
 */
export function niftiGeometry(dims, spacingUm, { axisKind = 'z', frameInterval = null, validate = false } = {}) {
  if (validate) assertValidNiftiDims(dims);
  const [nz, ny, nx] = dims;
  const s = validate ? resolvedSpacingUm(spacingUm) : spacingUm;
  const mm = { x: s.x / 1000, y: s.y / 1000, z: s.z / 1000 };
  const isMovie = axisKind === 't' && nz > 1;
  const dt = frameInterval > 0 ? frameInterval : 1;
  return {
    dims: isMovie ? [4, nx, ny, 1, nz, 1, 1, 1] : [3, nx, ny, nz, 1, 1, 1, 1],
    pixDims: isMovie ? [-1, mm.x, mm.y, 1, dt, 0, 0, 0] : [-1, mm.x, mm.y, mm.z, 0, 0, 0, 0],
    xyztUnits: isMovie ? (2 | 8) : 2,
    quatern: [1, 0, 0],
    qoffset: [0, (ny - 1) * mm.y, 0],
    affine: displayAffine(ny, [mm.x, mm.y, isMovie ? 1 : mm.z]),
  };
}

/**
 * Rescales microscopy spacing so the largest extent equals `extentMm` in NiiVue millimetres,
 * preserving aspect ratio; `trueMicrometres` converts NiiVue coordinates back to true µm.
 */
export function displayGeometry([depth, height, width], [dz, dy, dx], extentMm = DISPLAY_EXTENT_MM) {
  const factor = extentMm / Math.max(depth * dz, height * dy, width * dx);
  return { factor, spacing: [dz * factor, dy * factor, dx * factor], top: (height - 1) * dy * factor };
}

/** The true position in micrometres of a NiiVue location in display millimetres. */
export function trueMicrometres(mm, { factor, top }) {
  return [mm[0] / factor, (top - mm[1]) / factor, mm[2] / factor].map((value) => value * 1000);
}

// --- Display Windowing ---

/**
 * Percentile display window `[low, high]` over up to `maxSamples` evenly strided finite samples.
 */
export function displayWindow(data, {
  lowPercentile = 0.01,
  highPercentile = 0.995,
  maxSamples = 100000,
  excludeZero = false,
} = {}) {
  const step = Math.max(1, Math.floor(data.length / maxSamples));
  const sample = [];
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (excludeZero && v === 0) continue;
    sample.push(v);
  }
  sample.sort((a, b) => a - b);
  if (!sample.length) return [0, 1];
  const low = sample[Math.floor(lowPercentile * (sample.length - 1))];
  const high = sample[Math.floor(highPercentile * (sample.length - 1))];
  if (high > low) return [low, high];
  const fallbackHigh = sample[sample.length - 1] > sample[0] ? sample[sample.length - 1] : sample[0] + 1;
  return [sample[0], fallbackHigh];
}

// --- NIfTI Buffer & File Builders ---

/**
 * Encodes a float32 `[nz, ny, nx]` stack (or 2D+T movie) as an uncompressed NIfTI-1 ArrayBuffer
 * whose qform and sform agree (`niftiGeometry`).
 */
export function stackNifti(data, dims, spacingUm, options = {}) {
  const geometry = niftiGeometry(dims, spacingUm, options);
  const buffer = createNiftiFromVolume({
    hdr: geometry,
    img: data instanceof Float32Array ? data : Float32Array.from(data),
  });
  const view = new DataView(buffer);
  if (options.axisKind === 't' && dims[0] > 1) {
    geometry.dims.forEach((value, i) => view.setInt16(DIM_OFFSET + 2 * i, value, true));
    geometry.pixDims.forEach((value, i) => view.setFloat32(PIXDIM_OFFSET + 4 * i, value, true));
    view.setUint8(XYZT_UNITS, geometry.xyztUnits);
  }
  geometry.quatern.forEach((value, i) => view.setFloat32(QUATERN + 4 * i, value, true));
  geometry.qoffset.forEach((value, i) => view.setFloat32(QOFFSET + 4 * i, value, true));
  return buffer;
}

/** Convenience wrapper returning `stackNifti(...)` as a `File`. */
export function stackNiftiFile(name, data, dims, spacingUm, options = {}) {
  return new File([stackNifti(data, dims, spacingUm, options)], name, { type: 'application/octet-stream' });
}

/**
 * Updates the voxel size of a NIfTI-1 or NIfTI-2 buffer in place, rescaling pixdim 1-3 and sform
 * columns while preserving orientation, origin and qform/sform codes.
 */
export function setNiftiSpacing(buffer, spacingUm) {
  const view = new DataView(buffer);
  const hdrLe = view.getInt32(0, true);
  const hdrBe = view.getInt32(0, false);
  if (hdrLe === 540 || hdrBe === 540) {
    const littleEndian = hdrLe === 540;
    const factor = NIFTI_UNIT_UM[view.getInt32(500, littleEndian) & 7] ?? 1000;
    const sformCode = view.getInt32(348, littleEndian);
    ['x', 'y', 'z'].forEach((axis, column) => {
      const size = spacingUm[axis] / factor;
      view.setFloat64(112 + 8 * column, size, littleEndian);
      if (sformCode > 0) {
        const at = [0, 1, 2].map((row) => 400 + 32 * row + 8 * column);
        const norm = Math.hypot(...at.map((offset) => view.getFloat64(offset, littleEndian)));
        if (norm > 0) {
          for (const offset of at) {
            view.setFloat64(offset, (view.getFloat64(offset, littleEndian) * size) / norm, littleEndian);
          }
        }
      }
    });
    return buffer;
  }
  const littleEndian = hdrLe === 348;
  const factor = NIFTI_UNIT_UM[view.getUint8(123) & 7] ?? 1000;
  ['x', 'y', 'z'].forEach((axis, column) => {
    const size = spacingUm[axis] / factor;
    view.setFloat32(80 + 4 * column, size, littleEndian);
    const at = [0, 1, 2].map((row) => SROW + 16 * row + 4 * column);
    const norm = Math.hypot(...at.map((offset) => view.getFloat32(offset, littleEndian)));
    if (norm > 0) {
      for (const offset of at) {
        view.setFloat32(offset, (view.getFloat32(offset, littleEndian) * size) / norm, littleEndian);
      }
    }
  });
  return buffer;
}

/**
 * Writes a Float32 NIfTI-2 ArrayBuffer preserving qform and sform verbatim (rescaling spacing
 * only when `spacingOverrideUm` is supplied).
 */
export function createFloat32Nifti2(data, meta, spacingOverrideUm = null) {
  const f32 = data instanceof Float32Array ? data : Float32Array.from(data);
  const [nx, ny, nz] = [meta.nx, meta.ny, meta.nz];
  const buf = new ArrayBuffer(544 + f32.byteLength);
  const v = new DataView(buf);
  v.setInt32(0, 540, true);
  new Uint8Array(buf, 4, 8).set(NIFTI2_MAGIC);
  v.setInt16(12, 16, true);
  v.setInt16(14, 32, true);
  v.setBigInt64(16, 3n, true);
  v.setBigInt64(24, BigInt(nx), true);
  v.setBigInt64(32, BigInt(ny), true);
  v.setBigInt64(40, BigInt(nz), true);
  for (let i = 0; i < 4; i += 1) v.setBigInt64(48 + i * 8, 1n, true);

  const pixDims = meta.pixDims.slice(0, 8);
  const srow = meta.srow.map((r) => r.slice());
  for (let i = 0; i < 8; i += 1) v.setFloat64(104 + i * 8, pixDims[i] ?? 0, true);
  v.setBigInt64(168, 544n, true);
  v.setFloat64(176, 1, true);
  v.setFloat64(184, 0, true);
  v.setInt32(344, meta.qformCode, true);
  v.setInt32(348, meta.sformCode, true);
  for (let i = 0; i < 3; i += 1) v.setFloat64(352 + i * 8, meta.quatern[i], true);
  for (let i = 0; i < 3; i += 1) v.setFloat64(376 + i * 8, meta.qoffset[i], true);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) v.setFloat64(400 + (r * 4 + c) * 8, srow[r][c], true);
  }
  v.setInt32(500, meta.xyztUnits, true);
  new Uint8Array(buf, 544).set(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
  return spacingOverrideUm ? setNiftiSpacing(buf, spacingOverrideUm) : buf;
}

/**
 * A 2D image, 3D stack, or 2D+T movie as a windowed NIfTI File for NiiVue.
 * Accepts either `{ width, height, planes, frames }` or `{ shape: [nx, ny(, nz)] }`.
 */
export function displayNifti(name, data, {
  width,
  height,
  planes = 1,
  frames = 1,
  shape = null,
  spacing = [1, 1, 1],
  frameInterval = 1,
  window = displayWindow(data),
} = {}) {
  const nx = shape ? shape[0] : width;
  const ny = shape ? shape[1] : height;
  const nz = shape ? (shape[2] ?? 1) : planes;
  const [sx, sy, sz = 1] = spacing;
  const isMovie = frames > 1;
  const dims = [isMovie ? 4 : 3, nx, ny, nz, frames, 1, 1, 1];
  const pixDims = [1, sx, sy, sz, isMovie ? frameInterval : 1, 1, 1, 1];
  const header = createNiftiHeaderFromVolume({ hdr: { dims, pixDims, affine: displayAffine(ny, [sx, sy, sz]) } });
  const outDims = isMovie ? [nx, ny, nz, frames] : [nx, ny, nz];
  const buffer = createNiftiFromData(data, header, {
    dims: outDims,
    preserveScaling: true,
    calMin: window[0],
    calMax: window[1],
    clampCalMax: false,
  });
  return new File([buffer], name, { type: 'application/octet-stream' });
}

/** A 2D or 3D scalar image as a NIfTI File with top-origin Y-flipped affine. */
export function niftiFile(image, data, name, depth = 1, spacing = [1, 1, 1]) {
  const { width, height } = image;
  const [sx, sy, sz = 1] = spacing;
  const buffer = createNiftiFromVolume({
    dims: [width, height, depth],
    img: data,
    hdr: {
      dims: [3, width, height, depth, 1, 1, 1, 1],
      pixDims: [1, sx, sy, sz, 1, 1, 1, 1],
      affine: displayAffine(height, [sx, sy, sz]),
    },
  });
  return new File([buffer], name, { type: 'application/octet-stream' });
}

/**
 * Encodes packed RGBA bytes (`Uint8Array` of `width * height * 4`) into an RGBA32 NIfTI-1 File
 * (datatype 2304, bitpix 32) with top-origin Y-flipped affine.
 */
export function buildRgbaNiftiFile(width, height, rgba, name, spacing = [1, 1, 1]) {
  const [sx, sy] = spacing;
  const count = width * height;
  const template = createNiftiFromVolume({
    dims: [width, height, 1],
    img: new Uint8Array(count),
    hdr: {
      dims: [3, width, height, 1, 1, 1, 1, 1],
      pixDims: [1, sx, sy, 1, 1, 1, 1, 1],
      affine: displayAffine(height, [sx, sy, 1]),
    },
  });
  const out = new Uint8Array(352 + rgba.length);
  out.set(new Uint8Array(template, 0, 352));
  const view = new DataView(out.buffer);
  view.setInt16(70, 2304, true); // DT_RGBA32
  view.setInt16(72, 32, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setFloat32(124, 0, true);
  view.setFloat32(128, 0, true);
  out.set(rgba, 352);
  return new File([out], name, { type: 'application/octet-stream' });
}

/**
 * Encodes 3 planar RGB channels (`planes` of `{ data }`) as an RGBA32 NIfTI-1 File for NiiVue.
 */
export function rgbaNiftiFile(image, planes, name, spacing = [1, 1, 1], { scaleUnitInterval = false } = {}) {
  const { width, height } = image;
  const count = width * height;
  const [r, g, b] = planes.map((item) => item.data);
  let peak = scaleUnitInterval ? 0 : 255;
  for (let i = 0; i < count; i += 1) {
    if (r[i] > peak) peak = r[i];
    if (g[i] > peak) peak = g[i];
    if (b[i] > peak) peak = b[i];
  }
  const scale = peak > 255 ? 255 / peak : (scaleUnitInterval && peak > 0 && peak <= 1 ? 255 : 1);
  const rgba = new Uint8Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    rgba[4 * i] = Math.round(Math.max(0, r[i]) * scale);
    rgba[4 * i + 1] = Math.round(Math.max(0, g[i]) * scale);
    rgba[4 * i + 2] = Math.round(Math.max(0, b[i]) * scale);
    rgba[4 * i + 3] = 255;
  }
  return buildRgbaNiftiFile(width, height, rgba, name, spacing);
}

/** A NIfTI-1 File of one channel's `[depth, height, width]` stack with `[dz, dy, dx]` mm spacing. */
export function channelNifti(data, [depth, height, width], [dz, dy, dx], name) {
  const header = rasterHeader([width, height, depth], [dx, dy, dz]);
  return new File([createNiftiFromData(data, header, { dims: [width, height, depth] })], name, { type: 'application/octet-stream' });
}

/**
 * Build a NIfTI-1 ArrayBuffer from `(z, y, x)` or `(y, x)` data with nanometre voxel sizes
 * (`voxelNm = [dz, dy, dx]`), keeping qform and sform identical and validating float32 bounds.
 */
export function niftiBufferNm(image, voxelNm) {
  const [nz, ny, nx] = image.shape.length === 3 ? image.shape : [1, ...image.shape];
  const [dz, dy, dx] = voxelNm.map((nm) => {
    const mm = nm / 1e6;
    const f32 = Math.fround(mm);
    if (!Number.isFinite(f32) || !(f32 > 0)) {
      throw new Error(`Voxel size ${nm} nm (${mm} mm) is not representable as a positive finite float32 in NIfTI-1.`);
    }
    return mm;
  });
  const yOffset = (ny - 1) * dy;
  if (!Number.isFinite(Math.fround(yOffset))) {
    throw new Error(`NIfTI-1 y-offset (${yOffset} mm) overflows float32 for height ${ny} and spacing ${dy} mm.`);
  }
  const affine = displayAffine(ny, [dx, dy, dz]);
  const buffer = createNiftiFromVolume({
    hdr: { dims: [3, nx, ny, nz, 1, 1, 1, 1], pixDims: [-1, dx, dy, dz, 1, 1, 1, 1], affine },
    img: image.data,
  });
  const view = new DataView(buffer);
  view.setFloat32(QUATERN, 1, true);
  view.setFloat32(QUATERN + 4, 0, true);
  view.setFloat32(QUATERN + 8, 0, true);
  view.setFloat32(QOFFSET, 0, true);
  view.setFloat32(QOFFSET + 4, yOffset, true);
  view.setFloat32(QOFFSET + 8, 0, true);
  return buffer;
}

/** Convenience File wrapper around `niftiBufferNm`. */
export function niftiFileNm(image, voxelNm, name) {
  return new File([niftiBufferNm(image, voxelNm)], name, { type: 'application/octet-stream' });
}

// --- Colormaps (for @neurodesk/webapp-components/viewer/labelColormap.js) ---

export function hslToRgb(hue, saturation, lightness) {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  const [r, g, b] = hue < 60
    ? [chroma, x, 0]
    : hue < 120
      ? [x, chroma, 0]
      : hue < 180
        ? [0, chroma, x]
        : hue < 240
          ? [0, x, chroma]
          : hue < 300
            ? [x, 0, chroma]
            : [chroma, 0, x];
  return [r, g, b].map((value) => Math.round(255 * (value + m)));
}

export function hsvToRgb(hue, saturation, value) {
  const c = value * saturation;
  const h = hue / 60;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const [r, g, b] = h < 1
    ? [c, x, 0]
    : h < 2
      ? [x, c, 0]
      : h < 3
        ? [0, c, x]
        : h < 4
          ? [0, x, c]
          : h < 5
            ? [x, 0, c]
            : [c, 0, x];
  const m = value - c;
  return [r, g, b].map((channel) => Math.round((channel + m) * 255));
}

/**
 * Golden-angle NiiVue label colormap for labels `1…count`; label 0 is transparent.
 * Pass to `applyLabelColormap` from `@neurodesk/webapp-components/ui`.
 */
export function labelColormap(count, {
  saturation = 0.75,
  lightness = 0.55,
  maxLabels = Infinity,
  colorSpace = 'hsl',
  value = 1,
  labelPrefix = null,
  backgroundLabel = null,
} = {}) {
  const capped = Math.min(Math.max(0, Math.trunc(count || 0)), maxLabels);
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = labelPrefix !== null || backgroundLabel !== null ? [backgroundLabel ?? ''] : null;
  for (let id = 1; id <= capped; id += 1) {
    const hue = (id * 137.508) % 360;
    const [r, g, b] = colorSpace === 'hsv'
      ? hsvToRgb(hue, saturation, value)
      : hslToRgb(hue, saturation, lightness);
    R.push(r);
    G.push(g);
    B.push(b);
    A.push(255);
    I.push(id);
    if (labels) labels.push(`${labelPrefix ?? ''}${id}`);
  }
  return labels ? { R, G, B, A, I, labels } : { R, G, B, A, I };
}

/** Label colormap for ROI IDs `1…count` using golden-angle HSV hues, with `"background"` / `"ROI k"` labels. */
export function roiColormap(count) {
  return labelColormap(count, {
    colorSpace: 'hsv',
    saturation: 0.75,
    value: 1,
    labelPrefix: 'ROI ',
    backgroundLabel: 'background',
  });
}

/** Map arbitrary positive instance IDs into `[1, maxLabels]` for NiiVue LUT texture limits. */
export function displayLabels(labels, maxLabels = MAX_DISPLAY_LABELS) {
  const out = new Float32Array(labels.length);
  for (let i = 0; i < labels.length; i += 1) {
    const id = labels[i];
    out[i] = id > 0 ? ((id - 1) % maxLabels) + 1 : 0;
  }
  return out;
}

/** Dark-to-bright ramp colormap for iso-intensity field zones (`0, step, …, 100 %`). */
export function zoneColormap(step) {
  const count = Math.round(100 / step) + 1;
  const map = { R: [0], G: [0], B: [0], A: [0], I: [0], labels: [''] };
  for (let k = 0; k < count; k += 1) {
    const t = count > 1 ? k / (count - 1) : 1;
    map.R.push(Math.round(30 + 225 * t));
    map.G.push(Math.round(20 + 200 * t ** 1.5));
    map.B.push(Math.round(90 * (1 - t)));
    map.A.push(255);
    map.I.push(k + 1);
    map.labels.push(`${Math.round(k * step)}%`);
  }
  return map;
}

const CHANNEL_COLORMAPS = Object.freeze({ FF0000: 'red', '00FF00': 'green', '0000FF': 'blue' });

/** NiiVue colormap name for an OME/omero hex colour (`red`, `green`, `blue`, else `gray`). */
export function channelColormap(color) {
  return CHANNEL_COLORMAPS[String(color).toUpperCase()] ?? 'gray';
}

/** NiiVue label colormap for the non-zero indices present in an indexed atlas label volume. */
export function indexedLabelColormap(table, labels) {
  const present = new Set(labels);
  present.delete(0);
  const indices = [...present].sort((a, b) => a - b);
  const rows = indices.map((index) => table.byIndex.get(index));
  return {
    R: [0, ...rows.map((s) => s.rgb[0])],
    G: [0, ...rows.map((s) => s.rgb[1])],
    B: [0, ...rows.map((s) => s.rgb[2])],
    A: [0, ...rows.map(() => 255)],
    I: [0, ...indices],
    labels: ['', ...rows.map((s) => `${s.acronym} · ${s.name}`)],
  };
}
