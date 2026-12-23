import assert from "node:assert/strict";
import test from "node:test";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { soumpasisPhi } from "@neurodesk/frap-kinetics";
import { analyzeFrapBuffers, inspectFrapInput, parseOmePlaneTimes } from "../src/io.js";
import { mapCanvasClickToMoviePixel, niceTicks } from "../src/render.js";
import { parsePreviewCircleRoi, resolveToolbarViewState } from "../src/view-state.js";

function makeSyntheticOmeTiff({ width = 32, height = 32, frames = 24, pxUm = 0.2, dtSec = 0.5 }) {
  const data = new Uint8Array(frames * width * height);
  const cx = 16;
  const cy = 16;
  const r = 4;
  for (let t = 0; t < frames; t++) {
    const rec = t < 4 ? 1.0 : 0.25 + 0.75 * soumpasisPhi((t - 4) * dtSec, 1.8);
    const off = t * width * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = Math.hypot(x - cx, y - cy);
        let val = 8;
        if (d <= 12) val = Math.round(8 + 200 * (d <= r ? rec : 1.0));
        data[off + y * width + x] = val;
      }
    }
  }
  const planesXml = Array.from(
    { length: frames },
    (_, i) => `<Plane TheZ="0" TheC="0" TheT="${i}" DeltaT="${(i * dtSec).toFixed(4)}" DeltaTUnit="s"/>`,
  ).join("");
  const omeXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06">` +
    `<Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="${width}" SizeY="${height}" SizeC="1" SizeZ="1" SizeT="${frames}" PhysicalSizeX="${pxUm}" PhysicalSizeXUnit="µm" PhysicalSizeY="${pxUm}" PhysicalSizeYUnit="µm" TimeIncrement="${dtSec}" TimeIncrementUnit="s">` +
    `<Channel ID="Channel:0:0" SamplesPerPixel="1"/><TiffData IFD="0" PlaneCount="${frames}"/>${planesXml}</Pixels></Image></OME>`;
  return writeTiffStack({ width, height, data, description: omeXml });
}

test("App I/O layer decodes OME-TIFF Plane DeltaT timestamps and exports lossless bitmask TIFF", async () => {
  const tiffBytes = makeSyntheticOmeTiff({});
  const ab = tiffBytes.buffer.slice(tiffBytes.byteOffset, tiffBytes.byteOffset + tiffBytes.byteLength);

  const inspected = await inspectFrapInput({ primaryName: "synthetic_frap.ome.tif", primaryBuffer: ab });
  assert.equal(inspected.sourceKind, "movie");
  assert.equal(inspected.frames, 24);
  assert.equal(inspected.timeSource, "ome_plane_delta_t");
  assert.ok(Math.abs(inspected.pixelSizeUm - 0.2) < 1e-6);

  const out = await analyzeFrapBuffers({
    primaryName: "synthetic_frap.ome.tif",
    primaryBuffer: ab,
    params: {
      roiMode: "circle",
      bleachX: "16",
      bleachY: "16",
      bleachRadiusPx: "4",
      referenceMode: "whole_cell",
      backgroundMode: "auto",
      normalization: "double",
    },
  });
  assert.equal(out.result.bleachFrame, 4);
  assert.equal(out.result.roiSummary.geometryValidForSoumpasis, true);
  assert.ok(out.result.models.soumpasis.diffusionUm2PerSec > 0);
  assert.ok(out.maskTiffBytes instanceof Uint8Array && out.maskTiffBytes.byteLength > 100);
});

test("App I/O layer parses CSV tables, validates ROI mask mismatches, and converts Plane DeltaT units", async () => {
  const xmlMs = `<OME><Image><Pixels><Plane TheZ="0" TheC="0" TheT="0" DeltaT="0" DeltaTUnit="ms"/><Plane TheZ="0" TheC="0" TheT="1" DeltaT="500" DeltaTUnit="ms"/></Pixels></Image></OME>`;
  const ts = parseOmePlaneTimes(xmlMs, 2);
  assert.ok(ts && Math.abs(ts[1] - 0.5) < 1e-12);

  const csv = [
    "time_s,bleach,reference,background",
    ...Array.from({ length: 30 }, (_, i) => {
      const t = i * 0.5;
      const frac = i < 5 ? 1.0 : 0.2 + 0.6 * (1 - Math.exp(-0.25 * (t - 2.5)));
      return `${t},${(1000 * frac + 20).toFixed(4)},${(1000 + 20).toFixed(4)},20`;
    }),
  ].join("\n");
  const csvBuffer = new TextEncoder().encode(csv).buffer;
  const inspectedCsv = await inspectFrapInput({
    primaryName: "curve.csv",
    primaryBuffer: csvBuffer,
  });
  assert.equal(inspectedCsv.sourceKind, "table");
  assert.equal(inspectedCsv.rowCount, 30);
  assert.ok(inspectedCsv.timeSec instanceof Float64Array && inspectedCsv.timeSec.length === 30);
  assert.ok(inspectedCsv.bleach instanceof Float64Array && inspectedCsv.bleach.length === 30);
  assert.ok(inspectedCsv.reference instanceof Float64Array && inspectedCsv.reference.length === 30);
  assert.ok(inspectedCsv.background instanceof Float64Array && inspectedCsv.background.length === 30);

  const out = await analyzeFrapBuffers({
    primaryName: "curve.csv",
    primaryBuffer: csvBuffer,
    params: { normalization: "double", model: "auto" },
  });
  assert.equal(out.result.selectedModel, "single_exp");
  assert.equal(out.maskTiffBytes, null);

  // Dimension-mismatched ROI label mask is rejected clearly
  const movieBytes = makeSyntheticOmeTiff({ width: 32, height: 32, frames: 12 });
  const badMask = writeTiffStack({ width: 16, height: 16, data: new Uint8Array(256) });
  await assert.rejects(
    () =>
      analyzeFrapBuffers({
        primaryName: "m.ome.tif",
        primaryBuffer: movieBytes.buffer.slice(movieBytes.byteOffset, movieBytes.byteOffset + movieBytes.byteLength),
        maskBuffer: badMask.buffer.slice(badMask.byteOffset, badMask.byteOffset + badMask.byteLength),
        params: { roiMode: "mask" },
      }),
    /do not match movie dimensions/i,
  );
});

test("App I/O rejects ImageJ hyperstacks, suppresses D on anisotropic pixels, and rejects non-monotonic Plane DeltaT", async () => {
  // 1. Multi-channel ImageJ hyperstack rejected
  const ijMultiC = writeTiffStack({
    width: 16,
    height: 16,
    data: new Uint8Array(20 * 16 * 16),
    description: "ImageJ=1.54f\nimages=20\nchannels=2\nframes=10\nhyperstack=true\nfinterval=0.2\n",
  });
  await assert.rejects(
    () =>
      analyzeFrapBuffers({
        primaryName: "hyper_c.tif",
        primaryBuffer: ijMultiC.buffer.slice(ijMultiC.byteOffset, ijMultiC.byteOffset + ijMultiC.byteLength),
      }),
    /multi-channel imagej/i,
  );

  // 2. 4D ImageJ hyperstack (slices=2, frames=10) rejected
  const ijMultiZ = writeTiffStack({
    width: 16,
    height: 16,
    data: new Uint8Array(20 * 16 * 16),
    description: "ImageJ=1.54f\nimages=20\nslices=2\nframes=10\nhyperstack=true\nfinterval=0.2\n",
  });
  await assert.rejects(
    () =>
      analyzeFrapBuffers({
        primaryName: "hyper_z.tif",
        primaryBuffer: ijMultiZ.buffer.slice(ijMultiZ.byteOffset, ijMultiZ.byteOffset + ijMultiZ.byteLength),
      }),
    /4d imagej hyperstack/i,
  );

  // 3. Anisotropic OME-TIFF pixels (0.1 x 0.9 um) suppress circular-disk D
  const frames = 20;
  const W = 24;
  const H = 24;
  const data = new Uint8Array(frames * W * H);
  for (let t = 0; t < frames; t++) {
    const rec = t < 4 ? 1.0 : 0.25 + 0.75 * soumpasisPhi((t - 4) * 0.5, 1.2);
    const off = t * W * H;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        data[off + y * W + x] = Math.round(10 + 180 * (Math.hypot(x - 12, y - 12) <= 4 ? rec : 1.0));
      }
    }
  }
  const anisoXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06">` +
    `<Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="${W}" SizeY="${H}" SizeC="1" SizeZ="1" SizeT="${frames}" PhysicalSizeX="0.1" PhysicalSizeXUnit="µm" PhysicalSizeY="0.9" PhysicalSizeYUnit="µm" TimeIncrement="0.5" TimeIncrementUnit="s">` +
    `<Channel ID="Channel:0:0" SamplesPerPixel="1"/><TiffData IFD="0" PlaneCount="${frames}"/></Pixels></Image></OME>`;
  const anisoTiff = writeTiffStack({ width: W, height: H, data, description: anisoXml });
  const rAniso = await analyzeFrapBuffers({
    primaryName: "aniso.ome.tif",
    primaryBuffer: anisoTiff.buffer.slice(anisoTiff.byteOffset, anisoTiff.byteOffset + anisoTiff.byteLength),
    params: { roiMode: "circle", bleachX: "12", bleachY: "12", bleachRadiusPx: "4", referenceMode: "none", backgroundMode: "constant", backgroundConstant: 10, normalization: "single" },
  });
  assert.equal(rAniso.result.roiSummary.geometryValidForSoumpasis, false);
  assert.equal(rAniso.result.models.soumpasis.diffusionUm2PerSec, null);

  // 4. Non-monotonic Plane DeltaT throws explicitly
  const badDeltaXml = `<OME><Image><Pixels><Plane TheZ="0" TheC="0" TheT="0" DeltaT="1.0" DeltaTUnit="s"/><Plane TheZ="0" TheC="0" TheT="1" DeltaT="0.5" DeltaTUnit="s"/></Pixels></Image></OME>`;
  assert.throws(() => parseOmePlaneTimes(badDeltaXml, 2), /not strictly increasing/i);
});

test("View state auto-switches movies to Movie & ROIs with frame slider and previews CSV tables in Recovery", () => {
  const moviePreRun = resolveToolbarViewState({
    activeView: "recovery",
    hasMovie: true,
    hasTablePreview: false,
    hasAnalysis: false,
  });
  assert.equal(moviePreRun.activeView, "movie");
  assert.equal(moviePreRun.showFrameControl, true);
  assert.equal(moviePreRun.movieDisabled, false);
  assert.equal(moviePreRun.recoveryDisabled, true);
  assert.equal(moviePreRun.metricsDisabled, true);

  const csvPreRun = resolveToolbarViewState({
    activeView: "movie",
    hasMovie: false,
    hasTablePreview: true,
    hasAnalysis: false,
  });
  assert.equal(csvPreRun.activeView, "recovery");
  assert.equal(csvPreRun.showFrameControl, false);
  assert.equal(csvPreRun.recoveryDisabled, false);
  assert.equal(csvPreRun.movieDisabled, true);
  assert.equal(csvPreRun.metricsDisabled, true);

  const moviePostRun = resolveToolbarViewState({
    activeView: "recovery",
    hasMovie: true,
    hasTablePreview: false,
    hasAnalysis: true,
  });
  assert.equal(moviePostRun.activeView, "recovery");
  assert.equal(moviePostRun.recoveryDisabled, false);
  assert.equal(moviePostRun.movieDisabled, false);
  assert.equal(moviePostRun.metricsDisabled, false);
  assert.equal(moviePostRun.showFrameControl, false);

  assert.deepEqual(
    parsePreviewCircleRoi({ roiMode: "circle", bleachX: "48.5", bleachY: "32", bleachRadiusPx: "10" }),
    { x: 48.5, y: 32, radiusPx: 10 },
  );
  assert.equal(parsePreviewCircleRoi({ roiMode: "auto", bleachX: "48.5", bleachY: "32", bleachRadiusPx: "10" }), null);
  assert.equal(parsePreviewCircleRoi({ roiMode: "circle", bleachX: "", bleachY: "32", bleachRadiusPx: "10" }), null);
});

test("niceTicks terminates cleanly on constant high-magnitude curves and non-finite bounds", () => {
  // Constant 1e9 table with sub-ULP perturbation used to hang when v + step === v
  const subUlp = niceTicks(1e9 - 0.08e-6, 1e9 + 0.1e-6, 5);
  assert.equal(subUlp.length, 1);
  assert.equal(subUlp[0], 1e9 - 0.08e-6);

  const exactConst = niceTicks(1e9, 1e9, 5);
  assert.deepEqual(exactConst, [1e9]);

  // Magnitude-aware padded constant 1e9 curve produces finite strictly increasing bounded ticks
  const padded = niceTicks(1e9 - 80, 1e9 + 100, 5);
  assert.ok(padded.length >= 2 && padded.length <= 20);
  for (let i = 1; i < padded.length; i++) {
    assert.ok(padded[i] > padded[i - 1], `ticks must strictly increase: ${padded}`);
  }

  assert.deepEqual(niceTicks(Number.NaN, 10), []);
  assert.deepEqual(niceTicks(0, Number.POSITIVE_INFINITY), []);
});

test("mapCanvasClickToMoviePixel scales CSS coordinates into clamped logical canvas space", () => {
  const movieRect = {
    dx: 40,
    dy: 30,
    scale: 2,
    iw: 100,
    ih: 80,
    logicalW: 320,
    logicalH: 260,
  };

  // 1:1 CSS box matching logical canvas size
  const direct = mapCanvasClickToMoviePixel({
    clientX: 10 + 40 + 20.5 * 2,
    clientY: 20 + 30 + 10.5 * 2,
    rect: { left: 10, top: 20, width: 320, height: 260 },
    movieRect,
  });
  assert.ok(direct);
  assert.ok(Math.abs(direct.px - 20) < 1e-9);
  assert.ok(Math.abs(direct.py - 10) < 1e-9);
  assert.equal(direct.ix, 20);
  assert.equal(direct.iy, 10);

  // Narrow viewport where CSS box (160x130) is half the minimum logical canvas (320x260)
  const scaled = mapCanvasClickToMoviePixel({
    clientX: 10 + (40 + 50.5 * 2) * 0.5,
    clientY: 20 + (30 + 40.5 * 2) * 0.5,
    rect: { left: 10, top: 20, width: 160, height: 130 },
    movieRect,
  });
  assert.ok(scaled);
  assert.ok(Math.abs(scaled.px - 50) < 1e-9);
  assert.ok(Math.abs(scaled.py - 40) < 1e-9);
  assert.equal(scaled.ix, 50);
  assert.equal(scaled.iy, 40);

  // Far-edge click stays within [0, iw - 1] and [0, ih - 1]
  const edge = mapCanvasClickToMoviePixel({
    clientX: 40 + 100 * 2 - 0.1,
    clientY: 30 + 80 * 2 - 0.1,
    rect: { left: 0, top: 0, width: 320, height: 260 },
    movieRect,
  });
  assert.ok(edge);
  assert.equal(edge.ix, 99);
  assert.equal(edge.iy, 79);

  // Click outside drawn movie bounds returns null
  assert.equal(
    mapCanvasClickToMoviePixel({
      clientX: 5,
      clientY: 5,
      rect: { left: 0, top: 0, width: 320, height: 260 },
      movieRect,
    }),
    null,
  );
});
