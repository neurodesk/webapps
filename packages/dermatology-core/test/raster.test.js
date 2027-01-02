// Offline unit tests for @neurodesk/dermatology-core/raster:
// PNG/JPEG decoding, tRNS, 1-bit Adam7, CRC validation, 8/16-bit gAMA -> sRGB,
// strict ICC RGB/GRAY primaries & TRC validation, cHRM validation, and EXIF orientation 1..8.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { encode as encodePng } from "fast-png";
import jpeg from "jpeg-js";
import {
  applyExifOrientation,
  decodeRasterBytes,
  readRasterImageFile,
} from "../src/raster.js";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildCustomPng({ width, height, depth, colorType, interlace = 0 }, extraChunks, rawScanlines) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    ...extraChunks,
    pngChunk("IDAT", deflateSync(rawScanlines)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const SRGB_PRIMARIES = {
  rXYZ: [0.4361, 0.2225, 0.0139],
  gXYZ: [0.3851, 0.7169, 0.0971],
  bXYZ: [0.1431, 0.0606, 0.7141],
};
const ADOBE_RGB_PRIMARIES = {
  rXYZ: [0.6097, 0.3111, 0.0195],
  gXYZ: [0.2053, 0.6257, 0.0609],
  bXYZ: [0.1492, 0.0632, 0.7446],
};

function makeXyzTag([x, y, z]) {
  const buf = Buffer.alloc(20);
  buf.write("XYZ ", 0, "ascii");
  buf.writeInt32BE(Math.round(x * 65536), 8);
  buf.writeInt32BE(Math.round(y * 65536), 12);
  buf.writeInt32BE(Math.round(z * 65536), 16);
  return buf;
}

function makeSrgbParaType3Tag() {
  const buf = Buffer.alloc(32);
  buf.write("para", 0, "ascii");
  buf.writeUInt16BE(3, 8);
  buf.writeInt32BE(Math.round(2.4 * 65536), 12);
  buf.writeInt32BE(Math.round((1 / 1.055) * 65536), 16);
  buf.writeInt32BE(Math.round((0.055 / 1.055) * 65536), 20);
  buf.writeInt32BE(Math.round((1 / 12.92) * 65536), 24);
  buf.writeInt32BE(Math.round(0.04045 * 65536), 28);
  return buf;
}

function makeSrgbCurvLutTag(count = 256) {
  const buf = Buffer.alloc(12 + count * 2);
  buf.write("curv", 0, "ascii");
  buf.writeUInt32BE(count, 8);
  for (let i = 0; i < count; i += 1) {
    const u = i / (count - 1);
    const lin = u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
    buf.writeUInt16BE(Math.round(lin * 65535), 12 + i * 2);
  }
  return buf;
}

function makePureGammaCurvTag(gamma = 2.2) {
  const buf = Buffer.alloc(14);
  buf.write("curv", 0, "ascii");
  buf.writeUInt32BE(1, 8);
  buf.writeUInt16BE(Math.round(gamma * 256), 12);
  return buf;
}

function makePureGammaParaType0Tag(gamma = 2.2) {
  const buf = Buffer.alloc(16);
  buf.write("para", 0, "ascii");
  buf.writeUInt16BE(0, 8);
  buf.writeInt32BE(Math.round(gamma * 65536), 12);
  return buf;
}

function makeFakeIccProfile(
  description,
  { colorSpace = "RGB ", primaries = SRGB_PRIMARIES, trcTag = makeSrgbParaType3Tag() } = {},
) {
  const descAscii = Buffer.from(`${description}\0`, "ascii");
  const descTag = Buffer.alloc(12 + descAscii.length);
  descTag.write("desc", 0, "ascii");
  descTag.writeUInt32BE(descAscii.length, 8);
  descAscii.copy(descTag, 12);

  const entries = [["desc", descTag]];
  if (primaries) {
    entries.push(["rXYZ", makeXyzTag(primaries.rXYZ)]);
    entries.push(["gXYZ", makeXyzTag(primaries.gXYZ)]);
    entries.push(["bXYZ", makeXyzTag(primaries.bXYZ)]);
  }
  if (trcTag) {
    if (colorSpace.trim() === "GRAY") {
      entries.push(["kTRC", trcTag]);
    } else {
      entries.push(["rTRC", trcTag]);
      entries.push(["gTRC", trcTag]);
      entries.push(["bTRC", trcTag]);
    }
  }

  const headerSize = 128;
  const tableSize = 4 + entries.length * 12;
  let offset = headerSize + tableSize;
  const aligned = entries.map(([sig, data]) => {
    const start = offset;
    const padded = Buffer.alloc(Math.ceil(data.length / 4) * 4);
    data.copy(padded);
    offset += padded.length;
    return { sig, start, size: data.length, padded };
  });

  const buf = Buffer.alloc(offset);
  buf.writeUInt32BE(offset, 0);
  buf.write(colorSpace.padEnd(4, " "), 16, "ascii");
  buf.write("acsp", 36, "ascii");
  buf.writeUInt32BE(aligned.length, 128);
  aligned.forEach((entry, idx) => {
    const pos = 132 + idx * 12;
    buf.write(entry.sig, pos, "ascii");
    buf.writeUInt32BE(entry.start, pos + 4);
    buf.writeUInt32BE(entry.size, pos + 8);
    entry.padded.copy(buf, entry.start);
  });
  return buf;
}

function injectJpegSegment(jpgBytes, marker, payload) {
  const seg = Buffer.alloc(4 + payload.length);
  seg[0] = 0xff;
  seg[1] = marker;
  seg.writeUInt16BE(payload.length + 2, 2);
  payload.copy(seg, 4);
  return Buffer.concat([jpgBytes.subarray(0, 2), seg, jpgBytes.subarray(2)]);
}

function makeExifOrientationPayload(orientation, { littleEndian = true } = {}) {
  const buf = Buffer.alloc(6 + 8 + 2 + 12 + 4);
  buf.write("Exif\0\0", 0, "ascii");
  const tiff = buf.subarray(6);
  tiff.write(littleEndian ? "II" : "MM", 0, "ascii");
  if (littleEndian) {
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
  } else {
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
  }
  return buf;
}

test("decodeRasterBytes decodes PNG (RGBA, gray) and JPEG and rejects invalid bytes and oversized budgets", () => {
  const rgbaPng = encodePng({
    width: 2,
    height: 2,
    channels: 4,
    depth: 8,
    data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 255, 100, 110, 120, 255]),
  });
  const decRgba = decodeRasterBytes(rgbaPng, { name: "a.png" });
  assert.equal(decRgba.format, "png");
  assert.equal(decRgba.width, 2);
  assert.equal(decRgba.height, 2);
  assert.equal(decRgba.rgba[0], 10);
  assert.equal(decRgba.rgba[7], 128);

  const grayPng = encodePng({ width: 2, height: 1, channels: 1, depth: 8, data: new Uint8Array([50, 200]) });
  const decGray = decodeRasterBytes(grayPng, { name: "g.png" });
  assert.deepEqual(Array.from(decGray.rgba), [50, 50, 50, 255, 200, 200, 200, 255]);

  const jpg = jpeg.encode(
    {
      width: 2,
      height: 2,
      data: Buffer.from([200, 100, 50, 255, 100, 150, 200, 255, 50, 50, 50, 255, 250, 250, 250, 255]),
    },
    95,
  );
  const decJpg = decodeRasterBytes(jpg.data, { name: "b.jpg" });
  assert.equal(decJpg.format, "jpeg");
  assert.equal(decJpg.width, 2);
  assert.equal(decJpg.height, 2);
  assert.equal(decJpg.rgba.length, 16);

  assert.throws(() => decodeRasterBytes(new Uint8Array([1, 2, 3, 4]), { name: "bad.bin" }), /not a PNG or JPEG/);
  assert.throws(() => decodeRasterBytes(rgbaPng, { name: "tiny-limit.png", maxBytes: 8 }), /limit|large|exceed/i);
});

test("decodeRasterBytes handles indexed+tRNS, RGB+tRNS, gray+tRNS, 1-bit Adam7 PNGs and rejects bad CRCs", () => {
  const indexedPng = buildCustomPng(
    { width: 2, height: 1, depth: 8, colorType: 3 },
    [pngChunk("PLTE", Buffer.from([255, 0, 0, 0, 255, 0])), pngChunk("tRNS", Buffer.from([0, 255]))],
    Buffer.from([0, 0, 1]),
  );
  const decIdx = decodeRasterBytes(indexedPng, { name: "indexed-trns.png" });
  assert.deepEqual(Array.from(decIdx.rgba), [255, 0, 0, 0, 0, 255, 0, 255]);

  const trnsRgb = Buffer.alloc(6);
  trnsRgb.writeUInt16BE(10, 0);
  trnsRgb.writeUInt16BE(20, 2);
  trnsRgb.writeUInt16BE(30, 4);
  const rgbTrnsPng = buildCustomPng(
    { width: 2, height: 1, depth: 8, colorType: 2 },
    [pngChunk("tRNS", trnsRgb)],
    Buffer.from([0, 10, 20, 30, 40, 50, 60]),
  );
  const decRgbTrns = decodeRasterBytes(rgbTrnsPng, { name: "rgb-trns.png" });
  assert.equal(decRgbTrns.rgba[3], 0);
  assert.deepEqual(Array.from(decRgbTrns.rgba.subarray(4, 8)), [40, 50, 60, 255]);

  const trnsGray = Buffer.alloc(2);
  trnsGray.writeUInt16BE(77, 0);
  const grayTrnsPng = buildCustomPng(
    { width: 2, height: 1, depth: 8, colorType: 0 },
    [pngChunk("tRNS", trnsGray)],
    Buffer.from([0, 77, 200]),
  );
  const decGrayTrns = decodeRasterBytes(grayTrnsPng, { name: "gray-trns.png" });
  assert.equal(decGrayTrns.rgba[3], 0);
  assert.deepEqual(Array.from(decGrayTrns.rgba.subarray(4, 8)), [200, 200, 200, 255]);

  const adam7Scanlines = Buffer.from([0, 0x80, 0, 0x00, 0, 0x40, 0, 0x00, 0, 0x00, 0, 0x00, 0, 0x00]);
  const adam7Png = buildCustomPng(
    { width: 4, height: 4, depth: 1, colorType: 0, interlace: 1 },
    [],
    adam7Scanlines,
  );
  const decAdam7 = decodeRasterBytes(adam7Png, { name: "adam7-1bit.png" });
  assert.equal(decAdam7.width, 4);
  assert.equal(decAdam7.height, 4);
  assert.equal(decAdam7.rgba[(0 * 4 + 0) * 4], 255);
  assert.equal(decAdam7.rgba[(0 * 4 + 2) * 4], 0);
  assert.equal(decAdam7.rgba[(2 * 4 + 0) * 4], 0);
  assert.equal(decAdam7.rgba[(2 * 4 + 2) * 4], 255);

  const corrupt = Buffer.from(indexedPng);
  const idatIdx = corrupt.indexOf(Buffer.from("IDAT", "ascii"));
  const idatLen = corrupt.readUInt32BE(idatIdx - 4);
  corrupt[idatIdx + 4 + idatLen] ^= 0xff;
  assert.throws(() => decodeRasterBytes(corrupt, { name: "corrupt-crc.png" }), /CRC|crc/i);
});

test("decodeRasterBytes converts PNG gAMA (8-bit and 16-bit) to sRGB and enforces ICC/cHRM validation", () => {
  const gamaData = Buffer.alloc(4);
  gamaData.writeUInt32BE(100000, 0);
  const linearPng = buildCustomPng(
    { width: 1, height: 1, depth: 8, colorType: 6 },
    [pngChunk("gAMA", gamaData)],
    Buffer.from([0, 128, 128, 128, 200]),
  );
  const decLin = decodeRasterBytes(linearPng, { name: "linear.png" });
  assert.equal(decLin.gammaApplied, 1);
  assert.ok(decLin.rgba[0] >= 186 && decLin.rgba[0] <= 190);
  assert.equal(decLin.rgba[3], 200);

  const gama45455 = Buffer.alloc(4);
  gama45455.writeUInt32BE(45455, 0);
  const darkGammaPng = buildCustomPng(
    { width: 1, height: 1, depth: 8, colorType: 6 },
    [pngChunk("gAMA", gama45455)],
    Buffer.from([0, 16, 16, 16, 255]),
  );
  const decDarkGamma = decodeRasterBytes(darkGammaPng, { name: "gamma45455.png" });
  assert.equal(decDarkGamma.gammaApplied, 0.45455);
  assert.equal(decDarkGamma.rgba[0], 7);

  const row16 = Buffer.alloc(9);
  row16[0] = 0;
  row16.writeUInt16BE(128, 1);
  row16.writeUInt16BE(128, 3);
  row16.writeUInt16BE(128, 5);
  row16.writeUInt16BE(65535, 7);
  const linear16Png = buildCustomPng(
    { width: 1, height: 1, depth: 16, colorType: 6 },
    [pngChunk("gAMA", gamaData)],
    row16,
  );
  const decLin16 = decodeRasterBytes(linear16Png, { name: "linear16.png" });
  assert.equal(decLin16.gammaApplied, 1);
  assert.equal(decLin16.rgba[0], 6);

  const makeIccpPng = (keyword, profile, { colorType = 2, scanline = Buffer.from([0, 100, 100, 100]) } = {}) =>
    buildCustomPng(
      { width: 1, height: 1, depth: 8, colorType },
      [pngChunk("iCCP", Buffer.concat([Buffer.from(`${keyword}\0`, "ascii"), Buffer.from([0]), deflateSync(profile)]))],
      scanline,
    );
  const makeGrayIccpPng = (keyword, profile) =>
    makeIccpPng(keyword, profile, { colorType: 0, scanline: Buffer.from([0, 100]) });

  const disguisedAdobeProfile = makeFakeIccProfile("sRGB", { primaries: ADOBE_RGB_PRIMARIES });
  assert.throws(() => decodeRasterBytes(makeIccpPng("sRGB", disguisedAdobeProfile), { name: "disguised-adobe.png" }), /non-sRGB ICC/);

  const missingTrcProfile = makeFakeIccProfile("sRGB IEC61966-2.1", { primaries: SRGB_PRIMARIES, trcTag: null });
  assert.throws(() => decodeRasterBytes(makeIccpPng("sRGB", missingTrcProfile), { name: "missing-trc.png" }), /transfer curve/);

  const pureCurvProfile = makeFakeIccProfile("sRGB IEC61966-2.1", {
    primaries: SRGB_PRIMARIES,
    trcTag: makePureGammaCurvTag(2.2),
  });
  assert.throws(() => decodeRasterBytes(makeIccpPng("sRGB", pureCurvProfile), { name: "pure-curv.png" }), /transfer curve/);

  const pureParaProfile = makeFakeIccProfile("sRGB IEC61966-2.1", {
    primaries: SRGB_PRIMARIES,
    trcTag: makePureGammaParaType0Tag(2.2),
  });
  assert.throws(() => decodeRasterBytes(makeIccpPng("sRGB", pureParaProfile), { name: "pure-para.png" }), /transfer curve/);

  const linear2CurvTag = Buffer.alloc(16);
  linear2CurvTag.write("curv", 0, "ascii");
  linear2CurvTag.writeUInt32BE(2, 8);
  linear2CurvTag.writeUInt16BE(0, 12);
  linear2CurvTag.writeUInt16BE(65535, 14);
  const linear2RgbProfile = makeFakeIccProfile("sRGB IEC61966-2.1", {
    primaries: SRGB_PRIMARIES,
    trcTag: linear2CurvTag,
  });
  assert.throws(() => decodeRasterBytes(makeIccpPng("sRGB", linear2RgbProfile), { name: "linear2-rgb.png" }), /transfer curve/);

  const linear2GrayProfile = makeFakeIccProfile("sRGB Gray", {
    colorSpace: "GRAY",
    primaries: null,
    trcTag: linear2CurvTag,
  });
  assert.throws(() => decodeRasterBytes(makeGrayIccpPng("sRGB", linear2GrayProfile), { name: "linear2-gray.png" }), /non-sRGB ICC/);

  const srgbGrayProfile = makeFakeIccProfile("sRGB Gray", {
    colorSpace: "GRAY",
    primaries: null,
    trcTag: makeSrgbParaType3Tag(),
  });
  assert.deepEqual([...decodeRasterBytes(makeGrayIccpPng("sRGB", srgbGrayProfile), { name: "srgb-gray.png" }).rgba], [100, 100, 100, 255]);

  const p3Profile = makeFakeIccProfile("Display P3", { primaries: ADOBE_RGB_PRIMARIES });
  assert.throws(() => decodeRasterBytes(makeIccpPng("Display P3", p3Profile), { name: "p3.png" }), /non-sRGB ICC/);

  const srgbParaProfile = makeFakeIccProfile("sRGB IEC61966-2.1", {
    primaries: SRGB_PRIMARIES,
    trcTag: makeSrgbParaType3Tag(),
  });
  assert.equal(decodeRasterBytes(makeIccpPng("sRGB", srgbParaProfile), { name: "srgb-para.png" }).rgba[0], 100);

  const srgbCurvProfile = makeFakeIccProfile("sRGB IEC61966-2.1", {
    primaries: SRGB_PRIMARIES,
    trcTag: makeSrgbCurvLutTag(256),
  });
  assert.equal(decodeRasterBytes(makeIccpPng("sRGB", srgbCurvProfile), { name: "srgb-curv.png" }).rgba[0], 100);

  const makeChrm = (vals) => {
    const buf = Buffer.alloc(32);
    vals.forEach((v, i) => buf.writeUInt32BE(Math.round(v * 100000), i * 4));
    return buf;
  };
  const smpteCPng = buildCustomPng(
    { width: 1, height: 1, depth: 8, colorType: 2 },
    [pngChunk("cHRM", makeChrm([0.3127, 0.329, 0.63, 0.34, 0.31, 0.595, 0.155, 0.07]))],
    Buffer.from([0, 100, 100, 100]),
  );
  assert.throws(() => decodeRasterBytes(smpteCPng, { name: "smpte-c.png" }), /non-sRGB chromaticities/);

  const srgbChrmPng = buildCustomPng(
    { width: 1, height: 1, depth: 8, colorType: 2 },
    [pngChunk("cHRM", makeChrm([0.3127, 0.329, 0.64, 0.33, 0.3, 0.6, 0.15, 0.06]))],
    Buffer.from([0, 100, 100, 100]),
  );
  assert.equal(decodeRasterBytes(srgbChrmPng, { name: "srgb-chrm.png" }).rgba[0], 100);

  const baseJpg = jpeg.encode({ width: 16, height: 8, data: Buffer.alloc(16 * 8 * 4, 180) }, 95).data;
  const app2P3 = Buffer.concat([Buffer.from("ICC_PROFILE\0", "ascii"), Buffer.from([1, 1]), p3Profile]);
  const p3Jpg = injectJpegSegment(baseJpg, 0xe2, app2P3);
  assert.throws(() => decodeRasterBytes(p3Jpg, { name: "p3.jpg" }), /non-sRGB ICC/);
});

test("decodeRasterBytes and readRasterImageFile apply JPEG EXIF orientation and cover all 8 orientations", async () => {
  const landRgba = Buffer.alloc(16 * 8 * 4);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const o = (y * 16 + x) * 4;
      const isLeft = x < 8;
      landRgba[o] = isLeft ? 240 : 20;
      landRgba[o + 1] = 20;
      landRgba[o + 2] = isLeft ? 20 : 240;
      landRgba[o + 3] = 255;
    }
  }
  const landJpg = jpeg.encode({ width: 16, height: 8, data: landRgba }, 98).data;
  const rotJpg = injectJpegSegment(landJpg, 0xe1, makeExifOrientationPayload(6, { littleEndian: true }));

  const dir = await mkdtemp(join(tmpdir(), "derm-core-raster-"));
  try {
    const filePath = join(dir, "rot6.jpg");
    await writeFile(filePath, rotJpg);
    const decoded = await readRasterImageFile(filePath);
    assert.equal(decoded.name, "rot6.jpg");
    assert.equal(decoded.size, rotJpg.byteLength);
    assert.equal(decoded.exifOrientation, 6);
    assert.equal(decoded.width, 8);
    assert.equal(decoded.height, 16);
    const topPx = (2 * 8 + 4) * 4;
    const botPx = (13 * 8 + 4) * 4;
    assert.ok(decoded.rgba[topPx] > 180 && decoded.rgba[topPx + 2] < 80);
    assert.ok(decoded.rgba[botPx + 2] > 180 && decoded.rgba[botPx] < 80);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Verify big-endian EXIF Orientation 8 (270° CW / 90° CCW) puts red at bottom.
  const rot8Jpg = injectJpegSegment(landJpg, 0xe1, makeExifOrientationPayload(8, { littleEndian: false }));
  const dec8 = decodeRasterBytes(rot8Jpg, { name: "rot8.jpg" });
  assert.equal(dec8.exifOrientation, 8);
  assert.equal(dec8.width, 8);
  assert.equal(dec8.height, 16);
  assert.ok(dec8.rgba[(13 * 8 + 4) * 4] > 180);

  // Verify applyExifOrientation pixel mapping for orientations 1..8 on a 2x1 marker image.
  const marker = new Uint8ClampedArray([10, 0, 0, 255, 20, 0, 0, 255]);
  for (let o = 1; o <= 8; o++) {
    const res = applyExifOrientation(marker, 2, 1, o);
    assert.equal(res.width, o >= 5 ? 1 : 2);
    assert.equal(res.height, o >= 5 ? 2 : 1);
  }
  assert.equal(applyExifOrientation(marker, 2, 1, 2).rgba[0], 20);
  assert.equal(applyExifOrientation(marker, 2, 1, 3).rgba[0], 20);
  assert.equal(applyExifOrientation(marker, 2, 1, 5).rgba[0], 10);
  assert.equal(applyExifOrientation(marker, 2, 1, 7).rgba[0], 20);
});
