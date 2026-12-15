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
  transformPoint,
} from "../coordinates/affine.js";

const TRK_HEADER_SIZE = 1000;
const MAX_SCALARS = 10;
const MAX_PROPERTIES = 10;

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
  const nScalars = view.getInt16(36, littleEndian);
  if (nScalars < 0 || nScalars > MAX_SCALARS) {
    throw new Error(`Invalid TRK n_scalars: ${nScalars}`);
  }
  const scalarNames = [];
  for (let i = 0; i < nScalars; i += 1) {
    scalarNames.push(readAscii(bytes, 38 + i * 20, 20) || `scalar_${i}`);
  }

  const nProperties = view.getInt16(238, littleEndian);
  if (nProperties < 0 || nProperties > MAX_PROPERTIES) {
    throw new Error(`Invalid TRK n_properties: ${nProperties}`);
  }
  const propertyNames = [];
  for (let i = 0; i < nProperties; i += 1) {
    propertyNames.push(readAscii(bytes, 240 + i * 20, 20) || `property_${i}`);
  }

  const warnings = [];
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
      propertyNames,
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

/**
 * Derive a valid TrackVis v2 header from either an existing TRK header,
 * a reference MRI volume header, or the tractogram's own bounding box.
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
    };
  }
  if (referenceVolume?.dims && referenceVolume?.affine) {
    const a = referenceVolume.affine;
    const voxelSize = [
      Math.hypot(a[0][0], a[1][0], a[2][0]) || 1,
      Math.hypot(a[0][1], a[1][1], a[2][1]) || 1,
      Math.hypot(a[0][2], a[1][2], a[2][2]) || 1,
    ];
    return {
      dim: [referenceVolume.dims[0], referenceVolume.dims[1], referenceVolume.dims[2]],
      voxelSize,
      origin: [0, 0, 0],
      voxToRas: clone4(a),
      voxelOrder: aff2axcodes(a),
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
    };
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
  };
}

/**
 * Serialize streamlines to TrackVis v2 binary .trk.
 * Preserves per-vertex scalars (up to 10) and per-streamline properties (up to 10).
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

  const scalarNames = Object.keys(dpv).slice(0, MAX_SCALARS);
  const propertyNames = Object.keys(dps).slice(0, MAX_PROPERTIES);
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
  for (let i = 0; i < nScalars; i += 1) {
    writeAscii(out, 38 + i * 20, 20, scalarNames[i]);
  }
  view.setInt16(238, nProperties, true);
  for (let i = 0; i < nProperties; i += 1) {
    writeAscii(out, 240 + i * 20, 20, propertyNames[i]);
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
