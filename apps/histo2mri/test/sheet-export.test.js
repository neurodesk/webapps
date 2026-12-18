// The registered sheet's downloads at MRI resolution (src/sheet-export.js), on synthetic transform
// grids built in code (test/npz-fixture.mjs): the two sheet TIFFs read back with the shared TIFF
// readers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readTiffImage, readTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { readNpz } from "../src/npz.js";
import { greyColours, mriGrey, readTransformGrid } from "../src/result.js";
import { histoOnSheetTiff, mriOnSheetTiff, sheetExportNames, sheetPixelSizeMm } from "../src/sheet-export.js";
import { mriViewGeometry } from "../src/section-geometry.js";
import { syntheticTransformGrid } from "./npz-fixture.mjs";

// Stored L, A, I with anisotropic voxels, so the sheet's pixel size is not square.
const SMALL = { dims: [22, 30, 18], affine: [[-1, 0, 0, 10], [0, 1.5, 0, -20], [0, 0, -1.2, 8], [0, 0, 0, 1]] };

async function gridFor(mri, orientation = "coronal") {
  const layout = mriViewGeometry(mri.affine, mri.dims, orientation);
  const grid = readTransformGrid(await readNpz(syntheticTransformGrid(layout, { orientation })));
  return { layout, grid };
}

const bufferOf = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

test("names: the overlay's section stem, with _mri_on_sheet.tif, and _histo_on_sheet.tif", async () => {
  const { grid } = await gridFor(SMALL);
  assert.deepEqual(sheetExportNames({ ...grid, sectionId: "sub-01_sample-A stain/HE" }), {
    mri: "sub-01_sample-A_stain_HE_mri_on_sheet.tif",
    histo: "sub-01_sample-A_stain_HE_histo_on_sheet.tif",
  });
  assert.equal(sheetExportNames({ ...grid, sectionId: "" }).mri, "section_mri_on_sheet.tif");
});

test("the sheet pixel is one MRI voxel: mri_spacing x by y of load_mri's volume", async () => {
  for (const orientation of ["coronal", "axial", "sagittal"]) {
    const { grid, layout } = await gridFor(SMALL, orientation);
    assert.deepEqual(sheetPixelSizeMm(grid), { x: layout.spacing[0], y: layout.spacing[1] });
  }
});

test("mri_on_sheet.tif: 8-bit windowed MRI on valid_surf, 0 off it, with the sheet's pixel size", async () => {
  const { grid } = await gridFor(SMALL);
  const read = await readTiffStack(bufferOf(mriOnSheetTiff(grid)));
  assert.equal(read.width, grid.width);
  assert.equal(read.height, grid.height);
  assert.equal(read.pages, 1);
  assert.equal(read.samplesPerPixel, 1);
  assert.ok(read.data instanceof Uint8Array);
  const grey = mriGrey(grid);
  let inside = 0;
  for (let i = 0; i < grid.valid.length; i++) {
    if (grid.valid[i]) {
      assert.equal(read.data[i], grey[i], `pixel ${i}`);
      inside++;
    } else assert.equal(read.data[i], 0, `pixel ${i} off the sheet`);
  }
  assert.equal(inside, grid.validCount);
  assert.ok(grid.valid.some((v) => !v), "the fixture has pixels off the sheet");
  // ImageJ calibration: unit=mm, read back in micrometres to 7 significant digits.
  const { pixelSize, description } = read.metadata;
  assert.match(description, /^ImageJ=/);
  assert.match(description, /^unit=mm$/m);
  const want = sheetPixelSizeMm(grid);
  assert.ok(Math.abs(pixelSize.x / (want.x * 1000) - 1) < 1e-6, `x ${pixelSize.x}`);
  assert.ok(Math.abs(pixelSize.y / (want.y * 1000) - 1) < 1e-6, `y ${pixelSize.y}`);
  assert.notEqual(want.x, want.y, "anisotropic in this fixture");
});

test("mri_on_sheet.tif keeps fractional spacing while windowing non-round intensities", async () => {
  const { grid } = await gridFor(SMALL);
  const odd = { ...grid, mriSpacing: [0.7, 0.3333, 1.2], mri: Float32Array.from(grid.mri, (v, i) => v * 1234.5678 - 17 + i * 1e-3) };
  const read = await readTiffStack(bufferOf(mriOnSheetTiff(odd)));
  assert.deepEqual(read.data, mriGrey(odd).map((value, i) => odd.valid[i] ? value : 0));
  assert.ok(Math.abs(read.metadata.pixelSize.x / 700 - 1) < 1e-6);
  assert.ok(Math.abs(read.metadata.pixelSize.y / 333.3 - 1) < 1e-6);
});

test("both greyscale TIFFs clip at the 1st and 99th percentiles and mask non-finite and off-sheet pixels", async () => {
  // 101 finite valid samples from 0 to 100. The display range is [1, 99].
  const values = Float32Array.from([...Array(101).keys(), NaN, Infinity, -Infinity, 9999]);
  const valid = new Uint8Array(values.length).fill(1);
  valid[104] = 0;
  const grid = { width: 15, height: 7, valid, mri: values, histo: values, mriSpacing: [1, 1, 1] };
  const expected = Uint8Array.from(values, (v, i) => i <= 100 ? Math.max(0, Math.min(255, Math.round((v - 1) * (255 / 98)))) : 0);
  for (const bytes of [mriOnSheetTiff(grid), histoOnSheetTiff(grid).bytes]) {
    const read = await readTiffStack(bufferOf(bytes));
    assert.deepEqual(read.data, expected);
  }
});

test("histo_on_sheet.tif: 8-bit RGB stain colour on valid_surf when the stain is known, 0 off it", async () => {
  const { grid } = await gridFor(SMALL);
  const stain = new Uint8Array(grid.width * grid.height * 3);
  for (let i = 0; i < stain.length; i++) stain[i] = (i * 37 + 11) % 251 + 1;
  const { bytes, rgb } = histoOnSheetTiff(grid, stain);
  assert.equal(rgb, true);
  const image = await readTiffImage(bufferOf(bytes));
  assert.equal(image.width, grid.width);
  assert.equal(image.height, grid.height);
  assert.equal(image.channels, 3);
  assert.equal(image.bitsPerSample, 8);
  for (let i = 0; i < grid.valid.length; i++) {
    for (let k = 0; k < 3; k++) assert.equal(image.data[3 * i + k], grid.valid[i] ? stain[3 * i + k] : 0, `pixel ${i} channel ${k}`);
  }
  const want = sheetPixelSizeMm(grid);
  assert.ok(Math.abs(image.pixelSize.x / (want.x * 1000) - 1) < 1e-6);
  assert.ok(Math.abs(image.pixelSize.y / (want.y * 1000) - 1) < 1e-6);
  assert.throws(() => histoOnSheetTiff(grid, new Uint8Array(5)), /stain colours hold 5 values/);
});

test("histo_on_sheet.tif without a stain: 8-bit windowed histology on valid_surf, 0 off it", async () => {
  const { grid } = await gridFor(SMALL);
  const { bytes, rgb } = histoOnSheetTiff(grid, null);
  assert.equal(rgb, false);
  const read = await readTiffStack(bufferOf(bytes));
  assert.ok(read.data instanceof Uint8Array);
  assert.equal(read.samplesPerPixel, 1);
  assert.match(read.metadata.description, /^unit=mm$/m);
  const colours = greyColours(grid);
  for (let i = 0; i < grid.valid.length; i++) assert.equal(read.data[i], grid.valid[i] ? colours[3 * i] : 0);
  const want = sheetPixelSizeMm(grid);
  assert.ok(Math.abs(read.metadata.pixelSize.x / (want.x * 1000) - 1) < 1e-6);
});
