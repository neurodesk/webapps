// Pure, zero-DOM NIfTI-1 reader/writer, bounded gzip decompression, and sform/qform harmonization.
import { affineToQuaternion, isOrthonormalAffine, SPATIAL_UNIT_MM } from './affine.js';

/** Compare native voxel grids, allowing 1e-5 rounding error in each affine coefficient. */
export function sameVoxelGrid(left, right) {
  if (![left, right].every((header) => (
    header?.dims?.length >= 4
    && [1, 2, 3].every((axis) => Number.isInteger(header.dims[axis]) && header.dims[axis] > 0)
    && header.affine?.length === 4
    && Array.from(header.affine).every((row) => row?.length === 4 && Array.from(row).every(Number.isFinite))
  ))) return false;
  return [1, 2, 3].every((axis) => left.dims[axis] === right.dims[axis])
    && left.affine.every((row, r) => row.every((value, c) => Math.abs(value - right.affine[r][c]) <= 1e-5));
}

/**
 * Whether two NIfTI-1 headers place every voxel at the same physical location.
 * Compares the eight corner voxels in millimetres (honouring xyzt_units), so an sform and an
 * equivalent qform match, and float32 rounding up to `toleranceMm` is allowed.
 */
export function sameNiftiGrid(first, second, toleranceMm = 0.001) {
  const a = parseNiftiHeader(first);
  const b = parseNiftiHeader(second);
  const dims = a.dims.slice(1, 4);
  if (dims.some((dim, axis) => dim !== b.dims[axis + 1])) return false;
  const scaleA = SPATIAL_UNIT_MM[a.xyztUnits & 7] || 1;
  const scaleB = SPATIAL_UNIT_MM[b.xyztUnits & 7] || 1;
  for (let corner = 0; corner < 8; corner += 1) {
    const voxel = dims.map((dim, axis) => (corner & (1 << axis) ? dim - 1 : 0));
    voxel.push(1);
    for (let row = 0; row < 3; row += 1) {
      const delta = voxel.reduce((sum, value, col) => sum + value * (a.affine[row][col] * scaleA - b.affine[row][col] * scaleB), 0);
      if (!Number.isFinite(delta) || Math.abs(delta) > toleranceMm) return false;
    }
  }
  return true;
}

function headerIsLittleEndian(view) {
  if (view.byteLength < 348) throw new Error('Input must be a NIfTI-1 image.');
  if (view.getInt32(0, true) === 348) return true;
  if (view.getInt32(0, false) === 348) return false;
  throw new Error('Input must be a NIfTI-1 image.');
}

export function parseNiftiHeader(headerBuffer) {
  const view = headerBuffer instanceof DataView ? headerBuffer : new DataView(toArrayBuffer(headerBuffer));
  const littleEndian = headerIsLittleEndian(view);
  const rawSlope = view.getFloat32(112, littleEndian);
  const scaled = Number.isFinite(rawSlope) && rawSlope !== 0;
  const dims = [];
  const pixDims = [];
  for (let i = 0; i < 8; i += 1) dims.push(view.getInt16(40 + i * 2, littleEndian));
  for (let i = 0; i < 8; i += 1) pixDims.push(view.getFloat32(76 + i * 4, littleEndian));
  return {
    dims,
    littleEndian,
    nx: dims[1],
    ny: dims[2],
    nz: dims[3],
    pixDims,
    voxelSize: [pixDims[1] || 1, pixDims[2] || 1, pixDims[3] || 1],
    intentCode: view.getInt16(68, littleEndian),
    datatype: view.getInt16(70, littleEndian),
    bitpix: view.getInt16(72, littleEndian),
    xyztUnits: view.getUint8(123),
    qformCode: view.getInt16(252, littleEndian),
    sformCode: view.getInt16(254, littleEndian),
    voxOffset: view.getFloat32(108, littleEndian),
    sclSlope: scaled ? rawSlope : 1,
    sclInter: scaled ? view.getFloat32(116, littleEndian) || 0 : 0,
    affine: extractAffine(view),
  };
}

/**
 * Copy an uncompressed NIfTI-1 image without its free-text fields or extensions.
 * Conversion exports use this with filtered JSON: those header regions may also
 * contain patient text. Geometry, scaling, voxel order and voxel bytes stay intact.
 */
export function clearNiftiText(bufferLike) {
  const bytes = new Uint8Array(toArrayBuffer(bufferLike)).slice();
  if (!isValidNifti1(bytes)) throw new Error('Input must be a NIfTI-1 image.');
  const { voxOffset: offset } = parseNiftiHeader(bytes);
  if (!Number.isInteger(offset) || offset < 352 || offset > bytes.length) {
    throw new Error('Invalid NIfTI voxel offset.');
  }
  bytes.fill(0, 4, 39);
  bytes.fill(0, 148, 252);
  bytes.fill(0, 328, 344);
  bytes.fill(0, 348, offset);
  return bytes;
}

export function extractAffine(view) {
  const dataView = view instanceof DataView ? view : new DataView(toArrayBuffer(view));
  const littleEndian = headerIsLittleEndian(dataView);
  const sformCode = dataView.getInt16(254, littleEndian);
  const qformCode = dataView.getInt16(252, littleEndian);
  if (sformCode > 0) return extractSformAffine(dataView, littleEndian);
  if (qformCode > 0) return extractQformAffine(dataView, littleEndian);
  const pixDims = [];
  for (let i = 0; i < 4; i += 1) pixDims.push(dataView.getFloat32(76 + i * 4, littleEndian));
  return [
    new Float64Array([pixDims[1] || 1, 0, 0, 0]),
    new Float64Array([0, pixDims[2] || 1, 0, 0]),
    new Float64Array([0, 0, pixDims[3] || 1, 0]),
    new Float64Array([0, 0, 0, 1]),
  ];
}

export function isGzipped(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(toArrayBuffer(data));
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function isValidNifti1(data) {
  const buffer = toArrayBuffer(data);
  if (buffer.byteLength < 347) return false;
  const view = new DataView(buffer);
  return view.getUint8(344) === 0x6e
    && (view.getUint8(345) === 0x2b || view.getUint8(345) === 0x69)
    && view.getUint8(346) === 0x31;
}

/** Browser/WASM address-space ceiling for a single input, including after inflation. */
export const MAX_INPUT_BYTES = 2_000_000_000;

function gzipReadError(error) {
  if (error?.name === 'AbortError') return error;
  const msg = String(error?.message ?? error ?? '');
  if (/trailing|junk found after/i.test(msg) || error?.code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END') {
    return new Error('This gzip file has multiple compressed members (such as bgzip) or trailing padding, which the browser gzip decoder does not support; re-compress it as a single standard .gz file.');
  }
  if (/truncat|unexpected end|eof|buf_error/i.test(msg) || error?.code === 'Z_BUF_ERROR') {
    return new Error('Compressed input was truncated. Get a complete copy and try again.');
  }
  return new Error('This compressed file is damaged or incomplete. Get a fresh copy and try again.');
}

/**
 * Uncompressed NIfTI bytes; uncompressed input is returned unchanged.
 * With `maxBytes` (e.g. 352 for a header), decompression stops once at least that many bytes
 * are decoded, so the result may be longer than `maxBytes` but is usually far shorter than the
 * whole image. Set maxOutputBytes to enforce a hard limit instead of reading a prefix.
 */
export async function decodeNiftiBuffer(bufferLike, { maxBytes = Infinity, maxOutputBytes = Infinity } = {}) {
  const buffer = toArrayBuffer(bufferLike);
  if (!isGzipped(buffer)) return buffer;
  if (typeof DecompressionStream === 'function') {
    return (await readGzipStream(new Blob([buffer]).stream(), { maxBytes, maxOutputBytes })).buffer;
  }
  let gunzipSync;
  try {
    ({ gunzipSync } = await import('node:zlib'));
  } catch (error) {
    throw new Error(`Compressed NIfTI decoding requires DecompressionStream or node:zlib: ${error.message}`);
  }
  try {
    const options = Number.isFinite(maxOutputBytes) ? { maxOutputLength: maxOutputBytes } : {};
    return toArrayBuffer(gunzipSync(new Uint8Array(buffer), options));
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw sizeError(maxOutputBytes);
    throw gzipReadError(error);
  }
}

function sizeError(limit) {
  return new Error(`Decompressed input exceeds the maximum allowed size (${limit} bytes). Use a smaller file.`);
}

/** Decode gzip by signature, preserving plain bytes (including already decoded HTTP responses). */
export async function inflateGzip(input, options) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isGzipped(bytes)) return bytes;
  return readGzipStream(new Blob([bytes]).stream(), options);
}

/** Compress bytes with standard gzip using Web CompressionStream (browsers + Node 18+). */
export async function gzipBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(toArrayBuffer(input));
  if (typeof CompressionStream !== 'function') {
    throw new Error('Gzip encoding requires CompressionStream.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Both single-file NIfTI versions store all size fields in the first 352 bytes.
// Use stored bits per voxel and every declared dimension, including time and vector axes.
function declaredNiftiBytes(header) {
  const view = new DataView(header.buffer);
  const v2 = view.getUint32(4) === 0x6e2b3200; // n+2
  if (!v2 && view.getUint32(344) !== 0x6e2b3100) return null; // n+1
  const size = v2 ? 540 : 348;
  const little = view.getInt32(0, true) === size;
  if (view.getInt32(0, little) !== size) return null;
  const dim = (i) => (v2 ? Number(view.getBigInt64(16 + i * 8, little)) : view.getInt16(40 + i * 2, little));
  const rank = dim(0);
  const bits = view.getInt16(v2 ? 14 : 72, little);
  const offset = v2 ? Number(view.getBigInt64(168, little)) : view.getFloat32(108, little);
  if (rank < 1 || rank > 7 || ![1, 8, 16, 24, 32, 64, 128, 256].includes(bits)
    || !Number.isSafeInteger(offset) || offset < size + 4) return null;
  let voxels = 1;
  for (let i = 1; i <= rank; i += 1) {
    const n = dim(i);
    if (n < 1) return null;
    voxels *= n;
  }
  const bytes = offset + Math.ceil(voxels * bits / 8);
  return Number.isSafeInteger(voxels) && Number.isSafeInteger(bytes) ? bytes : null;
}

const NIFTI_PADDING_BYTES = 64 * 1024;

/** maxBytes stops a header read early. maxOutputBytes rejects oversized data, never truncates it. */
export async function readGzipStream(source, { maxBytes = Infinity, maxOutputBytes, fallbackMaxBytes = MAX_INPUT_BYTES } = {}) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Gzip decoding requires DecompressionStream. Use a newer browser or decompress the file first.');
  }
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  const header = maxOutputBytes === undefined ? new Uint8Array(352) : null;
  let declared = null;
  let limit = maxOutputBytes ?? fallbackMaxBytes;
  let length = 0;
  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (header && length < header.length) {
        header.set(value.subarray(0, header.length - length), length);
        if (length + value.byteLength >= header.length) {
          declared = declaredNiftiBytes(header);
          if (declared !== null) limit = declared + NIFTI_PADDING_BYTES;
        }
      }
      length += value.byteLength;
      if (length > limit) break;
      chunks.push(value);
    }
  } catch (error) {
    throw gzipReadError(error);
  } finally {
    if (length >= maxBytes || length > limit) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (length > limit) {
    if (declared !== null) {
      throw new Error(`Decompressed NIfTI data exceeds the declared image size (${declared} bytes) plus padding. Check the header or get a fresh copy.`);
    }
    throw sizeError(limit);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export async function readNifti(bufferLike, OutputCtor = Float32Array) {
  return readNiftiImageData(await decodeNiftiBuffer(bufferLike), OutputCtor);
}

export function readNiftiImageData(bufferLike, OutputCtor = Float32Array) {
  const buffer = toArrayBuffer(bufferLike);
  const view = new DataView(buffer);
  const header = parseNiftiHeader(view);
  const output = readScaledVoxels(view, header, header.nx * header.ny * header.nz, OutputCtor);
  return { data: output, header, dims: [header.nx, header.ny, header.nz] };
}

/** Every frame of a 4D (or higher) NIfTI, frame-major: voxel v of frame t is data[t * nx * ny * nz + v]. */
export function readNiftiFrames(bufferLike, OutputCtor = Float32Array) {
  const buffer = toArrayBuffer(bufferLike);
  const view = new DataView(buffer);
  const header = parseNiftiHeader(view);
  let frames = 1;
  for (let d = 4; d <= header.dims[0]; d += 1) frames *= Math.max(1, header.dims[d]);
  const output = readScaledVoxels(view, header, header.nx * header.ny * header.nz * frames, OutputCtor);
  return { data: output, header, dims: [header.nx, header.ny, header.nz], frames };
}

function readScaledVoxels(view, header, total, OutputCtor) {
  const dataStart = Math.ceil(header.voxOffset);
  const stride = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 }[header.datatype];
  if (!stride) throw new Error(`Unsupported NIfTI datatype: ${header.datatype}`);
  if (
    !Number.isSafeInteger(total) || total < 1
    || !Number.isSafeInteger(dataStart) || dataStart < 348
  ) {
    throw new Error('Invalid image size.');
  }
  if (dataStart + total * stride > view.byteLength) {
    throw new Error('NIfTI image data is truncated.');
  }
  const output = new OutputCtor(total);
  for (let i = 0; i < total; i += 1) {
    output[i] = readVoxel(view, dataStart, i, header.datatype, header.littleEndian) * header.sclSlope + header.sclInter;
  }
  return output;
}

export function parseNiftiVolume(bufferLike, options = {}) {
  let buffer = toArrayBuffer(bufferLike);
  if (isGzipped(buffer)) {
    if (typeof options.decompress !== 'function') throw new Error('Compressed NIfTI requires a decompress function');
    buffer = toArrayBuffer(options.decompress(buffer));
  }
  const header = parseNiftiHeader(buffer);
  const dimCount = header.dims[0];
  const timepoints = header.dims[4] || 1;
  if (dimCount > 4 || (dimCount === 4 && timepoints !== 1)) {
    throw new Error(`Unsupported NIfTI shape ${header.dims.slice(1, dimCount + 1).join('x')}; only 3D or singleton 4D volumes are supported.`);
  }
  const { data } = readNiftiImageData(buffer, options.OutputCtor || Float32Array);
  return {
    imageData: data,
    dims: [header.nx, header.ny, header.nz],
    voxelSize: header.voxelSize.map((value) => Math.abs(value) || 1),
    headerBytes: extractNiftiHeader(buffer),
    affine: header.affine,
    header,
  };
}

/**
 * Read a NIfTI-1 header using a slice or a gzip stream stopped after the header.
 * Without streaming support, gzip retains the full-buffer compatibility fallback.
 */
export async function readNiftiHeader(file) {
  const head = await file.slice(0, 352).arrayBuffer();
  let decoded = head;
  if (isGzipped(head)) {
    decoded = typeof DecompressionStream === 'function' && typeof file.stream === 'function'
      ? await readGzipStream(file.stream(), { maxBytes: 352 })
      : await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 352 });
  }
  return parseNiftiHeader(decoded);
}

/**
 * The size of a NIfTI file for an input summary, from its header alone:
 * spatial dims, voxel spacing in mm, 2 or 3 dimensions (a single slice is 2D)
 * and the number of volumes.
 */
export async function describeNiftiFile(file) {
  const header = await readNiftiHeader(file);
  const rank = Math.max(1, Math.min(7, header.dims[0]));
  const spatial = header.dims.slice(1, Math.min(rank, 3) + 1);
  const dimensionality = spatial.length === 3 && spatial[2] === 1 ? 2 : spatial.length;
  const frames = header.dims.slice(4, rank + 1).reduce((product, size) => product * Math.max(1, size), 1);
  const spacingScale = SPATIAL_UNIT_MM[header.xyztUnits & 7] || 1;
  return {
    name: file.name,
    dims: frames > 1 ? [...spatial, frames] : spatial.slice(0, dimensionality),
    spacingMm: header.voxelSize.slice(0, dimensionality).map((value) => (Math.abs(value) || 1) * spacingScale),
    dimensionality,
    frames,
  };
}

export function extractNiftiHeader(bufferLike) {
  const buffer = toArrayBuffer(bufferLike);
  const view = new DataView(buffer);
  const headerSize = Math.ceil(view.getFloat32(108, headerIsLittleEndian(view)) || 352);
  return buffer.slice(0, headerSize);
}

export function createUint8Nifti(data, sourceHeader, dims = null) {
  return createTypedNifti(data, sourceHeader, { datatype: 2, bitpix: 8, bytesPerVoxel: 1, dims });
}

export function createFloat32Nifti(data, sourceHeader, dims = null) {
  return createTypedNifti(data, sourceHeader, { datatype: 16, bitpix: 32, bytesPerVoxel: 4, dims });
}

export function createFloat64Nifti(data, sourceHeader, dims = null) {
  return createTypedNifti(data, sourceHeader, { datatype: 64, bitpix: 64, bytesPerVoxel: 8, dims });
}

/**
 * An RGB24 NIfTI (datatype 128): `rgb` holds one red, green, blue byte triplet per voxel, in
 * voxel order, as NiiVue and FSL read colour images.
 */
export function createRgb24Nifti(rgb, sourceHeader, dims = null) {
  if (!(rgb instanceof Uint8Array) || rgb.length % 3 !== 0) throw new Error('RGB24 data must be a Uint8Array of byte triplets.');
  const { view, headerSize } = typedNiftiBuffer(sourceHeader, rgb.length / 3, { datatype: 128, bitpix: 24, bytesPerVoxel: 3, dims });
  new Uint8Array(view.buffer, headerSize).set(rgb);
  view.setFloat32(124, 0, headerIsLittleEndian(view));
  view.setFloat32(128, 0, headerIsLittleEndian(view));
  return view.buffer;
}

export function createMaskNifti(maskData, sourceHeader, dims = null) {
  const uint8 = maskData instanceof Uint8Array ? maskData : Uint8Array.from(maskData, (value) => (value ? 1 : 0));
  return createUint8Nifti(uint8, sourceHeader, dims);
}

export function createNiftiFromData(data, sourceHeader, options = {}) {
  const format = NIFTI_FORMAT_BY_ARRAY.get(data?.constructor);
  if (!format) throw new Error(`Unsupported volume datatype: ${data?.constructor?.name || typeof data}`);
  const output = createTypedNifti(data, sourceHeader, {
    ...format,
    dims: options.dims || null,
    preserveScaling: options.preserveScaling === true,
  });
  writeDisplayFields(new DataView(output), data, options);
  return output;
}

export function allocateNifti(sourceHeader, ArrayType, length, options = {}) {
  const format = NIFTI_FORMAT_BY_ARRAY.get(ArrayType);
  if (!format) throw new Error(`Unsupported volume datatype: ${ArrayType?.name || typeof ArrayType}`);
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('Invalid image size.');
  const { buffer, headerSize, littleEndian } = typedNiftiBuffer(sourceHeader, length, {
    ...format,
    dims: options.dims || null,
    preserveScaling: options.preserveScaling === true,
  });
  if (!littleEndian || headerSize % format.bytesPerVoxel !== 0) return null;
  const data = new ArrayType(buffer, headerSize, length);
  return {
    buffer,
    data,
    finish: (finalOptions = options) => {
      writeDisplayFields(new DataView(buffer), data, finalOptions);
      return buffer;
    },
  };
}

const ROBUST_SAMPLE_LIMIT = 65536;
const INV_2_32 = 1 / 4294967296;

function robustCalMax(data) {
  if (!data?.length) return -Infinity;
  if (data instanceof Uint8Array || data instanceof Int8Array) {
    let max = -Infinity;
    for (let i = 0; i < data.length; i += 1) {
      if (data[i] > max) max = data[i];
    }
    return max;
  }
  const capacity = Math.min(data.length, ROBUST_SAMPLE_LIMIT);
  const samples = new Float64Array(capacity);
  let rawMax = -Infinity;
  let count = 0;
  let prng = 0x9e3779b9;
  let w = 0;
  let skip = -1;
  const nextUniform = () => {
    prng ^= prng << 13;
    prng ^= prng >>> 17;
    prng ^= prng << 5;
    return (prng >>> 0) * INV_2_32;
  };
  const nextSkip = (weight) => Math.floor(Math.log(nextUniform()) / Math.log(1 - Math.min(weight, 1 - 1e-12)));
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value)) continue;
    if (value > rawMax) rawMax = value;
    if (value === 0) continue;
    if (count < capacity) {
      samples[count] = value;
      count += 1;
      if (count === capacity) {
        w = Math.exp(Math.log(nextUniform()) / capacity);
        skip = nextSkip(w);
      }
    } else if (skip > 0) {
      skip -= 1;
    } else {
      samples[Math.floor(nextUniform() * capacity)] = value;
      w *= Math.exp(Math.log(nextUniform()) / capacity);
      skip = nextSkip(w);
    }
  }
  if (!Number.isFinite(rawMax)) return -Infinity;
  if (count < 3) return rawMax;

  const view = count === samples.length ? samples : samples.subarray(0, count);
  view.sort();
  const hiIndex = Math.min(count - 1, Math.max(0, Math.floor((count - 1) * 0.98)));
  const high = view[hiIndex];
  return Number.isFinite(high) && high > 0 ? high : rawMax;
}

function writeDisplayFields(view, data, options) {
  const littleEndian = headerIsLittleEndian(view);
  if (options.spacing) {
    view.setFloat32(80, options.spacing[0], littleEndian);
    view.setFloat32(84, options.spacing[1], littleEndian);
    view.setFloat32(88, options.spacing[2], littleEndian);
  }
  let min = options.calMin;
  let max = options.calMax;
  if (options.range === 'auto') {
    min = Infinity;
    max = -Infinity;
    for (const value of data) {
      if (!Number.isFinite(value)) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  } else if (max === 'robust') {
    max = robustCalMax(data);
  } else if (!Number.isFinite(max)) {
    max = -Infinity;
    for (const value of data) if (Number.isFinite(value) && value > max) max = value;
  }
  const safeMax = Number.isFinite(max) ? max : 1;
  view.setFloat32(124, options.clampCalMax === false ? safeMax : Math.max(1, safeMax), littleEndian);
  view.setFloat32(128, Number.isFinite(min) ? min : 0, littleEndian);
}

export function createNiftiHeaderFromVolume(volume) {
  const headerSize = 352;
  const buffer = new ArrayBuffer(headerSize);
  const view = new DataView(buffer);
  const hdr = volume?.hdr || {};
  const dims = normalizeNiftiDims(hdr.dims || volume?.dims || [1, 1, 1]);
  const pixDims = normalizePixDims(hdr.pixDims || hdr.pixdim || volume?.pixDims || volume?.pixdim);

  view.setInt32(0, 348, true);
  for (let i = 0; i < 8; i += 1) view.setInt16(40 + i * 2, dims[i] || 0, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  for (let i = 0; i < 8; i += 1) view.setFloat32(76 + i * 4, pixDims[i] || 1, true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, hdr.scl_slope ?? hdr.sclSlope ?? 1, true);
  view.setFloat32(116, hdr.scl_inter ?? hdr.sclInter ?? 0, true);
  view.setUint8(123, 10);
  view.setInt16(252, hdr.qform_code || 1, true);
  view.setInt16(254, hdr.sform_code || 1, true);
  if (hdr.affine) {
    for (let i = 0; i < 4; i += 1) {
      view.setFloat32(280 + i * 4, hdr.affine[0]?.[i] || 0, true);
      view.setFloat32(296 + i * 4, hdr.affine[1]?.[i] || 0, true);
      view.setFloat32(312 + i * 4, hdr.affine[2]?.[i] || 0, true);
    }
  }
  view.setUint8(344, 0x6e);
  view.setUint8(345, 0x2b);
  view.setUint8(346, 0x31);
  view.setUint8(347, 0x00);
  return buffer;
}

export function createNiftiFromVolume(volume) {
  const header = createNiftiHeaderFromVolume(volume);
  const data = volume?.img || volume?.image || new Float32Array(0);
  return createNiftiFromData(data, header, { preserveScaling: true });
}

/** Standard ITK/ANTs sheared-sform error message. */
export const SHEARED_SFORM_MESSAGE =
  'NIfTI sform is not orthonormal (sheared) and there is no qform; resample it to an orthogonal grid.';

function toUint8View(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

/** Parse a single-file NIfTI-1 header returning both sform and qform matrices, or null if not NIfTI-1. */
export function parseNifti1Header(bufferLike) {
  const bytes = toUint8View(bufferLike);
  if (bytes.byteLength < 348) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian;
  if (view.getInt32(0, true) === 348) littleEndian = true;
  else if (view.getInt32(0, false) === 348) littleEndian = false;
  else return null;
  if (bytes[344] !== 0x6e || bytes[345] !== 0x2b || bytes[346] !== 0x31 || bytes[347] !== 0x00) return null;
  const dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, littleEndian));
  const pixDims = Array.from({ length: 8 }, (_, i) => view.getFloat32(76 + i * 4, littleEndian));
  const datatype = view.getInt16(70, littleEndian);
  const voxOffset = view.getFloat32(108, littleEndian);
  const sclSlope = view.getFloat32(112, littleEndian);
  const sclInter = view.getFloat32(116, littleEndian);
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);
  const sform = [
    Array.from({ length: 4 }, (_, c) => view.getFloat32(280 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(296 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(312 + c * 4, littleEndian)),
  ];
  const qform = extractQformAffine(view, littleEndian).slice(0, 3).map((row) => Array.from(row));
  return { bytes, view, littleEndian, dims, pixDims, datatype, voxOffset, sclSlope, sclInter, qformCode, sformCode, sform, qform };
}

/** Throws if an uncompressed NIfTI-1 header has a sheared sform and no qform. */
export function checkOrthonormalNifti(bufferLike) {
  const header = parseNifti1Header(bufferLike);
  if (!header) return;
  if (header.sformCode > 0 && header.qformCode <= 0 && !isOrthonormalAffine(header.sform)) {
    throw new Error(SHEARED_SFORM_MESSAGE);
  }
}

/**
 * Inspect and harmonize an uncompressed NIfTI-1 buffer so ITK uses the NIfTI-preferred sform
 * when both sform and qform exist and disagree.
 */
export function inspectAndHarmonizeNifti(
  bufferLike,
  label = 'The image',
  { noticeVerb = 'harmonized', noticeSuffix = '' } = {},
) {
  const bytes = toUint8View(bufferLike);
  const header = parseNifti1Header(bytes);
  if (!header) {
    return { bytes, harmonized: false, shearedWithQform: false, notices: [] };
  }
  const { sformCode, qformCode, sform, qform, pixDims, littleEndian } = header;
  if (sformCode <= 0) {
    return { bytes, harmonized: false, shearedWithQform: false, notices: [] };
  }
  if (!isOrthonormalAffine(sform)) {
    if (qformCode <= 0) throw new Error(SHEARED_SFORM_MESSAGE);
    return {
      bytes,
      harmonized: false,
      shearedWithQform: true,
      notices: [
        `Warning: ${label} has a sheared sform; ITK uses the orthogonal qform instead, which may differ from the viewer.`,
      ],
    };
  }
  if (qformCode <= 0) {
    return { bytes, harmonized: false, shearedWithQform: false, notices: [] };
  }

  let agrees = true;
  for (let r = 0; r < 3 && agrees; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (Math.abs(sform[r][c] - qform[r][c]) > 1e-4) {
        agrees = false;
        break;
      }
    }
  }
  if (agrees) {
    const norms = [0, 1, 2].map((c) => Math.hypot(sform[0][c], sform[1][c], sform[2][c]));
    if (norms.every((n, i) => Math.abs(n - pixDims[i + 1]) <= 1e-4)) {
      return { bytes, harmonized: false, shearedWithQform: false, notices: [] };
    }
  }

  const out = new Uint8Array(bytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const { qfac, pixdim, quatern, qoffset } = affineToQuaternion(sform);
  view.setFloat32(76, qfac, littleEndian);
  view.setFloat32(80, pixdim[0], littleEndian);
  view.setFloat32(84, pixdim[1], littleEndian);
  view.setFloat32(88, pixdim[2], littleEndian);
  view.setFloat32(256, quatern[0], littleEndian);
  view.setFloat32(260, quatern[1], littleEndian);
  view.setFloat32(264, quatern[2], littleEndian);
  view.setFloat32(268, qoffset[0], littleEndian);
  view.setFloat32(272, qoffset[1], littleEndian);
  view.setFloat32(276, qoffset[2], littleEndian);
  const notice = `${label} header qform disagreed with sform and was ${noticeVerb} to match sform${noticeSuffix}.`;
  return {
    bytes: out,
    harmonized: true,
    shearedWithQform: false,
    notices: [notice],
  };
}

export function harmonizeNiftiSform(bufferLike) {
  return inspectAndHarmonizeNifti(bufferLike).bytes;
}

const NIFTI_FORMAT_BY_ARRAY = new Map([
  [Int8Array, { datatype: 256, bitpix: 8, bytesPerVoxel: 1 }],
  [Uint8Array, { datatype: 2, bitpix: 8, bytesPerVoxel: 1 }],
  [Int16Array, { datatype: 4, bitpix: 16, bytesPerVoxel: 2 }],
  [Uint16Array, { datatype: 512, bitpix: 16, bytesPerVoxel: 2 }],
  [Int32Array, { datatype: 8, bitpix: 32, bytesPerVoxel: 4 }],
  [Uint32Array, { datatype: 768, bitpix: 32, bytesPerVoxel: 4 }],
  [Float32Array, { datatype: 16, bitpix: 32, bytesPerVoxel: 4 }],
  [Float64Array, { datatype: 64, bitpix: 64, bytesPerVoxel: 8 }],
]);

function createTypedNifti(data, sourceHeader, options) {
  const { view, headerSize, littleEndian } = typedNiftiBuffer(sourceHeader, data.length, options);
  writeTypedData(view, headerSize, data, options.datatype, littleEndian);
  return view.buffer;
}

function typedNiftiBuffer(sourceHeader, length, options) {
  const header = toArrayBuffer(sourceHeader);
  const srcView = new DataView(header);
  const littleEndian = headerIsLittleEndian(srcView);
  const headerSize = Math.ceil(srcView.getFloat32(108, littleEndian) || 352);
  const buffer = new ArrayBuffer(headerSize + length * options.bytesPerVoxel);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  bytes.set(new Uint8Array(header).slice(0, headerSize));

  view.setInt16(70, options.datatype, littleEndian);
  view.setInt16(72, options.bitpix, littleEndian);
  view.setInt16(40, 3, littleEndian);
  view.setInt16(48, 1, littleEndian);
  view.setFloat32(108, headerSize, littleEndian);
  if (!options.preserveScaling) {
    view.setFloat32(112, 1, littleEndian);
    view.setFloat32(116, 0, littleEndian);
  }
  if (options.dims) {
    view.setInt16(42, options.dims[0], littleEndian);
    view.setInt16(44, options.dims[1], littleEndian);
    view.setInt16(46, options.dims[2], littleEndian);
    if (options.dims.length > 3 && options.dims[3] > 1) {
      view.setInt16(40, 4, littleEndian);
      view.setInt16(48, options.dims[3], littleEndian);
    }
  }
  return { buffer, view, headerSize, littleEndian };
}

function normalizeNiftiDims(dims) {
  const result = [3, 1, 1, 1, 1, 1, 1, 1];
  if (!Array.isArray(dims) && !(dims instanceof Int16Array) && !(dims instanceof Uint16Array)) return result;
  if (dims.length >= 4 && dims[0] <= 7) {
    for (let i = 0; i < Math.min(8, dims.length); i += 1) result[i] = dims[i] || result[i];
    result[0] = Math.max(3, result[0]);
    return result;
  }
  for (let i = 0; i < Math.min(3, dims.length); i += 1) result[i + 1] = dims[i] || 1;
  return result;
}

function normalizePixDims(pixDims) {
  const result = [1, 1, 1, 1, 1, 1, 1, 1];
  if (!Array.isArray(pixDims) && !(pixDims instanceof Float32Array) && !(pixDims instanceof Float64Array)) return result;
  if (pixDims.length >= 4) {
    for (let i = 0; i < Math.min(8, pixDims.length); i += 1) result[i] = pixDims[i] || result[i];
    return result;
  }
  for (let i = 0; i < Math.min(3, pixDims.length); i += 1) result[i + 1] = pixDims[i] || 1;
  return result;
}

function writeFloat32Data(view, offset, data, littleEndian) {
  for (let i = 0; i < data.length; i += 1) view.setFloat32(offset + i * 4, data[i], littleEndian);
}

function writeFloat64Data(view, offset, data, littleEndian) {
  for (let i = 0; i < data.length; i += 1) view.setFloat64(offset + i * 8, data[i], littleEndian);
}

function writeTypedData(view, offset, data, datatype, littleEndian) {
  switch (datatype) {
    case 2: new Uint8Array(view.buffer, offset).set(data); break;
    case 4: for (let i = 0; i < data.length; i += 1) view.setInt16(offset + i * 2, data[i], littleEndian); break;
    case 8: for (let i = 0; i < data.length; i += 1) view.setInt32(offset + i * 4, data[i], littleEndian); break;
    case 16: writeFloat32Data(view, offset, data, littleEndian); break;
    case 64: writeFloat64Data(view, offset, data, littleEndian); break;
    case 256: new Int8Array(view.buffer, offset).set(data); break;
    case 512: for (let i = 0; i < data.length; i += 1) view.setUint16(offset + i * 2, data[i], littleEndian); break;
    case 768: for (let i = 0; i < data.length; i += 1) view.setUint32(offset + i * 4, data[i], littleEndian); break;
    default: throw new Error(`Unsupported output datatype: ${datatype}`);
  }
}

function readVoxel(view, dataStart, index, datatype, littleEndian) {
  switch (datatype) {
    case 2: return view.getUint8(dataStart + index);
    case 4: return view.getInt16(dataStart + index * 2, littleEndian);
    case 8: return view.getInt32(dataStart + index * 4, littleEndian);
    case 16: return view.getFloat32(dataStart + index * 4, littleEndian);
    case 64: return view.getFloat64(dataStart + index * 8, littleEndian);
    case 256: return view.getInt8(dataStart + index);
    case 512: return view.getUint16(dataStart + index * 2, littleEndian);
    case 768: return view.getUint32(dataStart + index * 4, littleEndian);
    default: throw new Error(`Unsupported NIfTI datatype: ${datatype}`);
  }
}

function extractSformAffine(view, littleEndian) {
  const affine = [
    new Float64Array(4),
    new Float64Array(4),
    new Float64Array(4),
    new Float64Array([0, 0, 0, 1]),
  ];
  for (let i = 0; i < 4; i += 1) {
    affine[0][i] = view.getFloat32(280 + i * 4, littleEndian);
    affine[1][i] = view.getFloat32(296 + i * 4, littleEndian);
    affine[2][i] = view.getFloat32(312 + i * 4, littleEndian);
  }
  return affine;
}

function extractQformAffine(view, littleEndian) {
  const pixDims = [];
  for (let i = 0; i < 4; i += 1) pixDims.push(view.getFloat32(76 + i * 4, littleEndian));
  const qb = view.getFloat32(256, littleEndian);
  const qc = view.getFloat32(260, littleEndian);
  const qd = view.getFloat32(264, littleEndian);
  const qx = view.getFloat32(268, littleEndian);
  const qy = view.getFloat32(272, littleEndian);
  const qz = view.getFloat32(276, littleEndian);
  const sqr = qb * qb + qc * qc + qd * qd;
  const qa = sqr > 1 ? 0 : Math.sqrt(1 - sqr);
  const qfac = pixDims[0] < 0 ? -1 : 1;
  const rotation = [
    [qa * qa + qb * qb - qc * qc - qd * qd, 2 * (qb * qc - qa * qd), 2 * (qb * qd + qa * qc)],
    [2 * (qb * qc + qa * qd), qa * qa + qc * qc - qb * qb - qd * qd, 2 * (qc * qd - qa * qb)],
    [2 * (qb * qd - qa * qc), 2 * (qc * qd + qa * qb), qa * qa + qd * qd - qb * qb - qc * qc],
  ];
  return [
    new Float64Array([rotation[0][0] * pixDims[1], rotation[0][1] * pixDims[2], rotation[0][2] * pixDims[3] * qfac, qx]),
    new Float64Array([rotation[1][0] * pixDims[1], rotation[1][1] * pixDims[2], rotation[1][2] * pixDims[3] * qfac, qy]),
    new Float64Array([rotation[2][0] * pixDims[1], rotation[2][1] * pixDims[2], rotation[2][2] * pixDims[3] * qfac, qz]),
    new Float64Array([0, 0, 0, 1]),
  ];
}

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  throw new Error('Expected ArrayBuffer or typed array');
}
