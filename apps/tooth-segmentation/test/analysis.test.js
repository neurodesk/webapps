import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "../../../packages/components/src/file-io/nifti-volume.js";
import { analyze, estimateArchMidlineX } from "../src/analyze.js";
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
  assert.match(manualShifted.note, /complete, level arch that is not turned/i);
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

function syntheticArches() {
  let seed = 8421;
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  // Independent Gaussian noise, 0.7 mm standard deviation on each axis.
  const noise = () => 0.7 * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const lower = [[3, 0], [9, -2], [15, -6], [19, -12], [22, -19], [25, -27], [27, -37]];
  const upper = [[4, 0], [12, -2], [18, -7], [22, -14], [25, -21], [28, -30], [30, -40]];
  const arches = [];
  for (let i = 0; i < 60; i++) {
    const side = i % 2 ? upper : lower;
    const full = side.flatMap(([x, y]) =>
      [-1, 1].map((sign) => ({ x: sign * x + noise(), y: y + noise() })));
    const missing = full.slice();
    for (let j = 0; j < (i < 30 ? 1 : 2); j++) {
      missing.splice(Math.floor(random() * missing.length), 1);
    }
    // Keep four front teeth per side and remove the back three on alternating sides.
    const partial = full.filter((_, j) => j < 8 || j % 2 === Math.floor(i / 2) % 2);
    arches.push({ full, missing, partial });
  }
  return arches;
}

function rotateArch(points, degrees) {
  const c = Math.cos(degrees * Math.PI / 180);
  const s = Math.sin(degrees * Math.PI / 180);
  return points.map(({ x, y }) => ({ x: x * c + y * s, y: y * c - x * s }));
}

test("automatic numbering distinguishes jaw turns from missing teeth on noisy upper and lower arches", () => {
  const arches = syntheticArches();
  for (const shape of ["full", "missing", "partial"]) {
    for (const degrees of [0, 3, 6, 10, 15]) {
      let withheld = 0;
      let wrong = 0;
      let unflagged = 0;
      for (const [i, arch] of arches.entries()) {
        const points = rotateArch(arch[shape], i % 8 < 4 ? degrees : -degrees);
        const estimate = estimateArchMidlineX(points);
        const right = points.filter((p) => p.x >= estimate.x).length;
        if (!estimate.reliable || Math.max(right, points.length - right) > 8) withheld++;
        else if (Math.abs(estimate.x) > 4) {
          wrong++;
          if (!estimate.reviewMidline) unflagged++;
        }
      }
      const label = `${shape} at ${degrees}°: ${withheld} withheld, ${wrong} over 4 mm off`;
      if (degrees <= 3) {
        assert.ok(withheld <= 6, label);
        assert.ok(wrong <= 3, label);
      }
      if (degrees >= 10 && shape !== "partial") assert.ok(withheld >= 54, label);
      assert.equal(unflagged, 0, label);
    }
  }
});

test("Auto midline follows the incisor gap or withholds FDI through 20 degrees of jaw turn", async () => {
  // Rotate the physical grid about a point 20 mm behind the central incisors.
  const dims = [81, 61, 5];
  const side = [[3, 36], [10, 34], [16, 30], [20, 24], [24, 17], [27, 9], [30, 0], [32, -9]];
  const params = { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" };
  for (const count of [6, 7, 8]) {
    const data = new Float32Array(dims[0] * dims[1] * dims[2]);
    for (const [x, y] of side.slice(0, count)) {
      for (const sign of [-1, 1]) {
        for (let k = 1; k <= 3; k++) {
          for (let j = y + 14; j <= y + 16; j++) {
            const i = 40 + sign * x + dims[0] * (j + dims[1] * k);
            data.fill(2000, i - 1, i + 2);
          }
        }
      }
    }
    for (let deg = -20; deg <= 20; deg++) {
      const c = Math.cos(deg * Math.PI / 180);
      const s = Math.sin(deg * Math.PI / 180);
      const affine = [c, s, 0, -40 * c - 31 * s, -s, c, 0, 40 * s - 31 * c, 0, 0, 1, -2, 0, 0, 0, 1];
      const image = makeNiiFile(dims, affine, data);
      const { details, tables, note } = await analyze({ image }, params);
      const expected = 20 * s;
      const label = `${count} pairs at ${deg} degrees`;
      if (details.midlineReliable) {
        assert.ok(Math.abs(details.effectiveMidlineMm - expected) < 0.01, label);
        for (const [, fdi, , , x, y] of tables.metrics.rows) {
          const [lateral, anterior] = side[fdi % 10 - 1];
          const signed = fdi >= 40 ? lateral : -lateral;
          assert.ok(Math.abs(x * c - y * s - signed) < 0.01, label);
          assert.ok(Math.abs(x * s + y * c - (anterior - 16)) < 0.01, label);
        }
      } else {
        assert.ok(Math.abs(deg) > 4, label);
        assert.equal(details.effectiveMidlineMm, null, label);
        assert.ok(tables.metrics.rows.every((r) => r[1] === null), label);
        assert.match(note, /manual Midline/i, label);
      }
    }
  }
});

test("Auto midline withholds FDI on strongly asymmetric 8+1 arches, preserves manual override, resists head turn, and avoids underlay stride aliasing", async () => {
  const paintCoords = (coords, { dims = [120, 90, 20], origin = [-60, -45, -10], padCol0 = false } = {}) => {
    const data = new Float32Array(dims[0] * dims[1] * dims[2]).fill(-1000);
    if (padCol0) {
      for (let k = 0; k < dims[2]; k++) {
        for (let j = 0; j < dims[1]; j++) {
          data[j * dims[0] + k * dims[0] * dims[1]] = -3024;
        }
      }
    }
    const zMid = Math.floor(dims[2] / 2);
    for (const [cx, cy] of coords) {
      for (let k = zMid - 2; k <= zMid + 2; k++) {
        for (let j = 0; j < dims[1]; j++) {
          for (let i = 0; i < dims[0]; i++) {
            const x = origin[0] + i;
            const y = origin[1] + j;
            if (Math.hypot(x - cx, y - cy) <= 2.2) {
              data[i + j * dims[0] + k * dims[0] * dims[1]] = 2000;
            }
          }
        }
      }
    }
    const aff = [1, 0, 0, origin[0], 0, 1, 0, origin[1], 0, 0, 1, origin[2], 0, 0, 0, 1];
    return makeNiiFile(dims, aff, data, "arch.nii");
  };

  // Lower right 41-48 plus only left 31: Auto must withhold numbering rather than mislabelling 31/41
  const right8PlusLeft1 = [
    [3, 36], [10, 34], [16, 30], [20, 24], [24, 17], [27, 9], [30, 0], [32, -9], [-3, 36],
  ];
  const autoUneven = await analyze(
    { image: paintCoords(right8PlusLeft1) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" },
  );
  assert.equal(autoUneven.tables.metrics.rows.length, 9);
  assert.equal(autoUneven.details.midlineReliable, false);
  assert.ok(autoUneven.tables.metrics.rows.every((r) => r[1] === null));
  assert.match(autoUneven.note, /manual Midline/i);

  // Mirror: lower left 31-38 plus only right 41 must also be withheld in Auto
  const left8PlusRight1 = right8PlusLeft1.map(([x, y]) => [-x, y]);
  const autoMirror = await analyze(
    { image: paintCoords(left8PlusRight1) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" },
  );
  assert.equal(autoMirror.details.midlineReliable, false);
  assert.ok(autoMirror.tables.metrics.rows.every((r) => r[1] === null));

  // Manual midline X = 0 on the same 8+1 arch recovers exact FDI 41-48 and 31
  const manualUneven = await analyze(
    { image: paintCoords(right8PlusLeft1) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "0" },
  );
  assert.deepEqual(
    manualUneven.tables.metrics.rows.map((r) => r[1]),
    [41, 42, 43, 44, 45, 46, 47, 48, 31],
  );

  // Turned full 16-tooth arch (5 and 15 degrees): never mislabels central incisors as lateral/canine
  const full16 = [
    [3.2, 36], [9.5, 34], [15.5, 30], [20, 24], [24, 17], [27, 9], [30, 0], [32, -9],
    [-3.2, 36], [-9.5, 34], [-15.5, 30], [-20, 24], [-24, 17], [-27, 9], [-30, 0], [-32, -9],
  ];
  for (const deg of [-15, -5, 5, 15]) {
    const rad = (deg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const rotated = full16.map(([x, y]) => [x * c + (y - 16) * s, 16 - x * s + (y - 16) * c]);
    const rotRes = await analyze(
      { image: paintCoords(rotated) },
      { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" },
    );
    const fdis = rotRes.tables.metrics.rows.map((r) => r[1]);
    const allOmitted = fdis.every((v) => v === null);
    const exact16 =
      fdis.length === 16
      && fdis.slice(0, 8).every((v, idx) => v === 41 + idx)
      && fdis.slice(8).every((v, idx) => v === 31 + idx);
    assert.ok(allOmitted || exact16, `expected exact 8+8 or withheld FDI at ${deg} deg, got ${fdis.join(",")}`);
  }

  // Power-of-two width (128x128x16 = 262144 > 65536) with padded column x=0 must not flatten underlay contrast
  const aliasedRes = await analyze(
    { image: paintCoords(full16, { dims: [128, 128, 16], origin: [-64, -64, -8], padCol0: true }) },
    { arch: "lower", threshold: 1500, minimum: 15, separation: 4, midline: "" },
  );
  const bg = aliasedRes.images.teeth.preview.background;
  const airByte = bg[10 + 10 * 128 + 8 * 128 * 128];
  const toothByte = bg[67 + 100 * 128 + 8 * 128 * 128];
  assert.ok(
    toothByte === 255 && airByte < 100,
    `expected non-aliased underlay contrast, got air=${airByte}, tooth=${toothByte}`,
  );
});
