// MRtrix3 .tck tractogram reader and writer.
// Coordinates in TCK are stored in scanner / RAS+ millimetres (voxel-center origin),
// matching TractStudio's internal canonical representation.
//
// Supported read datatypes: Float32LE, Float32BE, Float64LE, Float64BE.
// Writer outputs standard MRtrix3 Float32LE binary with NaN streamline delimiters
// and Inf EOF terminator.

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error("Expected ArrayBuffer or TypedArray for TCK input.");
}

export function parseTck(bufferLike) {
  const bytes = toUint8(bufferLike);
  const decoder = new TextDecoder("latin1");

  // Locate header end ("END\n" or "END\r\n").
  let pos = 0;
  const headerLines = [];
  const metadata = {};
  let foundEnd = false;
  while (pos < bytes.byteLength) {
    let end = pos;
    while (end < bytes.byteLength && bytes[end] !== 0x0a) end += 1;
    let line = decoder.decode(bytes.subarray(pos, end));
    if (line.endsWith("\r")) line = line.slice(0, -1);
    pos = end + 1;
    headerLines.push(line);
    if (line.trim() === "END") {
      foundEnd = true;
      break;
    }
    if (headerLines.length === 1) continue;
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key in metadata) {
        metadata[key] = Array.isArray(metadata[key]) ? [...metadata[key], value] : [metadata[key], value];
      } else {
        metadata[key] = value;
      }
    }
  }

  if (!headerLines.length || !headerLines[0].trim().startsWith("mrtrix tracks")) {
    throw new Error("Invalid TCK file: missing 'mrtrix tracks' header signature.");
  }
  if (!foundEnd) {
    throw new Error("Invalid TCK file: missing 'END' header delimiter.");
  }

  // Parse `file: . <byteOffset>`
  const fileField = Array.isArray(metadata.file) ? metadata.file.at(-1) : metadata.file;
  if (!fileField) {
    throw new Error("Invalid TCK file: missing 'file' offset header entry.");
  }
  const fileParts = fileField.trim().split(/\s+/);
  const dataOffset = Number.parseInt(fileParts.at(-1), 10);
  if (!Number.isFinite(dataOffset) || dataOffset < pos || dataOffset > bytes.byteLength) {
    throw new Error(`Invalid TCK file: invalid binary data offset (${fileField}).`);
  }

  const datatypeRaw = String(
    (Array.isArray(metadata.datatype) ? metadata.datatype.at(-1) : metadata.datatype) ?? "Float32LE",
  ).trim();
  const dtLower = datatypeRaw.toLowerCase();
  let isFloat64 = false;
  let littleEndian = true;
  if (dtLower === "float32le") {
    isFloat64 = false;
    littleEndian = true;
  } else if (dtLower === "float32be") {
    isFloat64 = false;
    littleEndian = false;
  } else if (dtLower === "float64le") {
    isFloat64 = true;
    littleEndian = true;
  } else if (dtLower === "float64be") {
    isFloat64 = true;
    littleEndian = false;
  } else {
    throw new Error(`Unsupported TCK datatype: ${datatypeRaw}`);
  }

  const elemBytes = isFloat64 ? 8 : 4;
  const tripletBytes = elemBytes * 3;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Two-pass exact allocation to avoid memory spikes on large tractograms.
  let vertexCount = 0;
  let streamlineCount = 0;
  let currentLen = 0;
  for (let off = dataOffset; off + tripletBytes <= bytes.byteLength; off += tripletBytes) {
    const x = isFloat64 ? view.getFloat64(off, littleEndian) : view.getFloat32(off, littleEndian);
    const y = isFloat64 ? view.getFloat64(off + elemBytes, littleEndian) : view.getFloat32(off + elemBytes, littleEndian);
    const z = isFloat64 ? view.getFloat64(off + elemBytes * 2, littleEndian) : view.getFloat32(off + elemBytes * 2, littleEndian);
    if (Number.isNaN(x) && Number.isNaN(y) && Number.isNaN(z)) {
      if (currentLen > 0) {
        streamlineCount += 1;
        currentLen = 0;
      }
      continue;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      // Inf EOF delimiter
      if (currentLen > 0) {
        streamlineCount += 1;
        currentLen = 0;
      }
      break;
    }
    vertexCount += 1;
    currentLen += 1;
  }
  if (currentLen > 0) streamlineCount += 1;

  const vertices = new Float32Array(vertexCount * 3);
  const offsets = new Uint32Array(streamlineCount + 1);
  let vIdx = 0;
  let sIdx = 0;
  currentLen = 0;
  offsets[0] = 0;

  for (let off = dataOffset; off + tripletBytes <= bytes.byteLength; off += tripletBytes) {
    const x = isFloat64 ? view.getFloat64(off, littleEndian) : view.getFloat32(off, littleEndian);
    const y = isFloat64 ? view.getFloat64(off + elemBytes, littleEndian) : view.getFloat32(off + elemBytes, littleEndian);
    const z = isFloat64 ? view.getFloat64(off + elemBytes * 2, littleEndian) : view.getFloat32(off + elemBytes * 2, littleEndian);
    if (Number.isNaN(x) && Number.isNaN(y) && Number.isNaN(z)) {
      if (currentLen > 0) {
        sIdx += 1;
        offsets[sIdx] = vIdx;
        currentLen = 0;
      }
      continue;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      if (currentLen > 0) {
        sIdx += 1;
        offsets[sIdx] = vIdx;
        currentLen = 0;
      }
      break;
    }
    const base = vIdx * 3;
    vertices[base] = x;
    vertices[base + 1] = y;
    vertices[base + 2] = z;
    vIdx += 1;
    currentLen += 1;
  }
  if (currentLen > 0) {
    sIdx += 1;
    offsets[sIdx] = vIdx;
  }

  const warnings = [];
  const declaredCount = metadata.count !== undefined ? Number.parseInt(String(metadata.count), 10) : null;
  if (Number.isFinite(declaredCount) && declaredCount !== streamlineCount) {
    warnings.push(
      `TCK header count (${declaredCount}) differs from parsed streamline count (${streamlineCount}).`,
    );
  }

  return {
    format: "tck",
    vertices,
    offsets,
    dpv: {},
    dps: {},
    groups: {},
    sourceHeader: {
      format: "tck",
      datatype: datatypeRaw,
      metadata,
    },
    warnings,
  };
}

/**
 * Serialize streamlines to MRtrix3 binary .tck (Float32LE).
 * Preserves coordinates verbatim without resampling or smoothing.
 */
export function writeTck({ vertices, offsets, metadata = {} }) {
  const streamlineCount = offsets.length - 1;
  const vertexCount = offsets[streamlineCount];

  const baseLines = [
    "mrtrix tracks",
    "datatype: Float32LE",
    `count: ${streamlineCount}`,
  ];
  for (const [key, value] of Object.entries(metadata)) {
    const lower = key.toLowerCase();
    if (lower === "datatype" || lower === "count" || lower === "file") continue;
    if (Array.isArray(value)) {
      for (const item of value) baseLines.push(`${key}: ${item}`);
    } else if (value !== undefined && value !== null) {
      baseLines.push(`${key}: ${value}`);
    }
  }

  // Compute exact aligned byte offset for `file: . <offset>\nEND\n`.
  // Iterate once in case the digit count of `offset` grows across a power of 10.
  const encoder = new TextEncoder();
  let headerBytes;
  let dataOffset = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    const headerText = `${[...baseLines, `file: . ${dataOffset}`, "END"].join("\n")}\n`;
    headerBytes = encoder.encode(headerText);
    // Align binary payload on a 4-byte boundary for clean float32 reads.
    const nextOffset = Math.ceil(headerBytes.byteLength / 4) * 4;
    if (nextOffset === dataOffset) break;
    dataOffset = nextOffset;
  }

  // Total triplets: all vertices + 1 NaN delimiter per streamline + 1 Inf EOF marker.
  const totalTriplets = vertexCount + streamlineCount + 1;
  const out = new Uint8Array(dataOffset + totalTriplets * 12);
  out.set(headerBytes, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let byteCursor = dataOffset;
  for (let s = 0; s < streamlineCount; s += 1) {
    const start = offsets[s];
    const end = offsets[s + 1];
    for (let v = start; v < end; v += 1) {
      const base = v * 3;
      view.setFloat32(byteCursor, vertices[base], true);
      view.setFloat32(byteCursor + 4, vertices[base + 1], true);
      view.setFloat32(byteCursor + 8, vertices[base + 2], true);
      byteCursor += 12;
    }
    // Streamline separator: [NaN, NaN, NaN]
    view.setFloat32(byteCursor, Number.NaN, true);
    view.setFloat32(byteCursor + 4, Number.NaN, true);
    view.setFloat32(byteCursor + 8, Number.NaN, true);
    byteCursor += 12;
  }

  // End-of-file marker: [Inf, Inf, Inf]
  view.setFloat32(byteCursor, Number.POSITIVE_INFINITY, true);
  view.setFloat32(byteCursor + 4, Number.POSITIVE_INFINITY, true);
  view.setFloat32(byteCursor + 8, Number.POSITIVE_INFINITY, true);

  return out;
}
