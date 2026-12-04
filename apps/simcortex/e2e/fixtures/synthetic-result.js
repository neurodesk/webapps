// Deterministic synthetic SimCortex result for viewer tests. NOT derived from MRI and
// NOT a model output: two concentric sphere pairs ("white" r = 7 mm inside "pial"
// r = 11 mm) per hemisphere, with an MNI152-like LAS grid, a rigid MNI152 → native
// transform and an oblique native acquisition. Every intensity edge in both T1w volumes
// lies exactly on a surface, so correctly placed contours trace the image edges.
//
// The browser receives the result through a substitute pipeline worker (installed by
// the test with page.route); the application's real packaging worker, result list and
// viewer then run unchanged.
import { writeNifti } from "../../src/compute/io/write.ts";

export const WHITE_RADIUS = 7;
export const PIAL_RADIUS = 11;
export const CENTERS = { lh: [-15, 3, 4], rh: [15, 3, 4] };

// MNI-like grid: 2 mm voxels, x axis flipped (LAS storage, as the FSL template).
export const MNI_DIMS = [40, 48, 40];
export const MNI_AFFINE = [-2, 0, 0, 39, 0, 2, 0, -47, 0, 0, 2, -39, 0, 0, 0, 1];

function rotation(axis, degrees) {
  const r = (degrees * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  if (axis === "x") return [[1, 0, 0], [0, c, -s], [0, s, c]];
  if (axis === "y") return [[c, 0, s], [0, 1, 0], [-s, 0, c]];
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}

function matmul3(a, b) {
  return a.map(row => [0, 1, 2].map(j => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
}

function rigid(rot, t) {
  return [...rot[0], t[0], ...rot[1], t[1], ...rot[2], t[2], 0, 0, 0, 1];
}

function invertRigid(m) {
  const r = [[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]];
  const rt = [0, 1, 2].map(i => [r[0][i], r[1][i], r[2][i]]);
  const t = [m[3], m[7], m[11]];
  const ti = [0, 1, 2].map(i => -(rt[i][0] * t[0] + rt[i][1] * t[1] + rt[i][2] * t[2]));
  return rigid(rt, ti);
}

export function apply(m, p) {
  return [0, 1, 2].map(i => m[4 * i] * p[0] + m[4 * i + 1] * p[1] + m[4 * i + 2] * p[2] + m[4 * i + 3]);
}

// Rigid surface transform (RAS mm), like xfm_mni_to_native.
export const MNI_TO_NATIVE = rigid(matmul3(rotation("z", 20), rotation("x", 10)), [5, -8, 12]);
export const NATIVE_TO_MNI = invertRigid(MNI_TO_NATIVE);

// Oblique native acquisition: 1.25 × 1.0 × 1.5 mm voxels rotated 15° about y.
export const NATIVE_DIMS = [56, 64, 48];
const NATIVE_ROT = rotation("y", 15);
const NATIVE_SPACING = [1.25, 1, 1.5];
const NATIVE_LINEAR = NATIVE_ROT.map(row => row.map((v, j) => v * NATIVE_SPACING[j]));
const nativeCentre = apply(MNI_TO_NATIVE, [0, 0, 0]);
const halfExtent = apply(rigid(NATIVE_LINEAR, [0, 0, 0]), NATIVE_DIMS.map(d => (d - 1) / 2));
export const NATIVE_AFFINE = rigid(NATIVE_LINEAR, nativeCentre.map((c, i) => c - halfExtent[i]));

/** Tissue class at an MNI point: 0 outside, 1 white (inside r = 7), 2 ribbon (7–11 mm). */
export function tissueAt(p) {
  for (const hemi of ["lh", "rh"]) {
    const c = CENTERS[hemi];
    const d = Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]);
    if (d < WHITE_RADIUS) return { hemi, tissue: 1 };
    if (d < PIAL_RADIUS) return { hemi, tissue: 2 };
  }
  return { hemi: null, tissue: 0 };
}

const INTENSITY = [20, 200, 100];

/** Ribbon probability in each hemisphere's ribbon (0 elsewhere): distinct, known values for threshold tests. */
export const RIBBON_P = { lh: 0.4, rh: 0.8 };

function volume(dims, affine, toMni, value, Type = Float32Array) {
  const [ni, nj, nk] = dims;
  const data = new Type(ni * nj * nk);
  for (let i = 0; i < ni; i++)
    for (let j = 0; j < nj; j++)
      for (let k = 0; k < nk; k++) data[(i * nj + j) * nk + k] = value(tissueAt(toMni(apply(affine, [i, j, k]))));
  return data;
}

/** Icosphere (subdivided icosahedron), outward-facing triangles. */
export function icosphere(center, radius, subdivisions = 3) {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  const unit = v => {
    const n = Math.hypot(...v);
    return v.map(x => x / n);
  };
  verts = verts.map(unit);
  for (let s = 0; s < subdivisions; s++) {
    const cache = new Map();
    const mid = (a, b) => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      if (!cache.has(key)) {
        cache.set(key, verts.length);
        verts.push(unit(verts[a].map((x, i) => (x + verts[b][i]) / 2)));
      }
      return cache.get(key);
    };
    faces = faces.flatMap(([a, b, c]) => {
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      return [[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]];
    });
  }
  return {
    verts: Float32Array.from(verts.flatMap(v => v.map((x, i) => center[i] + radius * x))),
    faces: Int32Array.from(faces.flat()),
  };
}

function transformMesh(mesh, m) {
  const verts = new Float32Array(mesh.verts.length);
  for (let i = 0; i < verts.length; i += 3) verts.set(apply(m, [mesh.verts[i], mesh.verts[i + 1], mesh.verts[i + 2]]), i);
  return { verts, faces: mesh.faces };
}

/** The PipelineResult the substitute worker posts, plus the native input NIfTI to upload. */
export function syntheticResult() {
  const identity = p => p;
  const mni = {
    lh_white: icosphere(CENTERS.lh, WHITE_RADIUS),
    lh_pial: icosphere(CENTERS.lh, PIAL_RADIUS),
    rh_white: icosphere(CENTERS.rh, WHITE_RADIUS),
    rh_pial: icosphere(CENTERS.rh, PIAL_RADIUS),
  };
  const native = Object.fromEntries(Object.entries(mni).map(([k, m]) => [k, transformMesh(m, MNI_TO_NATIVE)]));
  const seg = ({ hemi, tissue }) => (tissue === 0 ? 0 : (tissue === 1 ? 1 : 3) + (hemi === "rh" ? 1 : 0));
  const result = {
    mni: { dims: MNI_DIMS, affine: MNI_AFFINE },
    t1Mni: volume(MNI_DIMS, MNI_AFFINE, identity, ({ tissue }) => INTENSITY[tissue]),
    seg9: volume(MNI_DIMS, MNI_AFFINE, identity, seg, Uint8Array),
    ribbonProb: volume(MNI_DIMS, MNI_AFFINE, identity, ({ hemi, tissue }) => (tissue === 2 ? RIBBON_P[hemi] : 0)),
    surfaces: { mni, native },
    transforms: { mniToNative: Float64Array.from(MNI_TO_NATIVE), nativeToMni: Float64Array.from(NATIVE_TO_MNI) },
    surfaceKind: "deformed",
    initsurf: { wmLevel: 0.5, pialLevel: 0.5, status: "ok", collisions: {} },
    timings: {},
  };
  const nativeT1 = volume(NATIVE_DIMS, NATIVE_AFFINE, p => apply(NATIVE_TO_MNI, p), ({ tissue }) => INTENSITY[tissue]);
  const nifti = writeNifti(nativeT1, NATIVE_DIMS, NATIVE_AFFINE, "SYNTHETIC SimCortex viewer phantom", 1);
  return { result, nifti };
}

const encode = typed => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString("base64");

/**
 * Source of a module worker that answers a run request with `result`, reporting the
 * same lifecycle as the real pipeline worker (a CPU back end, every phase, one result).
 */
export function substitutePipelineWorker(result, { delayMs = 0, fail = null, expectedInput } = {}) {
  const arrays = [];
  const pack = value => {
    if (ArrayBuffer.isView(value)) {
      arrays.push({ type: value.constructor.name, data: encode(value) });
      return { $array: arrays.length - 1 };
    }
    if (Array.isArray(value)) return value.map(pack);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
    return value;
  };
  const packed = JSON.stringify(pack(result));
  return `
const arrays = ${JSON.stringify(arrays)}.map(({ type, data }) => {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  return new globalThis[type](bytes.buffer);
});
const unpack = v => v && typeof v === "object"
  ? ("$array" in v ? arrays[v.$array] : Array.isArray(v) ? v.map(unpack) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)])))
  : v;
self.onmessage = async ({ data }) => {
  if (data?.type !== "run") return;
  ${expectedInput ? `const expected = atob(${JSON.stringify(encode(expectedInput))});
  const actual = new Uint8Array(data.input);
  if (actual.length !== expected.length || actual.some((value, i) => value !== expected.charCodeAt(i))) {
    self.postMessage({ type: "error", code: "pipeline_failed", message: "Original input bytes did not reach the pipeline worker." });
    return;
  }` : ""}
  self.postMessage({ type: "backend", kind: "cpu", detail: "cpu (synthetic test worker)", fallbackReason: null, gpuFallback: null, cpuFallback: null,
    featureLevel: null, selfCheck: null, adapter: null, limits: null, cpuThreads: 1, crossOriginIsolated: true, selectionSeconds: 0 });
  for (const phase of ["prepare", "load", "preproc", "segmentation", "initsurf", "deform", "export"]) {
    self.postMessage({ type: "phase-start", phase });
    await new Promise(resolve => setTimeout(resolve, ${Number(delayMs)}));
    ${fail ? `if (phase === "segmentation") { self.postMessage({ type: "error", code: "pipeline_failed", message: ${JSON.stringify(fail)} }); return; }` : ""}
    self.postMessage({ type: "phase-end", phase, seconds: 0 });
  }
  self.postMessage({ type: "result", result: unpack(JSON.parse(${JSON.stringify(packed)})), backendDetail: "cpu (synthetic test worker)" });
};
`;
}
