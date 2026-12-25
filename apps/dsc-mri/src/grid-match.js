import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";

const MAX_HEADER_BYTES = 512 * 1024 * 1024;
const AFFINE_TOL_MM = 1e-4;

/**
 * Read a NIfTI file's 3D spatial dimensions and 3x4 affine matrix.
 * Returns null for non-NIfTI or unparseable files.
 */
export async function readNiftiGrid3d(file) {
  if (!file || !/\.nii(\.gz)?$/i.test(file.name ?? "")) return null;
  try {
    const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: MAX_HEADER_BYTES });
    const header = parseNiftiVolumeHeader(bytes);
    const ndim = header.dims?.[0];
    if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) return null;
    const dims = [header.dims[1], header.dims[2], ndim >= 3 ? header.dims[3] : 1];
    if (dims.some((d) => !Number.isInteger(d) || d < 1)) return null;
    if (!Array.isArray(header.affine) || header.affine.length < 3) return null;
    return { dims, affine: header.affine };
  } catch {
    return null;
  }
}

/**
 * Return true iff two parsed NIfTI 3D grids share identical dimensions and
 * agree on every affine entry within 1e-4 mm.
 */
export function sameNiftiGrid3d(a, b) {
  if (!a || !b) return false;
  if (a.dims[0] !== b.dims[0] || a.dims[1] !== b.dims[1] || a.dims[2] !== b.dims[2]) return false;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (Math.abs(a.affine[r][c] - b.affine[r][c]) > AFFINE_TOL_MM) return false;
    }
  }
  return true;
}
