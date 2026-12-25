// Merge coincident vertices in triangle-soup formats such as STL.
//
// STL stores three standalone coordinates per triangle with no vertex index
// table, so every triangle loads as an isolated island and shortest-path
// borders cannot cross from one face to the next. Welding bit-identical
// float32 coordinates restores the shared-vertex topology without touching
// indexed formats whose vertex numbering overlays and labels depend on.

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
  const seen = new Map();
  let uniqueCount = 0;

  for (let v = 0; v < originalVertexCount; v++) {
    const base = v * 3;
    // Normalise -0.0 (0x80000000) to +0.0 (0x00000000) so signed zeros weld.
    const bx = bits[base] === -2147483648 ? 0 : bits[base];
    const by = bits[base + 1] === -2147483648 ? 0 : bits[base + 1];
    const bz = bits[base + 2] === -2147483648 ? 0 : bits[base + 2];
    const key = `${bx},${by},${bz}`;
    let target = seen.get(key);
    if (target === undefined) {
      target = uniqueCount++;
      seen.set(key, target);
      const outBase = target * 3;
      uniquePositions[outBase] = f32[base] === 0 ? 0 : f32[base];
      uniquePositions[outBase + 1] = f32[base + 1] === 0 ? 0 : f32[base + 1];
      uniquePositions[outBase + 2] = f32[base + 2] === 0 ? 0 : f32[base + 2];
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
