// @vitest-environment node
/** Preprocessing ports vs ANTsPy 0.6.1 (synthetic images only). */
import { describe, expect, it } from "vitest";
import type { Dims3 } from "../geometry/volume";
import { haveGolden, loadCase } from "../../../test/golden";
import { dilateBall, erodeBall, fillHoles, getLargestComponent, getMask } from "./mask";
import { n4BiasFieldCorrection } from "./n4";

const countDiff = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
};

describe.skipIf(!haveGolden)("iMath morphology and get_mask", () => {
  it("ball structuring elements, erosion boundary, components, hole filling", async () => {
    const g = await loadCase("pre_morph");
    const delta = new Uint8Array(729);
    delta[4 * 81 + 4 * 9 + 4] = 1;
    expect(countDiff(dilateBall(delta, [9, 9, 9], 2), g.get("md2_delta").data)).toBe(0);
    expect(countDiff(dilateBall(delta, [9, 9, 9], 1), g.get("md1_delta").data)).toBe(0);
    expect(countDiff(erodeBall(new Uint8Array(504).fill(1), [7, 8, 9], 2), g.get("me2_block").data)).toBe(0);
    const b = g.get("blobs");
    const d = b.shape as Dims3;
    const m = b.data as Uint8Array;
    expect(countDiff(erodeBall(m, d, 2), g.get("blobs_me2").data)).toBe(0);
    expect(countDiff(dilateBall(m, d, 2), g.get("blobs_md2").data)).toBe(0);
    expect(countDiff(getLargestComponent(m, d), g.get("blobs_glc").data)).toBe(0);
    expect(countDiff(fillHoles(m, d), g.get("blobs_fill").data)).toBe(0);
  });

  it("get_mask on a biased head phantom", async () => {
    const g = await loadCase("pre_n4");
    const img = g.get("image");
    expect(countDiff(getMask(img.data as Float32Array, img.shape as Dims3), g.get("mask").data)).toBe(0);
  });
});

describe.skipIf(!haveGolden)("N4 bias-field correction", () => {
  it("matches ANTs N4 (shrink 4, 200 mm splines, 4×50 iterations) on the phantom", async () => {
    const g = await loadCase("pre_n4");
    const img = g.get("image");
    const sp = new Float64Array(g.f32("image:spacing").buffer, g.f32("image:spacing").byteOffset, 3);
    const r = n4BiasFieldCorrection(img.data as Float32Array, img.shape as Dims3, [sp[0]!, sp[1]!, sp[2]!], g.get("mask").data as Uint8Array);
    const want = g.f32("n4");
    const field = g.f32("field");
    let maxRel = 0, maxField = 0;
    const m = g.get("mask").data;
    for (let i = 0; i < want.length; i++) {
      if (m[i]) maxRel = Math.max(maxRel, Math.abs(r.corrected[i]! - want[i]!) / Math.max(1, Math.abs(want[i]!)));
      maxField = Math.max(maxField, Math.abs(r.bias[i]! - field[i]!));
    }
    if (process.env.SIMCORTEX_REPORT) console.info(`[n4] iterations ${r.iterations} max rel diff ${maxRel.toExponential(2)} max field diff ${maxField.toExponential(2)}`);
    expect(maxField).toBeLessThan(1e-3);
    expect(maxRel).toBeLessThan(1e-3);
  }, 120_000);
});
