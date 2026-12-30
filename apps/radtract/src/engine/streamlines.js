// Streamline I/O (TrackVis .trk / .trk.gz and MRtrix .tck) and 4x4 affine utilities.
// Coordinates are returned in canonical RAS+ mm (voxel-center) space, matching NiBabel.

import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";

const TRK_HEADER_SIZE = 1000;
const MAX_STREAMLINES = 500_000;
const MAX_TRACTOGRAM_POINTS = 25_000_000;

export function identity4() {
  return [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
}

export function multiply4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] =
        a[r][0] * b[0][c] +
        a[r][1] * b[1][c] +
        a[r][2] * b[2][c] +
        a[r][3] * b[3][c];
    }
  }
  return out;
}

export function invert3(m) {
  const [
    [a, b, c],
    [d, e, f],
    [g, h, i],
  ] = m;
  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const det = a * c00 + b * c01 + c * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) {
    throw new Error("Singular 3x3 affine matrix.");
  }
  const inv = 1 / det;
  return [
    [c00 * inv, -(b * i - c * h) * inv, (b * f - c * e) * inv],
    [c01 * inv, (a * i - c * g) * inv, -(a * f - c * d) * inv],
    [c02 * inv, -(a * h - b * g) * inv, (a * e - b * d) * inv],
  ];
}

export function invert4(m) {
  const rInv = invert3([
    [m[0][0], m[0][1], m[0][2]],
    [m[1][0], m[1][1], m[1][2]],
    [m[2][0], m[2][1], m[2][2]],
  ]);
  const tx = m[0][3];
  const ty = m[1][3];
  const tz = m[2][3];
  return [
    [rInv[0][0], rInv[0][1], rInv[0][2], -(rInv[0][0] * tx + rInv[0][1] * ty + rInv[0][2] * tz)],
    [rInv[1][0], rInv[1][1], rInv[1][2], -(rInv[1][0] * tx + rInv[1][1] * ty + rInv[1][2] * tz)],
    [rInv[2][0], rInv[2][1], rInv[2][2], -(rInv[2][0] * tx + rInv[2][1] * ty + rInv[2][2] * tz)],
    [0, 0, 0, 1],
  ];
}

export function applyAffinePoint(m, x, y, z) {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
    m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
    m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3],
  ];
}

function polarFactor3(a) {
  let r = [
    [a[0][0], a[0][1], a[0][2]],
    [a[1][0], a[1][1], a[1][2]],
    [a[2][0], a[2][1], a[2][2]],
  ];
  for (let iter = 0; iter < 24; iter += 1) {
    const rInv = invert3(r);
    let maxDiff = 0;
    const next = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        const val = 0.5 * (r[row][col] + rInv[col][row]);
        next[row][col] = val;
        const diff = Math.abs(val - r[row][col]);
        if (diff > maxDiff) maxDiff = diff;
      }
    }
    r = next;
    if (maxDiff < 1e-12) break;
  }
  return r;
}

function ioOrientation(affine) {
  const rs = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let col = 0; col < 3; col += 1) {
    let norm = Math.hypot(affine[0][col], affine[1][col], affine[2][col]);
    if (norm === 0) norm = 1;
    rs[0][col] = affine[0][col] / norm;
    rs[1][col] = affine[1][col] / norm;
    rs[2][col] = affine[2][col] / norm;
  }
  const r = polarFactor3(rs);
  const work = r.map((row) => [...row]);
  const ornt = [
    [0, 1],
    [1, 1],
    [2, 1],
  ];
  for (let inAx = 0; inAx < 3; inAx += 1) {
    let outAx = 0;
    let best = -1;
    for (let row = 0; row < 3; row += 1) {
      const mag = Math.abs(work[row][inAx]);
      if (mag > best) {
        best = mag;
        outAx = row;
      }
    }
    ornt[inAx] = [outAx, work[outAx][inAx] < 0 ? -1 : 1];
    work[outAx][0] = 0;
    work[outAx][1] = 0;
    work[outAx][2] = 0;
  }
  return ornt;
}

const AXCODE_LABELS = [
  ["L", "R"],
  ["P", "A"],
  ["I", "S"],
];

function axcodes2ornt(codes) {
  const str = String(codes || "LPS").trim().toUpperCase();
  if (str.length !== 3) return axcodes2ornt("LPS");
  const seen = new Set();
  const ornt = [];
  for (let i = 0; i < 3; i += 1) {
    const ch = str[i];
    let matched = null;
    for (let ax = 0; ax < 3; ax += 1) {
      if (AXCODE_LABELS[ax][0] === ch) matched = [ax, -1];
      else if (AXCODE_LABELS[ax][1] === ch) matched = [ax, 1];
    }
    if (!matched || seen.has(matched[0])) return axcodes2ornt("LPS");
    seen.add(matched[0]);
    ornt.push(matched);
  }
  return ornt;
}

function orntTransform(startOrnt, endOrnt) {
  const result = [
    [0, 1],
    [1, 1],
    [2, 1],
  ];
  for (let endIdx = 0; endIdx < 3; endIdx += 1) {
    const [endAxis, endFlip] = endOrnt[endIdx];
    for (let startIdx = 0; startIdx < 3; startIdx += 1) {
      const [startAxis, startFlip] = startOrnt[startIdx];
      if (startAxis === endAxis) {
        result[startIdx] = [endIdx, startFlip === endFlip ? 1 : -1];
        break;
      }
    }
  }
  return result;
}

function invOrntAff(ornt, shape) {
  const undoReorder = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let i = 0; i < 3; i += 1) {
    undoReorder[i][ornt[i][0]] = 1;
  }
  const undoFlip = identity4();
  for (let i = 0; i < 3; i += 1) {
    if (ornt[i][1] < 0) {
      undoFlip[i][i] = -1;
      undoFlip[i][3] = shape[i] - 1;
    }
  }
  return multiply4(undoFlip, undoReorder);
}

export function getAffineTrackvisToRasmm({ dim, voxelSize, voxelOrder, voxToRas }) {
  const sx = voxelSize[0] || 1;
  const sy = voxelSize[1] || 1;
  const sz = voxelSize[2] || 1;
  let affine = [
    [1 / sx, 0, 0, 0],
    [0, 1 / sy, 0, 0],
    [0, 0, 1 / sz, 0],
    [0, 0, 0, 1],
  ];
  const offset = [
    [1, 0, 0, -0.5],
    [0, 1, 0, -0.5],
    [0, 0, 1, -0.5],
    [0, 0, 0, 1],
  ];
  affine = multiply4(offset, affine);

  const affineOrnt = ioOrientation(voxToRas);
  const headerOrnt = axcodes2ornt(voxelOrder || "LPS");
  const ornt = orntTransform(headerOrnt, affineOrnt);
  const m = invOrntAff(ornt, dim);
  affine = multiply4(m, affine);
  return multiply4(voxToRas, affine);
}

function readAscii(bytes, offset, length) {
  let end = offset;
  const max = offset + length;
  while (end < max && bytes[end] !== 0) end += 1;
  return new TextDecoder("latin1").decode(bytes.subarray(offset, end)).trim();
}

/**
 * Parse a TrackVis .trk (or .trk.gz) buffer into an array of Float32Array streamlines
 * in RAS+ mm coordinates (each Float32Array has length 3 * nPoints).
 */
export async function parseTrkBuffer(bufferLike) {
  const raw = await decodeNiftiBuffer(bufferLike);
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength < TRK_HEADER_SIZE) {
    throw new Error("TrackVis .trk file is too small to contain a valid 1000-byte header.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idString = readAscii(bytes, 0, 6);
  if (idString !== "TRACK") {
    throw new Error(`Invalid TrackVis .trk header magic "${idString}". Expected "TRACK".`);
  }

  let littleEndian = true;
  const hdrSizeLE = view.getInt32(996, true);
  const hdrSizeBE = view.getInt32(996, false);
  if (hdrSizeLE === TRK_HEADER_SIZE) littleEndian = true;
  else if (hdrSizeBE === TRK_HEADER_SIZE) littleEndian = false;
  else {
    throw new Error(`Invalid TrackVis .trk header size (${hdrSizeLE} LE / ${hdrSizeBE} BE). Expected 1000.`);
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
  const nScalars = view.getInt16(36, littleEndian);
  const nProperties = view.getInt16(238, littleEndian);

  const voxToRas = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  let allZero = true;
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const val = view.getFloat32(440 + (r * 4 + c) * 4, littleEndian);
      voxToRas[r][c] = val;
      if (val !== 0) allZero = false;
    }
  }
  if (allZero || Math.abs(voxToRas[3][3]) < 1e-6) {
    voxToRas[0] = [voxelSize[0] || 1, 0, 0, 0];
    voxToRas[1] = [0, voxelSize[1] || 1, 0, 0];
    voxToRas[2] = [0, 0, voxelSize[2] || 1, 0];
    voxToRas[3] = [0, 0, 0, 1];
  }

  const voxelOrder = readAscii(bytes, 948, 4) || "LPS";
  const nCount = view.getInt32(988, littleEndian);
  if (nCount < 0) {
    throw new Error(`Invalid TrackVis .trk streamline count (${nCount}).`);
  }
  if (nCount > MAX_STREAMLINES) {
    throw new Error(`TrackVis .trk declares ${nCount.toLocaleString()} streamlines, exceeding the ${MAX_STREAMLINES.toLocaleString()}-streamline browser limit.`);
  }
  const toRas = getAffineTrackvisToRasmm({ dim, voxelSize, voxelOrder, voxToRas });

  const m00 = toRas[0][0], m01 = toRas[0][1], m02 = toRas[0][2], m03 = toRas[0][3];
  const m10 = toRas[1][0], m11 = toRas[1][1], m12 = toRas[1][2], m13 = toRas[1][3];
  const m20 = toRas[2][0], m21 = toRas[2][1], m22 = toRas[2][2], m23 = toRas[2][3];

  const streamlines = [];
  let offset = TRK_HEADER_SIZE;
  const pointStride = (3 + Math.max(0, nScalars)) * 4;
  const propBytes = Math.max(0, nProperties) * 4;
  const limit = nCount > 0 ? nCount : Infinity;
  let recordsRead = 0;
  let totalPoints = 0;

  while (offset < bytes.byteLength && recordsRead < limit) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error("TrackVis .trk file has truncated trailing record header.");
    }
    const nPts = view.getInt32(offset, littleEndian);
    offset += 4;
    if (nPts < 0 || offset + nPts * pointStride + propBytes > bytes.byteLength) {
      throw new Error("TrackVis .trk streamline data is truncated or corrupt.");
    }
    totalPoints += nPts;
    if (totalPoints > MAX_TRACTOGRAM_POINTS) {
      throw new Error(`TrackVis .trk exceeds the ${MAX_TRACTOGRAM_POINTS.toLocaleString()}-point browser memory limit.`);
    }
    if (recordsRead + 1 > MAX_STREAMLINES) {
      throw new Error(`TrackVis .trk exceeds the ${MAX_STREAMLINES.toLocaleString()}-streamline browser memory limit.`);
    }
    const pts = new Float32Array(nPts * 3);
    for (let i = 0; i < nPts; i += 1) {
      const pOff = offset + i * pointStride;
      const x = view.getFloat32(pOff, littleEndian);
      const y = view.getFloat32(pOff + 4, littleEndian);
      const z = view.getFloat32(pOff + 8, littleEndian);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new Error("TrackVis .trk contains non-finite streamline coordinates.");
      }
      pts[i * 3] = m00 * x + m01 * y + m02 * z + m03;
      pts[i * 3 + 1] = m10 * x + m11 * y + m12 * z + m13;
      pts[i * 3 + 2] = m20 * x + m21 * y + m22 * z + m23;
    }
    offset += nPts * pointStride + propBytes;
    recordsRead += 1;
    if (nPts >= 2) streamlines.push(pts);
  }
  if (nCount > 0 && recordsRead < nCount) {
    throw new Error(`TrackVis .trk is truncated: header declares ${nCount} streamlines but file ended after ${recordsRead}.`);
  }
  if (nCount > 0 && offset < bytes.byteLength) {
    throw new Error(`TrackVis .trk has ${bytes.byteLength - offset} unexpected trailing byte(s) after the ${nCount} declared streamline(s).`);
  }
  if (streamlines.length === 0) {
    throw new Error("TrackVis .trk contains no streamlines with at least 2 points.");
  }

  return {
    format: "trk",
    streamlines,
    header: { dim, voxelSize, voxelOrder, voxToRas, count: streamlines.length },
  };
}

/**
 * Parse an MRtrix .tck buffer into an array of Float32Array streamlines in RAS+ mm.
 */
export function parseTckBuffer(bufferLike) {
  const bytes = bufferLike instanceof Uint8Array
    ? bufferLike
    : new Uint8Array(bufferLike instanceof ArrayBuffer ? bufferLike : bufferLike.buffer);
  const headText = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 65536)));
  if (!/^mrtrix tracks\r?\n/.test(headText)) {
    throw new Error("Invalid MRtrix .tck header.");
  }
  const endMatch = /\r?\nEND(?:\r?\n|$)/.exec(headText);
  if (!endMatch) throw new Error("MRtrix .tck header missing standalone END line.");
  const headerEndOffset = endMatch.index + endMatch[0].length;
  const headerLines = headText.slice(0, endMatch.index).split(/\r?\n/);
  let dataOffset = 0;
  let dtype = "Float32LE";
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "file") {
      const parts = val.split(/\s+/);
      if (parts.length !== 2 || parts[0] !== ".") {
        throw new Error(`Unsupported MRtrix .tck external file reference "${val}". Only single-file (. <offset>) .tck files are supported.`);
      }
      dataOffset = Number.parseInt(parts[1], 10) || 0;
    } else if (key === "datatype") {
      dtype = val;
    }
  }
  if (!["Float32LE", "Float32BE", "Float64LE", "Float64BE"].includes(dtype)) {
    throw new Error(`Unsupported MRtrix .tck datatype "${dtype}". Expected Float32LE, Float32BE, Float64LE, or Float64BE.`);
  }
  if (!dataOffset || dataOffset < headerEndOffset || dataOffset >= bytes.byteLength) {
    throw new Error(`Invalid MRtrix .tck binary data offset (${dataOffset}); must be >= header end (${headerEndOffset}) and < file length.`);
  }
  const is64 = dtype.startsWith("Float64");
  const littleEndian = !dtype.endsWith("BE");
  const elemBytes = is64 ? 8 : 4;
  const tupleBytes = elemBytes * 3;
  if ((bytes.byteLength - dataOffset) % tupleBytes !== 0) {
    throw new Error("MRtrix .tck binary payload is truncated (incomplete 3D coordinate tuple).");
  }
  const totalTuples = (bytes.byteLength - dataOffset) / tupleBytes;
  if (totalTuples > MAX_TRACTOGRAM_POINTS + MAX_STREAMLINES) {
    throw new Error(`MRtrix .tck payload (${totalTuples.toLocaleString()} tuples) exceeds the browser memory limit.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const streamlines = [];
  let cur = [];
  let sawEof = false;
  let totalPoints = 0;
  for (let off = dataOffset; off + tupleBytes <= bytes.byteLength; off += tupleBytes) {
    const x = is64 ? view.getFloat64(off, littleEndian) : view.getFloat32(off, littleEndian);
    const y = is64 ? view.getFloat64(off + elemBytes, littleEndian) : view.getFloat32(off + elemBytes, littleEndian);
    const z = is64 ? view.getFloat64(off + elemBytes * 2, littleEndian) : view.getFloat32(off + elemBytes * 2, littleEndian);
    const allNan = Number.isNaN(x) && Number.isNaN(y) && Number.isNaN(z);
    const allInf = x === Infinity && y === Infinity && z === Infinity;
    if (allNan) {
      if (cur.length >= 6) {
        if (streamlines.length >= MAX_STREAMLINES) {
          throw new Error(`MRtrix .tck exceeds the ${MAX_STREAMLINES.toLocaleString()}-streamline browser memory limit.`);
        }
        streamlines.push(new Float32Array(cur));
      }
      cur = [];
      continue;
    }
    if (allInf) {
      if (cur.length > 0) {
        throw new Error("MRtrix .tck encountered EOF sentinel before terminating the active streamline.");
      }
      if (off + tupleBytes !== bytes.byteLength) {
        throw new Error(
          `MRtrix .tck has ${bytes.byteLength - (off + tupleBytes)} unexpected trailing byte(s) after the Inf EOF sentinel.`,
        );
      }
      sawEof = true;
      break;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error("MRtrix .tck contains a malformed partial sentinel or non-finite coordinate.");
    }
    totalPoints += 1;
    if (totalPoints > MAX_TRACTOGRAM_POINTS) {
      throw new Error(`MRtrix .tck exceeds the ${MAX_TRACTOGRAM_POINTS.toLocaleString()}-point browser memory limit.`);
    }
    cur.push(x, y, z);
  }
  if (!sawEof) {
    throw new Error("MRtrix .tck file is truncated (missing Inf,Inf,Inf EOF sentinel).");
  }
  if (streamlines.length === 0) {
    throw new Error("MRtrix .tck contains no streamlines with at least 2 points.");
  }
  return {
    format: "tck",
    streamlines,
    header: { count: streamlines.length },
  };
}
