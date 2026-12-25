// Merge coincident vertices in triangle-soup formats such as STL.
//
// STL stores three standalone coordinates per triangle with no vertex index
// table, so every triangle loads as an isolated island and shortest-path
// borders cannot cross from one face to the next. Welding bit-identical
// float32 coordinates restores the shared-vertex topology without touching
// indexed formats whose vertex numbering overlays and labels depend on.
//
// Uses an open-addressed typed-array hash table (zero string allocations) so
// large multi-million-triangle STL meshes weld in a fraction of a second.

function nextPowerOfTwo(n) {
  let size = 16;
  while (size < n) size *= 2;
  return size;
}

function hashTriple(bx, by, bz) {
  let h = (Math.imul(bx, 0x9e3779b1) ^ Math.imul(by, 0x85ebca77) ^ Math.imul(bz, 0xc2b2ae3d)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return h;
}

function rehashTable(uniqueBits, uniqueCount, newSize) {
  const table = new Int32Array(newSize);
  const mask = newSize - 1;
  for (let idx = 0; idx < uniqueCount; idx++) {
    const base = idx * 3;
    let slot = hashTriple(uniqueBits[base], uniqueBits[base + 1], uniqueBits[base + 2]) & mask;
    while (table[slot] !== 0) {
      slot = (slot + 1) & mask;
    }
    table[slot] = idx + 1;
  }
  return table;
}

/**
 * Deduplicate vertices with identical float32 (x, y, z) coordinates and remap
 * triangles to the welded vertex indices. Degenerate triangles whose corners
 * collapse onto the same vertex are dropped.
 *
 * @param {Float32Array} positions 3*V interleaved xyz coordinates
 * @param {Uint32Array} triangles 3*F vertex indices
 * @returns {{positions: Float32Array, triangles: Uint32Array, originalVertexCount: number, vertexCount: number}}
 */
export function weldVertices(positions, triangles) {
  if (!positions || positions.length % 3 !== 0) {
    throw new Error('positions must be a Float32Array of length 3*V');
  }
  if (!triangles || triangles.length % 3 !== 0) {
    throw new Error('triangles must be a Uint32Array of length 3*F');
  }

  const originalVertexCount = positions.length / 3;
  const f32 = positions instanceof Float32Array ? positions : Float32Array.from(positions);
  const bits = new Int32Array(f32.buffer, f32.byteOffset, f32.length);
  const remap = new Uint32Array(originalVertexCount);
  const uniquePositions = new Float32Array(f32.length);
  const uniqueBits = new Int32Array(uniquePositions.buffer, uniquePositions.byteOffset, uniquePositions.length);

  // Typical closed triangle meshes share each vertex across ~6 faces, so
  // starting at ~originalVertexCount/2 keeps memory tight and rehashes rarely.
  let tableSize = nextPowerOfTwo(Math.max(16, Math.ceil(originalVertexCount / 2)));
  let table = new Int32Array(tableSize);
  let mask = tableSize - 1;
  let uniqueCount = 0;

  for (let v = 0; v < originalVertexCount; v++) {
    const base = v * 3;
    // Normalise -0.0 (0x80000000) to +0.0 (0x00000000) so signed zeros weld.
    const bx = bits[base] === -2147483648 ? 0 : bits[base];
    const by = bits[base + 1] === -2147483648 ? 0 : bits[base + 1];
    const bz = bits[base + 2] === -2147483648 ? 0 : bits[base + 2];

    let slot = hashTriple(bx, by, bz) & mask;
    let target = -1;
    while (true) {
      const entry = table[slot];
      if (entry === 0) break;
      const idx = entry - 1;
      const uBase = idx * 3;
      if (uniqueBits[uBase] === bx && uniqueBits[uBase + 1] === by && uniqueBits[uBase + 2] === bz) {
        target = idx;
        break;
      }
      slot = (slot + 1) & mask;
    }

    if (target === -1) {
      if ((uniqueCount + 1) * 2 >= tableSize) {
        tableSize *= 2;
        mask = tableSize - 1;
        table = rehashTable(uniqueBits, uniqueCount, tableSize);
        slot = hashTriple(bx, by, bz) & mask;
        while (table[slot] !== 0) {
          slot = (slot + 1) & mask;
        }
      }
      target = uniqueCount++;
      const outBase = target * 3;
      uniqueBits[outBase] = bx;
      uniqueBits[outBase + 1] = by;
      uniqueBits[outBase + 2] = bz;
      table[slot] = target + 1;
    }
    remap[v] = target;
  }

  const faceCount = triangles.length / 3;
  const remapped = new Uint32Array(triangles.length);
  let outFaces = 0;
  for (let f = 0; f < faceCount; f++) {
    const a = remap[triangles[3 * f]];
    const b = remap[triangles[3 * f + 1]];
    const c = remap[triangles[3 * f + 2]];
    if (a === b || b === c || a === c) continue;
    remapped[3 * outFaces] = a;
    remapped[3 * outFaces + 1] = b;
    remapped[3 * outFaces + 2] = c;
    outFaces++;
  }

  return {
    positions: uniquePositions.slice(0, uniqueCount * 3),
    triangles: remapped.slice(0, outFaces * 3),
    originalVertexCount,
    vertexCount: uniqueCount
  };
}
