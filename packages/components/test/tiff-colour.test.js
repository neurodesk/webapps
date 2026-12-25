import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openTiffPlanes, readTiffImage } from '../src/file-io/tiff.js';
import { InputTooLargeError } from '../src/file-io/input-limits.js';

// Fixtures from test/fixtures/make_colour_tiff_fixtures.py.
function fixture(name) {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

const ramp = (count, scale) => Array.from({ length: count }, (_, i) => i * scale);

test('an 8-bit deflate RGB image reads interleaved, declaring 300 dpi without calling it a pixel size', async () => {
  const image = await readTiffImage(fixture('colour-rgb-deflate-uint8.tif'));
  assert.equal(image.width, 5);
  assert.equal(image.height, 4);
  assert.equal(image.channels, 3);
  assert.equal(image.bitsPerSample, 8);
  assert.ok(image.data instanceof Uint8Array);
  assert.deepEqual(Array.from(image.data), ramp(60, 4));
  assert.equal(image.pixelSize, null);
  assert.deepEqual(image.declaredSpacing, { x: 1 / 300, y: 1 / 300, z: null, unit: 'inch' });
});

test('a 16-bit RGB image drops its alpha sample and declares pixels per centimetre', async () => {
  const image = await readTiffImage(fixture('colour-rgba-uint16.tif'));
  assert.equal(image.channels, 3);
  assert.equal(image.bitsPerSample, 16);
  assert.equal(image.maxValue, 65535);
  assert.ok(image.data instanceof Uint16Array);
  assert.deepEqual(Array.from(image.data), ramp(36, 1000));
  assert.equal(image.pixelSize, null);
  assert.deepEqual(image.declaredSpacing, { x: 0.002, y: 0.0025, z: null, unit: 'centimeter' });
});

test('three greyscale samples per pixel are a channel stack, refused rather than read as RGB', async () => {
  await assert.rejects(readTiffImage(fixture('colour-minisblack-3samples.tif')), /channel stack/);
});

test('palette images become RGB through their colour map and white-is-zero greyscale is inverted', async () => {
  const palette = await readTiffImage(fixture('colour-palette-uint8.tif'));
  assert.equal(palette.channels, 3);
  const first = Array.from(palette.data.subarray(0, 12));
  const expected = [0, 1, 2, 3].flatMap((i) => [i, 2 * i, 3 * i].map((v) => Math.floor(((Math.floor((v * 257) / 4)) / 65536) * 256)));
  assert.deepEqual(first, expected);
  assert.equal(palette.pixelSize, null);
  const white = await readTiffImage(fixture('colour-miniswhite-uint8.tif'));
  assert.equal(white.channels, 1);
  assert.deepEqual(Array.from(white.data), ramp(20, 10).map((v) => 255 - v));
});

test('reduced-resolution pages are skipped and a stack of full-size pages is refused', async () => {
  const image = await readTiffImage(fixture('colour-rgb-reduced.tif'));
  assert.equal(image.width, 6);
  assert.equal(image.height, 4);
  assert.deepEqual(Array.from(image.data), ramp(72, 2));
  await assert.rejects(readTiffImage(fixture('colour-rgb-two-pages.tif')), /2 full-size pages/);
});

test('an unflagged smaller TIFF page is another image, not a thumbnail', async () => {
  const bytes = fixture('colour-rgb-reduced.tif');
  const view = new DataView(bytes);
  const little = view.getUint16(0) === 0x4949;
  const first = view.getUint32(4, little);
  const second = view.getUint32(first + 2 + 12 * view.getUint16(first, little), little);
  assert.ok(second);
  let found = false;
  for (let i = 0; i < view.getUint16(second, little); i++) {
    const entry = second + 2 + 12 * i;
    if (view.getUint16(entry, little) !== 254) continue;
    view.setUint32(entry + 8, 0, little);
    found = true;
  }
  assert.ok(found);
  await assert.rejects(readTiffImage(bytes), /stack rather than one image/);
});

test('an RGB OME-TIFF reads with its OME pixel size', async () => {
  const image = await readTiffImage(fixture('colour-rgb.ome.tif'));
  assert.equal(image.metadata.kind, 'ome');
  assert.equal(image.channels, 3);
  assert.deepEqual(Array.from(image.data), ramp(60, 3));
  assert.deepEqual(image.pixelSize, { x: 2.5, y: 2.5 });
});

test('an image above the memory budget is refused before decoding', async () => {
  await assert.rejects(readTiffImage(fixture('colour-rgb-deflate-uint8.tif'), { maxBytes: 59 }), InputTooLargeError);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readTiffImage(fixture('colour-rgb-deflate-uint8.tif'), { signal: controller.signal }), { name: 'AbortError' });
});

test('8-bit CMYK converts to RGB and 16-bit CMYK is refused before decoding', async () => {
  const eight = await readTiffImage(fixture('colour-cmyk-uint8.tif'));
  assert.equal(eight.channels, 3);
  const [red, green, black] = [0, 1, 2].map((i) => Array.from(eight.data.subarray(3 * i, 3 * i + 3)));
  assert.ok(red[0] > 250 && red[1] === 0 && red[2] === 0, `red ${red}`);
  assert.ok(green[1] > 250 && green[0] === 0 && green[2] === 0, `green ${green}`);
  assert.deepEqual(black, [0, 0, 0]);
  await assert.rejects(readTiffImage(fixture('colour-cmyk-uint16.tif')), /16-bit CMYK TIFF cannot be converted/);
});

function buildYcbcrTiff({ width, height, pixels, subsampling = [1, 1] }) {
  const ifdOffset = 8;
  const tags = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, 3, 0], // BitsPerSample [8,8,8]
    [259, 3, 1, 1], // Uncompressed
    [262, 3, 1, 6], // YCbCr
    [273, 4, 1, 0], // StripOffsets
    [277, 3, 1, 3], // SamplesPerPixel
    [278, 4, 1, height],
    [279, 4, 1, pixels.length],
    [530, 3, 2, (subsampling[1] << 16) | subsampling[0]], // YCbCrSubSampling (2 SHORTs inline)
  ];
  const ifdSize = 2 + tags.length * 12 + 4;
  const bpsOffset = ifdOffset + ifdSize;
  const stripOffset = bpsOffset + 6;
  const out = new Uint8Array(stripOffset + pixels.length);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0], 0);
  view.setUint32(4, ifdOffset, true);
  view.setUint16(ifdOffset, tags.length, true);
  tags.forEach(([tagId, type, count, val], idx) => {
    const at = ifdOffset + 2 + idx * 12;
    view.setUint16(at, tagId, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    if (tagId === 258) view.setUint32(at + 8, bpsOffset, true);
    else if (tagId === 273) view.setUint32(at + 8, stripOffset, true);
    else if (tagId === 530) {
      view.setUint16(at + 8, subsampling[0], true);
      view.setUint16(at + 10, subsampling[1], true);
    } else if (type === 3 && count === 1) view.setUint16(at + 8, val, true);
    else view.setUint32(at + 8, val, true);
  });
  for (let i = 0; i < 3; i += 1) view.setUint16(bpsOffset + i * 2, 8, true);
  out.set(pixels, stripOffset);
  return out.buffer;
}

test('openTiffPlanes converts 8-bit YCbCr and CMYK pages to red, green, blue planes and refuses non-JPEG chroma subsampling', async () => {
  // Neutral grey in YCbCr (Y=100, Cb=128, Cr=128) -> RGB (100, 100, 100); pure red-ish (Y=76, Cb=85, Cr=255).
  const ycbcr = buildYcbcrTiff({ width: 2, height: 1, pixels: new Uint8Array([100, 128, 128, 76, 85, 255]), subsampling: [1, 1] });
  const opened = await openTiffPlanes(ycbcr, { palette: 'index' });
  assert.deepEqual(opened.pages[0].samples, ['red', 'green', 'blue']);
  assert.equal(opened.decodedBytes(), 2 * 1 * 3);
  const [planes] = await opened.readPlanes();
  assert.deepEqual(planes.map((p) => p.kind), ['red', 'green', 'blue']);
  assert.ok(planes.every((p) => p.data instanceof Uint8Array));
  assert.deepEqual([planes[0].data[0], planes[1].data[0], planes[2].data[0]], [100, 100, 100]);
  assert.ok(planes[0].data[1] > 240 && planes[1].data[1] < 15 && planes[2].data[1] < 15);

  const cmyk = await openTiffPlanes(fixture('colour-cmyk-uint8.tif'), { palette: 'index' });
  assert.deepEqual(cmyk.pages[0].samples, ['red', 'green', 'blue']);
  const [cmykPlanes] = await cmyk.readPlanes();
  assert.ok(cmykPlanes[0].data[0] > 250 && cmykPlanes[1].data[0] === 0 && cmykPlanes[2].data[0] === 0);

  const subsampled = buildYcbcrTiff({ width: 2, height: 2, pixels: new Uint8Array(6), subsampling: [2, 2] });
  await assert.rejects(openTiffPlanes(subsampled), /chroma subsampling/);
});

function buildSeparatedTiff({ width, height, samplesPerPixel, bitsPerSample }) {
  const ifdOffset = 8;
  const bytesPerSample = bitsPerSample / 8;
  const pixelBytes = width * height * samplesPerPixel * bytesPerSample;
  const tags = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, samplesPerPixel, 0],
    [259, 3, 1, 1],
    [262, 3, 1, 5], // Separated / CMYK
    [273, 4, 1, 0],
    [277, 3, 1, samplesPerPixel],
    [278, 4, 1, height],
    [279, 4, 1, pixelBytes],
  ];
  const ifdSize = 2 + tags.length * 12 + 4;
  const bpsOffset = ifdOffset + ifdSize;
  const stripOffset = bpsOffset + samplesPerPixel * 2;
  const out = new Uint8Array(stripOffset + pixelBytes);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0], 0);
  view.setUint32(4, ifdOffset, true);
  view.setUint16(ifdOffset, tags.length, true);
  tags.forEach(([tagId, type, count, val], idx) => {
    const at = ifdOffset + 2 + idx * 12;
    view.setUint16(at, tagId, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    if (tagId === 258) view.setUint32(at + 8, bpsOffset, true);
    else if (tagId === 273) view.setUint32(at + 8, stripOffset, true);
    else if (type === 3 && count === 1) view.setUint16(at + 8, val, true);
    else view.setUint32(at + 8, val, true);
  });
  for (let i = 0; i < samplesPerPixel; i += 1) view.setUint16(bpsOffset + i * 2, bitsPerSample, true);
  for (let i = 0; i < width * height * samplesPerPixel; i += 1) {
    if (bitsPerSample === 16) view.setUint16(stripOffset + i * 2, (i + 1) * 100, true);
    else out[stripOffset + i] = i + 1;
  }
  return out.buffer;
}

test('openTiffPlanes keeps 5-ink separated and 16-bit CMYK TIFFs as raw sample channels', async () => {
  const ink5 = await openTiffPlanes(buildSeparatedTiff({ width: 2, height: 2, samplesPerPixel: 5, bitsPerSample: 8 }));
  assert.deepEqual(ink5.pages[0].samples, ['sample 1', 'sample 2', 'sample 3', 'sample 4', 'sample 5']);
  assert.equal(ink5.decodedBytes(), 2 * 2 * 5);
  const [ink5Planes] = await ink5.readPlanes();
  assert.equal(ink5Planes.length, 5);
  assert.ok(ink5Planes.every((p) => p.data instanceof Uint8Array));

  const cmyk16 = await openTiffPlanes(fixture('colour-cmyk-uint16.tif'));
  assert.deepEqual(cmyk16.pages[0].samples, ['sample 1', 'sample 2', 'sample 3', 'sample 4']);
  const [cmyk16Planes] = await cmyk16.readPlanes();
  assert.equal(cmyk16Planes.length, 4);
  assert.ok(cmyk16Planes.every((p) => p.data instanceof Uint16Array));
});
