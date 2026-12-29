import assert from 'node:assert/strict';
import test from 'node:test';
import { arrayBuffer, dicomFile, dicomSeries, explicit, implicit, item, uint16, undefinedSequence } from '../../../test-utils/dicom-fixture.mjs';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { parseDicom, parseDicomHeader } from '../src/readers/dicom.js';

test('the header holds every element before the pixel data, the file meta group and private groups included', async () => {
  const [slice] = dicomSeries({ series: 3, slices: 1 });
  const header = await parseDicomHeader(arrayBuffer(slice.buffer));
  assert.equal(header.complete, true);
  assert.equal(header.meta.get(0x00020010).str, '1.2.840.10008.1.2.1');
  assert.equal(header.map.get(0x0008103e).str, 'test_scan_3');
  assert.deepEqual(header.map.get(0x00280010).numbers, [16]);
  assert.equal(header.map.has(0x7fe00010), false, 'pixel data is never read');
});

test('nested sequences keep their items, whichever length encoding they use', async () => {
  const nested = explicit(0x0040, 0xa730, 'SQ', undefinedSequence([
    item(explicit(0x0040, 0xa040, 'CS', 'TEXT'), true),
    item(Buffer.concat([
      explicit(0x0040, 0xa040, 'CS', 'CODE'),
      explicit(0x0040, 0xa730, 'SQ', item(explicit(0x0008, 0x0100, 'SH', '113000'))),
    ])),
  ]));
  const buffer = dicomFile('1.2.840.10008.1.2.1', [
    explicit(0x0008, 0x0060, 'CS', 'SR'),
    explicit(0x0029, 0x0010, 'LO', 'SIEMENS CSA HEADER'),
    explicit(0x0029, 0x1010, 'OB', Buffer.from([1, 2, 3, 4])),
    nested,
    explicit(0x0040, 0xa0b0, 'US', Buffer.concat([uint16(1), uint16(2)])),
  ]);
  const { map, complete } = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(complete, false, 'a file without pixel data is never complete');
  assert.equal(map.get(0x00291010).bytes.length, 4);
  const [first, second] = map.get(0x0040a730).items;
  assert.equal(first.get(0x0040a040).str, 'TEXT');
  assert.equal(second.get(0x0040a730).items[0].get(0x00080100).str, '113000');
  assert.deepEqual(map.get(0x0040a0b0).numbers, [1, 2], 'parsing resumes after the sequence');
});

test('a compressed transfer syntax still yields its header, and a cut prefix is incomplete', async () => {
  const pixels = Buffer.concat([
    Buffer.from([0xe0, 0x7f, 0x10, 0x00]),
    Buffer.from('OB'),
    Buffer.from([0, 0, 0xff, 0xff, 0xff, 0xff]),
  ]);
  const buffer = dicomFile('1.2.840.10008.1.2.4.70', [
    explicit(0x0008, 0x0060, 'CS', 'CT'),
    explicit(0x0020, 0x5000, 'AT', Buffer.from([0x20, 0x00, 0x32, 0x00])),
    explicit(0x0028, 0x0010, 'US', uint16(512)),
    pixels,
  ]);
  const whole = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(whole.complete, true);
  assert.equal(whole.transferSyntax, '1.2.840.10008.1.2.4.70');
  assert.deepEqual(whole.map.get(0x00205000).numbers, [0x00200032]);
  const prefix = await parseDicomHeader(arrayBuffer(buffer.subarray(0, buffer.length - pixels.length - 4)));
  assert.equal(prefix.complete, false);
  assert.equal(prefix.map.get(0x00080060).str, 'CT');
  assert.equal(prefix.map.has(0x00280010), false, 'a truncated element is left out, not misread');
});

test('a prefix cut inside a sequence item stops there instead of reading value bytes as elements', async () => {
  const value = Buffer.concat([explicit(0x0010, 0x0010, 'PN', 'GARBAGE'), Buffer.alloc(64)]);
  const buffer = dicomFile('1.2.840.10008.1.2.1', [
    explicit(0x0028, 0x0010, 'US', uint16(64)),
    explicit(0x5200, 0x9230, 'SQ', undefinedSequence([item(explicit(0x0099, 0x0001, 'OB', value), true)])),
  ]);
  const cut = buffer.indexOf(Buffer.from('GARBAGE')) + 16;
  const header = await parseDicomHeader(arrayBuffer(buffer.subarray(0, cut)));
  assert.equal(header.complete, false);
  assert.deepEqual([...header.map.keys()], [0x00280010, 0x52009230]);
});

test('Implicit VR elements take their VR from the dictionary the caller supplies', async () => {
  const body = [
    implicit(0x0008, 0x103e, 'scan'),
    implicit(0x0018, 0x9117, item(implicit(0x0018, 0x9087, Buffer.from(new Float64Array([1000]).buffer)))),
    implicit(0x0028, 0x0010, uint16(64)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(4)),
  ];
  const buffer = dicomFile('1.2.840.10008.1.2', body);
  const vrs = new Map([[0x00180087, 'DS'], [0x00189117, 'SQ'], [0x00189087, 'FD']]);
  const { map, implicitVR, complete } = await parseDicomHeader(arrayBuffer(buffer), { vrOf: (tag) => vrs.get(tag) });
  assert.equal(implicitVR, true);
  assert.equal(complete, true);
  assert.deepEqual(map.get(0x00189117).items[0].get(0x00189087).numbers, [1000]);
  const unknown = (await parseDicomHeader(arrayBuffer(buffer))).map.get(0x00189117);
  assert.equal(unknown.vr, 'UN', 'without a dictionary a defined-length sequence stays opaque');
});

test('probing unknown Implicit VR sequences is opt-in and follows nested private items', async () => {
  const nested = item(implicit(0x0008, 0x103e, 'scan'));
  const value = item(implicit(0x0029, 0x1020, nested));
  const buffer = dicomFile('1.2.840.10008.1.2', [
    implicit(0x0029, 0x1010, value),
    implicit(0x0029, 0x1030, Buffer.alloc(8)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(4)),
  ]);
  const opaque = await parseDicomHeader(arrayBuffer(buffer));
  assert.deepEqual(opaque.map.get(0x00291010), { vr: 'UN', bytes: new Uint8Array(value) });
  const { map, complete } = await parseDicomHeader(arrayBuffer(buffer), { probeSequences: true });
  assert.equal(map.get(0x00291010).vr, 'SQ');
  const inner = map.get(0x00291010).items[0].get(0x00291020);
  assert.equal(inner.vr, 'SQ');
  assert.equal(inner.items[0].get(0x0008103e).str, 'scan');
  assert.equal(map.get(0x00291030).vr, 'UN');
  assert.equal(complete, true);
});

test('a prefix cut at any byte, inside element headers, items or delimiters, is read without throwing', async () => {
  const pixels = explicit(0x7fe0, 0x0010, 'OW', Buffer.alloc(4));
  const buffer = dicomFile('1.2.840.10008.1.2.1', [
    explicit(0x0008, 0x0060, 'CS', 'MR'),
    explicit(0x0029, 0x1010, 'OB', Buffer.from([1, 2, 3, 4])),
    explicit(0x0040, 0xa730, 'SQ', undefinedSequence([
      item(explicit(0x0040, 0xa040, 'CS', 'TEXT'), true),
      item(explicit(0x0040, 0xa160, 'UT', 'free text')),
    ])),
    explicit(0x0040, 0xa731, 'SQ', item(explicit(0x0008, 0x0100, 'SH', '113000'))),
    explicit(0x0042, 0x0011, 'UN', Buffer.from([5, 6])),
    pixels,
  ]);
  const whole = [...(await parseDicomHeader(arrayBuffer(buffer))).map.keys()];
  for (let cut = 132; cut < buffer.length - pixels.length; cut++) {
    let header;
    await assert.doesNotReject(async () => { header = await parseDicomHeader(arrayBuffer(buffer.subarray(0, cut))); }, `cut at ${cut}`);
    assert.equal(header.complete, false, `cut at ${cut}`);
    const keys = [...header.map.keys()];
    assert.deepEqual(keys, whole.slice(0, keys.length), `cut at ${cut} reads only whole elements`);
  }
});

test('a file without the preamble that opens on its file meta group follows the transfer syntax it names', async () => {
  const body = [
    implicit(0x0008, 0x103e, 'scan'),
    implicit(0x0020, 0x000e, '1.2.3\0'),
    implicit(0x0028, 0x0010, uint16(64)),
    implicit(0x0028, 0x0011, uint16(32)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(64 * 32 * 2)),
  ];
  const buffer = dicomFile('1.2.840.10008.1.2', body).subarray(132);
  const header = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(header.implicitVR, true);
  assert.equal(header.meta.get(0x00020010).str, '1.2.840.10008.1.2');
  assert.equal(header.map.get(0x0008103e).str, 'scan');
  assert.deepEqual(header.map.get(0x00280010).numbers, [64]);
  assert.equal(header.complete, true);
  const { map } = parseDicom(arrayBuffer(buffer), { headerOnly: true });
  assert.deepEqual([map.get(0x00280010).numbers, map.get(0x00280011).numbers], [[64], [32]], 'the video reader agrees');
});

test('an Implicit VR file with neither preamble nor file meta is read as Implicit VR by both readers', async () => {
  const buffer = Buffer.concat([
    implicit(0x0008, 0x103e, 'scan'),
    implicit(0x0020, 0x000e, '1.2.3\0'),
    implicit(0x0028, 0x0010, uint16(64)),
    implicit(0x0028, 0x0011, uint16(32)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(64 * 32 * 2)),
  ]);
  const header = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(header.implicitVR, true);
  assert.equal(header.map.get(0x0008103e).str, 'scan');
  const { map, implicitVR } = parseDicom(arrayBuffer(buffer), { headerOnly: true });
  assert.equal(implicitVR, true);
  assert.deepEqual([map.get(0x00280010).numbers, map.get(0x00280011).numbers], [[64], [32]]);
});

test('a Deflated Explicit VR Little Endian dataset is inflated, whole or as a prefix', async () => {
  const dataset = Buffer.concat([
    explicit(0x0008, 0x0060, 'CS', 'MR'),
    explicit(0x0008, 0x103e, 'LO', 'deflated_scan'),
    explicit(0x0028, 0x0010, 'US', uint16(64)),
    explicit(0x0029, 0x1010, 'OB', randomBytes(200000)),
    explicit(0x0028, 0x0011, 'US', uint16(32)),
    explicit(0x7fe0, 0x0010, 'OW', Buffer.alloc(64 * 32 * 2)),
  ]);
  const meta = dicomFile('1.2.840.10008.1.2.1.99', []);
  const buffer = Buffer.concat([meta, deflateRawSync(dataset)]);
  const whole = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(whole.transferSyntax, '1.2.840.10008.1.2.1.99');
  assert.equal(whole.map.get(0x0008103e).str, 'deflated_scan');
  assert.deepEqual(whole.map.get(0x00280011).numbers, [32]);
  assert.equal(whole.complete, true);
  assert.equal(whole.headerBytes, null, 'the pixel offset is in inflated bytes, not the file');
  const prefix = await parseDicomHeader(arrayBuffer(buffer.subarray(0, meta.length + 100000)));
  assert.equal(prefix.complete, false);
  assert.equal(prefix.map.get(0x00080060).str, 'MR');
});

test('Float and Double Float Pixel Data end the header too, but not inside a sequence item', async () => {
  for (const [element, vr] of [[0x0008, 'OF'], [0x0009, 'OD']]) {
    const pixels = explicit(0x7fe0, element, vr, Buffer.alloc(64 * 8));
    const nested = explicit(0x0040, 0xa730, 'SQ', item(explicit(0x7fe0, element, vr, Buffer.alloc(8))));
    const buffer = dicomFile('1.2.840.10008.1.2.1', [explicit(0x0028, 0x0010, 'US', uint16(8)), nested, pixels]);
    const header = await parseDicomHeader(arrayBuffer(buffer));
    assert.equal(header.complete, true, vr);
    assert.equal(header.headerBytes, buffer.length - pixels.length, vr);
    assert.equal(header.map.get(0x0040a730).items[0].has((0x7fe0 * 0x10000 + element) >>> 0), true, `${vr} in an item is an element`);
  }
});

test('headerBytes is where the pixel data starts in the file', async () => {
  const [slice] = dicomSeries({ series: 3, slices: 1 });
  const header = await parseDicomHeader(arrayBuffer(slice.buffer));
  assert.equal(header.headerBytes, slice.buffer.length - (12 + 16 * 16 * 2));
  const cut = await parseDicomHeader(arrayBuffer(slice.buffer.subarray(0, header.headerBytes)));
  assert.equal(cut.headerBytes, null, 'a prefix that ends before the pixel data does not know it');
});

test('a probed sequence cannot expose its malformed tail as top-level tags', async () => {
  const nested = Buffer.concat([item(implicit(0x0008, 0x103e, 'scan')), implicit(0x0010, 0x0020, 'fake')]);
  const buffer = dicomFile('1.2.840.10008.1.2', [
    implicit(0x0011, 0x1001, nested),
    implicit(0x0028, 0x0010, uint16(32)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(64)),
  ]);
  const header = await parseDicomHeader(arrayBuffer(buffer), { probeSequences: true });
  assert.equal(header.complete, true);
  assert.equal(header.map.has(0x00100020), false);
  assert.deepEqual(header.map.get(0x00280010).numbers, [32]);
});

test('Explicit VR Big Endian headers, sequences, numeric VRs and pixels are read accurately', async () => {
  const LONG_VR = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'SQ', 'UT', 'UN', 'UC', 'UR', 'SV', 'UV']);
  const explicitBE = (group, element, vr, value) => {
    let payload = Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1');
    if (payload.length % 2 === 1) payload = Buffer.concat([payload, Buffer.from([vr === 'UI' ? 0 : 0x20])]);
    if (LONG_VR.has(vr)) {
      const head = Buffer.alloc(12);
      head.writeUInt16BE(group, 0);
      head.writeUInt16BE(element, 2);
      head.write(vr, 4, 'ascii');
      head.writeUInt32BE(payload.length, 8);
      return Buffer.concat([head, payload]);
    }
    const head = Buffer.alloc(8);
    head.writeUInt16BE(group, 0);
    head.writeUInt16BE(element, 2);
    head.write(vr, 4, 'ascii');
    head.writeUInt16BE(payload.length, 6);
    return Buffer.concat([head, payload]);
  };
  const uint16BE = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n, 0);
    return b;
  };
  const itemBE = (body) => {
    const head = Buffer.alloc(8);
    head.writeUInt16BE(0xfffe, 0);
    head.writeUInt16BE(0xe000, 2);
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const pixels = Buffer.alloc(4 * 2);
  pixels.writeInt16BE(1234, 0);
  pixels.writeInt16BE(-56, 2);
  pixels.writeInt16BE(32000, 4);
  pixels.writeInt16BE(0, 6);
  // Group 0002 meta is always Explicit VR Little Endian; dataset uses Explicit VR Big Endian.
  const buffer = dicomFile('1.2.840.10008.1.2.2', [
    explicitBE(0x0008, 0x0060, 'CS', 'MR'),
    explicitBE(0x0008, 0x103e, 'LO', 'big_endian_t1'),
    explicitBE(0x0020, 0x000e, 'UI', '1.2.840.999.1'),
    explicitBE(0x0028, 0x0010, 'US', uint16BE(2)),
    explicitBE(0x0028, 0x0011, 'US', uint16BE(2)),
    explicitBE(0x0028, 0x0100, 'US', uint16BE(16)),
    explicitBE(0x0028, 0x0103, 'US', uint16BE(1)),
    explicitBE(0x0040, 0xa730, 'SQ', itemBE(explicitBE(0x0040, 0xa040, 'CS', 'NESTED'))),
    explicitBE(0x7fe0, 0x0010, 'OW', pixels),
  ]);
  const header = await parseDicomHeader(arrayBuffer(buffer));
  assert.equal(header.complete, true);
  assert.equal(header.transferSyntax, '1.2.840.10008.1.2.2');
  assert.equal(header.littleEndian, false);
  assert.equal(header.map.get(0x00080060).str, 'MR');
  assert.equal(header.map.get(0x0008103e).str, 'big_endian_t1');
  assert.deepEqual(header.map.get(0x00280010).numbers, [2]);
  assert.deepEqual(header.map.get(0x00280011).numbers, [2]);
  assert.equal(header.map.get(0x0040a730).items[0].get(0x0040a040).str, 'NESTED');

  const parsed = parseDicom(arrayBuffer(buffer), { headerOnly: true });
  assert.equal(parsed.littleEndian, false);
  assert.deepEqual(parsed.map.get(0x00280010).numbers, [2]);

  const { readDicomFrames } = await import('../src/readers/dicom.js');
  const [frame] = readDicomFrames(arrayBuffer(buffer), 'be.dcm');
  assert.deepEqual([...frame.pixels], [1234, -56, 32000, 0]);

  // Explicit VR Big Endian 8-bit OW grayscale packs two pixels per 16-bit big-endian word (byte-swapped).
  const owGray = dicomFile('1.2.840.10008.1.2.2', [
    explicitBE(0x0028, 0x0002, 'US', uint16BE(1)),
    explicitBE(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    explicitBE(0x0028, 0x0010, 'US', uint16BE(2)),
    explicitBE(0x0028, 0x0011, 'US', uint16BE(3)),
    explicitBE(0x0028, 0x0100, 'US', uint16BE(8)),
    explicitBE(0x0028, 0x0103, 'US', uint16BE(0)),
    explicitBE(0x7fe0, 0x0010, 'OW', Buffer.from([228, 87, 107, 203, 150, 146])),
  ]);
  assert.deepEqual([...readDicomFrames(arrayBuffer(owGray), 'u8ow_B.dcm')[0].pixels], [87, 228, 203, 107, 146, 150]);

  // Explicit VR Big Endian 8-bit OW odd-length RGB (3x1x3 = 9 bytes padded to 10-byte OW): each word pair swaps.
  const owRgbOdd = dicomFile('1.2.840.10008.1.2.2', [
    explicitBE(0x0028, 0x0002, 'US', uint16BE(3)),
    explicitBE(0x0028, 0x0004, 'CS', 'RGB'),
    explicitBE(0x0028, 0x0006, 'US', uint16BE(0)),
    explicitBE(0x0028, 0x0010, 'US', uint16BE(1)),
    explicitBE(0x0028, 0x0011, 'US', uint16BE(3)),
    explicitBE(0x0028, 0x0100, 'US', uint16BE(8)),
    explicitBE(0x0028, 0x0103, 'US', uint16BE(0)),
    explicitBE(0x7fe0, 0x0010, 'OW', Buffer.from([141, 166, 166, 52, 52, 141, 10, 20, 0, 30])),
  ]);
  assert.deepEqual(
    [...readDicomFrames(arrayBuffer(owRgbOdd), 'SC_rgb_small_odd_big_endian.dcm')[0].pixels],
    [166, 141, 52, 166, 141, 52, 20, 10, 30],
  );

  // Explicit VR Big Endian 8-bit OB is a byte stream and must NOT be byte-swapped.
  const obGray = dicomFile('1.2.840.10008.1.2.2', [
    explicitBE(0x0028, 0x0002, 'US', uint16BE(1)),
    explicitBE(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    explicitBE(0x0028, 0x0010, 'US', uint16BE(1)),
    explicitBE(0x0028, 0x0011, 'US', uint16BE(4)),
    explicitBE(0x0028, 0x0100, 'US', uint16BE(8)),
    explicitBE(0x0028, 0x0103, 'US', uint16BE(0)),
    explicitBE(0x7fe0, 0x0010, 'OB', Buffer.from([10, 20, 30, 40])),
  ]);
  assert.deepEqual([...readDicomFrames(arrayBuffer(obGray), 'u8ob_B.dcm')[0].pixels], [10, 20, 30, 40]);
});
