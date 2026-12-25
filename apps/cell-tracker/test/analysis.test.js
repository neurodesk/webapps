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

test("Binary 0/255 masks warn, while a single connected cell labelled 1 does not warn", async () => {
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
  assert.match(result.note, /at least 2 separate regions/);

  const oneRealCell = [
    makeTiffFile("cell_t000.tif", 12, 12, [makePlane(12, 12, [[4, 4, 1], [5, 4, 1]])]),
    makeTiffFile("cell_t001.tif", 12, 12, [makePlane(12, 12, [[5, 4, 1], [6, 4, 1]])]),
  ];
  const singleRes = await analyze(
    { frames: oneRealCell },
    { distance: 10, radius: 20, units: "pixels", pixel: 1, interval: 1 }
  );
  assert.equal(singleRes.details.binaryMaskSuspected, false);
  assert.doesNotMatch(singleRes.note, /binary mask/i);
});

test("Date and clock-time frame names are not treated as gaps, and ImageJ Z/channel stacks warn or refuse", async () => {
  const hhmm = analyzeFrameNumbers(["m_1040.tif", "m_1050.tif", "m_1100.tif", "m_1110.tif"].map((name) => ({ name })));
  assert.deepEqual(hhmm.dtSteps, [1, 1, 1, 1]);
  assert.equal(hhmm.warning, null);
  assert.equal(hhmm.reading, "clock-time");

  const halfHour = analyzeFrameNumbers(["m_0000.tif", "m_0030.tif", "m_0100.tif", "m_0130.tif"].map((name) => ({ name })));
  assert.deepEqual(halfHour.dtSteps, [1, 1, 1, 1]);
  assert.equal(halfHour.warning, null);
  assert.equal(halfHour.reading, "clock-time");

  // Evenly spaced 4-digit and 6-digit integers must remain frame numbers, not clock rollovers.
  const even4 = analyzeFrameNumbers(["t0000.tif", "t0050.tif", "t0100.tif"].map((name) => ({ name })));
  assert.deepEqual(even4.dtSteps, [1, 1, 1]);
  assert.equal(even4.missingCount, 0);
  assert.equal(even4.warning, null);
  assert.equal(even4.reading, "frame-numbers");

  const even6 = analyzeFrameNumbers(["t000000.tif", "t000050.tif", "t000100.tif"].map((name) => ({ name })));
  assert.deepEqual(even6.dtSteps, [1, 1, 1]);
  assert.equal(even6.missingCount, 0);
  assert.equal(even6.warning, null);
  assert.equal(even6.reading, "frame-numbers");

  const gap50 = analyzeFrameNumbers(["t0000.tif", "t0050.tif", "t0150.tif"].map((name) => ({ name })));
  assert.deepEqual(gap50.dtSteps, [1, 1, 2]);
  assert.equal(gap50.missingCount, 1);
  assert.deepEqual(gap50.missingNumbers, ["0100"]);
  assert.equal(gap50.reading, "frame-numbers");

  // Midnight rollover (HHMM and HHMMSS) works directly and through analyze().
  const midnight = analyzeFrameNumbers(["m_2330.tif", "m_0000.tif", "m_0030.tif"].map((name) => ({ name })));
  assert.deepEqual(midnight.dtSteps, [1, 1, 1]);
  assert.equal(midnight.warning, null);
  assert.equal(midnight.reading, "clock-time");

  const midnightSec = analyzeFrameNumbers(["m_235930.tif", "m_000000.tif", "m_000030.tif"].map((name) => ({ name })));
  assert.deepEqual(midnightSec.dtSteps, [1, 1, 1]);
  assert.equal(midnightSec.warning, null);
  assert.equal(midnightSec.reading, "clock-time");

  const midnightFiles = [
    makeTiffFile("m_0030.tif", 12, 12, [makePlane(12, 12, [[6, 5, 1], [10, 10, 2]])]),
    makeTiffFile("m_2330.tif", 12, 12, [makePlane(12, 12, [[2, 5, 1], [10, 10, 2]])]),
    makeTiffFile("m_0000.tif", 12, 12, [makePlane(12, 12, [[4, 5, 1], [10, 10, 2]])]),
  ];
  const midRes = await analyze(
    { frames: midnightFiles },
    { distance: 5, radius: 20, units: "pixels", pixel: 1, interval: 1 }
  );
  assert.equal(midRes.details.frameNumberReading, "clock-time");
  assert.match(midRes.note, /clock times \(HHMM\)/);
  assert.deepEqual(
    midRes.tables.metrics.rows.filter((r) => r[2] === 1).map((r) => r[1]),
    ["m_2330.tif", "m_0000.tif", "m_0030.tif"]
  );

  const ymd = analyzeFrameNumbers(
    ["m_20230130.tif", "m_20230131.tif", "m_20230201.tif", "m_20230202.tif"].map((name) => ({ name }))
  );
  assert.deepEqual(ymd.dtSteps, [1, 1, 1, 1]);
  assert.equal(ymd.warning, null);
  assert.equal(ymd.reading, "calendar-date");

  const dtSec = analyzeFrameNumbers(
    ["f_20230131235957.tif", "f_20230131235958.tif", "f_20230201000000.tif"].map((name) => ({ name }))
  );
  assert.deepEqual(dtSec.dtSteps, [1, 1, 2]);
  assert.equal(dtSec.missingCount, 1);

  const makeDescribed = (name, pages, desc) => {
    const data = new Uint16Array(12 * 12 * pages);
    for (let p = 0; p < pages; p++) {
      data.set(makePlane(12, 12, [[2 + p, 2, 1], [9, 9, 2]]), p * 144);
    }
    return new File([writeTiffStack({ width: 12, height: 12, data, description: desc })], name, { type: "image/tiff" });
  };

  const zStack = makeDescribed("z.tif", 3, "ImageJ=1.54\nimages=3\nslices=3\nhyperstack=true\n");
  const zRes = await analyze(
    { frames: [zStack] },
    { distance: 5, radius: 20, units: "pixels", pixel: 1, interval: 1 }
  );
  assert.match(zRes.note, /slices=3.*pages read as time/);

  const multiChan = makeDescribed("c.tif", 4, "ImageJ=1.54\nimages=4\nchannels=2\nframes=2\nhyperstack=true\n");
  await assert.rejects(
    analyze({ frames: [multiChan] }, { distance: 5, radius: 20, units: "pixels", pixel: 1, interval: 1 }),
    /2 channels/
  );
});
