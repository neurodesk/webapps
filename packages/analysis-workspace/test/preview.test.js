import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { writeLabelTiff, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { buildInputPreview, decodeNiftiPreview, decodeTiffPreview, hasPreviewableInput } from "../src/preview.js";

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

test("decodeNiftiPreview picks first non-empty frame without averaging for 4D integer label maps", async () => {
  const [nx, ny, nz, nt] = [4, 4, 6, 3];
  const vox = nx * ny * nz;
  const frames = new Float32Array(vox * nt);
  // Frame 0 is all zero; Frame 1 has labels 1 and 2 on slice z = 4; Frame 2 has label 3 on slice z = 1
  frames[vox + 4 * 16 + 2] = 1;
  frames[vox + 4 * 16 + 5] = 2;
  frames[2 * vox + 1 * 16 + 0] = 3;
  const file = make4DNiftiFile("tumor_4d_mask.nii", [nx, ny, nz, nt], frames);

  const prev = await decodeNiftiPreview(file, { labels: true });
  assert.equal(prev.kind, "slices");
  assert.equal(prev.labels, true);
  assert.equal(prev.frames, 3);
  assert.equal(prev.initial, 4);
  assert.equal(prev.data[4 * 16 + 2], 1);
  assert.equal(prev.data[4 * 16 + 5], 2);
  assert.equal(prev.data[1 * 16 + 0], 0);
  assert.equal(prev.labelPrefix, "Input: tumor_4d_mask.nii (4D, frame 2/3)");
});

test("buildInputPreview decodes 4D NIfTI as mean magnitude and overlays matching-grid mask", async () => {
  const [nx, ny, nz, nt] = [4, 4, 5, 2];
  const vox = nx * ny * nz;
  const frames = new Float32Array(vox * nt);
  // Frame 0 negative (-100), Frame 1 positive (+100) -> mean magnitude = 100 (does not cancel!)
  frames.fill(-100, 0, vox);
  frames.fill(100, vox, 2 * vox);
  const scanFile = make4DNiftiFile("ir_series.nii", [nx, ny, nz, nt], frames);

  // Put sparse mask only on slice z = 4 (away from primary mid-slice z = 2)
  const maskData = new Float32Array(vox);
  maskData[4 * 16 + 3] = 1;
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
  assert.equal(alone.initial, 2);
  assert.ok(Math.abs(alone.data[0] - 100) < 1e-4);
  assert.match(alone.labelPrefix, /4D, 2 frames/);

  // With matching-grid sparse mask: jumps to mask slice z = 4 so overlay is immediately visible
  const overlaid = await buildInputPreview(opInputs, { image: [scanFile], mask: [maskFile] });
  assert.equal(overlaid.kind, "slices");
  assert.equal(overlaid.labels, true);
  assert.equal(overlaid.overlayAlpha, 0.3);
  assert.equal(overlaid.initial, 4);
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

test("decodeTiffPreview and buildInputPreview decode single-page, multi-page, RGB, and multi-file TIFF stacks", async () => {
  // 1. Multi-page 3D grayscale TIFF stack with signal concentrated on plane 3 of 5
  const stackData = new Float32Array(4 * 4 * 5);
  for (let i = 0; i < 16; i++) stackData[3 * 16 + i] = 20 + i * 5;
  const stackFile = new File([writeTiffStack({ width: 4, height: 4, data: stackData })], "fluo_stack.tif", {
    type: "image/tiff",
  });
  const stackPreview = await buildInputPreview(
    { image: { type: "neuro:image", formats: ["tiff"] } },
    { image: [stackFile] }
  );
  assert.equal(stackPreview.kind, "slices");
  assert.deepEqual(stackPreview.dims, [4, 4, 5]);
  assert.equal(stackPreview.frames, 5);
  assert.equal(stackPreview.labels, false);
  assert.equal(stackPreview.initial, 3);
  assert.equal(stackPreview.labelPrefix, "Input: fluo_stack.tif (5 planes)");
  assert.ok(stackPreview.displayMax > stackPreview.displayMin);

  // 2. Single-page 2D RGB TIFF decoded via rgb: 'mean'
  const rgbData = new Uint8Array([30, 60, 90, 120, 150, 180, 0, 0, 0, 60, 60, 60]);
  const rgbFile = new File([writeTiffStack({ width: 2, height: 2, data: rgbData, rgb: true })], "rgb.tiff", {
    type: "image/tiff",
  });
  const rgbPreview = await decodeTiffPreview([rgbFile]);
  assert.deepEqual(rgbPreview.dims, [2, 2, 1]);
  assert.equal(rgbPreview.data[0], 60);
  assert.equal(rgbPreview.data[1], 150);
  assert.equal(rgbPreview.labelPrefix, "Input: rgb.tiff");

  // 3. Multi-file label TIFF sequence (cell-tracker style), passed out of numeric order
  const f1 = new File([writeLabelTiff([0, 0, 0, 0], 2, 2)], "frame_1.tif", { type: "image/tiff" });
  const f2 = new File([writeLabelTiff([0, 1, 2, 0], 2, 2)], "frame_2.tif", { type: "image/tiff" });
  const f10 = new File([writeLabelTiff([3, 0, 0, 4], 2, 2)], "frame_10.tif", { type: "image/tiff" });
  const cache = new WeakMap();
  const trackOp = { frames: { type: "neuro:label-map", formats: ["tiff"] } };

  const twoFrames = await buildInputPreview(trackOp, { frames: [f2, f1] }, cache);
  assert.deepEqual(twoFrames.dims, [2, 2, 2]);
  assert.equal(twoFrames.labels, true);
  assert.equal(twoFrames.initial, 1); // frame_1 is blank, jumps to first non-empty frame_2
  assert.equal(twoFrames.labelPrefix, "Input: frame_1.tif … (2 frames)");

  // Adding a third frame with the same cache must NOT return the cached 2-frame stack
  const threeFrames = await buildInputPreview(trackOp, { frames: [f10, f2, f1] }, cache);
  assert.deepEqual(threeFrames.dims, [2, 2, 3]);
  assert.equal(threeFrames.frames, 3);
  assert.equal(threeFrames.data[2 * 4 + 0], 3);
  assert.equal(threeFrames.data[2 * 4 + 3], 4);
  assert.equal(threeFrames.labelPrefix, "Input: frame_1.tif … (3 frames)");
});

test("buildInputPreview previews CSV tables, handles corrupt TIFF gracefully, and reports previewable inputs", async () => {
  const csv = new File(["id,value\ns1,10\ns2,20\n"], "cohort.csv", { type: "text/csv" });
  const tableInputs = { tables: { type: "neuro:table", formats: ["csv", "tsv"] } };
  assert.equal(hasPreviewableInput(tableInputs, { tables: [csv] }), true);
  const tbl = await buildInputPreview(tableInputs, { tables: [csv] });
  assert.equal(tbl.kind, "table");
  assert.deepEqual(tbl.columns, ["id", "value"]);
  assert.equal(tbl.rows.length, 2);

  const quotedCsv = new File(['"a\nx";b\n"1;2";3\n'], "quoted.csv", { type: "text/csv" });
  const quotedTbl = await buildInputPreview(tableInputs, { tables: [quotedCsv] });
  assert.equal(quotedTbl.kind, "table");
  assert.deepEqual(quotedTbl.columns, ["a\nx", "b"]);
  assert.deepEqual(quotedTbl.rows, [["1;2", "3"]]);

  // Tables larger than the 256 KB preview slice omit any fake total and drop a cut-off trailing line.
  const manyLines = ["id,val"];
  for (let i = 0; i < 40000; i++) manyLines.push(`s${i},${i}`);
  const hugeCsv = new File([manyLines.join("\n")], "huge.csv", { type: "text/csv" });
  const hugeTbl = await buildInputPreview(tableInputs, { tables: [hugeCsv] });
  assert.equal(hugeTbl.rows.length, 50);
  assert.equal(hugeTbl.note, "Showing the first 50 rows; the table is larger than the preview limit.");

  const widePad = "x".repeat(100000);
  const wideCsv = new File(
    [["id,payload", `r1,${widePad}`, `r2,${widePad}`, `r3,${widePad}`].join("\n")],
    "wide.csv",
    { type: "text/csv" }
  );
  const wideTbl = await buildInputPreview(tableInputs, { tables: [wideCsv] });
  assert.deepEqual(
    wideTbl.rows.map((r) => r[0]),
    ["r1", "r2"]
  );
  assert.equal(wideTbl.note, "Showing the first 2 rows; the table is larger than the preview limit.");

  const corruptTiff = new File([new Uint8Array([0x49, 0x49, 0x2a, 0x00])], "broken.tif", { type: "image/tiff" });
  const none = await buildInputPreview(
    { frames: { type: "neuro:label-map", formats: ["tiff"] } },
    { frames: [corruptTiff] }
  );
  assert.equal(none, null);

  const binary = new File([new Uint8Array([1, 2, 3, 4])], "transform.mat", { type: "application/octet-stream" });
  assert.equal(
    hasPreviewableInput({ xform: { type: "neuro:transform", formats: ["mat"] } }, { xform: [binary] }),
    false
  );
});
