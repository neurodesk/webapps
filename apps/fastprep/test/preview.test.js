import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "fflate";
import {
  decodeNiftiPreview,
  formatDimensions,
  MAX_PREVIEW_BYTES,
  renderOrthogonalMosaic,
  selectPreviewScan,
  summarizeBidsDataset,
} from "../src/preview.js";

function buildNiftiFixture({
  dims = [12, 10, 8],
  ndim,
  frames = 1,
  pixDims = [1, 1, 2],
  datatype = 16,
  bitpix = 32,
  voxOffset = 352,
  sizeofHdr = 348,
  magic = "n+1\0",
  sform = null,
  gzip = false,
  fill,
} = {}) {
  const [nx, ny, nz] = dims;
  const count = Math.max(0, nx) * Math.max(0, ny) * Math.max(1, nz) * Math.max(1, frames);
  const bytes = new Uint8Array(Math.max(352, voxOffset) + count * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, sizeofHdr, true);
  view.setInt16(40, ndim ?? (frames > 1 ? 4 : 3), true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bitpix, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixDims[0], true);
  view.setFloat32(84, pixDims[1], true);
  view.setFloat32(88, pixDims[2], true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  if (sform) {
    view.setInt16(254, 1, true);
    for (let col = 0; col < 4; col += 1) {
      view.setFloat32(280 + col * 4, sform[0][col], true);
      view.setFloat32(296 + col * 4, sform[1][col], true);
      view.setFloat32(312 + col * 4, sform[2][col], true);
    }
  }
  if (magic !== null) {
    bytes.set(new TextEncoder().encode(magic), 344);
  }
  if (count > 0 && voxOffset >= 348 && voxOffset + count * 4 <= bytes.byteLength) {
    let idx = 0;
    for (let t = 0; t < frames; t += 1) {
      for (let z = 0; z < nz; z += 1) {
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const val = fill ? fill(x, y, z, t) : (t === 0 ? x + y * 2 + z * 3 : 9999);
            view.setFloat32(voxOffset + idx * 4, val, true);
            idx += 1;
          }
        }
      }
    }
  }
  return gzip ? gzipSync(bytes) : bytes;
}

function sumMosaicBox(mosaic, panelIndex, panelSize, gap, xStart, xEnd, yStart, yEnd) {
  const xOffset = panelIndex * (panelSize + gap);
  let total = 0;
  for (let y = yStart; y < yEnd; y += 1) {
    for (let x = xStart; x < xEnd; x += 1) {
      total += mosaic.rgba[(y * mosaic.width + xOffset + x) * 4];
    }
  }
  return total;
}

test("summarizeBidsDataset inventories modalities and selectPreviewScan prioritizes T1w over BOLD", () => {
  const dataset = [
    ["dataset_description.json", new File(["{}"], "dataset_description.json")],
    ["sub-01/fmap/sub-01_dir-AP_epi.nii.gz", new File(["f"], "sub-01_dir-AP_epi.nii.gz")],
    ["sub-01/func/sub-01_task-motor_bold.nii.gz", new File(["bolddata"], "sub-01_task-motor_bold.nii.gz")],
    ["sub-01/func/sub-01_task-motor_events.tsv", new File(["onset\tduration\n"], "sub-01_task-motor_events.tsv")],
    ["sub-01/anat/sub-01_T1w.nii.gz", new File(["t1w"], "sub-01_T1w.nii.gz")],
  ];
  const summary = summarizeBidsDataset(dataset);
  assert.deepEqual(summary.subjects, ["sub-01"]);
  assert.equal(summary.totalFiles, 5);
  assert.equal(summary.ancillaryCount, 2);
  assert.deepEqual(summary.scans.map((scan) => scan.modality), ["anat", "func", "fmap"]);
  assert.equal(selectPreviewScan(summary.scans).name, "sub-01_T1w.nii.gz");

  const boldOnly = summary.scans.filter((scan) => scan.modality !== "anat");
  assert.equal(selectPreviewScan(boldOnly).name, "sub-01_task-motor_bold.nii.gz");
  assert.equal(selectPreviewScan([]), null);
});

test("multi-subject datasets and derivatives/ paths never override the processed subject preview", () => {
  const dataset = [
    ["dataset_description.json", new File(["{}"], "dataset_description.json")],
    ["sub-01/func/sub-01_task-rest_bold.nii.gz", new File(["bold1"], "sub-01_task-rest_bold.nii.gz")],
    ["sub-02/anat/sub-02_T1w.nii.gz", new File(["t1w2"], "sub-02_T1w.nii.gz")],
    ["derivatives/fmriprep/sub-01/anat/sub-01_desc-preproc_T1w.nii.gz", new File(["deriv1"], "sub-01_desc-preproc_T1w.nii.gz")],
    ["derivatives/fastprep/sub-03/anat/sub-03_T1w.nii.gz", new File(["deriv3"], "sub-03_T1w.nii.gz")],
  ];

  // Unfiltered summary excludes derivatives/ from both subjects and scans.
  const all = summarizeBidsDataset(dataset);
  assert.deepEqual(all.subjects, ["sub-01", "sub-02"]);
  assert.deepEqual(all.scans.map((s) => s.path), [
    "sub-02/anat/sub-02_T1w.nii.gz",
    "sub-01/func/sub-01_task-rest_bold.nii.gz",
  ]);
  // Filtering preview selection to sub-01 selects sub-01 BOLD, NOT sub-02 T1w.
  assert.equal(selectPreviewScan(all, { subject: "sub-01" }).name, "sub-01_task-rest_bold.nii.gz");
  assert.equal(selectPreviewScan(all.scans, { subject: "01" }).name, "sub-01_task-rest_bold.nii.gz");
  assert.equal(selectPreviewScan(all, { subject: "sub-99" }), null);

  // Subject-scoped summary restricts inventory rows to sub-01 while reporting all loaded raw subjects.
  const scoped = summarizeBidsDataset(dataset, { subject: "sub-01" });
  assert.equal(scoped.subject, "sub-01");
  assert.deepEqual(scoped.subjects, ["sub-01", "sub-02"]);
  assert.deepEqual(scoped.scans.map((s) => s.path), ["sub-01/func/sub-01_task-rest_bold.nii.gz"]);
  assert.equal(selectPreviewScan(scoped).name, "sub-01_task-rest_bold.nii.gz");

  // Direct calls to selectPreviewScan also exclude derivative paths.
  const withDirectDerivative = [
    { path: "derivatives/fmriprep/sub-01/anat/sub-01_T1w.nii.gz", name: "sub-01_T1w.nii.gz", subject: "sub-01", modality: "anat", suffix: "T1w" },
    ...scoped.scans,
  ];
  assert.equal(selectPreviewScan(withDirectDerivative, { subject: "sub-01" }).name, "sub-01_task-rest_bold.nii.gz");
});

test("decodeNiftiPreview reads volume 0 of 3D and 4D gzipped NIfTIs with robust p2-p98 windowing", () => {
  const gz4d = buildNiftiFixture({
    dims: [8, 8, 6],
    frames: 5,
    gzip: true,
    sform: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 2, 0],
    ],
    fill: (x, y, z, t) => {
      if (t > 0) return 50000;
      if (x === 7 && y === 7 && z === 5) return 10000;
      return x === 0 ? 0 : 100 + x * 10 + y * 5 + z * 2;
    },
  });
  const decoded = decodeNiftiPreview(gz4d);
  assert.equal(decoded.orientationKnown, true);
  assert.deepEqual(decoded.dims, [8, 8, 6]);
  assert.equal(decoded.frames, 5);
  assert.equal(formatDimensions(decoded.dims, decoded.frames), "8×8×6 × 5");
  assert.equal(decoded.data.length, 8 * 8 * 6);
  // computeAutoWindow includes background 0 in p2 and clips the single 10000 outlier below 1000.
  assert.ok(decoded.window[0] >= 0 && decoded.window[1] >= 150 && decoded.window[1] < 1000, `unexpected window ${decoded.window}`);

  const mosaic = renderOrthogonalMosaic(decoded, { maxPanelSize: 64, gap: 2 });
  assert.deepEqual(mosaic.planes, ["Axial", "Coronal", "Sagittal"]);
  assert.deepEqual(mosaic.markers, [{ left: "R", right: "L" }, { left: "R", right: "L" }, null]);
  assert.equal(mosaic.width, 64 * 3 + 4);
  assert.equal(mosaic.height, 64);
  assert.equal(mosaic.rgba.length, mosaic.width * mosaic.height * 4);
  let brightPixels = 0;
  for (let i = 0; i < mosaic.rgba.length; i += 4) {
    if (mosaic.rgba[i] > 20) brightPixels += 1;
  }
  assert.ok(brightPixels > 200, `expected rendered anatomy pixels, got ${brightPixels}`);
});

test("decodeNiftiPreview honors sagittal-permuted and X-flipped affines in radiological planes", () => {
  // Sagittal acquisition where raw axis 0 is Superior (+Z, 2 mm), raw axis 1 is Anterior (+Y, 1 mm),
  // and raw axis 2 is Left (-X, 1.5 mm) so both axis permutation and L/R flip apply.
  const sagittalLas = decodeNiftiPreview(buildNiftiFixture({
    dims: [6, 8, 10],
    pixDims: [2, 1, 1.5],
    sform: [
      [0, 0, -1.5, 0],
      [0, 1, 0, 0],
      [2, 0, 0, 0],
    ],
    // Bright band at raw k = 0 (world +X = patient Right) and increasing superiorly along raw i.
    fill: (i, _j, k) => (k <= 2 ? 900 : 100) + i * 20,
  }));
  assert.deepEqual(sagittalLas.dims, [10, 8, 6]);
  assert.deepEqual(sagittalLas.voxelSize, [1.5, 1, 2]);

  const mosaic = renderOrthogonalMosaic(sagittalLas, { maxPanelSize: 64, gap: 2 });
  // On Axial (0) and Coronal (1), patient Right (raw k <= 2) must sit on radiological left (under R).
  for (const pane of [0, 1]) {
    const leftSum = sumMosaicBox(mosaic, pane, 64, 2, 0, 32, 0, 64);
    const rightSum = sumMosaicBox(mosaic, pane, 64, 2, 32, 64, 0, 64);
    assert.ok(leftSum > rightSum, `pane ${pane}: expected radiological R (left=${leftSum}) > L (right=${rightSum})`);
  }

  // Flipping raw axis 2 sign to +1.5 puts raw k <= 2 on patient Left (-X -> radiological right under L).
  const sagittalRas = decodeNiftiPreview(buildNiftiFixture({
    dims: [6, 8, 10],
    pixDims: [2, 1, 1.5],
    sform: [
      [0, 0, 1.5, 0],
      [0, 1, 0, 0],
      [2, 0, 0, 0],
    ],
    fill: (i, _j, k) => (k <= 2 ? 900 : 100) + i * 20,
  }));
  const flippedMosaic = renderOrthogonalMosaic(sagittalRas, { maxPanelSize: 64, gap: 2 });
  for (const pane of [0, 1]) {
    const leftSum = sumMosaicBox(flippedMosaic, pane, 64, 2, 0, 32, 0, 64);
    const rightSum = sumMosaicBox(flippedMosaic, pane, 64, 2, 32, 64, 0, 64);
    assert.ok(rightSum > leftSum, `pane ${pane}: expected flipped landmark on radiological right (R=${leftSum}, L=${rightSum})`);
  }
});

test("unknown, singular, or nonfinite NIfTI orientation suppresses anatomical plane labels and R/L markers", () => {
  const cases = [
    { name: "absent qform and sform", bytes: buildNiftiFixture({ dims: [8, 8, 6] }) },
    {
      name: "singular sform",
      bytes: buildNiftiFixture({
        dims: [8, 8, 6],
        sform: [
          [1, 0, 0, 0],
          [1, 0, 0, 0],
          [0, 0, 1, 0],
        ],
      }),
    },
    {
      name: "nonfinite sform",
      bytes: buildNiftiFixture({
        dims: [8, 8, 6],
        sform: [
          [Number.NaN, 0, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0],
        ],
      }),
    },
  ];
  for (const { name, bytes } of cases) {
    const decoded = decodeNiftiPreview(bytes);
    assert.equal(decoded.orientationKnown, false, `${name}: orientationKnown must be false`);
    const mosaic = renderOrthogonalMosaic(decoded, { maxPanelSize: 64, gap: 2 });
    assert.deepEqual(mosaic.planes, ["Slice K", "Slice J", "Slice I"], `${name}: expected neutral slice labels`);
    assert.deepEqual(mosaic.markers, [null, null, null], `${name}: R/L markers must be suppressed`);
  }
});

test("renderOrthogonalMosaic emits single Axial plane for 2D single-slice NIfTI and rejects malformed headers", () => {
  const slice2d = buildNiftiFixture({
    dims: [16, 12, 1],
    frames: 1,
    gzip: false,
    sform: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 2, 0],
    ],
  });
  const decoded = decodeNiftiPreview(slice2d);
  const mosaic = renderOrthogonalMosaic(decoded, { maxPanelSize: 64 });
  assert.deepEqual(mosaic.planes, ["Axial"]);
  assert.deepEqual(mosaic.markers, [{ left: "R", right: "L" }]);
  assert.equal(mosaic.width, 64);
  assert.equal(mosaic.height, 64);

  assert.throws(() => decodeNiftiPreview(new TextEncoder().encode("fixture")), /NIfTI/);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ magic: "\0\0\0\0" })), /n\+1/i);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ magic: "ni1\0" })), /n\+1/i);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ sizeofHdr: 999 })), /NIfTI-1/);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ datatype: 4, bitpix: 32 })), /bitpix/i);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ dims: [8, 8, -3] })), /dimensions/i);
  assert.throws(() => decodeNiftiPreview(buildNiftiFixture({ voxOffset: 256 })), /voxel offset/i);

  const hugeOffset = buildNiftiFixture({ dims: [4, 4, 4] });
  new DataView(hugeOffset.buffer).setFloat32(108, MAX_PREVIEW_BYTES + 8192, true);
  assert.throws(() => decodeNiftiPreview(hugeOffset), /memory limit/i);
  assert.throws(() => decodeNiftiPreview(gzipSync(hugeOffset)), /memory limit/i);
});
