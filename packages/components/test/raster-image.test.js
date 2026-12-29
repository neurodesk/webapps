import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decodeRasterImage, orientedRasterDimensions, probeRasterImage, readExifOrientation } from '../src/file-io/raster-image.js';
import { InputTooLargeError } from '../src/file-io/input-limits.js';

function png(width, height, colourType = 2, bitDepth = 8, exif = null) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colourType;
  const rows = Buffer.alloc(height * (1 + width * 3));
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(exif ? [chunk('eXIf', exif)] : []),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

// SOI, an APP1 segment larger than 64 KB, a DQT segment, then SOF2 (progressive).
function jpeg(width, height, appBytes = 70000) {
  const segment = (marker, length) => {
    const out = Buffer.alloc(2 + length);
    out[0] = 0xff;
    out[1] = marker;
    out.writeUInt16BE(length, 2);
    return out;
  };
  const app1 = Buffer.concat(Array.from({ length: Math.ceil(appBytes / 60000) }, () => segment(0xe1, 60000)));
  const sof = segment(0xc2, 17);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xff]), segment(0xdb, 67), sof, Buffer.from([0xff, 0xda, 0, 2])]));
}

test('a PNG header gives its size, bit depth and colour type', () => {
  assert.deepEqual(probeRasterImage(png(1249, 972, 3, 4)), { format: 'png', width: 1249, height: 972, bitDepth: 4, colourType: 3 });
});

test('a JPEG frame header is found by walking segments past large metadata and fill bytes', () => {
  assert.deepEqual(probeRasterImage(jpeg(5184, 3973)), { format: 'jpeg', width: 5184, height: 3973, bitDepth: 8, components: 3 });
  const noFrame = jpeg(10, 10).slice(0, 2 + 2 * 60002);
  assert.throws(() => probeRasterImage(noFrame), /no frame header/);
});

test('other formats are not PNG or JPEG', () => {
  assert.equal(probeRasterImage(new Uint8Array([0x49, 0x49, 42, 0, 8, 0, 0, 0])), null);
});

test('decoding refuses an image from its header before decoding it', async () => {
  const file = new Blob([png(4000, 4000)]);
  await assert.rejects(decodeRasterImage(file, { maxBytes: 4000 * 4000 * 4 - 1 }), InputTooLargeError);
  await assert.rejects(decodeRasterImage(new Blob([new Uint8Array([1, 2, 3])])), /not a PNG or JPEG/);
});

function exifTiff(orientation, littleEndian) {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write(littleEndian ? 'II' : 'MM', 0, 'latin1');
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
  return tiff;
}

function jpegWithExif(width, height, orientation, { littleEndian = true, leadingXmp = false } = {}) {
  const tiff = exifTiff(orientation, littleEndian);
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(2 + exifPayload.length, 2);
  exifPayload.copy(app1, 4);

  const xmpPayload = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x/>', 'latin1');
  const xmp = Buffer.alloc(4 + xmpPayload.length);
  xmp[0] = 0xff;
  xmp[1] = 0xe1;
  xmp.writeUInt16BE(2 + xmpPayload.length, 2);
  xmpPayload.copy(xmp, 4);

  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;

  return new Uint8Array(Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...(leadingXmp ? [xmp] : []),
    app1,
    sof,
    Buffer.from([0xff, 0xda, 0, 2]),
  ]));
}

test('PNG eXIf uses the TIFF orientation within its chunk only', () => {
  for (const [orientation, little, width, height] of [[6, true, 3, 4], [8, false, 3, 4], [3, true, 4, 3]]) {
    const bytes = png(4, 3, 2, 8, exifTiff(orientation, little));
    assert.deepEqual(orientedRasterDimensions(probeRasterImage(bytes), bytes), { width, height, orientation });
  }
  assert.equal(readExifOrientation(png(4, 3)), 1);
  assert.equal(readExifOrientation(png(4, 3, 2, 8, exifTiff(6, true).subarray(0, 20))), 1);
});

test('EXIF orientations 3, 6 and 8 are read from little- and big-endian APP1 segments and swap dimensions for 90-degree rotations', () => {
  assert.equal(readExifOrientation(jpeg(100, 80, 0)), 1);
  assert.equal(readExifOrientation(jpegWithExif(100, 80, 3, { littleEndian: true })), 3);
  assert.equal(readExifOrientation(jpegWithExif(100, 80, 6, { littleEndian: false, leadingXmp: true })), 6);
  assert.equal(readExifOrientation(jpegWithExif(100, 80, 8, { littleEndian: true })), 8);

  const rot3 = jpegWithExif(1504, 1129, 3);
  assert.deepEqual(orientedRasterDimensions(probeRasterImage(rot3), rot3), { width: 1504, height: 1129, orientation: 3 });

  const rot6 = jpegWithExif(1504, 1129, 6);
  assert.deepEqual(probeRasterImage(rot6), { format: 'jpeg', width: 1504, height: 1129, bitDepth: 8, components: 3 });
  assert.deepEqual(orientedRasterDimensions(probeRasterImage(rot6), rot6), { width: 1129, height: 1504, orientation: 6 });

  const rot8 = jpegWithExif(1504, 1129, 8, { littleEndian: false });
  assert.deepEqual(orientedRasterDimensions(probeRasterImage(rot8), rot8), { width: 1129, height: 1504, orientation: 8 });
});

test('decodeRasterImage accepts upright EXIF-rotated bitmaps and rejects mismatched sizes', async () => {
  const prevBitmap = globalThis.createImageBitmap;
  const prevCanvas = globalThis.OffscreenCanvas;
  const prevDocument = globalThis.document;
  let seenOptions = null;
  let transform;
  let bitmapInput;
  let bitmapSize = { width: 3, height: 4 };
  globalThis.createImageBitmap = async (_blob, options) => {
    seenOptions = options;
    bitmapInput = _blob;
    return { width: bitmapSize.width, height: bitmapSize.height, close() {} };
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        setTransform(...args) { transform = args; },
        drawImage() {},
        getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      };
    }
  };
  try {
    const portrait = new Blob([jpegWithExif(4, 3, 6)]);
    const decoded = await decodeRasterImage(portrait);
    assert.equal(seenOptions.imageOrientation, 'from-image');
    assert.deepEqual([decoded.width, decoded.height], [3, 4]);

    bitmapSize = { width: 4, height: 3 };
    const rotatedPng = await decodeRasterImage(new Blob([png(4, 3, 2, 8, exifTiff(6, true))]));
    assert.deepEqual([rotatedPng.width, rotatedPng.height], [3, 4]);
    assert.deepEqual(transform, [0, 1, -1, 0, 3, 0]);
    assert.deepEqual(new Uint8Array(await bitmapInput.arrayBuffer()), png(4, 3));
    const canvas = new OffscreenCanvas(0, 0);
    globalThis.OffscreenCanvas = undefined;
    globalThis.document = { createElement: () => canvas };
    await decodeRasterImage(new Blob([png(4, 3, 2, 8, exifTiff(3, false))]));
    assert.deepEqual([canvas.width, canvas.height], [4, 3]);
    assert.deepEqual(transform, [-1, 0, 0, -1, 4, 3]);
    await assert.rejects(decodeRasterImage(portrait), /not 3 × 4/);
  } finally {
    globalThis.createImageBitmap = prevBitmap;
    globalThis.OffscreenCanvas = prevCanvas;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
