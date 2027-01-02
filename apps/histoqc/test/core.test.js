// Unit tests for HistoQC core pipeline, artifact detectors, filters, morphology,
// TIFF/SVS slide loader (including Aperio layouts, alpha compositing, WhiteIsZero,
// unsupported format rejection), area-weighted resampling, config validation, and outputs.
import assert from "node:assert/strict";
import test from "node:test";
import { decode } from "fast-png";
import {
  rgbChannelStd,
  rgbPixelToHsv,
  rgbPixelToYuv,
  rgbToGray,
  separateStains,
} from "../src/core/color.js";
import {
  boxMeanZeroPad,
  gaussianFilter,
  laplace3x3,
  otsuThreshold,
  sobelSquared,
} from "../src/core/filters.js";
import {
  binaryOpeningDisk,
  countMask,
  diskOffsets,
  fillSmallHoles,
  removeSmallObjects,
} from "../src/core/mask-morphology.js";
import { detectPenMarks } from "../src/core/artifacts.js";
import { runHistoQc } from "../src/core/pipeline.js";
import { APP, PRESETS, SettingsError, validateSettings } from "../src/config.js";
import {
  buildOutputFiles,
  buildReportJson,
  encodeMaskPng,
  formatResultsTsv,
  outputStem,
  sanitizeTsvCell,
} from "../src/outputs.js";
import { loadHistologySlide, parseSlideDescription, resizeRgba } from "../src/slide-loader.js";

/** Build a multi-page uncompressed little-endian TIFF buffer for loader testing. */
function buildCustomTiff(pages) {
  const chunks = [];
  const header = new Uint8Array(8);
  const hv = new DataView(header.buffer);
  header.set([0x49, 0x49, 42, 0]);
  hv.setUint32(4, 8, true);
  chunks.push(header);

  let offset = 8;
  const ifdEntriesList = [];

  for (let p = 0; p < pages.length; p++) {
    const page = pages[p];
    const {
      width,
      height,
      samplesPerPixel = 3,
      bitsPerSample = 8,
      photometric = 2,
      compression = 1,
      sampleFormat = 1,
      extraSamples = null,
      newSubfileType = 0,
      description = null,
      data,
    } = page;

    const bytesPerSample = bitsPerSample / 8;
    const rawBytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const descBytes = description ? new TextEncoder().encode(`${description}\0`) : null;
    const tags = [
      [254, 4, 1, newSubfileType],
      [256, 4, 1, width],
      [257, 4, 1, height],
      [258, 3, samplesPerPixel, bitsPerSample],
      [259, 3, 1, compression],
      [262, 3, 1, photometric],
      ...(descBytes ? [[270, 2, descBytes.length, 0]] : []),
      [273, 4, 1, 0], // StripOffsets (filled below)
      [277, 3, 1, samplesPerPixel],
      [278, 4, 1, height],
      [279, 4, 1, rawBytes.byteLength],
      ...(extraSamples ? [[338, 3, extraSamples.length, extraSamples[0]]] : []),
      [339, 3, samplesPerPixel, sampleFormat],
    ];
    tags.sort((a, b) => a[0] - b[0]);

    const ifdSize = 2 + tags.length * 12 + 4;
    let extraOffset = offset + ifdSize;
    const extraBuffers = [];
    const pushExtra = (buf) => {
      const at = extraOffset;
      const paddedLen = buf.byteLength + (buf.byteLength % 2);
      const padded = new Uint8Array(paddedLen);
      padded.set(buf);
      extraBuffers.push(padded);
      extraOffset += paddedLen;
      return at;
    };

    const resolvedTags = tags.map(([tag, type, count, val]) => {
      if (tag === 258 && count > 1) {
        const b = new Uint8Array(count * 2);
        const dv = new DataView(b.buffer);
        for (let k = 0; k < count; k++) dv.setUint16(k * 2, val, true);
        return [tag, type, count, count <= 2 ? dv.getUint32(0, true) : pushExtra(b), count <= 2];
      }
      if (tag === 339 && count > 1) {
        const b = new Uint8Array(count * 2);
        const dv = new DataView(b.buffer);
        for (let k = 0; k < count; k++) dv.setUint16(k * 2, val, true);
        return [tag, type, count, count <= 2 ? dv.getUint32(0, true) : pushExtra(b), count <= 2];
      }
      if (tag === 270 && descBytes) {
        if (descBytes.length <= 4) {
          const b = new Uint8Array(4);
          b.set(descBytes);
          return [tag, type, count, new DataView(b.buffer).getUint32(0, true), true];
        }
        return [tag, type, count, pushExtra(descBytes), false];
      }
      if (tag === 338 && extraSamples && extraSamples.length > 2) {
        const b = new Uint8Array(extraSamples.length * 2);
        const dv = new DataView(b.buffer);
        extraSamples.forEach((v, idx) => dv.setUint16(idx * 2, v, true));
        return [tag, type, count, pushExtra(b), false];
      }
      return [tag, type, count, val, true];
    });

    const stripOffset = pushExtra(rawBytes);
    const nextIfdOffset = p + 1 < pages.length ? extraOffset : 0;

    const ifd = new Uint8Array(ifdSize);
    const iv = new DataView(ifd.buffer);
    iv.setUint16(0, resolvedTags.length, true);
    resolvedTags.forEach(([tag, type, count, val, inline], idx) => {
      const at = 2 + idx * 12;
      iv.setUint16(at, tag, true);
      iv.setUint16(at + 2, type, true);
      iv.setUint32(at + 4, count, true);
      const finalVal = tag === 273 ? stripOffset : val;
      if (inline && type === 3 && count === 1) iv.setUint16(at + 8, finalVal, true);
      else iv.setUint32(at + 8, finalVal, true);
    });
    iv.setUint32(2 + resolvedTags.length * 12, nextIfdOffset, true);

    chunks.push(ifd, ...extraBuffers);
    ifdEntriesList.push({ bytesPerSample });
    offset = extraOffset;
  }

  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out.buffer;
}

/** Build a deterministic synthetic H&E histology slide (W x H) with controlled artifacts. */
function makeSyntheticSlide(width = 160, height = 160) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    rgba[o] = 245; rgba[o + 1] = 245; rgba[o + 2] = 245; rgba[o + 3] = 255;
  }
  for (let y = 20; y < 140; y++) {
    for (let x = 20; x < 140; x++) {
      const o = (y * width + x) * 4;
      const isNucleus = (x % 4 === 0 || x % 4 === 1) && (y % 4 === 0 || y % 4 === 1);
      if (isNucleus) {
        rgba[o] = 132; rgba[o + 1] = 92; rgba[o + 2] = 172;
      } else {
        rgba[o] = 216; rgba[o + 1] = 148; rgba[o + 2] = 192;
      }
    }
  }
  // 1. Green pen stroke
  for (let y = 28; y < 48; y++) {
    for (let x = 28; x < 48; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 60; rgba[o + 1] = 195; rgba[o + 2] = 145;
    }
  }
  // 2. Blue pen stroke
  for (let y = 28; y < 44; y++) {
    for (let x = 54; x < 70; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 35; rgba[o + 1] = 110; rgba[o + 2] = 225;
    }
  }
  // 3. Red pen stroke
  for (let y = 28; y < 44; y++) {
    for (let x = 76; x < 92; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 220; rgba[o + 1] = 45; rgba[o + 2] = 55;
    }
  }
  // 4. Dark artifact block (rgbStd > 10 and gray < 0.15)
  for (let y = 28; y < 46; y++) {
    for (let x = 100; x < 118; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 42; rgba[o + 1] = 12; rgba[o + 2] = 16;
    }
  }
  // 5. Tissue fold (dark + highly saturated purple-red)
  for (let y = 100; y < 118; y++) {
    for (let x = 28; x < 46; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 95; rgba[o + 1] = 32; rgba[o + 2] = 98;
    }
  }
  // 6. Uniform blurry patch
  for (let y = 92; y < 134; y++) {
    for (let x = 92; x < 134; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 202; rgba[o + 1] = 146; rgba[o + 2] = 186;
    }
  }
  return rgba;
}

test("color conversions match scikit-image rgb2gray, YUV, HSV, and Ruifrok HED deconvolution", () => {
  const rgba = new Uint8ClampedArray([
    255, 255, 255, 255,
    100, 150, 200, 255,
    180, 100, 160, 255,
  ]);
  const gray = rgbToGray(rgba, 3);
  assert.ok(Math.abs(gray[0] - 1.0) < 1e-12);
  const expectedMid = (0.2125 * 100 + 0.7154 * 150 + 0.0721 * 200) / 255;
  assert.ok(Math.abs(gray[1] - expectedMid) < 1e-12);

  const std = rgbChannelStd(rgba, 3);
  assert.equal(std[0], 0);
  assert.ok(Math.abs(std[1] - Math.sqrt((50 * 50 + 50 * 50) / 3)) < 1e-10);

  const [y, u, v] = rgbPixelToYuv(255, 255, 255);
  assert.ok(Math.abs(y - 1.0) < 1e-6);
  assert.ok(Math.abs(u) < 1e-5);
  assert.ok(Math.abs(v) < 1e-5);

  const [h, s, val] = rgbPixelToHsv(0, 255, 0);
  assert.ok(Math.abs(h - 1 / 3) < 1e-9);
  assert.equal(s, 1);
  assert.equal(val, 1);

  const empty = separateStains(rgba, 3, 1, new Uint8Array([0, 0, 0]), { stain: "hed_from_rgb", useMask: true });
  assert.equal(empty.emptyMask, true);
  assert.equal(empty.stats[0].mean, -100);
});

test("morphology primitives match scikit-image disk, 4-connected cleanup, hole filling, and opening", () => {
  assert.equal(diskOffsets(5).length, 81);
  const w = 10;
  const h = 10;
  const mask = new Uint8Array(w * h);
  for (let y = 2; y < 7; y++) {
    for (let x = 2; x < 7; x++) mask[y * w + x] = 1;
  }
  mask[4 * w + 4] = 0;
  mask[0] = 1; mask[1] = 1; mask[10] = 1;

  const filled = fillSmallHoles(mask, w, h, 4);
  assert.equal(filled[4 * w + 4], 1);
  const cleaned = removeSmallObjects(filled, w, h, 5);
  assert.equal(cleaned[0], 0);
  assert.equal(countMask(cleaned), 25);

  const allOnes = new Uint8Array(25).fill(1);
  assert.equal(countMask(binaryOpeningDisk(allOnes, 5, 5, 1)), 25);
});

test("filters compute exact Otsu separation, Laplace, Gaussian, Sobel, and even box mean", () => {
  const bimodal = new Float64Array(100);
  bimodal.fill(0.2, 0, 50);
  bimodal.fill(0.8, 50, 100);
  const t = otsuThreshold(bimodal);
  assert.ok(t > 0.2 && t < 0.8);

  const flat = new Float64Array(49).fill(0.5);
  assert.ok(laplace3x3(flat, 7, 7).every((v) => Math.abs(v) < 1e-12));
  assert.ok(sobelSquared(flat, 7, 7).every((v) => Math.abs(v) < 1e-12));
  assert.ok(gaussianFilter(flat, 7, 7, 2).every((v) => Math.abs(v - 0.5) < 1e-12));

  const imp = new Float64Array(49);
  imp[3 * 7 + 3] = 16;
  const mean = boxMeanZeroPad(imp, 7, 7, 4);
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const expected = y >= 2 && y <= 5 && x >= 2 && x <= 5 ? 1 : 0;
      assert.ok(Math.abs(mean[y * 7 + x] - expected) < 1e-12);
    }
  }
});

test("runHistoQc detects tissue, pen, blur, folds (hard-excluded after hole-fill), dark artifacts, and exports all files", () => {
  const width = 160;
  const height = 160;
  const rgba = makeSyntheticSlide(width, height);
  const run = runHistoQc(
    rgba,
    width,
    height,
    {
      detectPen: true,
      detectBlur: true,
      detectFolds: true,
      detectDark: true,
      removeFatlike: true,
      fillHolesMinSize: 1000,
      blurRadius: 3,
      blurThreshold: 0.08,
      spurDiskRadius: 2,
      finalAreaThreshold: 100,
    },
    { slideInfo: { filename: "synthetic_he.tif", vendor: "generic-tiff", levels: 1, baseWidth: width, baseHeight: height } },
  );

  assert.ok(run.metrics.pixels_to_use > 5000);
  assert.ok(run.penCountsByColor.green >= 300);
  assert.ok(run.penCountsByColor.blue >= 150);
  assert.ok(run.penCountsByColor.red >= 150);

  // Hard exclusion guarantee: ZERO overlap between usable mask and pen or fold masks even with fillHolesMinSize=1000
  let penOverlap = 0;
  let foldOverlap = 0;
  for (let i = 0; i < width * height; i++) {
    if (run.masks.usable[i] && run.masks.pen[i]) penOverlap++;
    if (run.masks.usable[i] && run.masks.fold[i]) foldOverlap++;
  }
  assert.equal(penOverlap, 0, "Pen pixels must never remain in usable mask");
  assert.equal(foldOverlap, 0, "Fold pixels must never be refilled back into usable mask");

  assert.equal(run.masks.dark[35 * width + 108], 1);
  assert.equal(run.masks.fold[108 * width + 35], 1);
  assert.equal(run.masks.blur[112 * width + 112], 1);

  const tsv = formatResultsTsv(run);
  assert.match(tsv, /^#app:\thistoqc\t/);
  assert.match(tsv, /image_bounding_box\tbase_mag\ttype\tlevels\theight\twidth/);
  assert.match(tsv, /fatlike_tissue_removed_num_regions/);
  assert.match(tsv, /synthetic_he\.tif\t/);

  const report = buildReportJson(run);
  assert.equal(report.version, APP.version);
  assert.equal(report.metrics.pixels_to_use, run.metrics.pixels_to_use);

  const maskPng = decode(encodeMaskPng(run.masks.usable, width, height));
  assert.equal(maskPng.width, width);
  assert.equal(maskPng.channels, 1);

  const files = buildOutputFiles(run, rgba);
  assert.equal(files.usableMask.name, "synthetic_he_mask_use.png");
  assert.equal(files.artifactMask.name, "synthetic_he_artifacts_mask.png");
  assert.equal(files.overlay.name, "synthetic_he_qc_overlay.png");
  assert.equal(files.tsv.name, "synthetic_he_histoqc_results.tsv");
  assert.equal(files.json.name, "synthetic_he_histoqc_report.json");
});

test("pen detector does not flag typical blood RBC, brown DAB, or hematoxylin counterstain patches", () => {
  const w = 64;
  const h = 64;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const allOn = new Uint8Array(w * h).fill(1);
  const swatches = [
    [165, 65, 70], // RBC / red blood cell cluster
    [130, 82, 46], // Brown DAB chromogen
    [95, 85, 160], // Hematoxylin violet-blue counterstain
    [215, 145, 185], // Eosin cytoplasm
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y >= 32 ? 2 : 0) + (x >= 32 ? 1 : 0);
      const [r, g, b] = swatches[idx];
      const o = (y * w + x) * 4;
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
    }
  }
  const pen = detectPenMarks(rgba, allOn, w, h, { minArea: 16, dilateSize: 1 });
  assert.equal(countMask(pen.mask), 0, `Expected 0 pen false positives on RBC/DAB/H&E swatches, got ${JSON.stringify(pen.countsByColor)}`);
});

test("slide loader opens Aperio SVS layouts without NewSubfileType=1, composites TIFF alpha onto white, inverts WhiteIsZero, and rejects unsupported TIFFs", async () => {
  // 1. Synthetic Aperio SVS layout: Page 0 (128x96) + Page 1 thumbnail (64x48, NewSubfileType=0) + Page 2 label (80x80)
  const p0 = new Uint8Array(128 * 96 * 3).fill(180);
  const p1 = new Uint8Array(64 * 48 * 3).fill(180);
  const p2 = new Uint8Array(80 * 80 * 3).fill(40);
  const svsBuf = buildCustomTiff([
    { width: 128, height: 96, data: p0, description: "Aperio Image Library v12.0\n128x96 |AppMag = 20|MPP = 0.50" },
    { width: 64, height: 48, data: p1, newSubfileType: 0 },
    { width: 80, height: 80, data: p2, newSubfileType: 0, description: "label 80x80" },
  ]);
  const svsSlide = await loadHistologySlide(svsBuf, { filename: "sample.svs", maxDim: 64 });
  assert.equal(svsSlide.slideInfo.vendor, "aperio");
  assert.equal(svsSlide.slideInfo.levels, 2, "Should keep matching-aspect thumbnail and ignore 80x80 label");
  assert.equal(svsSlide.slideInfo.baseWidth, 128);
  assert.equal(svsSlide.slideInfo.baseMag, 20);
  assert.equal(svsSlide.width, 64);
  assert.equal(svsSlide.height, 48);

  // 2. TIFF with RGBA ExtraSamples=2 (unassociated alpha): fully transparent green band must composite to white (0% pen)
  const rgbaData = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < 64 * 64; i++) {
    const y = Math.floor(i / 64);
    rgbaData[i * 4] = y < 32 ? 20 : 210;
    rgbaData[i * 4 + 1] = y < 32 ? 220 : 140;
    rgbaData[i * 4 + 2] = y < 32 ? 120 : 185;
    rgbaData[i * 4 + 3] = y < 32 ? 0 : 255; // Top half is fully transparent green
  }
  const rgbaTiff = buildCustomTiff([
    { width: 64, height: 64, samplesPerPixel: 4, photometric: 2, extraSamples: [2], data: rgbaData },
  ]);
  const alphaSlide = await loadHistologySlide(rgbaTiff, { filename: "alpha.tif", maxDim: 128 });
  assert.equal(alphaSlide.rgba[0], 255, "Transparent green pixel must composite to white R=255");
  assert.equal(alphaSlide.rgba[1], 255, "Transparent green pixel must composite to white G=255");
  assert.equal(alphaSlide.rgba[2], 255, "Transparent green pixel must composite to white B=255");
  const penOnAlpha = detectPenMarks(alphaSlide.rgba, new Uint8Array(64 * 64).fill(1), 64, 64, { minArea: 16, dilateSize: 1 });
  assert.equal(countMask(penOnAlpha.mask), 0, "Transparent green band must produce 0 pen pixels");

  // 3. WhiteIsZero greyscale TIFF must invert (0 -> 255 white, 255 -> 0 black)
  const wizData = new Uint8Array(32 * 32).fill(0);
  wizData[0] = 255;
  const wizTiff = buildCustomTiff([
    { width: 32, height: 32, samplesPerPixel: 1, photometric: 0, data: wizData },
  ]);
  const wizSlide = await loadHistologySlide(wizTiff, { filename: "white_is_zero.tif", maxDim: 64 });
  assert.equal(wizSlide.rgba[0], 0, "WhiteIsZero 255 must invert to 0");
  assert.equal(wizSlide.rgba[4], 255, "WhiteIsZero 0 must invert to 255");

  // 4. Unsupported TIFFs must throw clear errors rather than producing silent garbage
  const floatTiff = buildCustomTiff([
    { width: 16, height: 16, samplesPerPixel: 3, bitsPerSample: 32, sampleFormat: 3, photometric: 2, data: new Float32Array(16 * 16 * 3).fill(0.5) },
  ]);
  await assert.rejects(() => loadHistologySlide(floatTiff, { filename: "float_rgb.tif" }), /not supported/i);

  const u12in16 = new Uint16Array(16 * 16 * 3).fill(2048);
  const tiff12 = buildCustomTiff([
    { width: 16, height: 16, samplesPerPixel: 3, bitsPerSample: 16, sampleFormat: 1, photometric: 2, data: u12in16 },
  ]);
  await assert.rejects(() => loadHistologySlide(tiff12, { filename: "u12_in_16.tif" }), /12-bit/i);

  const u8in16 = new Uint16Array(16 * 16 * 3).fill(180);
  const tiff8in16 = buildCustomTiff([
    { width: 16, height: 16, samplesPerPixel: 3, bitsPerSample: 16, sampleFormat: 1, photometric: 2, data: u8in16 },
  ]);
  await assert.rejects(() => loadHistologySlide(tiff8in16, { filename: "u8_in_16.tif" }), /8-bit/i);

  const jp2Tiff = buildCustomTiff([
    { width: 16, height: 16, samplesPerPixel: 3, bitsPerSample: 8, compression: 33005, photometric: 2, data: new Uint8Array(16 * 16 * 3).fill(100) },
  ]);
  await assert.rejects(() => loadHistologySlide(jp2Tiff, { filename: "jp2.svs" }), /JPEG 2000/i);

  const ycbcrTiff = buildCustomTiff([
    { width: 16, height: 16, samplesPerPixel: 3, bitsPerSample: 8, compression: 1, photometric: 6, data: new Uint8Array(16 * 16 * 3).fill(128) },
  ]);
  await assert.rejects(() => loadHistologySlide(ycbcrTiff, { filename: "ycbcr_uncomp.tif" }), /chroma subsampling/i);

  const zStackOme = buildCustomTiff([
    {
      width: 16,
      height: 16,
      samplesPerPixel: 3,
      photometric: 2,
      data: new Uint8Array(16 * 16 * 3).fill(128),
      description: '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image><Pixels SizeC="3" SizeZ="4" SizeT="1" DimensionOrder="XYZCT"/></Image></OME>',
    },
  ]);
  await assert.rejects(() => loadHistologySlide(zStackOme, { filename: "zstack.ome.tif" }), /Z-stack/i);

  const planarOme = buildCustomTiff([
    {
      width: 16,
      height: 16,
      samplesPerPixel: 1,
      photometric: 1,
      data: new Uint8Array(16 * 16).fill(128),
      description: '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image><Pixels SizeC="3" SizeZ="1" SizeT="1" DimensionOrder="XYZCT"/></Image></OME>',
    },
  ]);
  await assert.rejects(() => loadHistologySlide(planarOme, { filename: "planar.ome.tif" }), /separate greyscale channel pages/i);
});

test("area-weighted downsampling conserves energy, config rejects blank inputs, and TSV escapes formulas", () => {
  // Non-integer downsampling 15x15 -> 10x10 on a linear horizontal ramp preserves exact mean
  const srcW = 15;
  const srcH = 15;
  const src = new Uint8ClampedArray(srcW * srcH * 4);
  let srcMean = 0;
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      const v = Math.round((x / (srcW - 1)) * 240);
      const o = (y * srcW + x) * 4;
      src[o] = v; src[o + 1] = v; src[o + 2] = v; src[o + 3] = 255;
      srcMean += v;
    }
  }
  srcMean /= srcW * srcH;
  const dst = resizeRgba(src, srcW, srcH, 10, 10);
  let dstMean = 0;
  for (let i = 0; i < 100; i++) dstMean += dst[i * 4];
  dstMean /= 100;
  assert.ok(Math.abs(dstMean - srcMean) < 1.0, `Mean drifted: ${dstMean} vs ${srcMean}`);

  // Metadata parser & stem
  const svsMeta = parseSlideDescription("Aperio Image Library v12.0\n20000x15000 |AppMag = 20|MPP = 0.499", 20000, 15000);
  assert.equal(svsMeta.vendor, "aperio");
  assert.equal(svsMeta.baseMag, 20);
  assert.equal(outputStem("slide.01.ome.tif"), "slide.01");

  // Config validation rejects empty strings (L2) and out-of-range values
  assert.ok(PRESETS.standard && PRESETS.clinical && PRESETS.otsu);
  assert.throws(() => validateSettings({ spurDiskRadius: "" }), SettingsError);
  assert.throws(() => validateSettings({ brightThreshold: "   " }), SettingsError);
  assert.throws(() => validateSettings({ brightThreshold: 1.5 }), SettingsError);

  // TSV formula escaping (L3): string formulas escaped, numeric negatives left untouched
  assert.equal(sanitizeTsvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(sanitizeTsvCell("+SUM(A1:A2)"), "'+SUM(A1:A2)");
  assert.equal(sanitizeTsvCell("@evil.tif"), "'@evil.tif");
  assert.equal(sanitizeTsvCell(-100), "-100");
});

test("runHistoQc supports Otsu mode, smooth/fatlike modules, and AbortSignal cancellation", () => {
  const rgba = makeSyntheticSlide(160, 160);
  const otsuRun = runHistoQc(rgba, 160, 160, {
    tissueMethod: "otsu",
    detectSmoothness: true,
    smoothThreshold: 0.005,
    smoothMinObjectSize: 200,
    removeFatlike: true,
    spurDiskRadius: 2,
    finalAreaThreshold: 100,
  });
  assert.ok(otsuRun.metrics.pixels_to_use > 2000);
  assert.equal(otsuRun.steps[0].module, "LightDarkModule.getIntensityThresholdOtsu");
  assert.equal(otsuRun.masks.smooth[112 * 160 + 112], 1);

  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () => runHistoQc(rgba, 160, 160, {}, { signal: controller.signal }),
    (err) => err.name === "AbortError",
  );

  // Verify HPX stain matrix and 20-bin normalized RGB histogram density integral == 1
  const hpxRun = runHistoQc(rgba, 160, 160, {
    stainMatrix: "hpx_from_rgb",
    spurDiskRadius: 2,
    finalAreaThreshold: 100,
  });
  assert.equal(hpxRun.stainChannels[1], "PAS");
  assert.ok(hpxRun.metrics.deconv_c0_mean > 0);
  const rArea = hpxRun.histogram.r.reduce((s, v) => s + v * hpxRun.histogram.binWidth, 0);
  assert.ok(Math.abs(rArea - 1.0) < 1e-6, `RGB histogram density must integrate to 1, got ${rArea}`);
});
