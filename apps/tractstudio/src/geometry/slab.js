// Exact parametric "Crop to slab" geometry clipping for 3D visualization.
//
// Clips streamline segments against two parallel planes `coord[axis] in [minVal, maxVal]`
// (centered on the current slice crosshair with half-thickness `thicknessMm / 2`).
// Produces a new display-only `{ vertices, offsets, dpv, dps, groups }` object while
// NEVER mutating source tractogram geometry, streamline IDs, selection, or exports.

/**
 * Clip a subset of streamlines to an axis-aligned slab `[centerMm - thicknessMm/2, centerMm + thicknessMm/2]`.
 *
 * @param {object} trx - `{ vertices, offsets, dpv, dps, groups }`
 * @param {{ axis: 0|1|2, centerMm: number, thicknessMm: number }} slab
 * @returns {{ vertices: Float32Array, offsets: Uint32Array, dpv: object, dps: object, groups: object, sourceStreamlineMap: Uint32Array }}
 */
export function cropTrxToSlab(trx, { axis = 2, centerMm = 0, thicknessMm = 10 }) {
  const half = Math.max(0.05, Number(thicknessMm) || 10) * 0.5;
  const lo = centerMm - half;
  const hi = centerMm + half;
  const { vertices, offsets, dpv = {}, dps = {}, groups = {} } = trx;
  const nStreamlines = offsets.length - 1;
  const dpvKeys = Object.keys(dpv);
  const dpsKeys = Object.keys(dps);

  // Build reverse map from original subset streamline index -> clipped piece indices for group remapping.
  const outVerts = [];
  const outOffsets = [0];
  const outDpv = {};
  for (const k of dpvKeys) outDpv[k] = [];
  const outDps = {};
  for (const k of dpsKeys) outDps[k] = [];
  const sourceStreamlineMap = [];
  const origToPieces = new Map();

  const pushPiece = (sIdx, pieceVerts, pieceDpv) => {
    if (pieceVerts.length < 6) return; // Need at least 2 vertices (6 floats)
    const pieceIdx = sourceStreamlineMap.length;
    sourceStreamlineMap.push(sIdx);
    let list = origToPieces.get(sIdx);
    if (!list) {
      list = [];
      origToPieces.set(sIdx, list);
    }
    list.push(pieceIdx);
    for (let i = 0; i < pieceVerts.length; i += 1) outVerts.push(pieceVerts[i]);
    for (const k of dpvKeys) {
      const arr = pieceDpv[k];
      for (let i = 0; i < arr.length; i += 1) outDpv[k].push(arr[i]);
    }
    for (const k of dpsKeys) outDps[k].push(dps[k][sIdx]);
    outOffsets.push(outVerts.length / 3);
  };

  for (let s = 0; s < nStreamlines; s += 1) {
    const start = offsets[s];
    const end = offsets[s + 1];
    if (end - start < 2) continue;

    let pieceVerts = [];
    let pieceDpv = {};
    for (const k of dpvKeys) pieceDpv[k] = [];

    const appendVertex = (x, y, z, vA, vB, t) => {
      // Avoid duplicating identical consecutive boundary vertices.
      const n = pieceVerts.length;
      if (
        n >= 3 &&
        Math.abs(pieceVerts[n - 3] - x) < 1e-6 &&
        Math.abs(pieceVerts[n - 2] - y) < 1e-6 &&
        Math.abs(pieceVerts[n - 1] - z) < 1e-6
      ) {
        return;
      }
      pieceVerts.push(x, y, z);
      for (const k of dpvKeys) {
        const va = dpv[k][vA];
        const vb = dpv[k][vB];
        pieceDpv[k].push(va + t * (vb - va));
      }
    };

    const flushPiece = () => {
      if (pieceVerts.length >= 6) pushPiece(s, pieceVerts, pieceDpv);
      pieceVerts = [];
      pieceDpv = {};
      for (const k of dpvKeys) pieceDpv[k] = [];
    };

    for (let v = start; v < end - 1; v += 1) {
      const a = v * 3;
      const b = a + 3;
      const ax = vertices[a], ay = vertices[a + 1], az = vertices[a + 2];
      const bx = vertices[b], by = vertices[b + 1], bz = vertices[b + 2];
      const c0 = axis === 0 ? ax : axis === 1 ? ay : az;
      const c1 = axis === 0 ? bx : axis === 1 ? by : bz;
      const dc = c1 - c0;

      // Parametric slab clipping: find [t0, t1] in [0, 1] where lo <= c0 + t * dc <= hi.
      let t0 = 0;
      let t1 = 1;
      if (Math.abs(dc) < 1e-12) {
        if (c0 < lo || c0 > hi) {
          flushPiece();
          continue;
        }
      } else {
        let enter = (lo - c0) / dc;
        let exit = (hi - c0) / dc;
        if (enter > exit) [enter, exit] = [exit, enter];
        if (enter > t0) t0 = enter;
        if (exit < t1) t1 = exit;
        if (t0 > t1) {
          flushPiece();
          continue;
        }
      }

      // If segment entered after t0 > 0, start a fresh piece at the entry intersection.
      if (t0 > 0 && pieceVerts.length > 0) flushPiece();

      appendVertex(ax + t0 * (bx - ax), ay + t0 * (by - ay), az + t0 * (bz - az), v, v + 1, t0);
      appendVertex(ax + t1 * (bx - ax), ay + t1 * (by - ay), az + t1 * (bz - az), v, v + 1, t1);

      // If segment exited before t1 < 1, close the piece at the exit intersection.
      if (t1 < 1) flushPiece();
    }
    flushPiece();
  }

  const typedDpv = {};
  for (const k of dpvKeys) typedDpv[k] = Float32Array.from(outDpv[k]);
  const typedDps = {};
  for (const k of dpsKeys) typedDps[k] = Float32Array.from(outDps[k]);

  const outGroups = {};
  for (const [gName, gIndices] of Object.entries(groups)) {
    const mapped = [];
    for (let i = 0; i < gIndices.length; i += 1) {
      const pieces = origToPieces.get(gIndices[i]);
      if (!pieces) continue;
      for (let j = 0; j < pieces.length; j += 1) mapped.push(pieces[j]);
    }
    outGroups[gName] = Uint32Array.from(mapped);
  }

  return {
    vertices: Float32Array.from(outVerts),
    offsets: Uint32Array.from(outOffsets),
    dpv: typedDpv,
    dps: typedDps,
    groups: outGroups,
    sourceStreamlineMap: Uint32Array.from(sourceStreamlineMap),
  };
}

/**
 * Return true if streamline `[start, end)` has any segment intersecting the slab
 * `[centerMm - thicknessMm/2, centerMm + thicknessMm/2]` along `axis`.
 */
export function streamlineIntersectsSlab(vertices, start, end, { axis = 2, centerMm = 0, thicknessMm = 10 }) {
  if (end - start < 2) return false;
  const half = Math.max(0.05, Number(thicknessMm) || 10) * 0.5;
  const lo = centerMm - half;
  const hi = centerMm + half;
  for (let v = start; v < end - 1; v += 1) {
    const c0 = vertices[v * 3 + axis];
    const c1 = vertices[(v + 1) * 3 + axis];
    const segMin = c0 < c1 ? c0 : c1;
    const segMax = c0 > c1 ? c0 : c1;
    if (segMax >= lo && segMin <= hi) return true;
  }
  return false;
}
