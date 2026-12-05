// @vitest-environment node
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { NVImage } from "@niivue/niivue";
import { expect, it } from "vitest";
import { writeNifti } from "../compute/io/write";
import { rasVoxelAt, storageLabelAt } from "./sampling";
import { remapHiddenLabels } from "./seg9";

async function image(data: Uint8Array | Float32Array, dims: [number, number, number], affine: number[]) {
  const bytes = writeNifti(data, dims, Float64Array.from(affine));
  return NVImage.loadFromFile({ file: new File([new Uint8Array(bytes)], "test.nii") });
}

it("reproduces the public LAS readout failure with the exact header geometry and asymmetric labels", async () => {
  const labels = new Uint8Array(182 * 218 * 182);
  // C-order inputs to writeNifti. The independently inspected raw fixture
  // stores the correct label at (96,105,63) and the mirrored label at (85,105,63).
  labels[(96 * 218 + 105) * 182 + 63] = 1;
  labels[(85 * 218 + 105) * 182 + 63] = 2;
  const seg = await image(labels, [182, 218, 182], [-1, 0, 0, 90, 0, 1, 0, -126, 0, 0, 1, -72, 0, 0, 0, 1]);
  const point = [-5.6, -21.2, -9];
  expect(seg.permRAS).toEqual([-1, 2, 3]);
  expect(rasVoxelAt(seg, point)).toEqual([85, 105, 63]);
  expect(seg.img![2518783]).toBe(2);
  expect(seg.img![2518794]).toBe(1);
  const original = seg.img!.slice();
  remapHiddenLabels(original, new Set([1]), seg.img!);
  expect(seg.getValue(85, 105, 63)).toBe(0);
  expect(storageLabelAt(seg, original, point)).toBe(1);
  expect(storageLabelAt(seg, original, [5, -21, -9])).toBe(2);
});

it("samples permuted unequal axes by physical position and rejects out-of-bounds coordinates", async () => {
  // World x = 10 + 2k, y = 20 − 3i, z = 30 + 4j.
  const data = Float32Array.from({ length: 60 }, (_, i) => i + 100);
  const img = await image(data, [3, 4, 5], [0, 0, 2, 10, -3, 0, 0, 20, 0, 4, 0, 30, 0, 0, 0, 1]);
  expect(img.dimsRAS?.slice(1, 4)).toEqual([5, 3, 4]);
  const point = [18, 17, 42];
  const vox = rasVoxelAt(img, point)!;
  expect(vox).toEqual([4, 1, 3]);
  expect(img.getValue(...vox)).toBe(139);
  expect(storageLabelAt(img, img.img!, point)).toBe(139);
  for (const outside of [[19.1, 17, 42], [18, 22, 42], [18, 17, 44], [NaN, 0, 0]]) {
    expect(rasVoxelAt(img, outside)).toBeNull();
    expect(storageLabelAt(img, img.img!, outside)).toBeNull();
  }
});


const fixtureDir = process.env.SIMCORTEX_PUBLIC_REPLAY_DIR;
it.skipIf(!fixtureDir)("samples the released public LAS segmentation and T1w at the audited landmark", async () => {
  const load = (suffix: string) => {
    const bytes = gunzipSync(readFileSync(`${fixtureDir}/sub-anon_ses-01_space-MNI152_${suffix}.nii.gz`));
    return NVImage.loadFromFile({ file: new File([Uint8Array.from(bytes)], "public.nii") });
  };
  const seg = await load("desc-seg9_dseg");
  const t1 = await load("desc-preproc_T1w");
  const point = [-5.6, -21.2, -9];
  expect(seg.img![2518783]).toBe(2);
  expect(seg.img![2518794]).toBe(1);
  expect(storageLabelAt(seg, seg.img!, point)).toBe(1);
  expect(t1.getValue(...rasVoxelAt(t1, point)!)).toBeCloseTo(193.60289, 4);
});
