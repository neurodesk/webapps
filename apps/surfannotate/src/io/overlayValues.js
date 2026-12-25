// Pure helpers for per-vertex overlay values: format-driven map counts,
// multi-map frame slicing, finite extents, and robust display windows.

import { isCurvFormat } from './freesurferCurv.js';
import { hemispherePrefix } from './naming.js';

const UNSUPPORTED_GIFTI_VECTOR_INTENTS = new Set([
  'NIFTI_INTENT_RGB_VECTOR',
  'NIFTI_INTENT_RGBA_VECTOR'
]);

function readXmlAttr(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
  return match ? match[1] : '';
}

function inspectGiftiOverlay(bytes, vertexCount, subject) {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const tags = text.match(/<DataArray\b[^>]*>/gi) || [];
  if (tags.length === 0) {
    throw new Error('GIfTI overlay contains no DataArray entries');
  }
  let scalarMaps = 0;
  for (const tag of tags) {
    const intent = readXmlAttr(tag, 'Intent').toUpperCase();
    if (intent === 'NIFTI_INTENT_POINTSET' || intent === 'NIFTI_INTENT_TRIANGLE') {
      throw new Error('This GIfTI file is a surface mesh, not a scalar overlay');
    }
    if (intent === 'NIFTI_INTENT_NODE_INDEX') {
      throw new Error('GIfTI overlays with NIFTI_INTENT_NODE_INDEX are not supported');
    }
    const dimensionality = Number.parseInt(readXmlAttr(tag, 'Dimensionality') || '1', 10);
    const dim0 = Number.parseInt(readXmlAttr(tag, 'Dim0'), 10);
    const dim1 = Number.parseInt(readXmlAttr(tag, 'Dim1') || '1', 10);
    if (UNSUPPORTED_GIFTI_VECTOR_INTENTS.has(intent) || (dimensionality > 1 && dim1 > 1)) {
      throw new Error('GIfTI RGB or vector overlays are not scalar maps and are not supported');
    }
    if (!Number.isInteger(dim0) || dim0 !== vertexCount) {
      throw new Error(
        `${subject} has ${Number.isInteger(dim0) ? dim0 : 0} values but the surface has ` +
        `${vertexCount} vertices — it belongs to a different mesh`
      );
    }
    scalarMaps += 1;
  }
  if (scalarMaps < 1) {
    throw new Error('GIfTI overlay contains no scalar DataArray entries');
  }
  return { format: 'gifti', frameCount: scalarMaps };
}

function inspectMghOverlay(bytes, vertexCount, subject) {
  if (bytes.byteLength < 28) {
    throw new Error('MGH overlay header is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getInt32(4, false);
  const height = view.getInt32(8, false);
  const depth = view.getInt32(12, false);
  const nframes = view.getInt32(16, false);
  const spatial = Math.max(0, width) * Math.max(0, height) * Math.max(0, depth);
  if (spatial !== vertexCount) {
    throw new Error(
      `${subject} has ${spatial} values but the surface has ` +
      `${vertexCount} vertices — it belongs to a different mesh`
    );
  }
  return { format: 'mgh', frameCount: Math.max(1, nframes) };
}

function readNiftiScalarCodec(datatype, view, le) {
  switch (datatype) {
    case 2:
      return { elemBytes: 1, readElem: (off) => view.getUint8(off) };
    case 4:
      return { elemBytes: 2, readElem: (off) => view.getInt16(off, le) };
    case 8:
      return { elemBytes: 4, readElem: (off) => view.getInt32(off, le) };
    case 16:
      return { elemBytes: 4, readElem: (off) => view.getFloat32(off, le) };
    case 64:
      return { elemBytes: 8, readElem: (off) => view.getFloat64(off, le) };
    case 256:
      return { elemBytes: 1, readElem: (off) => view.getInt8(off) };
    case 512:
      return { elemBytes: 2, readElem: (off) => view.getUint16(off, le) };
    case 768:
      return { elemBytes: 4, readElem: (off) => view.getUint32(off, le) };
    default:
      throw new Error(`Unsupported NIfTI datatype ${datatype}`);
  }
}

/**
 * Normalise NIfTI scl_slope/scl_inter: a slope of 0 or NaN means "no scaling",
 * and a non-finite intercept defaults to 0.
 */
export function normalizeNiftiScaling(rawSlope, rawInter) {
  if (!Number.isFinite(rawSlope) || rawSlope === 0) {
    return { apply: false, slope: 1, inter: 0 };
  }
  const inter = Number.isFinite(rawInter) ? rawInter : 0;
  return {
    apply: rawSlope !== 1 || inter !== 0,
    slope: rawSlope,
    inter
  };
}

/**
 * Apply NIfTI scl_slope/scl_inter once to a flat overlay array.
 *
 * @param {ArrayLike<number>} values
 * @param {number} rawSlope
 * @param {number} rawInter
 * @returns {Float32Array}
 */
export function applyNiftiScaling(values, rawSlope, rawInter) {
  const { apply, slope, inter } = normalizeNiftiScaling(rawSlope, rawInter);
  if (!apply) {
    return values instanceof Float32Array ? values : Float32Array.from(values);
  }
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    out[i] = values[i] * slope + inter;
  }
  return out;
}

/**
 * True when an uncompressed buffer is a FreeSurfer NIfTI-1 surface overlay
 * that stores a >32,767 vertex count in glmin (byte 144) with dim[1] = -1.
 *
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {boolean}
 */
export function isFreeSurferGlminNifti1(buffer) {
  if (!buffer) return false;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 348) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrLe = view.getInt32(0, true);
  const hdrBe = view.getInt32(0, false);
  if (hdrLe !== 348 && hdrBe !== 348) return false;
  const le = hdrLe === 348;
  return view.getInt16(42, le) === -1;
}

/**
 * Decode a FreeSurfer NIfTI-1 surface overlay whose vertex count exceeds int16
 * range (dim[1] = -1, true count in glmin at byte 144). Supports both byte
 * orders, all scalar NIfTI datatypes, scl_slope/scl_inter, and multiple maps.
 *
 * @param {ArrayBuffer|Uint8Array} buffer uncompressed NIfTI-1 bytes
 * @param {number} vertexCount
 * @param {string} [subject]
 * @returns {{values: Float32Array, frameCount: number}}
 */
export function readFreeSurferGlminNifti1(buffer, vertexCount, subject = 'overlay') {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error('surface has no vertices');
  }
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 348) {
    throw new Error('NIfTI-1 overlay header is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrLe = view.getInt32(0, true);
  const hdrBe = view.getInt32(0, false);
  if (hdrLe !== 348 && hdrBe !== 348) {
    throw new Error('not a NIfTI-1 file');
  }
  const le = hdrLe === 348;
  const rawD1 = view.getInt16(42, le);
  if (rawD1 !== -1) {
    throw new Error('not a FreeSurfer glmin NIfTI-1 surface overlay');
  }
  const d1 = Math.max(0, view.getInt32(144, le));
  const d2 = Math.max(1, view.getInt16(44, le));
  const d3 = Math.max(1, view.getInt16(46, le));
  const d4 = Math.max(1, view.getInt16(48, le));
  const d5 = Math.max(1, view.getInt16(50, le));
  const d6 = Math.max(1, view.getInt16(52, le));
  const d7 = Math.max(1, view.getInt16(54, le));
  const spatial = d1 * d2 * d3;
  if (spatial !== vertexCount) {
    throw new Error(
      `${subject} has ${spatial} values but the surface has ` +
      `${vertexCount} vertices — it belongs to a different mesh`
    );
  }
  const frameCount = d4 * d5 * d6 * d7;
  const datatype = view.getInt16(70, le);
  const { elemBytes, readElem } = readNiftiScalarCodec(datatype, view, le);
  const rawOffset = view.getFloat32(108, le);
  const voxOffset = Number.isFinite(rawOffset) && rawOffset >= 348
    ? Math.trunc(rawOffset)
    : 352;
  const total = vertexCount * frameCount;
  if (voxOffset + total * elemBytes > bytes.byteLength) {
    throw new Error('NIfTI-1 overlay payload is shorter than its header declares');
  }
  const { apply, slope, inter } = normalizeNiftiScaling(
    view.getFloat32(112, le),
    view.getFloat32(116, le)
  );
  const values = new Float32Array(total);
  let pos = voxOffset;
  for (let i = 0; i < total; i++) {
    const raw = readElem(pos);
    values[i] = apply ? raw * slope + inter : raw;
    pos += elemBytes;
  }
  return { values, frameCount };
}

function inspectNifti1Overlay(bytes, littleEndian, vertexCount, subject) {
  if (bytes.byteLength < 348) {
    throw new Error('NIfTI-1 overlay header is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawD1 = view.getInt16(42, littleEndian);
  // FreeSurfer encodes surface vertex counts > 32,767 in NIfTI-1 by setting
  // dim[1] = -1 and storing the true count in glmin (byte offset 144).
  const d1 = rawD1 === -1 ? Math.max(0, view.getInt32(144, littleEndian)) : Math.max(1, rawD1);
  const d2 = Math.max(1, view.getInt16(44, littleEndian));
  const d3 = Math.max(1, view.getInt16(46, littleEndian));
  const d4 = Math.max(1, view.getInt16(48, littleEndian));
  const d5 = Math.max(1, view.getInt16(50, littleEndian));
  const d6 = Math.max(1, view.getInt16(52, littleEndian));
  const d7 = Math.max(1, view.getInt16(54, littleEndian));
  const spatial = d1 * d2 * d3;
  // 1. Exact vertex-count match (including FreeSurfer multi-dimension factoring).
  if (spatial === vertexCount) {
    return { format: 'nifti1', frameCount: d4 * d5 * d6 * d7 };
  }
  // 2. Genuine 3D volume: defer to NiiVue's volume-to-surface sampler (1 map).
  if (rawD1 !== -1 && d1 > 1 && d2 > 1 && d3 > 1) {
    return { format: 'nifti1-volume', frameCount: 1 };
  }
  // 3. Per-vertex array belonging to a different mesh.
  throw new Error(
    `${subject} has ${spatial} values but the surface has ` +
    `${vertexCount} vertices — it belongs to a different mesh`
  );
}

/**
 * True when an uncompressed buffer is a NIfTI-2 CIFTI file (<CIFTI XML header).
 *
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {boolean}
 */
export function isCiftiOverlay(buffer) {
  if (!buffer) return false;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 560) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrLe = view.getInt32(0, true);
  const hdrBe = view.getInt32(0, false);
  if (hdrLe !== 540 && hdrBe !== 540) return false;
  const le = hdrLe === 540;
  const voxOffset = Number(view.getBigInt64(168, le));
  const xmlEnd = Math.min(bytes.byteLength, Math.max(560, Math.min(voxOffset || bytes.byteLength, 4 * 1024 * 1024)));
  const xml = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(552, xmlEnd));
  return xml.includes('<CIFTI');
}

/**
 * Parse a CIFTI-2 surface overlay (both single-line NiBabel XML and multi-line
 * Workbench XML) directly for the active surface's vertex count and hemisphere.
 *
 * NiiVue's built-in CIFTI parser splits XML on newlines and stops at `</CIFTI>`,
 * so single-line NiBabel CIFTI files silently return all zeros. Reading the
 * BrainModel tags directly handles both layouts and refuses clearly when no
 * matching surface structure exists.
 *
 * @param {ArrayBuffer|Uint8Array} buffer uncompressed CIFTI-2 bytes
 * @param {number} vertexCount
 * @param {{hemisphere?: string, anatomicalStructure?: string, filename?: string}} [surface]
 * @returns {{values: Float32Array, frameCount: number}}
 */
export function readCiftiOverlay(buffer, vertexCount, surface = {}) {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error('surface has no vertices');
  }
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 560) {
    throw new Error('CIFTI overlay header is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrLe = view.getInt32(0, true);
  const hdrBe = view.getInt32(0, false);
  if (hdrLe !== 540 && hdrBe !== 540) {
    throw new Error('not a NIfTI-2 CIFTI file');
  }
  const le = hdrLe === 540;
  const datatype = view.getInt16(12, le);
  const frameCount = Math.max(1, Number(view.getBigInt64(56, le)));
  const voxOffset = Number(view.getBigInt64(168, le));
  const { apply: hasScale, slope, inter } = normalizeNiftiScaling(
    view.getFloat64(176, le),
    view.getFloat64(184, le)
  );

  if (!Number.isInteger(voxOffset) || voxOffset < 552 || voxOffset > bytes.byteLength) {
    throw new Error('CIFTI overlay header has an invalid data offset');
  }

  const xml = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(552, voxOffset));
  const modelMatches = [...xml.matchAll(/<BrainModel\b([^>]*)>([\s\S]*?)<\/BrainModel>/gi)];
  const surfaceModels = [];
  for (const match of modelMatches) {
    const attrs = match[1];
    const body = match[2];
    const modelType = readXmlAttr(attrs, 'ModelType').toUpperCase();
    if (modelType && modelType !== 'CIFTI_MODEL_TYPE_SURFACE') continue;
    const surfaceVerts = Number.parseInt(readXmlAttr(attrs, 'SurfaceNumberOfVertices'), 10);
    if (surfaceVerts !== vertexCount) continue;
    const brainStructure = readXmlAttr(attrs, 'BrainStructure').toUpperCase();
    const indexOffset = Number.parseInt(readXmlAttr(attrs, 'IndexOffset'), 10);
    const indexCount = Number.parseInt(readXmlAttr(attrs, 'IndexCount'), 10);
    if (!Number.isInteger(indexOffset) || indexOffset < 0 || !Number.isInteger(indexCount) || indexCount <= 0) {
      continue;
    }
    surfaceModels.push({ brainStructure, indexOffset, indexCount, body });
  }

  const hemi = surface.hemisphere || hemispherePrefix({
    anatomicalStructure: surface.anatomicalStructure || '',
    filename: surface.filename || ''
  });
  const wantedSide = hemi === 'lh' ? 'LEFT' : hemi === 'rh' ? 'RIGHT' : '';
  const candidates = wantedSide
    ? surfaceModels.filter((m) => m.brainStructure.includes(wantedSide))
    : surfaceModels;

  if (candidates.length === 0) {
    throw new Error(
      "No data for this surface's structure could be read from this CIFTI file. " +
      'Convert it with wb_command, or export a GIfTI (.func.gii) for this hemisphere.'
    );
  }
  if (!wantedSide && candidates.length > 1) {
    throw new Error(
      'CIFTI file contains multiple hemispheres; include lh/rh or hemi-L/R in the surface name ' +
      'so the matching hemisphere can be selected.'
    );
  }

  const chosen = candidates[0];
  let vertexIndices;
  const idxMatch = /<VertexIndices>([\s\S]*?)<\/VertexIndices>/i.exec(chosen.body);
  if (idxMatch) {
    const tokens = idxMatch[1].trim().split(/\s+/).filter(Boolean);
    if (tokens.length < chosen.indexCount) {
      throw new Error('CIFTI VertexIndices list is shorter than IndexCount');
    }
    vertexIndices = new Uint32Array(chosen.indexCount);
    for (let i = 0; i < chosen.indexCount; i++) {
      const idx = Number.parseInt(tokens[i], 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
        throw new Error('CIFTI VertexIndices contains an out-of-range vertex index');
      }
      vertexIndices[i] = idx;
    }
  } else if (chosen.indexCount === vertexCount) {
    vertexIndices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) vertexIndices[i] = i;
  } else {
    throw new Error('CIFTI BrainModel is missing VertexIndices for a partial surface');
  }

  const { elemBytes, readElem } = readNiftiScalarCodec(datatype, view, le);

  const dataStart = voxOffset + chosen.indexOffset * frameCount * elemBytes;
  const dataEnd = dataStart + chosen.indexCount * frameCount * elemBytes;
  if (dataEnd > bytes.byteLength) {
    throw new Error('CIFTI overlay payload is shorter than its header declares');
  }

  const values = new Float32Array(vertexCount * frameCount);
  let pos = dataStart;
  for (let i = 0; i < chosen.indexCount; i++) {
    const v = vertexIndices[i];
    for (let f = 0; f < frameCount; f++) {
      const raw = readElem(pos);
      values[f * vertexCount + v] = hasScale ? raw * slope + inter : raw;
      pos += elemBytes;
    }
  }

  return { values, frameCount };
}

function inspectNifti2OrCiftiOverlay(bytes, littleEndian, vertexCount, subject) {
  if (bytes.byteLength < 540) {
    throw new Error('NIfTI-2 overlay header is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dim = [];
  for (let i = 0; i < 8; i++) {
    dim.push(Number(view.getBigInt64(16 + i * 8, littleEndian)));
  }
  const headerSliceEnd = Math.min(bytes.byteLength, 256 * 1024);
  const maybeXml = bytes.byteLength > 552
    ? new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(540, headerSliceEnd))
    : '';
  if (maybeXml.includes('<CIFTI')) {
    const models = maybeXml.match(/<BrainModel\b[^>]*>/gi) || [];
    const surfaceCounts = models
      .map((tag) => Number.parseInt(readXmlAttr(tag, 'SurfaceNumberOfVertices'), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (surfaceCounts.length > 0 && !surfaceCounts.includes(vertexCount)) {
      throw new Error(
        `${subject} has ${surfaceCounts[0]} surface vertices in its CIFTI header but the surface has ` +
        `${vertexCount} vertices — it belongs to a different mesh`
      );
    }
    return { format: 'cifti', frameCount: Math.max(1, dim[5]) };
  }
  const spatial = Math.max(1, dim[1]) * Math.max(1, dim[2]) * Math.max(1, dim[3]);
  if (spatial !== vertexCount) {
    throw new Error(
      `${subject} has ${spatial} values but the surface has ` +
      `${vertexCount} vertices — it belongs to a different mesh`
    );
  }
  const frameCount = Math.max(1, dim[4]) * Math.max(1, dim[5]) * Math.max(1, dim[6]) * Math.max(1, dim[7]);
  const sclSlope = view.getFloat64(176, littleEndian);
  const sclInter = view.getFloat64(184, littleEndian);
  return { format: 'nifti2', frameCount, sclSlope, sclInter };
}

/**
 * Inspect an uncompressed overlay buffer's format header to validate that each
 * map has `vertexCount` values and determine the declared map count without
 * ever guessing from `values.length / vertexCount`.
 *
 * @param {ArrayBuffer|Uint8Array} buffer uncompressed overlay bytes
 * @param {string} filename
 * @param {number} vertexCount
 * @param {string} [subject]
 * @returns {{format: string, frameCount: number}}
 */
export function inspectOverlayFormat(buffer, filename, vertexCount, subject = 'overlay') {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error('surface has no vertices');
  }
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const lower = String(filename || '').toLowerCase();

  if (isCurvFormat(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const fileVertices = view.getUint32(3, false);
    if (fileVertices !== vertexCount) {
      throw new Error(
        `${subject} has ${fileVertices} values but the surface has ` +
        `${vertexCount} vertices — it belongs to a different mesh`
      );
    }
    return { format: 'curv', frameCount: Math.max(1, view.getUint32(11, false)) };
  }

  const headText = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 256)))
    .trimStart();
  if (lower.endsWith('.gii') || lower.endsWith('.gii.gz') || headText.startsWith('<?xml') || headText.startsWith('<GIFTI')) {
    return inspectGiftiOverlay(bytes, vertexCount, subject);
  }

  if (lower.endsWith('.mgh') || lower.endsWith('.mgz')) {
    return inspectMghOverlay(bytes, vertexCount, subject);
  }

  if (bytes.byteLength >= 348) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const hdrLe = view.getInt32(0, true);
    const hdrBe = view.getInt32(0, false);
    if (hdrLe === 348 || hdrBe === 348) {
      return inspectNifti1Overlay(bytes, hdrLe === 348, vertexCount, subject);
    }
    if (hdrLe === 540 || hdrBe === 540) {
      return inspectNifti2OrCiftiOverlay(bytes, hdrLe === 540, vertexCount, subject);
    }
  }

  // Formats without a multi-map dimension header (.annot, .mz3, .w, etc.) are
  // strictly single-map: refuse any length other than 1 * vertexCount.
  return { format: 'single', frameCount: 1 };
}

/**
 * Check that a flat overlay array matches the declared `expectedFrames * vertexCount`.
 * Never infers the map count from `valueCount / vertexCount`.
 *
 * @param {number} valueCount
 * @param {number} vertexCount
 * @param {string} [subject]
 * @param {number} [expectedFrames]
 * @returns {number} declared map count (>= 1)
 */
export function validateOverlayLength(valueCount, vertexCount, subject = 'overlay', expectedFrames = 1) {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error('surface has no vertices');
  }
  const frames = Number.isInteger(expectedFrames) && expectedFrames >= 1 ? expectedFrames : 1;
  if (!Number.isInteger(valueCount) || valueCount !== vertexCount * frames) {
    throw new Error(
      `${subject} has ${valueCount} values but the surface has ` +
      `${vertexCount} vertices — it belongs to a different mesh`
    );
  }
  return frames;
}

/**
 * Extract one map (0-based `frameIndex`) from a flat multi-map overlay array.
 *
 * @param {Float32Array|ArrayLike<number>} allValues length frameCount * vertexCount
 * @param {number} vertexCount
 * @param {number} [frameIndex]
 * @param {number} [frameCount]
 * @returns {Float32Array}
 */
export function extractOverlayFrame(allValues, vertexCount, frameIndex = 0, frameCount) {
  if (!Number.isInteger(frameCount) || frameCount < 1) {
    throw new Error('overlay frameCount must be a positive integer');
  }
  const count = validateOverlayLength(allValues?.length ?? 0, vertexCount, 'overlay', frameCount);
  const clamped = Math.min(Math.max(0, Math.trunc(frameIndex)), count - 1);
  const start = clamped * vertexCount;
  const end = start + vertexCount;
  if (allValues instanceof Float32Array) {
    return Float32Array.from(allValues.subarray(start, end));
  }
  const out = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    out[i] = allValues[start + i];
  }
  return out;
}

/**
 * Finite min and max of a value array, ignoring NaN and Infinity.
 * Falls back to { min: 0, max: 1 } when no value is finite.
 *
 * @param {ArrayLike<number>} values
 * @returns {{min: number, max: number}}
 */
export function finiteRange(values) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < (values?.length || 0); i++) {
    const value = values[i];
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min > max) return { min: 0, max: 1 };
  return { min, max };
}

/**
 * 2nd-98th percentile, so a handful of outliers cannot flatten the display.
 * Sampled rather than fully sorted: 20k samples is plenty to place a percentile
 * and keeps this well under a millisecond on a 160k-vertex overlay.
 *
 * @param {ArrayLike<number>} values
 * @param {number} [lowPercentile]
 * @param {number} [highPercentile]
 * @returns {{low: number, high: number}}
 */
export function robustRange(values, lowPercentile = 0.02, highPercentile = 0.98) {
  const total = values?.length || 0;
  if (!total) return { low: 0, high: 1 };

  const stride = Math.max(1, Math.floor(total / 20000));
  const sample = [];
  for (let i = 0; i < total; i += stride) {
    const value = values[i];
    if (Number.isFinite(value)) sample.push(value);
  }
  if (!sample.length) return { low: 0, high: 1 };
  sample.sort((a, b) => a - b);

  const low = sample[Math.floor(lowPercentile * (sample.length - 1))];
  const high = sample[Math.floor(highPercentile * (sample.length - 1))];
  // A constant overlay would give a zero-width window and render as one colour.
  return high > low ? { low, high } : { low, high: low + 1e-6 };
}
