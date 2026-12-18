// The result viewer's science, on synthetic transform grids built in code (test/npz-fixture.mjs):
// .npy and .npz parsing, the version-5 contract, the MRI match, the canvas → voxel mapping, the
// curved-sheet rasteriser and the RGBA32 NIfTI it writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";
import { inflateRaw, listZip, parseNpy, readNpz } from "../src/npz.js";
import {
  CHECKER_TILE,
  DT_RGBA32,
  composeSheet,
  greyColours,
  histologyTile,
  isColourImage,
  matchMri,
  mriGrey,
  permutedWorldFrame,
  preparedMriSource,
  rasterizeSheet,
  readTransformGrid,
  renderSheet,
  rgbaNifti,
  sheetCentre,
  sheetSliceSpan,
  stainColours,
  voxelToWorld,
  worldToVoxel,
} from "../src/result.js";
import { mriViewGeometry, voxelIndex } from "../src/section-geometry.js";
import { npy, syntheticGridArrays, syntheticTransformGrid, zip } from "./npz-fixture.mjs";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";

// The NextBrain T1w header (public data): 310 × 450 × 280 voxels of 0.4 mm, stored L, A, I.
const NEXTBRAIN = {
  dims: [310, 450, 280],
  affine: [
    [-0.4, 0, 1.92e-12, 63.34869],
    [0, 0.4, -6.67e-10, -84.19593],
    [-3.2e-11, -2.54e-10, -0.4, 29.1235],
    [0, 0, 0, 1],
  ],
};
// A small volume stored the same way, for the rasteriser.
const SMALL = { dims: [22, 30, 18], affine: [[-1, 0, 0, 10], [0, 1.5, 0, -20], [0, 0, -1.2, 8], [0, 0, 0, 1]] };

async function gridFor(mri, orientation = "coronal", options = {}) {
  const layout = mriViewGeometry(mri.affine, mri.dims, orientation);
  return { layout, grid: readTransformGrid(await readNpz(syntheticTransformGrid(layout, { orientation, ...options }))) };
}

test("npy: float, integer, bool and unicode arrays come back with their shapes", () => {
  const f4 = parseNpy(npy(Float32Array.of(1.5, -2, 3), { shape: [3] }));
  assert.equal(f4.dtype, "<f4");
  assert.deepEqual(Array.from(f4.data), [1.5, -2, 3]);
  const f8 = parseNpy(npy(Float64Array.of(1, 2, 3, 4, 5, 6), { shape: [2, 3] }));
  assert.deepEqual(f8.shape, [2, 3]);
  assert.ok(f8.data instanceof Float64Array);
  assert.deepEqual(Array.from(parseNpy(npy([0, 255, 7], { descr: "|u1" })).data), [0, 255, 7]);
  assert.deepEqual(Array.from(parseNpy(npy([true, false, true], { descr: "|b1" })).data), [1, 0, 1]);
  const i8 = parseNpy(npy([310, -1, 2 ** 40], { descr: "<i8" }));
  assert.ok(i8.data instanceof Float64Array);
  assert.deepEqual(Array.from(i8.data), [310, -1, 2 ** 40]);
  assert.deepEqual(Array.from(parseNpy(npy(Int32Array.of(5), { shape: [1] })).data), [5]);
  const text = parseNpy(npy("coronal"));
  assert.equal(text.dtype, "<U7");
  assert.deepEqual(text.shape, []);
  assert.equal(text.data, "coronal");
  assert.equal(parseNpy(npy("µm ✓")).data, "µm ✓");
});

test("npy: Fortran-ordered matrices, big-endian data and non-npy bytes are refused", () => {
  const fortran = Buffer.from(npy(Float64Array.of(1, 2, 3, 4), { shape: [2, 2] }).toString("latin1").replace("'fortran_order': False", "'fortran_order': True "), "latin1");
  assert.throws(() => parseNpy(fortran, "m"), /Fortran order/);
  const big = Buffer.from(npy(Float32Array.of(1), { shape: [1] }).toString("latin1").replace("'<f4'", "'>f4'"), "latin1");
  assert.throws(() => parseNpy(big, "b"), /big-endian/);
  assert.throws(() => parseNpy(Buffer.from("not an array"), "x"), /not a .npy array/);
});

test("npz: deflated members with numpy's zip64 sizes, and stored members without", async () => {
  const members = { "a.npy": npy(Float32Array.of(1, 2), { shape: [2] }), "b.npy": npy("LPS") };
  for (const options of [{ deflate: true, zip64: true }, { deflate: false, zip64: false }]) {
    const bytes = zip(members, options);
    const entries = listZip(bytes);
    assert.deepEqual(entries.map((entry) => [entry.name, entry.method]), [["a.npy", options.deflate ? 8 : 0], ["b.npy", options.deflate ? 8 : 0]]);
    const arrays = await readNpz(bytes);
    assert.deepEqual(Array.from(arrays.a.data), [1, 2]);
    assert.equal(arrays.b.data, "LPS");
  }
  await assert.rejects(readNpz(Buffer.from("PK nothing here")), /Not a ZIP archive/);
});

test("transform grid: version 5 is read, version 4 and a missing version are refused", async () => {
  const { grid } = await gridFor(NEXTBRAIN);
  assert.equal(grid.version, 5);
  assert.equal(grid.orientation, "coronal");
  assert.deepEqual(grid.mriSize, [310, 280, 450]);
  assert.equal(grid.histoSource, "sub-01_sample-A_stain-HE_desc-clean_BF.tif");
  assert.equal(grid.mriSource, "sub-01_T1w.nii.gz", "machine paths are cut to the file name");
  assert.ok(grid.validCount > 100);
  const layout = mriViewGeometry(NEXTBRAIN.affine, NEXTBRAIN.dims, "coronal");
  await assert.rejects(async () => readTransformGrid(await readNpz(syntheticTransformGrid(layout, { version: 4 }))), /version 4; the viewer reads version 5/);
  const arrays = syntheticGridArrays(layout);
  delete arrays.version;
  const unversioned = zip(Object.fromEntries(Object.entries(arrays).map(([key, value]) => [`${key}.npy`, value])));
  await assert.rejects(async () => readTransformGrid(await readNpz(unversioned)), /no version field/);
  const broken = syntheticGridArrays(layout);
  broken.valid_surf = npy(new Uint8Array(6), { shape: [2, 3] });
  const bad = zip(Object.fromEntries(Object.entries(broken).map(([key, value]) => [`${key}.npy`, value])));
  await assert.rejects(async () => readTransformGrid(await readNpz(bad)), /valid_surf is 2×3, expected 24×20/);
});

test("coronal NextBrain: xyz_norm_final × (size − 1) reaches stored voxel (x, 449 − z, y)", async () => {
  const { grid } = await gridFor(NEXTBRAIN);
  const match = matchMri(grid, NEXTBRAIN.affine, NEXTBRAIN.dims);
  assert.equal(match.ok, true, match.reason);
  assert.deepEqual(match.geometry.axes, [0, 2, 1]);
  assert.deepEqual(match.geometry.reversed, [false, false, true]);
  let checked = 0;
  for (let i = 0; i < grid.valid.length; i++) {
    if (!grid.valid[i]) continue;
    const [x, y, z] = [0, 1, 2].map((k) => grid.xyz[3 * i + k] * (grid.mriSize[k] - 1));
    const [vi, vj, vk] = voxelIndex(match.geometry, NEXTBRAIN.dims, x, y, z);
    assert.ok(Math.abs(vi - x) < 1e-9 && Math.abs(vj - (449 - z)) < 1e-9 && Math.abs(vk - y) < 1e-9, `pixel ${i}`);
    checked++;
  }
  assert.equal(checked, grid.validCount);
  for (const [x, y, z] of [[0, 0, 0], [309, 279, 449], [12, 200, 7]]) assert.deepEqual(voxelIndex(match.geometry, NEXTBRAIN.dims, x, y, z), [x, 449 - z, y]);
});

test("a different MRI is refused, with the reason", async () => {
  const { grid } = await gridFor(NEXTBRAIN);
  const cases = [
    [{ ...NEXTBRAIN, dims: [310, 450, 281] }, /grid 310×281×450, run 310×280×450/],
    [{ dims: NEXTBRAIN.dims, affine: NEXTBRAIN.affine.map((row, r) => (r < 3 ? row.map((v, c) => (c < 3 ? v * 1.25 : v)) : row)) }, /spacing 0\.500/],
    // Stored S-I first: the same voxel counts cannot be laid out as the run's volume.
    [{ dims: [450, 310, 280], affine: [[0, -0.4, 0, 0], [0, 0, 0.4, 0], [-0.4, 0, 0, 0], [0, 0, 0, 1]] }, /not the run's MRI/],
  ];
  for (const [mri, reason] of cases) {
    const match = matchMri(grid, mri.affine, mri.dims);
    assert.equal(match.ok, false);
    assert.match(match.reason, reason);
  }
});

function opaque(raster) {
  const voxels = [];
  const [nx, ny] = raster.size;
  for (let index = 0; index < raster.rgba.length / 4; index++) {
    const alpha = raster.rgba[4 * index + 3];
    assert.ok(alpha === 0 || alpha === 255, "alpha is 0 or 255");
    if (alpha === 0) {
      assert.equal(raster.rgba[4 * index] | raster.rgba[4 * index + 1] | raster.rgba[4 * index + 2], 0, "no colour off the sheet");
      continue;
    }
    voxels.push([index % nx, Math.floor(index / nx) % ny, Math.floor(index / (nx * ny))]);
  }
  return voxels;
}

// Stored voxel (in the raster's box) → load_mri's (x, y, z).
function toLayout(geometry, dims, raster, [a, b, c]) {
  const stored = [a + raster.origin[0], b + raster.origin[1], c + raster.origin[2]];
  return geometry.axes.map((axis, i) => (geometry.reversed[i] ? dims[axis] - 1 - stored[axis] : stored[axis]));
}

test("true sheet: every valid quad is covered, the sheet is 6-connected and alpha is 0 off it", async () => {
  const { grid } = await gridFor(SMALL);
  const { geometry } = matchMri(grid, SMALL.affine, SMALL.dims);
  const colours = greyColours(grid);
  const raster = rasterizeSheet(grid, geometry, SMALL.dims, colours, { extent: "tight" });
  const voxels = opaque(raster);
  assert.equal(voxels.length, raster.voxels);
  const key = (v) => v.join(",");
  const set = new Set(voxels.map((v) => key(toLayout(geometry, SMALL.dims, raster, v))));
  const columns = new Map();
  for (const item of set) {
    const [x, y, z] = item.split(",").map(Number);
    const column = `${x},${y}`;
    columns.set(column, [...(columns.get(column) ?? []), z]);
  }
  // No holes: fine samples inside every fully valid quad land in a marked column at their depth.
  const pos = (i) => [0, 1, 2].map((k) => grid.xyz[3 * i + k] * (grid.mriSize[k] - 1));
  for (let r = 0; r + 1 < grid.height; r++) {
    for (let c = 0; c + 1 < grid.width; c++) {
      const corners = [r * grid.width + c, r * grid.width + c + 1, (r + 1) * grid.width + c, (r + 1) * grid.width + c + 1];
      if (!corners.every((i) => grid.valid[i])) continue;
      const p = corners.map(pos);
      for (let s = 0; s <= 8; s++) {
        for (let t = 0; t <= 8; t++) {
          const [u, v] = [t / 8, s / 8];
          const w = [(1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v];
          const [x, y, z] = [0, 1, 2].map((k) => w.reduce((sum, weight, n) => sum + weight * p[n][k], 0));
          const zs = columns.get(`${Math.round(x)},${Math.round(y)}`);
          assert.ok(zs, `column ${Math.round(x)},${Math.round(y)} is empty inside a valid quad`);
          assert.ok(zs.includes(Math.floor(z)) || zs.includes(Math.ceil(z)), `depth ${z.toFixed(2)} missing`);
        }
      }
    }
  }
  // Every opaque voxel lies within a voxel of some valid sheet position (alpha 0 elsewhere).
  const positions = [];
  for (let i = 0; i < grid.valid.length; i++) if (grid.valid[i]) positions.push(pos(i));
  for (const item of set) {
    const [x, y, z] = item.split(",").map(Number);
    assert.ok(positions.some((p) => Math.abs(p[0] - x) <= 1.5 && Math.abs(p[1] - y) <= 1.5 && Math.abs(p[2] - z) <= 2), `stray voxel ${item}`);
  }
  // A thin sheet: one to two voxels per column, where it is not steep.
  const thickness = [...columns.values()].map((zs) => zs.length);
  assert.ok(thickness.filter((n) => n <= 2).length / thickness.length > 0.9);
  // 6-connected: a flood fill from one voxel reaches them all.
  const seen = new Set([voxels.length ? key(toLayout(geometry, SMALL.dims, raster, voxels[0])) : ""]);
  const queue = [...seen];
  while (queue.length) {
    const [x, y, z] = queue.pop().split(",").map(Number);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const next = `${x + dx},${y + dy},${z + dz}`;
      if (set.has(next) && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  assert.equal(seen.size, set.size, "the sheet is one 6-connected piece");
});

test("the tight box holds exactly the full-grid overlay's voxels, and the NIfTI places it there", async () => {
  const { grid } = await gridFor(SMALL);
  const { geometry } = matchMri(grid, SMALL.affine, SMALL.dims);
  const colours = greyColours(grid, { invert: true });
  {
    const full = rasterizeSheet(grid, geometry, SMALL.dims, colours, { extent: "full" });
    const tight = rasterizeSheet(grid, geometry, SMALL.dims, colours, { extent: "tight" });
    assert.deepEqual(full.origin, [0, 0, 0]);
    assert.deepEqual(full.size, SMALL.dims);
    assert.ok(tight.size.every((n, axis) => n < SMALL.dims[axis]));
    assert.equal(tight.voxels, full.voxels);
    const [fx, fy] = full.size;
    const [tx, ty, tz] = tight.size;
    for (let k = 0; k < tz; k++) {
      for (let j = 0; j < ty; j++) {
        for (let i = 0; i < tx; i++) {
          const t = 4 * (i + tx * (j + ty * k));
          const f = 4 * (i + tight.origin[0] + fx * (j + tight.origin[1] + fy * (k + tight.origin[2])));
          assert.deepEqual([...tight.rgba.subarray(t, t + 4)], [...full.rgba.subarray(f, f + 4)]);
        }
      }
    }
    const buffer = rgbaNifti(tight.rgba, tight.size, SMALL.affine, tight.origin);
    const header = parseNiftiHeader(buffer);
    assert.equal(header.datatype, DT_RGBA32);
    assert.equal(header.bitpix, 32);
    assert.deepEqual(header.dims.slice(0, 4), [3, ...tight.size]);
    assert.equal(header.qformCode, 0);
    assert.equal(header.sformCode, 1);
    assert.equal(header.voxOffset, 352);
    const shifted = voxelToWorld(SMALL.affine, tight.origin);
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 3; column++) assert.ok(Math.abs(header.affine[row][column] - SMALL.affine[row][column]) < 1e-6);
      assert.ok(Math.abs(header.affine[row][3] - shifted[row]) < 1e-4);
    }
    // Box voxel (0,0,0) is the MRI's voxel `origin`, in world space too.
    assert.deepEqual(voxelToWorld(header.affine, [0, 0, 0]).map((v) => v.toFixed(3)), shifted.map((v) => v.toFixed(3)));
    assert.deepEqual(new Uint8Array(buffer, 352), tight.rgba);
  }
});

test("on the whole grid the MRI's header is kept verbatim, and the voxels are written in place", async () => {
  // An MRI header whose qform and sform differ, with qform_code 2 over sform_code 1.
  const source = Buffer.from(syntheticNifti({ dims: SMALL.dims, spacing: [1, 1.5, 1.2], gzip: false }).subarray(0, 352));
  source.writeInt16LE(2, 252);
  source.writeFloatLE(0.1, 256);
  source.writeFloatLE(5, 268);
  source.writeFloatLE(-3, 292);
  const sourceHeader = parseNiftiHeader(source);
  const { grid } = await gridFor(SMALL);
  const { geometry } = matchMri(grid, SMALL.affine, SMALL.dims);
  const raster = rasterizeSheet(grid, geometry, SMALL.dims, greyColours(grid), { extent: "full", reserve: 352 });
  const buffer = rgbaNifti(raster.rgba, raster.size, SMALL.affine, raster.origin, { sourceHeader: source });
  assert.equal(buffer, raster.rgba.buffer, "no second copy of the voxels");
  const bytes = Buffer.from(buffer);
  assert.deepEqual(bytes.subarray(76, 108), source.subarray(76, 108), "pixdim");
  assert.deepEqual(bytes.subarray(252, 344), source.subarray(252, 344), "qform, sform and their codes");
  assert.equal(bytes[123], source[123], "units");
  const header = parseNiftiHeader(buffer);
  assert.equal(header.datatype, DT_RGBA32);
  assert.equal(header.bitpix, 32);
  assert.deepEqual(header.dims.slice(0, 5), [3, ...SMALL.dims, 1]);
  assert.equal(header.voxOffset, 352);
  assert.equal(header.qformCode, 2);
  assert.deepEqual(header.affine.map((row) => Array.from(row)), sourceHeader.affine.map((row) => Array.from(row)));
  assert.equal(buffer.byteLength, 352 + 4 * SMALL.dims[0] * SMALL.dims[1] * SMALL.dims[2]);
  // A box is never written with the whole grid's header.
  const tight = rasterizeSheet(grid, geometry, SMALL.dims, greyColours(grid), { extent: "tight" });
  assert.equal(parseNiftiHeader(rgbaNifti(tight.rgba, tight.size, SMALL.affine, tight.origin, { sourceHeader: source })).qformCode, 0);
});

test("the overlay centre is the mean sheet position, as a stored voxel", async () => {
  const { grid } = await gridFor(NEXTBRAIN);
  const { geometry } = matchMri(grid, NEXTBRAIN.affine, NEXTBRAIN.dims);
  const raster = rasterizeSheet(grid, geometry, NEXTBRAIN.dims, greyColours(grid));
  const mean = [0, 0, 0];
  for (let i = 0; i < grid.valid.length; i++) if (grid.valid[i]) for (let k = 0; k < 3; k++) mean[k] += (grid.xyz[3 * i + k] * (grid.mriSize[k] - 1)) / grid.validCount;
  const expected = [mean[0], 449 - mean[2], mean[1]];
  raster.centreVoxel.forEach((value, axis) => assert.ok(Math.abs(value - expected[axis]) < 1e-6));
});

test("stain colour follows xy_hist_map, A_common_to_hr and A_hr_to_tif, plus the crop for the raw slide", async () => {
  // The fixture's canvas pixel (r, c) sits at TIFF pixel (4c + 2, 4r + 2).
  const fullWidth = 84;
  const fullHeight = 100;
  const preview = { width: 42, height: 50, data: new Uint8ClampedArray(42 * 50 * 4) };
  for (let y = 0; y < 50; y++) for (let x = 0; x < 42; x++) preview.data.set([x * 5, y * 4, 200, 255], 4 * (y * 42 + x));
  const { grid } = await gridFor(SMALL);
  const cleaned = stainColours(grid, { width: fullWidth, height: fullHeight, preview });
  assert.equal(cleaned.frame, "slide as loaded");
  assert.equal(cleaned.coverage, 1);
  const i = grid.valid.findIndex((v, n) => v && n > grid.width * 10);
  const [r, c] = [Math.floor(i / grid.width), i % grid.width];
  // Read bilinearly between preview pixel centres: the preview's ramps come back exactly.
  const [px, py] = [(4 * c + 2.5) / 2 - 0.5, (4 * r + 2.5) / 2 - 0.5];
  assert.ok(px % 1 !== 0 && py % 1 !== 0, "the sample falls between preview pixels");
  assert.deepEqual([...cleaned.colours.subarray(3 * i, 3 * i + 3)], [Math.round(px * 5), Math.round(py * 4), 200]);
  // The same section cropped out of a larger raw slide at (10, 6).
  const raw = await gridFor(SMALL, "coronal", { crop: [10, 6], sourceShape: [fullHeight + 6, fullWidth + 10] });
  const rawPreview = { width: (fullWidth + 10) / 2, height: (fullHeight + 6) / 2, data: new Uint8ClampedArray(((fullWidth + 10) / 2) * ((fullHeight + 6) / 2) * 4) };
  for (let y = 0; y < rawPreview.height; y++) for (let x = 0; x < rawPreview.width; x++) rawPreview.data.set([x, y, 9, 255], 4 * (y * rawPreview.width + x));
  const fromRaw = stainColours(raw.grid, { width: fullWidth + 10, height: fullHeight + 6, preview: rawPreview });
  assert.equal(fromRaw.frame, "raw slide + crop origin");
  assert.deepEqual([...fromRaw.colours.subarray(3 * i, 3 * i + 3)], [Math.round((4 * c + 2 + 10 + 0.5) / 2 - 0.5), Math.round((4 * r + 2 + 6 + 0.5) / 2 - 0.5), 9]);
  // A step edge in the preview: samples near it are mixed, not snapped to one side; a uniform
  // preview comes back unchanged, and samples past the last pixel centre take the edge pixel.
  const step = { width: 42, height: 50, data: new Uint8ClampedArray(42 * 50 * 4) };
  for (let y = 0; y < 50; y++) for (let x = 0; x < 42; x++) step.data.set([x < 21 ? 0 : 200, 50, 50, 255], 4 * (y * 42 + x));
  const stepped = stainColours(grid, { width: fullWidth, height: fullHeight, preview: step });
  const mixed = new Set();
  for (let n = 0; n < grid.valid.length; n++) {
    if (!grid.valid[n]) continue;
    const x = (4 * (n % grid.width) + 2.5) / 2 - 0.5;
    const expected = x <= 20 ? 0 : x >= 21 ? 200 : Math.round(200 * (x - 20));
    assert.equal(stepped.colours[3 * n], expected, `pixel ${n} at preview x ${x}`);
    if (expected > 0 && expected < 200) mixed.add(expected);
  }
  assert.ok(mixed.size > 0, "the step edge is sampled between its pixels");
  const flat = { width: 42, height: 50, data: new Uint8ClampedArray(42 * 50 * 4).fill(77) };
  const flatColours = stainColours(grid, { width: fullWidth, height: fullHeight, preview: flat }).colours;
  grid.valid.forEach((v, n) => v && assert.deepEqual([...flatColours.subarray(3 * n, 3 * n + 3)], [77, 77, 77]));
  const edge = { width: 2, height: 2, data: Uint8ClampedArray.of(10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255, 40, 0, 0, 255) };
  const clamped = stainColours(grid, { width: fullWidth, height: fullHeight, preview: edge }).colours;
  for (let n = 0; n < grid.valid.length; n++) if (grid.valid[n]) assert.ok(clamped[3 * n] >= 10 && clamped[3 * n] <= 40);
  // A slide too small for the sheet is not the run's slide.
  assert.ok(stainColours(grid, { width: 20, height: 20, preview: { width: 10, height: 10, data: new Uint8ClampedArray(400) } }).coverage < 0.9);
  assert.equal(isColourImage(preview.data), true);
  assert.equal(isColourImage(new Uint8ClampedArray(400).fill(128)), false);
});

test("the 2D sheet: row 0 at the top, blend and MRI are masked to valid_surf and black around it, single images", async () => {
  const { grid } = await gridFor(SMALL);
  const colours = greyColours(grid);
  const mri = mriGrey(grid);
  const at = (rgba, r, c) => [...rgba.subarray(4 * (r * grid.width + c), 4 * (r * grid.width + c) + 3)];
  const i = grid.valid.findIndex(Boolean);
  const [r, c] = [Math.floor(i / grid.width), i % grid.width];
  const h = colours[3 * i];
  assert.deepEqual(at(composeSheet(grid, { colours, mri, mode: "histology" }), r, c), [h, h, h]);
  assert.deepEqual(at(composeSheet(grid, { colours, mri, mode: "mri" }), r, c), [mri[i], mri[i], mri[i]]);
  assert.deepEqual(at(composeSheet(grid, { colours, mri, mode: "blend", weight: 0 }), r, c), [mri[i], mri[i], mri[i]]);
  assert.deepEqual(at(composeSheet(grid, { colours, mri, mode: "blend", weight: 1 }), r, c), [h, h, h]);
  assert.deepEqual(at(composeSheet(grid, { colours, mri, mode: "histology" }), 0, 0), [0, 0, 0], "off the sheet the histology is black");
  // Blend and MRI are masked to the tissue: outside valid_surf they are black, as the
  // checkerboard, whatever the weight, although the MRI there is not.
  for (const [mode, weight] of [["blend", 0], ["blend", 0.5], ["blend", 1], ["mri", 0.5]]) {
    const blend = composeSheet(grid, { colours, mri, mode, weight });
    let outside = 0;
    for (let n = 0; n < grid.valid.length; n++) {
      if (grid.valid[n]) continue;
      outside++;
      assert.deepEqual(at(blend, Math.floor(n / grid.width), n % grid.width), [0, 0, 0]);
    }
    assert.ok(outside > 0);
  }
  assert.ok(Array.from(grid.valid.keys()).some((n) => !grid.valid[n] && mri[n] > 0), "the MRI around the sheet is not black");
  // The fixture's MRI brightens left to right along each row.
  assert.ok(mri[grid.width - 1] > mri[0]);
});

test("the 2D checkerboard is histo2mri.qc's: tiles alternate inside valid_surf only, black elsewhere", async () => {
  const { grid } = await gridFor(SMALL);
  // A colour that cannot be an MRI grey, so each pixel tells which image it shows.
  const colours = new Uint8Array(grid.height * grid.width * 3);
  for (let n = 0; n < grid.valid.length; n++) colours.set([250, 10, 120], 3 * n);
  const mri = Uint8Array.from(mriGrey(grid), (value) => Math.max(1, value));
  assert.equal(CHECKER_TILE, 24);
  for (const tile of [3, 4, 7]) {
    const board = composeSheet(grid, { colours, mri, mode: "checkerboard", tile });
    const counts = { histology: 0, mri: 0 };
    for (let n = 0; n < grid.valid.length; n++) {
      const [r, c] = [Math.floor(n / grid.width), n % grid.width];
      const rgb = [...board.subarray(4 * n, 4 * n + 3)];
      assert.equal(board[4 * n + 3], 255);
      if (!grid.valid[n]) {
        assert.deepEqual(rgb, [0, 0, 0], `off-tissue pixel ${r},${c} is black, no checker square`);
        continue;
      }
      // qc.py: np.where(~checker_mask, histology, MRI), checker_mask true on even tile parity.
      if (histologyTile(r, c, tile)) {
        assert.deepEqual(rgb, [250, 10, 120]);
        counts.histology++;
      } else {
        assert.deepEqual(rgb, [mri[n], mri[n], mri[n]]);
        counts.mri++;
      }
    }
    assert.ok(counts.histology > 10 && counts.mri > 10, `both images inside the tissue at tile ${tile}`);
  }
  assert.equal(histologyTile(0, 0, 4), false);
  assert.equal(histologyTile(0, 4, 4), true);
  assert.equal(histologyTile(4, 4, 4), false);
  assert.equal(histologyTile(3.99, 7.5, 4), true, "fractional sheet positions take their tile's parity");
});

// renderSheet's output pixel (X, Y) at an integer scale s reads the sheet at ((X + 0.5) / s, (Y + 0.5) / s).
function renderedPixel(grid, rgba, scale, n) {
  return { Y: Math.floor(n / (grid.width * scale)), X: n % (grid.width * scale), rgb: [...rgba.subarray(4 * n, 4 * n + 3)] };
}

test("the displayed sheet: smooth tissue edge on the valid_surf boundary, no black bleeding, same tissue area", async () => {
  const { grid } = await gridFor(SMALL);
  const colours = new Uint8Array(grid.height * grid.width * 3);
  for (let n = 0; n < grid.valid.length; n++) colours.set([250, 10, 120], 3 * n);
  const mri = Uint8Array.from(mriGrey(grid), (value) => Math.max(1, value));
  const scale = 8;
  const W = grid.width * scale;
  const H = grid.height * scale;
  const out = renderSheet(grid, { colours, mri, mode: "histology" }, W, H);
  assert.equal(out.length, W * H * 4);
  const valid = (r, c) => r >= 0 && c >= 0 && r < grid.height && c < grid.width && grid.valid[r * grid.width + c] === 1;
  let coverage = 0;
  let partial = 0;
  for (let n = 0; n < W * H; n++) {
    const { Y, X, rgb } = renderedPixel(grid, out, scale, n);
    assert.equal(out[4 * n + 3], 255, "opaque, as composeSheet");
    // Histology over black: every pixel is the tissue colour times its coverage, never mixed with black inside.
    const alpha = rgb[0] / 250;
    assert.ok(Math.abs(rgb[1] - 10 * alpha) <= 1 && Math.abs(rgb[2] - 120 * alpha) <= 1, `pixel ${X},${Y} is the tissue colour scaled`);
    coverage += alpha;
    if (rgb[0] > 0 && rgb[0] < 250) partial++;
    const [r, c] = [Math.floor(Y / scale), Math.floor(X / scale)];
    const neighbours = [-1, 0, 1].flatMap((dr) => [-1, 0, 1].map((dc) => valid(r + dr, c + dc)));
    if (neighbours.every(Boolean)) assert.deepEqual(rgb, [250, 10, 120], `inside the tissue at ${X},${Y}`);
    if (!neighbours.some(Boolean)) assert.deepEqual(rgb, [0, 0, 0], `off the tissue at ${X},${Y}`);
  }
  assert.ok(partial > 0, "the edge is anti-aliased");
  // The tissue area matches valid_surf's: corners cut and notches filled roughly cancel.
  const area = coverage / (scale * scale);
  assert.ok(Math.abs(area - grid.validCount) / grid.validCount < 0.03, `area ${area.toFixed(1)} vs ${grid.validCount} valid pixels`);
  // On a straight run the edge sits on the pixel boundary: half covered there. Three rows, two
  // valid columns: the middle row's profile across x.
  const strip = { ...grid, width: 4, height: 3, valid: Uint8Array.of(1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0) };
  const stripColours = { colours: new Uint8Array(36).fill(200), mri: new Uint8Array(12), mode: "histology" };
  const coarse = renderSheet(strip, stripColours, 4, 3);
  assert.deepEqual([0, 1, 2, 3].map((X) => coarse[4 * (4 + X)]), [200, 200, 0, 0]);
  // 45 output pixels over 4 columns: the boundary at x = 2 falls on output pixel 22's centre.
  const fine = renderSheet(strip, stripColours, 45, 30);
  const profile = Array.from({ length: 45 }, (_, X) => fine[4 * (15 * 45 + X)]);
  assert.deepEqual(profile.slice(20, 25), [200, 200, 100, 0, 0], "half covered on the boundary, one output pixel of ramp");
  assert.equal(profile.filter((value) => value === 200).length, 22);
});

test("the displayed checkerboard keeps hard tile edges, and blend at weight 0 is the MRI view", async () => {
  const { grid } = await gridFor(SMALL);
  const colours = new Uint8Array(grid.height * grid.width * 3);
  for (let n = 0; n < grid.valid.length; n++) colours.set([250, 10, 120], 3 * n);
  const mri = Uint8Array.from(mriGrey(grid), (value) => Math.max(1, value));
  const scale = 6;
  const [W, H] = [grid.width * scale, grid.height * scale];
  for (const tile of [3, 4, 7]) {
    const board = renderSheet(grid, { colours, mri, mode: "checkerboard", tile }, W, H);
    let histology = 0;
    let grey = 0;
    for (let n = 0; n < W * H; n++) {
      const [Y, X] = [Math.floor(n / W), n % W];
      const rgb = [...board.subarray(4 * n, 4 * n + 3)];
      const [r, c] = [Math.floor(Y / scale), Math.floor(X / scale)];
      const inside = [-1, 0, 1].every((dr) => [-1, 0, 1].every((dc) => grid.valid[(r + dr) * grid.width + c + dc] && r + dr >= 0 && r + dr < grid.height && c + dc >= 0 && c + dc < grid.width));
      if (!inside) continue;
      // The tile follows histologyTile at the continuous sheet position; no tile mixes both images.
      if (histologyTile((Y + 0.5) / scale, (X + 0.5) / scale, tile)) {
        assert.deepEqual(rgb, [250, 10, 120], `histology tile at ${X},${Y}`);
        histology++;
      } else {
        assert.ok(rgb[0] === rgb[1] && rgb[1] === rgb[2], `MRI tile at ${X},${Y} is grey`);
        grey++;
      }
    }
    assert.ok(histology > 50 && grey > 50, `both images inside the tissue at tile ${tile}`);
  }
  const mriView = renderSheet(grid, { colours, mri, mode: "mri" }, W, H);
  assert.deepEqual(renderSheet(grid, { colours, mri, mode: "blend", weight: 0 }, W, H), mriView);
  assert.notDeepEqual(renderSheet(grid, { colours, mri, mode: "blend", weight: 0.5 }, W, H), mriView);
  // At scale 1 each output pixel reads its own sheet pixel's centre: where that pixel and its
  // right, lower and diagonal neighbours are tissue, it is composeSheet's own pixel.
  const same = renderSheet(grid, { colours, mri, mode: "blend", weight: 0.3 }, grid.width, grid.height);
  const exact = composeSheet(grid, { colours, mri, mode: "blend", weight: 0.3 });
  let compared = 0;
  for (let n = 0; n < grid.valid.length; n++) {
    const c = n % grid.width;
    const support = [n, n + 1, n + grid.width, n + grid.width + 1];
    if (c + 1 >= grid.width || n + grid.width + 1 >= grid.valid.length || !support.every((i) => grid.valid[i])) continue;
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(same[4 * n + k] - exact[4 * n + k]) <= 1, `pixel ${n}`);
    compared++;
  }
  assert.ok(compared > 20);
});

test("the 3D overlay is always solid: every valid sheet pixel is drawn, no checkerboard option remains", async () => {
  const { grid } = await gridFor(SMALL);
  const { geometry } = matchMri(grid, SMALL.affine, SMALL.dims);
  const colours = greyColours(grid);
  const solid = rasterizeSheet(grid, geometry, SMALL.dims, colours, { extent: "full" });
  // A stale `checker` option from the removed 3D checkerboard style changes nothing.
  const stale = rasterizeSheet(grid, geometry, SMALL.dims, colours, { extent: "full", checker: 8 });
  assert.equal(stale.voxels, solid.voxels);
  assert.deepEqual(stale.rgba, solid.rgba);
  // Every valid sheet pixel's own column is opaque, on what were histology and MRI tiles alike.
  const key = (v) => v.join(",");
  const columns = new Set(opaque(solid).map((v) => key(toLayout(geometry, SMALL.dims, solid, v).slice(0, 2))));
  let checked = 0;
  for (let n = 0; n < grid.valid.length; n++) {
    if (!grid.valid[n]) continue;
    const x = Math.round(grid.xyz[3 * n] * (grid.mriSize[0] - 1));
    const y = Math.round(grid.xyz[3 * n + 1] * (grid.mriSize[1] - 1));
    assert.ok(columns.has(key([x, y])), `sheet pixel ${n} is drawn`);
    checked++;
  }
  assert.ok(checked > 20);
});

test("sheetSliceSpan gives the cutting-axis slices the valid sheet spans and its mean slice", async () => {
  for (const orientation of ["coronal", "axial", "sagittal"]) {
    const { grid } = await gridFor(SMALL, orientation);
    const span = sheetSliceSpan(grid);
    const depth = grid.mriSize[2];
    let low = Infinity;
    let high = -Infinity;
    for (let n = 0; n < grid.valid.length; n++) {
      if (!grid.valid[n]) continue;
      const z = grid.xyz[3 * n + 2] * (depth - 1);
      low = Math.min(low, z);
      high = Math.max(high, z);
    }
    assert.equal(span.min, Math.round(low));
    assert.equal(span.max, Math.round(high));
    assert.ok(Math.abs(span.centre - sheetCentre(grid)[2]) < 1e-9, "the centre is sheetCentre's z");
    assert.ok(span.min >= 0 && span.max <= depth - 1 && span.min < span.max, `${orientation}: a curved sheet spans several slices`);
    assert.ok(span.centre >= span.min - 0.5 && span.centre <= span.max + 0.5);
  }
  // Pixels outside valid_surf do not widen the span.
  const { grid } = await gridFor(SMALL);
  const before = sheetSliceSpan(grid);
  const first = grid.valid.indexOf(0);
  grid.xyz[3 * first + 2] = 1;
  assert.deepEqual(sheetSliceSpan(grid), before);
});

test("worldToVoxel inverts voxelToWorld for stored (LAI, oblique) affines and refuses a singular one", () => {
  const oblique = [[0.9, 0.1, 0.05, -12], [-0.08, 1.1, 0.2, 30], [0.02, -0.15, -1.3, 7], [0, 0, 0, 1]];
  for (const affine of [NEXTBRAIN.affine, SMALL.affine, oblique]) {
    for (const voxel of [[0, 0, 0], [3, 17, 9], [12.5, 2.25, 140]]) {
      const back = worldToVoxel(affine, voxelToWorld(affine, voxel));
      back.forEach((value, i) => assert.ok(Math.abs(value - voxel[i]) < 1e-6, `${voxel} axis ${i}: ${value}`));
    }
  }
  assert.equal(worldToVoxel([[1, 0, 0, 0], [2, 0, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], [1, 2, 3]), null);
});

// mri_origin and mri_direction (LPS) as histo2mri.io.load_mri gives them: checked against
// real histo2mri 0.2.0 grids of a raw and a prepared NextBrain T1w while writing this.
async function placedGrid(mri, { source = "/somewhere/sub-01_T1w.nii.gz", shift = [0, 0, 0] } = {}) {
  const layout = mriViewGeometry(mri.affine, mri.dims, "coronal");
  const frame = permutedWorldFrame(layout, mri.affine, mri.dims);
  const arrays = syntheticGridArrays(layout);
  arrays.mri_origin = npy(Float64Array.from(frame.origin.map((value, i) => value + shift[i])));
  arrays.mri_direction = npy(Float64Array.from(frame.direction));
  arrays.mri_source = npy(source);
  return readTransformGrid(await readNpz(zip(Object.fromEntries(Object.entries(arrays).map(([key, value]) => [`${key}.npy`, value])))));
}

test("the permuted world frame: LPS origin of the first view voxel and unit axis directions", () => {
  const layout = mriViewGeometry(NEXTBRAIN.affine, NEXTBRAIN.dims, "coronal");
  const { origin, direction } = permutedWorldFrame(layout, NEXTBRAIN.affine, NEXTBRAIN.dims);
  // View voxel (0, 0, 0) is stored voxel (0, 449, 0): RAS (63.35, 95.40, 29.12) → LPS.
  const ras = voxelToWorld(NEXTBRAIN.affine, voxelIndex(layout, NEXTBRAIN.dims, 0, 0, 0));
  assert.deepEqual(origin.map((v) => Number(v.toFixed(4))), [-ras[0], -ras[1], ras[2]].map((v) => Number(v.toFixed(4))));
  const rounded = direction.map((v) => Math.round(v) + 0);
  assert.deepEqual(rounded, [1, 0, 0, 0, 0, 1, 0, -1, 0]);
});

test("a translated crop of the same voxel shape is not the run's MRI", async () => {
  const grid = await placedGrid(SMALL);
  assert.equal(matchMri(grid, SMALL.affine, SMALL.dims).ok, true);
  // Within half a voxel (1 mm voxels): still the run's MRI.
  assert.equal(matchMri(await placedGrid(SMALL, { shift: [0.3, 0, 0] }), SMALL.affine, SMALL.dims).ok, true);
  const moved = SMALL.affine.map((row, r) => (r === 0 ? [row[0], row[1], row[2], row[3] + 5] : row));
  const match = matchMri(grid, moved, SMALL.dims);
  assert.equal(match.ok, false);
  assert.match(match.reason, /origin .* mm, run .* mm \(LPS\)/);
  assert.match(match.reason, /The run registered to sub-01_T1w\.nii\.gz\./);
  // A linear-only affine (no translation) skips the placement check, as before.
  assert.equal(matchMri(grid, SMALL.affine.slice(0, 3).map((row) => row.slice(0, 3)), SMALL.dims).ok, true);
});

test("a grid on a prepared MRI names it and says where to find it", async () => {
  for (const source of ["/job/out/section_T1w.nii.gz", "out/sub-X_sample-S1_stain-HE_T1w.nii.gz", "sub-X_preproc_T1w.nii.gz"]) {
    const grid = await placedGrid(SMALL, { source });
    assert.equal(preparedMriSource(grid), true, source);
    const match = matchMri(grid, SMALL.affine, [23, 30, 18]);
    assert.equal(match.ok, false);
    assert.match(match.reason, /prepared MRI .*T1w\.nii\.gz: load preproc_T1w\.nii\.gz from the run's outputs or ZIP/);
  }
  assert.equal(preparedMriSource(await placedGrid(SMALL, { source: "/data/sub-X/anat/sub-X_T1w.nii.gz" })), false);
});

test("inflateRaw and parseNpy reject oversized deflated streams and malformed headers", async () => {
  const big = new Uint8Array(4096).fill(0x41);
  const deflated = new Uint8Array(deflateRawSync(big));
  await assert.rejects(inflateRaw(deflated, 512), /exceeds its 512-byte limit/);
  const exact = await inflateRaw(deflated, 4096);
  assert.equal(exact.length, 4096);

  // Truncated .npy header and negative/huge string width are rejected.
  const truncatedHeader = new Uint8Array([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00, 0xff, 0x00]);
  assert.throws(() => parseNpy(truncatedHeader, "bad"), /truncated \.npy header/);
  const badHeaderText = "{'descr': '<u1', 'fortran_order': False, 'shape': (99999999, 99999999), }\n";
  const badShape = Buffer.concat([
    Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00, badHeaderText.length, 0x00]),
    Buffer.from(badHeaderText),
  ]);
  assert.throws(() => parseNpy(new Uint8Array(badShape), "huge"), /too large/);
});
