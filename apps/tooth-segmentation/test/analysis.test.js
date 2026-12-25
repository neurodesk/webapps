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

  // Manual midline at X = 0 on the +6 mm shifted arch warns explicitly about the offset
  const manualRes = await analyze(
    { image: makeNiiFile([nx, ny, nz], shift6Aff, data) },
    { arch: "lower", threshold: 1500, minimum: 10, separation: 4, midlineMode: "manual", midline: 0 },
  );
  assert.match(manualRes.note, /Warning: manual midline X = 0\.0 mm is offset/i);
});
