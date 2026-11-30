/**
 * Full NIfTI-1/2 and MGH/MGZ reading for the in-browser pipeline, with the
 * geometry conventions the reference relies on:
 *   - `affine`: the voxel → RAS mm matrix nibabel reports (sform if
 *     sform_code > 0, else qform, else pixdim; MGH: Mdc·diag(delta) centred
 *     on c_ras);
 *   - `itk`: the ITK physical geometry (LPS origin, spacing, direction) ITK's
 *     NIfTI reader derives, which is what ANTs registers with. ITK prefers
 *     the sform only when sform_code is SCANNER_ANAT (1), else the qform when
 *     qform_code > 0, else the sform (verified against ANTsPy).
 * Voxel data are returned as float32 in C order of (i, j, k) (k fastest),
 * i.e. NumPy order of nibabel's array; scaling (scl_slope/inter) applied.
 */

export type Mat4 = Float64Array; // row-major 4×4

export interface ItkGeometry {
  size: [number, number, number];
  spacing: [number, number, number];
  origin: [number, number, number];
  /** Row-major 3×3; column d is the LPS direction of index axis d. */
  direction: Float64Array;
}

export interface Volume {
  dims: [number, number, number];
  data: Float32Array;
  affine: Mat4;
  itk: ItkGeometry;
  format: "nifti1" | "nifti2" | "mgh";
}

export class VolumeFormatError extends Error {}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") throw new VolumeFormatError("this browser cannot decompress gzip");
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function readVolume(input: ArrayBuffer | Uint8Array, maxVoxels = 512 * 512 * 512): Promise<Volume> {
  let bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le348 = bytes.length >= 348 && dv.getInt32(0, true) === 348;
  const be348 = bytes.length >= 348 && dv.getInt32(0, false) === 348;
  const le540 = bytes.length >= 540 && dv.getInt32(0, true) === 540;
  const be540 = bytes.length >= 540 && dv.getInt32(0, false) === 540;
  if (le348 || be348) return readNifti1(bytes, dv, le348, maxVoxels);
  if (le540 || be540) return readNifti2(bytes, dv, le540, maxVoxels);
  if (bytes.length >= 284 && dv.getInt32(0, false) === 1) return readMgh(bytes, dv, maxVoxels);
  throw new VolumeFormatError("not a NIfTI-1/2 or MGH/MGZ file");
}

// ---------------------------------------------------------------- geometry

function quaternToMat(b: number, c: number, d: number, qx: number, qy: number, qz: number, dx: number, dy: number, dz: number, qfac: number): Mat4 {
  // nifti_quatern_to_mat44 (nifti1_io.c)
  let a = 1.0 - (b * b + c * c + d * d);
  if (a < 1e-7) {
    a = 1.0 / Math.sqrt(b * b + c * c + d * d);
    b *= a;
    c *= a;
    d *= a;
    a = 0.0;
  } else a = Math.sqrt(a);
  const xd = dx > 0 ? dx : 1, yd = dy > 0 ? dy : 1;
  let zd = dz > 0 ? dz : 1;
  if (qfac < 0) zd = -zd;
  const m = new Float64Array(16);
  m[0] = (a * a + b * b - c * c - d * d) * xd;
  m[1] = 2 * (b * c - a * d) * yd;
  m[2] = 2 * (b * d + a * c) * zd;
  m[4] = 2 * (b * c + a * d) * xd;
  m[5] = (a * a + c * c - b * b - d * d) * yd;
  m[6] = 2 * (c * d - a * b) * zd;
  m[8] = 2 * (b * d - a * c) * xd;
  m[9] = 2 * (c * d + a * b) * yd;
  m[10] = (a * a + d * d - c * c - b * b) * zd;
  m[3] = qx;
  m[7] = qy;
  m[11] = qz;
  m[15] = 1;
  return m;
}

/**
 * ITK geometry (LPS) from a voxel → RAS matrix: direction = normalised columns,
 * origin = translation; spacing = the column norms, or (NIfTI) pixdim, which ITK
 * uses even when the sform's scales disagree with it.
 */
export function itkFromAffine(A: Mat4, size: [number, number, number], spacingOverride?: [number, number, number]): ItkGeometry {
  const spacing: [number, number, number] = [0, 0, 0];
  const direction = new Float64Array(9);
  for (let c = 0; c < 3; c++) {
    const n = Math.hypot(A[c], A[4 + c], A[8 + c]) || 1;
    spacing[c] = spacingOverride ? spacingOverride[c] : n;
    direction[c] = -A[c] / n; // L = −R
    direction[3 + c] = -A[4 + c] / n; // P = −A
    direction[6 + c] = A[8 + c] / n;
  }
  return { size, spacing, origin: [-A[3], -A[7], A[11]], direction };
}

/**
 * The matrix ITK's NiftiImageIO (5.4, SetImageIOOrientationFromNIfTI) takes the
 * direction and origin from: the sform when it is (numerically) the qform, or
 * when it is orthonormal and either the qform is unset, the sform is
 * SCANNER_ANAT, or both describe the same geometry; otherwise the qform.
 */
export function itkNiftiMatrix(qform: Mat4, sform: Mat4, qformCode: number, sformCode: number): Mat4 {
  const f = Math.fround;
  let similar = true;
  for (let r = 0; r < 3 && similar; r++) for (let c = 0; c < 3; c++) if (Math.abs(f(sform[4 * r + c]) - f(qform[4 * r + c])) > 1e-5) similar = false;
  if (similar && Math.abs(sform[3] - qform[3]) + Math.abs(sform[7] - qform[7]) + Math.abs(sform[11] - qform[11]) > 1e-7) similar = false;
  let preferSform = similar;
  if (!preferSform || sformCode !== 0) {
    if (isOrthonormal(sform)) {
      if (qformCode === 0 && sformCode !== 0) preferSform = true;
      else if (sformCode === 1) preferSform = true;
      else if (qformCode !== 0 && sformCode !== 0) preferSform = sameGeometry(sform, qform);
    }
  }
  if (preferSform) return sform;
  if (qformCode !== 0) return qform;
  throw new VolumeFormatError("the image orientation is sheared (non-orthonormal); SimCortex (like ANTs/ITK) cannot use it");
}

/** Same rotation, scales and offset within 1e−4 (ITK's "very similar" test). */
function sameGeometry(a: Mat4, b: Mat4): boolean {
  for (let c = 0; c < 3; c++) {
    const na = Math.hypot(a[c], a[4 + c], a[8 + c]), nb = Math.hypot(b[c], b[4 + c], b[8 + c]);
    if (Math.abs(na - nb) > 1e-4) return false;
    for (let r = 0; r < 3; r++) if (Math.abs(a[4 * r + c] / na - b[4 * r + c] / nb) > 1e-4) return false;
  }
  return Math.abs(a[3] - b[3]) <= 1e-4 && Math.abs(a[7] - b[7]) <= 1e-4 && Math.abs(a[11] - b[11]) <= 1e-4;
}

/** Columns of the 3×3 part are mutually orthogonal (ITK's orthonormal-direction requirement). */
export function isOrthonormal(A: Mat4, tol = 1e-4): boolean {
  const col = (c: number) => [A[c], A[4 + c], A[8 + c]];
  const n = [0, 1, 2].map((c) => Math.hypot(...col(c)));
  if (n.some((v) => !(v > 0))) return false;
  for (let a = 0; a < 3; a++)
    for (let b = a + 1; b < 3; b++) {
      const u = col(a), v = col(b);
      if (Math.abs((u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (n[a] * n[b])) > tol) return false;
    }
  return true;
}

function pixdimAffine(dx: number, dy: number, dz: number): Mat4 {
  const m = new Float64Array(16);
  m[0] = dx || 1;
  m[5] = dy || 1;
  m[10] = dz || 1;
  m[15] = 1;
  return m;
}

// ---------------------------------------------------------------- NIfTI

function readData(bytes: Uint8Array, offset: number, n: number, datatype: number, little: boolean, slope: number, inter: number): Float32Array {
  const size: Record<number, number> = { 2: 1, 256: 1, 4: 2, 512: 2, 8: 4, 768: 4, 16: 4, 64: 8 };
  const bpv = size[datatype];
  if (!bpv) throw new VolumeFormatError(`unsupported voxel type ${datatype}`);
  if (offset + n * bpv > bytes.length) throw new VolumeFormatError("file is truncated");
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, n * bpv);
  const out = new Float32Array(n);
  const get: (i: number) => number =
    datatype === 2 ? (i) => dv.getUint8(i)
    : datatype === 256 ? (i) => dv.getInt8(i)
    : datatype === 4 ? (i) => dv.getInt16(2 * i, little)
    : datatype === 512 ? (i) => dv.getUint16(2 * i, little)
    : datatype === 8 ? (i) => dv.getInt32(4 * i, little)
    : datatype === 768 ? (i) => dv.getUint32(4 * i, little)
    : datatype === 16 ? (i) => dv.getFloat32(4 * i, little)
    : (i) => dv.getFloat64(8 * i, little);
  const scale = Number.isFinite(slope) && slope !== 0;
  for (let i = 0; i < n; i++) {
    const v = get(i);
    out[i] = scale ? v * slope + inter : v;
  }
  return out;
}

/** File order (i fastest) → C order of (i, j, k). */
function toCOrder(fileOrder: Float32Array, [ni, nj, nk]: [number, number, number]): Float32Array {
  const out = new Float32Array(fileOrder.length);
  let s = 0;
  for (let k = 0; k < nk; k++)
    for (let j = 0; j < nj; j++)
      for (let i = 0; i < ni; i++) out[(i * nj + j) * nk + k] = fileOrder[s++];
  return out;
}

function niftiCommon(
  bytes: Uint8Array,
  dims: number[],
  datatype: number,
  voxOffset: number,
  little: boolean,
  slope: number,
  inter: number,
  pix: number[],
  qformCode: number,
  sformCode: number,
  quat: number[],
  srow: number[],
  maxVoxels: number,
  format: "nifti1" | "nifti2",
): Volume {
  const ndim = dims[0];
  if (ndim < 3) throw new VolumeFormatError("expected a 3-D volume");
  const size: [number, number, number] = [dims[1], dims[2], dims[3]];
  const frames = ndim >= 4 ? Math.max(1, dims[4]) : 1;
  if (size.some((d) => !(d >= 1))) throw new VolumeFormatError("invalid dimensions");
  if (frames !== 1) throw new VolumeFormatError("4-D volumes are not supported; provide a single T1-weighted volume");
  const n = size[0] * size[1] * size[2];
  if (n > maxVoxels) throw new VolumeFormatError("volume is too large");
  const data = toCOrder(readData(bytes, voxOffset, n, datatype, little, slope, inter), size);
  const qfac = pix[0] < 0 ? -1 : 1;
  const qform = quaternToMat(quat[0], quat[1], quat[2], quat[3], quat[4], quat[5], pix[1], pix[2], pix[3], qfac);
  const sform = new Float64Array([...srow.slice(0, 12), 0, 0, 0, 1]);
  const affine = sformCode > 0 ? sform : qformCode > 0 ? qform : pixdimAffine(pix[1], pix[2], pix[3]);
  const spacing: [number, number, number] = [Math.abs(pix[1]) || 1, Math.abs(pix[2]) || 1, Math.abs(pix[3]) || 1];
  if (qformCode === 0 && sformCode === 0) return { dims: size, data, affine, itk: itkFromAffine(pixdimAffine(...spacing), size, spacing), format };
  const itkMatrix = itkNiftiMatrix(qform, sform, qformCode, sformCode);
  if (!isOrthonormal(affine)) throw new VolumeFormatError("the image orientation is sheared (non-orthonormal); SimCortex (like ANTs/ITK) cannot use it");
  return { dims: size, data, affine, itk: itkFromAffine(itkMatrix, size, spacing), format };
}

function readNifti1(bytes: Uint8Array, dv: DataView, little: boolean, maxVoxels: number): Volume {
  const i16 = (o: number) => dv.getInt16(o, little);
  const f32 = (o: number) => dv.getFloat32(o, little);
  const dims = Array.from({ length: 8 }, (_, i) => i16(40 + 2 * i));
  const pix = Array.from({ length: 8 }, (_, i) => f32(76 + 4 * i));
  const quat = [f32(256), f32(260), f32(264), f32(268), f32(272), f32(276)];
  const srow = Array.from({ length: 12 }, (_, i) => f32(280 + 4 * i));
  return niftiCommon(bytes, dims, i16(70), Math.max(352, Math.round(f32(108))), little, f32(112), f32(116), pix, i16(252), i16(254), quat, srow, maxVoxels, "nifti1");
}

function readNifti2(bytes: Uint8Array, dv: DataView, little: boolean, maxVoxels: number): Volume {
  const i16 = (o: number) => dv.getInt16(o, little);
  const i32 = (o: number) => dv.getInt32(o, little);
  const f64 = (o: number) => dv.getFloat64(o, little);
  const i64 = (o: number) => Number(dv.getBigInt64(o, little));
  const dims = Array.from({ length: 8 }, (_, i) => i64(16 + 8 * i));
  const pix = Array.from({ length: 8 }, (_, i) => f64(104 + 8 * i));
  const quat = Array.from({ length: 6 }, (_, i) => f64(352 + 8 * i));
  const srow = Array.from({ length: 12 }, (_, i) => f64(400 + 8 * i));
  return niftiCommon(bytes, dims, i16(12), i64(168), little, f64(176), f64(184), pix, i32(344), i32(348), quat, srow, maxVoxels, "nifti2");
}

// ---------------------------------------------------------------- MGH

function readMgh(bytes: Uint8Array, dv: DataView, maxVoxels: number): Volume {
  const size: [number, number, number] = [dv.getInt32(4, false), dv.getInt32(8, false), dv.getInt32(12, false)];
  const frames = dv.getInt32(16, false);
  const type = dv.getInt32(20, false);
  if (frames !== 1) throw new VolumeFormatError("multi-frame MGH files are not supported");
  const n = size[0] * size[1] * size[2];
  if (!(n > 0) || n > maxVoxels) throw new VolumeFormatError("invalid or too large MGH volume");
  const goodRas = dv.getInt16(28, false);
  const f = (o: number) => dv.getFloat32(o, false);
  let delta = [f(30), f(34), f(38)];
  let mdc = Array.from({ length: 9 }, (_, i) => f(42 + 4 * i)); // rows: x_ras, y_ras, z_ras (column vectors)
  let c = [f(78), f(82), f(86)];
  if (goodRas <= 0) {
    // FreeSurfer default (coronal) orientation
    delta = [1, 1, 1];
    mdc = [-1, 0, 0, 0, 0, -1, 0, 1, 0];
    c = [0, 0, 0];
  }
  // nibabel MGHHeader.get_affine: MdcD = Mdc.T * delta; vol_center = MdcD · dims / 2
  const M = new Float64Array(16);
  for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) M[4 * r + k] = mdc[3 * k + r] * delta[k];
  for (let r = 0; r < 3; r++) M[4 * r + 3] = c[r] - (M[4 * r] * size[0] + M[4 * r + 1] * size[1] + M[4 * r + 2] * size[2]) / 2;
  M[15] = 1;
  const typeMap: Record<number, number> = { 0: 2, 1: 8, 3: 16, 4: 4 };
  if (!(type in typeMap)) throw new VolumeFormatError(`unsupported MGH voxel type ${type}`);
  const data = toCOrder(readData(bytes, 284, n, typeMap[type], false, 0, 0), size);
  return { dims: size, data, affine: M, itk: itkFromAffine(M, size), format: "mgh" };
}
