// The image reader on small tifffile and Pillow files (fixtures/make_fixtures.py) and the label TIFF.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeLabelTiff } from "@neurodesk/webapp-components/file-io/tiff";
import { channelChoices, describedLayout, MAX_PIXELS, readImage } from "../src/image-io.js";
import { channelToUint8 } from "../src/preprocess.js";

const fixture = (name) => {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};
const base = (x, y) => (x * 7 + y * 3) & 255;

test("an RGB TIFF is three colour planes, offered together and one by one", async () => {
  const image = await readImage("rgb.tif", fixture("rgb.tif"));
  assert.equal(image.width, 10);
  assert.equal(image.height, 12);
  assert.deepEqual(image.planes.map((plane) => plane.label), ["red", "green", "blue"]);
  assert.equal(image.planes[2].data[1 * 10 + 2], base(2, 1) + 2);
  assert.deepEqual(channelChoices(image).map((item) => item.id), ["rgb", "0", "1", "2"]);
});

test("an alpha sample is left out; an unspecified extra sample is its own channel", async () => {
  const rgba = await readImage("rgba.tif", fixture("rgba.tif"));
  assert.deepEqual(rgba.planes.map((plane) => plane.label), ["red", "green", "blue"]);
  const two = await readImage("two-samples.tif", fixture("two-samples.tif"));
  assert.deepEqual(two.planes.map((plane) => plane.label), ["sample 1", "sample 2"]);
  assert.equal(two.planes[1].data[5], base(5, 0) + 5);
  // Two samples are not colour: each is offered alone, greyscale.
  assert.deepEqual(channelChoices(two).map((item) => item.id), ["0", "1"]);
});

test("ExtraSamples alpha is left out in either order", async () => {
  // red, green, blue = base + 0..2; the unspecified sample is base + 3; alpha is 255.
  for (const name of ["extras-0-2.tif", "extras-2-0.tif"]) {
    const image = await readImage(name, fixture(name));
    assert.deepEqual(image.planes.map((plane) => plane.label), ["red", "green", "blue", "sample 4"].map((label, i) => (name === "extras-2-0.tif" && i === 3 ? "sample 5" : label)), name);
    assert.equal(image.planes[3].data[1], base(1, 0) + 3, name);
    assert.deepEqual(channelChoices(image).map((item) => item.label), ["Colour (RGB)", ...image.planes.map((plane) => plane.label)], name);
  }
});

test("16-bit and float TIFFs keep their values", async () => {
  const image = await readImage("uint16.tif", fixture("uint16.tif"));
  assert.ok(image.planes[0].data instanceof Uint16Array);
  assert.equal(image.planes[0].data[11 * 10 + 9], base(9, 11) * 300);
  assert.equal(image.format, "TIFF");
});

test("NaN pixels are read, then refused before the model sees them", async () => {
  const image = await readImage("nan.tif", fixture("nan.tif"));
  assert.ok(Number.isNaN(image.planes[0].data[3 * 10 + 4]));
  assert.throws(() => channelToUint8(image.planes[0].data), /NaN or infinite/);
});

test("OME-TIFF channels take their names; OME and ImageJ Z-stacks are read as 3D volumes", async () => {
  const image = await readImage("two-channels.ome.tif", fixture("two-channels.ome.tif"));
  assert.equal(image.format, "OME-TIFF");
  assert.equal(image.depth, 1);
  assert.deepEqual(image.planes.map((plane) => plane.label), ["DAPI", "GFP & co"]);
  assert.equal(image.planes[1].data[4], base(4, 0) * 2);

  const stack = await readImage("stack.ome.tif", fixture("stack.ome.tif"));
  assert.equal(stack.format, "OME-TIFF");
  assert.equal(stack.depth, 3);
  assert.equal(stack.slices.length, 3);
  assert.equal(channelChoices(stack)[0].planesAt(2)[0].data[1], base(1, 0));

  const ijStack = await readImage("zstack-imagej.tif", fixture("zstack-imagej.tif"));
  assert.equal(ijStack.format, "ImageJ TIFF");
  assert.equal(ijStack.depth, 2);
  assert.equal(ijStack.slices.length, 2);

  const hyperstack = await readImage("hyperstack.tif", fixture("hyperstack.tif"));
  assert.equal(hyperstack.format, "ImageJ TIFF");
  assert.equal(hyperstack.depth, 1);
  assert.deepEqual(hyperstack.planes.map((plane) => plane.label), ["Channel 1", "Channel 2"]);
});

test("OME-TIFF channel names follow TiffData, not IFD order", async () => {
  // IFD 0 holds GFP (base * 2) and IFD 1 DAPI (base).
  const image = await readImage("mapped.ome.tif", fixture("mapped.ome.tif"));
  assert.deepEqual(image.planes.map((plane) => [plane.label, plane.data[1]]), [["GFP", base(1, 0) * 2], ["DAPI", base(1, 0)]]);
});

test("TiffData layouts the reader cannot follow are refused", () => {
  const xml = (tiffData, uuid = "") => `<OME UUID="urn:uuid:a"><Image ID="Image:0"><Pixels SizeC="2" SizeZ="1" SizeT="1">`
    + `<Channel Name="A" SamplesPerPixel="1"/><Channel Name="B" SamplesPerPixel="1"/>${tiffData}${uuid}</Pixels></Image></OME>`;
  assert.deepEqual(describedLayout("x", xml('<TiffData IFD="0" PlaneCount="2"/>'), [0, 1]).names, ["A", "B"]);
  assert.deepEqual(describedLayout("x", xml(""), [0, 1]).names, ["A", "B"]);
  assert.deepEqual(describedLayout("x", xml('<TiffData IFD="0" FirstC="1"/><TiffData IFD="1"/>'), [0, 1]).names, ["B", "A"]);
  assert.deepEqual(describedLayout("x", xml('<TiffData IFD="0"><UUID FileName="x.ome.tif">urn:uuid:a</UUID></TiffData><TiffData IFD="1" FirstC="1"/>'), [0, 1]).names, ["A", "B"]);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="0"><UUID FileName="y.ome.tif">urn:uuid:b</UUID></TiffData><TiffData IFD="1" FirstC="1"/>'), [0, 1]), /another file/);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="0"/><TiffData IFD="1"/>'), [0, 1]), /a channel in two IFDs/);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="0" PlaneCount="2"/><TiffData IFD="1" FirstC="1"/>'), [0, 1]), /IFD 1 named twice/);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="0" FirstC="2"/>'), [0, 1]), /channel 3 of 2/);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="0" FirstZ="1"/>'), [0, 1]), /beyond Z 0/);
  assert.throws(() => describedLayout("x", xml('<TiffData IFD="2" PlaneCount="2"/>'), [0, 1]), /IFD 0\) its OME-XML assigns to no channel/);
});

test("OME-XML with a namespace prefix, single quotes and entities is understood", () => {
  const xml = `<?xml version="1.0"?><ome:OME xmlns:ome="http://www.openmicroscopy.org/Schemas/OME/2016-06"><ome:Image ID='Image:0'>`
    + `<ome:Pixels SizeC='2' SizeZ="1" SizeT='1'><ome:Channel Name='A &amp; B'/><ome:Channel Name="&#67;y5"/></ome:Pixels></ome:Image></ome:OME>`;
  assert.deepEqual(describedLayout("x.ome.tif", xml, [0, 1]), { format: "OME-TIFF", depth: 1, names: ["A & B", "Cy5"] });
  assert.throws(() => describedLayout("x.ome.tif", xml.replace("SizeT='1'", "SizeT='4'"), [0, 1]), /time series/);
  const two = xml.replace("</ome:OME>", "<ome:Image ID='Image:1'><ome:Pixels SizeC='1'/></ome:Image></ome:OME>");
  assert.throws(() => describedLayout("x.ome.tif", two, [0, 1]), /holds 2 OME images/);
});

test("OME-TIFF 3D Z-stacks map XYZTC and XYTZC identically to Z-fastest ordering", () => {
  for (const order of ["XYZCT", "XYZTC", "XYTZC"]) {
    const xml = `<OME><Image ID="Image:0"><Pixels DimensionOrder="${order}" SizeC="2" SizeZ="3" SizeT="1"><Channel Name="A"/><Channel Name="B"/></Pixels></Image></OME>`;
    const layout = describedLayout("stack.ome.tif", xml, [0, 1, 2, 3, 4, 5]);
    assert.equal(layout.depth, 3);
    assert.deepEqual(layout.pageMap, [[0, 3], [1, 4], [2, 5]], order);
    const xmlTd = xml.replace("</Pixels>", '<TiffData IFD="0" PlaneCount="6"/></Pixels>');
    const layoutTd = describedLayout("stack.ome.tif", xmlTd, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(layoutTd.pageMap, [[0, 3], [1, 4], [2, 5]], `${order} TiffData`);
  }
  const xmlCz = `<OME><Image ID="Image:0"><Pixels DimensionOrder="XYTCZ" SizeC="2" SizeZ="3" SizeT="1"><Channel Name="A"/><Channel Name="B"/></Pixels></Image></OME>`;
  assert.deepEqual(describedLayout("stack.ome.tif", xmlCz, [0, 1, 2, 3, 4, 5]).pageMap, [[0, 1], [2, 3], [4, 5]]);
});

test("a palette TIFF is its red, green and blue colours, offered together", async () => {
  const image = await readImage("palette-blue.tif", fixture("palette-blue.tif"));
  assert.deepEqual(image.planes.map((plane) => plane.label), ["red", "green", "blue"]);
  assert.deepEqual(channelChoices(image).map((item) => item.id), ["rgb", "0", "1", "2"]);
  const index = Array.from({ length: 12 * 10 }, (_, i) => base(i % 10, Math.floor(i / 10)) % 4);
  assert.deepEqual(image.planes.map((plane) => Array.from(plane.data)), [index.map(() => 0), index.map(() => 0), index.map((k) => k * 80)]);
});

test("palette, 1-bit and 16-bit PNGs are unpacked", async () => {
  const palette = await readImage("palette.png", fixture("palette.png"));
  assert.deepEqual(palette.planes.map((plane) => plane.label), ["red", "green", "blue"]);
  // Index base % 4 → [black, red, green, blue].
  const index = base(1, 0) % 4;
  assert.deepEqual(palette.planes.map((plane) => plane.data[1]), [[0, 0, 0], [255, 0, 0], [0, 255, 0], [0, 0, 255]][index]);
  const bits = await readImage("bits.png", fixture("bits.png"));
  assert.equal(bits.planes.length, 1);
  assert.deepEqual([...bits.planes[0].data.slice(0, 4)], [0, 1, 0, 1].map((_, x) => base(x, 0) % 2));
  const grey = await readImage("grey16.png", fixture("grey16.png"));
  assert.equal(grey.planes[0].data[2 * 10 + 3], base(3, 2) * 200);
});

test("other files and tiny images are refused", async () => {
  await assert.rejects(readImage("x.nii", new Uint8Array(16).buffer), /not a TIFF, OME-TIFF or PNG/);
});

test("images over 4096 × 4096 pixels are refused before decoding", async () => {
  assert.equal(MAX_PIXELS, 4096 * 4096);
  const header = (width, height) => {
    const bytes = writeLabelTiff(new Uint32Array(64), 8, 8);
    const view = new DataView(bytes.buffer);
    // ImageWidth and ImageLength are the second and third entries of the first IFD, after NewSubfileType.
    const ifd = view.getUint32(4, true);
    assert.deepEqual([view.getUint16(ifd + 2 + 12, true), view.getUint16(ifd + 2 + 24, true)], [256, 257]);
    view.setUint32(ifd + 2 + 12 + 8, width, true);
    view.setUint32(ifd + 2 + 24 + 8, height, true);
    return bytes.buffer;
  };
  await assert.rejects(readImage("big.tif", header(4097, 4096)), /4097 × 4096; split images over 16 megapixels \(4096 × 4096\) into tiles first/);
  await assert.rejects(readImage("big.tif", header(4096, 4096)), (error) => !/megapixels/.test(error.message));
  // A sample type geotiff cannot decode (64-bit unsigned) is refused for its size first.
  const uint64 = header(4097, 4096);
  const view = new DataView(uint64);
  const ifd = view.getUint32(4, true);
  assert.equal(view.getUint16(ifd + 2 + 36, true), 258);
  view.setUint16(ifd + 2 + 36 + 8, 64, true);
  await assert.rejects(readImage("big.tif", uint64), /4097 × 4096; split images over 16 megapixels \(4096 × 4096\) into tiles first/);
});

test("2D ImageJ and OME-TIFF pixel sizes are read and preserved in exported 2D label TIFFs", async () => {
  const { inspectTiffStack, writeTiffStack, imagejDescription } = await import("@neurodesk/webapp-components/file-io/tiff");
  const { writeLabelsTiff } = await import("../src/image-io.js");

  const raw = new Uint8Array(16 * 16).fill(100);
  const ijInput = writeTiffStack({
    width: 16,
    height: 16,
    data: raw,
    pixelSize: { x: 0.65, y: 0.65 },
    description: imagejDescription({ slices: 1, unit: "micron" }),
  });
  const decoded = await readImage("nuc_cal.tif", ijInput.buffer);
  assert.ok(decoded.pixelSize, "expected pixelSize from 2D ImageJ TIFF");
  assert.ok(Math.abs(decoded.pixelSize.x - 0.65) < 1e-6);
  assert.ok(Math.abs(decoded.pixelSize.y - 0.65) < 1e-6);

  const labels = new Uint32Array(16 * 16);
  labels[5 * 16 + 5] = 1;
  const labelBytes = writeLabelsTiff(labels, 16, 16, 1, decoded.pixelSize);
  const labelInfo = await inspectTiffStack(labelBytes.buffer);
  assert.equal(labelInfo.metadata.kind, "imagej");
  assert.ok(Math.abs(labelInfo.metadata.pixelSize.x - 0.65) < 1e-6);
  assert.ok(Math.abs(labelInfo.metadata.pixelSize.y - 0.65) < 1e-6);

  // Uncalibrated 2D images still export valid label TIFFs without inventing a pixel size.
  const uncalBytes = writeLabelsTiff(labels, 16, 16, 1, null);
  const uncalInfo = await inspectTiffStack(uncalBytes.buffer);
  assert.equal(uncalInfo.metadata.pixelSize.x, null);
});

test("sub-nanometre EM label TIFFs use unit=nm to avoid uint32 overflow while >= 1 nm output is byte-identical", async () => {
  const { writeTiffStack, imagejDescription } = await import("@neurodesk/webapp-components/file-io/tiff");
  const { writeLabelsTiff } = await import("../src/image-io.js");

  const labels2D = new Uint16Array(16 * 16);
  labels2D[3 * 16 + 4] = 1;

  // Round-trip 0.05, 0.2, 0.9, and 1.0 nm (in micrometres)
  for (const nm of [0.05, 0.2, 0.9, 1.0]) {
    const um = nm / 1000;
    const bytes = writeLabelsTiff(labels2D, 16, 16, 1, { x: um, y: um, z: null });
    const back = await readImage(`em_${nm}nm.tif`, bytes.buffer);
    assert.ok(Math.abs(back.pixelSize.x - um) / um < 1e-5, `x round-trip for ${nm} nm`);
    assert.ok(Math.abs(back.pixelSize.y - um) / um < 1e-5, `y round-trip for ${nm} nm`);
  }

  // Different x and y (both < 1 nm, and one < 1 nm with one >= 1 nm)
  for (const [xNm, yNm] of [[0.2, 0.5], [0.2, 2.0]]) {
    const xUm = xNm / 1000;
    const yUm = yNm / 1000;
    const bytes = writeLabelsTiff(labels2D, 16, 16, 1, { x: xUm, y: yUm, z: null });
    const back = await readImage(`em_${xNm}x${yNm}.tif`, bytes.buffer);
    assert.ok(Math.abs(back.pixelSize.x - xUm) / xUm < 1e-5, `aniso x for ${xNm}x${yNm}`);
    assert.ok(Math.abs(back.pixelSize.y - yUm) / yUm < 1e-5, `aniso y for ${xNm}x${yNm}`);
  }

  // 3D Z-stack with sub-nm XY and nm Z spacing
  const labels3D = new Uint16Array(3 * 16 * 16);
  labels3D[16 * 16 + 5] = 1;
  const stackBytes = writeLabelsTiff(labels3D, 16, 16, 3, { x: 0.0002, y: 0.0002, z: 0.0015 });
  const stackBack = await readImage("em_stack.tif", stackBytes.buffer);
  assert.equal(stackBack.depth, 3);
  assert.ok(Math.abs(stackBack.pixelSize.x - 0.0002) / 0.0002 < 1e-5);
  assert.ok(Math.abs(stackBack.pixelSize.y - 0.0002) / 0.0002 < 1e-5);
  assert.ok(Math.abs(stackBack.pixelSize.z - 0.0015) / 0.0015 < 1e-5);

  // Only x known or only y known
  for (const px of [{ x: 0.0002, y: null, z: null }, { x: null, y: 0.0002, z: null }]) {
    const bytes = writeLabelsTiff(labels2D, 16, 16, 1, px);
    const back = await readImage("em_single_axis.tif", bytes.buffer);
    assert.ok(Math.abs(back.pixelSize.x - 0.0002) / 0.0002 < 1e-5);
    assert.ok(Math.abs(back.pixelSize.y - 0.0002) / 0.0002 < 1e-5);
  }

  // Values >= 1 nm (1.0 nm and 0.65 um) produce byte-identical TIFFs to micron encoding
  for (const um of [0.001, 0.65]) {
    const actual = writeLabelsTiff(labels2D, 16, 16, 1, { x: um, y: um, z: null });
    const expected = writeTiffStack({
      width: 16,
      height: 16,
      data: labels2D,
      pixelSize: { x: um, y: um },
      description: imagejDescription({ slices: 1, spacing: null, unit: "micron" }),
    });
    assert.deepEqual(actual, expected, `byte-identical at ${um} um`);
  }
});
