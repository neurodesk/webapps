import test from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { readNiftiGrid3d, sameNiftiGrid3d } from "../src/grid-match.js";

const AFFINE_A = [
  [2, 0, 0, 10],
  [0, 2, 0, -5],
  [0, 0, 3, 0],
  [0, 0, 0, 1],
];

const AFFINE_B = [
  [2, 0, 0, 12],
  [0, 2, 0, -5],
  [0, 0, 3, 0],
  [0, 0, 0, 1],
];

function makeFile(name, dims, affine) {
  const n = dims[0] * dims[1] * dims[2];
  const bytes = writeNiftiVolume({ dims, affine, data: new Float32Array(n) }, name);
  return new File([bytes], name);
}

test("sameNiftiGrid3d keeps companions on identical grids and rejects different grids or non-NIfTI bytes", async () => {
  const gA1 = await readNiftiGrid3d(makeFile("a1.nii", [4, 4, 2], AFFINE_A));
  const gA2 = await readNiftiGrid3d(makeFile("a2.nii", [4, 4, 2], AFFINE_A));
  const gDimDiff = await readNiftiGrid3d(makeFile("b.nii", [4, 4, 3], AFFINE_A));
  const gAffDiff = await readNiftiGrid3d(makeFile("c.nii", [4, 4, 2], AFFINE_B));
  const gDummy = await readNiftiGrid3d(new File([new Uint8Array(352)], "dummy.nii"));

  assert.equal(sameNiftiGrid3d(gA1, gA2), true);
  assert.equal(sameNiftiGrid3d(gA1, gDimDiff), false);
  assert.equal(sameNiftiGrid3d(gA1, gAffDiff), false);
  assert.equal(gDummy, null);
  assert.equal(sameNiftiGrid3d(gA1, gDummy), false);
  assert.equal(sameNiftiGrid3d(gDummy, gDummy), false);
});
