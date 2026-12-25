// TRX (.trx) tractogram reader and writer following the tee-ar-ex specification.
// Coordinates in TRX are stored in RAS+ millimetres (voxel-center origin).

import { unzipSync, zipSync } from "fflate";
import {
  axcodes2ornt,
  computePointsBounds,
  ioOrientation,
  isValidReferenceGrid,
  orntTransform,
} from "../coordinates/affine.js";

function toUint8(bufferLike) {
  if (bufferLike instanceof Uint8Array) return bufferLike;
  if (bufferLike instanceof ArrayBuffer) return new Uint8Array(bufferLike);
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  throw new Error("Expected ArrayBuffer or TypedArray for TRX input.");
}

function float16ToFloat32(bits) {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Infinity : Number.NaN;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function decodeNumericArray(bytes, ext) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ext === "float32") {
    const out = new Float32Array(bytes.byteLength / 4);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getFloat32(i * 4, true);
    return out;
  }
  if (ext === "float64") {
    const out = new Float32Array(bytes.byteLength / 8);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getFloat64(i * 8, true);
    return out;
  }
  if (ext === "float16") {
    const out = new Float32Array(bytes.byteLength / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = float16ToFloat32(view.getUint16(i * 2, true));
    return out;
  }
  if (ext === "uint64") {
    const out = new Uint32Array(bytes.byteLength / 8);
    for (let i = 0; i < out.length; i += 1) out[i] = Number(view.getBigUint64(i * 8, true));
    return out;
  }
  if (ext === "uint32") {
    const out = new Uint32Array(bytes.byteLength / 4);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getUint32(i * 4, true);
    return out;
  }
  if (ext === "uint16") {
    const out = new Uint32Array(bytes.byteLength / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getUint16(i * 2, true);
    return out;
  }
  if (ext === "uint8") {
    return Uint32Array.from(bytes);
  }
  if (ext === "int32") {
    const out = new Int32Array(bytes.byteLength / 4);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getInt32(i * 4, true);
    return out;
  }
  if (ext === "int16") {
    const out = new Int16Array(bytes.byteLength / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getInt16(i * 2, true);
    return out;
  }
  if (ext === "int8") {
    const out = new Int8Array(bytes.byteLength);
    for (let i = 0; i < out.length; i += 1) out[i] = view.getInt8(i);
    return out;
  }
  if (ext === "int64") {
    const out = new Float64Array(bytes.byteLength / 8);
    for (let i = 0; i < out.length; i += 1) out[i] = Number(view.getBigInt64(i * 8, true));
    return out;
  }
  if (ext === "bool") {
    const out = new Float32Array(bytes.byteLength);
    for (let i = 0; i < out.length; i += 1) out[i] = bytes[i] ? 1 : 0;
    return out;
  }
  throw new Error(`Unsupported TRX binary array dtype: .${ext}`);
}

function parseEntryMeta(filename, { allowColumns = true } = {}) {
  const parts = filename.split(".");
  const dtype = parts.at(-1).toLowerCase();
  let columns = 1;
  let nameParts = parts.slice(0, -1);
  if (allowColumns && nameParts.length >= 2 && /^\d+$/.test(nameParts.at(-1))) {
    columns = Number.parseInt(nameParts.at(-1), 10);
    nameParts = nameParts.slice(0, -1);
  }
  const name = nameParts.join(".");
  return { name, dtype, columns };
}

export function parseTrx(bufferLike) {
  const bytes = toUint8(bufferLike);
  const files = unzipSync(bytes);
  const headerRaw = files["header.json"];
  if (!headerRaw) {
    throw new Error("Invalid TRX archive: missing header.json.");
  }
  const header = JSON.parse(new TextDecoder("utf-8").decode(headerRaw));

  const posEntry = Object.keys(files).find((k) => /^positions\.3\.(float16|float32|float64)$/i.test(k));
  const offEntry = Object.keys(files).find((k) => /^offsets\.(uint32|uint64|uint16|uint8)$/i.test(k));
  if (!posEntry || !offEntry) {
    throw new Error("Invalid TRX archive: missing positions.3.* or offsets.* entries.");
  }

  const posDtype = posEntry.split(".").at(-1).toLowerCase();
  const offDtype = offEntry.split(".").at(-1).toLowerCase();
  const vertices = decodeNumericArray(files[posEntry], posDtype);
  const rawOffsets = decodeNumericArray(files[offEntry], offDtype);

  const nbVertices = header.NB_VERTICES ?? Math.floor(vertices.length / 3);
  const nbStreamlines = header.NB_STREAMLINES ?? (rawOffsets.length > 0 ? rawOffsets.length - 1 : 0);

  // TRX offsets may omit the trailing fence-post (length === NB_STREAMLINES) or include it (NB_STREAMLINES + 1).
  let offsets;
  if (rawOffsets.length === nbStreamlines + 1) {
    offsets = rawOffsets instanceof Uint32Array ? rawOffsets : Uint32Array.from(rawOffsets);
  } else {
    offsets = new Uint32Array(nbStreamlines + 1);
    offsets.set(rawOffsets.subarray(0, nbStreamlines), 0);
    offsets[nbStreamlines] = nbVertices;
  }

  const dpv = Object.create(null);
  const dps = Object.create(null);
  const groups = Object.create(null);
  const warnings = [];

  for (const [entryPath, entryBytes] of Object.entries(files)) {
    if (!entryBytes || entryBytes.byteLength === 0) continue;
    if (entryPath.startsWith("dpv/")) {
      const rel = entryPath.slice(4);
      const { name, dtype, columns } = parseEntryMeta(rel);
      if (columns !== 1) {
        warnings.push(`Skipped multi-column TRX per-vertex array '${entryPath}' (${columns} columns).`);
        continue;
      }
      try {
        const arr = decodeNumericArray(entryBytes, dtype);
        if (arr.length === nbVertices) {
          dpv[name] = arr instanceof Float32Array ? arr : Float32Array.from(arr);
        } else {
          warnings.push(`Skipped TRX per-vertex array '${entryPath}' (length ${arr.length} != ${nbVertices}).`);
        }
      } catch (err) {
        warnings.push(`Skipped TRX per-vertex array '${entryPath}': ${err.message}`);
      }
    } else if (entryPath.startsWith("dps/")) {
      const rel = entryPath.slice(4);
      const { name, dtype, columns } = parseEntryMeta(rel);
      if (columns !== 1) {
        warnings.push(`Skipped multi-column TRX per-streamline array '${entryPath}' (${columns} columns).`);
        continue;
      }
      try {
        const arr = decodeNumericArray(entryBytes, dtype);
        if (arr.length === nbStreamlines) {
          dps[name] = arr instanceof Float32Array ? arr : Float32Array.from(arr);
        } else {
          warnings.push(`Skipped TRX per-streamline array '${entryPath}' (length ${arr.length} != ${nbStreamlines}).`);
        }
      } catch (err) {
        warnings.push(`Skipped TRX per-streamline array '${entryPath}': ${err.message}`);
      }
    } else if (entryPath.startsWith("groups/")) {
      const rel = entryPath.slice(7);
      // TRX groups are always 1D streamline index lists; preserve numeric suffixes like `AF.2`.
      const { name, dtype } = parseEntryMeta(rel, { allowColumns: false });
      try {
        const arr = decodeNumericArray(entryBytes, dtype);
        groups[name] = arr instanceof Uint32Array ? arr : Uint32Array.from(arr);
      } catch (err) {
        warnings.push(`Skipped TRX group '${entryPath}': ${err.message}`);
      }
    }
  }

  return {
    format: "trx",
    vertices: vertices instanceof Float32Array ? vertices : Float32Array.from(vertices),
    offsets,
    dpv,
    dps,
    groups,
    sourceHeader: {
      format: "trx",
      header,
    },
    warnings,
  };
}

function toLittleEndianBytes(typedArray) {
  const bytes = new Uint8Array(typedArray.byteLength);
  const view = new DataView(bytes.buffer);
  if (typedArray instanceof Float32Array) {
    for (let i = 0; i < typedArray.length; i += 1) view.setFloat32(i * 4, typedArray[i], true);
  } else if (typedArray instanceof Uint32Array) {
    for (let i = 0; i < typedArray.length; i += 1) view.setUint32(i * 4, typedArray[i], true);
  } else if (typedArray instanceof BigUint64Array) {
    for (let i = 0; i < typedArray.length; i += 1) view.setBigUint64(i * 8, typedArray[i], true);
  } else {
    throw new Error(`Unsupported TRX output typed array: ${typedArray?.constructor?.name}`);
  }
  return bytes;
}

function trkDimsInAffineOrder(sourceHeader) {
  const raw = sourceHeader.dim.slice(0, 3).map((d) => Math.round(d));
  try {
    const headerOrnt = axcodes2ornt(sourceHeader.voxelOrder || "LPS");
    const affineOrnt = ioOrientation(sourceHeader.voxToRas);
    const ornt = orntTransform(headerOrnt, affineOrnt);
    const reordered = [0, 0, 0];
    for (let i = 0; i < 3; i += 1) {
      reordered[ornt[i][0]] = raw[i];
    }
    return reordered;
  } catch {
    return raw;
  }
}

/**
 * Resolve the reference grid (VOXEL_TO_RASMM, DIMENSIONS) for a TRX export,
 * preserving TRX or TRK source headers when present and flagging when a
 * bounding-box grid had to be synthesized.
 */
export function resolveTrxReferenceGrid({ vertices, sourceHeader = null, referenceVolume = null }) {
  if (
    sourceHeader?.format === "trx" &&
    isValidReferenceGrid(sourceHeader.header?.VOXEL_TO_RASMM, sourceHeader.header?.DIMENSIONS)
  ) {
    return {
      voxelToRasmm: sourceHeader.header.VOXEL_TO_RASMM,
      dimensions: sourceHeader.header.DIMENSIONS,
      synthesized: false,
    };
  }
  if (
    sourceHeader?.format === "trk" &&
    !sourceHeader.voxToRasMissing &&
    isValidReferenceGrid(sourceHeader.voxToRas, sourceHeader.dim)
  ) {
    return {
      voxelToRasmm: sourceHeader.voxToRas.map((row) => [...row]),
      dimensions: trkDimsInAffineOrder(sourceHeader),
      synthesized: false,
    };
  }
  if (isValidReferenceGrid(referenceVolume?.affine, referenceVolume?.dims)) {
    return {
      voxelToRasmm: referenceVolume.affine,
      dimensions: referenceVolume.dims.slice(0, 3),
      synthesized: false,
    };
  }
  const bounds = computePointsBounds(vertices);
  const minX = Math.floor(bounds.min[0]) - 2;
  const minY = Math.floor(bounds.min[1]) - 2;
  const minZ = Math.floor(bounds.min[2]) - 2;
  return {
    voxelToRasmm: [
      [1, 0, 0, minX],
      [0, 1, 0, minY],
      [0, 0, 1, minZ],
      [0, 0, 0, 1],
    ],
    dimensions: [
      Math.max(4, Math.ceil(bounds.max[0]) - minX + 4),
      Math.max(4, Math.ceil(bounds.max[1]) - minY + 4),
      Math.max(4, Math.ceil(bounds.max[2]) - minZ + 4),
    ],
    synthesized: true,
  };
}

/**
 * Serialize streamlines to uncompressed TRX (.trx) archive per tee-ar-ex spec.
 */
export function writeTrx({
  vertices,
  offsets,
  dpv = {},
  dps = {},
  groups = {},
  sourceHeader = null,
  referenceVolume = null,
}) {
  const nbStreamlines = offsets.length - 1;
  const nbVertices = offsets[nbStreamlines];

  const { voxelToRasmm, dimensions } = resolveTrxReferenceGrid({
    vertices,
    sourceHeader,
    referenceVolume,
  });

  const headerObj = {
    VOXEL_TO_RASMM: voxelToRasmm,
    DIMENSIONS: dimensions,
    NB_VERTICES: nbVertices,
    NB_STREAMLINES: nbStreamlines,
  };

  // trx-python requires offsets.uint64 with NB_STREAMLINES + 1 entries (or uint32; uint64 is canonical in trx-python).
  const offsets64 = new BigUint64Array(nbStreamlines + 1);
  for (let i = 0; i <= nbStreamlines; i += 1) offsets64[i] = BigInt(offsets[i]);

  const entries = Object.create(null);
  entries["header.json"] = new TextEncoder().encode(JSON.stringify(headerObj));
  entries["positions.3.float32"] = toLittleEndianBytes(vertices.subarray(0, nbVertices * 3));
  entries["offsets.uint64"] = toLittleEndianBytes(offsets64);

  for (const [name, arr] of Object.entries(dpv)) {
    if (!arr || arr.length !== nbVertices) continue;
    const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
    entries[`dpv/${name}.float32`] = toLittleEndianBytes(f32);
  }
  for (const [name, arr] of Object.entries(dps)) {
    if (!arr || arr.length !== nbStreamlines) continue;
    const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
    entries[`dps/${name}.float32`] = toLittleEndianBytes(f32);
  }
  const usedGroupKeys = new Set();
  for (const [name, arr] of Object.entries(groups)) {
    if (!arr || arr.length === 0) continue;
    const baseSafe = String(name).replaceAll(/[/\\]+/g, "_").replaceAll(/^\.+/g, "_") || "group";
    let safeName = baseSafe;
    let suffix = 2;
    while (usedGroupKeys.has(safeName)) {
      safeName = `${baseSafe}_${suffix++}`;
    }
    usedGroupKeys.add(safeName);
    const u32 = arr instanceof Uint32Array ? arr : Uint32Array.from(arr);
    entries[`groups/${safeName}.uint32`] = toLittleEndianBytes(u32);
  }

  // TRX spec specifies stored (uncompressed) ZIP for memory-mappable binary access.
  return zipSync(entries, { level: 0 });
}
