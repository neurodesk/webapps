// @vitest-environment node
/** Geometry core vs the reference Python stack (synthetic golden data, bit-exact where possible). */
import { describe, expect, it } from "vitest";
import { haveGolden, loadCase } from "../../../test/golden";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { isNonCritical } from "./simplePoint";
import { runInitSurf, separateHemispheres } from "./initsurf";
import { marchingCubesClassic } from "./mc";
import { applyAffine, laplacianSmooth, repairOrientation } from "./mesh";
import { topologyCorrect } from "./tca";
import { binaryDilation, computeSdf, edt, gaussianFilterF32, labelComponents, type Dims3 } from "./volume";

// The Nighres LUT inside the read-only reference repository (never copied or shipped).
const LUT_PATH = process.env.SIMCORTEX_TEST_LUT;

const dimsOf = (s: number[]) => s as Dims3;

function countDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

function maxAbs(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

describe.skipIf(!haveGolden)("volume primitives vs SciPy / scikit-image", () => {
  it("binary dilation (18, 26, iterations)", async () => {
    const g = await loadCase("geo_morph");
    const m = g.get("mask");
    const d = dimsOf(m.shape);
    const mask = m.data as Uint8Array;
    expect(countDiff(binaryDilation(mask, d, 18), g.get("dil18").data)).toBe(0);
    expect(countDiff(binaryDilation(mask, d, 26), g.get("dil26").data)).toBe(0);
    expect(countDiff(binaryDilation(mask, d, 18, 2), g.get("dil18x2").data)).toBe(0);
  });

  it("connected components in raster order (18, 26)", async () => {
    const g = await loadCase("geo_morph");
    const m = g.get("mask");
    const r18 = labelComponents(m.data as Uint8Array, dimsOf(m.shape), 18);
    expect(r18.count).toBe(g.params.n18);
    expect(countDiff(r18.labels, g.get("label18").data)).toBe(0);
    const r26 = labelComponents(m.data as Uint8Array, dimsOf(m.shape), 26);
    expect(r26.count).toBe(g.params.n26);
    expect(countDiff(r26.labels, g.get("label26").data)).toBe(0);
  });

  it("exact EDT inside and outside", async () => {
    const g = await loadCase("geo_morph");
    const m = g.get("mask");
    const mask = m.data as Uint8Array;
    const d = dimsOf(m.shape);
    expect(countDiff(Float32Array.from(edt(mask, d)), g.get("edt_in").data)).toBe(0);
    expect(countDiff(Float32Array.from(edt(mask.map((v) => 1 - v), d)), g.get("edt_out").data)).toBe(0);
  });

  it("gaussian filter (σ 0.5 and 1.3) is bit-exact", async () => {
    const g = await loadCase("geo_sdf");
    const x = g.get("gauss_in");
    const d = dimsOf(x.shape);
    const a = gaussianFilterF32(x.data as Float32Array, d, 0.5);
    expect(maxAbs(a, g.get("gauss_out").data)).toBe(0);
    const b = gaussianFilterF32(x.data as Float32Array, d, 1.3);
    expect(maxAbs(b, g.get("gauss2_out").data)).toBe(0);
  });

  it("compute_sdf (largest component and all components)", async () => {
    const g = await loadCase("geo_sdf");
    const m = g.get("mask");
    const d = dimsOf(m.shape);
    expect(maxAbs(computeSdf(m.data as Uint8Array, d, 0.5, true), g.get("sdf").data)).toBe(0);
    expect(maxAbs(computeSdf(m.data as Uint8Array, d, 0.5, false), g.get("sdf_all").data)).toBe(0);
  });
});

describe.skipIf(!haveGolden)("topology correction vs the Numba reference", () => {
  it("fills to a bit-identical level set (and after a level shift)", async () => {
    const g = await loadCase("geo_tca");
    const x = g.get("sdf");
    const d = dimsOf(x.shape);
    const topo = topologyCorrect(x.data as Float32Array, d, 16);
    expect(countDiff(topo, g.get("topo").data)).toBe(0);
    const shifted = Float32Array.from(topo, (v) => v + Math.fround(0.7));
    expect(countDiff(topologyCorrect(shifted, d, 16), g.get("topo_shift").data)).toBe(0);
  });
});

describe.skipIf(!LUT_PATH || !existsSync(LUT_PATH))("simple-point test vs Nighres critical186LUT", () => {
  it("agrees on every one of the 2^26 configurations", () => {
    const lut = gunzipSync(readFileSync(LUT_PATH!));
    expect(lut.length).toBe(1 << 26);
    let bad = 0;
    for (let k = 0; k < 1 << 26; k++) if (isNonCritical(k) !== (lut[k] !== 0)) bad++;
    expect(bad).toBe(0);
  }, 120_000);
});

describe.skipIf(!haveGolden)("marching cubes (lorensen) vs scikit-image", () => {
  it("identical vertices and faces at three levels", async () => {
    const g = await loadCase("geo_mc");
    const v = g.get("vol");
    const neg = Float32Array.from(v.data as Float32Array, (x) => -x);
    const levels = g.params.levels as number[];
    for (let i = 0; i < levels.length; i++) {
      const m = marchingCubesClassic(neg, dimsOf(v.shape), -levels[i]!);
      const wv = g.f32(`verts${i}`);
      const wf = g.get(`faces${i}`).data;
      expect(m.verts.length).toBe(wv.length);
      expect(countDiff(Float32Array.from(m.verts), wv)).toBe(0);
      expect(countDiff(m.faces, wf)).toBe(0);
    }
  });
});

const f64 = (a: Float32Array) => new Float64Array(a.buffer, a.byteOffset, a.length / 2);

describe.skipIf(!haveGolden)("mesh pipeline and InitSurf vs the reference", () => {
  it("mesh_from_topo_sdf at a fixed level (MC, smoothing, affine, orientation)", async () => {
    const g = await loadCase("initsurf_small");
    const topo = g.get("lh_topo");
    const A = f64(g.f32("affine64"));
    const m0 = marchingCubesClassic(Float32Array.from(topo.data as Float32Array, (v) => -v), dimsOf(topo.shape), 0.2);
    const m = repairOrientation({ verts: applyAffine(laplacianSmooth(m0).verts, A), faces: m0.faces }).mesh;
    const wv = f64(g.f32("mesh_l_m02_v"));
    expect(m.verts.length).toBe(wv.length);
    expect(maxAbs(m.verts, wv)).toBeLessThan(1e-5);
    expect(countDiff(m.faces, g.get("mesh_l_m02_f").data)).toBe(0);
  });

  it("full InitSurf on the small phantom: levels, meshes, ribbon", async () => {
    const g = await loadCase("initsurf_small");
    const seg = g.get("seg");
    const A = f64(g.f32("affine64"));
    const d = dimsOf(seg.shape);
    expect(countDiff(separateHemispheres(seg.data as Uint8Array, d, 1), g.get("seg_clean").data)).toBe(0);
    const r = runInitSurf(seg.data as Uint8Array, d, A);
    expect(r.wmLevel).toBe(g.params.wm_level);
    expect(r.pialLevel.l).toBe(g.params.pial_l);
    const c = g.params.collisions as Record<string, boolean>;
    expect(r.collisions).toEqual({ wmLR: c.wm_lr, pialLWm: c.pial_l_wm, pialRWm: c.pial_r_wm, pialLR: c.pial_lr });
    for (const [k, m] of [["white_l", r.white.l], ["white_r", r.white.r], ["pial_l", r.pial.l], ["pial_r", r.pial.r]] as const) {
      const wv = f64(g.f32(`${k}_v`));
      expect(m.verts.length, k).toBe(wv.length);
      expect(maxAbs(m.verts, wv), k).toBeLessThan(1e-5);
      expect(countDiff(m.faces, g.get(`${k}_f`).data), k).toBe(0);
    }
    const rp = g.f32("ribbon_prob");
    const diff = maxAbs(r.ribbonProb, rp);
    expect(diff).toBeLessThan(1e-6);
  }, 120_000);
});
