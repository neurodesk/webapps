// The lossless export: a merged result (`job.merge`) in one file, every value with its float64 bits,
// NaN payloads and signed zeros included. README.md "Lossless export" documents the layout; the
// command line and the web app write it with writeLossless, so both give the same bytes.
import { validateVolumeDescriptor } from './nifti.js';

const MAGIC = 'SAMSRFLX';
const PREAMBLE = 16;
// Analysed vertices are uint32 indices, so no surface has more.
const MAX_VERTICES = 2 ** 32 - 1;
export const LOSSLESS_FORMAT = 'samsrf-lossless-maps';
export const LOSSLESS_VERSION = 1;
export const LOSSLESS_VERTEX_HRF_VERSION = 2;
const SUPPORTED_VERSIONS = [LOSSLESS_VERSION, LOSSLESS_VERTEX_HRF_VERSION];
const PRECISIONS = ['double', 'single'];

// Typed arrays are copied as bytes, never through a Number, which may not keep a NaN's bits.
function requireLittleEndian() {
  if (new Uint8Array(Uint16Array.of(1).buffer)[0] !== 1) fail('reading and writing need a little-endian platform');
}

/** The lossless file of the map set `prefix` (`lh_pRF_Gaussian` → `lh_pRF_Gaussian_lossless.bin`). */
export function losslessName(prefix) {
  return `${prefix}_lossless.bin`;
}

function fail(message) {
  throw new Error(`lossless export: ${message}`);
}

function bytesOf(array) {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

function checkRows(name, rows, vertices) {
  if (!Array.isArray(rows?.values) || !rows.values.every((value) => typeof value === 'string')) fail(`${name}.values must be an array of row names`);
  if (rows.vertices !== vertices) fail(`${name}.vertices must be ${vertices}`);
  if (!(rows.data instanceof Float64Array) || rows.data.length !== rows.values.length * vertices) fail(`${name}.data must be a Float64Array of values.length x vertices values`);
}

function validateVertexHrfNames(list, label) {
  if (!Array.isArray(list) || !list.every((value) => typeof value === 'string') || list.length !== 5) {
    fail(`${label} must name 5 HRF rows`);
  }
  const seenSlots = new Set();
  for (const row of list) {
    const lower = row.toLowerCase();
    if (lower === 'rlat') seenSlots.add(0);
    else if (lower === 'ulat') seenSlots.add(1);
    else if (lower === 'rdisp') seenSlots.add(2);
    else if (lower === 'udisp') seenSlots.add(3);
    else if (lower === 'amprat' || lower === 'r/u' || lower === 'r_u') seenSlots.add(4);
    else fail(`${label} row ${JSON.stringify(row)} is not a valid HRF parameter`);
  }
  if (seenSlots.size !== 5) fail(`${label} must name all 5 canonical HRF parameters`);
}

function validateVolumeMetadata(volume, vertices) {
  if (volume === undefined || volume === null) return null;
  let normalized;
  try {
    normalized = validateVolumeDescriptor(volume);
  } catch (error) {
    fail(error.message);
  }
  if (normalized.dims[0] * normalized.dims[1] * normalized.dims[2] !== vertices) {
    fail(`volume.dims product (${normalized.dims.join('x')}) must match vertices (${vertices})`);
  }
  return normalized;
}

/**
 * Writes a merged result, `{ maps, raw, analysed, imaginary, arithmeticReference }` as `job.merge`
 * returns it, with the model's data precision ('double' or 'single'), optional volumetric
 * geometry descriptor, and optional vertex-wise HRF parameter maps (`vertexHrf`, written as v2).
 * Without `vertexHrf` the output is byte-identical to v1. Returns the file's bytes.
 */
export function writeLossless({ maps, raw = null, analysed = null, imaginary = null, arithmeticReference, vertexHrf: mergedVertexHrf = null }, { precision, volume = null, vertexHrf = mergedVertexHrf } = {}) {
  requireLittleEndian();
  if (!PRECISIONS.includes(precision)) fail(`precision must be 'double' or 'single', not ${JSON.stringify(precision)}`);
  if (typeof arithmeticReference !== 'string' || !arithmeticReference) fail('arithmeticReference must name the reference');
  const vertices = maps?.vertices;
  if (!Number.isInteger(vertices) || vertices < 1) fail('maps.vertices must be a positive integer');
  checkRows('maps', maps, vertices);
  if (raw !== null) checkRows('raw', raw, vertices);
  if (vertexHrf !== null && vertexHrf !== undefined) {
    checkRows('vertexHrf', vertexHrf, vertices);
    validateVertexHrfNames(vertexHrf.values, 'vertexHrf.values');
  }
  if (imaginary !== null && (!(imaginary instanceof Float64Array) || imaginary.length !== maps.data.length)) fail('imaginary must be null or a Float64Array as long as maps.data');
  if (analysed !== null && !(analysed instanceof Uint32Array)) fail('analysed must be null or a Uint32Array');
  const validatedVolume = validateVolumeMetadata(volume, vertices);
  const hasVertexHrf = vertexHrf !== null && vertexHrf !== undefined;
  const version = hasVertexHrf ? LOSSLESS_VERTEX_HRF_VERSION : LOSSLESS_VERSION;
  const header = {
    format: LOSSLESS_FORMAT,
    version,
    precision,
    arithmeticReference,
    vertices,
    values: maps.values,
    imaginary: imaginary !== null,
    raw: raw?.values ?? [],
    analysed: analysed === null ? null : analysed.length,
    ...(validatedVolume ? { volume: validatedVolume } : {}),
    ...(hasVertexHrf ? { vertexHrf: vertexHrf.values } : {}),
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  // Space padding puts the first value on an 8-byte boundary.
  const headerLength = json.length + ((8 - ((PREAMBLE + json.length) % 8)) % 8);
  const sections = [maps.data, imaginary, raw?.data, hasVertexHrf ? vertexHrf.data : null, analysed].filter((section) => section != null);
  const out = new Uint8Array(PREAMBLE + headerLength + sections.reduce((sum, section) => sum + section.byteLength, 0));
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode(MAGIC));
  view.setUint32(8, version, true);
  view.setUint32(12, headerLength, true);
  out.fill(0x20, PREAMBLE, PREAMBLE + headerLength);
  out.set(json, PREAMBLE);
  let offset = PREAMBLE + headerLength;
  for (const section of sections) {
    out.set(bytesOf(section), offset);
    offset += section.byteLength;
  }
  return out;
}

/**
 * Reads a lossless file (v1 or v2) back into `{ maps, raw, analysed, imaginary, arithmeticReference, precision }`,
 * plus optional `volume` and `vertexHrf` when present. Throws on any other layout.
 */
export function readLossless(bytes) {
  requireLittleEndian();
  if (!(bytes instanceof Uint8Array)) fail('read needs a Uint8Array');
  if (bytes.length < PREAMBLE || new TextDecoder().decode(bytes.subarray(0, 8)) !== MAGIC) fail('not a SamSrf lossless file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  if (!SUPPORTED_VERSIONS.includes(version)) fail(`unsupported version ${version}`);
  const headerLength = view.getUint32(12, true);
  if ((PREAMBLE + headerLength) % 8 !== 0 || PREAMBLE + headerLength > bytes.length) fail('the header length is invalid');
  let header;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(PREAMBLE, PREAMBLE + headerLength)));
  } catch (error) {
    fail(`the header is not JSON (${error.message})`);
  }
  const { format, version: named, precision, arithmeticReference, vertices, values, imaginary, raw, analysed, volume = null, vertexHrf = null } = header ?? {};
  const names = (list) => Array.isArray(list) && list.every((value) => typeof value === 'string');
  if (format !== LOSSLESS_FORMAT || named !== version) fail('the header names another format or version');
  if (!PRECISIONS.includes(precision) || typeof arithmeticReference !== 'string') fail('the header has no precision or arithmetic reference');
  if (!Number.isInteger(vertices) || vertices < 1 || vertices > MAX_VERTICES || !names(values) || typeof imaginary !== 'boolean' || !names(raw)) fail('the header does not describe the maps');
  if (analysed !== null && (!Number.isInteger(analysed) || analysed < 0)) fail('the header analysed count is invalid');
  if (version === LOSSLESS_VERSION && vertexHrf !== null) fail('v1 lossless header cannot declare vertexHrf');
  if (version === LOSSLESS_VERTEX_HRF_VERSION && vertexHrf === null) fail('v2 lossless header must declare vertexHrf');
  if (vertexHrf !== null) validateVertexHrfNames(vertexHrf, 'the header vertexHrf');
  const validatedVolume = validateVolumeMetadata(volume, vertices);
  const vertexHrfBytes = vertexHrf ? vertexHrf.length * vertices * 8 : 0;
  const lengths = [values.length * vertices * 8, imaginary ? values.length * vertices * 8 : 0, raw.length * vertices * 8, vertexHrfBytes, (analysed ?? 0) * 4];
  if (PREAMBLE + headerLength + lengths.reduce((sum, length) => sum + length, 0) !== bytes.length) fail('the file length does not match its header');
  let offset = PREAMBLE + headerLength;
  // ArrayBuffer.slice copies the section into a buffer of its own, aligned for the typed array.
  // A Node Buffer's own slice is a view of its whole allocation.
  const take = (length, Type) => {
    const start = bytes.byteOffset + offset;
    const section = new Type(bytes.buffer.slice(start, start + length));
    offset += length;
    return section;
  };
  const data = take(lengths[0], Float64Array);
  const parts = imaginary ? take(lengths[1], Float64Array) : null;
  const rawData = take(lengths[2], Float64Array);
  const vertexHrfData = vertexHrf ? take(lengths[3], Float64Array) : null;
  return {
    maps: { values, vertices, data },
    raw: raw.length ? { values: raw, vertices, data: rawData } : null,
    analysed: analysed === null ? null : take(lengths[4], Uint32Array),
    imaginary: parts,
    arithmeticReference,
    precision,
    ...(validatedVolume ? { volume: validatedVolume } : {}),
    ...(vertexHrf ? { vertexHrf: { values: vertexHrf, vertices, data: vertexHrfData } } : {}),
  };
}
