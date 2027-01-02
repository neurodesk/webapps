import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync, deflateSync } from 'node:zlib';
import {
  dicomFile,
  dicomSeries,
  explicit,
  implicit,
  item,
  uint16,
  undefinedSequence,
} from '../../../test-utils/dicom-fixture.mjs';
import { findRawDeflateEnd, unwrapZlibRawSlice } from '../src/validator/deflate-bounds.ts';
import { parseDicomBuffer } from '../src/validator/dicom-parser.ts';
import {
  buildValidationReport,
  formatFindingsCsv,
  formatReportJson,
  validateDicomBuffer,
} from '../src/validator/iod-validator.ts';
import { resolveEncapsulatedFrames } from '../src/validator/pixel-preview.ts';
import { getDicomSpec, lookupUid } from '../src/validator/spec-loader.ts';
import { isVmValid, validateVrValue } from '../src/validator/vr-validator.ts';
import goldenParity from './fixtures/reference-parity.json' with { type: 'json' };

const TS_IMPLICIT_LE = '1.2.840.10008.1.2';
const TS_EXPLICIT_LE = '1.2.840.10008.1.2.1';
const TS_DEFLATED_LE = '1.2.840.10008.1.2.1.99';
const TS_EXPLICIT_BE = '1.2.840.10008.1.2.2';

function explicitBE(group, element, vr, value) {
  let data = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  if (data.length % 2) data = Buffer.concat([data, Buffer.from([vr === 'UI' ? 0 : 32])]);
  const longVr = ['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'].includes(vr);
  const head = Buffer.alloc(longVr ? 12 : 8);
  head.writeUInt16BE(group, 0);
  head.writeUInt16BE(element, 2);
  head.write(vr, 4);
  if (longVr) head.writeUInt32BE(data.length, 8);
  else head.writeUInt16BE(data.length, 6);
  return Buffer.concat([head, data]);
}

function uint16BE(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(value, 0);
  return b;
}

function minimalSecondaryCaptureElements() {
  return [
    explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
    explicit(0x0008, 0x0018, 'UI', '1.2.826.0.1.3680043.10.543.77.1'),
    explicit(0x0008, 0x0020, 'DA', '20260101'),
    explicit(0x0008, 0x0030, 'TM', '120000'),
    explicit(0x0008, 0x0050, 'SH', ''),
    explicit(0x0008, 0x0060, 'CS', 'OT'),
    explicit(0x0008, 0x0064, 'CS', 'WSD'),
    explicit(0x0008, 0x0090, 'PN', ''),
    explicit(0x0010, 0x0010, 'PN', 'Test^SC'),
    explicit(0x0010, 0x0020, 'LO', 'PAT01'),
    explicit(0x0010, 0x0030, 'DA', ''),
    explicit(0x0010, 0x0040, 'CS', ''),
    explicit(0x0020, 0x000d, 'UI', '1.2.826.0.1.3680043.10.543.77'),
    explicit(0x0020, 0x000e, 'UI', '1.2.826.0.1.3680043.10.543.77.2'),
    explicit(0x0020, 0x0010, 'SH', ''),
    explicit(0x0020, 0x0011, 'IS', '1'),
    explicit(0x0020, 0x0013, 'IS', '1'),
    explicit(0x0020, 0x0020, 'CS', ''),
    explicit(0x0028, 0x0002, 'US', uint16(1)),
    explicit(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    explicit(0x0028, 0x0010, 'US', uint16(4)),
    explicit(0x0028, 0x0011, 'US', uint16(4)),
    explicit(0x0028, 0x0100, 'US', uint16(8)),
    explicit(0x0028, 0x0101, 'US', uint16(8)),
    explicit(0x0028, 0x0102, 'US', uint16(7)),
    explicit(0x0028, 0x0103, 'US', uint16(0)),
    explicit(0x7fe0, 0x0010, 'OB', Buffer.alloc(16)),
  ];
}

test('bundled DICOM 2026e specification covers core neuroimaging, oncology, and Supplement 221 dermoscopy IODs', () => {
  const spec = getDicomSpec();
  assert.equal(spec.meta.edition, '2026e');
  assert.ok(Object.keys(spec.iods).length >= 150);
  assert.ok(Object.keys(spec.modules).length >= 600);
  assert.ok(Object.keys(spec.dictionary).length >= 5000);

  const requiredIods = {
    '1.2.840.10008.5.1.4.1.1.4': 'MR Image IOD',
    '1.2.840.10008.5.1.4.1.1.4.1': 'Enhanced MR Image IOD',
    '1.2.840.10008.5.1.4.1.1.2': 'CT Image IOD',
    '1.2.840.10008.5.1.4.1.1.128': 'Positron Emission Tomography Image IOD',
    '1.2.840.10008.5.1.4.1.1.481.5': 'RT Plan IOD',
    '1.2.840.10008.5.1.4.1.1.7': 'Secondary Capture Image IOD',
    '1.2.840.10008.5.1.4.1.1.77.1.7': 'Dermoscopic Photography Image IOD',
  };
  for (const [uid, expectedTitle] of Object.entries(requiredIods)) {
    assert.equal(spec.iods[uid]?.title, expectedTitle, `IOD ${uid}`);
  }
  assert.equal(lookupUid(TS_EXPLICIT_LE)?.name, 'Explicit VR Little Endian');
});

test('offline CI parity matches committed dicom-validator 0.9.1 reference outputs across UN, empty values, DS enums, charsets, Sup 221, PET, command group, and deflated cases', async () => {
  assert.equal(goldenParity.edition, '2026e');
  assert.ok(goldenParity.cases.length >= 14);

  for (const entry of goldenParity.cases) {
    const buf = Buffer.from(entry.dicomBase64, 'base64');
    for (const [modeName, opts] of [
      ['plain', { checkAdvisories: false, suppressVrWarnings: false }],
      ['suppressVr', { checkAdvisories: false, suppressVrWarnings: true }],
    ]) {
      const expected = entry[modeName];
      const { result } = await validateDicomBuffer(buf, `${entry.name}.dcm`, opts);
      const actualKeys = Object.entries(result.moduleErrors)
        .flatMap(([m, errs]) => Object.entries(errs).map(([t, e]) => `${m}|${t}|${e.type}|${e.code}|${e.scope}`))
        .sort();
      assert.equal(result.status, expected.status, `${entry.name} [${modeName}]: status`);
      assert.equal(result.sopClassUid, expected.sop, `${entry.name} [${modeName}]: SOP Class UID`);
      assert.equal(result.errors, expected.errors, `${entry.name} [${modeName}]: error count`);
      assert.deepEqual(actualKeys, expected.keys, `${entry.name} [${modeName}]: finding keys`);
    }
  }
});

test('valid Secondary Capture DICOM passes with zero errors in Explicit LE, Implicit LE, Deflated LE (with inflatedBody), and Explicit BE', async () => {
  const explicitBuf = dicomFile(TS_EXPLICIT_LE, minimalSecondaryCaptureElements());
  const { result: expRes } = await validateDicomBuffer(explicitBuf, 'sc_exp.dcm', { checkAdvisories: false });
  assert.equal(expRes.status, 'Passed');
  assert.equal(expRes.errors, 0);
  assert.equal(expRes.iodTitle, 'Secondary Capture Image IOD');

  // Deflated Explicit VR Little Endian with PS3.5 trailing 0x00 padding byte
  const bodyBuf = Buffer.concat(minimalSecondaryCaptureElements());
  let deflated = deflateRawSync(bodyBuf);
  if (deflated.length % 2 === 1) {
    deflated = Buffer.concat([deflated, Buffer.from([0x00])]);
  }
  const dflBuf = Buffer.concat([
    Buffer.alloc(128),
    Buffer.from('DICM'),
    explicit(2, 0x10, 'UI', TS_DEFLATED_LE),
    deflated,
  ]);
  const { result: dflRes, parsed: dflParsed } = await validateDicomBuffer(dflBuf, 'sc_dfl.dcm', { checkAdvisories: false });
  assert.equal(dflRes.status, 'Passed');
  assert.equal(dflRes.errors, 0);
  assert.ok(dflParsed?.inflatedBody && dflParsed.inflatedBody.byteLength === bodyBuf.byteLength);

  // Truncated deflated stream must raise InvalidFile rather than silently passing (M2)
  const truncatedDfl = dflBuf.subarray(0, dflBuf.length - 12);
  const { result: truncDflRes } = await validateDicomBuffer(truncatedDfl, 'sc_dfl_trunc.dcm');
  assert.equal(truncDflRes.status, 'InvalidFile');

  // Deflated stream with multiple trailing 0x00 bytes must still pass cleanly via findRawDeflateEnd
  const pad2Buf = Buffer.concat([
    Buffer.alloc(128),
    Buffer.from('DICM'),
    explicit(2, 0x10, 'UI', TS_DEFLATED_LE),
    deflateRawSync(bodyBuf),
    Buffer.from([0x00, 0x00]),
  ]);
  const { result: pad2Res } = await validateDicomBuffer(pad2Buf, 'sc_dfl_pad2.dcm', { checkAdvisories: false });
  assert.equal(pad2Res.status, 'Passed');
  assert.equal(pad2Res.errors, 0);

  // Implicit VR Little Endian
  const implicitElements = [
    implicit(0x0008, 0x0016, '1.2.840.10008.5.1.4.1.1.7\0'),
    implicit(0x0008, 0x0018, '1.2.826.0.1.3680043.10.543.77.2\0'),
    implicit(0x0008, 0x0020, '20260101'),
    implicit(0x0008, 0x0030, '120000'),
    implicit(0x0008, 0x0050, ''),
    implicit(0x0008, 0x0060, 'OT'),
    implicit(0x0008, 0x0064, 'WSD '),
    implicit(0x0008, 0x0090, ''),
    implicit(0x0010, 0x0010, 'Test^Imp'),
    implicit(0x0010, 0x0020, 'PAT02 '),
    implicit(0x0010, 0x0030, ''),
    implicit(0x0010, 0x0040, ''),
    implicit(0x0020, 0x000d, '1.2.826.0.1.3680043.10.543.77\0'),
    implicit(0x0020, 0x000e, '1.2.826.0.1.3680043.10.543.77.3\0'),
    implicit(0x0020, 0x0010, ''),
    implicit(0x0020, 0x0011, '1 '),
    implicit(0x0020, 0x0013, '1 '),
    implicit(0x0020, 0x0020, ''),
    implicit(0x0028, 0x0002, uint16(1)),
    implicit(0x0028, 0x0004, 'MONOCHROME2 '),
    implicit(0x0028, 0x0010, uint16(4)),
    implicit(0x0028, 0x0011, uint16(4)),
    implicit(0x0028, 0x0100, uint16(8)),
    implicit(0x0028, 0x0101, uint16(8)),
    implicit(0x0028, 0x0102, uint16(7)),
    implicit(0x0028, 0x0103, uint16(0)),
    implicit(0x7fe0, 0x0010, Buffer.alloc(16)),
  ];
  const impBuf = dicomFile(TS_IMPLICIT_LE, implicitElements);
  const { result: impRes } = await validateDicomBuffer(impBuf, 'sc_imp.dcm', { checkAdvisories: false });
  assert.equal(impRes.status, 'Passed');
  assert.equal(impRes.errors, 0);

  // Explicit VR Big Endian
  const beBuf = Buffer.concat([
    Buffer.alloc(128),
    Buffer.from('DICM'),
    explicit(2, 0x10, 'UI', TS_EXPLICIT_BE),
    explicitBE(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
    explicitBE(0x0008, 0x0018, 'UI', '1.2.826.0.1.3680043.10.543.77.4'),
    explicitBE(0x0008, 0x0020, 'DA', '20260101'),
    explicitBE(0x0008, 0x0030, 'TM', '120000'),
    explicitBE(0x0008, 0x0050, 'SH', ''),
    explicitBE(0x0008, 0x0060, 'CS', 'OT'),
    explicitBE(0x0008, 0x0064, 'CS', 'WSD'),
    explicitBE(0x0008, 0x0090, 'PN', ''),
    explicitBE(0x0010, 0x0010, 'PN', 'Test^BE'),
    explicitBE(0x0010, 0x0020, 'LO', 'PAT03'),
    explicitBE(0x0010, 0x0030, 'DA', ''),
    explicitBE(0x0010, 0x0040, 'CS', ''),
    explicitBE(0x0020, 0x000d, 'UI', '1.2.826.0.1.3680043.10.543.77'),
    explicitBE(0x0020, 0x000e, 'UI', '1.2.826.0.1.3680043.10.543.77.5'),
    explicitBE(0x0020, 0x0010, 'SH', ''),
    explicitBE(0x0020, 0x0011, 'IS', '1'),
    explicitBE(0x0020, 0x0013, 'IS', '1'),
    explicitBE(0x0020, 0x0020, 'CS', ''),
    explicitBE(0x0028, 0x0002, 'US', uint16BE(1)),
    explicitBE(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    explicitBE(0x0028, 0x0010, 'US', uint16BE(4)),
    explicitBE(0x0028, 0x0011, 'US', uint16BE(4)),
    explicitBE(0x0028, 0x0100, 'US', uint16BE(8)),
    explicitBE(0x0028, 0x0101, 'US', uint16BE(8)),
    explicitBE(0x0028, 0x0102, 'US', uint16BE(7)),
    explicitBE(0x0028, 0x0103, 'US', uint16BE(0)),
    explicitBE(0x7fe0, 0x0010, 'OB', Buffer.alloc(16)),
  ]);
  const { result: beRes } = await validateDicomBuffer(beBuf, 'sc_be.dcm', { checkAdvisories: false });
  assert.equal(beRes.status, 'Passed');
  assert.equal(beRes.errors, 0);
});

test('truncated DICOM emits a TruncatedFile advisory without inflating strict IOD error counts', async () => {
  const fullBuf = dicomFile(TS_EXPLICIT_LE, minimalSecondaryCaptureElements());
  // Cut mid-pixel-data so the file is truncated
  const truncatedBuf = fullBuf.subarray(0, fullBuf.length - 6);
  const { result, parsed } = await validateDicomBuffer(truncatedBuf, 'trunc.dcm', { checkAdvisories: true });
  assert.equal(parsed?.truncated, true);
  assert.equal(result.errors, 0);
  assert.ok(result.findings.some((f) => f.severity === 'warning' && f.code === 'TruncatedFile'));
});

test('nested sequence SpecificCharacterSet scopes decoding to that item without leaking to parent', async () => {
  const spec = getDicomSpec();
  const utf8Name = Buffer.from('M\u00fcnchen', 'utf8');
  const seqBuf = dicomFile(TS_EXPLICIT_LE, [
    explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.7'),
    explicit(0x0040, 0x0555, 'SQ', undefinedSequence([
      item(Buffer.concat([
        explicit(0x0008, 0x0005, 'CS', 'ISO IR 192'),
        explicit(0x0008, 0x0080, 'LO', utf8Name),
      ]), true),
    ])),
    // Parent stays ISO-8859-1
    explicit(0x0010, 0x0010, 'PN', Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72])),
  ]);
  const parsed = await parseDicomBuffer(seqBuf, spec.dictionary);
  const seqItems = parsed.dataset.get(0x00400555)?.value;
  assert.ok(Array.isArray(seqItems) && seqItems.length === 1);
  assert.equal(seqItems[0].get(0x00080080)?.value, 'M\u00fcnchen');
  assert.equal(parsed.dataset.get(0x00100010)?.value, 'M\u00fcller');
});

test('Explicit-VR sequences tolerate Implicit-VR items (definite and undefined length) and stand-alone GB18030/GBK charsets ignore ISO 2022 fallback', async () => {
  const implicitItemPayload = Buffer.concat([
    implicit(0x0008, 0x0100, 'C1'),
    implicit(0x0008, 0x0102, 'DCM '),
    implicit(0x0008, 0x0104, 'Test Code '),
  ]);
  // Definite-length Explicit-VR SQ with definite-length Implicit-VR item
  const defSeqBuf = dicomFile(TS_EXPLICIT_LE, [
    ...minimalSecondaryCaptureElements(),
    explicit(0x0008, 0x1032, 'SQ', item(implicitItemPayload, false)),
  ]);
  const { result: defRes } = await validateDicomBuffer(defSeqBuf, 'exp_sq_imp_def.dcm', { checkAdvisories: false });
  assert.equal(defRes.status, 'Passed');
  assert.equal(defRes.errors, 0);

  // Undefined-length Explicit-VR SQ with undefined-length Implicit-VR item
  const undefSeqBuf = dicomFile(TS_EXPLICIT_LE, [
    ...minimalSecondaryCaptureElements(),
    explicit(0x0008, 0x1032, 'SQ', undefinedSequence([item(implicitItemPayload, true)])),
  ]);
  const { result: undefRes } = await validateDicomBuffer(undefSeqBuf, 'exp_sq_imp_undef.dcm', { checkAdvisories: false });
  assert.equal(undefRes.status, 'Passed');
  assert.equal(undefRes.errors, 0);

  // GB18030 / GBK declared with a second character set must stay on the stand-alone decoder
  // so 40 two-byte chars with low second byte (0x81 0x5C) decode as 40 chars (<= 64 LO limit).
  const gbk40 = Buffer.alloc(80);
  for (let i = 0; i < 40; i++) {
    gbk40[i * 2] = 0x81;
    gbk40[i * 2 + 1] = 0x5c;
  }
  const baseNoPatId = minimalSecondaryCaptureElements().filter(
    (b) => !(b[0] === 0x10 && b[1] === 0x00 && b[2] === 0x20 && b[3] === 0x00),
  );
  for (const csVal of ['GB18030\\ISO 2022 IR 100', 'GBK\\ISO 2022 IR 87']) {
    const gbBuf = dicomFile(TS_EXPLICIT_LE, [
      explicit(0x0008, 0x0005, 'CS', csVal),
      ...baseNoPatId,
      explicit(0x0010, 0x0020, 'LO', gbk40),
    ]);
    const { result: gbRes } = await validateDicomBuffer(gbBuf, 'gb_multi.dcm', { checkAdvisories: false });
    assert.equal(gbRes.status, 'Passed', csVal);
    assert.equal(gbRes.errors, 0, csVal);
  }
});

test('encapsulated frame resolver handles Basic Offset Table grouping, 1:1 empty-BOT mapping, and ambiguous multi-frame refusal', () => {
  const f1a = new Uint8Array([1, 2]);
  const f1b = new Uint8Array([3, 4]);
  const f2 = new Uint8Array([5, 6, 7, 8]);

  // Populated BOT: frame 0 starts at 0 (fragments 0+1 = 10 + 10 = 20 bytes), frame 1 starts at 20
  const withBot = resolveEncapsulatedFrames(
    { offset: 0, length: 0, encapsulated: true, transferSyntaxUid: '1.2.840.10008.1.2.4.50', fragments: [f1a, f1b, f2], botOffsets: [0, 20] },
    2,
  );
  assert.ok(withBot && withBot.length === 2);
  assert.deepEqual([...withBot[0]], [1, 2, 3, 4]);
  assert.deepEqual([...withBot[1]], [5, 6, 7, 8]);

  // Empty BOT with 2 fragments for 2 frames maps 1:1
  const emptyBot1to1 = resolveEncapsulatedFrames(
    { offset: 0, length: 0, encapsulated: true, transferSyntaxUid: '1.2.840.10008.1.2.4.50', fragments: [f1a, f2], botOffsets: [] },
    2,
  );
  assert.ok(emptyBot1to1 && emptyBot1to1.length === 2);
  assert.deepEqual([...emptyBot1to1[0]], [1, 2]);
  assert.deepEqual([...emptyBot1to1[1]], [5, 6, 7, 8]);

  // Empty BOT with 3 fragments for 2 frames is ambiguous -> null
  const ambiguous = resolveEncapsulatedFrames(
    { offset: 0, length: 0, encapsulated: true, transferSyntaxUid: '1.2.840.10008.1.2.4.50', fragments: [f1a, f1b, f2], botOffsets: [] },
    2,
  );
  assert.equal(ambiguous, null);
});

test('headerless DICOM requires forceRead and non-DICOM / missing / unknown SOP Class UIDs return exact statuses', async () => {
  const headerless = Buffer.concat(minimalSecondaryCaptureElements());
  const { result: rejected } = await validateDicomBuffer(headerless, 'no_preamble.dcm', { forceRead: false });
  assert.equal(rejected.status, 'InvalidFile');

  const { result: forced } = await validateDicomBuffer(headerless, 'no_preamble.dcm', { forceRead: true, checkAdvisories: false });
  assert.equal(forced.status, 'Passed');
  assert.equal(forced.errors, 0);

  const { result: garbage } = await validateDicomBuffer(Buffer.from('NOT_DICOM_BYTES'), 'junk.bin');
  assert.equal(garbage.status, 'InvalidFile');

  const missingSop = dicomFile(TS_EXPLICIT_LE, [explicit(0x0010, 0x0010, 'PN', 'No^SOP')]);
  const { result: noSopRes } = await validateDicomBuffer(missingSop, 'nosop.dcm');
  assert.equal(noSopRes.status, 'MissingSOPClassUID');
  assert.equal(noSopRes.errors, 1);

  const unknownSop = dicomFile(TS_EXPLICIT_LE, [explicit(0x0008, 0x0016, 'UI', '1.2.3.4.5.99999')]);
  const { result: unkRes } = await validateDicomBuffer(unknownSop, 'unksop.dcm');
  assert.equal(unkRes.status, 'UnknownSOPClassUID');
  assert.equal(unkRes.errors, 1);
});

test('Enhanced MR functional groups detect BothFuncGroups conflict and ignore private tags', async () => {
  const fgMacro = explicit(0x0028, 0x9110, 'SQ', undefinedSequence([
    item(Buffer.concat([
      explicit(0x0018, 0x0050, 'DS', '1.0'),
      explicit(0x0028, 0x0030, 'DS', '1.0\\1.0'),
    ]), true),
  ]));
  const enhMr = dicomFile(TS_EXPLICIT_LE, [
    explicit(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.4.1'),
    explicit(0x0008, 0x0018, 'UI', '1.2.826.0.1.3680043.10.543.88.1'),
    explicit(0x0009, 0x0010, 'LO', 'PRIVATE_CREATOR'),
    explicit(0x0009, 0x1001, 'LO', 'PRIVATE_VAL'),
    explicit(0x5200, 0x9229, 'SQ', undefinedSequence([item(fgMacro, true)])),
    explicit(0x5200, 0x9230, 'SQ', undefinedSequence([item(fgMacro, true)])),
  ]);

  const { result } = await validateDicomBuffer(enhMr, 'enh_mr.dcm', { checkAdvisories: false });
  assert.equal(result.iodTitle, 'Enhanced MR Image IOD');
  assert.equal(result.metadata.privateTagCount, 2);
  assert.equal(result.moduleErrors.General?.['(0009,0010)'], undefined);
  assert.equal(result.moduleErrors.General?.['(0009,1001)'], undefined);
  const pixelMeasuresErr = result.moduleErrors['Pixel Measures']?.['(5200,9230) / (0028,9110)'];
  assert.equal(pixelMeasuresErr?.code, 'TagNotAllowed');
  assert.equal(pixelMeasuresErr?.scope, 'BothFuncGroups');
});

test('RFC 1951 deflate boundary locator handles 0/1/2 padding bytes, stored/dynamic blocks, zlib headers, and truncation', () => {
  const payload = Buffer.from('DICOM-DEFLATE-TEST-'.repeat(40));
  const dynamicRaw = deflateRawSync(payload);
  const storedRaw = deflateRawSync(payload, { level: 0 });
  const zlibWrapped = deflateSync(payload);

  assert.equal(findRawDeflateEnd(dynamicRaw), dynamicRaw.length);
  assert.equal(findRawDeflateEnd(Buffer.concat([dynamicRaw, Buffer.from([0x00])])), dynamicRaw.length);
  assert.equal(findRawDeflateEnd(Buffer.concat([dynamicRaw, Buffer.from([0x00, 0x00])])), dynamicRaw.length);
  assert.equal(findRawDeflateEnd(Buffer.concat([storedRaw, Buffer.from([0x00, 0x00])])), storedRaw.length);
  assert.equal(findRawDeflateEnd(dynamicRaw.subarray(0, dynamicRaw.length - 5)), null);
  assert.equal(findRawDeflateEnd(new Uint8Array(0)), null);

  const unwrapped = unwrapZlibRawSlice(Buffer.concat([zlibWrapped, Buffer.from([0x00, 0x00])]));
  assert.ok(unwrapped && unwrapped.byteLength === dynamicRaw.length);
  assert.equal(unwrapZlibRawSlice(zlibWrapped.subarray(0, zlibWrapped.length - 10)), null);
});

test('VR and VM validators match pydicom (including FL/FD NaN and Unicode code points) and advisories stay separate from strict errors', async () => {
  assert.equal(validateVrValue('UI', '1.2.840.10008.5.1.4.1.1.4').valid, true);
  assert.equal(validateVrValue('UI', '1.2.0123.4').valid, false);
  assert.equal(validateVrValue('DA', '20260101').valid, true);
  assert.equal(validateVrValue('DA', '20261301').valid, false);
  assert.equal(validateVrValue('CS', 'MONOCHROME2').valid, true);
  assert.equal(validateVrValue('CS', 'lowercase').valid, false);
  assert.equal(validateVrValue('DS', '1.234567890123456789').valid, false);
  assert.equal(validateVrValue('AS', '042Y').valid, true);
  assert.equal(validateVrValue('AS', '42Y').valid, false);
  assert.equal(validateVrValue('FD', Number.NaN).valid, true);
  assert.equal(validateVrValue('FL', Number.NaN).valid, true);
  assert.equal(validateVrValue('LO', '\u{1F600}'.repeat(40)).valid, true);
  assert.equal(validateVrValue('LO', '\u{1F600}'.repeat(65)).valid, false);

  assert.equal(isVmValid('1', 1), true);
  assert.equal(isVmValid('1', 2), false);
  assert.equal(isVmValid('2-2n', 4), true);
  assert.equal(isVmValid('2-2n', 3), false);
  assert.equal(isVmValid('1-n', 5), true);

  const withAdv = dicomFile(TS_EXPLICIT_LE, [
    ...minimalSecondaryCaptureElements().filter((b) => !(b[0] === 0x10 && b[1] === 0x00 && b[2] === 0x40 && b[3] === 0x00)),
    explicit(0x0010, 0x0040, 'CS', 'M\\F'),
  ]);
  const { result: advRes } = await validateDicomBuffer(withAdv, 'adv.dcm', { checkAdvisories: true });
  assert.equal(advRes.warnings >= 1, true);
  assert.ok(advRes.findings.some((f) => f.severity === 'warning' && f.code === 'VmMismatch' && f.tagId === '(0010,0040)'));

  const { result: noAdvRes } = await validateDicomBuffer(withAdv, 'adv.dcm', { checkAdvisories: false });
  assert.equal(noAdvRes.warnings, 0);
  assert.equal(advRes.errors, noAdvRes.errors);
});

test('report aggregation uses fileIds without duplicating files, preserves relative paths, and escapes CSV formulas', async () => {
  const slices = dicomSeries({ series: 1, slices: 2 });
  const results = [];
  const paths = ['study/mr/IM0001.dcm', 'study/mr/IM0002.dcm'];
  for (let i = 0; i < slices.length; i++) {
    const { result } = await validateDicomBuffer(
      slices[i].buffer,
      slices[i].name,
      { checkAdvisories: true },
      paths[i],
      getDicomSpec(),
      `${i}:${paths[i]}`,
    );
    results.push(result);
  }
  results[0].findings.push({
    ...results[0].findings[0],
    id: 'formula-test',
    actual: '=CMD("calc")',
  });
  const report = buildValidationReport(results, { checkAdvisories: true });
  assert.equal(report.summary.totalFiles, 2);
  assert.equal(report.series.length, 1);
  assert.deepEqual(report.series[0].fileIds, ['0:study/mr/IM0001.dcm', '1:study/mr/IM0002.dcm']);
  assert.equal('files' in report.series[0], false);

  const jsonParsed = JSON.parse(formatReportJson(report));
  assert.equal(jsonParsed.edition, '2026e');
  assert.equal(jsonParsed.files.length, 2);

  const safeCsv = formatFindingsCsv(report, { safeFormula: true });
  assert.ok(safeCsv.includes('study/mr/IM0001.dcm'));
  assert.ok(safeCsv.includes(`"'=CMD(""calc"")"`));
  const rawCsv = formatFindingsCsv(report, { safeFormula: false });
  assert.ok(rawCsv.includes(`"=CMD(""calc"")"`));
});

test('live parity against reference dicom-validator 0.9.1 container (including UN-encoded rtdose_rle) when available locally', async (t) => {
  const container = '/cvmfs/neurodesk.ardc.edu.au/containers/dicom-validator_0.9.1_20261206/dicom-validator_0.9.1_20261206.simg';
  const stdCache = process.env.TMPDIR ? join(process.env.TMPDIR, 'dicom-std', '2026e', 'json', 'iod_info.json') : '';
  if (!existsSync(container) || !stdCache || !existsSync(stdCache)) {
    t.skip('Local CVMFS reference container or 2026e standard cache not present in this environment');
    return;
  }

  const hostPydicomDir = join(
    container,
    'opt/dicom-validator/lib/python3.12/site-packages/pydicom/data/test_files',
  );
  const inContainerPydicomDir = '/opt/dicom-validator/lib/python3.12/site-packages/pydicom/data/test_files';
  const sampleNames = [
    'MR_small.dcm',
    'CT_small.dcm',
    'rtplan.dcm',
    'rtdose_1frame.dcm',
    'rtdose_rle.dcm',
    'rtdose_rle_1frame.dcm',
    'SC_rgb_rle.dcm',
    'test-SR.dcm',
    'image_dfl.dcm',
    'ExplVR_BigEnd.dcm',
  ].filter((n) => existsSync(join(hostPydicomDir, n)));
  assert.ok(sampleNames.length >= 8);

  const pyScript = `
import json, os, sys
from dicom_validator.spec_reader.edition_reader import EditionReader
from dicom_validator.validator.dicom_file_validator import DicomFileValidator
from dicom_validator.validator.error_handler import NullValidationResultHandler
dicom_info = EditionReader(os.environ['TMPDIR'] + '/dicom-std').load_dicom_info('2026e')
v = DicomFileValidator(dicom_info, error_handler=NullValidationResultHandler())
out = {}
for p in sys.argv[1:]:
    res = list(v.validate(p).values())[0]
    out[os.path.basename(p)] = {
        'status': res.status.name,
        'sop': res.sop_class_uid or '',
        'errors': res.errors,
        'keys': sorted(
            f"{m}|{t}|{e.type.value if hasattr(e.type, 'value') else str(e.type)}|{e.code.name}|{e.scope.name}"
            for m, errs in res.module_errors.items()
            for t, e in errs.items()
        ),
    }
print(json.dumps(out))
`;
  const containerPaths = sampleNames.map((n) => `${inContainerPydicomDir}/${n}`);
  const stdout = execFileSync(
    'apptainer',
    ['exec', '--bind', `${process.env.TMPDIR}:${process.env.TMPDIR}`, container, 'python3', '-c', pyScript, ...containerPaths],
    { encoding: 'utf8', env: process.env },
  );
  const reference = JSON.parse(stdout);

  for (const name of sampleNames) {
    const expected = reference[name];
    const buf = readFileSync(join(hostPydicomDir, name));
    const { result } = await validateDicomBuffer(buf, name, { checkAdvisories: false });
    const actualKeys = Object.entries(result.moduleErrors)
      .flatMap(([m, errs]) => Object.entries(errs).map(([t, e]) => `${m}|${t}|${e.type}|${e.code}|${e.scope}`))
      .sort();
    assert.equal(result.status, expected.status, `${name}: status`);
    assert.equal(result.sopClassUid, expected.sop, `${name}: SOP Class UID`);
    assert.equal(result.errors, expected.errors, `${name}: error count`);
    assert.deepEqual(actualKeys, expected.keys, `${name}: exact finding keys`);
  }
});
