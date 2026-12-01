// @vitest-environment node
/** Volume readers vs nibabel (data, affine) and ANTs/ITK (physical geometry). Synthetic files only. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GOLDEN_DIR, haveGolden, loadCase } from "../../../test/golden";
import { readVolume } from "./volume";

const f64 = (a: Float32Array) => new Float64Array(a.buffer, a.byteOffset, a.length / 2);
const maxAbs = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!));
  return m;
};

describe.skipIf(!haveGolden)("volume readers", () => {
  it("NIfTI-1/2 and MGZ: data, nibabel affine and ITK geometry", async () => {
    const g = await loadCase("pre_io");
    for (const name of g.params.files as string[]) {
      const key = name.replace(/\./g, "_");
      const v = await readVolume(readFileSync(join(GOLDEN_DIR, "pre_io", name)));
      expect(maxAbs(v.data, g.f32(`${key}:data`)), name).toBeLessThan(1e-4);
      expect(maxAbs(v.affine, f64(g.f32(`${key}:affine`))), name).toBeLessThan(1e-5);
      if (!g.has(`${key}:origin`)) continue;
      expect(maxAbs(v.itk.origin, f64(g.f32(`${key}:origin`))), `${name} origin`).toBeLessThan(1e-4);
      expect(maxAbs(v.itk.spacing, f64(g.f32(`${key}:spacing`))), `${name} spacing`).toBeLessThan(1e-5);
      expect(maxAbs(v.itk.direction, f64(g.f32(`${key}:direction`))), `${name} direction`).toBeLessThan(1e-5);
    }
  });

  it("rejects sheared orientations, as ITK does", async () => {
    await expect(readVolume(readFileSync(join(GOLDEN_DIR, "pre_io", "sheared.nii")))).rejects.toThrow(/sheared/);
  });
});
