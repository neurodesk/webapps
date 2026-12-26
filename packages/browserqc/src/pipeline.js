// BrowserQC's pipeline, shared by the web app and the browserqc command line:
// a MindGrab brain mask, a MindGrab segmentation, then niimath's MRIQC-style
// `--qc` report. The segmenter (the browser wrapper or the Node CPU driver) and
// niimath are passed in, so both runtimes run these same steps.

import catalog from './models.json' with { type: 'json' };

export const MODELS = catalog;
export const DEFAULT_MODEL = 'mindmap-pve';

export function parseModel(value) {
  if (typeof value === 'string' && Object.hasOwn(MODELS, value)) return value;
  throw new Error(`Choose a supported BrowserQC segmentation model: ${Object.keys(MODELS).join(', ')}.`);
}

// The MNI air template behind the background metrics, pinned by its bytes.
export const AIR_TEMPLATE = Object.freeze({
  name: 'avg152T1.nii.gz',
  // The ICBM152 avg152 2 mm entry of registry/templates.json; test/templates.test.mjs keeps them equal.
  url: 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/67c378c8f8ac5313e5dbeee4c8d95ebe2a2f79c9/reg/templates/avg152T1.nii.gz',
  sha256: 'e8f5440f0dcec1a4d44384acbdf19c8e6cf94c032c3356ef91c4441fee3aaea8',
});

export async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function checkAirTemplate(bytes) {
  const actual = await sha256Hex(bytes);
  if (actual !== AIR_TEMPLATE.sha256) {
    throw new Error(`${AIR_TEMPLATE.name} has SHA-256 ${actual}, not the pinned ${AIR_TEMPLATE.sha256}.`);
  }
  return bytes;
}

/**
 * Runs MindGrab's brain mask, then the model's tissue fractions or labels, on
 * the input's own grid. Outputs are uncompressed NIfTI whatever the input.
 * `segmenter` has @brainchop/core's `segment` and `segmentTissues`.
 */
export async function segmentForQc(segmenter, input, model, options = {}) {
  const shared = { ...options, gzipOutput: false };
  const brain = await segmenter.segment(input, { ...shared, model: 'mindgrab', mask: true });
  if (!brain.mask) throw new Error('Brain extraction returned no mask.');
  const tissueModel = MODELS[model].pve;
  if (tissueModel) {
    const result = await segmenter.segmentTissues(input, { ...shared, model: tissueModel });
    const { csf, gm, wm } = result.tissues;
    return { kind: 'pve', tissues: { csf, gm, wm }, mask: brain.mask, backend: result.backend, elapsedMs: brain.elapsedMs + result.elapsedMs };
  }
  const result = await segmenter.segment(input, { ...shared, model });
  return { kind: 'labels', image: result.image, mask: brain.mask, backend: result.backend, elapsedMs: brain.elapsedMs + result.elapsedMs };
}

/** The tissues argument of @niivue/niimath's `qc()` for a segmentForQc result. */
export function qcTissues(segmentation, model) {
  if (segmentation.kind === 'pve') {
    const { csf, gm, wm } = segmentation.tissues;
    return { pve: [csf, gm, wm], mask: segmentation.mask };
  }
  const { csf, wm } = MODELS[model];
  return { seg: segmentation.image, csf, wm, mask: segmentation.mask };
}

/** Adds BrowserQC's provenance and the optional BIDS sidecar to niimath's report. */
export function finishReport(report, { model, bids }) {
  if (bids) report.bids_meta = bids;
  report.provenance.segmentation = `brainchop ${model} (${MODELS[model].label})`;
  return report;
}

const isGzip = (bytes) => bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
const NATIVE_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Parse dimensions, datatype, voxel offset and scaling from an uncompressed NIfTI-1 (348) or NIfTI-2 (540) header. */
export function parseScalar3dNiftiHeaderBytes(bytes) {
  if (bytes.byteLength < 348) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const leSize = view.getInt32(0, true);
  const beSize = view.getInt32(0, false);
  if (leSize === 348 || beSize === 348) {
    const littleEndian = leSize === 348;
    const dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, littleEndian));
    return {
      version: 1,
      headerSize: 348,
      littleEndian,
      dims,
      datatype: view.getInt16(70, littleEndian),
      voxOffset: view.getFloat32(108, littleEndian),
      sclSlope: view.getFloat32(112, littleEndian),
      sclInter: view.getFloat32(116, littleEndian),
    };
  }
  if ((leSize === 540 || beSize === 540) && bytes.byteLength >= 540) {
    const littleEndian = leSize === 540;
    const dims = Array.from({ length: 8 }, (_, i) => Number(view.getBigInt64(16 + i * 8, littleEndian)));
    return {
      version: 2,
      headerSize: 540,
      littleEndian,
      dims,
      datatype: view.getInt16(12, littleEndian),
      voxOffset: Number(view.getBigInt64(168, littleEndian)),
      sclSlope: view.getFloat64(176, littleEndian),
      sclInter: view.getFloat64(184, littleEndian),
    };
  }
  return null;
}

function normalizeGunzipError(error) {
  const detail = error instanceof Error ? error.message.trim() : String(error ?? '').trim();
  if (!detail) return new Error('Compressed input was truncated or corrupted.', { cause: error });
  if (/compress|gzip/i.test(detail)) return error instanceof Error ? error : new Error(detail);
  return new Error(`Could not decompress compressed NIfTI input: ${detail}`, { cause: error });
}

async function runGunzip(gunzip, bytes) {
  let unpacked;
  try {
    unpacked = await gunzip(bytes);
  } catch (error) {
    throw normalizeGunzipError(error);
  }
  return unpacked instanceof Uint8Array && unpacked.byteOffset === 0 && unpacked.byteLength === unpacked.buffer.byteLength
    ? unpacked
    : new Uint8Array(unpacked);
}

async function gunzipPrefix(source, maxBytes) {
  const blob = source instanceof Uint8Array ? new Blob([source]) : source;
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const collected = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    while (offset < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - offset);
      collected.set(value.subarray(0, take), offset);
      offset += take;
    }
  } catch (error) {
    throw normalizeGunzipError(error);
  } finally {
    await reader.cancel().catch(() => {});
  }
  return collected.subarray(0, offset);
}

async function gunzipAll(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } catch (error) {
    throw normalizeGunzipError(error);
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Read a NIfTI-1 or NIfTI-2 header (plain or gzipped) from a Blob or Uint8Array without decoding the whole image. */
export async function readScalar3dNiftiHeader(source, options = {}) {
  const head = source instanceof Uint8Array
    ? source.subarray(0, Math.min(source.byteLength, 1024))
    : new Uint8Array(await source.slice(0, 1024).arrayBuffer());
  if (head.byteLength < 2) return null;
  if (!isGzip(head)) return parseScalar3dNiftiHeaderBytes(head);
  if (typeof options.gunzip === 'function') {
    const raw = source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer());
    return parseScalar3dNiftiHeaderBytes(await runGunzip(options.gunzip, raw));
  }
  return parseScalar3dNiftiHeaderBytes(await gunzipPrefix(source, 544));
}

/** Reject 4D (frames > 1), non-3D, or RGB/complex NIfTI inputs before segmentation. */
export function validateScalar3dNiftiHeader(header) {
  const rank = Math.max(1, Math.min(7, Number(header.dims[0]) || 0));
  let frames = 1;
  for (let axis = 4; axis <= rank; axis++) {
    frames *= Math.max(1, Number(header.dims[axis]) || 1);
  }
  if (frames > 1) {
    return `This image has ${frames} volumes. Choose one 3D T1-weighted image.`;
  }
  const spatialCount = Math.min(rank, 3);
  const spatial = [];
  for (let axis = 1; axis <= spatialCount; axis++) spatial.push(Number(header.dims[axis]) || 0);
  const dimensionality = spatial.length === 3 && spatial[2] === 1 ? 2 : spatial.length;
  if (dimensionality !== 3) {
    return `This image is ${spatial.slice(0, dimensionality).join(' × ')}, not a 3D volume. Choose one 3D T1-weighted image.`;
  }
  if (header.datatype === 128 || header.datatype === 2304 || header.datatype === 32 || header.datatype === 1792) {
    return `This image is not a scalar 3D volume (datatype ${header.datatype}). Choose one 3D T1-weighted image.`;
  }
  return null;
}

export function formatNonFiniteWarning(nonFiniteCount) {
  return `replaced ${nonFiniteCount} non-finite (NaN/Inf) ${nonFiniteCount === 1 ? 'voxel' : 'voxels'} with 0`;
}

/**
 * Scan float32/float64 NIfTI bytes and replace non-finite (NaN/Inf) voxels with physical 0
 * in a copy used for calculation. Integer images skip the scan completely, and clean float
 * images return the exact input bytes untouched. Throws if no finite voxel exists, if the
 * file ends before the last voxel, or if intensity contrast is zero after replacement.
 */
export async function sanitizeNiftiNonFinite(bytes, options = {}) {
  const gzipped = isGzip(bytes);
  let raw;
  let parsed;
  if (gzipped && typeof options.gunzip === 'function') {
    raw = await runGunzip(options.gunzip, bytes);
    parsed = parseScalar3dNiftiHeaderBytes(raw);
    if (!parsed || (parsed.datatype !== 16 && parsed.datatype !== 64)) {
      return { bytes, nonFiniteCount: 0 };
    }
  } else {
    const header = await readScalar3dNiftiHeader(bytes);
    if (!header || (header.datatype !== 16 && header.datatype !== 64)) {
      return { bytes, nonFiniteCount: 0 };
    }
    raw = gzipped ? await gunzipAll(bytes) : bytes;
    parsed = parseScalar3dNiftiHeaderBytes(raw);
  }
  if (!parsed) return { bytes, nonFiniteCount: 0 };
  const elemBytes = parsed.datatype === 64 ? 8 : 4;
  const voxOffset = Math.trunc(parsed.voxOffset);
  const rank = Math.max(1, Math.min(7, Number(parsed.dims[0]) || 0));
  let count = 1;
  for (let axis = 1; axis <= rank; axis++) {
    const dim = Number(parsed.dims[axis]) || 1;
    if (dim <= 0) return { bytes, nonFiniteCount: 0 };
    count *= dim;
  }
  if (!Number.isFinite(voxOffset) || voxOffset < parsed.headerSize) {
    return { bytes, nonFiniteCount: 0 };
  }
  const requiredBytes = voxOffset + count * elemBytes;
  if (requiredBytes > raw.byteLength) {
    throw new Error(`The file ends before the last voxel (expected ${requiredBytes} bytes, got ${raw.byteLength}).`);
  }
  const scaled = Number.isFinite(parsed.sclSlope) && parsed.sclSlope !== 0;
  const inter = scaled && Number.isFinite(parsed.sclInter) ? parsed.sclInter : 0;
  const candidateZero = scaled && inter !== 0 ? -inter / parsed.sclSlope : 0;
  const rawZero = Number.isFinite(candidateZero) && candidateZero !== 0 ? candidateZero : 0;

  const alignedNative = parsed.littleEndian === NATIVE_LITTLE_ENDIAN && (raw.byteOffset + voxOffset) % elemBytes === 0;
  const typed = alignedNative
    ? (elemBytes === 8
      ? new Float64Array(raw.buffer, raw.byteOffset + voxOffset, count)
      : new Float32Array(raw.buffer, raw.byteOffset + voxOffset, count))
    : null;
  const view = typed ? null : new DataView(raw.buffer, raw.byteOffset + voxOffset, count * elemBytes);

  let nonFiniteCount = 0;
  let finiteCount = 0;
  let min = Infinity;
  let max = -Infinity;
  if (typed) {
    for (let i = 0; i < count; i++) {
      const value = typed[i];
      if (!Number.isFinite(value)) {
        nonFiniteCount++;
      } else {
        finiteCount++;
        if (value < min) min = value;
        if (value > max) max = value;
      }
    }
  } else {
    for (let i = 0; i < count; i++) {
      const value = elemBytes === 8
        ? view.getFloat64(i * 8, parsed.littleEndian)
        : view.getFloat32(i * 4, parsed.littleEndian);
      if (!Number.isFinite(value)) {
        nonFiniteCount++;
      } else {
        finiteCount++;
        if (value < min) min = value;
        if (value > max) max = value;
      }
    }
  }

  if (finiteCount === 0) {
    throw new Error('This image has no finite voxels (all values are NaN or infinity).');
  }
  const effectiveMin = nonFiniteCount > 0 ? Math.min(min, rawZero) : min;
  const effectiveMax = nonFiniteCount > 0 ? Math.max(max, rawZero) : max;
  if (effectiveMin === effectiveMax) {
    throw new Error(
      nonFiniteCount > 0
        ? 'This image has no intensity contrast after replacing non-finite voxels with 0.'
        : 'This image has no intensity contrast (every voxel has the same value).',
    );
  }
  if (nonFiniteCount === 0) {
    return { bytes, nonFiniteCount: 0 };
  }

  // `raw` is already a fresh buffer when decompressed; copy via new Uint8Array so Node Buffer inputs are never mutated in place.
  const out = gzipped ? raw : new Uint8Array(raw);
  const outAligned = parsed.littleEndian === NATIVE_LITTLE_ENDIAN && (out.byteOffset + voxOffset) % elemBytes === 0;
  if (outAligned) {
    const outTyped = elemBytes === 8
      ? new Float64Array(out.buffer, out.byteOffset + voxOffset, count)
      : new Float32Array(out.buffer, out.byteOffset + voxOffset, count);
    for (let i = 0; i < count; i++) {
      if (!Number.isFinite(outTyped[i])) outTyped[i] = rawZero;
    }
  } else {
    const outView = new DataView(out.buffer, out.byteOffset + voxOffset, count * elemBytes);
    for (let i = 0; i < count; i++) {
      const value = elemBytes === 8
        ? outView.getFloat64(i * 8, parsed.littleEndian)
        : outView.getFloat32(i * 4, parsed.littleEndian);
      if (!Number.isFinite(value)) {
        if (elemBytes === 8) outView.setFloat64(i * 8, rawZero, parsed.littleEndian);
        else outView.setFloat32(i * 4, rawZero, parsed.littleEndian);
      }
    }
  }
  const hdrView = new DataView(out.buffer, out.byteOffset, parsed.headerSize);
  if (parsed.version === 1) {
    if (!Number.isFinite(hdrView.getFloat32(124, parsed.littleEndian))) hdrView.setFloat32(124, 0, parsed.littleEndian);
    if (!Number.isFinite(hdrView.getFloat32(128, parsed.littleEndian))) hdrView.setFloat32(128, 0, parsed.littleEndian);
  } else {
    if (!Number.isFinite(hdrView.getFloat64(192, parsed.littleEndian))) hdrView.setFloat64(192, 0, parsed.littleEndian);
    if (!Number.isFinite(hdrView.getFloat64(200, parsed.littleEndian))) hdrView.setFloat64(200, 0, parsed.littleEndian);
  }
  return { bytes: out, nonFiniteCount };
}
