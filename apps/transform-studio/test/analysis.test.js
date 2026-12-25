import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

function shearedNii(values) {
  const affine = [
    [1, 0.25, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(values.length * 4);
  data.set(values);
  return [new File([writeNiftiVolume({ data, dims: [values.length, 2, 2], affine })], "sheared.nii")];
}

// Minimal MATLAB v4 binary header so the .mat sniffer recognises it as binary (not text FLIRT).
function binaryMatStub() {
  const buf = new ArrayBuffer(20);
  const view = new DataView(buf);
  view.setInt32(0, 10, true);
  view.setInt32(4, 1, true);
  view.setInt32(8, 1, true);
  view.setInt32(16, 4, true);
  return [new File([buf], "0GenericAffine.mat")];
}

test("Transform Studio · Apply transform", async () => {
  const affine = [new File(["1 0 0 1\n0 1 0 0\n0 0 1 0\n0 0 0 1"], "translation.txt")];
  const inputs = {
    moving: nii([5, 9, 10]),
    fixed: nii([0, 0, 0]),
    affine,
    points: [new File(["id,x,y,z\na,0,2,4"], "points.csv")],
  };
  const { tables, images } = await analyze(inputs, { interpolation: "nearest" });
  assert.deepEqual([...images.resampled.preview.data.slice(0, 3)], [0, 5, 9]);
  assert.deepEqual(tables.landmarks.rows, [["a", 1, 2, 4]]);
  await assert.rejects(
    analyze({ ...inputs, affine: [new File(["1 2 3"], "bad.txt")] }, { interpolation: "linear" }),
    /affine/
  );
});

test("n-reg-04: plain-text FLIRT .mat is refused with a readable explanation instead of a pointer", async () => {
  const flirt = [new File(["1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n"], "flirt.mat")];
  await assert.rejects(
    analyze({ moving: nii([1, 2, 3]), fixed: nii([0, 0, 0]), affine: flirt }, { interpolation: "linear" }),
    /FLIRT.*plain text|plain text.*FLIRT/i
  );
});

test("n-reg-05: sheared sform is refused on the ANTs .mat path with greedy's message", async () => {
  const sheared = shearedNii([1, 2, 3]);
  await assert.rejects(
    analyze({ moving: sheared, fixed: nii([0, 0, 0]), affine: binaryMatStub() }, { interpolation: "linear" }),
    /not orthonormal \(sheared\)/
  );
  // Control: JS RAS text-matrix reslicing still works on a sheared grid.
  const ras = [new File(["1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1"], "id.txt")];
  const res = await analyze({ moving: sheared, fixed: nii([0, 0, 0]), affine: ras }, { interpolation: "nearest" });
  assert.ok(res.images.resampled.bytes.byteLength > 348);
});

test("n-reg-09: a scalar 3D image in the ANTs warp or inverseWarp slot is refused", async () => {
  const t1 = nii([5, 9, 10]);
  await assert.rejects(
    analyze(
      { moving: t1, fixed: nii([0, 0, 0]), affine: binaryMatStub(), warp: t1 },
      { interpolation: "linear" }
    ),
    /not a 3D ANTs displacement field/
  );
});
