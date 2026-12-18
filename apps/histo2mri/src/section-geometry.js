// Section-mounting geometry, ported from histo2mri.io so that the browser shows the MRI and the
// histology the way the pipeline will load them. DOM-free; test/geometry.test.js compares every
// function here with fixtures written by the Python package (test/fixtures/make_parity.py).
//
// MRI (io.load_mri): the volume is reoriented to LPS, its axes are permuted so the cutting plane
// is x-y (ORIENTATION_PERMUTE), and the in-plane axes are reversed where needed to reach
// VIEW_AXES: +x points screen-right and +y screen-down, as a radiological viewer shows them.
// NIfTI affines are RAS (+x Right, +y Anterior); SimpleITK directions are LPS, so the first two
// world components change sign before an axis is named.
//
// Histology (io.load_files): rotated first (degrees, positive counter-clockwise on screen, about
// the image centre, onto a grid enlarged to the rotated bounding box), then flipped ("x" mirrors
// left-right, "y" top-bottom, "xy" is a 180° rotation and does not mirror).

export const ORIENTATIONS = Object.freeze(["axial", "coronal", "sagittal"]);

/** Output axis i of the permuted volume is canonical (LPS) axis ORIENTATION_PERMUTE[o][i]. */
export const ORIENTATION_PERMUTE = Object.freeze({
  axial: Object.freeze([0, 1, 2]),
  coronal: Object.freeze([0, 2, 1]),
  sagittal: Object.freeze([1, 2, 0]),
});

/** Where +x (screen-right) and +y (screen-down) point after load_mri. */
export const VIEW_AXES = Object.freeze({
  axial: Object.freeze(["L", "P"]),
  coronal: Object.freeze(["L", "I"]),
  sagittal: Object.freeze(["A", "I"]),
});

export const OPPOSITE_DIRECTION = Object.freeze({ L: "R", R: "L", A: "P", P: "A", S: "I", I: "S" });

const POSITIVE = "LPS";
const NEGATIVE = "RAI";
// CPython's math.radians multiplies by this constant; using the same keeps ceil() identical.
const DEG_TO_RAD = Math.PI / 180;

/**
 * The anatomical direction each voxel axis of a NIfTI image points toward (io.axis_directions).
 * @param {ArrayLike<ArrayLike<number>>} affine Rows of the voxel-to-RAS (mm) matrix.
 * @returns {string[]} One letter from LRAPSI per voxel axis.
 */
export function niftiAxisCodes(affine) {
  const codes = [];
  for (let axis = 0; axis < 3; axis++) {
    const world = [-affine[0][axis], -affine[1][axis], affine[2][axis]];
    let dominant = 0;
    for (let k = 1; k < 3; k++) if (Math.abs(world[k]) > Math.abs(world[dominant])) dominant = k;
    codes.push(world[dominant] > 0 ? POSITIVE[dominant] : NEGATIVE[dominant]);
  }
  return codes;
}

function assertOrientation(orientation) {
  if (!ORIENTATIONS.includes(orientation)) throw new Error(`Unknown section orientation ${JSON.stringify(orientation)}.`);
}

/**
 * How io.load_mri lays the volume out for a cutting plane.
 * @param {ArrayLike<ArrayLike<number>>} affine Rows of the voxel-to-RAS matrix.
 * @param {ArrayLike<number>} dims Voxel counts of the three axes.
 * @param {"axial"|"coronal"|"sagittal"} orientation
 * @returns {{ axes: number[], reversed: boolean[], size: number[], spacing: number[],
 *   viewAxes: string[], viewFlip: boolean[], permute: number[] }}
 *   Output axis i reads voxel axis `axes[i]`, counted from its far end when `reversed[i]`.
 *   `viewAxes` and `viewFlip` are what load_files reports as mri_view_axes and mri_view_flip.
 */
export function mriViewGeometry(affine, dims, orientation) {
  assertOrientation(orientation);
  const codes = niftiAxisCodes(affine);
  // DICOMOrient to LPS: canonical axis k is the voxel axis that runs along L/R, P/A or S/I.
  const source = [0, 1, 2].map((k) => {
    const matches = codes.flatMap((code, axis) => (code === POSITIVE[k] || code === NEGATIVE[k] ? [axis] : []));
    if (matches.length !== 1) throw new Error(`The MRI axes (${codes.join("")}) do not cover the L-R, A-P and S-I directions once each.`);
    return matches[0];
  });
  const permute = [...ORIENTATION_PERMUTE[orientation]];
  const wanted = [...VIEW_AXES[orientation], POSITIVE[permute[2]]];
  const axes = [];
  const reversed = [];
  const viewFlip = [];
  const viewAxes = [];
  for (let i = 0; i < 3; i++) {
    const canonical = permute[i];
    const axis = source[canonical];
    const flip = POSITIVE[canonical] !== wanted[i];
    if (flip && OPPOSITE_DIRECTION[POSITIVE[canonical]] !== wanted[i]) throw new Error(`${orientation}: axis ${i} cannot be turned to ${wanted[i]}.`);
    axes.push(axis);
    // DICOMOrient reverses an axis that points R, A or I; the view flip reverses it again.
    reversed.push((codes[axis] !== POSITIVE[canonical]) !== flip);
    viewFlip.push(flip);
    viewAxes.push(flip ? OPPOSITE_DIRECTION[POSITIVE[canonical]] : POSITIVE[canonical]);
  }
  const spacing = axes.map((axis) => Math.hypot(affine[0][axis], affine[1][axis], affine[2][axis]));
  return { axes, reversed, size: axes.map((axis) => dims[axis]), spacing, viewAxes, viewFlip, permute };
}

/**
 * The letters on the four edges of the MRI slice as displayed: +x is screen-right, +y screen-down.
 * @param {{ viewAxes: string[] }} geometry
 */
export function edgeLabels(geometry) {
  const [right, bottom] = geometry.viewAxes;
  return { left: OPPOSITE_DIRECTION[right], right, top: OPPOSITE_DIRECTION[bottom], bottom };
}

/** The voxel index (i, j, k) that output index (x, y, z) reads. */
export function voxelIndex(geometry, dims, x, y, z) {
  const voxel = [0, 0, 0];
  [x, y, z].forEach((value, i) => {
    const axis = geometry.axes[i];
    voxel[axis] = geometry.reversed[i] ? dims[axis] - 1 - value : value;
  });
  return voxel;
}

/**
 * The inverse of voxelIndex along the cutting axis: the slice index z that stored NIfTI voxel
 * (i, j, k) lies on. Fractional voxels give a fractional z.
 * @param {{ axes: number[], reversed: boolean[] }} geometry
 * @param {ArrayLike<number>} dims
 * @param {ArrayLike<number>} ijk
 */
export function sliceFromVoxel(geometry, dims, ijk) {
  const axis = geometry.axes[2];
  return geometry.reversed[2] ? dims[axis] - 1 - ijk[axis] : ijk[axis];
}

/**
 * One slice of the permuted volume, rows top to bottom (numpy volume[z] of load_mri's array).
 * @param {ArrayLike<number>} data Voxels in NIfTI order (i fastest).
 * @param {ArrayLike<number>} dims
 * @param {ReturnType<typeof mriViewGeometry>} geometry
 * @param {number} z Index along the slicing axis.
 */
export function extractSlice(data, dims, geometry, z) {
  const [width, height, depth] = geometry.size;
  if (!Number.isInteger(z) || z < 0 || z >= depth) throw new RangeError(`Slice ${z} is outside 0-${depth - 1}.`);
  const strides = [1, dims[0], dims[0] * dims[1]];
  // Start and step in the flat array along each output axis.
  const step = geometry.axes.map((axis, i) => (geometry.reversed[i] ? -strides[axis] : strides[axis]));
  const start = geometry.axes.reduce((sum, axis, i) => sum + (geometry.reversed[i] ? (dims[axis] - 1) * strides[axis] : 0), 0);
  const out = new Float32Array(width * height);
  const base = start + z * step[2];
  for (let y = 0; y < height; y++) {
    const row = base + y * step[1];
    for (let x = 0; x < width; x++) out[y * width + x] = data[row + x * step[0]];
  }
  return { width, height, data: out };
}

function rotationGrid(width, height, sx, sy, degrees) {
  const theta = degrees * DEG_TO_RAD;
  const physicalWidth = width * sx;
  const physicalHeight = height * sy;
  const cos = Math.abs(Math.cos(theta));
  const sin = Math.abs(Math.sin(theta));
  return {
    theta,
    nx: Math.ceil((physicalWidth * cos + physicalHeight * sin) / sx),
    ny: Math.ceil((physicalWidth * sin + physicalHeight * cos) / sy),
  };
}

/**
 * The histology grid after io.load_files' rotate-then-flip, and the 3x3 affine (rows, homogeneous
 * x, y) from its pixel index back to the TIFF's pixel index (A_hr_to_tif without z).
 * @param {{ width: number, height: number, spacing: [number, number], rotation: number, flip: string }} section
 */
export function histologyFrame({ width, height, spacing, rotation, flip }) {
  const [sx, sy] = spacing;
  const fx = flip.includes("x");
  const fy = flip.includes("y");
  let size = [width, height];
  let rotatedToTif = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (Math.abs(rotation) > 1e-12) {
    const { theta, nx, ny } = rotationGrid(width, height, sx, sy, rotation);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const centre = [((width - 1) / 2) * sx, ((height - 1) / 2) * sy];
    const origin = [centre[0] - ((nx - 1) / 2) * sx, centre[1] - ((ny - 1) / 2) * sy];
    // Resample's transform maps an output point p to the input point R (p - centre) + centre.
    const toTif = (point) => {
      const dx = point[0] - centre[0];
      const dy = point[1] - centre[1];
      return [(c * dx - s * dy + centre[0]) / sx, (s * dx + c * dy + centre[1]) / sy];
    };
    const o = toTif(origin);
    const ex = toTif([origin[0] + sx, origin[1]]);
    const ey = toTif([origin[0], origin[1] + sy]);
    rotatedToTif = [
      [ex[0] - o[0], ey[0] - o[0], o[0]],
      [ex[1] - o[1], ey[1] - o[1], o[1]],
      [0, 0, 1],
    ];
    size = [nx, ny];
  }
  const flipToRotated = [
    [fx ? -1 : 1, 0, fx ? size[0] - 1 : 0],
    [0, fy ? -1 : 1, fy ? size[1] - 1 : 0],
    [0, 0, 1],
  ];
  return { size, hrToTif: multiply(rotatedToTif, flipToRotated) };
}

/**
 * The linear part of the on-screen preview, in physical units: what the canvas calls
 * translate(cx, cy) → scale(fx ? -1 : 1, fy ? -1 : 1) → rotate(-deg) → drawImage do to a
 * vector of the image. Rotation applies first, then the flip.
 */
export function previewLinear(rotation, flip) {
  const a = -rotation * DEG_TO_RAD;
  const rotate = [[Math.cos(a), -Math.sin(a)], [Math.sin(a), Math.cos(a)]];
  const scale = [[flip.includes("x") ? -1 : 1, 0], [0, flip.includes("y") ? -1 : 1]];
  return [
    [scale[0][0] * rotate[0][0], scale[0][0] * rotate[0][1]],
    [scale[1][1] * rotate[1][0], scale[1][1] * rotate[1][1]],
  ];
}

/** Width and height of an image of this physical size after a rotation (for sizing the canvas). */
export function rotatedExtent(width, height, rotation) {
  const theta = rotation * DEG_TO_RAD;
  const cos = Math.abs(Math.cos(theta));
  const sin = Math.abs(Math.sin(theta));
  return [width * cos + height * sin, width * sin + height * cos];
}

/** Whether a flip mirrors the section (x XOR y); null when the flip is not set. */
export function isMirrored(flip) {
  if (flip === null || flip === undefined) return null;
  return flip.includes("x") !== flip.includes("y");
}

/** An angle in (-180, 180]. */
export function normalizeDegrees(degrees) {
  let value = ((degrees % 360) + 360) % 360;
  if (value > 180) value -= 360;
  return Object.is(value, -0) ? 0 : value;
}

function multiply(a, b) {
  return a.map((row) => b[0].map((_, j) => row.reduce((sum, value, k) => sum + value * b[k][j], 0)));
}
