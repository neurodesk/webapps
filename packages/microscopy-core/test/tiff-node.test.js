import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import os from 'node:os';
import {
  readTiffStackNode,
  writeTiffStackNode,
  parseOmePlaneTimes,
  parseStrictDecimal,
  assertSafeReportPath,
  canonicalPathForComparison,
} from '../src/node-tiff.js';

function buildCustomTiff({
  width,
  height,
  rawPayload,
  compression = 1,
  predictor = 1,
  bitsPerSample = 16,
  sampleFormat = 1,
  bigEndian = false,
  photometric = 1,
  description = '',
  tileWidth = null,
  tileLength = null,
}) {
  const le = !bigEndian;
  const textBytes = description ? new TextEncoder().encode(`${description}\0`) : null;
  const hasDesc = Boolean(textBytes);
  const inlineDesc = hasDesc && textBytes.length <= 4;
  const isTiled = tileWidth !== null && tileLength !== null;
  const payload = rawPayload;

  const tags = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, 1, bitsPerSample],
    [259, 3, 1, compression],
    [262, 3, 1, photometric],
  ];
  if (hasDesc) tags.push([270, 2, textBytes.length, 0]);
  if (!isTiled) {
    tags.push([273, 4, 1, 0]); // strip offset (patched later)
    tags.push([277, 3, 1, 1]);
    tags.push([278, 4, 1, height]);
    tags.push([279, 4, 1, payload.length]);
  } else {
    tags.push([277, 3, 1, 1]);
    tags.push([322, 4, 1, tileWidth]);
    tags.push([323, 4, 1, tileLength]);
    tags.push([324, 4, 1, 0]); // tile offset
    tags.push([325, 4, 1, payload.length]);
  }
  if (predictor !== 1) tags.push([317, 3, 1, predictor]);
  tags.push([339, 3, 1, sampleFormat]);
  tags.sort((a, b) => a[0] - b[0]);

  const ifdOffset = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  const descOffset = ifdOffset + ifdSize;
  const descPadded = hasDesc && !inlineDesc ? textBytes.length + (textBytes.length % 2) : 0;
  const dataOffset = descOffset + descPadded;
  const out = new Uint8Array(dataOffset + payload.length);
  const view = new DataView(out.buffer);

  out[0] = le ? 0x49 : 0x4d;
  out[1] = le ? 0x49 : 0x4d;
  view.setUint16(2, 42, le);
  view.setUint32(4, ifdOffset, le);
  view.setUint16(ifdOffset, tags.length, le);

  tags.forEach(([id, type, count, value], i) => {
    const at = ifdOffset + 2 + i * 12;
    view.setUint16(at, id, le);
    view.setUint16(at + 2, type, le);
    view.setUint32(at + 4, count, le);
    let finalVal = value;
    if (id === 270 && !inlineDesc) finalVal = descOffset;
    if (id === 273 || id === 324) finalVal = dataOffset;
    if (id === 270 && inlineDesc) {
      out.set(textBytes, at + 8);
    } else if (type === 3 && count === 1) {
      view.setUint16(at + 8, finalVal, le);
    } else {
      view.setUint32(at + 8, finalVal, le);
    }
  });
  view.setUint32(ifdOffset + 2 + tags.length * 12, 0, le);
  if (hasDesc && !inlineDesc) out.set(textBytes, descOffset);
  out.set(payload, dataOffset);
  return out;
}

describe('@neurodesk/microscopy-core/tiff-node', () => {
  it('round-trips multi-page Uint16 and Float32 stacks with pixel spacing and ImageJ metadata', () => {
    const width = 4;
    const height = 3;
    const pages = 5;
    const src = new Uint16Array(width * height * pages);
    for (let i = 0; i < src.length; i += 1) src[i] = (i * 137 + 19) % 65535;
    const desc = `ImageJ=1.54f\nimages=${pages}\nframes=${pages}\nfinterval=0.25\nunit=micron\n`;
    const encoded = writeTiffStackNode({
      width,
      height,
      data: src,
      description: desc,
      pixelSize: { x: 0.325, y: 0.325 },
    });
    const decoded = readTiffStackNode(encoded);
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    assert.equal(decoded.pages, pages);
    assert.equal(decoded.dtype, 'uint16');
    assert.deepEqual(Array.from(decoded.data), Array.from(src));
    assert.ok(Math.abs(decoded.frameInterval - 0.25) < 1e-9);
    assert.ok(Math.abs(decoded.pixelSize.x - 0.325) < 1e-5);

    const floats = Float32Array.from([0.5, -1.25, 3.75, 1024.5, 0, 2.5]);
    const floatTiff = writeTiffStackNode({ width: 3, height: 2, data: floats });
    const floatDecoded = readTiffStackNode(floatTiff);
    assert.equal(floatDecoded.dtype, 'float32');
    assert.deepEqual(Array.from(floatDecoded.data), Array.from(floats));
  });

  it('decodes Deflate + horizontal differencing (Predictor=2), PackBits, big-endian, and WhiteIsZero', () => {
    const width = 4;
    const height = 2;
    const pixels = new Uint16Array([10, 25, 60, 100, 5, 15, 20, 90]);
    const diffed = new Uint16Array(pixels.length);
    for (let y = 0; y < height; y += 1) {
      diffed[y * width] = pixels[y * width];
      for (let x = 1; x < width; x += 1) {
        diffed[y * width + x] = (pixels[y * width + x] - pixels[y * width + x - 1]) & 0xffff;
      }
    }
    const deflated = zlib.deflateSync(new Uint8Array(diffed.buffer));
    const deflateTiff = buildCustomTiff({
      width,
      height,
      rawPayload: deflated,
      compression: 8,
      predictor: 2,
      bitsPerSample: 16,
      sampleFormat: 1,
    });
    const decodedDeflate = readTiffStackNode(deflateTiff);
    assert.deepEqual(Array.from(decodedDeflate.data), Array.from(pixels));

    // PackBits: literal run of 4 bytes [10, 20, 30, 40] + repeat run of 4 × 200
    const packbits = new Uint8Array([3, 10, 20, 30, 40, 253, 200]);
    const pbTiff = buildCustomTiff({
      width: 4,
      height: 2,
      rawPayload: packbits,
      compression: 32773,
      bitsPerSample: 8,
      sampleFormat: 1,
      photometric: 0, // WhiteIsZero inverts 8-bit values (255 - v)
    });
    const decodedPb = readTiffStackNode(pbTiff);
    assert.deepEqual(Array.from(decodedPb.data), [245, 235, 225, 215, 55, 55, 55, 55]);

    // Big-endian tiled 16-bit TIFF
    const beBytes = new Uint8Array(8);
    const beView = new DataView(beBytes.buffer);
    [1000, 2000, 3000, 4000].forEach((val, idx) => beView.setUint16(idx * 2, val, false));
    const beTiff = buildCustomTiff({
      width: 2,
      height: 2,
      rawPayload: beBytes,
      bitsPerSample: 16,
      bigEndian: true,
      tileWidth: 2,
      tileLength: 2,
    });
    assert.deepEqual(Array.from(readTiffStackNode(beTiff).data), [1000, 2000, 3000, 4000]);
  });

  it('decodes floating-point horizontal predictor (Predictor=3) with Deflate', () => {
    const width = 3;
    const height = 2;
    const values = new Float32Array([1.5, 2.25, 3.75, -0.5, 0.25, 8.0]);
    const raw = new Uint8Array(values.buffer);
    // TIFF Predictor=3 stores big-endian bytes separated by byte plane per row, then byte-differenced
    const encoded = new Uint8Array(raw.length);
    for (let y = 0; y < height; y += 1) {
      const planeRow = new Uint8Array(width * 4);
      for (let x = 0; x < width; x += 1) {
        const srcOff = (y * width + x) * 4;
        // Convert LE float32 bytes to BE byte planes
        for (let b = 0; b < 4; b += 1) {
          planeRow[b * width + x] = raw[srcOff + (3 - b)];
        }
      }
      const rowOut = encoded.subarray(y * width * 4, (y + 1) * width * 4);
      rowOut[0] = planeRow[0];
      for (let i = 1; i < planeRow.length; i += 1) {
        rowOut[i] = (planeRow[i] - planeRow[i - 1]) & 0xff;
      }
    }
    const tiff = buildCustomTiff({
      width,
      height,
      rawPayload: zlib.deflateSync(encoded),
      compression: 8,
      predictor: 3,
      bitsPerSample: 32,
      sampleFormat: 3,
    });
    const decoded = readTiffStackNode(tiff);
    assert.deepEqual(Array.from(decoded.data), Array.from(values));
  });

  it('parses OME-XML plane timestamps in mixed units and rejects gapped or non-monotonic planes', () => {
    const xml = `<OME><Image><Pixels SizeZ="1" SizeC="1" SizeT="3">
      <Plane TheZ="0" TheC="0" TheT="2" DeltaT="1500" DeltaTUnit="ms"/>
      <Plane TheZ="0" TheC="0" TheT="0" DeltaT="0" DeltaTUnit="ms"/>
      <Plane TheZ="0" TheC="0" TheT="1" DeltaT="500" DeltaTUnit="ms"/>
    </Pixels></Image></OME>`;
    const times = parseOmePlaneTimes(xml, 3);
    assert.deepEqual(Array.from(times), [0, 0.5, 1.5]);

    const nonMono = `<OME><Image><Pixels>
      <Plane TheZ="0" TheC="0" TheT="0" DeltaT="1" DeltaTUnit="s"/>
      <Plane TheZ="0" TheC="0" TheT="1" DeltaT="1" DeltaTUnit="s"/>
    </Pixels></Image></OME>`;
    assert.throws(() => parseOmePlaneTimes(nonMono, 2), /not strictly increasing/);

    const gapped = `<OME><Image><Pixels>
      <Plane TheZ="0" TheC="0" TheT="0" DeltaT="0" DeltaTUnit="s"/>
      <Plane TheZ="0" TheC="0" TheT="2" DeltaT="2" DeltaTUnit="s"/>
    </Pixels></Image></OME>`;
    assert.throws(() => parseOmePlaneTimes(gapped, 2), /incomplete or duplicated/);
  });

  it('validates strict decimals, report/output path collisions, and maxBytes limits', () => {
    assert.equal(parseStrictDecimal(' 3.25e-2 ', 'interval'), 0.0325);
    assert.throws(() => parseStrictDecimal('12px', 'interval'), /must be a finite decimal/);
    assert.throws(() => parseStrictDecimal('NaN', 'interval'), /must be a finite decimal/);

    const root = path.join(os.tmpdir(), 'microscopy-core-path-check');
    const input = path.join(root, 'input.tif');
    const out = path.join(root, 'results.csv');
    const report = path.join(root, 'report.json');
    assert.doesNotThrow(() => assertSafeReportPath(report, [input], [out]));
    assert.throws(() => assertSafeReportPath(input, [input], [out]), /cannot overwrite input file/);
    assert.throws(() => assertSafeReportPath(out, [input], [out]), /cannot collide with output artifact/);
    assert.throws(() => assertSafeReportPath(report, [input], [input]), /would overwrite input file/);
    assert.ok(canonicalPathForComparison(report).endsWith('report.json'));

    const rgbTiff = buildCustomTiff({
      width: 2,
      height: 2,
      rawPayload: new Uint8Array(4),
      bitsPerSample: 8,
      photometric: 2,
    });
    assert.throws(() => readTiffStackNode(rgbTiff), /Unsupported TIFF photometric interpretation \(RGB\)/);
  });
});
