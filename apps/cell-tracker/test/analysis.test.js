import { test } from "node:test";
import assert from "node:assert/strict";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { analyze, analyzeFrameNumbers, link } from "../src/analyze.js";

function makeTiffFile(name, width, height, pagesData) {
  const data = new Uint16Array(width * height * pagesData.length);
  pagesData.forEach((plane, p) => data.set(plane, p * width * height));
  return new File([writeTiffStack({ width, height, data })], name, { type: "image/tiff" });
}

function makePlane(width, height, dots) {
  const plane = new Uint16Array(width * height);
  for (const [x, y, label] of dots) plane[y * width + x] = label;
  return plane;
}

test("Cell Tracker · Track cells", async () => {
  const parent = { id: 1, x: 4, y: 6, area: 10, track: 9, path: 2 };
  const children = [
    { id: 2, x: 3, y: 6, area: 5 },
    { id: 3, x: 5, y: 6, area: 5 },
  ];
  let track = 9;
  link([parent], children, 2, () => ++track);
  assert.deepEqual(
    children.map((c) => [c.track, c.parent]),
    [
      [10, 9],
      [11, 9],
    ]
  );
  const next = [{ id: 21, x: 5, y: 7, area: 5 }];
  link(children, next, 1.5, () => ++track);
  assert.equal(next[0].track, 11);
  assert.equal(next[0].path, 1);
});

test("Missing frame numbers adjust speed across the gap and emit a warning", async () => {
  const files = [
    makeTiffFile("gap_t000.tif", 20, 20, [makePlane(20, 20, [[2, 5, 1], [15, 15, 2]])]),
    makeTiffFile("gap_t001.tif", 20, 20, [makePlane(20, 20, [[4, 5, 1], [15, 15, 2]])]),
    makeTiffFile("gap_t003.tif", 20, 20, [makePlane(20, 20, [[8, 5, 1], [15, 15, 2]])]),
  ];
  const gapInfo = analyzeFrameNumbers(files);
  assert.deepEqual(gapInfo.frameIndices, [0, 1, 3]);
  assert.deepEqual(gapInfo.dtSteps, [1, 1, 2]);
  assert.deepEqual(gapInfo.missingNumbers, ["002"]);

  const result = await analyze(
    { frames: files },
    { distance: 10, radius: 30, units: "calibrated", pixel: 0.5, interval: 10 }
  );
  const cell1Rows = result.tables.metrics.rows.filter((r) => r[2] === 1);
  assert.deepEqual(
    cell1Rows.map((r) => r[0]),
    [0, 1, 3]
  );
  // Frame 1 moves 2 px in 1 step -> (2 * 0.5) / 10 = 0.1 um/s.
  // Frame 3 moves 4 px in 2 steps -> (4 * 0.5) / 20 = 0.1 um/s (not 0.2).
  assert.ok(Math.abs(cell1Rows[1][9] - 0.1) < 1e-9);
  assert.ok(Math.abs(cell1Rows[2][9] - 0.1) < 1e-9);
  assert.match(result.note, /Missing frame number 002/);
});

test("Multi-page TYX label TIFF stack is tracked directly, and single-page TIFF is refused", async () => {
  const stack = makeTiffFile("stack.tif", 12, 12, [
    makePlane(12, 12, [[2, 2, 1], [9, 9, 2]]),
    makePlane(12, 12, [[4, 2, 1], [9, 8, 2]]),
    makePlane(12, 12, [[6, 2, 1], [9, 7, 2]]),
  ]);
  const result = await analyze(
    { frames: [stack] },
    { distance: 5, radius: 20, units: "pixels", pixel: 1, interval: 1 }
  );
  assert.equal(result.details.frameCount, 3);
  assert.equal(result.tables.metrics.rows.length, 6);
  assert.deepEqual(
    result.tables.metrics.rows.filter((r) => r[2] === 1).map((r) => r[0]),
    [0, 1, 2]
  );

  const singlePage = makeTiffFile("only_one.tif", 12, 12, [makePlane(12, 12, [[2, 2, 1]])]);
  await assert.rejects(
    analyze({ frames: [singlePage] }, { distance: 5, radius: 20, units: "pixels", pixel: 1, interval: 1 }),
    /at least 2 frames/
  );
});

test("Binary 0/255 masks trigger a warning naming label 255 and disconnected components", async () => {
  const frames = [
    makeTiffFile("bin_t000.tif", 12, 12, [makePlane(12, 12, [[2, 2, 255], [9, 9, 255]])]),
    makeTiffFile("bin_t001.tif", 12, 12, [makePlane(12, 12, [[3, 2, 255], [9, 8, 255]])]),
  ];
  const result = await analyze(
    { frames },
    { distance: 10, radius: 20, units: "pixels", pixel: 1, interval: 1 }
  );
  assert.equal(result.details.binaryMaskSuspected, true);
  assert.match(result.note, /label 255/);
  assert.match(result.note, /2 separate regions/);
});
