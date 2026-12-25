import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "../../../packages/components/src/file-io/nifti-volume.js";
import { analyze } from "../src/analyze.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

function makeNiiFile(dims, flatAffine, data, name = "arch.nii") {
  const affine = [
    flatAffine.slice(0, 4),
    flatAffine.slice(4, 8),
    flatAffine.slice(8, 12),
    [0, 0, 0, 1],
  ];
  const bytes = writeNiftiVolume({ data, dims, affine });
  return [new File([bytes], name)];
}

test("Tooth Segmentation · Separate teeth", async () => {
  const image = nii([2, 0, 0, 2, 0, 0, 2, 0, 0, 2]);
  const { tables, images } = await analyze(
    { image },
    { arch: "lower", threshold: 1, minimum: 0.1, separation: 2, midline: 4.5 }
  );
  assert.deepEqual(
    tables.metrics.rows.map((r) => r[1]),
    [41, 42, 31, 32]
  );
  const bg = images.teeth.preview.background;
  assert.ok(bg instanceof Uint8Array);
  assert.equal(bg.length, images.teeth.preview.data.length);
  assert.ok(bg[0] > bg[1], "bright tooth voxel should exceed background intensity in grayscale underlay");
});

test("Tooth Segmentation produces identical counts, volumes, and FDI numbers across RAS, LAS, and LPS storages", async () => {
  const [nx, ny, nz] = [24, 16, 8];
  const rasData = new Float32Array(nx * ny * nz).fill(0);
  const xy = nx * ny;
  // Paint 4 flat-topped 3x3x3 tooth blocks (deliberate city-block distance ties!) on a U-arch
  const blocks = [
    [14, 11, 4], // right incisor (x=+2, y=+3)
    [19, 6, 4],  // right molar (x=+7, y=-2)
    [9, 11, 4],  // left incisor (x=-3, y=+3)
    [4, 6, 4],   // left molar (x=-8, y=-2)
  ];
  for (const [bx, by, bz] of blocks) {
    for (let k = bz - 1; k <= bz + 1; k++) {
      for (let j = by - 1; j <= by + 1; j++) {
        for (let i = bx - 1; i <= bx + 1; i++) {
          rasData[i + j * nx + k * xy] = 2000;
        }
      }
    }
  }

  const lasData = new Float32Array(nx * ny * nz);
  const lpsData = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const v = rasData[i + j * nx + k * xy];
        lasData[(nx - 1 - i) + j * nx + k * xy] = v;
        lpsData[(nx - 1 - i) + (ny - 1 - j) * nx + k * xy] = v;
      }
    }
  }

  const rasAff = [1, 0, 0, -12, 0, 1, 0, -8, 0, 0, 1, -4, 0, 0, 0, 1];
  const lasAff = [-1, 0, 0, -12 + (nx - 1), 0, 1, 0, -8, 0, 0, 1, -4, 0, 0, 0, 1];
  const lpsAff = [-1, 0, 0, -12 + (nx - 1), 0, -1, 0, -8 + (ny - 1), 0, 0, 1, -4, 0, 0, 0, 1];

  const params = { arch: "lower", threshold: 1500, minimum: 10, separation: 4, midlineMode: "auto", midline: 0 };
  const rRas = await analyze({ image: makeNiiFile([nx, ny, nz], rasAff, rasData, "ras.nii") }, params);
  const rLas = await analyze({ image: makeNiiFile([nx, ny, nz], lasAff, lasData, "las.nii") }, params);
  const rLps = await analyze({ image: makeNiiFile([nx, ny, nz], lpsAff, lpsData, "lps.nii") }, params);

  assert.deepEqual(rLas.tables.metrics.rows, rRas.tables.metrics.rows);
  assert.deepEqual(rLps.tables.metrics.rows, rRas.tables.metrics.rows);
  assert.deepEqual(rRas.tables.metrics.rows.map((r) => r[1]), [41, 42, 31, 32]);
});

test("Auto midline preserves FDI numbers for off-center scans and manual offset midline emits a clear warning", async () => {
  const [nx, ny, nz] = [24, 16, 8];
  const data = new Float32Array(nx * ny * nz).fill(0);
  const xy = nx * ny;
  for (const [bx, by, bz] of [[14, 11, 4], [19, 6, 4], [9, 11, 4], [4, 6, 4]]) {
    for (let k = bz - 1; k <= bz + 1; k++) {
      for (let j = by - 1; j <= by + 1; j++) {
        for (let i = bx - 1; i <= bx + 1; i++) {
          data[i + j * nx + k * xy] = 2000;
        }
      }
    }
  }
  const centeredAff = [1, 0, 0, -12, 0, 1, 0, -8, 0, 0, 1, -4, 0, 0, 0, 1];
  const shift6Aff = [1, 0, 0, -6, 0, 1, 0, -8, 0, 0, 1, -4, 0, 0, 0, 1];
  const corner0Aff = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  const autoParams = { arch: "lower", threshold: 1500, minimum: 10, separation: 4, midlineMode: "auto", midline: 0 };
  const cRes = await analyze({ image: makeNiiFile([nx, ny, nz], centeredAff, data) }, autoParams);
  const s6Res = await analyze({ image: makeNiiFile([nx, ny, nz], shift6Aff, data) }, autoParams);
  const c0Res = await analyze({ image: makeNiiFile([nx, ny, nz], corner0Aff, data) }, autoParams);

  assert.deepEqual(cRes.tables.metrics.rows.map((r) => r[1]), [41, 42, 31, 32]);
  assert.deepEqual(s6Res.tables.metrics.rows.map((r) => r[1]), [41, 42, 31, 32]);
  assert.deepEqual(c0Res.tables.metrics.rows.map((r) => r[1]), [41, 42, 31, 32]);
  assert.match(s6Res.note, /detected arch midline X =/i);

  // Manual midline at X = 0 on the +6 mm shifted arch warns explicitly about the offset without recommending Auto
  const manualRes = await analyze(
    { image: makeNiiFile([nx, ny, nz], shift6Aff, data) },
    { arch: "lower", threshold: 1500, minimum: 10, separation: 4, midline: "0" },
  );
  assert.match(manualRes.note, /Warning: manual midline X = 0\.0 mm differs/i);
  assert.doesNotMatch(manualRes.note, /use Auto/i);
});

test("Auto midline uses anterior arch symmetry on asymmetric arches, omits FDI on one-sided arches, and respects manual midline", async () => {
  const pos = {
    1: [3.2, 36],
    2: [9.5, 34],
    3: [15.5, 30],
    4: [20, 24],
    5: [23.5, 17],
    6: [27, 9],
    7: [30, 0],
    8: [32, -9],
  };
  const makeArchFile = (rightNums, leftNums, shiftX = 0) => {
    const dims = [110, 80, 14];
    const data = new Float32Array(dims[0] * dims[1] * dims[2]);
    const teeth = [
      ...rightNums.map((n) => ({ fdi: 40 + n, x: pos[n][0], y: pos[n][1] })),
      ...leftNums.map((n) => ({ fdi: 30 + n, x: -pos[n][0], y: pos[n][1] })),
    ];
    for (const t of teeth) {
      for (let k = 4; k <= 9; k++) {
        for (let j = 0; j < dims[1]; j++) {
          for (let i = 0; i < dims[0]; i++) {
            const x = i - 55;
            const y = j - 35;
            if (Math.hypot(x - t.x, y - t.y) <= 2.4) {
              data[i + j * dims[0] + k * dims[0] * dims[1]] = 2000;
            }
          }
        }
      }
    }
    const aff = [1, 0, 0, -55 + shiftX, 0, 1, 0, -35, 0, 0, 1, -7, 0, 0, 0, 1];
    return makeNiiFile(dims, aff, data, "parabola.nii");
  };

  const baseParams = { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" };

  // Asymmetric arch (left 6-8 missing): auto midline stays near 0 mm and numbers all 13 teeth accurately
  const asym13 = await analyze({ image: makeArchFile([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5]) }, baseParams);
  assert.deepEqual(
    asym13.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 45, 46, 47, 48, 31, 32, 33, 34, 35],
  );

  // Asymmetric arch (left 4-8 missing): auto midline still numbers all 11 teeth accurately
  const asym11 = await analyze({ image: makeArchFile([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3]) }, baseParams);
  assert.deepEqual(
    asym11.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 45, 46, 47, 48, 31, 32, 33],
  );

  // One-sided quadrant only (right 1-7): auto midline refuses to split wrongly and omits FDI numbers
  const oneSide = await analyze({ image: makeArchFile([1, 2, 3, 4, 5, 6, 7], []) }, baseParams);
  assert.equal(oneSide.tables.metrics.rows.length, 7);
  assert.ok(oneSide.tables.metrics.rows.every((r) => r[1] === null));
  assert.match(oneSide.note, /omitted|manual Midline/i);

  // Control: explicit manual midline always wins (even when passed as number or string) and does not recommend Auto
  const manualOneSide = await analyze(
    { image: makeArchFile([1, 2, 3, 4, 5, 6, 7], []) },
    { ...baseParams, midline: "0" },
  );
  assert.deepEqual(
    manualOneSide.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 45, 46, 47],
  );
  assert.doesNotMatch(manualOneSide.note, /use Auto/i);

  const manualShifted = await analyze(
    { image: makeArchFile([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5], 6) },
    { ...baseParams, midline: 6, midlineMode: "auto" },
  );
  assert.equal(manualShifted.details.midlineSource, "manual");
  assert.equal(manualShifted.details.effectiveMidlineMm, 6);
  assert.deepEqual(
    manualShifted.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 45, 46, 47, 48, 31, 32, 33, 34, 35],
  );
});

test("Auto midline prefers a front pair near the parabola vertex for a 4/8 split and omits both sides when one side exceeds 8", async () => {
  const paintCoords = (coords, shiftX = 0) => {
    const dims = [90, 80, 12];
    const data = new Float32Array(dims[0] * dims[1] * dims[2]);
    for (const [cx, cy] of coords) {
      for (let k = 4; k <= 8; k++) {
        for (let j = 0; j < dims[1]; j++) {
          for (let i = 0; i < dims[0]; i++) {
            const x = i - 45;
            const y = j - 10;
            if (Math.hypot(x - cx, y - cy) <= 1.8) {
              data[i + j * dims[0] + k * dims[0] * dims[1]] = 2000;
            }
          }
        }
      }
    }
    const aff = [1, 0, 0, -45 + shiftX, 0, 1, 0, -10, 0, 0, 1, -6, 0, 0, 0, 1];
    return makeNiiFile(dims, aff, data, "lower_arch.nii");
  };

  // Real lower-arch candidate layout with front incisors at (2, 47) and (-3, 47):
  // parabola vertex sits near +2.3 mm, so front-pair midpoint (-0.5 mm) restores the 4 / 8 split.
  const bLoCoords = [
    [8, 45], [15, 42], [20, 36], [2, 47], [-3, 47], [-10, 45],
    [-16, 42], [-19, 36], [-23, 28], [-25, 20], [-22, 17], [-18, 16],
  ];
  const res = await analyze(
    { image: paintCoords(bLoCoords) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 3.5, midline: "" },
  );
  assert.deepEqual(
    res.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 31, 32, 33, 34, 35, 36, 37, 38],
  );
  assert.ok(
    res.details.effectiveMidlineMm >= -1.5 && res.details.effectiveMidlineMm <= 0.5,
    `expected front-pair midline near -0.5 mm, got ${res.details.effectiveMidlineMm}`,
  );

  // When Auto still lands > 8 candidates on one side (e.g. 9 on the left), omit FDI on BOTH sides
  const overcrowded = [...bLoCoords, [-14, 10]];
  const overRes = await analyze(
    { image: paintCoords(overcrowded) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 3.5, midline: "" },
  );
  assert.equal(overRes.tables.metrics.rows.length, 13);
  assert.ok(overRes.tables.metrics.rows.every((r) => r[1] === null));
  assert.match(overRes.note, /\b(9|10) candidates on one side; check the midline/i);
});
