// The mask that -deface warps to the subject: 1 is kept, 0 is removed. It is drawn here, in the
// MNI152NLin2009cAsym millimetre space of the template, so no mask file is downloaded.

// The grid of tpl-MNI152NLin2009cAsym_res-01_T1w: 1 mm voxels, RAS, voxel (0, 0, 0) at ORIGIN.
const DIMS = [193, 229, 193];
const ORIGIN = [-96, -132, -78];

// The face lies in front of this line, given as [z, y] in mm at any x. It runs from the back of the
// jaw, under the frontal lobes, to the brow, and stays at least 6 mm in front of the template brain.
const FACE_LINE = [[-78, 12], [-60, 22], [-48, 34], [-42, 40], [-36, 50], [-30, 61], [-24, 72], [-18, 75], [-10, 79]];

// Beyond these lie the ears (|x|) and the air behind and above the head, which can hold a wrapped face.
const LATERAL_MM = 77;
const POSTERIOR_MM = -122;
const SUPERIOR_MM = 104;

const HEADER_BYTES = 352;

function faceLine(z) {
  const above = FACE_LINE.findIndex(([height]) => z <= height);
  if (above < 0) return FACE_LINE.at(-1)[1];
  if (above === 0) return FACE_LINE[0][1];
  const [z0, y0] = FACE_LINE[above - 1];
  const [z1, y1] = FACE_LINE[above];
  return y0 + ((y1 - y0) * (z - z0)) / (z1 - z0);
}

/** Whether the voxel at these template millimetres survives defacing. */
export function isKept(x, y, z) {
  return y <= faceLine(z) && Math.abs(x) <= LATERAL_MM && y >= POSTERIOR_MM && z <= SUPERIOR_MM;
}

/** The mask as an uncompressed uint8 NIfTI-1 file on the template's grid. */
export function createFaceMask() {
  const [nx, ny, nz] = DIMS;
  const bytes = new Uint8Array(HEADER_BYTES + nx * ny * nz);
  const header = new DataView(bytes.buffer, 0, HEADER_BYTES);
  header.setInt32(0, 348, true);
  // dim, datatype (uint8), bitpix, and sform_code 4 (MNI152).
  for (const [offset, value] of [[40, 3], [42, nx], [44, ny], [46, nz], [48, 1], [50, 1], [52, 1], [54, 1], [70, 2], [72, 8], [254, 4]]) header.setInt16(offset, value, true);
  // pixdim, vox_offset and scl_slope.
  for (const [offset, value] of [[76, 1], [80, 1], [84, 1], [88, 1], [108, HEADER_BYTES], [112, 1]]) header.setFloat32(offset, value, true);
  header.setUint8(123, 2); // millimetres
  ORIGIN.forEach((origin, axis) => {
    header.setFloat32(280 + 16 * axis + 4 * axis, 1, true);
    header.setFloat32(280 + 16 * axis + 12, origin, true);
  });
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  let index = HEADER_BYTES;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) bytes[index++] = isKept(x + ORIGIN[0], y + ORIGIN[1], z + ORIGIN[2]) ? 1 : 0;
    }
  }
  return bytes;
}
