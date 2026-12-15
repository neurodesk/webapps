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
import { isGzipped, parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";

export type Mat4 = Float64Array; // row-major 4×4

export interface ItkGeometry {
  size: [number, number, number];
  spacing: [number, number, number];
  origin: [number, number, number];
  /** Row-major 3×3; column d is the LPS direction of index axis d. */
  direction: Float64Array;
}

export interface VolumeHeader {
  dims: [number, number, number];
  affine: Mat4;
  itk: ItkGeometry;
  format: "nifti1" | "nifti2" | "mgh";
}

export interface Volume extends VolumeHeader {
  data: Float32Array;
}

export class VolumeFormatError extends Error {}

const HEADER_PREFIX_BYTES = 1024;
const MAX_DECODED_BYTES_CEILING = 1024 * 1024 * 1024;
const VOXEL_BYTES: Record<number, number> = { 2: 1, 256: 1, 4: 2, 512: 2, 8: 4, 768: 4, 16: 4, 64: 8 };

interface ParsedHeader extends VolumeHeader {
  voxOffset: number;
  datatype: number;
  little: boolean;
  slope: number;
  inter: number;
  voxels: number;
  bytesPerVoxel: number;
}

async function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes: number, stopAtLimit: boolean): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      if (total + value.length > maxBytes) {
        if (stopAtLimit) {
          chunks.push(value.subarray(0, maxBytes - total));
          total = maxBytes;
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new VolumeFormatError("compressed volume exceeds maximum allowed decoded size");
      }
      chunks.push(value);
      total += value.length;
      if (stopAtLimit && total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function gunzipBounded(source: Uint8Array | Blob, maxBytes: number, stopAtLimit = false): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new VolumeFormatError("this browser cannot decompress gzip");
  }
  const blob = source instanceof Blob ? source : new Blob([source as BlobPart]);
  const stream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
  return readStreamBounded(stream, maxBytes, stopAtLimit);
}

const GZIP_STAGE_BYTES = 64 * 1024;

/**
 * Stream-decompress a gzipped volume directly into C-order Float32 voxels.
 * Skips `voxOffset` bytes without buffering them and stages up to 64 KiB of
 * payload before allocating `Float32Array(voxels)`, avoiding both a 2× raw-byte
 * copy on valid high-res volumes and an eager huge allocation on truncated gzips.
 */
async function readGzipCOrder(source: Uint8Array, header: ParsedHeader): Promise<Float32Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new VolumeFormatError("this browser cannot decompress gzip");
  }
  const [ni, nj, nk] = header.dims;
  const n = header.voxels;
  const bpv = header.bytesPerVoxel;
  const totalVoxelBytes = n * bpv;
  const stageLimit = Math.min(totalVoxelBytes, GZIP_STAGE_BYTES);
  const get = voxelReader(header.datatype, header.little);
  const scale = Number.isFinite(header.slope) && header.slope !== 0;
  const safeInter = Number.isFinite(header.inter) ? header.inter : 0;
  const toFloat = (raw: number): number => {
    const val = scale ? raw * header.slope + safeInter : raw;
    const f = Math.fround(val);
    return Number.isFinite(f) ? f : 0;
  };

  const stream = new Blob([source as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const carry = new Uint8Array(8);
  const carryDv = new DataView(carry.buffer);
  let carryLen = 0;
  let skipRemaining = header.voxOffset;
  let out: Float32Array | null = null;
  const staged: Uint8Array[] = [];
  let stagedBytes = 0;
  let i = 0, j = 0, k = 0;
  let decodedVoxels = 0;

  const emitVoxel = (v: number): void => {
    out![(i * nj + j) * nk + k] = v;
    decodedVoxels++;
    if (++i === ni) {
      i = 0;
      if (++j === nj) {
        j = 0;
        k++;
      }
    }
  };

  const feedVoxelBytes = (inputSlice: Uint8Array): void => {
    const maxNeeded = (n - decodedVoxels) * bpv - carryLen;
    if (maxNeeded <= 0) return;
    const slice = inputSlice.length > maxNeeded ? inputSlice.subarray(0, maxNeeded) : inputSlice;
    let off = 0;
    if (carryLen > 0) {
      const need = bpv - carryLen;
      if (slice.length < need) {
        carry.set(slice, carryLen);
        carryLen += slice.length;
        return;
      }
      carry.set(slice.subarray(0, need), carryLen);
      emitVoxel(toFloat(get(carryDv, 0)));
      carryLen = 0;
      off = need;
    }
    const avail = slice.length - off;
    const count = Math.floor(avail / bpv);
    if (count > 0) {
      const dv = new DataView(slice.buffer, slice.byteOffset + off, count * bpv);
      for (let v = 0; v < count; v++) {
        emitVoxel(toFloat(get(dv, v * bpv)));
      }
      off += count * bpv;
    }
    if (off < slice.length) {
      carry.set(slice.subarray(off), 0);
      carryLen = slice.length - off;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      let slice = value;
      if (skipRemaining > 0) {
        if (slice.length <= skipRemaining) {
          skipRemaining -= slice.length;
          continue;
        }
        slice = slice.subarray(skipRemaining);
        skipRemaining = 0;
      }
      if (out === null) {
        const piece = stagedBytes + slice.length > totalVoxelBytes
          ? slice.subarray(0, totalVoxelBytes - stagedBytes)
          : slice;
        staged.push(piece);
        stagedBytes += piece.length;
        if (stagedBytes >= stageLimit) {
          out = new Float32Array(n);
          for (const chunk of staged) feedVoxelBytes(chunk);
          staged.length = 0;
        }
      } else {
        feedVoxelBytes(slice);
      }
      if (decodedVoxels >= n) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (out === null || decodedVoxels < n) {
    throw new VolumeFormatError("file is truncated");
  }
  return out;
}

/**
 * Inspect and validate a volume header from a bounded prefix without
 * decompressing or decoding the full voxel payload.
 */
export async function inspectVolumeHeader(input: Blob | ArrayBuffer | Uint8Array, maxVoxels = 512 * 512 * 512): Promise<VolumeHeader> {
  let prefix: Uint8Array;
  let knownUncompressedLength: number | null = null;
  if (input instanceof Blob) {
    const head = new Uint8Array(await input.slice(0, HEADER_PREFIX_BYTES).arrayBuffer());
    if (isGzipped(head)) {
      prefix = await gunzipBounded(input, HEADER_PREFIX_BYTES, true);
    } else {
      prefix = head;
      knownUncompressedLength = input.size;
    }
  } else {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (isGzipped(bytes)) {
      prefix = await gunzipBounded(bytes, HEADER_PREFIX_BYTES, true);
    } else {
      prefix = bytes.subarray(0, Math.min(bytes.length, HEADER_PREFIX_BYTES));
      knownUncompressedLength = bytes.length;
    }
  }
  const header = parseVolumeHeader(prefix, maxVoxels);
  if (knownUncompressedLength !== null && header.voxOffset + header.voxels * header.bytesPerVoxel > knownUncompressedLength) {
    throw new VolumeFormatError("file is truncated");
  }
  return { dims: header.dims, affine: header.affine, itk: header.itk, format: header.format };
}

export async function readVolume(
  input: ArrayBuffer | Uint8Array,
  maxVoxels = 512 * 512 * 512,
  maxDecodedBytes = Math.min(MAX_DECODED_BYTES_CEILING, maxVoxels * 8 + 1024 * 1024),
): Promise<Volume> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (isGzipped(bytes)) {
    // Validate the header from a bounded prefix, then stream-decode voxels straight into C order.
    const prefix = await gunzipBounded(bytes, HEADER_PREFIX_BYTES, true);
    const header = parseVolumeHeader(prefix, maxVoxels);
    const neededBytes = header.voxOffset + header.voxels * header.bytesPerVoxel;
    if (neededBytes > maxDecodedBytes) {
      throw new VolumeFormatError("compressed volume exceeds maximum allowed decoded size");
    }
    const data = await readGzipCOrder(bytes, header);
    return { dims: header.dims, data, affine: header.affine, itk: header.itk, format: header.format };
  }
  const header = parseVolumeHeader(bytes, maxVoxels);
  const data = readDataCOrder(
    bytes,
    header.voxOffset,
    header.dims,
    header.datatype,
    header.little,
    header.slope,
    header.inter,
  );
  return { dims: header.dims, data, affine: header.affine, itk: header.itk, format: header.format };
}

function parseVolumeHeader(bytes: Uint8Array, maxVoxels: number): ParsedHeader {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le348 = bytes.length >= 348 && dv.getInt32(0, true) === 348;
  const be348 = bytes.length >= 348 && dv.getInt32(0, false) === 348;
  const le540 = bytes.length >= 540 && dv.getInt32(0, true) === 540;
  const be540 = bytes.length >= 540 && dv.getInt32(0, false) === 540;
  if (le348 || be348) return parseNifti1Header(bytes, dv, le348, maxVoxels);
  if (le540 || be540) return parseNifti2Header(dv, le540, maxVoxels);
  if (bytes.length >= 284 && dv.getInt32(0, false) === 1) return parseMghHeader(dv, maxVoxels);
  throw new VolumeFormatError("not a NIfTI-1/2 or MGH/MGZ file");
}

// ---------------------------------------------------------------- geometry

function spatialUnitScale(xyztUnits: number): number {
  const code = xyztUnits & 0x07;
  if (code === 0 || code === 2) return 1;
  if (code === 1) return 1000;
  if (code === 3) return 0.001;
  throw new VolumeFormatError(`unsupported NIfTI spatial unit code ${code}`);
}

function scaleAffine(m: Mat4, factor: number): Mat4 {
  if (factor === 1) return m;
  const out = new Float64Array(m);
  for (let i = 0; i < 12; i++) out[i] *= factor;
  return out;
}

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
  const xd = dx > 0 ? dx : 1;
  const yd = dy > 0 ? dy : 1;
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
  for (let r = 0; r < 3 && similar; r++) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs(f(sform[4 * r + c]) - f(qform[4 * r + c])) > 1e-5) similar = false;
    }
  }
  if (similar && Math.abs(sform[3] - qform[3]) + Math.abs(sform[7] - qform[7]) + Math.abs(sform[11] - qform[11]) > 1e-7) {
    similar = false;
  }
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
    const na = Math.hypot(a[c], a[4 + c], a[8 + c]);
    const nb = Math.hypot(b[c], b[4 + c], b[8 + c]);
    if (Math.abs(na - nb) > 1e-4) return false;
    for (let r = 0; r < 3; r++) {
      if (Math.abs(a[4 * r + c] / na - b[4 * r + c] / nb) > 1e-4) return false;
    }
  }
  return Math.abs(a[3] - b[3]) <= 1e-4 && Math.abs(a[7] - b[7]) <= 1e-4 && Math.abs(a[11] - b[11]) <= 1e-4;
}

/** Columns of the 3×3 part are mutually orthogonal (ITK's orthonormal-direction requirement). */
export function isOrthonormal(A: Mat4, tol = 1e-4): boolean {
  const col = (c: number) => [A[c], A[4 + c], A[8 + c]];
  const n = [0, 1, 2].map((c) => Math.hypot(...col(c)));
  if (n.some((v) => !(v > 0))) return false;
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const u = col(a);
      const v = col(b);
      if (Math.abs((u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (n[a] * n[b])) > tol) return false;
    }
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

function voxelReader(datatype: number, little: boolean): (dv: DataView, byteOffset: number) => number {
  return datatype === 2 ? (dv, o) => dv.getUint8(o)
    : datatype === 256 ? (dv, o) => dv.getInt8(o)
    : datatype === 4 ? (dv, o) => dv.getInt16(o, little)
    : datatype === 512 ? (dv, o) => dv.getUint16(o, little)
    : datatype === 8 ? (dv, o) => dv.getInt32(o, little)
    : datatype === 768 ? (dv, o) => dv.getUint32(o, little)
    : datatype === 16 ? (dv, o) => dv.getFloat32(o, little)
    : (dv, o) => dv.getFloat64(o, little);
}

/** Read voxels from file order (i fastest) directly into C order of (i, j, k). */
function readDataCOrder(
  bytes: Uint8Array,
  offset: number,
  [ni, nj, nk]: [number, number, number],
  datatype: number,
  little: boolean,
  slope: number,
  inter: number,
): Float32Array {
  const n = ni * nj * nk;
  const bpv = VOXEL_BYTES[datatype];
  if (!bpv) throw new VolumeFormatError(`unsupported voxel type ${datatype}`);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + n * bpv > bytes.length) {
    throw new VolumeFormatError("file is truncated");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, n * bpv);
  const out = new Float32Array(n);
  const get = voxelReader(datatype, little);
  const scale = Number.isFinite(slope) && slope !== 0;
  const safeInter = Number.isFinite(inter) ? inter : 0;
  const step = nj * nk;
  let byteOff = 0;
  for (let k = 0; k < nk; k++) {
    for (let j = 0; j < nj; j++) {
      let dst = j * nk + k;
      for (let i = 0; i < ni; i++, byteOff += bpv, dst += step) {
        const raw = get(dv, byteOff);
        const val = scale ? raw * slope + safeInter : raw;
        const f = Math.fround(val);
        out[dst] = Number.isFinite(f) ? f : 0;
      }
    }
  }
  return out;
}

function niftiCommonHeader(
  dims: number[],
  datatype: number,
  rawVoxOffset: number,
  minHeaderBytes: number,
  little: boolean,
  slope: number,
  inter: number,
  pix: number[],
  xyztUnits: number,
  qformCode: number,
  sformCode: number,
  quat: number[],
  srow: number[],
  maxVoxels: number,
  format: "nifti1" | "nifti2",
): ParsedHeader {
  const ndim = dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new VolumeFormatError("expected a 3-D volume");
  }
  const size: [number, number, number] = [dims[1], dims[2], dims[3]];
  if (size.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new VolumeFormatError("invalid dimensions");
  }
  for (let d = 4; d <= ndim; d++) {
    if (dims[d] !== 1) {
      throw new VolumeFormatError("multi-volume or multi-component NIfTI files are not supported; provide a single 3-D T1-weighted volume");
    }
  }
  const n = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(n) || n > maxVoxels) {
    throw new VolumeFormatError("volume is too large");
  }
  const bpv = VOXEL_BYTES[datatype];
  if (!bpv) throw new VolumeFormatError(`unsupported voxel type ${datatype}`);
  if (!Number.isFinite(rawVoxOffset) || rawVoxOffset < 0) {
    throw new VolumeFormatError("invalid voxel offset");
  }
  const voxOffset = Math.max(minHeaderBytes, Math.round(rawVoxOffset));
  const unitScale = spatialUnitScale(xyztUnits);
  const spacing: [number, number, number] = [
    Math.abs(pix[1]) * unitScale,
    Math.abs(pix[2]) * unitScale,
    Math.abs(pix[3]) * unitScale,
  ];
  if (spacing.some((s) => !Number.isFinite(s) || !(s > 0))) {
    throw new VolumeFormatError("invalid voxel spacing");
  }
  const qfac = pix[0] < 0 ? -1 : 1;
  const qform = scaleAffine(
    quaternToMat(quat[0], quat[1], quat[2], quat[3], quat[4], quat[5], pix[1], pix[2], pix[3], qfac),
    unitScale,
  );
  const sform = scaleAffine(new Float64Array([...srow.slice(0, 12), 0, 0, 0, 1]), unitScale);
  const affine = sformCode > 0 ? sform : qformCode > 0 ? qform : pixdimAffine(...spacing);
  if (!affine.every(Number.isFinite)) {
    throw new VolumeFormatError("MRI affine contains invalid coordinates");
  }
  if (qformCode === 0 && sformCode === 0) {
    return {
      dims: size,
      affine,
      itk: itkFromAffine(pixdimAffine(...spacing), size, spacing),
      format,
      voxOffset,
      datatype,
      little,
      slope,
      inter,
      voxels: n,
      bytesPerVoxel: bpv,
    };
  }
  const itkMatrix = itkNiftiMatrix(qform, sform, qformCode, sformCode);
  if (!itkMatrix.every(Number.isFinite)) {
    throw new VolumeFormatError("MRI orientation contains invalid coordinates");
  }
  if (!isOrthonormal(affine)) {
    throw new VolumeFormatError("the image orientation is sheared (non-orthonormal); SimCortex (like ANTs/ITK) cannot use it");
  }
  return {
    dims: size,
    affine,
    itk: itkFromAffine(itkMatrix, size, spacing),
    format,
    voxOffset,
    datatype,
    little,
    slope,
    inter,
    voxels: n,
    bytesPerVoxel: bpv,
  };
}

function parseNifti1Header(bytes: Uint8Array, dv: DataView, little: boolean, maxVoxels: number): ParsedHeader {
  // Verify NIfTI-1 magic ("n+1\0" or "ni1\0") so arbitrary headers with size 348 are rejected before viewer load.
  const magicValid = bytes[344] === 0x6e && (bytes[345] === 0x2b || bytes[345] === 0x69) && bytes[346] === 0x31 && bytes[347] === 0x00;
  if (!magicValid) throw new VolumeFormatError("not a NIfTI-1/2 or MGH/MGZ file");
  // Reuse the shared NIfTI-1 header reader for standard header fields; keep only ITK's separate qform/sform inputs local.
  const shared = parseNiftiHeader(bytes.subarray(0, 348));
  const f32 = (o: number) => dv.getFloat32(o, little);
  const quat = [f32(256), f32(260), f32(264), f32(268), f32(272), f32(276)];
  const srow = Array.from({ length: 12 }, (_, i) => f32(280 + 4 * i));
  return niftiCommonHeader(
    shared.dims,
    shared.datatype,
    shared.voxOffset,
    352,
    shared.littleEndian,
    shared.sclSlope,
    shared.sclInter,
    shared.pixDims,
    shared.xyztUnits,
    shared.qformCode,
    shared.sformCode,
    quat,
    srow,
    maxVoxels,
    "nifti1",
  );
}

function parseNifti2Header(dv: DataView, little: boolean, maxVoxels: number): ParsedHeader {
  const m0 = dv.getUint8(4);
  const m1 = dv.getUint8(5);
  const m2 = dv.getUint8(6);
  const m3 = dv.getUint8(7);
  if (m0 !== 0x6e || (m1 !== 0x2b && m1 !== 0x69) || m2 !== 0x32 || m3 !== 0x00) {
    throw new VolumeFormatError("not a NIfTI-1/2 or MGH/MGZ file");
  }
  const i16 = (o: number) => dv.getInt16(o, little);
  const i32 = (o: number) => dv.getInt32(o, little);
  const f64 = (o: number) => dv.getFloat64(o, little);
  const i64 = (o: number) => Number(dv.getBigInt64(o, little));
  const dims = Array.from({ length: 8 }, (_, i) => i64(16 + 8 * i));
  const pix = Array.from({ length: 8 }, (_, i) => f64(104 + 8 * i));
  const quat = Array.from({ length: 6 }, (_, i) => f64(352 + 8 * i));
  const srow = Array.from({ length: 12 }, (_, i) => f64(400 + 8 * i));
  return niftiCommonHeader(
    dims,
    i16(12),
    i64(168),
    540,
    little,
    f64(176),
    f64(184),
    pix,
    i32(500),
    i32(344),
    i32(348),
    quat,
    srow,
    maxVoxels,
    "nifti2",
  );
}

// ---------------------------------------------------------------- MGH

function parseMghHeader(dv: DataView, maxVoxels: number): ParsedHeader {
  const size: [number, number, number] = [dv.getInt32(4, false), dv.getInt32(8, false), dv.getInt32(12, false)];
  const frames = dv.getInt32(16, false);
  const type = dv.getInt32(20, false);
  if (frames !== 1) throw new VolumeFormatError("multi-frame MGH files are not supported");
  if (size.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new VolumeFormatError("invalid or too large MGH volume");
  }
  const n = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(n) || n > maxVoxels) {
    throw new VolumeFormatError("invalid or too large MGH volume");
  }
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
  if (delta.some((s) => !Number.isFinite(s) || !(s > 0))) {
    throw new VolumeFormatError("invalid voxel spacing");
  }
  // nibabel MGHHeader.get_affine: MdcD = Mdc.T * delta; vol_center = MdcD · dims / 2
  const M = new Float64Array(16);
  for (let r = 0; r < 3; r++) {
    for (let k = 0; k < 3; k++) {
      M[4 * r + k] = mdc[3 * k + r] * delta[k];
    }
  }
  for (let r = 0; r < 3; r++) {
    M[4 * r + 3] = c[r] - (M[4 * r] * size[0] + M[4 * r + 1] * size[1] + M[4 * r + 2] * size[2]) / 2;
  }
  M[15] = 1;
  if (!M.every(Number.isFinite)) {
    throw new VolumeFormatError("MRI affine contains invalid coordinates");
  }
  const typeMap: Record<number, number> = { 0: 2, 1: 8, 3: 16, 4: 4 };
  if (!(type in typeMap)) throw new VolumeFormatError(`unsupported MGH voxel type ${type}`);
  const datatype = typeMap[type];
  return {
    dims: size,
    affine: M,
    itk: itkFromAffine(M, size),
    format: "mgh",
    voxOffset: 284,
    datatype,
    little: false,
    slope: 0,
    inter: 0,
    voxels: n,
    bytesPerVoxel: VOXEL_BYTES[datatype],
  };
}
