// DenoiseImage on several workers with the one-worker result: the image is cut into z-slabs, each
// with a halo of its neighbours' slices, the slabs are denoised at once (one single-threaded
// module each) and their interiors are joined.
//
// Why the voxels are the same: the adaptive non-local means filter gives each voxel a value that
// depends on the input within a fixed reach (local mean and variance of radius 1, the search
// radius, two patch radii, and for the Rician model a Gaussian of variance 2 mm² on the bias
// image) and on one global number, the input's maximum. haloSlices() is beyond that reach, and a
// slab without the maximum gets it in its outermost halo slice, a halo away from anything kept.
// The module's ITK threads cannot do this: the pinned ITK-Wasm toolchain builds ITK without
// threads, and native ITK threads add to shared voxels without locks (see the README).
import { inflateNifti } from './index.js';

const HEADER_BYTES = 348;
// NIfTI-1 datatype codes the slabs handle: bytes per voxel and the DataView accessor.
const TYPES = {
  2: [1, 'Uint8'], 4: [2, 'Int16'], 8: [4, 'Int32'], 16: [4, 'Float32'], 64: [8, 'Float64'],
  256: [1, 'Int8'], 512: [2, 'Uint16'], 768: [4, 'Uint32'],
};

/**
 * Slices of halo for these settings: two patch radii and the search radius on each side of a
 * patch centre, the local mean and variance radius, and the Rician bias smoothing (variance 2 mm²,
 * about four standard deviations) along z, with margin.
 */
export function haloSlices({ patchRadius = 1, searchRadius = 2, spacingZ = 1 } = {}) {
  const gaussian = Math.ceil((4 * Math.SQRT2) / spacingZ);
  return 4 * patchRadius + 2 * searchRadius + 2 + Math.min(gaussian, 16);
}

/**
 * The slabs for `slices` z-slices and at most `parts` workers: [{ start, end, from, to }], with
 * [start, end) the interior and [from, to) the slices denoised. A slab keeps at least two halos of
 * interior, below which the halo costs more than it saves.
 */
export function planSlabs(slices, parts, halo) {
  const count = Math.max(1, Math.min(Math.floor(parts) || 1, Math.floor(slices / (2 * halo))));
  return Array.from({ length: count }, (_, k) => {
    const start = Math.round((k * slices) / count);
    const end = Math.round(((k + 1) * slices) / count);
    return { start, end, from: Math.max(0, start - halo), to: Math.min(slices, end + halo) };
  });
}

/** The parts of a NIfTI-1 file the slabs need, or null for anything else (NIfTI-2, 4D, other types). */
export function niftiLayout(bytes) {
  if (bytes.length < HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getInt32(0, true) === HEADER_BYTES;
  if (!little && view.getInt32(0, false) !== HEADER_BYTES) return null;
  const dim = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + 2 * i, little));
  if (dim[0] < 3 || dim.slice(4, dim[0] + 1).some((d) => d > 1)) return null;
  const type = TYPES[view.getInt16(70, little)];
  if (!type) return null;
  const offset = Math.floor(view.getFloat32(108, little));
  const [nx, ny, nz] = [dim[1], dim[2], dim[3]];
  if (bytes.length < offset + nx * ny * nz * type[0]) return null;
  const slope = view.getFloat32(112, little);
  return { little, nx, ny, nz, offset, bytesPer: type[0], read: `get${type[1]}`, write: `set${type[1]}`, spacingZ: Math.abs(view.getFloat32(88, little)) || 1, negativeSlope: slope < 0 };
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
  // for the qform the rotation's third column (NIfTI-1 quaternion) times qfac and pixdim[3].
  if (view.getInt16(254, little) > 0) {
    for (let row = 0; row < 3; row++) {
      const at = 280 + 16 * row;
      view.setFloat32(at + 12, view.getFloat32(at + 12, little) + from * view.getFloat32(at + 8, little), little);
    }
  }
  if (view.getInt16(252, little) > 0) {
    const [b, c, d] = [256, 260, 264].map((at) => view.getFloat32(at, little));
    const a = Math.sqrt(Math.max(0, 1 - b * b - c * c - d * d));
    const qfac = view.getFloat32(76, little) < 0 ? -1 : 1;
    const step = qfac * view.getFloat32(88, little);
    const column = [2 * (b * d + a * c), 2 * (c * d - a * b), a * a + d * d - b * b - c * c];
    column.forEach((value, row) => view.setFloat32(268 + 4 * row, view.getFloat32(268 + 4 * row, little) + from * value * step, little));
  }
  return out;
}

// The stored value that reads as the largest intensity (the smallest one when scl_slope < 0).
function extreme(bytes, layout, from, to) {
  const { little, nx, ny, offset, bytesPer, read, negativeSlope } = layout;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let best = negativeSlope ? Infinity : -Infinity;
  for (let i = from * nx * ny, end = to * nx * ny; i < end; i++) {
    const v = view[read](offset + i * bytesPer, little);
    if (negativeSlope ? v < best : v > best) best = v;
  }
  return best;
}

/**
 * Denoises a 3D NIfTI-1 image in z-slabs, up to `parts` at once. `denoise({ image, mask })` runs
 * one DenoiseImage (a worker) on NIfTI bytes and resolves with its NIfTI output; `settings` are
 * the denoise settings it is given, used here only to size the halo. Resolves with the joined
 * output: the bytes a single call would give. An image too thin for two slabs, a shrink factor
 * other than 1, or a file the slabs do not handle (NIfTI-2, 4D, an unusual datatype) goes to one
 * call unchanged.
 */
export async function denoiseInSlabs({ image, mask = null, parts, settings = {}, denoise }) {
  const bytes = await inflateNifti(image);
  const maskBytes = mask ? await inflateNifti(mask) : null;
  const layout = niftiLayout(bytes);
  const maskLayout = maskBytes && niftiLayout(maskBytes);
  const whole = () => denoise({ image, mask });
  if (!layout || (settings.shrinkFactor ?? 1) !== 1 || (maskBytes && (!maskLayout || maskLayout.nz !== layout.nz))) return whole();
  const halo = haloSlices({ ...settings, spacingZ: layout.spacingZ });
  const slabs = planSlabs(layout.nz, parts, halo);
  if (slabs.length === 1) return whole();
  const maximum = extreme(bytes, layout, 0, layout.nz);
  const outputs = await Promise.all(slabs.map(({ from, to }) => {
    const slab = cutSlab(bytes, layout, from, to);
    if (extreme(bytes, layout, from, to) !== maximum) {
      const z = to < layout.nz ? to - from - 1 : 0;
      new DataView(slab.buffer)[layout.write](layout.offset + z * layout.nx * layout.ny * layout.bytesPer, maximum, layout.little);
    }
    return denoise({ image: slab, mask: maskBytes && cutSlab(maskBytes, maskLayout, from, to) });
  }));
  // The first slab starts at slice 0, so its header is the whole output's but for dim[3].
  const first = niftiLayout(outputs[0]);
  if (!first) throw new Error('Slab denoising: DenoiseImage wrote a file it cannot read back.');
  const plane = first.nx * first.ny * first.bytesPer;
  const joined = new Uint8Array(first.offset + layout.nz * plane);
  joined.set(outputs[0].subarray(0, first.offset));
  new DataView(joined.buffer).setInt16(46, layout.nz, first.little);
  slabs.forEach(({ start, end, from }, k) => {
    joined.set(outputs[k].subarray(first.offset + (start - from) * plane, first.offset + (end - from) * plane), first.offset + start * plane);
  });
  return joined;
}
