import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

function shearedNii(values, { withQform = false } = {}) {
  const affine = [
    [1, 0.25, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(values.length * 4);
  data.set(values);
  const bytes = new Uint8Array(writeNiftiVolume({ data, dims: [values.length, 2, 2], affine }));
  const view = new DataView(bytes.buffer);
  view.setInt16(252, withQform ? 1 : 0, true);
  return [new File([bytes], "sheared.nii")];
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

test("plain-text FLIRT .mat is refused with a readable explanation instead of a pointer", async () => {
  const flirt = [new File(["1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n"], "flirt.mat")];
  await assert.rejects(
    analyze({ moving: nii([1, 2, 3]), fixed: nii([0, 0, 0]), affine: flirt }, { interpolation: "linear" }),
    /FLIRT.*plain text|plain text.*FLIRT/i
  );
});

test("sheared sform is refused on the ANTs .mat path with accurate qform wording", async () => {
  const shearedNoQform = shearedNii([1, 2, 3], { withQform: false });
  await assert.rejects(
    analyze({ moving: shearedNoQform, fixed: nii([0, 0, 0]), affine: binaryMatStub() }, { interpolation: "linear" }),
    /not orthonormal \(sheared\) and there is no qform/
  );

  // When a qform is present, the error must not falsely claim there is no qform.
  const shearedWithQform = shearedNii([1, 2, 3], { withQform: true });
  await assert.rejects(
    analyze({ moving: shearedWithQform, fixed: nii([0, 0, 0]), affine: binaryMatStub() }, { interpolation: "linear" }),
    (err) => /not orthonormal \(sheared\)/.test(err.message) && !/there is no qform/.test(err.message)
  );

  // Control: JS RAS text-matrix reslicing still works on a sheared grid.
  const ras = [new File(["1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1"], "id.txt")];
  const res = await analyze({ moving: shearedNoQform, fixed: nii([0, 0, 0]), affine: ras }, { interpolation: "nearest" });
  assert.ok(res.images.resampled.bytes.byteLength > 348);
});

test("a scalar 3D image in the ANTs warp or inverseWarp slot is refused", async () => {
  const t1 = nii([5, 9, 10]);
  await assert.rejects(
    analyze(
      { moving: t1, fixed: nii([0, 0, 0]), affine: binaryMatStub(), warp: t1 },
      { interpolation: "linear" }
    ),
    /not a 3D ANTs displacement field/
  );
});
