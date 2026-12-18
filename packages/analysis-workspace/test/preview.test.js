import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { buildInputPreview, decodeNiftiPreview } from "../src/preview.js";

function makeNiftiFile(name, dims, data) {
  const bytes = writeNiftiVolume(
    {
      dims,
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    name
  );
  return new File([bytes], name, { type: "application/octet-stream" });
}

function make4DNiftiFile(name, [nx, ny, nz, nt], frameData) {
  const header = new ArrayBuffer(352 + nx * ny * nz * nt * 4);
  const dv = new DataView(header);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, 16, true); // FLOAT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setInt16(254, 1, true); // sform_code = 1 (identity sform matching makeNiftiFile)
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  const voxels = new Float32Array(header, 352);
  voxels.set(frameData);
  return new File([header], name, { type: "application/octet-stream" });
}

test("decodeNiftiPreview decodes 3D NIfTI, sanitizes NaN, and picks a non-empty slice", async () => {
  const dims = [4, 4, 5];
  const data = new Float32Array(4 * 4 * 5);
  // Populate only slice z = 3 (leaving other slices zero) and put a NaN at voxel 0
  data[0] = Number.NaN;
  for (let i = 0; i < 16; i++) data[3 * 16 + i] = 10 + i;
  const file = makeNiftiFile("bone.nii", dims, data);

  const prev = await decodeNiftiPreview(file);
  assert.equal(prev.kind, "slices");
  assert.deepEqual(prev.dims, dims);
  assert.equal(prev.frames, 1);
  assert.equal(prev.initial, 3);
  assert.equal(prev.data[0], 0);
  assert.equal(prev.labelPrefix, "Input: bone.nii");
});

test("buildInputPreview decodes 4D NIfTI as mean magnitude and overlays matching-grid mask", async () => {
  const [nx, ny, nz, nt] = [4, 4, 3, 2];
  const vox = nx * ny * nz;
  const frames = new Float32Array(vox * nt);
  // Frame 0 negative (-100), Frame 1 positive (+100) -> mean magnitude = 100 (does not cancel!)
  frames.fill(-100, 0, vox);
  frames.fill(100, vox, 2 * vox);
  const scanFile = make4DNiftiFile("ir_series.nii", [nx, ny, nz, nt], frames);

  const maskData = new Float32Array(vox);
  maskData[vox / 2] = 1;
  const maskFile = makeNiftiFile("roi_mask.nii", [nx, ny, nz], maskData);

  const opInputs = {
    image: { type: "neuro:volume", formats: ["nifti"] },
    mask: { type: "neuro:label-map", formats: ["nifti"] },
  };

  // Without mask: scalar 4D mean magnitude preview
  const alone = await buildInputPreview(opInputs, { image: [scanFile] });
  assert.equal(alone.kind, "slices");
  assert.equal(alone.labels, false);
  assert.equal(alone.frames, 2);
  assert.ok(Math.abs(alone.data[0] - 100) < 1e-4);
  assert.match(alone.labelPrefix, /4D, 2 frames/);

  // With matching-grid mask: subtle overlay on grayscale background
  const overlaid = await buildInputPreview(opInputs, { image: [scanFile], mask: [maskFile] });
  assert.equal(overlaid.kind, "slices");
  assert.equal(overlaid.labels, true);
  assert.equal(overlaid.overlayAlpha, 0.3);
  assert.ok(overlaid.background instanceof Uint8Array);
  assert.equal(overlaid.background.length, vox);
  assert.match(overlaid.labelPrefix, /roi_mask\.nii/);

  // Same dimensions but shifted affine must NOT overlay misaligned mask onto primary volume
  const shiftedBytes = writeNiftiVolume(
    {
      dims: [nx, ny, nz],
      affine: [
        [1, 0, 0, 10],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
      data: maskData,
    },
    "shifted_mask.nii"
  );
  const shiftedMask = new File([shiftedBytes], "shifted_mask.nii", { type: "application/octet-stream" });
  const unaligned = await buildInputPreview(opInputs, { image: [scanFile], mask: [shiftedMask] });
  assert.equal(unaligned.labels, false);
  assert.equal(unaligned.background, undefined);
});

test("buildInputPreview previews CSV tables and returns null for unsupported TIFF files", async () => {
  const csv = new File(["id,value\ns1,10\ns2,20\n"], "cohort.csv", { type: "text/csv" });
  const tbl = await buildInputPreview(
    { tables: { type: "neuro:table", formats: ["csv", "tsv"] } },
    { tables: [csv] }
  );
  assert.equal(tbl.kind, "table");
  assert.deepEqual(tbl.columns, ["id", "value"]);
  assert.equal(tbl.rows.length, 2);

  const tiff = new File([new Uint8Array([0x49, 0x49, 0x2a, 0x00])], "stack.tif", { type: "image/tiff" });
  const none = await buildInputPreview(
    { frames: { type: "neuro:label-map", formats: ["tiff"] } },
    { frames: [tiff] }
  );
  assert.equal(none, null);
});
