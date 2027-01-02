import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode as encodePng } from 'fast-png';
import {
  imagejDescription,
  openTiffStackPages,
  writeTiffStack,
} from '@neurodesk/webapp-components/file-io/tiff';
import {
  channelChoices,
  decodeTextAutoEncoding,
  describedLayout,
  frameMajor,
  interleaveRgb,
  isPng,
  isTiff,
  isTiffFileName,
  readBrightfieldImage,
  readGreyscaleTiff,
  readMicroscopyImage,
  stemName,
  tiffLayout,
  writeImagejTiff,
  writeLabelsTiff,
} from '../src/image-io.js';

function makeOmeXml({ sizeX = 20, sizeY = 18, sizeZ = 1, sizeC = 1, sizeT = 1, order = 'XYZCT', px = null, channels = null, tiffData = '' }) {
  const pxAttrs = px
    ? `${px.x ? ` PhysicalSizeX="${px.x}" PhysicalSizeXUnit="µm"` : ''}${px.y ? ` PhysicalSizeY="${px.y}" PhysicalSizeYUnit="µm"` : ''}${px.z ? ` PhysicalSizeZ="${px.z}" PhysicalSizeZUnit="µm"` : ''}`
    : '';
  const chXml = (channels ?? Array.from({ length: sizeC }, (_, i) => `Ch${i + 1}`))
    .map((name, i) => `<Channel ID="Channel:0:${i}" Name="${name}"/>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="${order}" Type="uint16" SizeX="${sizeX}" SizeY="${sizeY}" SizeZ="${sizeZ}" SizeC="${sizeC}" SizeT="${sizeT}"${pxAttrs}>${chXml}${tiffData}</Pixels></Image></OME>`;
}

describe('@neurodesk/microscopy-core/image-io', () => {
  it('reads 16-bit PNGs and detects RGB vs greyscale in both stack and slices layouts', async () => {
    const width = 20;
    const height = 16;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      rgba[4 * i] = (i * 3) & 255;
      rgba[4 * i + 1] = (i * 5) & 255;
      rgba[4 * i + 2] = (i * 7) & 255;
      rgba[4 * i + 3] = 255;
    }
    const pngBuf = encodePng({ width, height, data: rgba, depth: 8, channels: 4 }).buffer;
    assert.equal(isPng(new Uint8Array(pngBuf)), true);
    assert.equal(isTiff(new Uint8Array(pngBuf)), false);

    const stackImg = await readMicroscopyImage('cells.png', pngBuf);
    assert.equal(stackImg.format, 'PNG');
    assert.equal(stackImg.isRgb, true);
    assert.equal(stackImg.planes.length, 3);
    assert.equal(stackImg.planes[0].data[5], 15);
    assert.equal(stackImg.planes[2].data[5], 35);

    const interleaved = interleaveRgb(stackImg.planes);
    assert.equal(interleaved.length, width * height * 3);
    assert.equal(interleaved[15], 15);
    assert.equal(interleaved[17], 35);

    const slicesImg = await readMicroscopyImage('cells.png', pngBuf, { layout: 'slices' });
    assert.equal(slicesImg.slices.length, 1);
    const choices = channelChoices(slicesImg);
    assert.equal(choices[0].id, 'rgb');
    assert.equal(choices[0].planesAt(0).length, 3);
    assert.equal(choices.length, 4);
  });

  it('reads 3D multi-channel OME-TIFF stacks in stack and slices layouts and preserves spacing', async () => {
    const width = 20;
    const height = 18;
    const sizeZ = 3;
    const sizeC = 2;
    const plane = width * height;
    const data = new Uint16Array(sizeZ * sizeC * plane);
    // XYZCT => Z varies fastest: pages = [Z0C0, Z1C0, Z2C0, Z0C1, Z1C1, Z2C1]
    for (let c = 0; c < sizeC; c += 1) {
      for (let z = 0; z < sizeZ; z += 1) {
        const pageIdx = c * sizeZ + z;
        data.fill((c + 1) * 100 + z, pageIdx * plane, (pageIdx + 1) * plane);
      }
    }
    const ome = makeOmeXml({
      sizeX: width,
      sizeY: height,
      sizeZ,
      sizeC,
      order: 'XYZCT',
      px: { x: 0.25, y: 0.25, z: 1.5 },
      channels: ['DAPI', 'GFP'],
    });
    const tiff = writeTiffStack({ width, height, data, description: ome }).buffer;
    assert.equal(isTiff(new Uint8Array(tiff)), true);

    const stacked = await readMicroscopyImage('vol.ome.tif', tiff);
    assert.equal(stacked.format, 'OME-TIFF');
    assert.equal(stacked.depth, 3);
    assert.equal(stacked.is3dHint, true);
    assert.equal(stacked.stack.channels.length, 2);
    assert.equal(stacked.stack.channels[0].label, 'DAPI');
    assert.equal(stacked.stack.channels[1].label, 'GFP');
    assert.equal(stacked.stack.channels[0].data[2 * plane], 102);
    assert.equal(stacked.stack.channels[1].data[plane], 201);
    assert.deepEqual(stacked.spacing, { x: 0.25, y: 0.25, z: 1.5, unit: 'micron' });

    const sliced = await readMicroscopyImage('vol.ome.tif', tiff, { layout: 'slices' });
    assert.equal(sliced.depth, 3);
    assert.equal(sliced.slices.length, 3);
    assert.equal(sliced.slices[2][0].data[0], 102);
    assert.equal(sliced.slices[1][1].data[0], 201);
    assert.equal(sliced.slices[0][0].label, 'DAPI');
  });

  it('rejects OME time-series and BinaryOnly companion files clearly', async () => {
    const data = new Uint16Array(20 * 18 * 2);
    const tsXml = makeOmeXml({ sizeZ: 1, sizeC: 1, sizeT: 2 });
    const tsBuf = writeTiffStack({ width: 20, height: 18, data, description: tsXml }).buffer;
    await assert.rejects(() => readMicroscopyImage('movie.ome.tif', tsBuf), /time series/);

    const companion = '<?xml version="1.0"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><BinaryOnly MetadataFile="meta.companion.ome" UUID="urn:uuid:1"/></OME>';
    const compBuf = writeTiffStack({ width: 20, height: 18, data: new Uint16Array(20 * 18), description: companion }).buffer;
    await assert.rejects(() => readMicroscopyImage('part.ome.tif', compBuf), /companion file/);
  });

  it('parses describedLayout with explicit TiffData ordering and omits pixelSize when absent on 2D OME', () => {
    const xml2d = makeOmeXml({ sizeZ: 1, sizeC: 2, channels: ['A &amp; B', 'Cy5'] });
    const layout2d = describedLayout('two.ome.tif', xml2d, [0, 1]);
    assert.deepEqual(layout2d, { format: 'OME-TIFF', depth: 1, names: ['A & B', 'Cy5'] });

    const xml3d = makeOmeXml({
      sizeZ: 2,
      sizeC: 1,
      tiffData: '<TiffData FirstZ="1" FirstC="0" FirstT="0" IFD="0" PlaneCount="1"/><TiffData FirstZ="0" FirstC="0" FirstT="0" IFD="1" PlaneCount="1"/>',
    });
    const layout3d = describedLayout('swapped.ome.tif', xml3d, [0, 1]);
    assert.deepEqual(layout3d.pageMap, [[1], [0]]);
  });

  it('reads RGB brightfield images and rejects greyscale inputs', async () => {
    const width = 16;
    const height = 16;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      rgb[3 * i] = 200;
      rgb[3 * i + 1] = 150;
      rgb[3 * i + 2] = 100;
    }
    const rgbPng = encodePng({ width, height, data: rgb, depth: 8, channels: 3 }).buffer;
    const parsed = await readBrightfieldImage('he.png', rgbPng);
    assert.equal(parsed.format, 'PNG');
    assert.equal(parsed.rgbChw.length, 3 * width * height);
    assert.equal(parsed.rgbChw[0], 200);
    assert.equal(parsed.rgbChw[width * height], 150);
    assert.equal(parsed.rgbChw[2 * width * height], 100);

    const grayPng = encodePng({ width, height, data: new Uint8Array(width * height), depth: 8, channels: 1 }).buffer;
    await assert.rejects(() => readBrightfieldImage('gray.png', grayPng), /requires a 2D RGB brightfield image/);
  });

  it('writes 16-bit and 32-bit label TIFFs with micron and autoNm sub-nanometre scaling', async () => {
    const labels16 = new Uint32Array(20 * 16 * 2);
    labels16[10] = 7;
    labels16[20 * 16 + 5] = 42;
    const tiffMicron = writeLabelsTiff(labels16, 20, 16, 2, { x: 0.5, y: 0.5, z: 2, unit: 'micron' });
    const inspected = await openTiffStackPages(tiffMicron.buffer);
    assert.equal(inspected.pages, 2);
    assert.ok(Math.abs(inspected.metadata.pixelSize.x - 0.5) < 1e-4);
    assert.ok(Math.abs(inspected.metadata.pixelSize.z - 2) < 1e-4);

    // Sub-nm spacing with autoNm switches unit to nm so TIFF rational stays finite
    const emTiff = writeLabelsTiff(new Uint16Array(20 * 16), 20, 16, 1, { x: 0.0005, y: 0.0005 }, { autoNm: true });
    const emPages = await openTiffStackPages(emTiff.buffer);
    assert.equal(emPages.metadata.declaredSpacing.unit, 'nm');
    assert.ok(Math.abs(emPages.metadata.pixelSize.x - 0.0005) < 1e-6);

    // Label ID > 65535 promotes to 32-bit TIFF
    const bigLabels = new Uint32Array(16 * 16);
    bigLabels[0] = 70000;
    const bigTiff = writeLabelsTiff(bigLabels, 16, 16, 1);
    const bigPages = await openTiffStackPages(bigTiff.buffer);
    const page0 = await bigPages.readPage(0);
    assert.equal(page0[0], 70000);
  });

  it('handles greyscale stack layout, ImageJ TIFF round-trip, frameMajor, stemName, and UTF-16 decoding', async () => {
    const src = Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const buf = writeImagejTiff({ data: src, dims: [2, 2, 2], spacing: [0.5, 0.5, 1.5], unit: 'micron' });
    const layout = await tiffLayout(buf);
    assert.deepEqual(layout.dims, [2, 2, 2]);
    assert.equal(layout.unit, 'micron');
    assert.ok(Math.abs(layout.spacing[0] - 0.5) < 1e-4);
    assert.ok(Math.abs(layout.spacing[2] - 1.5) < 1e-4);

    const read = await readGreyscaleTiff(buf);
    assert.deepEqual(Array.from(read.data), Array.from(src));

    const multiT = writeTiffStack({
      width: 4,
      height: 4,
      data: new Uint8Array(4 * 4 * 2),
      description: imagejDescription({ slices: 1, frames: 2 }),
    }).buffer;
    await assert.rejects(() => tiffLayout(multiT), /hyperstack/);

    assert.deepEqual(Array.from(frameMajor(Float32Array.from([1, 2, 3, 4, 5, 6]))), [1, 4, 2, 5, 3, 6]);
    assert.equal(stemName('sample.ome.tiff'), 'sample');
    assert.equal(stemName('brain.nii.gz'), 'brain');
    assert.equal(isTiffFileName('stack.OME.TIF'), true);
    assert.equal(isTiffFileName('photo.png'), false);

    // UTF-16LE with BOM
    const text = 'hello µm';
    const utf16le = new Uint8Array(2 + text.length * 2);
    utf16le[0] = 0xff;
    utf16le[1] = 0xfe;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      utf16le[2 + 2 * i] = code & 0xff;
      utf16le[2 + 2 * i + 1] = code >> 8;
    }
    assert.equal(decodeTextAutoEncoding(utf16le, 'test.csv'), text);
    assert.throws(() => decodeTextAutoEncoding(utf16le.subarray(2), 'bomless.csv'), /without a byte-order mark/);
  });
});
