// Bilateral hemisphere assembly and splitting matching upstream SamSrf's `samsrf_bilat_srf.m`,
// `samsrf_bilat_label.m`, and `samsrf_hemi_srfs.m` (commit 41ed1e96): LH vertices first, then RH
// vertices with triangle indices offset by `nvertLh` and standard display x-shifts by mesh role.
import { compareRunNames, hemisphereOf } from './inputs.js';

/**
 * Horizontal separation shifts (mm) applied by SamSrf's `samsrf_bilat_srf.m` when concatenating
 * separate LH and RH display surfaces: LH shifts by `-shift`, RH shifts by `+shift`.
 * Native `white` / `mesh` coordinates are kept unshifted.
 */
export const BILATERAL_X_SHIFTS = Object.freeze({
  pial: 3,
  inflated: 50,
  sphere: 105,
  white: 0,
  mesh: 0,
});

/**
 * Strips the hemisphere token from a filename so corresponding LH and RH files can be paired
 * cleanly (e.g. `lh_uBars1.gii` and `rh_uBars1.gii` -> `uBars1.gii`,
 * `sub-01_hemi-L_bold.func.gii` and `sub-01_hemi-R_bold.func.gii` -> `sub-01_hemi-*_bold.func.gii`).
 */
export function hemisphereStem(path) {
  const base = String(path ?? '').split(/[\\/]/).pop();
  if (/^(lh|rh|bi)(?=[._-])/i.test(base)) {
    return base.replace(/^(lh|rh|bi)/i, '*').toLowerCase();
  }
  if (/(^|[._-])(hemi-[lr]|lhemi|rhemi|left|right|lh|rh|bi)(?=[._-]|$)/i.test(base)) {
    return base.replace(/(^|[._-])(hemi-[lr]|lhemi|rhemi|left|right|lh|rh|bi)(?=[._-]|$)/i, '$1*').toLowerCase();
  }
  return base.toLowerCase();
}

function runName(item) {
  return typeof item === 'string' ? item : item.name;
}

function sortRuns(list) {
  return [...(list ?? [])].sort((a, b) => compareRunNames({ name: runName(a) }, { name: runName(b) }));
}

/**
 * Validates and pairs separate LH and RH functional run lists (equal length, matching stems in
 * MATLAB lexical order). Returns `{ lh, rh }` sorted consistently.
 */
export function pairHemisphereRuns(lhRuns, rhRuns) {
  const lh = sortRuns(lhRuns);
  const rh = sortRuns(rhRuns);
  if (!lh.length || !rh.length) {
    throw new Error('Bilateral runs require matching left (lh) and right (rh) run files.');
  }
  if (lh.length !== rh.length) {
    throw new Error(`Bilateral runs have ${lh.length} lh file${lh.length === 1 ? '' : 's'} and ${rh.length} rh file${rh.length === 1 ? '' : 's'}; provide matching pairs.`);
  }
  for (let i = 0; i < lh.length; i += 1) {
    const lName = runName(lh[i]);
    const rName = runName(rh[i]);
    if (hemisphereOf(lName) !== 'lh' || hemisphereOf(rName) !== 'rh') {
      throw new Error(`Cannot pair ${lName} with ${rName} as bilateral runs.`);
    }
    if (hemisphereStem(lName) !== hemisphereStem(rName)) {
      throw new Error(`Bilateral runs do not match: ${lName} and ${rName} differ beyond hemisphere.`);
    }
  }
  return { lh, rh };
}

/**
 * Concatenates LH and RH triangle meshes into one bilateral display mesh (LH first, RH face
 * indices offset by `nvertLh`), applying `BILATERAL_X_SHIFTS[role]` once to separate components.
 */
export function combineMeshes(lh, rh, role = 'mesh') {
  if (!lh?.vertices?.length || !rh?.vertices?.length) {
    throw new Error('Both left and right hemisphere surfaces must contain vertices.');
  }
  if (lh.vertices.length % 3 !== 0 || rh.vertices.length % 3 !== 0) {
    throw new Error('Surface vertex arrays must be interleaved x, y, z triples.');
  }
  if (!lh?.faces?.length || !rh?.faces?.length) {
    throw new Error('Both left and right hemisphere surfaces must contain faces.');
  }
  const nvertLh = lh.vertices.length / 3;
  const nvertRh = rh.vertices.length / 3;
  const shift = BILATERAL_X_SHIFTS[role] ?? 0;

  const vertices = new Float32Array((nvertLh + nvertRh) * 3);
  for (let i = 0; i < lh.vertices.length; i += 3) {
    vertices[i] = lh.vertices[i] - shift;
    vertices[i + 1] = lh.vertices[i + 1];
    vertices[i + 2] = lh.vertices[i + 2];
  }
  const rhOffset = nvertLh * 3;
  for (let i = 0; i < rh.vertices.length; i += 3) {
    vertices[rhOffset + i] = rh.vertices[i] + shift;
    vertices[rhOffset + i + 1] = rh.vertices[i + 1];
    vertices[rhOffset + i + 2] = rh.vertices[i + 2];
  }

  const faces = new Uint32Array(lh.faces.length + rh.faces.length);
  faces.set(lh.faces, 0);
  const fOff = lh.faces.length;
  for (let i = 0; i < rh.faces.length; i += 1) {
    faces[fOff + i] = rh.faces[i] + nvertLh;
  }

  return {
    vertices,
    faces,
    nvertLh,
    nvertRh,
    vertexCount: nvertLh + nvertRh,
  };
}

/**
 * Concatenates per-vertex scalar arrays (e.g. curvature) LH then RH, validating each side's
 * vertex count before concatenation so mismatched pairs fail with an actionable error.
 */
export function combineScalars(lh, rh, { expectedLh = null, expectedRh = null, label = 'Scalar data' } = {}) {
  if (!lh || !rh) throw new Error(`${label} requires both left and right hemisphere arrays.`);
  if (expectedLh !== null && lh.length !== expectedLh) {
    throw new Error(`${label} (lh) has ${lh.length} vertices, expected ${expectedLh}.`);
  }
  if (expectedRh !== null && rh.length !== expectedRh) {
    throw new Error(`${label} (rh) has ${rh.length} vertices, expected ${expectedRh}.`);
  }
  const Ctor = lh instanceof Float64Array || rh instanceof Float64Array ? Float64Array : Float32Array;
  const out = new Ctor(lh.length + rh.length);
  out.set(lh, 0);
  out.set(rh, lh.length);
  return out;
}

/**
 * Combines LH and RH 0-based ROI vertex lists into global bilateral indices (LH first, RH offset
 * by `nvertLh`), deduplicated and sorted ascending. Validates bounds against `nvertLh`/`nvertRh`.
 */
export function combineLabels(lhVertices, rhVertices, nvertLh, nvertRh = null) {
  if (!Number.isInteger(nvertLh) || nvertLh < 1) {
    throw new Error('combineLabels requires a positive integer nvertLh.');
  }
  const combined = new Set();
  for (const v of lhVertices ?? []) {
    if (!Number.isInteger(v) || v < 0 || v >= nvertLh) {
      throw new Error(`Left hemisphere ROI vertex ${v} is outside [0, ${nvertLh - 1}].`);
    }
    combined.add(v);
  }
  for (const v of rhVertices ?? []) {
    if (!Number.isInteger(v) || v < 0 || (nvertRh !== null && v >= nvertRh)) {
      throw new Error(`Right hemisphere ROI vertex ${v} is out of range.`);
    }
    combined.add(v + nvertLh);
  }
  return Uint32Array.from([...combined].sort((a, b) => a - b));
}

/**
 * Combines separately preprocessed LH and RH `RunAccumulator` results into one bilateral dataset
 * (LH vertices `[0, nvertLh)`, RH vertices `[nvertLh, nvertLh + nvertRh)`), matching SamSrf's
 * `samsrf_bilat_srf` ordering so `prf`/`rc` fit identically to separate hemisphere runs.
 */
export function combinePreprocessed(lhData, rhData) {
  if (lhData.volumes !== rhData.volumes) {
    throw new Error(`Bilateral runs disagree on volume count: lh has ${lhData.volumes}, rh has ${rhData.volumes}.`);
  }
  if (lhData.arithmeticReference !== rhData.arithmeticReference) {
    throw new Error(`Bilateral runs disagree on arithmeticReference (${lhData.arithmeticReference} vs ${rhData.arithmeticReference}).`);
  }
  const nvertLh = lhData.totalVertices;
  const nvertRh = rhData.totalVertices;
  const totalVertices = nvertLh + nvertRh;
  const lhKept = lhData.kept ?? Uint32Array.from({ length: nvertLh }, (_, i) => i);
  const rhKept = rhData.kept ?? Uint32Array.from({ length: nvertRh }, (_, i) => i);
  const kept = new Uint32Array(lhKept.length + rhKept.length);
  kept.set(lhKept, 0);
  for (let i = 0; i < rhKept.length; i += 1) kept[lhKept.length + i] = rhKept[i] + nvertLh;

  const data = new Float64Array(lhData.data.length + rhData.data.length);
  data.set(lhData.data, 0);
  data.set(rhData.data, lhData.data.length);

  let noiseCeiling = null;
  if (lhData.noiseCeiling && rhData.noiseCeiling) {
    noiseCeiling = new Float64Array(lhData.noiseCeiling.length + rhData.noiseCeiling.length);
    noiseCeiling.set(lhData.noiseCeiling, 0);
    noiseCeiling.set(rhData.noiseCeiling, lhData.noiseCeiling.length);
  }

  return {
    kept,
    totalVertices,
    nvertLh,
    nvertRh,
    runs: lhData.runs,
    volumes: lhData.volumes,
    vertices: kept.length,
    data,
    noiseCeiling,
    globalSignal: null,
    arithmeticReference: lhData.arithmeticReference,
  };
}

/**
 * Splits row-major bilateral maps `{ values, vertices, data }` into `{ lh, rh }` map tables at
 * `nvertLh`, matching SamSrf's `samsrf_hemi_srfs.m` before exporting `lh_` and `rh_` GIfTIs.
 */
export function splitMaps({ values, vertices, data }, nvertLh) {
  if (!Number.isInteger(nvertLh) || nvertLh < 1 || nvertLh >= vertices) {
    throw new Error(`Invalid bilateral split nvertLh=${nvertLh} for ${vertices} total vertices.`);
  }
  const nvertRh = vertices - nvertLh;
  const rows = values.length;
  const lhData = new Float64Array(rows * nvertLh);
  const rhData = new Float64Array(rows * nvertRh);
  for (let r = 0; r < rows; r += 1) {
    const base = r * vertices;
    lhData.set(data.subarray(base, base + nvertLh), r * nvertLh);
    rhData.set(data.subarray(base + nvertLh, base + vertices), r * nvertRh);
  }
  return {
    lh: { values: [...values], vertices: nvertLh, data: lhData },
    rh: { values: [...values], vertices: nvertRh, data: rhData },
  };
}

/**
 * Detects `nvertLh` from a pre-combined bilateral mesh whose triangles form exactly two
 * connected components occupying contiguous index ranges `[0, k)` and `[k, vertexCount)` with
 * every vertex referenced by a face. Returns `null` if the mesh has one component, three or more
 * components, unused vertices, or interleaved hemisphere indices.
 */
export function nvertLhFromFaces(faces, vertexCount) {
  if (!faces?.length || !Number.isInteger(vertexCount) || vertexCount < 2 || faces.length % 3 !== 0) {
    return null;
  }
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i += 1) parent[i] = i;
  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    let cur = x;
    while (parent[cur] !== root) {
      const next = parent[cur];
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const unite = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const used = new Uint8Array(vertexCount);
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i];
    const b = faces[i + 1];
    const c = faces[i + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) return null;
    used[a] = 1;
    used[b] = 1;
    used[c] = 1;
    unite(a, b);
    unite(b, c);
  }
  const components = new Map();
  for (let v = 0; v < vertexCount; v += 1) {
    if (!used[v]) return null;
    const root = find(v);
    const info = components.get(root);
    if (!info) {
      components.set(root, { min: v, max: v, count: 1 });
    } else {
      info.max = v;
      info.count += 1;
    }
  }
  if (components.size !== 2) return null;
  const [first, second] = [...components.values()].sort((a, b) => a.min - b.min);
  if (first.min !== 0 || first.max + 1 !== second.min || second.max !== vertexCount - 1) return null;
  if (first.count !== second.min || second.count !== vertexCount - second.min) return null;
  return second.min;
}
