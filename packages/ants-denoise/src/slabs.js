// DenoiseImage on several workers: the image is cut into z-slabs, each with a halo of its
// neighbours' slices, the slabs are denoised at once (one single-threaded module each) and their
// interiors are joined.
//
// Why the voxels match: the adaptive non-local means filter gives each voxel a value that depends
// on the input within a fixed reach (local mean and variance of radius 1, the search radius, two
// patch radii, and for the Rician model ITK's DiscreteGaussianImageFilter of variance 2 mm² on the
// bias image, whose GaussianOperator caps its half-width at 32 voxels) and on one global number,
// the input's maximum. haloSlices() is beyond that reach, and a slab without the maximum gets it
// in its outermost halo slice, a halo away from anything kept. On axis-aligned volumes with dyadic
// z-spacing and origin (e.g. 0.5, 1, 1.5, 2 mm) the joined output is byte-identical to one call;
// on oblique grids or non-dyadic spacings/origins, DenoiseImage.cxx's final float32
// ResampleImageFilter can differ by float32 resampling rounding (typically < 1e-5 relative error)
// because index-to-point rounding depends on slab-local z numbering.
//
// The module's ITK threads cannot do this: the pinned ITK-Wasm toolchain builds ITK without
// threads, and native ITK threads add to shared voxels without locks (see the README).
import { inflateNifti } from './index.js';

const HEADER_BYTES = 348;
const NIFTI1_MAGIC = [0x6e, 0x2b, 0x31, 0x00]; // "n+1\0" (single-file NIfTI-1)
// NIfTI-1 datatype codes the slabs handle: bytes per voxel and the DataView accessor.
const TYPES = {
  2: [1, 'Uint8'], 4: [2, 'Int16'], 8: [4, 'Int32'], 16: [4, 'Float32'], 64: [8, 'Float64'],
  256: [1, 'Int8'], 512: [2, 'Uint16'], 768: [4, 'Uint32'],
};
// NIfTI-1 spatial unit codes (xyzt_units & 0x07) converted to millimetres, matching itkNiftiImageIO.
const XYZ_UNIT_TO_MM = { 1: 1e3, 2: 1, 3: 1e-3 };

/**
 * Slices of halo for these settings: two patch radii and the search radius on each side of a
 * patch centre, the local mean and variance radius, and (unless noiseModel is explicitly
 * 'Gaussian') the Rician bias smoothing (variance 2 mm², up to four standard deviations, capped at
 * ITK's default GaussianOperator half-width of 32 voxels) along z in millimetres, with margin.
 */
export function haloSlices({ patchRadius = 1, searchRadius = 2, spacingZ = 1, noiseModel = 'Rician' } = {}) {
  const patch = Math.ceil(Math.max(0, Number.isFinite(patchRadius) ? patchRadius : 1));
  const search = Math.ceil(Math.max(0, Number.isFinite(searchRadius) ? searchRadius : 2));
  const z = Number.isFinite(spacingZ) && spacingZ > 0 ? spacingZ : 1;
  const gaussian = noiseModel === 'Gaussian' ? 0 : Math.min(Math.ceil((4 * Math.SQRT2) / z), 32);
  return 4 * patch + 2 * search + 2 + gaussian;
}

/**
 * The slabs for `slices` z-slices and at most `parts` workers: [{ start, end, from, to }], with
 * [start, end) the interior and [from, to) the slices denoised. A slab keeps at least two halos of
 * interior, below which the halo costs more than it saves.
 */
export function planSlabs(slices, parts, halo) {
  const safeHalo = Number.isFinite(halo) && halo > 0 ? Math.ceil(halo) : 1;
  const count = Math.max(1, Math.min(Math.floor(parts) || 1, Math.floor(slices / (2 * safeHalo))));
  return Array.from({ length: count }, (_, k) => {
    const start = Math.round((k * slices) / count);
    const end = Math.round(((k + 1) * slices) / count);
    return { start, end, from: Math.max(0, start - safeHalo), to: Math.min(slices, end + safeHalo) };
  });
}

/** The parts of a single-file NIfTI-1 image the slabs need, or null for anything else. */
export function niftiLayout(bytes) {
  if (!bytes || bytes.length < HEADER_BYTES) return null;
  for (let i = 0; i < 4; i++) {
    if (bytes[344 + i] !== NIFTI1_MAGIC[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getInt32(0, true) === HEADER_BYTES;
  if (!little && view.getInt32(0, false) !== HEADER_BYTES) return null;
  const dim = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + 2 * i, little));
  if (dim[0] < 3 || dim[0] > 7 || dim.slice(4, dim[0] + 1).some((d) => d > 1)) return null;
  const datatype = view.getInt16(70, little);
  const type = TYPES[datatype];
  if (!type) return null;
  const rawOffset = view.getFloat32(108, little);
  if (!Number.isFinite(rawOffset)) return null;
  const offset = Math.floor(rawOffset);
  if (offset < HEADER_BYTES) return null;
  const [nx, ny, nz] = [dim[1], dim[2], dim[3]];
  if (nx <= 0 || ny <= 0 || nz <= 0) return null;
  if (bytes.length < offset + nx * ny * nz * type[0]) return null;
  const slope = view.getFloat32(112, little);
  const unitScale = XYZ_UNIT_TO_MM[bytes[123] & 0x07] ?? 1;
  const pixdimZ = Math.abs(view.getFloat32(88, little));
  let sformZ = 0;
  if (view.getInt16(254, little) > 0) {
    sformZ = Math.hypot(view.getFloat32(288, little), view.getFloat32(304, little), view.getFloat32(320, little));
  }
  const validPixdimZ = Number.isFinite(pixdimZ) && pixdimZ > 0 ? pixdimZ : 0;
  const validSformZ = Number.isFinite(sformZ) && sformZ > 0 ? sformZ : 0;
  const rawSpacingZ = validPixdimZ && validSformZ ? Math.min(validPixdimZ, validSformZ) : (validSformZ || validPixdimZ || 1);
  return {
    little, nx, ny, nz, offset, bytesPer: type[0],
    read: `get${type[1]}`, write: `set${type[1]}`,
    isFloat: datatype === 16 || datatype === 64,
    spacingZ: rawSpacingZ * unitScale,
    negativeSlope: Number.isFinite(slope) && slope < 0,
  };
}

/** Slices [from, to) as a NIfTI-1 file: the header with dim[3] and the origin moved, then the slices. */
export function cutSlab(bytes, layout, from, to) {
  const { little, nx, ny, offset, bytesPer } = layout;
  const plane = nx * ny * bytesPer;
  const out = new Uint8Array(offset + (to - from) * plane);
  out.set(bytes.subarray(0, offset));
  out.set(bytes.subarray(offset + from * plane, offset + to * plane), offset);
  const view = new DataView(out.buffer);
  view.setInt16(46, to - from, little);
  // Each transform's translation moves by `from` times its z column: the sform's third column, and
  // for the qform the rotation's third column (NIfTI-1 quaternion, with nifti1_io's near-180°
  // normalization) times qfac and pixdim[3].
  if (view.getInt16(254, little) > 0) {
    for (let row = 0; row < 3; row++) {
      const at = 280 + 16 * row;
      view.setFloat32(at + 12, view.getFloat32(at + 12, little) + from * view.getFloat32(at + 8, little), little);
    }
  }
  if (view.getInt16(252, little) > 0) {
    let [b, c, d] = [256, 260, 264].map((at) => view.getFloat32(at, little));
    let a = 1 - b * b - c * c - d * d;
    if (a < 1e-7) {
      const norm = Math.hypot(b, c, d);
      if (norm > 0) {
        b /= norm;
        c /= norm;
        d /= norm;
      }
      a = 0;
    } else {
      a = Math.sqrt(a);
    }
    const qfac = view.getFloat32(76, little) < 0 ? -1 : 1;
    const step = qfac * view.getFloat32(88, little);
    const column = [2 * (b * d + a * c), 2 * (c * d - a * b), a * a + d * d - b * b - c * c];
    column.forEach((value, row) => view.setFloat32(268 + 4 * row, view.getFloat32(268 + 4 * row, little) + from * value * step, little));
  }
  return out;
}

// The stored value that reads as the largest intensity (the smallest one when scl_slope < 0),
// or null if a floating-point slice contains NaN or ±Infinity.
function extreme(bytes, layout, from, to) {
  const { little, nx, ny, offset, bytesPer, read, negativeSlope, isFloat } = layout;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let best = negativeSlope ? Infinity : -Infinity;
  for (let i = from * nx * ny, end = to * nx * ny; i < end; i++) {
    const v = view[read](offset + i * bytesPer, little);
    if (isFloat && !Number.isFinite(v)) return null;
    if (negativeSlope ? v < best : v > best) best = v;
  }
  return best;
}

function validPositiveInt(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 1);
}

/**
 * Denoises a 3D NIfTI-1 image in z-slabs, up to `parts` at once. `denoise({ image, mask })` runs
 * one DenoiseImage (a worker) on NIfTI bytes and resolves with its NIfTI output; `settings` must
 * match the denoise settings it passes to DenoiseImage and is used here only to size the halo.
 * Resolves with the joined output: byte-identical to a single call on axis-aligned volumes with
 * dyadic z-spacing and origin, and within float32 resampling rounding (typically < 1e-5 relative
 * error) on oblique grids or non-dyadic spacings/origins. Callers own worker cancellation and
 * cleanup if any slab fails or the user cancels. An image too thin for two slabs, a shrink factor
 * other than 1, non-finite float voxels, invalid radii, or a file the slabs do not handle
 * (NIfTI-2, 4D, unusual datatypes) goes to one call unchanged.
 */
export async function denoiseInSlabs({ image, mask = null, parts, settings = {}, denoise }) {
  const bytes = await inflateNifti(image);
  const maskBytes = mask ? await inflateNifti(mask) : null;
  const layout = niftiLayout(bytes);
  const maskLayout = maskBytes && niftiLayout(maskBytes);
  const whole = () => denoise({ image, mask });
  if (
    !layout ||
    (settings.shrinkFactor ?? 1) !== 1 ||
    !validPositiveInt(settings.patchRadius) ||
    !validPositiveInt(settings.searchRadius)
  ) {
    return whole();
  }
  if (maskBytes && (!maskLayout || maskLayout.nx !== layout.nx || maskLayout.ny !== layout.ny || maskLayout.nz !== layout.nz)) {
    return whole();
  }
  const halo = haloSlices({ ...settings, spacingZ: layout.spacingZ });
  const slabs = planSlabs(layout.nz, parts, halo);
  if (slabs.length === 1) return whole();
  const maximum = extreme(bytes, layout, 0, layout.nz);
  if (maximum === null) return whole();
  const rawOutputs = await Promise.all(slabs.map(({ from, to }) => {
    const slab = cutSlab(bytes, layout, from, to);
    if (extreme(bytes, layout, from, to) !== maximum) {
      const z = to < layout.nz ? to - from - 1 : 0;
      new DataView(slab.buffer)[layout.write](layout.offset + z * layout.nx * layout.ny * layout.bytesPer, maximum, layout.little);
    }
    return denoise({ image: slab, mask: maskBytes && cutSlab(maskBytes, maskLayout, from, to) });
  }));
  const outputs = await Promise.all(rawOutputs.map((out) => inflateNifti(out)));
  const layouts = outputs.map((out) => niftiLayout(out));
  // The first slab starts at slice 0, so its header is the whole output's but for dim[3].
  const first = layouts[0];
  if (!first || first.nx !== layout.nx || first.ny !== layout.ny) {
    throw new Error('Slab denoising: DenoiseImage wrote a file it cannot read back.');
  }
  const plane = first.nx * first.ny * first.bytesPer;
  const joined = new Uint8Array(first.offset + layout.nz * plane);
  joined.set(outputs[0].subarray(0, first.offset));
  new DataView(joined.buffer).setInt16(46, layout.nz, first.little);
  slabs.forEach(({ start, end, from, to }, k) => {
    const part = layouts[k];
    if (
      !part || part.nx !== first.nx || part.ny !== first.ny || part.nz !== to - from ||
      part.bytesPer !== first.bytesPer || part.read !== first.read || part.little !== first.little
    ) {
      throw new Error(`Slab denoising: slab ${k} output does not match the expected geometry.`);
    }
    joined.set(
      outputs[k].subarray(part.offset + (start - from) * plane, part.offset + (end - from) * plane),
      first.offset + start * plane,
    );
  });
  return joined;
}
