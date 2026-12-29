// TrackVis .trk tractogram reader and writer (NiBabel-exact coordinate handling).
//
// TrackVis stores streamline points in voxel-mm space with origin at the voxel CORNER,
// ordered according to `voxel_order`. We convert using the exact 4-step NiBabel affine
// `getAffineTrackvisToRasmm` into TractStudio's canonical RAS+ mm (voxel-center) space,
// and invert via `getAffineRasmmToTrackvis` on export.

import {
  aff2axcodes,
  clone4,
  computePointsBounds,
  getAffineRasmmToTrackvis,
  getAffineTrackvisToRasmm,
  identity4,
  isValidReferenceGrid,
  transformPoint,
} from "../coordinates/affine.js";

const TRK_HEADER_SIZE = 1000;
const MAX_SCALAR_SLOTS = 10;
const MAX_PROPERTY_SLOTS = 10;
const MAX_TOTAL_COLUMNS = 256;

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error("Expected ArrayBuffer or TypedArray for TRK input.");
}

function readAscii(bytes, offset, length) {
  let end = offset;
  const max = offset + length;
  while (end < max && bytes[end] !== 0) end += 1;
  return new TextDecoder("latin1").decode(bytes.subarray(offset, end)).trim();
}

function writeAscii(bytes, offset, length, text) {
  const encoded = new TextEncoder().encode(String(text ?? ""));
  const count = Math.min(length - 1, encoded.byteLength);
  bytes.set(encoded.subarray(0, count), offset);
}

function decodeHeaderText(slice) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(slice).trim();
  } catch {
    return new TextDecoder("latin1").decode(slice).trim();
  }
}

/**
 * Truncate UTF-8 text to at most `maxBytes` without splitting a multi-byte
 * UTF-8 codepoint across the boundary.
 */
function encodeUtf8Truncated(text, maxBytes) {
  const encoded = new TextEncoder().encode(String(text ?? ""));
  if (encoded.byteLength <= maxBytes) return encoded;
  let len = Math.max(0, maxBytes);
  if (len > 0 && len < encoded.byteLength && (encoded[len] & 0xc0) === 0x80) {
    while (len > 0 && (encoded[len - 1] & 0xc0) === 0x80) {
      len -= 1;
    }
    if (len > 0) len -= 1;
  }
  return encoded.subarray(0, len);
}

/**
 * Decode a 20-byte TrackVis scalar_name or property_name slot following
 * NiBabel's `encode_value_in_name` convention ("name\0N" for multi-column arrays).
 */
function decodeNameAndCount(bytes, offset, length) {
  const max = offset + length;
  let nul = offset;
  while (nul < max && bytes[nul] !== 0) nul += 1;
  const name = decodeHeaderText(bytes.subarray(offset, nul));
  if (!name) return { name: "", count: 0 };
  let p = nul + 1;
  while (p < max && bytes[p] === 0) p += 1;
  let end = p;
  while (end < max && bytes[end] !== 0) end += 1;
  if (p < end) {
    const tail = new TextDecoder("latin1").decode(bytes.subarray(p, end)).trim();
    if (/^[1-9]\d*$/.test(tail)) {
      return { name, count: Number.parseInt(tail, 10) };
    }
  }
  return { name, count: 1 };
}

function writeNameAndCount(bytes, offset, length, name, count) {
  const base = String(name ?? "");
  if (count <= 1) {
    // Single-column TrackVis names may occupy all 20 bytes (matching NiBabel).
    const encoded = encodeUtf8Truncated(base, length);
    bytes.set(encoded, offset);
    return;
  }
  const suffix = String(count);
  const maxNameBytes = Math.max(1, length - 1 - suffix.length);
  const encodedName = encodeUtf8Truncated(base, maxNameBytes);
  bytes.set(encodedName, offset);
  bytes[offset + encodedName.byteLength] = 0;
  const encodedCount = new TextEncoder().encode(suffix);
  const countLen = Math.min(length - encodedName.byteLength - 1, encodedCount.byteLength);
  bytes.set(encodedCount.subarray(0, countLen), offset + encodedName.byteLength + 1);
}

/**
 * Ensure truncated slot names stay distinct within TrackVis's 20-byte limit
 * (e.g. two 21-byte names differing only in the last byte do not silently merge).
 */
function disambiguateSlotNames(entries, slotLength = 20) {
  const used = new Set();
  return entries.map((entry) => {
    const maxNameBytes = entry.count > 1
      ? Math.max(1, slotLength - 1 - String(entry.count).length)
      : slotLength;
    let candidate = decodeHeaderText(encodeUtf8Truncated(entry.name, maxNameBytes));
    if (used.has(candidate)) {
      let n = 2;
      while (true) {
        const suffix = `_${n}`;
        const prefixBudget = Math.max(1, maxNameBytes - suffix.length);
        const prefix = decodeHeaderText(encodeUtf8Truncated(entry.name, prefixBudget));
        const alt = `${prefix}${suffix}`;
        if (!used.has(alt)) {
          candidate = alt;
          break;
        }
        n += 1;
      }
    }
    used.add(candidate);
    return candidate === entry.name ? entry : { ...entry, name: candidate };
  });
}

function decodeFieldNames(bytes, tableOffset, slotLimit, totalCols, fallbackPrefix, warnings) {
  const columnNames = [];
  const entries = [];
  const used = new Set();
  const uniqueName = (candidate) => {
    let key = candidate;
    let suffix = 2;
    while (used.has(key)) {
      key = `${candidate}_${suffix++}`;
    }
    used.add(key);
    return key;
  };

  for (let slot = 0; slot < slotLimit && columnNames.length < totalCols; slot += 1) {
    const { name, count } = decodeNameAndCount(bytes, tableOffset + slot * 20, 20);
    if (!name) {
      const colName = uniqueName(`${fallbackPrefix}_${columnNames.length}`);
      columnNames.push(colName);
      entries.push({ name: colName, count: 1, keys: [colName] });
      continue;
    }
    const remaining = totalCols - columnNames.length;
    const span = Math.min(count, remaining);
    if (count > remaining) {
      warnings.push(
        `TRK header field '${name}' declared ${count} columns but only ${remaining} remain.`,
      );
    }
    if (span === 1) {
      const colName = uniqueName(name);
      columnNames.push(colName);
      entries.push({ name, count: 1, keys: [colName] });
    } else {
      const keys = [];
      for (let k = 0; k < span; k += 1) {
        const colName = uniqueName(`${name}_${k}`);
        columnNames.push(colName);
        keys.push(colName);
      }
      entries.push({ name, count: span, keys });
    }
  }

  while (columnNames.length < totalCols) {
    const colName = uniqueName(`${fallbackPrefix}_${columnNames.length}`);
    columnNames.push(colName);
    entries.push({ name: colName, count: 1, keys: [colName] });
  }
  return { columnNames, entries };
}

/**
 * Map per-vertex or per-streamline arrays back to TrackVis header slots.
 * Uses the entries recorded when the source TRK was parsed so multi-column
 * NiBabel fields (`colors\03`) stay grouped while distinct numbered scalars
 * (`fa_0`, `fa_1`) stay separate single-column slots.
 */
function resolveFieldEntries(fieldMap, slotLimit, recordedEntries = null) {
  const keys = Object.keys(fieldMap ?? {});
  const keySet = new Set(keys);
  const used = new Set();
  const entries = [];

  if (Array.isArray(recordedEntries)) {
    for (const entry of recordedEntries) {
      if (entries.length >= slotLimit) break;
      const entryKeys = Array.isArray(entry?.keys)
        ? entry.keys.filter((k) => keySet.has(k) && !used.has(k))
        : [];
      if (entryKeys.length === 0) continue;
      if (entryKeys.length === entry.count && entry.count > 1) {
        entries.push({ name: entry.name, count: entry.count, keys: entryKeys });
        for (const k of entryKeys) used.add(k);
      } else {
        for (const k of entryKeys) {
          if (entries.length >= slotLimit) break;
          entries.push({ name: k, count: 1, keys: [k] });
          used.add(k);
        }
      }
    }
  }

  for (const key of keys) {
    if (entries.length >= slotLimit) break;
    if (used.has(key)) continue;
    entries.push({ name: key, count: 1, keys: [key] });
    used.add(key);
  }
  return entries;
}

export function parseTrk(bufferLike) {
  const bytes = toUint8(bufferLike);
  if (bytes.byteLength < TRK_HEADER_SIZE) {
    throw new Error("Invalid TRK file: shorter than 1000-byte header.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = readAscii(bytes, 0, 6);
  if (magic !== "TRACK") {
    throw new Error(`Invalid TRK file: expected 'TRACK' magic, got '${magic}'.`);
  }

  let littleEndian = true;
  if (view.getInt32(996, true) === TRK_HEADER_SIZE) {
    littleEndian = true;
  } else if (view.getInt32(996, false) === TRK_HEADER_SIZE) {
    littleEndian = false;
  } else {
    throw new Error("Invalid TRK file: hdr_size field is not 1000 in either endianness.");
  }

  const version = view.getInt32(992, littleEndian);
  if (version < 1 || version > 3) {
    throw new Error(`Unsupported TRK version: ${version}.`);
  }

  const dim = [
    view.getInt16(6, littleEndian),
    view.getInt16(8, littleEndian),
    view.getInt16(10, littleEndian),
  ];
  const voxelSize = [
    view.getFloat32(12, littleEndian),
    view.getFloat32(16, littleEndian),
    view.getFloat32(20, littleEndian),
  ];
  const origin = [
    view.getFloat32(24, littleEndian),
    view.getFloat32(28, littleEndian),
    view.getFloat32(32, littleEndian),
  ];
  const warnings = [];
  const nScalars = view.getInt16(36, littleEndian);
  if (nScalars < 0 || nScalars > MAX_TOTAL_COLUMNS) {
    throw new Error(`Invalid TRK n_scalars: ${nScalars}`);
  }
  const { columnNames: scalarNames, entries: scalarEntries } = decodeFieldNames(
    bytes,
    38,
    MAX_SCALAR_SLOTS,
    nScalars,
    "scalar",
    warnings,
  );

  const nProperties = view.getInt16(238, littleEndian);
  if (nProperties < 0 || nProperties > MAX_TOTAL_COLUMNS) {
    throw new Error(`Invalid TRK n_properties: ${nProperties}`);
  }
  const { columnNames: propertyNames, entries: propertyEntries } = decodeFieldNames(
    bytes,
    240,
    MAX_PROPERTY_SLOTS,
    nProperties,
    "property",
    warnings,
  );

  let voxToRas = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  if (version >= 2) {
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        voxToRas[r][c] = view.getFloat32(440 + (r * 4 + c) * 4, littleEndian);
      }
    }
  }
  let voxToRasMissing = false;
  if (version === 1 || voxToRas[3][3] === 0) {
    voxToRas = identity4();
    voxToRasMissing = true;
    warnings.push(
      "TRK header does not record vox_to_ras (version 1 or vox_to_ras[3][3]=0); assuming identity affine (matching NiBabel).",
    );
  }

  let voxelOrder = readAscii(bytes, 948, 4).toUpperCase();
  if (!voxelOrder) {
    voxelOrder = "LPS";
    warnings.push("TRK header omits voxel_order; assuming TrackVis default 'LPS'.");
  }
  const imageOrientationPatient = [
    view.getFloat32(956, littleEndian),
    view.getFloat32(960, littleEndian),
    view.getFloat32(964, littleEndian),
    view.getFloat32(968, littleEndian),
    view.getFloat32(972, littleEndian),
    view.getFloat32(976, littleEndian),
  ];
  const invertFlags = [bytes[982], bytes[983], bytes[984]];
  const swapFlags = [bytes[985], bytes[986], bytes[987]];
  const declaredCount = view.getInt32(988, littleEndian);

  const trackvisToRasmm = getAffineTrackvisToRasmm({
    dim,
    voxelSize,
    voxelOrder,
    voxToRas,
  });

  // Pass 1: count streamlines & vertices.
  const pointStrideBytes = (3 + nScalars) * 4;
  const propsBytes = nProperties * 4;
  let pos = TRK_HEADER_SIZE;
  let streamlineCount = 0;
  let vertexCount = 0;
  while (pos + 4 <= bytes.byteLength) {
    const nPts = view.getInt32(pos, littleEndian);
    if (nPts < 0) {
      throw new Error(`Invalid negative TRK streamline point count (${nPts}) at byte ${pos}.`);
    }
    const nextPos = pos + 4 + nPts * pointStrideBytes + propsBytes;
    if (nextPos > bytes.byteLength) {
      warnings.push(`Truncated TRK streamline at index ${streamlineCount}; stopping cleanly.`);
      break;
    }
    streamlineCount += 1;
    vertexCount += nPts;
    pos = nextPos;
  }

  const vertices = new Float32Array(vertexCount * 3);
  const offsets = new Uint32Array(streamlineCount + 1);
  const dpv = {};
  for (const name of scalarNames) dpv[name] = new Float32Array(vertexCount);
  const dps = {};
  for (const name of propertyNames) dps[name] = new Float32Array(streamlineCount);

  // Pass 2: decode and transform TrackVis voxel-mm -> RAS+ mm.
  pos = TRK_HEADER_SIZE;
  let vCursor = 0;
  for (let s = 0; s < streamlineCount; s += 1) {
    offsets[s] = vCursor;
    const nPts = view.getInt32(pos, littleEndian);
    pos += 4;
    for (let p = 0; p < nPts; p += 1) {
      const tx = view.getFloat32(pos, littleEndian);
      const ty = view.getFloat32(pos + 4, littleEndian);
      const tz = view.getFloat32(pos + 8, littleEndian);
      pos += 12;
      const [rx, ry, rz] = transformPoint(trackvisToRasmm, tx, ty, tz);
      const base = vCursor * 3;
      vertices[base] = rx;
      vertices[base + 1] = ry;
      vertices[base + 2] = rz;
      for (let sc = 0; sc < nScalars; sc += 1) {
        dpv[scalarNames[sc]][vCursor] = view.getFloat32(pos, littleEndian);
        pos += 4;
      }
      vCursor += 1;
    }
    for (let pr = 0; pr < nProperties; pr += 1) {
      dps[propertyNames[pr]][s] = view.getFloat32(pos, littleEndian);
      pos += 4;
    }
  }
  offsets[streamlineCount] = vCursor;

  if (declaredCount > 0 && declaredCount !== streamlineCount) {
    warnings.push(
      `TRK header n_count (${declaredCount}) differs from parsed streamline count (${streamlineCount}).`,
    );
  }

  return {
    format: "trk",
    vertices,
    offsets,
    dpv,
    dps,
    groups: {},
    sourceHeader: {
      format: "trk",
      version,
      littleEndian,
      dim,
      voxelSize,
      origin,
      scalarNames,
      scalarEntries,
      propertyNames,
      propertyEntries,
      voxToRas,
      voxToRasMissing,
      voxelOrder,
      imageOrientationPatient,
      invertFlags,
      swapFlags,
      trackvisToRasmm,
    },
    warnings,
  };
}

function headerFromAffineAndDims(affine, dims) {
  const voxelSize = [
    Math.hypot(affine[0][0], affine[1][0], affine[2][0]) || 1,
    Math.hypot(affine[0][1], affine[1][1], affine[2][1]) || 1,
    Math.hypot(affine[0][2], affine[1][2], affine[2][2]) || 1,
  ];
  return {
    dim: [Math.round(dims[0]), Math.round(dims[1]), Math.round(dims[2])],
    voxelSize,
    origin: [0, 0, 0],
    voxToRas: clone4(affine),
    voxelOrder: aff2axcodes(affine),
    imageOrientationPatient: [1, 0, 0, 0, 1, 0],
    synthesized: false,
  };
}

/**
 * Derive a valid TrackVis v2 header from an existing TRK or TRX source header,
 * a reference MRI volume header, or (as a last resort) the tractogram's own
 * bounding box.
 */
export function buildTrkHeader({ vertices, sourceHeader = null, referenceVolume = null }) {
  if (sourceHeader?.format === "trk" && !sourceHeader.voxToRasMissing) {
    return {
      dim: [...sourceHeader.dim],
      voxelSize: [...sourceHeader.voxelSize],
      origin: [...(sourceHeader.origin ?? [0, 0, 0])],
      voxToRas: clone4(sourceHeader.voxToRas),
      voxelOrder: sourceHeader.voxelOrder || "LPS",
      imageOrientationPatient: [...(sourceHeader.imageOrientationPatient ?? [1, 0, 0, 0, 1, 0])],
      synthesized: false,
    };
  }
  if (
    sourceHeader?.format === "trx" &&
    isValidReferenceGrid(sourceHeader.header?.VOXEL_TO_RASMM, sourceHeader.header?.DIMENSIONS)
  ) {
    return headerFromAffineAndDims(
      sourceHeader.header.VOXEL_TO_RASMM,
      sourceHeader.header.DIMENSIONS,
    );
  }
  if (referenceVolume && isValidReferenceGrid(referenceVolume.affine, referenceVolume.dims)) {
    return headerFromAffineAndDims(referenceVolume.affine, referenceVolume.dims);
  }
  // Synthesize a clean 1 mm RAS grid covering the tractogram extents.
  const bounds = computePointsBounds(vertices);
  const minX = Math.floor(bounds.min[0]) - 2;
  const minY = Math.floor(bounds.min[1]) - 2;
  const minZ = Math.floor(bounds.min[2]) - 2;
  const dim = [
    Math.max(4, Math.ceil(bounds.max[0]) - minX + 4),
    Math.max(4, Math.ceil(bounds.max[1]) - minY + 4),
    Math.max(4, Math.ceil(bounds.max[2]) - minZ + 4),
  ];
  return {
    dim,
    voxelSize: [1, 1, 1],
    origin: [0, 0, 0],
    voxToRas: [
      [1, 0, 0, minX],
      [0, 1, 0, minY],
      [0, 0, 1, minZ],
      [0, 0, 0, 1],
    ],
    voxelOrder: "RAS",
    imageOrientationPatient: [1, 0, 0, 0, 1, 0],
    synthesized: true,
  };
}

/**
 * Serialize streamlines to TrackVis v2 binary .trk.
 * Preserves per-vertex scalars (up to 10 named slots, including multi-column
 * NiBabel entries) and per-streamline properties (up to 10 named slots).
 */
export function writeTrk({
  vertices,
  offsets,
  dpv = {},
  dps = {},
  sourceHeader = null,
  referenceVolume = null,
}) {
  const header = buildTrkHeader({ vertices, sourceHeader, referenceVolume });
  const rasmmToTrackvis = getAffineRasmmToTrackvis(header);
  const streamlineCount = offsets.length - 1;
  const vertexCount = offsets[streamlineCount];

  const scalarEntries = disambiguateSlotNames(
    resolveFieldEntries(dpv, MAX_SCALAR_SLOTS, sourceHeader?.scalarEntries),
  );
  const propertyEntries = disambiguateSlotNames(
    resolveFieldEntries(dps, MAX_PROPERTY_SLOTS, sourceHeader?.propertyEntries),
  );
  const scalarNames = scalarEntries.flatMap((entry) => entry.keys);
  const propertyNames = propertyEntries.flatMap((entry) => entry.keys);
  const nScalars = scalarNames.length;
  const nProperties = propertyNames.length;

  const payloadBytes =
    streamlineCount * (4 + nProperties * 4) + vertexCount * (3 + nScalars) * 4;
  const out = new Uint8Array(TRK_HEADER_SIZE + payloadBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Header fields per TrackVis v2 spec (little-endian).
  writeAscii(out, 0, 6, "TRACK");
  view.setInt16(6, header.dim[0], true);
  view.setInt16(8, header.dim[1], true);
  view.setInt16(10, header.dim[2], true);
  view.setFloat32(12, header.voxelSize[0], true);
  view.setFloat32(16, header.voxelSize[1], true);
  view.setFloat32(20, header.voxelSize[2], true);
  view.setFloat32(24, header.origin[0], true);
  view.setFloat32(28, header.origin[1], true);
  view.setFloat32(32, header.origin[2], true);
  view.setInt16(36, nScalars, true);
  for (let i = 0; i < scalarEntries.length; i += 1) {
    writeNameAndCount(out, 38 + i * 20, 20, scalarEntries[i].name, scalarEntries[i].count);
  }
  view.setInt16(238, nProperties, true);
  for (let i = 0; i < propertyEntries.length; i += 1) {
    writeNameAndCount(out, 240 + i * 20, 20, propertyEntries[i].name, propertyEntries[i].count);
  }
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      view.setFloat32(440 + (r * 4 + c) * 4, header.voxToRas[r][c], true);
    }
  }
  writeAscii(out, 948, 4, header.voxelOrder);
  writeAscii(out, 952, 4, header.voxelOrder);
  for (let i = 0; i < 6; i += 1) {
    view.setFloat32(956 + i * 4, header.imageOrientationPatient[i] ?? 0, true);
  }
  view.setInt32(988, streamlineCount, true);
  view.setInt32(992, 2, true); // version 2
  view.setInt32(996, TRK_HEADER_SIZE, true);

  let pos = TRK_HEADER_SIZE;
  for (let s = 0; s < streamlineCount; s += 1) {
    const start = offsets[s];
    const end = offsets[s + 1];
    const nPts = end - start;
    view.setInt32(pos, nPts, true);
    pos += 4;
    for (let v = start; v < end; v += 1) {
      const base = v * 3;
      const [tx, ty, tz] = transformPoint(
        rasmmToTrackvis,
        vertices[base],
        vertices[base + 1],
        vertices[base + 2],
      );
      view.setFloat32(pos, tx, true);
      view.setFloat32(pos + 4, ty, true);
      view.setFloat32(pos + 8, tz, true);
      pos += 12;
      for (let sc = 0; sc < nScalars; sc += 1) {
        view.setFloat32(pos, dpv[scalarNames[sc]][v], true);
        pos += 4;
      }
    }
    for (let pr = 0; pr < nProperties; pr += 1) {
      view.setFloat32(pos, dps[propertyNames[pr]][s], true);
      pos += 4;
    }
  }

  return out;
}
