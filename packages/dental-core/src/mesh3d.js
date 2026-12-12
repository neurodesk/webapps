// 3D dental intraoral scan (IOS) mesh I/O and topology utilities:
// - Binary & ASCII STL decoder and binary STL encoder
// - ASCII & binary (little/big endian) PLY decoder and colored/scalar ASCII PLY encoder
// - Wavefront OBJ decoder (supports negative indices, tabs, and polygon fan triangulation)
// - Spatial vertex welding, area-weighted vertex normals, exact surface area, signed volume,
//   and half-edge manifold/orientation validation
//
// Pure ES module with strict pre-allocation size guards; runs identically in Node and Workers.

export const MAX_MESH_FILE_BYTES = 128 * 1024 * 1024;
export const MAX_MESH_VERTICES = 2_000_000;
export const MAX_MESH_TRIANGLES = 4_000_000;

const STRICT_UINT_RE = /^\d+$/;
const STRICT_INT_RE = /^[+-]?\d+$/;

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Mesh input must be a Uint8Array or ArrayBuffer.');
}

function parseStrictNonNegativeInt(token, label) {
  if (typeof token !== 'string' || !STRICT_UINT_RE.test(token)) {
    throw new RangeError(`Invalid non-negative integer for ${label}: "${token}".`);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Out-of-range integer for ${label}: "${token}".`);
  }
  return value;
}

/**
 * Inspect directed half-edge topology of an indexed mesh to check watertightness,
 * boundary edges, non-manifold edges, and winding consistency.
 * Does not infer open-mesh orientation from signed volume.
 */
export function checkMeshOrientation(mesh) {
  const { indices, vertexCount, triangleCount, signedVolumeMm3 } = mesh;
  const directed = new Map();
  const undirected = new Map();

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const edges = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ];
    for (const [u, v] of edges) {
      const dKey = u * vertexCount + v;
      directed.set(dKey, (directed.get(dKey) || 0) + 1);
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const uKey = lo * vertexCount + hi;
      undirected.set(uKey, (undirected.get(uKey) || 0) + 1);
    }
  }

  let boundaryEdgeCount = 0;
  let interiorEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  let flippedEdgeCount = 0;

  for (const [uKey, count] of undirected.entries()) {
    if (count === 1) {
      boundaryEdgeCount++;
    } else if (count === 2) {
      interiorEdgeCount++;
      const lo = Math.floor(uKey / vertexCount);
      const hi = uKey - lo * vertexCount;
      const fwd = directed.get(lo * vertexCount + hi) || 0;
      const rev = directed.get(hi * vertexCount + lo) || 0;
      if (fwd !== 1 || rev !== 1) {
        flippedEdgeCount++;
      }
    } else {
      nonManifoldEdgeCount++;
    }
  }

  const isClosed = boundaryEdgeCount === 0 && nonManifoldEdgeCount === 0 && triangleCount >= 4;
  const hasConsistentWinding = flippedEdgeCount === 0;
  const isOutwardClosed = isClosed && hasConsistentWinding ? signedVolumeMm3 > 0 : null;

  return {
    isClosed,
    hasConsistentWinding,
    isOutwardClosed,
    boundaryEdgeCount,
    interiorEdgeCount,
    flippedEdgeCount,
    nonManifoldEdgeCount,
  };
}

/**
 * Compute bounding box, exact surface area, signed volume, per-face normals,
 * and area-weighted unit vertex normals for an indexed triangle mesh.
 */
export function computeMeshStats(vertices, indices) {
  if (!(vertices instanceof Float32Array) || vertices.length < 9 || vertices.length % 3 !== 0) {
    throw new RangeError('vertices must be a non-empty Float32Array of 3D coordinates.');
  }
  if (!(indices instanceof Uint32Array) || indices.length < 3 || indices.length % 3 !== 0) {
    throw new RangeError('indices must be a non-empty Uint32Array of triangle triplets.');
  }

  const vertexCount = vertices.length / 3;
  const triangleCount = indices.length / 3;
  const faceNormals = new Float32Array(triangleCount * 3);
  const vertexNormals = new Float32Array(vertexCount * 3);

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < vertexCount; i++) {
    const x = vertices[i * 3];
    const y = vertices[i * 3 + 1];
    const z = vertices[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new RangeError(`Mesh contains non-finite vertex coordinate at index ${i}.`);
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  let surfaceAreaMm2 = 0;
  let signedVolume6 = 0;

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      throw new RangeError(`Triangle ${t} references out-of-range vertex index.`);
    }

    const ax = vertices[i0 * 3];
    const ay = vertices[i0 * 3 + 1];
    const az = vertices[i0 * 3 + 2];
    const bx = vertices[i1 * 3];
    const by = vertices[i1 * 3 + 1];
    const bz = vertices[i1 * 3 + 2];
    const cx = vertices[i2 * 3];
    const cy = vertices[i2 * 3 + 1];
    const cz = vertices[i2 * 3 + 2];

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;

    // Cross product magnitude is 2 * triangle area; accumulate directly for area-weighted normals.
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const doubleArea = Math.hypot(nx, ny, nz);
    surfaceAreaMm2 += 0.5 * doubleArea;

    if (doubleArea > 1e-12) {
      faceNormals[t * 3] = nx / doubleArea;
      faceNormals[t * 3 + 1] = ny / doubleArea;
      faceNormals[t * 3 + 2] = nz / doubleArea;
      vertexNormals[i0 * 3] += nx;
      vertexNormals[i0 * 3 + 1] += ny;
      vertexNormals[i0 * 3 + 2] += nz;
      vertexNormals[i1 * 3] += nx;
      vertexNormals[i1 * 3 + 1] += ny;
      vertexNormals[i1 * 3 + 2] += nz;
      vertexNormals[i2 * 3] += nx;
      vertexNormals[i2 * 3 + 1] += ny;
      vertexNormals[i2 * 3 + 2] += nz;
    }

    // Signed tetrahedron volume * 6 = a · (b × c)
    signedVolume6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }

  for (let i = 0; i < vertexCount; i++) {
    const nx = vertexNormals[i * 3];
    const ny = vertexNormals[i * 3 + 1];
    const nz = vertexNormals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      vertexNormals[i * 3] = nx / len;
      vertexNormals[i * 3 + 1] = ny / len;
      vertexNormals[i * 3 + 2] = nz / len;
    } else {
      vertexNormals[i * 3] = 0;
      vertexNormals[i * 3 + 1] = 0;
      vertexNormals[i * 3 + 2] = 1;
    }
  }

  return {
    vertexCount,
    triangleCount,
    faceNormals,
    vertexNormals,
    surfaceAreaMm2,
    signedVolumeMm3: signedVolume6 / 6,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center: [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)],
      extent: [maxX - minX, maxY - minY, maxZ - minZ],
    },
  };
}

/**
 * Weld duplicate vertices from an unindexed triangle soup (e.g. STL) using quantized spatial keys.
 */
export function weldTriangleSoup(soupVertices, eps = 1e-4) {
  const totalVerts = Math.floor(soupVertices.length / 3);
  const triCount = Math.floor(totalVerts / 3);
  if (triCount === 0) {
    throw new RangeError('Mesh contains no triangles.');
  }
  const invEps = 1 / eps;
  const map = new Map();
  const welded = [];
  const indices = new Uint32Array(triCount * 3);

  let nextIdx = 0;
  for (let i = 0; i < triCount * 3; i++) {
    const x = soupVertices[i * 3];
    const y = soupVertices[i * 3 + 1];
    const z = soupVertices[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new RangeError('Mesh contains non-finite vertex coordinates.');
    }
    const key = `${Math.round(x * invEps)},${Math.round(y * invEps)},${Math.round(z * invEps)}`;
    let idx = map.get(key);
    if (idx === undefined) {
      if (nextIdx >= MAX_MESH_VERTICES) {
        throw new RangeError(`Mesh exceeds maximum vertex limit (${MAX_MESH_VERTICES}).`);
      }
      idx = nextIdx++;
      map.set(key, idx);
      welded.push(x, y, z);
    }
    indices[i] = idx;
  }

  return {
    vertices: new Float32Array(welded),
    indices,
  };
}

/**
 * Assemble a canonical mesh object from indexed vertices and triangle indices.
 */
export function buildMeshObject(vertices, indices, { format = 'mesh', vertexColors = null } = {}) {
  const stats = computeMeshStats(vertices, indices);
  return {
    vertices,
    indices,
    vertexNormals: stats.vertexNormals,
    faceNormals: stats.faceNormals,
    vertexColors,
    vertexCount: stats.vertexCount,
    triangleCount: stats.triangleCount,
    surfaceAreaMm2: stats.surfaceAreaMm2,
    signedVolumeMm3: stats.signedVolumeMm3,
    bounds: stats.bounds,
    format,
  };
}

function looksLikeAsciiStl(bytes) {
  const headLen = Math.min(bytes.byteLength, 512);
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, headLen));
  return /^\s*solid\b/i.test(head) && /\bfacet\s+normal\b/i.test(head);
}

/**
 * Parse binary or ASCII STL bytes into a welded indexed mesh.
 */
export function parseStl(input) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 15) {
    throw new RangeError('STL file is too small to contain valid geometry.');
  }
  if (bytes.byteLength > MAX_MESH_FILE_BYTES) {
    throw new RangeError(`STL file exceeds maximum supported size (${MAX_MESH_FILE_BYTES} bytes).`);
  }

  // Binary STL check takes precedence when size matches exactly or has small trailing padding
  // and does not look like an ASCII STL header.
  if (bytes.byteLength >= 84) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = dv.getUint32(80, true);
    const expectedLen = 84 + triCount * 50;
    const isExactBinary = triCount > 0 && expectedLen === bytes.byteLength;
    const isPaddedBinary =
      triCount > 0 &&
      expectedLen < bytes.byteLength &&
      bytes.byteLength - expectedLen <= 1024 &&
      !looksLikeAsciiStl(bytes);
    if (isExactBinary || isPaddedBinary) {
      if (triCount > MAX_MESH_TRIANGLES) {
        throw new RangeError(`STL triangle count (${triCount}) exceeds limit (${MAX_MESH_TRIANGLES}).`);
      }
      const soup = new Float32Array(triCount * 9);
      let off = 84;
      for (let t = 0; t < triCount; t++) {
        // Skip 12-byte stored normal; recompute exact geometric normals from vertices.
        off += 12;
        const base = t * 9;
        for (let k = 0; k < 9; k++) {
          soup[base + k] = dv.getFloat32(off, true);
          off += 4;
        }
        off += 2; // attribute byte count
      }
      const { vertices, indices } = weldTriangleSoup(soup);
      return buildMeshObject(vertices, indices, { format: 'stl-binary' });
    }
  }

  // ASCII STL fallback
  const text = new TextDecoder('utf-8').decode(bytes);
  if (!/^\s*solid\b/i.test(text) || !/\bfacet\s+normal\b/i.test(text)) {
    throw new Error('Unsupported or truncated STL file.');
  }
  const numPattern = '([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)';
  const vertexRe = new RegExp(`vertex\\s+${numPattern}\\s+${numPattern}\\s+${numPattern}`, 'g');
  const coords = [];
  let match;
  while ((match = vertexRe.exec(text)) !== null) {
    coords.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (coords.length > MAX_MESH_TRIANGLES * 9) {
      throw new RangeError(`ASCII STL exceeds maximum triangle limit (${MAX_MESH_TRIANGLES}).`);
    }
  }
  if (coords.length < 9 || coords.length % 9 !== 0) {
    throw new Error('ASCII STL contains incomplete facet vertex definitions.');
  }
  const { vertices, indices } = weldTriangleSoup(new Float32Array(coords));
  return buildMeshObject(vertices, indices, { format: 'stl-ascii' });
}

const PLY_TYPE_INFO = Object.freeze({
  char: { size: 1, isInt: true, read: (dv, o) => dv.getInt8(o) },
  int8: { size: 1, isInt: true, read: (dv, o) => dv.getInt8(o) },
  uchar: { size: 1, isInt: true, read: (dv, o) => dv.getUint8(o) },
  uint8: { size: 1, isInt: true, read: (dv, o) => dv.getUint8(o) },
  short: { size: 2, isInt: true, read: (dv, o, le) => dv.getInt16(o, le) },
  int16: { size: 2, isInt: true, read: (dv, o, le) => dv.getInt16(o, le) },
  ushort: { size: 2, isInt: true, read: (dv, o, le) => dv.getUint16(o, le) },
  uint16: { size: 2, isInt: true, read: (dv, o, le) => dv.getUint16(o, le) },
  int: { size: 4, isInt: true, read: (dv, o, le) => dv.getInt32(o, le) },
  int32: { size: 4, isInt: true, read: (dv, o, le) => dv.getInt32(o, le) },
  uint: { size: 4, isInt: true, read: (dv, o, le) => dv.getUint32(o, le) },
  uint32: { size: 4, isInt: true, read: (dv, o, le) => dv.getUint32(o, le) },
  float: { size: 4, isInt: false, read: (dv, o, le) => dv.getFloat32(o, le) },
  float32: { size: 4, isInt: false, read: (dv, o, le) => dv.getFloat32(o, le) },
  double: { size: 8, isInt: false, read: (dv, o, le) => dv.getFloat64(o, le) },
  float64: { size: 8, isInt: false, read: (dv, o, le) => dv.getFloat64(o, le) },
});

/**
 * Parse ASCII or binary (little/big endian) PLY bytes into an indexed mesh.
 * Strictly validates every header element count, list count, token availability,
 * integer vertex index, and cumulative triangle budget during expansion.
 */
export function parsePly(input) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 16) {
    throw new RangeError('PLY file is too small.');
  }
  if (bytes.byteLength > MAX_MESH_FILE_BYTES) {
    throw new RangeError(`PLY file exceeds maximum supported size (${MAX_MESH_FILE_BYTES} bytes).`);
  }

  // Locate `end_header\n` or `end_header\r\n` in the first 64 KB
  const probeLen = Math.min(bytes.byteLength, 65536);
  const probeText = new TextDecoder('latin1').decode(bytes.subarray(0, probeLen));
  const endMatch = /end_header\r?\n/.exec(probeText);
  if (!endMatch || !/^ply\r?\n/.test(probeText)) {
    throw new Error('Invalid PLY header (missing ply magic or end_header).');
  }
  const headerStr = probeText.slice(0, endMatch.index);
  const dataOffset = endMatch.index + endMatch[0].length;

  let format = null;
  const elements = [];
  let currentEl = null;

  for (const rawLine of headerStr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('comment') || line === 'ply') continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'format') {
      format = parts[1];
    } else if (parts[0] === 'element') {
      if (parts.length < 3) {
        throw new Error('Malformed PLY element declaration.');
      }
      const count = parseStrictNonNegativeInt(parts[2], `PLY element "${parts[1]}" count`);
      if (count > MAX_MESH_TRIANGLES) {
        throw new RangeError(`PLY element "${parts[1]}" count (${count}) exceeds limit.`);
      }
      currentEl = { name: parts[1], count, props: [] };
      elements.push(currentEl);
    } else if (parts[0] === 'property' && currentEl) {
      if (parts[1] === 'list') {
        if (parts.length < 5) throw new Error('Malformed PLY list property declaration.');
        currentEl.props.push({
          list: true,
          countType: parts[2],
          itemType: parts[3],
          name: parts[4],
        });
      } else {
        if (parts.length < 3) throw new Error('Malformed PLY scalar property declaration.');
        currentEl.props.push({
          list: false,
          type: parts[1],
          name: parts[2],
        });
      }
    }
  }

  if (!['ascii', 'binary_little_endian', 'binary_big_endian'].includes(format)) {
    throw new Error(`Unsupported PLY format "${format}".`);
  }

  const vertEl = elements.find((e) => e.name === 'vertex');
  const faceEl = elements.find((e) => e.name === 'face');
  if (!vertEl || !faceEl || vertEl.count <= 0 || faceEl.count <= 0) {
    throw new Error('PLY file must declare positive vertex and face counts.');
  }
  if (vertEl.count > MAX_MESH_VERTICES) {
    throw new RangeError(`PLY vertex count (${vertEl.count}) exceeds limit.`);
  }
  if (faceEl.count > MAX_MESH_TRIANGLES) {
    throw new RangeError(`PLY face count (${faceEl.count}) exceeds limit.`);
  }

  const vertices = new Float32Array(vertEl.count * 3);
  const hasRgb =
    vertEl.props.some((p) => p.name === 'red') &&
    vertEl.props.some((p) => p.name === 'green') &&
    vertEl.props.some((p) => p.name === 'blue');
  const vertexColors = hasRgb ? new Uint8Array(vertEl.count * 3) : null;
  const triList = [];
  let triangleTotal = 0;

  if (format === 'ascii') {
    const bodyText = new TextDecoder('utf-8').decode(bytes.subarray(dataOffset));
    const lines = bodyText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let lineIdx = 0;

    for (const el of elements) {
      if (el.name === 'vertex') {
        const ix = el.props.findIndex((p) => p.name === 'x');
        const iy = el.props.findIndex((p) => p.name === 'y');
        const iz = el.props.findIndex((p) => p.name === 'z');
        const ir = el.props.findIndex((p) => p.name === 'red');
        const ig = el.props.findIndex((p) => p.name === 'green');
        const ib = el.props.findIndex((p) => p.name === 'blue');
        if (ix < 0 || iy < 0 || iz < 0) {
          throw new Error('PLY vertex element is missing x/y/z coordinates.');
        }
        const minToks = Math.max(ix, iy, iz, vertexColors ? Math.max(ir, ig, ib) : 0) + 1;
        for (let i = 0; i < el.count; i++) {
          const line = lines[lineIdx++];
          if (!line) throw new RangeError('Unexpected EOF while reading ASCII PLY vertices.');
          const toks = line.trim().split(/\s+/);
          if (toks.length < minToks) {
            throw new RangeError(`Truncated ASCII PLY vertex line at index ${i}.`);
          }
          const vx = Number(toks[ix]);
          const vy = Number(toks[iy]);
          const vz = Number(toks[iz]);
          if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
            throw new RangeError(`Non-finite ASCII PLY vertex coordinate at index ${i}.`);
          }
          vertices[i * 3] = vx;
          vertices[i * 3 + 1] = vy;
          vertices[i * 3 + 2] = vz;
          if (vertexColors) {
            vertexColors[i * 3] = Math.max(0, Math.min(255, Math.round(Number(toks[ir]) || 0)));
            vertexColors[i * 3 + 1] = Math.max(0, Math.min(255, Math.round(Number(toks[ig]) || 0)));
            vertexColors[i * 3 + 2] = Math.max(0, Math.min(255, Math.round(Number(toks[ib]) || 0)));
          }
        }
      } else if (el.name === 'face') {
        for (let f = 0; f < el.count; f++) {
          const line = lines[lineIdx++];
          if (!line) throw new RangeError('Unexpected EOF while reading ASCII PLY faces.');
          const toks = line.trim().split(/\s+/);
          let cursor = 0;
          for (const prop of el.props) {
            if (prop.list) {
              if (cursor >= toks.length) {
                throw new RangeError(`Missing PLY list count on face ${f}.`);
              }
              const n = parseStrictNonNegativeInt(toks[cursor++], `PLY face ${f} list count`);
              if (cursor + n > toks.length) {
                throw new RangeError(`Truncated ASCII PLY list on face ${f} (expected ${n} items).`);
              }
              if (prop.name === 'vertex_indices' || prop.name === 'vertex_index') {
                if (n < 3) {
                  throw new RangeError(`PLY face ${f} has fewer than 3 vertices (${n}).`);
                }
                const addedTris = n - 2;
                if (triangleTotal + addedTris > MAX_MESH_TRIANGLES) {
                  throw new RangeError(`PLY mesh exceeds maximum triangle limit (${MAX_MESH_TRIANGLES}).`);
                }
                const poly = new Uint32Array(n);
                for (let k = 0; k < n; k++) {
                  const idx = parseStrictNonNegativeInt(toks[cursor++], `PLY face ${f} vertex index`);
                  if (idx >= vertEl.count) {
                    throw new RangeError(`PLY face ${f} vertex index ${idx} out of range (${vertEl.count}).`);
                  }
                  poly[k] = idx;
                }
                for (let k = 1; k + 1 < n; k++) {
                  triList.push(poly[0], poly[k], poly[k + 1]);
                }
                triangleTotal += addedTris;
              } else {
                cursor += n;
              }
            } else {
              if (cursor >= toks.length) {
                throw new RangeError(`Truncated ASCII PLY scalar on face ${f}.`);
              }
              cursor++;
            }
          }
        }
      } else {
        if (lineIdx + el.count > lines.length) {
          throw new RangeError(`Unexpected EOF while skipping ASCII PLY element "${el.name}".`);
        }
        lineIdx += el.count;
      }
    }
  } else {
    const le = format === 'binary_little_endian';
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = dataOffset;

    for (const el of elements) {
      for (let i = 0; i < el.count; i++) {
        let vx = 0;
        let vy = 0;
        let vz = 0;
        let cr = 0;
        let cg = 0;
        let cb = 0;
        for (const prop of el.props) {
          if (prop.list) {
            const cInfo = PLY_TYPE_INFO[prop.countType];
            const iInfo = PLY_TYPE_INFO[prop.itemType];
            if (!cInfo || !iInfo) throw new Error(`Unsupported PLY list type ${prop.countType}/${prop.itemType}.`);
            if (!cInfo.isInt) throw new RangeError(`PLY list count type "${prop.countType}" must be an integer type.`);
            if (off + cInfo.size > bytes.byteLength) throw new RangeError('Unexpected EOF in binary PLY.');
            const count = cInfo.read(dv, off, le);
            off += cInfo.size;
            if (!Number.isSafeInteger(count) || count < 0) {
              throw new RangeError(`Invalid binary PLY list count (${count}).`);
            }
            const listBytes = count * iInfo.size;
            if (!Number.isSafeInteger(listBytes) || off + listBytes > bytes.byteLength) {
              throw new RangeError('Unexpected EOF in binary PLY list.');
            }
            if (el.name === 'face' && (prop.name === 'vertex_indices' || prop.name === 'vertex_index')) {
              if (!iInfo.isInt) {
                throw new RangeError(`PLY vertex index type "${prop.itemType}" must be an integer type.`);
              }
              if (count < 3) {
                throw new RangeError(`Binary PLY face ${i} has fewer than 3 vertices (${count}).`);
              }
              const addedTris = count - 2;
              if (triangleTotal + addedTris > MAX_MESH_TRIANGLES) {
                throw new RangeError(`PLY mesh exceeds maximum triangle limit (${MAX_MESH_TRIANGLES}).`);
              }
              const poly = new Uint32Array(count);
              for (let k = 0; k < count; k++) {
                const idx = iInfo.read(dv, off, le);
                off += iInfo.size;
                if (!Number.isSafeInteger(idx) || idx < 0 || idx >= vertEl.count) {
                  throw new RangeError(`Binary PLY face ${i} vertex index ${idx} out of range (${vertEl.count}).`);
                }
                poly[k] = idx;
              }
              for (let k = 1; k + 1 < count; k++) {
                triList.push(poly[0], poly[k], poly[k + 1]);
              }
              triangleTotal += addedTris;
            } else {
              off += listBytes;
            }
          } else {
            const info = PLY_TYPE_INFO[prop.type];
            if (!info) throw new Error(`Unsupported PLY scalar type ${prop.type}.`);
            if (off + info.size > bytes.byteLength) throw new RangeError('Unexpected EOF in binary PLY scalar.');
            const val = info.read(dv, off, le);
            off += info.size;
            if (el.name === 'vertex') {
              if (prop.name === 'x') vx = val;
              else if (prop.name === 'y') vy = val;
              else if (prop.name === 'z') vz = val;
              else if (prop.name === 'red') cr = val;
              else if (prop.name === 'green') cg = val;
              else if (prop.name === 'blue') cb = val;
            }
          }
        }
        if (el.name === 'vertex') {
          vertices[i * 3] = vx;
          vertices[i * 3 + 1] = vy;
          vertices[i * 3 + 2] = vz;
          if (vertexColors) {
            vertexColors[i * 3] = cr;
            vertexColors[i * 3 + 1] = cg;
            vertexColors[i * 3 + 2] = cb;
          }
        }
      }
    }
  }

  if (triList.length < 3 || triangleTotal > MAX_MESH_TRIANGLES) {
    throw new RangeError('PLY mesh contains zero or excessive triangles.');
  }
  return buildMeshObject(vertices, new Uint32Array(triList), {
    format: `ply-${format}`,
    vertexColors,
  });
}

/**
 * Parse Wavefront OBJ bytes into an indexed triangle mesh.
 */
export function parseObj(input) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength === 0) {
    throw new RangeError('OBJ file is empty.');
  }
  if (bytes.byteLength > MAX_MESH_FILE_BYTES) {
    throw new RangeError(`OBJ file exceeds maximum supported size (${MAX_MESH_FILE_BYTES} bytes).`);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  const verts = [];
  const tris = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v') {
      if (parts.length < 4) continue;
      verts.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
      if (verts.length > MAX_MESH_VERTICES * 3) {
        throw new RangeError(`OBJ exceeds maximum vertex limit (${MAX_MESH_VERTICES}).`);
      }
    } else if (parts[0] === 'f') {
      const faceToks = parts.slice(1);
      if (faceToks.length < 3) continue;
      const vCount = verts.length / 3;
      const poly = [];
      for (const tok of faceToks) {
        const idxStr = tok.split('/')[0];
        if (!STRICT_INT_RE.test(idxStr)) {
          throw new RangeError(`Invalid OBJ vertex index "${tok}".`);
        }
        const rawIdx = Number(idxStr);
        if (!Number.isSafeInteger(rawIdx) || rawIdx === 0) {
          throw new RangeError(`Invalid OBJ vertex index "${tok}".`);
        }
        const idx = rawIdx > 0 ? rawIdx - 1 : vCount + rawIdx;
        if (idx < 0 || idx >= vCount) {
          throw new RangeError(`OBJ vertex index ${rawIdx} out of range (${vCount}).`);
        }
        poly.push(idx);
      }
      for (let k = 1; k + 1 < poly.length; k++) {
        tris.push(poly[0], poly[k], poly[k + 1]);
        if (tris.length > MAX_MESH_TRIANGLES * 3) {
          throw new RangeError(`OBJ exceeds maximum triangle limit (${MAX_MESH_TRIANGLES}).`);
        }
      }
    }
  }

  if (verts.length < 9 || tris.length < 3) {
    throw new Error('OBJ file contains no valid vertices or faces.');
  }
  return buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: 'obj' });
}

/**
 * Decode an STL, PLY, or OBJ mesh automatically from bytes and optional filename.
 */
export function decodeMeshBytes(input, filename = '') {
  const bytes = toUint8Array(input);
  if (bytes.byteLength === 0) {
    throw new RangeError('Mesh file is empty.');
  }
  const lower = String(filename || '').toLowerCase();
  const magic = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 16)));

  if (magic.startsWith('ply\n') || magic.startsWith('ply\r\n') || lower.endsWith('.ply')) {
    return parsePly(bytes);
  }
  if (lower.endsWith('.obj')) {
    return parseObj(bytes);
  }
  if (lower.endsWith('.stl')) {
    return parseStl(bytes);
  }
  // Sniff binary STL or ASCII STL or OBJ
  if (bytes.byteLength >= 84) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = dv.getUint32(80, true);
    const expectedLen = 84 + triCount * 50;
    if (triCount > 0 && expectedLen <= bytes.byteLength && bytes.byteLength - expectedLen <= 1024 && !looksLikeAsciiStl(bytes)) {
      return parseStl(bytes);
    }
  }
  if (/^\s*solid\b/i.test(magic)) {
    return parseStl(bytes);
  }
  const headText = new TextDecoder('utf-8').decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096)));
  if (/^v\s+[-+]?\d/m.test(headText) && /^f\s+[+-]?\d/m.test(headText)) {
    return parseObj(bytes);
  }
  throw new Error(`Unsupported dental surface mesh format "${filename || 'unknown'}". Expected STL, PLY, or OBJ.`);
}

/**
 * Encode an indexed mesh into standard binary STL bytes.
 */
export function encodeMeshToBinaryStl(mesh, headerText = 'NeuroDesk Dental Core STL') {
  const { vertices, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  const out = new Uint8Array(84 + triCount * 50);
  const enc = new TextEncoder().encode(headerText);
  out.set(enc.subarray(0, Math.min(enc.length, 80)), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(80, triCount, true);

  let off = 84;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const ax = vertices[i0];
    const ay = vertices[i0 + 1];
    const az = vertices[i0 + 2];
    const bx = vertices[i1];
    const by = vertices[i1 + 1];
    const bz = vertices[i1 + 2];
    const cx = vertices[i2];
    const cy = vertices[i2 + 1];
    const cz = vertices[i2 + 2];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const len = Math.hypot(nx, ny, nz) || 1;

    dv.setFloat32(off, nx / len, true);
    dv.setFloat32(off + 4, ny / len, true);
    dv.setFloat32(off + 8, nz / len, true);
    dv.setFloat32(off + 12, ax, true);
    dv.setFloat32(off + 16, ay, true);
    dv.setFloat32(off + 20, az, true);
    dv.setFloat32(off + 24, bx, true);
    dv.setFloat32(off + 28, by, true);
    dv.setFloat32(off + 32, bz, true);
    dv.setFloat32(off + 36, cx, true);
    dv.setFloat32(off + 40, cy, true);
    dv.setFloat32(off + 44, cz, true);
    dv.setUint16(off + 48, 0, true);
    off += 50;
  }
  return out;
}

/**
 * Encode an indexed mesh into ASCII PLY with optional per-vertex RGB colors and scalar values.
 */
export function encodeAsciiPly(mesh, { vertexColors = null, scalars = null, scalarName = 'distance_mm', comment = 'NeuroDesk Dental Core' } = {}) {
  const { vertices, indices, vertexCount, triangleCount } = mesh;
  const hasColors = Boolean(vertexColors && vertexColors.length >= vertexCount * 3);
  const hasScalars = Boolean(scalars && scalars.length >= vertexCount);

  const lines = [
    'ply',
    'format ascii 1.0',
    `comment ${comment}`,
    `element vertex ${vertexCount}`,
    'property float x',
    'property float y',
    'property float z',
  ];
  if (hasColors) {
    lines.push('property uchar red', 'property uchar green', 'property uchar blue');
  }
  if (hasScalars) {
    lines.push(`property float ${scalarName}`);
  }
  lines.push(
    `element face ${triangleCount}`,
    'property list uchar int vertex_indices',
    'end_header',
  );

  for (let i = 0; i < vertexCount; i++) {
    let row = `${vertices[i * 3].toFixed(4)} ${vertices[i * 3 + 1].toFixed(4)} ${vertices[i * 3 + 2].toFixed(4)}`;
    if (hasColors) {
      row += ` ${vertexColors[i * 3]} ${vertexColors[i * 3 + 1]} ${vertexColors[i * 3 + 2]}`;
    }
    if (hasScalars) {
      const val = Number(scalars[i]);
      row += ` ${Number.isFinite(val) ? val.toFixed(5) : '0.00000'}`;
    }
    lines.push(row);
  }
  for (let t = 0; t < triangleCount; t++) {
    lines.push(`3 ${indices[t * 3]} ${indices[t * 3 + 1]} ${indices[t * 3 + 2]}`);
  }
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}
