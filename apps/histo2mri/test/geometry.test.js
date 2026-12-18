// Parity with histo2mri.io: test/fixtures/parity.json is written by make_parity.py from the
// Python package's load_files and load_mri on synthetic MRIs (RAS, LAI, permuted PIR and a 12°
// oblique RAS, every voxel a unique value) and a 9 × 6 slide under rotations and flips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import {
  ORIENTATIONS,
  VIEW_AXES,
  edgeLabels,
  extractSlice,
  histologyFrame,
  isMirrored,
  mriViewGeometry,
  normalizeDegrees,
  previewLinear,
  sliceFromVoxel,
  voxelIndex,
} from "../src/section-geometry.js";

const parity = JSON.parse(readFileSync(new URL("./fixtures/parity.json", import.meta.url), "utf8"));

function volume(entry) {
  const parsed = parseNiftiVolume(Buffer.from(entry.nifti, "base64"));
  return { data: parsed.imageData, dims: parsed.dims, affine: parsed.affine };
}

function world(affine, voxel) {
  return [0, 1, 2].map((row) => affine[row][0] * voxel[0] + affine[row][1] * voxel[1] + affine[row][2] * voxel[2] + affine[row][3]);
}

// RAS world axis and sign that a direction letter increases along.
const RAS_DIRECTION = { R: [0, 1], L: [0, -1], A: [1, 1], P: [1, -1], S: [2, 1], I: [2, -1] };

test("VIEW_AXES matches the Python constant", () => {
  assert.deepEqual(VIEW_AXES, parity.viewAxes);
});

for (const entry of parity.mri) {
  for (const orientation of ORIENTATIONS) {
    const expected = entry.orientations[orientation];

    test(`${entry.name} ${orientation}: axes, flips, size and spacing match load_files`, () => {
      const { dims, affine } = volume(entry);
      const geometry = mriViewGeometry(affine, dims, orientation);
      assert.deepEqual(geometry.viewAxes, expected.viewAxes);
      assert.deepEqual(geometry.viewFlip, expected.viewFlip);
      assert.deepEqual(geometry.permute, expected.permute);
      assert.deepEqual(geometry.size, expected.size);
      geometry.spacing.forEach((value, i) => assert.ok(Math.abs(value - expected.spacing[i]) < 1e-5, `spacing ${i}`));
    });

    test(`${entry.name} ${orientation}: the displayed slice is load_mri's slice voxel for voxel`, () => {
      const { data, dims, affine } = volume(entry);
      const geometry = mriViewGeometry(affine, dims, orientation);
      const slice = extractSlice(data, dims, geometry, expected.slice);
      assert.deepEqual(Array.from(slice.data), expected.values);
    });

    test(`${entry.name} ${orientation}: edge labels name the world direction of each screen edge`, () => {
      const { dims, affine } = volume(entry);
      const geometry = mriViewGeometry(affine, dims, orientation);
      const labels = edgeLabels(geometry);
      const [width, height] = geometry.size;
      const z = 0;
      const step = (from, to, letter) => {
        const [axis, sign] = RAS_DIRECTION[letter];
        const delta = world(affine, voxelIndex(geometry, dims, ...to, z))[axis] - world(affine, voxelIndex(geometry, dims, ...from, z))[axis];
        assert.ok(delta * sign > 0, `moving toward the ${letter} edge must move ${letter}`);
      };
      step([0, 0], [width - 1, 0], labels.right);
      step([width - 1, 0], [0, 0], labels.left);
      step([0, 0], [0, height - 1], labels.bottom);
      step([0, height - 1], [0, 0], labels.top);
    });
  }
}

for (const entry of parity.mri) {
  for (const orientation of ORIENTATIONS) {
    test(`${entry.name} ${orientation}: sliceFromVoxel inverts voxelIndex along the cutting axis`, () => {
      const { dims, affine } = volume(entry);
      const geometry = mriViewGeometry(affine, dims, orientation);
      const [width, height, depth] = geometry.size;
      for (const z of [0, 1, Math.floor(depth / 2), depth - 1]) {
        for (const [x, y] of [[0, 0], [width - 1, height - 1], [(width - 1) / 2, (height - 1) / 2]]) {
          assert.equal(sliceFromVoxel(geometry, dims, voxelIndex(geometry, dims, x, y, z)), z);
        }
      }
      // Fractional positions map back too (the sheet centre is fractional).
      assert.equal(sliceFromVoxel(geometry, dims, voxelIndex(geometry, dims, 0.5, 0.5, 1.25)), 1.25);
      // Every stored voxel lies on exactly the slice extractSlice reads it from.
      const axis = geometry.axes[2];
      for (let k = 0; k < dims[axis]; k++) {
        const ijk = [0, 0, 0];
        ijk[axis] = k;
        const z = sliceFromVoxel(geometry, dims, ijk);
        assert.equal(voxelIndex(geometry, dims, 0, 0, z)[axis], k);
      }
    });
  }
}

test("edge labels per orientation (radiological: patient left on screen right)", () => {
  const ras = volume(parity.mri.find((entry) => entry.name === "RAS"));
  const labels = Object.fromEntries(ORIENTATIONS.map((o) => [o, edgeLabels(mriViewGeometry(ras.affine, ras.dims, o))]));
  assert.deepEqual(labels.axial, { left: "R", right: "L", top: "A", bottom: "P" });
  assert.deepEqual(labels.coronal, { left: "R", right: "L", top: "S", bottom: "I" });
  assert.deepEqual(labels.sagittal, { left: "P", right: "A", top: "S", bottom: "I" });
});

for (const section of parity.histology) {
  const label = `${section.width}×${section.height} at ${section.spacingMm.join("×")} mm, rotation ${section.rotation}, flip "${section.flip}"`;

  test(`histology ${label}: grid and A_hr_to_tif match load_files`, () => {
    const frame = histologyFrame({ width: section.width, height: section.height, spacing: section.spacingMm, rotation: section.rotation, flip: section.flip });
    assert.deepEqual(frame.size, section.size);
    for (const [row, column] of [[0, 0], [0, 1], [0, 3], [1, 0], [1, 1], [1, 3]]) {
      const actual = frame.hrToTif[row][column === 3 ? 2 : column];
      assert.ok(Math.abs(actual - section.hrToTif[row][column]) < 1e-9, `A[${row}][${column}] ${actual} ≠ ${section.hrToTif[row][column]}`);
    }
  });

  test(`histology ${label}: the canvas preview rotates then flips as load_files does`, () => {
    // The preview's linear map (physical units) must equal the inverse of A_hr_to_tif's.
    const [sx, sy] = section.spacingMm;
    const a = section.hrToTif;
    // Physical linear part of A (hr → tif): S A S⁻¹, S = diag(sx, sy) on both grids.
    const m = [[a[0][0], a[0][1] * sx / sy], [a[1][0] * sy / sx, a[1][1]]];
    const det = m[0][0] * m[1][1] - m[0][1] * m[1][0];
    const inverse = [[m[1][1] / det, -m[0][1] / det], [-m[1][0] / det, m[0][0] / det]];
    const preview = previewLinear(section.rotation, section.flip);
    for (let r = 0; r < 2; r++) for (let c = 0; c < 2; c++) {
      assert.ok(Math.abs(preview[r][c] - inverse[r][c]) < 1e-9, `preview[${r}][${c}] ${preview[r][c]} ≠ ${inverse[r][c]}`);
    }
  });
}

test("a mirror is x XOR y; 180° (xy) is not a mirror; unset stays unknown", () => {
  assert.equal(isMirrored(""), false);
  assert.equal(isMirrored("x"), true);
  assert.equal(isMirrored("y"), true);
  assert.equal(isMirrored("xy"), false);
  assert.equal(isMirrored(null), null);
});

test("angles normalise to (-180, 180]", () => {
  assert.equal(normalizeDegrees(270), -90);
  assert.equal(normalizeDegrees(-90), -90);
  assert.equal(normalizeDegrees(180), 180);
  assert.equal(normalizeDegrees(-180), 180);
  assert.equal(normalizeDegrees(360), 0);
});

test("an oblique volume without one axis per direction is refused", () => {
  const affine = [[0.7, 0.7, 0, 0], [0.7, 0.7, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  assert.throws(() => mriViewGeometry(affine, [4, 4, 4], "axial"), /do not cover/);
});

// The engine's rotation fixtures (exes/histo2mri/core/tests/rotation_fixtures.json, from
// histo2mri.io rotate_in_plane + sitk.Flip + index_affine on a 13 × 9 synthetic slide): the
// preview and stain mapping use histologyFrame, the engine its Rust port, so both must agree
// with the same reference at 0°, ±90°, 180°, 270° and oblique angles.
const engineRotation = JSON.parse(
  readFileSync(new URL("../../../exes/histo2mri/core/tests/rotation_fixtures.json", import.meta.url), "utf8"),
);

for (const entry of engineRotation.cases) {
  test(`histology ${engineRotation.width}×${engineRotation.height}, rotation ${entry.degrees}, flip "${entry.flip}", ${entry.pixel_size_mm.join("×")} mm: histologyFrame matches the engine fixture`, () => {
    const frame = histologyFrame({
      width: engineRotation.width,
      height: engineRotation.height,
      spacing: entry.pixel_size_mm,
      rotation: entry.degrees,
      flip: entry.flip,
    });
    assert.deepEqual(frame.size, entry.size_xy);
    for (const [row, column] of [[0, 0], [0, 1], [0, 3], [1, 0], [1, 1], [1, 3]]) {
      const actual = frame.hrToTif[row][column === 3 ? 2 : column];
      const expected = entry.a_hr_to_tif[row][column];
      assert.ok(Math.abs(actual - expected) < 1e-9, `A[${row}][${column}] ${actual} ≠ ${expected}`);
    }
  });
}
