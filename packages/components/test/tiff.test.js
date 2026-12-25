import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  imagejDescription,
  inspectTiffStack,
  openTiffStackPages,
  micrometresPerUnit,
  omePageChannels,
  openTiffPlanes,
  parseImagejDescription,
  parseOmeDescription,
  readTiffStack,
  writeLabelTiff,
  writeTiffStack,
} from '../src/file-io/tiff.js';
import { InputTooLargeError } from '../src/file-io/input-limits.js';

// Fixtures from test/fixtures/make_tiff_fixtures.py (tifffile 2026.3.3, imagecodecs 2026.3.6).
function fixture(name) {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function buffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** Sets a SHORT or LONG tag's inline value in the first IFD of a little-endian TIFF. */
function setTag(bytes, tag, value) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ifd = view.getUint32(4, true);
  for (let entry = ifd + 2; entry < ifd + 2 + view.getUint16(ifd, true) * 12; entry += 12) {
    if (view.getUint16(entry, true) !== tag) continue;
    if (view.getUint16(entry + 2, true) === 3) view.setUint16(entry + 8, value, true);
    else view.setUint32(entry + 8, value, true);
    return;
  }
  throw new Error(`No tag ${tag}`);
}

test('a deflate-compressed OME-TIFF reads every page with its time increment and pixel size', async () => {
  const stack = await readTiffStack(fixture('stack-deflate-uint16.ome.tif'));
  assert.equal(stack.width, 5);
  assert.equal(stack.height, 4);
  assert.equal(stack.pages, 3);
  assert.equal(stack.dtype, 'uint16');
  assert.ok(stack.data instanceof Uint16Array);
  assert.deepEqual(Array.from(stack.data), Array.from({ length: 60 }, (_, i) => i * 997));
  assert.equal(stack.metadata.kind, 'ome');
  assert.equal(stack.metadata.sizeT, 3);
  assert.equal(stack.metadata.frameInterval, 0.25);
  assert.deepEqual(stack.metadata.pixelSize, { x: 0.5, y: 0.75, z: null });
});

test('LZW int16 and ImageJ float32 stacks keep their sample type and values', async () => {
  const signed = await readTiffStack(fixture('stack-lzw-int16.tif'));
  assert.ok(signed.data instanceof Int16Array);
  assert.deepEqual(Array.from(signed.data), Array.from({ length: 60 }, (_, i) => (i - 30) * 101));
  assert.equal(signed.metadata.kind, 'baseline');
  const floats = await readTiffStack(fixture('stack-imagej-float32.tif'));
  assert.ok(floats.data instanceof Float32Array);
  assert.deepEqual(Array.from(floats.data), Array.from({ length: 60 }, (_, i) => Math.fround(i / 7)));
  assert.equal(floats.metadata.kind, 'imagej');
  assert.equal(floats.metadata.sizeT, 3);
  assert.equal(floats.metadata.frameInterval, 0.5);
  assert.ok(Math.abs(floats.metadata.pixelSize.x - 0.8) < 1e-6);
});

test('multi-sample pages are refused with what they hold, before any pixel is read', async () => {
  await assert.rejects(readTiffStack(fixture('rgb-uint8.tif')), /3 samples per pixel \(RGB\)/);
  await assert.rejects(inspectTiffStack(fixture('rgb-uint8.tif')), /one greyscale channel/);
});

test('a stack above the memory budget is refused from its page directories', async () => {
  const info = await inspectTiffStack(fixture('stack-deflate-uint16.ome.tif'));
  assert.equal(info.pages * info.width * info.height * info.bytesPerSample, 120);
  await assert.rejects(readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { maxBytes: 119 }), InputTooLargeError);
});

test('reading stops when its signal aborts', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { signal: controller.signal }), { name: 'AbortError' });
});

test('OME-XML is recognised whatever its namespace prefix, with units converted to µm and s', () => {
  const prefixed = '<?xml version="1.0"?><ome:OME xmlns:ome="http://www.openmicroscopy.org/Schemas/OME/2016-06"><ome:Image ID="Image:0"><ome:Pixels DimensionOrder="XYZCT" SizeC="2" SizeT="40" SizeZ="1" PhysicalSizeX="400" PhysicalSizeXUnit="nm" PhysicalSizeY="0.4" TimeIncrement="33" TimeIncrementUnit="ms" Type="uint16"/></ome:Image></ome:OME>';
  const ome = parseOmeDescription(prefixed);
  assert.equal(ome.kind, 'ome');
  assert.equal(ome.sizeC, 2);
  assert.equal(ome.sizeT, 40);
  assert.equal(ome.images, 1);
  assert.ok(Math.abs(ome.pixelSize.x - 0.4) < 1e-12);
  assert.equal(ome.pixelSize.y, 0.4);
  assert.ok(Math.abs(ome.frameInterval - 0.033) < 1e-12);
  assert.equal(parseOmeDescription('ImageJ=1.53t\nimages=3'), null);
});

test('ImageJ descriptions give frames, interval from finterval or fps, and calibrated pixels', () => {
  const imagej = parseImagejDescription('ImageJ=1.53t\nimages=30\nframes=30\nfps=15\nunit=micron\n', [2, 4]);
  assert.equal(imagej.sizeT, 30);
  assert.ok(Math.abs(imagej.frameInterval - 1 / 15) < 1e-12);
  assert.deepEqual(imagej.pixelSize, { x: 0.5, y: 0.25, z: null });
  assert.equal(imagej.unlabelledStack, false);
  const pixels = parseImagejDescription('ImageJ=1.53t\nimages=3\nslices=3\nspacing=2\nunit=pixel\n', [1, 0.5]);
  assert.deepEqual(pixels.pixelSize, { x: null, y: null, z: null });
  assert.deepEqual(pixels.declaredSpacing, { x: 1, y: 2, z: 2, unit: 'pixel' });
  assert.equal(parseImagejDescription('ImageJ=1.53t\nimages=30\nslices=30\n').unlabelledStack, true);
  assert.equal(parseImagejDescription('ImageJ=1.53t\nimages=30\nslices=30\nhyperstack=true\n').unlabelledStack, false);
  assert.equal(micrometresPerUnit('\\u00B5m'), 1);
  assert.equal(micrometresPerUnit('μm'), 1);
  assert.equal(micrometresPerUnit('pixel'), null);
});

for (const Type of [Uint8Array, Uint16Array, Int16Array, Int32Array, Float32Array, Float64Array]) {
  test(`writeTiffStack round-trips a ${Type.name} stack with its ImageJ metadata`, async () => {
    const width = 7;
    const height = 3;
    const pages = 4;
    const data = Type.from({ length: width * height * pages }, (_, i) => (Type === Float32Array || Type === Float64Array ? i / 3 - 5 : (i * 37) % 251));
    const description = imagejDescription({ frames: pages, frameInterval: 0.125, unit: 'micron' });
    const bytes = writeTiffStack({ width, height, data, description, pixelSize: { x: 0.5, y: 0.25 } });
    const stack = await readTiffStack(buffer(bytes));
    assert.equal(stack.pages, pages);
    assert.equal(stack.width, width);
    assert.equal(stack.height, height);
    assert.ok(stack.data instanceof Type);
    assert.deepEqual(Array.from(stack.data), Array.from(data));
    assert.equal(stack.metadata.kind, 'imagej');
    assert.equal(stack.metadata.sizeT, pages);
    assert.equal(stack.metadata.frameInterval, 0.125);
    assert.deepEqual(stack.metadata.pixelSize, { x: 0.5, y: 0.25, z: null });
  });
}

test('writeTiffStack refuses data that is not whole pages', () => {
  assert.throws(() => writeTiffStack({ width: 4, height: 4, data: new Uint16Array(20) }), /whole number/);
  assert.throws(() => writeTiffStack({ width: 2, height: 2, data: [1, 2, 3, 4] }), /Cannot write/);
});

test('OME attributes are read in either quote form, with XML entities decoded', () => {
  const xml = "<?xml version='1.0'?><ome:OME xmlns:ome='http://www.openmicroscopy.org/Schemas/OME/2016-06'><ome:Image ID='Image:0' Name='a &quot;b&quot;'><ome:Pixels DimensionOrder='XYZCT' SizeC='1' SizeT='12' SizeZ=\"1\" PhysicalSizeX='0.5' PhysicalSizeXUnit='&#181;m' PhysicalSizeY=\"400\" PhysicalSizeYUnit=\"n&#x6D;\" TimeIncrement='50' TimeIncrementUnit='&#x6d;s' Type='uint16'/></ome:Image></ome:OME>";
  const ome = parseOmeDescription(xml);
  assert.equal(ome.sizeT, 12);
  assert.equal(ome.sizeZ, 1);
  assert.equal(ome.dimensionOrder, 'XYZCT');
  assert.equal(ome.pixelSize.x, 0.5);
  assert.ok(Math.abs(ome.pixelSize.y - 0.4) < 1e-12);
  assert.ok(Math.abs(ome.frameInterval - 0.05) < 1e-12);
  // An entity-encoded unit that names nothing known stays unknown rather than defaulting to µm.
  assert.equal(parseOmeDescription(xml.replace("'&#181;m'", "'&amp;m'")).pixelSize.x, null);
});

test('an OME-TIFF with two Image series is refused before decoding', async () => {
  await assert.rejects(inspectTiffStack(fixture('two-series.ome.tif')), /2 image series/);
  await assert.rejects(readTiffStack(fixture('two-series.ome.tif')), /2 image series/);
});

test('an ImageJ description whose images= disagrees with the page count is refused', async () => {
  const data = new Uint8Array(4 * 3);
  const bytes = writeTiffStack({ width: 2, height: 2, data, description: 'ImageJ=1.11a\nimages=5\nframes=5\n' });
  await assert.rejects(readTiffStack(buffer(bytes)), /declares 5 images but holds 3 pages/);
  const matching = writeTiffStack({ width: 2, height: 2, data, description: imagejDescription({ frames: 3 }) });
  assert.equal((await readTiffStack(buffer(matching))).pages, 3);
});

// Each short description was also read back with Python tifffile 2026.3.3 once
// (TiffFile(...).pages[0].description), which returned the same string for all five.
for (const description of ['', 'a', 'ab', 'abc', 'abcd']) {
  test(`writeTiffStack stores the ${description.length}-character description ${JSON.stringify(description)} where readers find it`, async () => {
    const bytes = writeTiffStack({ width: 3, height: 2, data: Uint16Array.from({ length: 12 }, (_, i) => i), description });
    const view = new DataView(bytes.buffer);
    const ifd = view.getUint32(4, true);
    const entries = view.getUint16(ifd, true);
    const entry = Array.from({ length: entries }, (_, k) => ifd + 2 + k * 12).find((at) => view.getUint16(at, true) === 270);
    if (!description) {
      assert.equal(entry, undefined);
    } else {
      assert.equal(view.getUint32(entry + 4, true), description.length + 1);
      // Four bytes or fewer, NUL included: the value sits in the entry, not at an offset.
      if (description.length + 1 <= 4) assert.deepEqual(Array.from(bytes.subarray(entry + 8, entry + 8 + description.length + 1)), [...new TextEncoder().encode(description), 0]);
      else assert.equal(new TextDecoder().decode(bytes.subarray(view.getUint32(entry + 8, true), view.getUint32(entry + 8, true) + description.length)), description);
    }
    const stack = await readTiffStack(buffer(bytes));
    assert.equal(stack.metadata.description, description);
    assert.equal(stack.pages, 2);
    assert.deepEqual(Array.from(stack.data), Array.from({ length: 12 }, (_, i) => i));
  });
}

test('readTiffStack decodes into a caller-chosen type, optionally shared, with maxBytes on that output', async () => {
  const floats = await readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { Type: Float32Array });
  assert.ok(floats.data instanceof Float32Array);
  assert.ok(floats.data.buffer instanceof ArrayBuffer);
  assert.equal(floats.dtype, 'uint16');
  assert.deepEqual(Array.from(floats.data), Array.from({ length: 60 }, (_, i) => i * 997));
  const shared = await readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { Type: Float32Array, shared: true });
  assert.ok(shared.data.buffer instanceof SharedArrayBuffer);
  assert.deepEqual(Array.from(shared.data), Array.from(floats.data));
  // 60 uint16 samples are 120 bytes in the file's type but 240 as float32.
  await assert.doesNotReject(readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { maxBytes: 120 }));
  await assert.rejects(readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { Type: Float32Array, maxBytes: 239 }), InputTooLargeError);
  await assert.rejects(readTiffStack(fixture('stack-deflate-uint16.ome.tif'), { Type: Array }), /Cannot read a TIFF stack into Array/);
});

test('OME stage positions are read in micrometres from the first plane, TheZ 0', () => {
  const xml = `<?xml version="1.0"?><ome:OME xmlns:ome="http://www.openmicroscopy.org/Schemas/OME/2016-06"><ome:Image ID='Image:0' Name="tile &amp; 1"><ome:Pixels ID='Pixels:0' DimensionOrder='XYZCT' SizeX='4' SizeY='3' SizeZ='2' SizeC='1' SizeT='1' PhysicalSizeX='650' PhysicalSizeXUnit='nm' PhysicalSizeY="0.65"><ome:Plane TheZ='1' TheC='0' TheT='0' PositionX='9' PositionY='9'/><ome:Plane TheZ="0" TheC="0" TheT="0" PositionX='1520.5' PositionXUnit='µm' PositionY="-2.5" PositionYUnit="mm" PositionZ='3000' PositionZUnit='nm'/></ome:Pixels></ome:Image></ome:OME>`;
  const metadata = parseOmeDescription(xml);
  assert.equal(metadata.sizeZ, 2);
  assert.deepEqual(metadata.pixelSize, { x: 0.65, y: 0.65, z: null });
  assert.deepEqual(metadata.stagePosition, { x: 1520.5, y: -2500, z: 3 });
});

test('a position recorded only at a later z plane is not the stack origin', () => {
  // Two tiles whose stage origins differ, one recording its position at Z = 0 and the other
  // only at Z = 1: taking any plane would give both the same origin.
  const tile = (planes) => `<OME><Image ID="Image:0"><Pixels SizeX="2" SizeY="2" SizeZ="2" SizeC="1" SizeT="1">${planes}</Pixels></Image></OME>`;
  assert.deepEqual(parseOmeDescription(tile('<Plane TheZ="0" TheC="0" TheT="0" PositionX="100" PositionY="5" PositionZ="0"/>')).stagePosition, { x: 100, y: 5, z: 0 });
  assert.equal(parseOmeDescription(tile('<Plane TheZ="0" TheC="0" TheT="0"/><Plane TheZ="1" TheC="0" TheT="0" PositionX="100" PositionY="5" PositionZ="2"/>')).stagePosition, null);
  // Absent indices are 0, the OME default.
  assert.deepEqual(parseOmeDescription(tile('<Plane PositionX="7" PositionY="8"/>')).stagePosition, { x: 7, y: 8, z: null });
});

test('another image\'s stage position is never assigned to the first image', () => {
  const xml = '<OME><Image ID="Image:0"><Pixels SizeX="2" SizeY="2" SizeZ="1" SizeC="1" SizeT="1"><Plane TheZ="0" TheC="0" TheT="0"/></Pixels></Image><Image ID="Image:1"><Pixels SizeX="2" SizeY="2" SizeZ="1" SizeC="1" SizeT="1"><Plane TheZ="0" TheC="0" TheT="0" PositionX="40" PositionY="50"/></Pixels></Image></OME>';
  const metadata = parseOmeDescription(xml);
  assert.equal(metadata.images, 2);
  assert.equal(metadata.stagePosition, null);
  const selfClosing = '<OME><Image ID="Image:0"><Pixels SizeX="2" SizeY="2" SizeZ="1" SizeC="1" SizeT="1"/></Image><Image ID="Image:1"><Pixels SizeX="2" SizeY="2"><Plane PositionX="40" PositionY="50"/></Pixels></Image></OME>';
  assert.equal(parseOmeDescription(selfClosing).stagePosition, null);
});

test('an OME description without plane positions has no stage position, and other kinds record null', () => {
  const xml = '<OME><Image ID="Image:0"><Pixels SizeX="2" SizeY="2" SizeZ="1" SizeC="1" SizeT="1"><Plane TheZ="0" PositionX="1"/></Pixels></Image></OME>';
  assert.equal(parseOmeDescription(xml).stagePosition, null);
  assert.equal(parseImagejDescription('ImageJ=1.54f\nimages=1\n').stagePosition, null);
});

test('inspectTiffStack reads a File range by range, only its page directories and description', async () => {
  const bytes = fixture('stack-deflate-uint16.ome.tif');
  const ranges = [];
  class HeaderOnlyFile extends File {
    slice(start, end, type) {
      ranges.push([start, end]);
      return super.slice(start, end, type);
    }
    arrayBuffer() {
      throw new Error('the whole file was read');
    }
  }
  const info = await inspectTiffStack(new HeaderOnlyFile([bytes], 'stack.ome.tif'));
  assert.deepEqual(info, await inspectTiffStack(bytes));
  assert.ok(ranges.length > 0);
});

test('rgb: mean reads RGB pages as the mean of their three samples, as ImageJ converts RGB to 8-bit', async () => {
  const rgb = Uint8Array.from({ length: 2 * 3 * 2 * 3 }, (_, i) => (i * 37) % 256);
  const bytes = buffer(writeTiffStack({ width: 3, height: 2, data: rgb, rgb: true, pixelSize: { x: 0.5, y: 0.5 }, description: 'ImageJ=1.11a\nimages=2\nslices=2\nunit=micron\n' }));
  await assert.rejects(readTiffStack(bytes), /3 samples per pixel \(RGB\)/);
  const info = await inspectTiffStack(bytes, { rgb: 'mean' });
  assert.deepEqual([info.width, info.height, info.pages, info.dtype, info.samplesPerPixel], [3, 2, 2, 'uint8', 3]);
  const stack = await readTiffStack(bytes, { rgb: 'mean', Type: Float64Array });
  assert.deepEqual(Array.from(stack.data), Array.from({ length: 12 }, (_, i) => (rgb[3 * i] + rgb[3 * i + 1] + rgb[3 * i + 2]) / 3));
  assert.equal(stack.metadata.pixelSize.x, 0.5);
  const fromTifffile = await readTiffStack(fixture('rgb-uint8.tif'), { rgb: 'mean', Type: Float32Array });
  assert.equal(fromTifffile.dtype, 'uint8');
});

test('writeTiffStack refuses RGB data that is not Uint8Array triplets', () => {
  assert.throws(() => writeTiffStack({ width: 2, height: 2, data: new Float32Array(12), rgb: true }), /Uint8Array/);
  assert.throws(() => writeTiffStack({ width: 2, height: 2, data: new Uint8Array(4), rgb: true }), /whole number/);
});

test('a plain TIFF declares its resolution tags in their own unit, never as micrometres', async () => {
  const bytes = writeTiffStack({ width: 2, height: 2, data: new Uint8Array(4), pixelSize: { x: 0.5, y: 0.25 } });
  const { metadata } = await inspectTiffStack(new Blob([bytes]));
  assert.equal(metadata.kind, 'baseline');
  assert.deepEqual(metadata.pixelSize, { x: null, y: null, z: null });
  assert.deepEqual(metadata.declaredSpacing, { x: 0.5, y: 0.25, z: null, unit: null });
});

test('writeTiffStack scales resolution denominators for sub-nanometre EM pixel sizes without changing normal files', async () => {
  const readRationals = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ifd = view.getUint32(4, true);
    const count = view.getUint16(ifd, true);
    const out = {};
    for (let i = 0; i < count; i++) {
      const at = ifd + 2 + i * 12;
      const tag = view.getUint16(at, true);
      if (tag === 282 || tag === 283) {
        const off = view.getUint32(at + 8, true);
        out[tag] = [view.getUint32(off, true), view.getUint32(off + 4, true)];
      }
    }
    return out;
  };

  for (const [nm, expectedDenom] of [[0.05, 1e5], [0.2, 1e5], [0.233, 1e6], [0.234, 1e6]]) {
    const um = nm / 1000;
    const bytes = writeTiffStack({
      width: 2,
      height: 2,
      data: new Uint8Array([1, 2, 3, 4]),
      pixelSize: { x: um, y: um },
      description: imagejDescription({ frames: 1, unit: 'micron' }),
    });
    const rationals = readRationals(bytes);
    assert.equal(rationals[282][1], expectedDenom, `${nm} nm XResolution denominator`);
    assert.equal(rationals[283][1], expectedDenom, `${nm} nm YResolution denominator`);
    const stack = await readTiffStack(buffer(bytes));
    assert.ok(Math.abs(stack.metadata.pixelSize.x - um) <= um * 1e-6, `${nm} nm x=${stack.metadata.pixelSize.x}`);
    assert.ok(Math.abs(stack.metadata.pixelSize.y - um) <= um * 1e-6, `${nm} nm y=${stack.metadata.pixelSize.y}`);
  }

  // Different x and y pixel sizes each choose their own power-of-ten denominator.
  const aniso = writeTiffStack({
    width: 2,
    height: 2,
    data: new Uint8Array([5, 6, 7, 8]),
    pixelSize: { x: 0.0002, y: 0.5 },
    description: imagejDescription({ frames: 1, unit: 'micron' }),
  });
  const anisoRationals = readRationals(aniso);
  assert.deepEqual(anisoRationals[282], [500000000, 1e5]);
  assert.deepEqual(anisoRationals[283], [2000000, 1e6]);
  const anisoStack = await readTiffStack(buffer(aniso));
  assert.ok(Math.abs(anisoStack.metadata.pixelSize.x - 0.0002) <= 1e-10);
  assert.ok(Math.abs(anisoStack.metadata.pixelSize.y - 0.5) <= 1e-10);

  // Normal pixel sizes produce byte-identical output with the original 1e6 denominator.
  const normal = writeTiffStack({
    width: 3,
    height: 2,
    data: new Uint8Array([10, 20, 30, 40, 50, 60]),
    pixelSize: { x: 0.65, y: 0.325 },
    description: imagejDescription({ frames: 1, unit: 'micron' }),
  });
  const expectedNormal = normal.slice();
  const normalView = new DataView(expectedNormal.buffer);
  const normalIfd = normalView.getUint32(4, true);
  const normalCount = normalView.getUint16(normalIfd, true);
  for (let i = 0; i < normalCount; i++) {
    const at = normalIfd + 2 + i * 12;
    const tag = normalView.getUint16(at, true);
    if (tag === 282 || tag === 283) {
      const off = normalView.getUint32(at + 8, true);
      normalView.setUint32(off, Math.round((1 / (tag === 282 ? 0.65 : 0.325)) * 1e6), true);
      normalView.setUint32(off + 4, 1e6, true);
    }
  }
  assert.deepEqual(Array.from(normal), Array.from(expectedNormal));
});

test('openTiffPlanes keeps colour and extra samples as planes and leaves alpha out', async () => {
  const tiff = await openTiffPlanes(fixture('rgb-alpha-extra.tif'));
  assert.deepEqual(tiff.pages, [{ ifd: 0, width: 6, height: 4, samples: ['red', 'green', 'blue', 'alpha', 'sample 5'] }]);
  assert.equal(tiff.decodedBytes(), 5 * 24);
  const [planes] = await tiff.readPlanes();
  const base = Array.from({ length: 24 }, (_, i) => i * 7);
  assert.deepEqual(planes.map((plane) => plane.kind), ['red', 'green', 'blue', 'sample 5']);
  assert.deepEqual(planes.map((plane) => Array.from(plane.data)), [0, 1, 2, 3].map((offset) => base.map((value) => value + offset)));
});

test('openTiffPlanes reads a palette page as its red, green and blue colours by default', async () => {
  const tiff = await openTiffPlanes(fixture('palette-uint8.tif'));
  assert.deepEqual(tiff.pages[0].samples, ['red', 'green', 'blue']);
  assert.equal(tiff.decodedBytes(), 24 * 6);
  const [planes] = await tiff.readPlanes();
  // Index (i * 7) % 3: 0 is black, 1 red, 2 green.
  const index = Array.from({ length: 24 }, (_, i) => (i * 7) % 3);
  assert.deepEqual(planes.map((plane) => Array.from(plane.data)), [1, 2, 3].map((colour) => index.map((k) => (k === colour ? 255 : 0))));
});

test('openTiffPlanes reads a palette page as its colour indices with palette: index', async () => {
  const tiff = await openTiffPlanes(fixture('palette-uint8.tif'), { palette: 'index' });
  assert.deepEqual(tiff.pages[0].samples, ['sample 1']);
  assert.equal(tiff.decodedBytes(), 24);
  const [planes] = await tiff.readPlanes();
  assert.deepEqual(planes.map((plane) => [plane.kind, Array.from(plane.data)]), [['sample 1', Array.from({ length: 24 }, (_, i) => (i * 7) % 3)]]);
});

test('openTiffPlanes gives page sizes of a sample type it cannot decode; decodedBytes refuses it', async () => {
  const bytes = writeTiffStack({ width: 5, height: 4, data: new Uint16Array(20) });
  setTag(bytes, 258, 64);
  const tiff = await openTiffPlanes(buffer(bytes));
  assert.deepEqual(tiff.pages, [{ ifd: 0, width: 5, height: 4, samples: ['sample 1'] }]);
  assert.throws(() => tiff.decodedBytes(), /Unsupported data format/);
});

test('openTiffPlanes leaves reduced-resolution pages out, stops at pageLimit, and returns the description', async () => {
  const data = Uint16Array.from({ length: 3 * 4 * 5 }, (_, i) => i);
  const bytes = writeTiffStack({ width: 5, height: 4, data, description: 'ImageJ=1.11a\nchannels=2\n' });
  // Mark the second page a reduced-resolution image: NewSubfileType is each IFD's first entry.
  const view = new DataView(bytes.buffer);
  const second = view.getUint32(view.getUint32(4, true) + 2 + view.getUint16(view.getUint32(4, true), true) * 12, true);
  assert.equal(view.getUint16(second + 2, true), 254);
  view.setUint32(second + 2 + 8, 1, true);
  const tiff = await openTiffPlanes(buffer(bytes));
  assert.deepEqual(tiff.pages.map((page) => [page.ifd, page.samples]), [[0, ['sample 1']], [2, ['sample 1']]]);
  assert.equal(tiff.decodedBytes(), 80);
  assert.equal(tiff.description, 'ImageJ=1.11a\nchannels=2\n');
  const planes = await tiff.readPlanes();
  assert.deepEqual(planes.map(([plane]) => [plane.kind, plane.data[0]]), [['sample 1', 0], ['sample 1', 40]]);
  assert.deepEqual((await openTiffPlanes(buffer(bytes), { pageLimit: 1 })).pages.map((page) => page.ifd), [0]);
});

test('OME descriptions give the first image\'s channels, its TiffData as written and the file UUID', () => {
  const xml = '<ome:OME xmlns:ome="x" UUID="urn:uuid:a"><ome:Image ID="Image:0"><ome:Pixels SizeC="2" SizeZ="1" SizeT="1">'
    + '<ome:Channel Name="A &amp; B" SamplesPerPixel="1"/><ome:Channel Name=""/><ome:ChannelRef/>'
    + '<ome:TiffData IFD="1" FirstC="x"/><ome:TiffData PlaneCount="2"><ome:UUID FileName="y.ome.tif">urn:uuid:b</ome:UUID></ome:TiffData>'
    + '</ome:Pixels></ome:Image><ome:Image ID="Image:1"><ome:Pixels SizeC="1"><ome:Channel Name="C"/></ome:Pixels></ome:Image></ome:OME>';
  const ome = parseOmeDescription(xml);
  assert.equal(ome.uuid, 'urn:uuid:a');
  assert.deepEqual(ome.channels, [{ name: 'A & B', samplesPerPixel: 1 }, { name: null, samplesPerPixel: null }]);
  assert.deepEqual(ome.tiffData, [
    { IFD: '1', FirstC: 'x', FirstZ: undefined, FirstT: undefined, PlaneCount: undefined, uuid: null },
    { IFD: undefined, FirstC: undefined, FirstZ: undefined, FirstT: undefined, PlaneCount: '2', uuid: 'urn:uuid:b' },
  ]);
});

test('writeLabelTiff writes 16-bit labels when they fit and 32-bit otherwise', async () => {
  for (const max of [65535, 70000]) {
    const labels = Int32Array.from({ length: 6 * 4 }, (_, i) => (i === 5 ? max : i % 3));
    const stack = await readTiffStack(buffer(writeLabelTiff(labels, 6, 4)));
    assert.equal(stack.dtype, max > 65535 ? 'uint32' : 'uint16');
    assert.deepEqual([stack.width, stack.height, stack.pages], [6, 4, 1]);
    assert.deepEqual(Array.from(stack.data), Array.from(labels));
  }
});

test('an OME start tag after Pixels without its closing bracket is not OME-XML', () => {
  assert.equal(parseOmeDescription('<Pixels SizeC="2" SizeZ="1" SizeT="1"><OME'), null);
});

const omeXml = (tiffData, channels = '<Channel Name="DAPI"/><Channel Name="GFP"/>', sizes = 'SizeC="2" SizeZ="1" SizeT="1"') =>
  `<OME UUID="urn:uuid:a"><Image ID="Image:0"><Pixels ${sizes}>${channels}${tiffData}</Pixels></Image></OME>`;

test('omePageChannels names pages through TiffData, or in channel order without it', () => {
  const names = (xml, ifds = [0, 1]) => omePageChannels('x.ome.tif', parseOmeDescription(xml), ifds);
  assert.deepEqual(names(omeXml('')), ['DAPI', 'GFP']);
  assert.deepEqual(names(omeXml('<TiffData IFD="0" FirstC="1"/><TiffData IFD="1" FirstC="0"/>')), ['GFP', 'DAPI']);
  assert.deepEqual(names(omeXml('<TiffData IFD="2" FirstC="1"/><TiffData IFD="4" FirstC="0"/>'), [2, 4]), ['GFP', 'DAPI']);
  assert.deepEqual(names(omeXml('<TiffData PlaneCount="2"><UUID>urn:uuid:a</UUID></TiffData>')), ['DAPI', 'GFP']);
  assert.deepEqual(names(omeXml('', '<Channel/><Channel Name="GFP"/>')), ['Channel 1', 'GFP']);
  // Not one 2D image's single-sample channels: no names.
  assert.equal(names(omeXml('', undefined, 'SizeC="2" SizeZ="3" SizeT="1"')), null);
  assert.equal(names(omeXml(''), [0]), null);
  assert.equal(names(omeXml('', '<Channel Name="RGB" SamplesPerPixel="3"/><Channel/>')), null);
  // An inflated SizeC is compared with the page count before any name is allocated.
  assert.equal(names(omeXml('', undefined, 'SizeC="10000000" SizeZ="1" SizeT="1"'), [0]), null);
});

test('omePageChannels refuses TiffData it cannot follow', () => {
  const names = (tiffData, ifds = [0, 1]) => () => omePageChannels('x.ome.tif', parseOmeDescription(omeXml(tiffData)), ifds);
  const refusal = (why) => ({ message: new RegExp(`^x\\.ome\\.tif maps its channels to TIFF pages in a way the app cannot read \\(${why}\\); save the channels as one OME-TIFF with tifffile or Fiji\\.$`) });
  assert.throws(names('<TiffData PlaneCount="2"><UUID>urn:uuid:b</UUID></TiffData>'), refusal('planes in another file'));
  assert.throws(names('<TiffData FirstZ="1"/>'), refusal('a plane beyond Z 0, T 0'));
  assert.throws(names('<TiffData IFD="a"/>'), refusal('IFD="a"'));
  assert.throws(names('<TiffData IFD="0" FirstC="2"/>'), refusal('channel 3 of 2'));
  assert.throws(names('<TiffData IFD="0"/><TiffData IFD="0" FirstC="1"/>'), refusal('IFD 0 named twice'));
  assert.throws(names('<TiffData IFD="0"/><TiffData IFD="1"/>'), refusal('a channel in two IFDs'));
  assert.throws(names('<TiffData IFD="0"/><TiffData IFD="2" FirstC="1"/>'), { message: /^x\.ome\.tif has a TIFF page \(IFD 1\) its OME-XML assigns to no channel; save the channels as one OME-TIFF with tifffile or Fiji\.$/ });
});

// Microscopy stacks. The microscopy-*, ome-*-planes and reduced-resolution fixtures are tifffile's
// (make_tiff_fixtures.py), written independently of this reader.
const ramp = Uint16Array.from({ length: 3 * 5 * 7 }, (_, i) => i * 3 + 1);
const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(b));

test('an ImageJ deflate z stack keeps its type, order and micron calibration', async () => {
  const stack = await readTiffStack(fixture('microscopy-imagej-uint16.tif'));
  assert.deepEqual([stack.width, stack.height, stack.pages, stack.dtype], [7, 5, 3, 'uint16']);
  assert.deepEqual(Array.from(stack.data), Array.from(ramp));
  assert.equal(stack.metadata.kind, 'imagej');
  assert.equal(stack.metadata.sizeZ, 3);
  assert.equal(stack.metadata.sizeT, 1);
  assert.ok(near(stack.metadata.pixelSize.x, 0.0659, 1e-6) && near(stack.metadata.pixelSize.y, 0.0659, 1e-6));
  assert.equal(stack.metadata.pixelSize.z, 0.13);
});

test('OME sizes in nanometres convert to micrometres, with or without a namespace prefix', async () => {
  for (const name of ['microscopy-ome-float32-nm.ome.tif', 'microscopy-ome-prefixed-nm.ome.tif']) {
    const stack = await readTiffStack(fixture(name));
    assert.equal(stack.metadata.kind, 'ome', name);
    assert.equal(stack.metadata.sizeZ, 3, name);
    assert.ok(near(stack.metadata.pixelSize.x, 0.0659) && near(stack.metadata.pixelSize.z, 0.13), name);
    assert.ok(near(stack.data[104], ramp[104] / 7, 1e-6), name);
  }
});

test('an alpha extra sample is not intensity: the grey sample is read', async () => {
  const stack = await readTiffStack(fixture('microscopy-gray-alpha.tif'));
  assert.equal(stack.dtype, 'uint8');
  assert.deepEqual(Array.from(stack.data), Array.from(ramp, (v) => v & 255));
  // Unspecified extra samples are channels, so three samples are still refused.
  await assert.rejects(readTiffStack(fixture('microscopy-three-samples-minisblack.tif')), /3 samples per pixel/);
});

test('WhiteIsZero integer pages are inverted to intensity', async () => {
  const stack = await readTiffStack(fixture('microscopy-white-is-zero.tif'));
  assert.deepEqual(Array.from(stack.data), Array.from(ramp, (v) => 255 - (v & 255)));
  const floats = await readTiffStack(fixture('microscopy-white-is-zero.tif'), { Type: Float32Array });
  assert.deepEqual(Array.from(floats.data), Array.from(ramp, (v) => 255 - (v & 255)));
});

test('an ImageJ 8-bit palette (a lookup table) is intensity; any other palette is refused', async () => {
  const stack = await readTiffStack(fixture('microscopy-imagej-palette.tif'));
  assert.deepEqual(Array.from(stack.data), Array.from(ramp, (v) => v & 255));
  await assert.rejects(readTiffStack(fixture('microscopy-palette.tif')), /palette/);
});

test('a plain TIFF leaves its page axis unknown and its print resolution unused', async () => {
  const stack = await readTiffStack(fixture('microscopy-resolution-cm.tif'));
  assert.equal(stack.metadata.kind, 'baseline');
  assert.equal(stack.metadata.unlabelledStack, true);
  assert.equal(stack.metadata.sizeZ, null);
  assert.equal(stack.metadata.sizeT, null);
  // 20000 pixels per centimetre is a print size, not a voxel size.
  assert.deepEqual(stack.metadata.pixelSize, { x: null, y: null, z: null });
  assert.equal((await readTiffStack(fixture('stack-lzw-int16.tif'))).metadata.sizeT, null);
});

test('an ImageJ stack with two channels reports them', async () => {
  const stack = await inspectTiffStack(fixture('microscopy-imagej-two-channels.tif'));
  assert.equal(stack.metadata.sizeC, 2);
  assert.equal(stack.pages, 6);
});

test('reduced-resolution pages (NewSubfileType bit 0) are not planes', async () => {
  const info = await inspectTiffStack(fixture('reduced-resolution.tif'));
  assert.equal(info.pages, 2);
  const stack = await readTiffStack(fixture('reduced-resolution.tif'));
  assert.deepEqual([stack.width, stack.height], [6, 4]);
  assert.deepEqual(Array.from(new Set(stack.data.subarray(0, 24))), [5]);
  assert.deepEqual(Array.from(new Set(stack.data.subarray(24))), [7]);
});

test('OME TiffData puts each IFD on its plane, as tifffile reads it', async () => {
  // IFD 0 holds Z 1 (value 20) and IFD 1 holds Z 0 (value 10).
  const stack = await readTiffStack(fixture('ome-swapped-planes.ome.tif'));
  assert.equal(stack.pages, 2);
  assert.deepEqual([stack.data[0], stack.data[6]], [10, 20]);
});

test('OME planes kept in another file are refused before decoding', async () => {
  await assert.rejects(inspectTiffStack(fixture('ome-external-planes.ome.tif')), /other files/);
  const unmapped = '<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYZCT" SizeX="2" SizeY="2" SizeC="1" SizeZ="2" SizeT="1"><TiffData IFD="1" FirstZ="0" PlaneCount="1"/></Pixels></Image></OME>';
  const bytes = writeTiffStack({ width: 2, height: 2, data: new Uint8Array(8), description: unmapped });
  await assert.rejects(readTiffStack(buffer(bytes)), /maps no page to plane 2/);
});

test('a sequential OME mapping that leaves a plane unmapped is refused before decoding', async () => {
  // IFD 0 is plane 1 as in a complete file, but no TiffData maps plane 2; tifffile reads it as missing.
  const incomplete = '<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYZCT" SizeX="2" SizeY="2" SizeC="1" SizeZ="2" SizeT="1"><TiffData IFD="0" FirstZ="0" PlaneCount="1"/></Pixels></Image></OME>';
  const bytes = writeTiffStack({ width: 2, height: 2, data: new Uint8Array([10, 10, 10, 10, 20, 20, 20, 20]), description: incomplete });
  await assert.rejects(inspectTiffStack(buffer(bytes)), /maps no page to plane 2/);
  await assert.rejects(readTiffStack(buffer(bytes)), /maps no page to plane 2/);
  // A sequential mapping that names a page past the file's last is refused too.
  const beyond = incomplete.replace('PlaneCount="1"', 'PlaneCount="3"').replace('SizeZ="2"', 'SizeZ="3"');
  await assert.rejects(inspectTiffStack(buffer(writeTiffStack({ width: 2, height: 2, data: new Uint8Array(8), description: beyond }))), /names page 3, but the file has 2/);
});

test('a TiffData PlaneCount past the planes Pixels declares is refused, not cut short', async () => {
  // 3 pages mapped by one TiffData, but Pixels declares SizeT 2: the file contradicts itself.
  const contradictory = '<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYZCT" SizeX="2" SizeY="2" SizeC="1" SizeZ="1" SizeT="2"><TiffData IFD="0" PlaneCount="3"/></Pixels></Image></OME>';
  const bytes = writeTiffStack({ width: 2, height: 2, data: new Uint8Array(12), description: contradictory });
  await assert.rejects(inspectTiffStack(buffer(bytes)), /maps 3 planes but its Pixels declare 2/);
});

test('OME SizeC counts samples: an RGB channel of SamplesPerPixel 3 is one plane per IFD', async () => {
  const ome = (sizes, tiffData) => `<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" UUID="urn:uuid:a"><Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="2" SizeY="2" ${sizes} SizeC="3" SizeT="1"><Channel ID="Channel:0:0" SamplesPerPixel="3"/>${tiffData}</Pixels></Image></OME>`;
  // Plane z holds (30, 60, 90) shifted by 30 z: its RGB mean is 60 + 30 z.
  const rgb = (planes) => Uint8Array.from({ length: planes * 12 }, (_, i) => 30 * (Math.floor(i / 12) + (i % 3) + 1));
  const cases = [
    ['SizeZ="1"', '<TiffData IFD="0" PlaneCount="1"/>', 1],
    ['SizeZ="1"', '<TiffData/>', 1],
    ['SizeZ="2"', '<TiffData IFD="0" PlaneCount="2"/>', 2],
  ];
  for (const [sizes, tiffData, planes] of cases) {
    const bytes = buffer(writeTiffStack({ width: 2, height: 2, data: rgb(planes), rgb: true, description: ome(sizes, tiffData) }));
    const info = await inspectTiffStack(bytes, { rgb: 'mean' });
    assert.deepEqual([info.pages, info.samplesPerPixel, info.metadata.sizeC, info.metadata.sizeZ], [planes, 3, 3, planes], tiffData);
    const stack = await readTiffStack(bytes, { rgb: 'mean', Type: Float64Array });
    assert.deepEqual(Array.from(stack.data), Array.from({ length: planes * 4 }, (_, i) => 60 + 30 * Math.floor(i / 4)), tiffData);
  }
  // Written by tifffile: one Channel of SamplesPerPixel 3, TiffData PlaneCount 2 for two z planes.
  const fromTifffile = await readTiffStack(fixture('ome-rgb-z2.ome.tif'), { rgb: 'mean' });
  assert.deepEqual([fromTifffile.pages, fromTifffile.metadata.sizeC, fromTifffile.data[0], fromTifffile.data[12]], [2, 3, 60, 120]);
});

test('OME grey + alpha, SizeC 2 with SamplesPerPixel 2, is one plane per IFD', async () => {
  const stack = await readTiffStack(fixture('ome-gray-alpha.ome.tif'));
  assert.deepEqual([stack.pages, stack.metadata.sizeC, stack.metadata.sizeZ], [2, 2, 2]);
  assert.deepEqual([stack.data[0], stack.data[12]], [10, 20]);
});

test('OME channel samples come from the first page when no Channel names them', async () => {
  // SizeC 6 of RGB pages without Channel elements: two RGB channels, one page each.
  const description = '<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYCZT" SizeX="1" SizeY="1" SizeC="6" SizeZ="1" SizeT="1"><TiffData/></Pixels></Image></OME>';
  const bytes = buffer(writeTiffStack({ width: 1, height: 1, data: new Uint8Array([3, 3, 3, 9, 9, 9]), rgb: true, description }));
  const stack = await readTiffStack(bytes, { rgb: 'mean' });
  assert.deepEqual([stack.pages, stack.metadata.sizeC, ...stack.data], [2, 6, 3, 9]);
  // Greyscale pages keep SizeC as the channel count: three channels need three pages.
  const grey = description.replace('SizeC="6"', 'SizeC="3"');
  await assert.rejects(readTiffStack(buffer(writeTiffStack({ width: 1, height: 1, data: new Uint8Array([1, 2]), description: grey }))), /names page 3, but the file has 2/);
});

test('OME pages decide the channel samples when their Channel elements contradict them', async () => {
  // RGB pages whose three Channels claim one sample each: main read these as one RGB channel.
  const channels = '<Channel SamplesPerPixel="1"/>'.repeat(3);
  const description = `<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYCZT" SizeX="1" SizeY="1" SizeC="3" SizeZ="2" SizeT="1">${channels}<TiffData/></Pixels></Image></OME>`;
  const bytes = buffer(writeTiffStack({ width: 1, height: 1, data: new Uint8Array([3, 3, 3, 9, 9, 9]), rgb: true, description }));
  const stack = await readTiffStack(bytes, { rgb: 'mean' });
  assert.deepEqual([stack.pages, stack.metadata.sizeC, ...stack.data], [2, 3, 3, 9]);
});

test('imagejDescription labels a calibrated z stack that reads back as z planes', async () => {
  const description = imagejDescription({ slices: 4, spacing: 0.13, unit: 'micron', min: 0, max: 1 });
  assert.equal(description, 'ImageJ=1.11a\nimages=4\nslices=4\nhyperstack=true\nspacing=0.13\nunit=micron\nmin=0\nmax=1\n');
  const bytes = writeTiffStack({ width: 3, height: 2, data: new Float32Array(24), description, pixelSize: { x: 0.25, y: 0.25 } });
  const { metadata } = await inspectTiffStack(buffer(bytes));
  assert.deepEqual([metadata.sizeZ, metadata.sizeT, metadata.unlabelledStack], [4, 1, false]);
  assert.deepEqual(metadata.pixelSize, { x: 0.25, y: 0.25, z: 0.13 });
  // A time series written by the frames-only call is unchanged.
  assert.equal(imagejDescription({ frames: 3, frameInterval: 0.5 }), 'ImageJ=1.11a\nimages=3\nframes=3\nfinterval=0.5\n');
});

test('an OME-TIFF whose page 0 is not a plane takes its size and type from the first plane', async () => {
  const { encodeTiff } = await import('./fixtures/tiff-writer.mjs');
  const xml = '<OME xmlns="x" UUID="urn:uuid:a"><Image ID="Image:0"><Pixels DimensionOrder="XYZCT" SizeX="3" SizeY="2" SizeC="1" SizeZ="2" SizeT="1"><TiffData IFD="1" FirstZ="0" PlaneCount="2"/></Pixels></Image></OME>';
  const thumbnail = { width: 1, height: 1, data: Uint8Array.of(9), description: xml };
  const planes = [10, 20].map((offset) => ({ width: 3, height: 2, data: Uint16Array.from({ length: 6 }, (_, i) => offset + i) }));
  const bytes = encodeTiff([thumbnail, ...planes]);
  const stack = await readTiffStack(buffer(bytes));
  assert.deepEqual([stack.width, stack.height, stack.pages, stack.dtype], [3, 2, 2, 'uint16']);
  assert.deepEqual(Array.from(stack.data), [10, 11, 12, 13, 14, 15, 20, 21, 22, 23, 24, 25]);
  const pages = await openTiffStackPages(new Blob([bytes]));
  assert.deepEqual(Array.from(await pages.readPage(1)), [20, 21, 22, 23, 24, 25]);
  await assert.rejects(pages.readPage(2), RangeError);
});

test('OME TiffData that maps a plane twice or one page to two planes is refused', async () => {
  const ome = (tiffData) => `<OME xmlns="x"><Image ID="Image:0"><Pixels DimensionOrder="XYZCT" SizeX="2" SizeY="2" SizeC="1" SizeZ="2" SizeT="1">${tiffData}</Pixels></Image></OME>`;
  const file = (description) => buffer(writeTiffStack({ width: 2, height: 2, data: new Uint8Array(8), description }));
  await assert.rejects(inspectTiffStack(file(ome('<TiffData IFD="0" FirstZ="0"/><TiffData IFD="1" FirstZ="0"/><TiffData IFD="1" FirstZ="1"/>'))), /maps plane 1 twice/);
  await assert.rejects(inspectTiffStack(file(ome('<TiffData IFD="0" FirstZ="0"/><TiffData IFD="0" FirstZ="1"/>'))), /names page 1 for two planes/);
});

function buildPredictedTiff({ width, height, values, bits, sampleFormat, predictor, littleEndian }) {
  const bytesPerSample = bits / 8;
  const rowBytes = width * bytesPerSample;
  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowBytes;
    if (predictor === 2) {
      const view = new DataView(raw.buffer, rowOff, rowBytes);
      let prev = 0;
      for (let x = 0; x < width; x += 1) {
        const cur = values[y * width + x];
        const diff = x === 0 ? cur : (cur - prev);
        prev = cur;
        if (bits === 16) view.setUint16(x * 2, diff & 0xffff, littleEndian);
        else view.setUint32(x * 4, diff >>> 0, littleEndian);
      }
    } else if (predictor === 3) {
      // Adobe Tech Note 3: encode floats MSB-first into byte planes, then difference horizontally.
      const tmp = new Uint8Array(rowBytes);
      const view = new DataView(tmp.buffer);
      for (let x = 0; x < width; x += 1) {
        view.setFloat32(x * 4, values[y * width + x], false);
      }
      const planes = new Uint8Array(rowBytes);
      for (let x = 0; x < width; x += 1) {
        for (let b = 0; b < 4; b += 1) planes[b * width + x] = tmp[x * 4 + b];
      }
      raw[rowOff] = planes[0];
      for (let i = 1; i < rowBytes; i += 1) raw[rowOff + i] = (planes[i] - planes[i - 1]) & 0xff;
    }
  }
  const tags = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, 1, bits],
    [259, 3, 1, 8], // Deflate
    [262, 3, 1, 1], // BlackIsZero
    [273, 4, 1, 0], // StripOffsets (filled below)
    [277, 3, 1, 1],
    [278, 4, 1, height],
    [279, 4, 1, 0], // StripByteCounts (filled below)
    [317, 3, 1, predictor],
    [339, 3, 1, sampleFormat],
  ];
  return { raw, tags };
}

test('big-endian 16-bit, 32-bit and float32 TIFFs with predictors 2 and 3 decode identically to little-endian', async () => {
  const { deflateSync } = await import('node:zlib');
  const { openTiffPages } = await import('../src/file-io/tiff.js');
  const assemble = ({ raw, tags }, littleEndian) => {
    const compressed = deflateSync(raw);
    const ifdOffset = 8;
    const ifdSize = 2 + tags.length * 12 + 4;
    const stripOffset = ifdOffset + ifdSize;
    const out = new Uint8Array(stripOffset + compressed.length);
    const view = new DataView(out.buffer);
    out.set(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d], 0);
    view.setUint16(2, 42, littleEndian);
    view.setUint32(4, ifdOffset, littleEndian);
    view.setUint16(ifdOffset, tags.length, littleEndian);
    tags.forEach(([tagId, type, count, val], idx) => {
      const at = ifdOffset + 2 + idx * 12;
      const resolved = tagId === 273 ? stripOffset : tagId === 279 ? compressed.length : val;
      view.setUint16(at, tagId, littleEndian);
      view.setUint16(at + 2, type, littleEndian);
      view.setUint32(at + 4, count, littleEndian);
      if (type === 3 && count === 1) view.setUint16(at + 8, resolved, littleEndian);
      else view.setUint32(at + 8, resolved, littleEndian);
    });
    out.set(compressed, stripOffset);
    return out.buffer;
  };

  const u16 = [300, 1200, 500, 65000, 12, 4096, 8192, 65535];
  const be16 = assemble(buildPredictedTiff({ width: 4, height: 2, values: u16, bits: 16, sampleFormat: 1, predictor: 2, littleEndian: false }), false);
  const le16 = assemble(buildPredictedTiff({ width: 4, height: 2, values: u16, bits: 16, sampleFormat: 1, predictor: 2, littleEndian: true }), true);
  assert.deepEqual(Array.from((await readTiffStack(be16)).data), u16);
  assert.deepEqual(Array.from((await readTiffStack(le16)).data), u16);
  const pages16 = await openTiffPages(be16);
  assert.deepEqual(Array.from((await pages16.readPage(0))[0]), u16);

  const u32 = [100000, 200000, 50000, 1000000, 7, 999999, 123456, 400000000];
  const be32 = assemble(buildPredictedTiff({ width: 4, height: 2, values: u32, bits: 32, sampleFormat: 1, predictor: 2, littleEndian: false }), false);
  assert.deepEqual(Array.from((await readTiffStack(be32)).data), u32);

  const f32 = [0.5, 1.25, -3.5, 1024.75, 0.0, 42.125, -0.0625, 999.5];
  const beF32 = assemble(buildPredictedTiff({ width: 4, height: 2, values: f32, bits: 32, sampleFormat: 3, predictor: 3, littleEndian: false }), false);
  const leF32 = assemble(buildPredictedTiff({ width: 4, height: 2, values: f32, bits: 32, sampleFormat: 3, predictor: 3, littleEndian: true }), true);
  assert.deepEqual(Array.from((await readTiffStack(beF32)).data), f32);
  assert.deepEqual(Array.from((await readTiffStack(leF32)).data), f32);
});
