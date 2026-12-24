// The mask that -deface warps to the subject: 1 is kept, 0 is removed. It is drawn here, in the
// MNI152NLin2009cAsym millimetre space of the template, so no mask file is downloaded.

// The grid of tpl-MNI152NLin2009cAsym_res-01_T1w: 1 mm voxels, RAS, voxel (0, 0, 0) at ORIGIN.
const DIMS = [193, 229, 193];
const ORIGIN = [-96, -132, -78];

// The front of what is kept, as y in mm at |x| (columns) and z (rows), with straight lines between.
// It follows the forehead, cuts back into the eye sockets (|x| 24 to 48, z -36 to -30) and runs
// along the skull base to the back of the jaw.
const COLUMNS = [0, 16, 24, 32, 48, 64, 77];
const FRONT = [
  [-78, [12, 12, 12, 12, 12, 12, 12]],
  [-60, [22, 22, 22, 22, 22, 22, 22]],
  [-48, [34, 34, 34, 34, 34, 34, 34]],
  [-42, [40, 40, 40, 40, 40, 40, 40]],
  [-36, [60, 58, 48, 42, 44, 42, 40]],
  [-30, [70, 70, 60, 48, 48, 46, 40]],
  [-24, [76, 76, 74, 66, 60, 50, 40]],
  [-18, [79, 79, 77, 75, 68, 54, 40]],
  [0, [82, 82, 81, 79, 71, 54, 38]],
  [20, [82, 82, 80, 77, 67, 48, 32]],
  [40, [76, 75, 73, 69, 57, 34, 14]],
  [60, [63, 61, 58, 53, 38, 10, -20]],
  [80, [38, 34, 30, 22, -2, -40, -60]],
  [104, [0, -4, -8, -16, -40, -70, -80]],
];

// The back of what is kept, on the same columns. It follows the scalp, because the air behind the
// head can hold a nose that wrapped round.
const BACK = [
  [-78, [-112, -112, -109, -106, -96, -78, -44]],
  [-60, [-112, -112, -110, -108, -98, -80, -54]],
  [-36, [-116, -115, -113, -110, -102, -86, -66]],
  [-10, [-118, -118, -115, -113, -105, -90, -70]],
  [20, [-116, -114, -112, -110, -102, -88, -68]],
  [40, [-110, -108, -106, -104, -96, -82, -62]],
  [60, [-100, -98, -96, -94, -84, -66, -40]],
  [80, [-84, -82, -79, -76, -62, -50, -60]],
  [104, [-44, -42, -40, -36, -40, -70, -80]],
];

// Beyond these lie the ears (|x|) and the air above the head.
const LATERAL_MM = 77;
const SUPERIOR_MM = 104;

const HEADER_BYTES = 352;

function between(points, value) {
  const upper = Math.max(1, points.findIndex(point => value <= point));
  return { upper, fraction: (value - points[upper - 1]) / (points[upper] - points[upper - 1]) };
}

const mix = (from, to, fraction) => from + (to - from) * fraction;

function edge(rows, x, z) {
  const column = between(COLUMNS, Math.abs(x));
  const row = between(rows.map(([height]) => height), z);
  const at = ([, ys]) => mix(ys[column.upper - 1], ys[column.upper], column.fraction);
  return mix(at(rows[row.upper - 1]), at(rows[row.upper]), row.fraction);
}

// The first and last y kept at this x and z, or null where nothing is.
function limits(x, z) {
  if (Math.abs(x) > LATERAL_MM || z < ORIGIN[2] || z > SUPERIOR_MM) return null;
  return [edge(BACK, x, z), edge(FRONT, x, z)];
}

/** Whether the voxel at these template millimetres survives defacing. */
export function isKept(x, y, z) {
  const kept = limits(x, z);
  return kept !== null && y >= kept[0] && y <= kept[1];
}

/** The mask as an uncompressed uint8 NIfTI-1 file on the template's grid. */
export function createFaceMask() {
  const [nx, ny, nz] = DIMS;
  const bytes = new Uint8Array(HEADER_BYTES + nx * ny * nz);
  const header = new DataView(bytes.buffer, 0, HEADER_BYTES);
  header.setInt32(0, 348, true);
  // dim, datatype (uint8), bitpix, and qform_code and sform_code 4 (MNI152).
  for (const [offset, value] of [[40, 3], [42, nx], [44, ny], [46, nz], [48, 1], [50, 1], [52, 1], [54, 1], [70, 2], [72, 8], [252, 4], [254, 4]]) header.setInt16(offset, value, true);
  // pixdim (with qfac), vox_offset and scl_slope.
  for (const [offset, value] of [[76, 1], [80, 1], [84, 1], [88, 1], [108, HEADER_BYTES], [112, 1]]) header.setFloat32(offset, value, true);
  header.setUint8(123, 2); // millimetres
  ORIGIN.forEach((origin, axis) => {
    header.setFloat32(268 + 4 * axis, origin, true);
    header.setFloat32(280 + 16 * axis + 4 * axis, 1, true);
    header.setFloat32(280 + 16 * axis + 12, origin, true);
  });
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      const kept = limits(x + ORIGIN[0], z + ORIGIN[2]);
      if (!kept) continue;
      const last = Math.floor(kept[1]) - ORIGIN[1];
      for (let y = Math.ceil(kept[0]) - ORIGIN[1]; y <= last; y++) bytes[HEADER_BYTES + x + nx * (y + ny * z)] = 1;
    }
  }
  return bytes;
}
