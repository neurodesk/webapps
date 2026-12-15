// The MRI on histology mapping (src/mri-on-histo.js) on synthetic transform grids: the inverse of
// xy_hist_map for the cleaned slide, the cropped raw slide (5 × 5 box factor), rotated and flipped
// mountings, the cubic sampler against a direct Catmull-Rom, the crosshair round trip, cancelling
// a tile and the sheet's support, and the full-resolution download (src/mri-on-histo-export.js,
// src/striped-tiff.js): the striped Deflate TIFF's tags, a decode back to the exact pixels, and
// cancelling an export. No run output or lab data is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { openTiffPages } from "@neurodesk/webapp-components/file-io/tiff";
import { readNpz } from "../src/npz.js";
import { readTransformGrid } from "../src/result.js";
import { mriViewGeometry } from "../src/section-geometry.js";
import {
  FALLBACK_RADIUS,
  applyAffine,
  catmullRomWeights,
  createMriOnHisto,
  mriTile,
  mriValue,
  mriVolume,
  mriVolumeFromNifti,
  packTileSamples,
  sheetBox,
  sheetCoverage,
  sheetWindow,
  slideFrame,
  storeMri,
  volumeRange,
} from "../src/mri-on-histo.js";
import { chooseSource } from "../src/slide-reader.js";
import { exportDescription, exportMriOnHistoTiff, localStripRenderer, mriOnHistoName, renderStrip, renderStrips, windowByte } from "../src/mri-on-histo-export.js";
import { assembleStripedTiff, deflate, pixelsPerCm, stripLayout } from "../src/striped-tiff.js";
import { syntheticTransformGrid } from "./npz-fixture.mjs";

// A small volume stored L, A, I like the NextBrain T1w.
const MRI = { dims: [22, 30, 18], affine: [[-1, 0, 0, 10], [0, 1.5, 0, -20], [0, 0, -1.2, 8], [0, 0, 0, 1]] };
const geometry = mriViewGeometry(MRI.affine, MRI.dims, "coronal");

async function baseGrid() {
  return readTransformGrid(await readNpz(syntheticTransformGrid(geometry, { orientation: "coronal" })));
}

// A linear field over load_mri voxel indices: the cubic kernel reproduces it exactly inside.
const field = (x, y, z) => 3 + 0.7 * x - 0.4 * y + 1.3 * z;
function volumeOf(size, f = field) {
  const [X, Y, Z] = size;
  const data = new Float32Array(X * Y * Z);
  for (let z = 0; z < Z; z++) for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) data[x + X * (y + Y * z)] = f(x, y, z);
  return mriVolume(data, size);
}

// The NIfTI voxels (i fastest) that give `f` in load_mri's layout.
function niftiOf(f) {
  const [I, J] = MRI.dims;
  const data = new Float32Array(MRI.dims[0] * MRI.dims[1] * MRI.dims[2]);
  const voxel = [0, 0, 0];
  for (let k = 0; k < MRI.dims[2]; k++) {
    for (let j = 0; j < J; j++) {
      for (let i = 0; i < I; i++) {
        const ijk = [i, j, k];
        geometry.axes.forEach((axis, n) => { voxel[n] = geometry.reversed[n] ? MRI.dims[axis] - 1 - ijk[axis] : ijk[axis]; });
        data[i + I * (j + J * k)] = f(...voxel);
      }
    }
  }
  return data;
}

const matrix4 = (a, b, c, d, e, f) => [[a, b, 0, c], [d, e, 0, f], [0, 0, 1, 0], [0, 0, 0, 1]];

// A_hr_to_tif of a mounting: rotate by `degrees`, then flip, then scale by `factor`, shifted so
// every sheet point lands inside a slide with a 12-pixel margin. Returns the grid and slide size.
function mounted(grid, { degrees = 0, flip = "", factor = 1, crop = null } = {}) {
  const t = (degrees * Math.PI) / 180;
  let [a, b, d, e] = [Math.cos(t), -Math.sin(t), Math.sin(t), Math.cos(t)];
  if (flip.includes("x")) [a, b] = [-a, -b];
  if (flip.includes("y")) [d, e] = [-d, -e];
  [a, b, d, e] = [a * factor, b * factor, d * factor, e * factor];
  const points = [];
  for (let i = 0; i < grid.valid.length; i++) {
    const [hx, hy] = applyAffine([2, 0, 0, 0, 2, 0], grid.xyHist[2 * i], grid.xyHist[2 * i + 1]);
    points.push([a * hx + b * hy, d * hx + e * hy]);
  }
  const minX = Math.min(...points.map((p) => p[0]));
  const minY = Math.min(...points.map((p) => p[1]));
  const maxX = Math.max(...points.map((p) => p[0]));
  const maxY = Math.max(...points.map((p) => p[1]));
  const hrToTif = matrix4(a, b, 12 - minX, d, e, 12 - minY);
  const clean = { width: Math.ceil(maxX - minX + 24), height: Math.ceil(maxY - minY + 24) };
  if (!crop) return { grid: { ...grid, hrToTif, cropOriginXy: null, sourceShapeHw: null }, slide: clean };
  const slide = { width: clean.width + crop[0] + 40, height: clean.height + crop[1] + 30 };
  return { grid: { ...grid, hrToTif, cropOriginXy: crop, sourceShapeHw: [slide.height, slide.width] }, slide };
}

// The slide pixel of sheet pixel i, the forward way: xy_hist_map → HR → TIF (+ crop).
function slidePixelOf(grid, i) {
  const [hx, hy] = applyAffine([grid.commonToHr[0][0], grid.commonToHr[0][1], grid.commonToHr[0][3], grid.commonToHr[1][0], grid.commonToHr[1][1], grid.commonToHr[1][3]], grid.xyHist[2 * i], grid.xyHist[2 * i + 1]);
  const A = grid.hrToTif;
  const [cx, cy] = grid.cropOriginXy ?? [0, 0];
  return [A[0][0] * hx + A[0][1] * hy + A[0][3] + cx, A[1][0] * hx + A[1][1] * hy + A[1][3] + cy];
}

// Every valid sheet pixel, sent forward to the slide and pulled back, lands on itself with its MRI.
function assertInverse(grid, slide, label) {
  const volume = volumeOf(grid.mriSize);
  const mapper = createMriOnHisto(grid, volume, slide);
  let checked = 0;
  for (let i = 0; i < grid.valid.length; i++) {
    if (!grid.validSurf[i]) continue;
    const [x, y] = slidePixelOf(grid, i);
    const hit = mapper.atSlide(x, y);
    assert.ok(hit, `${label}: sheet pixel ${i} found`);
    assert.ok(Math.abs(hit.row - Math.floor(i / grid.width)) < 1e-6 && Math.abs(hit.col - (i % grid.width)) < 1e-6, `${label}: pixel ${i} back at row ${hit.row}, col ${hit.col}`);
    const p = [0, 1, 2].map((k) => grid.xyz[3 * i + k] * (grid.mriSize[k] - 1));
    assert.ok(Math.abs(hit.value - field(...p)) < 1e-3, `${label}: MRI at pixel ${i}`);
    // The display frame is the slide turned as HR is: it maps back onto the same slide pixel.
    const [u, v] = mapper.slideToDisplay(x, y);
    const [x2, y2] = mapper.displayToSlide(u, v);
    assert.ok(Math.hypot(x2 - x, y2 - y) < 1e-9);
    assert.ok(u > -0.5 && v > -0.5 && u < mapper.frame.display.width - 0.5 && v < mapper.frame.display.height - 0.5, `${label}: display holds pixel ${i}`);
    checked++;
  }
  assert.ok(checked > 200, `${label}: ${checked} pixels`);
  return mapper;
}

test("the cleaned slide: every sheet pixel inverts to itself, and the display is the slide", async () => {
  const grid = await baseGrid();
  // HR is 2 × the canvas (A_common_to_hr), and A_hr_to_tif is the identity.
  const slide = { width: 100, height: 110 };
  const mapper = assertInverse(grid, slide, "clean");
  assert.equal(mapper.frame.raw, false);
  assert.deepEqual(mapper.frame.display, slide);
  assert.deepEqual(mapper.displayToSlide(10, 20), [10, 20]);
  assert.equal(sheetCoverage(grid, mapper.frame), 1);
});

test("the raw slide: crop_origin_xy and a 5 × 5 box factor are undone", async () => {
  const { grid, slide } = mounted(await baseGrid(), { factor: 5, crop: [137, 64] });
  const mapper = assertInverse(grid, slide, "raw ×5");
  assert.equal(mapper.frame.raw, true);
  assert.deepEqual(mapper.frame.crop, [137, 64]);
  assert.ok(Math.abs(mapper.frame.hrScale - 5) < 1e-12);
  // The display keeps the file's own pixels: no rotation, so it is the slide.
  assert.deepEqual(mapper.frame.display, slide);
  assert.equal(sheetCoverage(grid, mapper.frame), 1);
  // Another size is not the raw slide: crop_origin_xy is then not applied.
  const cleaned = slideFrame(grid, { width: slide.width - 1, height: slide.height });
  assert.equal(cleaned.raw, false);
  const [x0, y0] = applyAffine(cleaned.commonToTif, 21, 17);
  const [x1, y1] = applyAffine(mapper.frame.commonToTif, 21, 17);
  assert.deepEqual([x1 - x0, y1 - y0].map((v) => Math.round(v * 1e9) / 1e9), [137, 64]);
  // A slide the sheet does not fit on is not the run's.
  assert.ok(sheetCoverage(grid, slideFrame(grid, { width: 200, height: 150 })) < 0.9);
});

for (const degrees of [90, 180, 30]) {
  test(`a section rotated ${degrees}°: inverse and display frame`, async () => {
    const { grid, slide } = mounted(await baseGrid(), { degrees, factor: 2.5 });
    const mapper = assertInverse(grid, slide, `rotation ${degrees}`);
    // The display is the slide turned back, at the slide's own pixel size.
    const [a, b, , d, e] = mapper.frame.displayToTif;
    assert.ok(Math.abs(a * e - b * d) - 1 < 1e-12);
    const expected = Math.abs(Math.cos((degrees * Math.PI) / 180)) * slide.width + Math.abs(Math.sin((degrees * Math.PI) / 180)) * slide.height;
    assert.ok(Math.abs(mapper.frame.display.width - expected) <= 1, `display width ${mapper.frame.display.width} vs ${expected}`);
  });
}

for (const flip of ["x", "y", "xy"]) {
  test(`a section flipped ${flip}: inverse and display frame`, async () => {
    const { grid, slide } = mounted(await baseGrid(), { degrees: 90, flip, factor: 5, crop: [20, 9] });
    const mapper = assertInverse(grid, slide, `flip ${flip}`);
    const [a, b, , d, e] = mapper.frame.displayToTif;
    // A single flip mirrors (negative determinant); both axes is a 180° turn.
    assert.equal(Math.sign(a * e - b * d), flip === "xy" ? 1 : -1);
  });
}

test("the cubic sampler is Catmull-Rom (a = −0.5) with border taps, as sample_mri_cubic_3d", () => {
  const size = [9, 7, 6];
  const f = (x, y, z) => Math.sin(0.9 * x) + Math.cos(0.7 * y) * (1 + 0.1 * z * z);
  const volume = volumeOf(size, f);
  const kernel = (t) => {
    const s = Math.abs(t);
    if (s <= 1) return 1.5 * s ** 3 - 2.5 * s ** 2 + 1;
    if (s < 2) return -0.5 * s ** 3 + 2.5 * s ** 2 - 4 * s + 2;
    return 0;
  };
  const reference = (x, y, z) => {
    const clamp = (v, n) => Math.min(n - 1, Math.max(0, v));
    let sum = 0;
    for (let k = -1; k <= 2; k++) {
      for (let j = -1; j <= 2; j++) {
        for (let i = -1; i <= 2; i++) {
          const xi = Math.floor(x) + i;
          const yj = Math.floor(y) + j;
          const zk = Math.floor(z) + k;
          sum += kernel(x - xi) * kernel(y - yj) * kernel(z - zk) * f(clamp(xi, size[0]), clamp(yj, size[1]), clamp(zk, size[2]));
        }
      }
    }
    return sum;
  };
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let n = 0; n < 500; n++) {
    const p = size.map((s) => random() * (s - 1));
    assert.ok(Math.abs(volume.sample(...p) - reference(...p)) < 1e-4, `at ${p}`);
  }
  // At a voxel the kernel is the voxel; the weights always sum to 1.
  assert.ok(Math.abs(volume.sample(3, 2, 4) - f(3, 2, 4)) < 1e-5);
  for (const t of [0, 0.2, 0.5, 0.93]) assert.ok(Math.abs(catmullRomWeights(t).reduce((a, b) => a + b, 0) - 1) < 1e-12);
});

test("the sheet's MRI box samples as the whole volume, read through the NIfTI layout", async () => {
  const grid = await baseGrid();
  const f = (x, y, z) => Math.sin(0.4 * x) * Math.cos(0.3 * y) + 0.05 * z * z;
  const whole = volumeOf(grid.mriSize, f);
  const box = sheetBox(grid);
  const boxed = mriVolumeFromNifti(niftiOf(f), MRI.dims, geometry, box);
  assert.ok(boxed.data.length < whole.data.length);
  const slide = { width: 60, height: 60 };
  const a = createMriOnHisto(grid, whole, slide);
  const b = createMriOnHisto(grid, boxed, slide);
  const tile = { x: 0, y: 0, width: 60, height: 60 };
  const ta = mriTile(a, tile).rows();
  const tb = mriTile(b, tile).rows();
  assert.deepEqual(tb.valid, ta.valid);
  for (let i = 0; i < ta.values.length; i++) if (ta.valid[i]) assert.ok(Math.abs(ta.values[i] - tb.values[i]) < 1e-5);
  // A 1–99 % window inside the volume's padded range.
  const [lo, hi] = sheetWindow(b);
  const [rlo, rhi] = volumeRange(boxed);
  assert.ok(rlo < lo && lo < hi && hi < rhi);
});

test("the crosshair: slide pixel → MRI world → the same slide pixel", async () => {
  const { grid, slide } = mounted(await baseGrid(), { degrees: 30, flip: "x", factor: 5, crop: [11, 5] });
  const mapper = createMriOnHisto(grid, volumeOf(grid.mriSize), slide, { geometry, dims: MRI.dims, affine: MRI.affine });
  let checked = 0;
  for (const [r, c] of [[12, 10], [8, 6], [15, 13], [10, 4]]) {
    const i = r * grid.width + c;
    assert.ok(grid.validSurf[i]);
    const [x, y] = slidePixelOf(grid, i);
    const hit = mapper.slidePixelToMriWorld(x, y);
    assert.ok(hit?.world && hit.ijk);
    // The world point is the stored voxel's under the affine.
    const world = [0, 1, 2].map((row) => MRI.affine[row][0] * hit.ijk[0] + MRI.affine[row][1] * hit.ijk[1] + MRI.affine[row][2] * hit.ijk[2] + MRI.affine[row][3]);
    assert.deepEqual(hit.world.map((v) => v.toFixed(9)), world.map((v) => v.toFixed(9)));
    const back = mapper.mriWorldToSlidePixel(hit.world);
    assert.ok(back, "on the sheet");
    assert.ok(Math.hypot(back.x - x, back.y - y) < 1e-6, `back at ${back.x}, ${back.y} for ${x}, ${y}`);
    assert.ok(back.distanceMm < 1e-6);
    const [u, v] = mapper.slideToDisplay(x, y);
    assert.ok(Math.hypot(back.u - u, back.v - v) < 1e-6);
    checked++;
  }
  assert.equal(checked, 4);
  // Off the sheet in-plane: nothing.
  assert.equal(mapper.mriWorldToSlidePixel([500, 500, 500]), null);
});

test("a tile stops at its AbortSignal, before or between rows", async () => {
  const grid = await baseGrid();
  const mapper = createMriOnHisto(grid, volumeOf(grid.mriSize), { width: 60, height: 60 });
  const aborted = new AbortController();
  aborted.abort();
  assert.throws(() => mriTile(mapper, { x: 0, y: 0, width: 16, height: 16 }, { signal: aborted.signal }).rows(), { name: "AbortError" });
  const controller = new AbortController();
  const tile = mriTile(mapper, { x: 0, y: 0, width: 32, height: 32 }, { signal: controller.signal });
  tile.rows(0, 8);
  assert.equal(tile.done, 8);
  controller.abort();
  assert.throws(() => tile.rows(8, 16), { name: "AbortError" });
  assert.equal(tile.done, 8);
});

test("off the sheet is masked: NaN and invalid beyond the fallback radius", async () => {
  const grid = await baseGrid();
  const mapper = createMriOnHisto(grid, volumeOf(grid.mriSize), { width: 60, height: 60 });
  // A boundary pixel with no valid right-hand neighbour: canvas pixels are 2 apart (2c + 1).
  let edge = -1;
  for (let i = 0; i < grid.valid.length && edge < 0; i++) {
    const c = i % grid.width;
    if (grid.validSurf[i] && c + 1 < grid.width && !grid.validSurf[i + 1] && !grid.validSurf[i + 1 - grid.width] && !grid.validSurf[i + 1 + grid.width]) edge = i;
  }
  assert.ok(edge >= 0);
  const [cx, cy] = [grid.xyHist[2 * edge], grid.xyHist[2 * edge + 1]];
  assert.ok(mapper.atCanvas(cx + 0.5 * FALLBACK_RADIUS, cy), "within the support radius");
  assert.equal(mapper.atCanvas(cx + 1.5, cy), null);
  assert.ok(Number.isNaN(mapper.valueAtCanvas(cx + 1.5, cy)));
  // A tile over the whole slide (HR = 2 × canvas): corners off the sheet, centre on it.
  const tile = mriTile(mapper, { x: 0, y: 0, width: 30, height: 30, step: 2 }).rows();
  assert.equal(tile.valid[0], 0);
  assert.ok(Number.isNaN(tile.values[0]));
  assert.equal(tile.valid[15 * 30 + 15], 1);
  // Packed for NVSlide: RGB as given, the MRI 0 off the sheet and 1 + its level on it.
  const rgb = new Uint8Array(3 * 900).fill(200);
  const range = [0, 100];
  const samples = packTileSamples(rgb, tile, range);
  assert.equal(samples.length, 4 * 900);
  assert.equal(samples[0], 200);
  assert.equal(samples[3 * 900], 0);
  const stored = samples[3 * 900 + 15 * 30 + 15];
  assert.ok(Math.abs(mriValue(stored, range) - tile.values[15 * 30 + 15]) <= 100 / 65534);
  assert.equal(storeMri(-5, range), 1);
  assert.equal(storeMri(105, range), 65535);
  assert.equal(storeMri(NaN, range), 0);
});

test("a view picks the preview when it is fine enough, else the coarsest level not coarser", () => {
  const full = { width: 4000, height: 3000, scaleX: 1, scaleY: 1 };
  const half = { width: 2000, height: 1500, scaleX: 2, scaleY: 2 };
  const preview = { width: 250, height: 188, scaleX: 16, scaleY: 3000 / 188 };
  assert.equal(chooseSource([full, half], 20, preview).preview, true);
  assert.deepEqual(chooseSource([full, half], 1, preview), { source: full, factor: 1, preview: false });
  assert.deepEqual(chooseSource([full, half], 4, preview), { source: half, factor: 2, preview: false });
  assert.deepEqual(chooseSource([full], 5, preview), { source: full, factor: 5, preview: false });
});

// --- The full-resolution download.

// The IFD of a little-endian classic TIFF: tag → { type, count, values }.
function readIfd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x49, 0x49, 42, 0]);
  const ifd = view.getUint32(4, true);
  const count = view.getUint16(ifd, true);
  const tags = new Map();
  const size = { 2: 1, 3: 2, 4: 4, 5: 8 };
  let previous = 0;
  for (let k = 0; k < count; k++) {
    const at = ifd + 2 + 12 * k;
    const tag = view.getUint16(at, true);
    assert.ok(tag > previous, `tag ${tag} in ascending order`);
    previous = tag;
    const type = view.getUint16(at + 2, true);
    const n = view.getUint32(at + 4, true);
    const bytesNeeded = size[type] * n;
    const where = bytesNeeded <= 4 ? at + 8 : view.getUint32(at + 8, true);
    if (bytesNeeded > 4) assert.equal(where % 2, 0, `tag ${tag}'s value on a word boundary`);
    let values;
    if (type === 2) values = new TextDecoder().decode(bytes.subarray(where, where + n - 1));
    else if (type === 3) values = Array.from({ length: n }, (_, i) => view.getUint16(where + 2 * i, true));
    else if (type === 4) values = Array.from({ length: n }, (_, i) => view.getUint32(where + 4 * i, true));
    else values = Array.from({ length: n }, (_, i) => [view.getUint32(where + 8 * i, true), view.getUint32(where + 8 * i + 4, true)]);
    tags.set(tag, { type, count: n, values });
  }
  assert.equal(view.getUint32(ifd + 2 + 12 * count, true), 0, "one IFD");
  return { ifd, tags };
}

async function stripedImage(width, height, rowsPerStrip, f) {
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels[y * width + x] = f(x, y);
  const strips = [];
  for (const [y0, rows] of stripLayout(height, rowsPerStrip)) strips.push(await deflate(pixels.subarray(y0 * width, (y0 + rows) * width)));
  return { pixels, strips };
}

test("the striped TIFF: header, tags, strip offsets, resolution in pixels per cm, and its exact pixels back", async () => {
  const [width, height, rowsPerStrip] = [37, 301, 128];
  const { pixels, strips } = await stripedImage(width, height, rowsPerStrip, (x, y) => (x * 7 + y * 3) & 255);
  // An odd strip is padded so the next one, and the IFD, start on a word boundary.
  assert.ok(strips.some((strip) => strip.length % 2), "an odd-length strip in the test");
  const { parts, bytes, ifdOffset } = assembleStripedTiff({ width, height, rowsPerStrip, strips, pixelSizeUm: [4, 4], description: "test image", software: "histo2mri test" });
  const file = new Uint8Array(await new Blob(parts).arrayBuffer());
  assert.equal(file.length, bytes);
  const { ifd, tags } = readIfd(file);
  assert.equal(ifd, ifdOffset);
  assert.equal(ifd % 2, 0);
  const value = (tag) => tags.get(tag).values;
  assert.deepEqual(value(256), [width]);
  assert.deepEqual(value(257), [height]);
  assert.deepEqual(value(258), [8]);
  assert.deepEqual(value(259), [8], "Deflate");
  assert.deepEqual(value(262), [1], "min-is-black");
  assert.deepEqual(value(277), [1]);
  assert.deepEqual(value(278), [rowsPerStrip]);
  assert.deepEqual(value(284), [1]);
  assert.deepEqual(value(339), [1]);
  assert.deepEqual(value(282), [[2500, 1]], "4 µm = 2500 pixels per cm");
  assert.deepEqual(value(283), [[2500, 1]]);
  assert.deepEqual(value(296), [3], "centimetres");
  assert.equal(value(270), "test image");
  assert.equal(value(305), "histo2mri test");
  const offsets = value(273);
  const counts = value(279);
  assert.equal(offsets.length, 3);
  assert.deepEqual(counts, strips.map((strip) => strip.length));
  assert.equal(offsets[0], 8);
  // Each strip inflates (zlib framing) to its rows, in order.
  const decoded = new Uint8Array(width * height);
  stripLayout(height, rowsPerStrip).forEach(([y0, rows], k) => {
    assert.equal(offsets[k] % 2, 0);
    const raw = inflateSync(file.subarray(offsets[k], offsets[k] + counts[k]));
    assert.equal(raw.length, rows * width);
    decoded.set(raw, y0 * width);
  });
  assert.deepEqual(decoded, pixels);
  // And through the shared reader (geotiff), as the app and other readers open it.
  const opened = await openTiffPages(file.buffer);
  assert.equal(opened.width, width);
  assert.equal(opened.height, height);
  assert.equal(opened.samplesPerPixel, 1);
  assert.equal(opened.dtype, "uint8");
  assert.equal(opened.photometric, "min-is-black");
  assert.deepEqual(opened.resolution, { x: 2500, y: 2500, unit: "centimeter" });
  const [plane] = await opened.readPage(0);
  assert.deepEqual(Uint8Array.from(plane), pixels);
});

test("the striped TIFF: one strip inline, anisotropic and fractional pixel sizes, no resolution without one", async () => {
  const { strips } = await stripedImage(5, 3, 128, (x, y) => x + y);
  const one = readIfd(new Uint8Array(await new Blob(assembleStripedTiff({ width: 5, height: 3, rowsPerStrip: 128, strips }).parts).arrayBuffer())).tags;
  assert.deepEqual(one.get(273).values, [8]);
  assert.equal(one.has(282) || one.has(296) || one.has(270), false);
  assert.deepEqual(pixelsPerCm(4), [2500, 1]);
  assert.deepEqual(pixelsPerCm(0.25), [40000, 1]);
  assert.deepEqual(pixelsPerCm(0.3), [100000, 3]);
  assert.ok(Math.abs(pixelsPerCm(0.2527)[0] / pixelsPerCm(0.2527)[1] - 1e4 / 0.2527) < 1e-6);
  assert.throws(() => pixelsPerCm(0), /positive/);
  const tags = readIfd(new Uint8Array(await new Blob(assembleStripedTiff({ width: 5, height: 3, rowsPerStrip: 128, strips, pixelSizeUm: [0.5, 2] }).parts).arrayBuffer())).tags;
  assert.deepEqual(tags.get(282).values, [[20000, 1]]);
  assert.deepEqual(tags.get(283).values, [[5000, 1]]);
  assert.throws(() => assembleStripedTiff({ width: 5, height: 300, rowsPerStrip: 128, strips }), /needs 3 strips/);
  assert.deepEqual(stripLayout(300, 128), [[0, 128], [128, 128], [256, 44]]);
});

test("the MRI window maps to 1–255 on the sheet, 0 off it", () => {
  assert.equal(windowByte(NaN, [0, 10]), 0);
  assert.equal(windowByte(-3, [0, 10]), 1);
  assert.equal(windowByte(0, [0, 10]), 1);
  assert.equal(windowByte(10, [0, 10]), 255);
  assert.equal(windowByte(99, [0, 10]), 255);
  assert.equal(windowByte(5, [0, 10]), 128);
  assert.equal(mriOnHistoName("sub-01_sample-A_stain-HE"), "sub-01_sample-A_stain-HE_mri_on_raw_histo.tif");
  assert.equal(mriOnHistoName("my slide.ome.tif"), "my_slide_mri_on_raw_histo.tif");
  assert.match(exportDescription({ app: "App 1", slideName: "s.tif", window: [1, 2], pixelSizeUm: [4, 4] }), /window \[1, 2\] mapped to 1-255, 0 off the registered sheet; pixel 4 x 4 um/);
});

test("the full-resolution export of a raw slide is on the slide's own grid, pixel for pixel", async () => {
  const { grid, slide } = mounted(await baseGrid(), { degrees: 30, flip: "x", factor: 3, crop: [57, 21] });
  const mapper = createMriOnHisto(grid, volumeOf(grid.mriSize), slide);
  assert.equal(mapper.frame.raw, true);
  const window = [5, 40];
  const progress = [];
  const out = await exportMriOnHistoTiff({ width: slide.width, height: slide.height, rowsPerStrip: 16, pixelSizeUm: [4, 4], concurrency: 3, render: localStripRenderer(mapper, { window }), onProgress: (p) => progress.push(p) });
  assert.equal(out.strips, Math.ceil(slide.height / 16));
  assert.equal(progress.length, out.strips);
  assert.equal(progress.at(-1).fraction, 1);
  const opened = await openTiffPages(await out.blob.arrayBuffer());
  assert.equal(opened.width, slide.width);
  assert.equal(opened.height, slide.height);
  const [plane] = await opened.readPage(0);
  let onSheet = 0;
  for (let y = 0; y < slide.height; y++) {
    for (let x = 0; x < slide.width; x++) {
      const hit = mapper.atSlide(x, y);
      const expected = hit ? windowByte(hit.value, window) : 0;
      assert.equal(plane[y * slide.width + x], expected, `pixel ${x}, ${y}`);
      if (hit) onSheet++;
    }
  }
  assert.ok(onSheet > 1000, `${onSheet} slide pixels on the sheet`);
  // A strip is the same rows whether rendered alone or within the export.
  const strip = renderStrip(mapper, { y0: 16, rows: 16, window });
  assert.deepEqual(strip, Uint8Array.from(plane.subarray(16 * slide.width, 32 * slide.width)));
});

test("an export stops at its AbortSignal: before it starts and mid-way, without finishing the strips", async () => {
  const grid = await baseGrid();
  const mapper = createMriOnHisto(grid, volumeOf(grid.mriSize), { width: 100, height: 110 });
  const local = localStripRenderer(mapper, { window: [0, 50] });
  const before = new AbortController();
  before.abort();
  let calls = 0;
  await assert.rejects(exportMriOnHistoTiff({ width: 100, height: 110, rowsPerStrip: 8, render: async (s, signal) => { calls++; return local(s, signal); }, signal: before.signal }), { name: "AbortError" });
  assert.equal(calls, 0);
  // Cancelled after the third strip: the export rejects at once, even with a strip still running
  // (a worker that never answers), and no later strip starts.
  const controller = new AbortController();
  const started = [];
  const render = async (s, signal) => {
    started.push(s.index);
    if (started.length === 3) controller.abort();
    if (started.length > 3) return new Promise(() => {});
    return local(s, signal);
  };
  await assert.rejects(exportMriOnHistoTiff({ width: 100, height: 110, rowsPerStrip: 8, concurrency: 1, render, signal: controller.signal }), { name: "AbortError" });
  assert.ok(started.length <= 4 && started.length < Math.ceil(110 / 8), `${started.length} strips started`);
  // A strip's own rows stop at the signal too.
  const rows = new AbortController();
  rows.abort();
  assert.throws(() => renderStrip(mapper, { y0: 0, rows: 4, window: [0, 1], signal: rows.signal }), { name: "AbortError" });
  // Strips keep their order whatever order they finish in.
  const shuffled = await renderStrips({ height: 40, rowsPerStrip: 8, concurrency: 3, render: async ({ index }) => { await new Promise((resolve) => setTimeout(resolve, (5 - index) * 3)); return Uint8Array.of(index); } });
  assert.deepEqual(shuffled.map((strip) => strip[0]), [0, 1, 2, 3, 4]);
});
