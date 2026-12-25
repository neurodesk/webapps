import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, measure } from "../src/analyze.js";

function makeFakePng(width, height, darkRadius) {
  // Minimal valid 33-byte PNG signature + IHDR header with tag byte storing darkRadius for our test decoder.
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 2;
  bytes[33] = darkRadius;
  return bytes;
}

function withSyntheticRasterGlobals(fn) {
  const prevBitmap = globalThis.createImageBitmap;
  const prevCanvas = globalThis.OffscreenCanvas;
  globalThis.createImageBitmap = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    return {
      width: view.getUint32(16),
      height: view.getUint32(20),
      darkRadius: bytes[33],
      close() {},
    };
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.darkRadius = 0;
    }
    getContext() {
      return {
        drawImage: (bitmap) => {
          this.darkRadius = bitmap.darkRadius;
        },
        getImageData: () => {
          const data = new Uint8ClampedArray(this.width * this.height * 4).fill(255);
          const cy = Math.floor(this.height / 2);
          const centers = this.width >= 40 ? [10, 31] : [Math.floor(this.width / 2)];
          const r2 = this.darkRadius * this.darkRadius;
          for (let y = 0; y < this.height; y++) {
            for (let x = 0; x < this.width; x++) {
              if (centers.some((cx) => (x - cx) ** 2 + (y - cy) ** 2 <= r2)) {
                const k = 4 * (y * this.width + x);
                data[k] = 0;
                data[k + 1] = 0;
                data[k + 2] = 0;
              }
            }
          }
          return { data };
        },
      };
    }
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.createImageBitmap = prevBitmap;
      globalThis.OffscreenCanvas = prevCanvas;
    });
}

test("Photo Follow-up · Compare areas", async () => {
  const data = new Uint8ClampedArray(9 * 9 * 4).fill(255);
  data.fill(0, 4 * 40, 4 * 40 + 3);
  const image = { width: 9, height: 9, data };
  const row = { x: 4, y: 4, radius: 3, px_per_mm: 2 };
  const r = measure(image, row, "dark areas", 125, () => {});
  assert.equal(r.area, 0.25);
  const unscaled = measure(image, { ...row, px_per_mm: "" }, "dark areas", 125, () => {});
  assert.equal(unscaled.count, 1);
  assert.equal(unscaled.area, null);
  assert.throws(() => measure(image, { ...row, px_per_mm: 0 }, "dark areas", 125, () => {}), /scale/);
});

test("Photo Follow-up keeps CSV visit order for Baseline/6 weeks/12 weeks and parses DD/MM/YYYY and semicolon CSVs", async () => {
  await withSyntheticRasterGlobals(async () => {
    const photos = [
      new File([makeFakePng(21, 21, 5)], "day0.png", { type: "image/png" }),
      new File([makeFakePng(21, 21, 3)], "day5.png", { type: "image/png" }),
      new File([makeFakePng(21, 21, 1)], "day9.png", { type: "image/png" }),
    ];
    const csvText = [
      "file,visit,lesion,x,y,radius,px_per_mm",
      "day0.png,Baseline,L1,10,10,8,2",
      "day5.png,6 weeks,L1,10,10,8,2",
      "day9.png,12 weeks,L1,10,10,8,2",
    ].join("\n");
    const result = await analyze(
      { photos, visits: [new File([csvText], "visits.csv")] },
      { mode: "dark areas", threshold: 125 }
    );
    const changes = result.tables.changes.rows;
    assert.deepEqual(
      changes.map((r) => r[1]),
      ["Baseline", "6 weeks", "12 weeks"]
    );
    assert.equal(changes[0][2], "Baseline");
    assert.equal(changes[0][6], 0);
    assert.ok(changes[2][6] < 0);
    assert.match(result.note, /Baseline: Baseline/);

    const semiCsv = [
      "file;visit;lesion;x;y;radius;px_per_mm",
      "day5.png;04/02/2024;L1;10;10;8;2",
      "day0.png;28/01/2024;L1;10;10;8;2",
      "day9.png;11/02/2024;L1;10;10;8;2",
    ].join("\n");
    const dateResult = await analyze(
      { photos, visits: [new File([semiCsv], "semi.csv")] },
      { mode: "dark areas", threshold: 125 }
    );
    assert.deepEqual(
      dateResult.tables.changes.rows.map((r) => r[1]),
      ["28/01/2024", "04/02/2024", "11/02/2024"]
    );
    assert.ok(dateResult.tables.changes.rows[2][6] < 0);

    // Lesion L1 starting at V2 must not make V2 the baseline for L2.
    const twoSpotPhotos = [
      new File([makeFakePng(42, 21, 5)], "day0.png", { type: "image/png" }),
      new File([makeFakePng(42, 21, 3)], "day5.png", { type: "image/png" }),
      new File([makeFakePng(42, 21, 1)], "day9.png", { type: "image/png" }),
    ];
    const lateStartCsv = [
      "file,visit,lesion,x,y,radius,px_per_mm",
      "day5.png,V2,L1,10,10,8,2",
      "day9.png,V3,L1,10,10,8,2",
      "day0.png,V1,L2,31,10,8,2",
      "day5.png,V2,L2,31,10,8,2",
      "day9.png,V3,L2,31,10,8,2",
    ].join("\n");
    const lateResult = await analyze(
      { photos: twoSpotPhotos, visits: [new File([lateStartCsv], "late.csv")] },
      { mode: "dark areas", threshold: 125 }
    );
    const l2Rows = lateResult.tables.changes.rows.filter((r) => r[0] === "L2");
    assert.deepEqual(
      l2Rows.map((r) => r[1]),
      ["V1", "V2", "V3"]
    );
    assert.equal(l2Rows[0][2], "V1");
    assert.ok(l2Rows[2][6] < 0);
  });
});
