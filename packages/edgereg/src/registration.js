// EdgeReg's method, shared by the web app and the edgereg command line:
//
//   niimath MOVING -gz 0 [-robustfov] -allineate FIXED OUT -odt input
//
// niimath's affine registration (AFNI 3dAllineate's fast engine) reslices the moving image onto the
// fixed grid, uncompressed and in the moving image's datatype.

import { decodeNiftiBuffer, parseNiftiHeader, readNiftiImageData } from '@neurodesk/webapp-components/file-io/nifti';

export const OUTPUT_DATA_TYPE = 'input';

// Minimum fraction of fixed foreground voxels overlapping nonzero resliced signal before warning.
// Partial-FOV slabs typically cover >=25% of fixed foreground; diverged registrations leave 0-5%.
export const MIN_REGISTRATION_OVERLAP = 0.15;

// When the initial physical bounding-box overlap is below 50% (e.g. a corner-origin header or large
// offset), pre-align image centres in the moving header so 3dAllineate starts near the fixed image.
export const INITIAL_BOX_OVERLAP_THRESHOLD = 0.5;

const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };

export const registeredName = (movingName) => `${movingName.replace(/\.nii(\.gz)?$/i, '')}_registered.nii`;

/**
 * Chains the registration onto `image`, a `@niivue/niimath` image processor for the moving image.
 * The processor's Niimath instance must output OUTPUT_DATA_TYPE.
 */
export function registrationChain(image, fixed, { robustFov = false } = {}) {
  const source = image.gz(0);
  const cropped = robustFov ? source.robustfov() : source;
  return cropped.allineate(fixed);
}

/**
 * Validate a NIfTI-1 image (gzipped or raw) before EdgeReg runs: refuses constant/all-zero
 * volumes (which make niimath -allineate hang or produce empty outputs) and non-finite voxels.
 */
export async function validateEdgeregImage(bufferLike, label = 'The image') {
  const decoded = await decodeNiftiBuffer(bufferLike);
  const { data } = readNiftiImageData(decoded, Float32Array);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (!Number.isFinite(val)) {
      throw new Error(`${label} contains non-finite voxels (NaN or Infinity) and cannot be registered.`);
    }
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (!Number.isFinite(min) || min === max) {
    const valueText = Number.isFinite(min) ? ` (all voxels equal ${min})` : '';
    throw new Error(`${label} has no intensity variation${valueText} and cannot be registered.`);
  }
  return decoded;
}

function worldBoundsAndCenter(header) {
  const scale = SPATIAL_UNIT_MM[header.xyztUnits & 7] || 1;
  const dims = [header.nx, header.ny, header.nz];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner += 1) {
    const vx = corner & 1 ? dims[0] - 1 : 0;
    const vy = corner & 2 ? dims[1] - 1 : 0;
    const vz = corner & 4 ? dims[2] - 1 : 0;
    for (let r = 0; r < 3; r += 1) {
      const row = header.affine[r];
      const world = (row[0] * vx + row[1] * vy + row[2] * vz + row[3]) * scale;
      if (world < min[r]) min[r] = world;
      if (world > max[r]) max[r] = world;
    }
  }
  const cx = (dims[0] - 1) / 2;
  const cy = (dims[1] - 1) / 2;
  const cz = (dims[2] - 1) / 2;
  const center = [0, 1, 2].map((r) => {
    const row = header.affine[r];
    return (row[0] * cx + row[1] * cy + row[2] * cz + row[3]) * scale;
  });
  return { min, max, center, scale };
}

function boxOverlapFraction(a, b) {
  let volA = 1;
  let volB = 1;
  let volInter = 1;
  for (let axis = 0; axis < 3; axis += 1) {
    const lenA = Math.max(0, a.max[axis] - a.min[axis]);
    const lenB = Math.max(0, b.max[axis] - b.min[axis]);
    const inter = Math.max(0, Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]));
    volA *= lenA;
    volB *= lenB;
    volInter *= inter;
  }
  const denom = Math.min(volA, volB);
  return denom > 0 ? volInter / denom : 0;
}

/**
 * When moving and fixed physical bounding boxes overlap by less than INITIAL_BOX_OVERLAP_THRESHOLD
 * (for example, when a header puts the origin at the volume corner), translate the moving header
 * origin so image centres coincide before passing it to niimath -allineate.
 * Well-aligned pairs are returned untouched.
 */
export async function alignMovingCenterIfNeeded(movingBuffer, fixedBuffer) {
  const [movingDecoded, fixedDecoded] = await Promise.all([
    decodeNiftiBuffer(movingBuffer),
    decodeNiftiBuffer(fixedBuffer),
  ]);
  const movingHeader = parseNiftiHeader(movingDecoded);
  const fixedHeader = parseNiftiHeader(fixedDecoded);
  const movingBox = worldBoundsAndCenter(movingHeader);
  const fixedBox = worldBoundsAndCenter(fixedHeader);
  const boxOverlap = boxOverlapFraction(movingBox, fixedBox);
  if (boxOverlap >= INITIAL_BOX_OVERLAP_THRESHOLD) {
    return { shifted: false, boxOverlap, shiftMm: [0, 0, 0], bytes: null };
  }
  const shiftMm = [0, 1, 2].map((axis) => fixedBox.center[axis] - movingBox.center[axis]);
  const delta = shiftMm.map((d) => d / movingBox.scale);
  const out = new Uint8Array(movingDecoded).slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const le = movingHeader.littleEndian;
  if (movingHeader.sformCode > 0) {
    view.setFloat32(292, view.getFloat32(292, le) + delta[0], le);
    view.setFloat32(308, view.getFloat32(308, le) + delta[1], le);
    view.setFloat32(324, view.getFloat32(324, le) + delta[2], le);
  }
  if (movingHeader.qformCode > 0) {
    view.setFloat32(268, view.getFloat32(268, le) + delta[0], le);
    view.setFloat32(272, view.getFloat32(272, le) + delta[1], le);
    view.setFloat32(276, view.getFloat32(276, le) + delta[2], le);
  }
  if (movingHeader.sformCode <= 0 && movingHeader.qformCode <= 0) {
    view.setInt16(254, 1, le);
    view.setFloat32(280, movingHeader.voxelSize[0], le);
    view.setFloat32(292, delta[0], le);
    view.setFloat32(300, movingHeader.voxelSize[1], le);
    view.setFloat32(308, delta[1], le);
    view.setFloat32(320, movingHeader.voxelSize[2], le);
    view.setFloat32(324, delta[2], le);
  }
  return { shifted: true, boxOverlap, shiftMm, bytes: out };
}

/**
 * Measure overlap between the fixed image's foreground and nonzero resliced output voxels.
 */
export async function computeRegistrationOverlap(fixedBuffer, reslicedBuffer) {
  const [fixedDecoded, reslicedDecoded] = await Promise.all([
    decodeNiftiBuffer(fixedBuffer),
    decodeNiftiBuffer(reslicedBuffer),
  ]);
  const { data: fixed } = readNiftiImageData(fixedDecoded, Float32Array);
  const { data: resliced } = readNiftiImageData(reslicedDecoded, Float32Array);
  if (fixed.length !== resliced.length || fixed.length === 0) return null;
  let fMin = Infinity;
  let fMax = -Infinity;
  let rMin = Infinity;
  let rMax = -Infinity;
  let outputNonzeroCount = 0;
  for (let i = 0; i < fixed.length; i += 1) {
    const fv = fixed[i];
    if (Number.isFinite(fv)) {
      if (fv < fMin) fMin = fv;
      if (fv > fMax) fMax = fv;
    }
    const rv = resliced[i];
    if (Number.isFinite(rv)) {
      if (rv < rMin) rMin = rv;
      if (rv > rMax) rMax = rv;
      if (rv !== 0) outputNonzeroCount += 1;
    }
  }
  const outputConstant = !Number.isFinite(rMin) || rMin === rMax;
  const outputNonzeroFraction = outputNonzeroCount / fixed.length;
  if (!Number.isFinite(fMin) || fMin === fMax) {
    return { overlapFraction: 0, outputNonzeroFraction, outputConstant };
  }
  const fgThreshold = fMin + 0.05 * (fMax - fMin);
  let fixedFgCount = 0;
  let overlapCount = 0;
  for (let i = 0; i < fixed.length; i += 1) {
    if (fixed[i] > fgThreshold) {
      fixedFgCount += 1;
      if (resliced[i] !== 0) overlapCount += 1;
    }
  }
  return {
    overlapFraction: fixedFgCount > 0 ? overlapCount / fixedFgCount : 0,
    outputNonzeroFraction,
    outputConstant,
  };
}
