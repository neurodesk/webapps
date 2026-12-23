import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "fflate";
import {
  decodeNiftiPreview,
  formatDimensions,
  renderOrthogonalMosaic,
  selectPreviewScan,
  summarizeBidsDataset,
} from "../src/preview.js";

function syntheticNifti({ dims = [12, 10, 8], frames = 1, pixDims = [1, 1, 2], gzip = false, fill } = {}) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz * frames;
  const bytes = new Uint8Array(352 + total * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, frames > 1 ? 4 : 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, 16, true); // FLOAT32
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixDims[0], true);
  view.setFloat32(84, pixDims[1], true);
  view.setFloat32(88, pixDims[2], true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  bytes.set(new TextEncoder().encode("n+1\0"), 344);

  let idx = 0;
  for (let t = 0; t < frames; t += 1) {
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const val = fill ? fill(x, y, z, t) : (t === 0 ? x + y * 2 + z * 3 : 9999);
          view.setFloat32(352 + idx * 4, val, true);
          idx += 1;
        }
      }
    }
  }
  return gzip ? gzipSync(bytes) : bytes;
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

test("decodeNiftiPreview reads volume 0 of 3D and 4D gzipped NIfTIs with robust p2-p98 windowing", () => {
  const gz4d = syntheticNifti({
    dims: [8, 8, 6],
    frames: 5,
    gzip: true,
    fill: (x, y, z, t) => {
      if (t > 0) return 50000; // later volumes must not contaminate volume 0
      if (x === 7 && y === 7 && z === 5) return 10000; // bright outlier clipped by p98
      return x === 0 ? 0 : 100 + x * 10 + y * 5 + z * 2;
    },
  });
  const decoded = decodeNiftiPreview(gz4d);
  assert.deepEqual(decoded.dims, [8, 8, 6]);
  assert.equal(decoded.frames, 5);
  assert.equal(formatDimensions(decoded.dims, decoded.frames), "8×8×6 × 5");
  assert.equal(decoded.data.length, 8 * 8 * 6);
  // Volume 0 values only, and p98 clips the single 10000 outlier below 1000.
  assert.ok(decoded.window[0] >= 100 && decoded.window[1] < 1000, `unexpected window ${decoded.window}`);

  const mosaic = renderOrthogonalMosaic(decoded, { maxPanelSize: 64, gap: 2 });
  assert.deepEqual(mosaic.planes, ["Axial", "Coronal", "Sagittal"]);
  assert.equal(mosaic.width, 64 * 3 + 4);
  assert.equal(mosaic.height, 64);
  assert.equal(mosaic.rgba.length, mosaic.width * mosaic.height * 4);
  // Rendered mosaic contains actual non-zero grayscale anatomy pixels.
  let brightPixels = 0;
  for (let i = 0; i < mosaic.rgba.length; i += 4) {
    if (mosaic.rgba[i] > 20) brightPixels += 1;
  }
  assert.ok(brightPixels > 200, `expected rendered anatomy pixels, got ${brightPixels}`);
});

test("renderOrthogonalMosaic emits single Axial plane for 2D single-slice NIfTI and rejects invalid bytes", () => {
  const slice2d = syntheticNifti({ dims: [16, 12, 1], frames: 1, gzip: false });
  const decoded = decodeNiftiPreview(slice2d);
  const mosaic = renderOrthogonalMosaic(decoded, { maxPanelSize: 64 });
  assert.deepEqual(mosaic.planes, ["Axial"]);
  assert.equal(mosaic.width, 64);
  assert.equal(mosaic.height, 64);

  assert.throws(() => decodeNiftiPreview(new TextEncoder().encode("fixture")));
});
