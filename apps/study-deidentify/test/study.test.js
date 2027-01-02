import test from 'node:test';
import { gzipSync } from 'fflate';
import assert from 'node:assert/strict';
import {
  filesToEntries, indexStudy, classifyStudySeries, vrOf, decodeDicomText, normalizeDicomDate, createLedger,
} from '../src/core/index.js';
import { image } from './fixtures.js';

test('VR lookup, text decoding and calendar validation', () => {
  assert.equal(vrOf(0x00102154), 'SH');
  assert.equal(vrOf(0x00101002), 'SQ');
  assert.equal(vrOf(0x11112222), undefined);
  const bytes = new TextEncoder().encode('Müller^René \0');
  const utf = decodeDicomText({ bytes }, 'ISO_IR 192');
  assert.equal(utf.text, 'Müller^René');
  assert.notEqual(utf.text, utf.rawLatin1);
  assert.equal(decodeDicomText({ str: 'Müller ' }, 'ISO_IR 100').text, 'Müller');
  for (const charset of [101, 109, 110, 126, 127, 144, 148, 166]) {
    assert.equal(decodeDicomText({ str: 'ABC' }, 'ISO_IR ' + charset).unsupportedCharset, false);
  }
  assert.equal(decodeDicomText({ str: 'ABC' }, 'ISO 2022 IR 87').unsupportedCharset, false);
  assert.equal(decodeDicomText({ str: 'ABC' }, 'ISO 2022 IR 999').unsupportedCharset, true);
  // Japanese ISO 2022 IR 87 (ESC $ B ... ESC ( B) decodes to Unicode and flags no charset warning.
  const jpBytes = new Uint8Array([
    0x59, 0x61, 0x6d, 0x61, 0x64, 0x61, 0x5e, 0x54, 0x61, 0x72, 0x6f, 0x75, 0x3d,
    0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42, 0x5e,
    0x1b, 0x24, 0x42, 0x42, 0x40, 0x4f, 0x3a, 0x1b, 0x28, 0x42,
  ]);
  const jpDecoded = decodeDicomText({ bytes: jpBytes }, '\\ISO 2022 IR 87');
  assert.equal(jpDecoded.unsupportedCharset, false);
  assert.equal(jpDecoded.text, 'Yamada^Tarou=山田^太郎');
  assert.equal(decodeDicomText({ bytes: jpBytes }, 'ISO 2022 IR 6\\ISO 2022 IR 87').text, 'Yamada^Tarou=山田^太郎');
  // Korean ISO 2022 IR 149 (ESC $ ) C + EUC-KR GR bytes) decodes cleanly too.
  const krBytes = new Uint8Array([0x48, 0x6f, 0x6e, 0x67, 0x3d, 0x1b, 0x24, 0x29, 0x43, 0xc8, 0xab, 0x1b, 0x28, 0x42]);
  const krDecoded = decodeDicomText({ bytes: krBytes }, '\\ISO 2022 IR 149');
  assert.equal(krDecoded.unsupportedCharset, false);
  assert.equal(krDecoded.text, 'Hong=홍');
  // Chinese ISO 2022 IR 58 (ESC $ ) A + GB2312 GR bytes) decodes cleanly with no stray ESC sequence.
  const cnBytes = new Uint8Array([
    0x5a, 0x68, 0x61, 0x6e, 0x67, 0x3d,
    0x1b, 0x24, 0x29, 0x41, 0xd5, 0xc5, 0x5e,
    0x1b, 0x24, 0x29, 0x41, 0xd0, 0xa1, 0xb6, 0xab,
  ]);
  const cnDecoded = decodeDicomText({ bytes: cnBytes }, '\\ISO 2022 IR 58');
  assert.equal(cnDecoded.unsupportedCharset, false);
  assert.equal(cnDecoded.text, 'Zhang=张^小东');
  assert.equal(cnDecoded.text.includes('\u001b'), false);
  // Unknown ISO 2022 escape sequence keeps the manual-review charset warning.
  const badEsc = new Uint8Array([0x41, 0x1b, 0x24, 0x29, 0x5a, 0xd5, 0xc5]);
  assert.equal(decodeDicomText({ bytes: badEsc }, '\\ISO 2022 IR 58').unsupportedCharset, true);
  assert.equal(normalizeDicomDate('2024.02.29'), '2024-02-29');
  assert.equal(normalizeDicomDate('20230229'), null);
});

test('default selection is limited to likely 3D magnitude structural MR', () => {
  const base = { modality: 'MR', description: 'MPRAGE', sliceCount: 100, mrAcquisitionType: '3D' };
  for (const description of ['MPRAGE', 'T2w', 'FLAIR']) {
    const s = classifyStudySeries({ ...base, description });
    assert.equal(s.defaultInclude, true);
    assert.equal(s.defaultDeface, 'default');
  }
  for (const extra of [{ modality: 'RTSTRUCT' }, { burnedInAnnotation: 'YES' }, { description: 'SCOUT' },
    { imageType: 'DERIVED' }, { description: 'ADC' }, { description: 'SCREEN SAVE' }]) {
    assert.ok(classifyStudySeries({ ...base, ...extra }).isDerivedOrScout);
  }
  for (const extra of [{ description: 'unknown' }, { description: 'DWI' }, { volumes: 40 },
    { description: 'EPI' }, { mrAcquisitionType: '2D' }, { imageType: 'ORIGINAL\\PRIMARY\\P' }, { sliceCount: 31 }]) {
    const s = classifyStudySeries({ ...base, ...extra });
    assert.equal(s.defaultInclude, false);
    assert.equal(s.defaultDeface, 'none');
    assert.ok(s.holdReason);
  }
});

function header(id = 'UR9898', name = 'Example^Joan') {
  return new Map([
    [0x00100010, { str: name }], [0x00100020, { str: id }], [0x00100030, { str: '19800229' }],
    [0x00080020, { str: '20230222' }], [0x00080060, { str: 'MR' }], [0x0008103e, { str: 'MPRAGE' }],
    [0x0020000d, { str: '1.2.3' }], [0x0020000e, { str: '1.2.4' }], [0x00080018, { str: '1.2.5' }],
    [0x00081120, { items: [new Map([[0x00102154, { str: '555-5555' }], [0x00111010, { bytes: new TextEncoder().encode('PrivateValue') }]])] }],
  ]);
}

test('nested and private PHI, duplicate SOPs, skip reasons and conflicting identities', async () => {
  const files = ['a.dcm', 'b.dcm', 'c.dcm', 'ignore.zip', '.DS_Store'].map((name, i) =>
    Object.assign(new File([i === 2 ? '2' : '1'], name), { _webkitRelativePath: 'source/' + name }));
  const entries = filesToEntries(files);
  const result = await indexStudy(entries, { parseDicomHeader(buffer, opts) {
    assert.equal(opts.vrOf, vrOf);
    assert.equal(opts.probeSequences, true);
    return { complete: true, map: new Uint8Array(buffer)[0] === 50 ? header('UR9898', 'Different') : header() };
  } });
  assert.equal(result.participants.length, 1);
  assert.equal(result.series[0].files.length, 1);
  assert.equal(result.series[0].patientBirthDate, '1980-02-29');
  assert.equal(result.series[0].dicomDates.StudyDate, '2023-02-22');
  assert.equal(result.series[0].conflictingDuplicate, true);
  assert.match(result.errors.join(' '), /Contradictory/);
  assert.deepEqual(result.skipped.map(s => s.reason), ['duplicate-sop', 'zip-archive', 'system-file']);
  const ledger = createLedger(result);
  for (const value of ['source', 'PrivateValue', '555-5555', 'Joan']) assert.ok(ledger.contains(value));
});

test('prefix growth, 8 MiB cutoff, four-read concurrency and cancellation', async () => {
  let running = 0;
  let max = 0;
  const sizes = [];
  const entries = Array.from({ length: 8 }, (_, i) => ({
    name: i + '.dcm', path: i + '.dcm', size: 10 * 1024 * 1024,
    async slice(start, end) {
      max = Math.max(max, ++running);
      await Promise.resolve();
      running--;
      if (i === 0) sizes.push(end);
      return new Uint8Array([i]);
    },
  }));
  const result = await indexStudy(entries, { parseDicomHeader(buffer) {
    const id = new Uint8Array(buffer)[0];
    const map = header('', '');
    map.set(0x0020000e, { str: '1.2.' + id });
    if (id) map.set(0x00410001, { str: 'later' });
    return { map, complete: false };
  } });
  assert.equal(max, 4);
  assert.deepEqual(sizes, [128, 256, 512, 1024, 2048, 4096, 8192].map(n => n * 1024));
  assert.equal(result.participants.length, 8);
  assert.equal(result.series[0].incompleteHeader, true);
  assert.equal(result.series[1].incompleteHeader, true);
  await assert.rejects(indexStudy(entries, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('direct NIfTI companions are associated by full relative stem', async () => {
  const study = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'), new File(['{"PatientID":"UR8000","SeriesDescription":"T2w"}'], 'scan.json'),
    new File(['0'], 'scan.bval'), new File(['0\n0\n0'], 'scan.bvec'),
  ]));
  assert.equal(study.series.length, 1);
  assert.equal(study.series[0].patientId, 'UR8000');
  assert.equal(study.series[0].sliceCount, 2);
  assert.equal(study.series[0].companions.bvec.name, 'scan.bvec');
});

test('real implicit-VR reader indexes a UTF-8 name and a private sequence with a defined length', async () => {
  function element(tag, value) {
    const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const bytes = new Uint8Array(8 + data.length + data.length % 2);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, tag >>> 16, true);
    view.setUint16(2, tag & 0xffff, true);
    view.setUint32(4, bytes.length - 8, true);
    bytes.set(data, 8);
    return bytes;
  }
  const file = new File([
    element(0x00080005, 'ISO_IR 192'), element(0x00080018, '1.2.3.101'),
    element(0x00080060, 'MR'), element(0x0008103e, 'MPRAGE'), element(0x00100010, 'Müller^René'),
    element(0x00100020, 'URA999'), element(0x00100030, '19700101'),
    element(0x00111001, element(0xfffee000, element(0x00102154, '555-0198'))),
    element(0x0020000d, '1.2.3.4'), element(0x0020000e, '1.2.3.4.5'), element(0x00280008, '64'),
    element(0x7fe00010, new Uint8Array(64)),
  ], 'test.dcm');
  const study = await indexStudy(filesToEntries([file]));
  assert.equal(study.series[0].patientName, 'Müller^René');
  assert.equal(study.series[0].defaultInclude, true);
  const ledger = createLedger(study);
  for (const value of ['555-0198', 'Müller', 'MÃ¼ller']) assert.ok(ledger.contains(value));
});

test('browser root is shared, only identifying folders enter the path ledger', async () => {
  const files = ['DOE_JANE_UR104821', 'OTHER_UR104822'].map((folder, i) =>
    Object.assign(new File([String(i)], '1-001.dcm'), { _webkitRelativePath: 'my-study/' + folder + '/anat/T1w/1-001.dcm' }));
  const result = await indexStudy(filesToEntries(files), { groupBy: 'folder', parseDicomHeader(buffer) {
    const map = header('', '');
    map.set(0x0020000e, { str: '1.2.' + new Uint8Array(buffer)[0] });
    return { map, complete: true };
  } });
  assert.deepEqual(result.participants.map(p => p.sourceFolder), ['DOE_JANE_UR104821', 'OTHER_UR104822']);
  const ledger = createLedger(result);
  assert.ok(ledger.contains('DOE_JANE_UR104821'));
  assert.equal(ledger.contains('sub-01/anat/sub-01_T1w.nii.gz'), false);
  assert.equal(ledger.contains('1-001.dcm'), false);
});

test('colliding normalized images and sidecars block indexing without attributing another patient', async () => {
  const one = new File([image()], 'scan.nii');
  const two = new File([image()], 'SCAN.NII');
  const sidecar = new File(['{"PatientID":"personA"}'], 'scan.json');
  const another = Object.assign(new File(['{"PatientID":"personB"}'], 'scan.json'), { _webkitRelativePath: './scan.json' });
  for (const files of [[one, two, sidecar], [one, sidecar, another]]) {
    const study = await indexStudy(filesToEntries(files));
    assert.deepEqual(study.errors, ['Duplicate input path — preserve subfolder structure or rename colliding files.']);
    assert.ok(study.series.every(series => !series.patientId && !series.companions.json));
  }
});

test('NIfTI ledger learns header and extension text, excludes demographics, StudyID and short numbered folders', async () => {
  for (const compressed of [false, true]) {
    const bytes = image();
    const strings = ['dataType', 'database', 'descript', 'auxFile', 'intent', 'embedded'];
    for (const [i, offset] of [4, 14, 148, 228, 328, 360].entries()) {
      bytes.fill(0, offset, [14, 32, 228, 252, 344, 368][i]);
      bytes.set(new TextEncoder().encode(strings[i]), offset);
    }
    bytes.fill(0, 348, 360);
    bytes[348] = 1;
    bytes[352] = 16;
    bytes[356] = 2;
    const file = new File([compressed ? gzipSync(bytes) : bytes], compressed ? 'scan.nii.gz' : 'scan.nii');
    const json = new File([JSON.stringify({
      StudyID: '1', PatientWeight: 70, PatientAge: '044Y', PatientSize: 1.75, PatientSex: 'M',
      AccessionNumber: '2001', FlipAngle: 70,
    })], 'scan.json');
    const entries = filesToEntries([file, json]);
    for (const entry of entries) entry.path = '01/1/0001/2001/123456/' + entry.name;
    const study = await indexStudy(entries);
    assert.equal(study.series.length, 1);
    const ledger = createLedger(study);
    for (const text of [...strings, '123456', '2001']) assert.ok(ledger.contains(text), text);
    for (const text of ['01', '1', '0001', '70', '044Y', '1.75', 'M']) assert.ok(!ledger.contains(text), text);
    assert.deepEqual(study.ledgerSeeds.filter(seed => seed.key === 'Path').map(seed => seed.value), ['123456']);
  }
});

test('skipped files stay out of path ledger, binary tags skip charset warnings, and trailing carets match', async () => {
  const skipped = Object.assign(new File(['print("hi")'], 'script.py'), { _webkitRelativePath: 'char/manual/script.py' });
  const dicomA = Object.assign(new File(['1'], 'a.dcm'), { _webkitRelativePath: 'subA/a.dcm' });
  const dicomB = Object.assign(new File(['2'], 'b.dcm'), { _webkitRelativePath: 'subA/b.dcm' });
  const res = await indexStudy(filesToEntries([skipped, dicomA, dicomB]), {
    parseDicomHeader(buffer) {
      const id = new Uint8Array(buffer)[0];
      if (id === 112) return { complete: true, map: new Map() };
      const map = header('UR100', id === 49 ? 'DOE^JANE' : 'Doe^Jane^^^');
      map.set(0x00100040, { str: id === 49 ? 'F' : ' f ' });
      map.set(0x00080018, { str: id === 49 ? '1.2.5.1' : '1.2.5.2' });
      map.set(0x00280008, { str: '64' });
      map.set(0x00291010, { bytes: new Uint8Array([0x80, 0x99, 0xaa, 0xff]) });
      return { complete: true, map };
    },
  });
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.errors, []);
  const ledger = createLedger(res);
  assert.equal(ledger.contains('char'), false);
  assert.equal(ledger.redactor()('Unsupported DICOM character set. Review identifiers manually.'),
    'Unsupported DICOM character set. Review identifiers manually.');
  assert.equal(decodeDicomText({ str: 'ABC' }, 'ISO 2022 IR 6').unsupportedCharset, false);
  assert.equal(decodeDicomText({ str: 'ABC' }, '\\ISO 2022 IR 100').unsupportedCharset, false);
});

test('short folder words in ledger redact on word boundaries only', () => {
  const ledger = createLedger([{ key: 'Path', value: 'char' }, { key: 'Path', value: 'man' }]);
  const redactor = ledger.redactor();
  assert.equal(redactor('Unsupported DICOM character set. Review manually.'), 'Unsupported DICOM character set. Review manually.');
  assert.equal(redactor('folder/char/man/test'), 'folder/[REDACTED]/[REDACTED]/test');
});

test('standard DICOM technical tags stay out of the private ledger and lowercase burned-in flags hold the series', async () => {
  const files = ['a.dcm', 'b.dcm'].map((name, i) => new File([String(i)], name));
  const res = await indexStudy(filesToEntries(files), {
    parseDicomHeader(buffer) {
      const id = new Uint8Array(buffer)[0];
      const map = header('UR5555', 'Example^Pat');
      map.set(0x00080018, { str: '1.2.9.' + id });
      map.set(0x00180021, { str: 'OTHER' });
      map.set(0x00180022, { str: 'SAT_GEMS' });
      map.set(0x00180095, { str: '195.312' });
      map.set(0x00181316, { str: '0.12345' });
      map.set(0x00280008, { str: '64' });
      if (id === 49) map.set(0x00280301, { str: 'yes' });
      return { complete: true, map };
    },
  });
  const ledger = createLedger(res);
  for (const technical of ['OTHER', 'SAT_GEMS', '195.312', '0.12345']) {
    assert.equal(ledger.contains(technical), false, technical);
  }
  assert.equal(res.series[0].isBurnedIn, true);
  assert.equal(res.series[0].defaultInclude, false);
});

test('NIfTI sidecar whitespace burned-in flags, unknown long numbers, invalid ImageType and nested PatientID are harvested safely', async () => {
  const sidecar = {
    Modality: 'MR',
    BurnedInAnnotation: 'YES ',
    PatientID: 'UR7731904',
    StudyID: 'PAT3377',
    MedicalRecordNumber: 7127899,
    ImageType: ['ORIGINAL', 'PRIMARY', 'Smith Ann'],
    OtherPatientIDsSequence: [{ PatientID: 'NESTED9988' }],
  };
  const study = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'),
    new File([JSON.stringify(sidecar)], 'scan.json'),
  ]));
  assert.equal(study.series[0].isBurnedIn, true);
  assert.equal(study.series[0].defaultInclude, false);
  const ledger = createLedger(study.ledgerSeeds);
  assert.ok(ledger.contains('7127899'));
  assert.ok(ledger.contains('PAT3377'));
  assert.ok(ledger.contains('Smith Ann'));
  assert.ok(!ledger.contains('ORIGINAL'));
  assert.ok(!ledger.contains('PRIMARY'));
  // Nested PatientID is recorded as OtherPatientIDs, so primary PatientID waiver never drops it.
  const waived = ledger.withoutPatientId(new Set(['UR7731904']));
  assert.ok(!waived.contains('UR7731904'));
  assert.ok(waived.contains('NESTED9988'));
  assert.equal(classifyStudySeries({ modality: 'MR', description: 'T1w_phase', imageType: 'ORIGINAL\\PRIMARY\\P\\ND', sliceCount: 160, rows: 256, cols: 256 }).isNonMagnitude, true);

  // Case-mismatched NIfTI sidecar (T1w.nii + t1w.json) is ambiguous and must hold the series (never bypass BurnedInAnnotation).
  const mismatched = await indexStudy(filesToEntries([
    new File([image()], 'T1w.nii'),
    new File([JSON.stringify({ Modality: 'MR', BurnedInAnnotation: 'YES', PatientName: 'Case^Leak' })], 't1w.json'),
  ]));
  assert.equal(mismatched.series[0].defaultInclude, false);
  assert.equal(mismatched.series[0].isBurnedIn, true);
  assert.ok(mismatched.series[0].errors.some(e => /Ambiguous companion/.test(e)));
  assert.ok(createLedger(mismatched.ledgerSeeds).contains('Case'));

  // Array-wrapped NIfTI sidecar declaring BurnedInAnnotation: YES is held and never exported.
  const arrayWrapped = await indexStudy(filesToEntries([
    new File([image()], 'T1w.nii'),
    new File([JSON.stringify([{ Modality: 'MR', BurnedInAnnotation: 'YES' }])], 'T1w.json'),
  ]));
  assert.equal(arrayWrapped.series[0].defaultInclude, false);
  assert.equal(arrayWrapped.series[0].isBurnedIn, true);
  assert.ok(arrayWrapped.series[0].errors.some(e => /Invalid sidecar/.test(e)));

  // Boolean true, DICOM-JSON Value/value objects, case-insensitive keys, and tag 00280301 burned-in declarations are all held.
  for (const variant of [
    { Modality: 'MR', BurnedInAnnotation: true },
    { Modality: 'MR', BurnedInAnnotation: { vr: 'CS', Value: ['YES'] } },
    { Modality: 'MR', BurnedInAnnotation: { vr: 'CS', value: ['YES'] } },
    { Modality: 'MR', '00280301': { vr: 'CS', Value: ['YES'] } },
    { Modality: 'MR', burnedInAnnotation: 'YES' },
    { Modality: 'MR', '(0028,0301)': 'YES' },
    { Modality: 'MR', x00280301: 'YES' },
    { Modality: 'MR', BurnedInAnnotation: { Value: ['NO'], value: ['YES'] } },
    { Modality: 'MR', BurnedInAnnotation: [{ Value: ['YES'] }] },
    { Modality: 'MR', x00280301: { Value: ['NO'], value: ['YES'] } },
  ]) {
    const held = await indexStudy(filesToEntries([
      new File([image()], 'T1w.nii'),
      new File([JSON.stringify(variant)], 'T1w.json'),
    ]));
    assert.equal(held.series[0].isBurnedIn, true, JSON.stringify(variant));
    assert.equal(held.series[0].defaultInclude, false, JSON.stringify(variant));
  }

  // Structured identity objects and raw DICOM tag aliases (00100020, x00100020) are held and never merge.
  const structuredStudy = await indexStudy(filesToEntries([
    new File([image()], 'a.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: { vr: 'LO', Value: ['Alpha123'] } })], 'a.json'),
    new File([image()], 'b.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: { vr: 'LO', Value: ['Beta456'] } })], 'b.json'),
    new File([image()], 'c.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', '00100020': { vr: 'LO', Value: ['Gamma789'] } })], 'c.json'),
    new File([image()], 'd.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', x00100020: { vr: 'LO', Value: ['Delta012'] } })], 'd.json'),
  ]));
  assert.equal(structuredStudy.participants.length, 4);
  for (const s of structuredStudy.series) {
    assert.equal(s.defaultInclude, false);
    assert.ok(s.errors.some(e => /Unsupported structured identity/.test(e)));
  }
  const structuredLedger = createLedger(structuredStudy.ledgerSeeds);
  for (const id of ['Alpha123', 'Beta456', 'Gamma789', 'Delta012']) assert.ok(structuredLedger.contains(id));

  // Duplicate DICOM tags preserve earlier BurnedInAnnotation=YES and PatientName, and conflicting duplicate PatientID holds the series.
  function dicomEl(tag, value) {
    const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const bytes = new Uint8Array(8 + data.length + data.length % 2);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, tag >>> 16, true);
    view.setUint16(2, tag & 0xffff, true);
    view.setUint32(4, bytes.length - 8, true);
    bytes.set(data, 8);
    return bytes;
  }
  const dupDicom = new File([
    dicomEl(0x00080018, '1.2.3.201'),
    dicomEl(0x00080060, 'MR'),
    dicomEl(0x0008103e, 'MPRAGE'),
    dicomEl(0x00100010, 'FirstCanary^Alice'),
    dicomEl(0x00100010, 'SecondName^Bob'),
    dicomEl(0x00100020, 'Alpha123'),
    dicomEl(0x00100020, 'Beta456'),
    dicomEl(0x0020000d, '1.2.3.5'),
    dicomEl(0x0020000e, '1.2.3.5.1'),
    dicomEl(0x00280008, '64'),
    dicomEl(0x00280301, 'YES'),
    dicomEl(0x00280301, 'NO'),
    dicomEl(0x7fe00010, new Uint8Array(64)),
  ], 'dup.dcm');
  const cleanBeta = new File([
    dicomEl(0x00080018, '1.2.3.202'),
    dicomEl(0x00080060, 'MR'),
    dicomEl(0x0008103e, 'MPRAGE'),
    dicomEl(0x00100010, 'Beta^Patient'),
    dicomEl(0x00100020, 'Beta456'),
    dicomEl(0x0020000d, '1.2.3.6'),
    dicomEl(0x0020000e, '1.2.3.6.1'),
    dicomEl(0x00280008, '64'),
    dicomEl(0x7fe00010, new Uint8Array(64)),
  ], 'beta.dcm');
  const dupDicomStudy = await indexStudy(filesToEntries([dupDicom, cleanBeta]));
  assert.equal(dupDicomStudy.participants.length, 2);
  const dupSeriesDicom = dupDicomStudy.series.find(s => s.files[0].name === 'dup.dcm');
  assert.equal(dupSeriesDicom.isBurnedIn, true);
  assert.equal(dupSeriesDicom.defaultInclude, false);
  assert.ok(dupSeriesDicom.errors.some(e => /Conflicting duplicate DICOM identity/.test(e)));
  const dupDicomLedger = createLedger(dupDicomStudy.ledgerSeeds);
  for (const v of ['FirstCanary', 'SecondName', 'Alpha123', 'Beta456']) assert.ok(dupDicomLedger.contains(v));

  // Subsequent instance in the same series carrying a duplicate DICOM identity conflict still holds the series.
  const firstNoPid = new File([
    dicomEl(0x00080018, '1.2.3.301'),
    dicomEl(0x00080060, 'MR'),
    dicomEl(0x0008103e, 'MPRAGE'),
    dicomEl(0x0020000d, '1.2.3.7'),
    dicomEl(0x0020000e, '1.2.3.7.1'),
    dicomEl(0x00280008, '64'),
    dicomEl(0x7fe00010, new Uint8Array(64)),
  ], 'slice1.dcm');
  const secondConflict = new File([
    dicomEl(0x00080018, '1.2.3.302'),
    dicomEl(0x00080060, 'MR'),
    dicomEl(0x0008103e, 'MPRAGE'),
    dicomEl(0x00100020, 'Alpha123'),
    dicomEl(0x00100020, 'Beta456'),
    dicomEl(0x0020000d, '1.2.3.7'),
    dicomEl(0x0020000e, '1.2.3.7.1'),
    dicomEl(0x00280008, '64'),
    dicomEl(0x7fe00010, new Uint8Array(64)),
  ], 'slice2.dcm');
  for (const groupBy of ['auto', 'folder']) {
    const ordered = await indexStudy(filesToEntries([
      Object.assign(firstNoPid, { _webkitRelativePath: 'P1/slice1.dcm' }),
      Object.assign(secondConflict, { _webkitRelativePath: 'P1/slice2.dcm' }),
    ]), { groupBy });
    assert.equal(ordered.series[0].defaultInclude, false, groupBy);
    assert.ok(ordered.series[0].errors.some(e => /Conflicting duplicate DICOM identity/.test(e)), groupBy);
  }

  // Secondary Capture SOP Class UID (1.2.840.10008.5.1.4.1.1.7) and SCREENSHOT descriptions are excluded by default.
  const scDicoms = Array.from({ length: 32 }, (_, i) => new File([
    dicomEl(0x00080016, '1.2.840.10008.5.1.4.1.1.7'),
    dicomEl(0x00080018, `1.2.3.400.${i}`),
    dicomEl(0x00080060, 'MR'),
    dicomEl(0x0008103e, 'T1w MPRAGE'),
    dicomEl(0x00100020, 'SC0001'),
    dicomEl(0x0020000d, '1.2.3.8'),
    dicomEl(0x0020000e, '1.2.3.8.1'),
    dicomEl(0x7fe00010, new Uint8Array(64)),
  ], `sc_${i}.dcm`));
  const scStudy = await indexStudy(filesToEntries(scDicoms));
  assert.equal(scStudy.series[0].isDerivedOrScout, true);
  assert.equal(scStudy.series[0].defaultInclude, false);

  const vol32 = new Uint8Array(352 + 32 * 32 * 32);
  const v32 = new DataView(vol32.buffer);
  v32.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) v32.setInt16(40 + 2 * i, n, true);
  v32.setInt16(70, 2, true);
  v32.setInt16(72, 8, true);
  v32.setFloat32(108, 352, true);
  vol32.set([110, 43, 49, 0], 344);
  for (const sidecar of [
    { Modality: 'MR', SeriesDescription: 'MPRAGE SCREENSHOT' },
    { Modality: 'MR', SeriesDescription: 'T1w MPRAGE', SOPClassUID: '1.2.840.10008.5.1.4.1.1.7' },
  ]) {
    const niftiSc = await indexStudy(filesToEntries([
      new File([vol32], 'shot.nii'),
      new File([JSON.stringify(sidecar)], 'shot.json'),
    ]));
    assert.equal(niftiSc.series[0].isDerivedOrScout, true, JSON.stringify(sidecar));
    assert.equal(niftiSc.series[0].defaultInclude, false, JSON.stringify(sidecar));
  }

  // Nested DICOM sequence BurnedInAnnotation propagates even if top-level BurnedInAnnotation is NO.
  const nestedDicom = await indexStudy(filesToEntries([new File(['1'], 'nested.dcm')]), {
    parseDicomHeader() {
      const map = header('UR5556', 'Example^Nested');
      const seqItem = new Map([[0x00280301, { str: 'YES' }]]);
      map.set(0x00081115, { items: [seqItem] });
      map.set(0x00280301, { str: 'NO' });
      return { complete: true, map };
    },
  });
  assert.equal(nestedDicom.series[0].isBurnedIn, true);
  assert.equal(nestedDicom.series[0].defaultInclude, false);
});

test('single-subject BIDS folders group across modalities and sessions without sidecar identity fields', async () => {
  const entryOf = path => ({ path, name: path.split('/').at(-1), size: image().byteLength, file: async () => new File([image()], path.split('/').at(-1)) });
  const multiModality = await indexStudy([
    entryOf('sub-01/anat/sub-01_T1w.nii'),
    entryOf('sub-01/dwi/sub-01_dwi.nii'),
  ]);
  assert.equal(multiModality.participants.length, 1);
  assert.equal(multiModality.series.length, 2);
  assert.equal(multiModality.series[0].sourceFolder, 'sub-01');
  assert.equal(multiModality.series[1].sourceFolder, 'sub-01');

  const multiSession = await indexStudy([
    entryOf('sub-01/ses-01/anat/sub-01_ses-01_T1w.nii'),
    entryOf('sub-01/ses-02/anat/sub-01_ses-02_T1w.nii'),
  ]);
  assert.equal(multiSession.participants.length, 1);
  assert.equal(multiSession.series[0].sourceFolder, 'sub-01');
  assert.equal(multiSession.series[1].sourceFolder, 'sub-01');

  const singleSubjectFolders = await indexStudy([
    entryOf('PatientA/anat/t1.nii'),
    entryOf('PatientA/dwi/dwi.nii'),
  ]);
  assert.equal(singleSubjectFolders.participants.length, 1);
  assert.equal(singleSubjectFolders.series[0].sourceFolder, 'PatientA');

  // Independent BIDS subjects under different site/dataset ancestors never merge.
  const multiSiteSharedRoot = await indexStudy([
    entryOf('Study/SiteA/sub-01/anat/sub-01_T1w.nii'),
    entryOf('Study/SiteB/sub-01/anat/sub-01_T1w.nii'),
  ]);
  assert.equal(multiSiteSharedRoot.participants.length, 2);
  assert.deepEqual(multiSiteSharedRoot.series.map(s => s.sourceFolder), ['SiteA/sub-01', 'SiteB/sub-01']);

  const multiSiteDistinctRoots = await indexStudy([
    entryOf('SiteA/sub-01/anat/sub-01_T1w.nii'),
    entryOf('SiteB/sub-01/anat/sub-01_T1w.nii'),
  ]);
  assert.equal(multiSiteDistinctRoots.participants.length, 2);
  assert.deepEqual(multiSiteDistinctRoots.series.map(s => s.sourceFolder), ['SiteA/sub-01', 'SiteB/sub-01']);

  const sameSiteMultiSession = await indexStudy([
    entryOf('Study/SiteA/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii'),
    entryOf('Study/SiteA/sub-01/ses-02/dwi/sub-01_ses-02_dwi.nii'),
  ]);
  assert.equal(sameSiteMultiSession.participants.length, 1);
  assert.equal(sameSiteMultiSession.series[0].sourceFolder, 'SiteA/sub-01');
});

test('Secondary Capture evidence across DICOM file meta, duplicate SOP tags, JSON aliases and hyphenated descriptions holds series by default', async () => {
  const sc = '1.2.840.10008.5.1.4.1.1.7';
  const mr = '1.2.840.10008.5.1.4.1.1.4';
  const explicitEl = (tag, vr, value) => {
    const raw = Buffer.from(value);
    const len = raw.length + (raw.length % 2);
    const bytes = Buffer.alloc(8 + len, vr === 'UI' ? 0 : 32);
    bytes.writeUInt16LE(tag >>> 16, 0);
    bytes.writeUInt16LE(tag & 0xffff, 2);
    bytes.write(vr, 4);
    bytes.writeUInt16LE(len, 6);
    raw.copy(bytes, 8);
    return bytes;
  };
  for (const [metaSop, datasetSops] of [[sc, []], [sc, [mr]], [mr, [sc]], [mr, [sc, mr]], [mr, [mr, sc]]]) {
    const files = Array.from({ length: 32 }, (_, i) => new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020002, 'UI', metaSop),
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      ...datasetSops.map(uid => explicitEl(0x00080016, 'UI', uid)),
      explicitEl(0x00080018, 'UI', `1.2.3.4.${i}`),
      explicitEl(0x00080060, 'CS', 'MR'),
      explicitEl(0x0008103e, 'LO', 'MPRAGE'),
      explicitEl(0x00100020, 'LO', 'CODE4567'),
      explicitEl(0x0020000d, 'UI', '1.2.3'),
      explicitEl(0x0020000e, 'UI', '1.2.3.4'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], `i${i}.dcm`));
    const study = await indexStudy(filesToEntries(files));
    assert.equal(study.series[0].sliceCount, 32);
    assert.equal(study.series[0].isDerivedOrScout, true, `meta=${metaSop} dataset=${datasetSops.join(',')}`);
    assert.equal(study.series[0].defaultInclude, false, `meta=${metaSop} dataset=${datasetSops.join(',')}`);
  }

  // Direct 32^3 NIfTI with structured DICOM-JSON alias, conflicting MediaStorageSOPClassUID, or hyphenated Screen-Capture description.
  const nii32 = new Uint8Array(352 + 32 * 32 * 32);
  const v32 = new DataView(nii32.buffer);
  v32.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) v32.setInt16(40 + 2 * i, n, true);
  v32.setInt16(70, 2, true);
  v32.setInt16(72, 8, true);
  v32.setFloat32(108, 352, true);
  nii32.set([110, 43, 49, 0], 344);
  for (const meta of [
    { SOPClassUID: sc },
    { '00080016': { vr: 'UI', Value: [sc] } },
    { SOPClassUID: mr, MediaStorageSOPClassUID: sc },
    { SeriesDescription: 'MPRAGE SCREENSHOT' },
    { SeriesDescription: 'MPRAGE Screen-Capture' },
  ]) {
    const study = await indexStudy(filesToEntries([
      new File([nii32], 'T1w.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'MPRAGE', ...meta })], 'T1w.json'),
    ]));
    assert.equal(study.series[0].isDerivedOrScout, true, JSON.stringify(meta));
    assert.equal(study.series[0].defaultInclude, false, JSON.stringify(meta));
  }

  // Round 14 B3: conflicting SOP classes across structured DICOM-JSON aliases and multi-instance DICOMs
  // (including when instance 0 omits SOPClassUID) must hold the series by default.
  const ct = '1.2.840.10008.5.1.4.1.1.2';
  for (const meta of [
    { SOPClassUID: mr, MediaStorageSOPClassUID: ct },
    { '00080016': { vr: 'UI', Value: [mr] }, '00020002': { vr: 'UI', Value: [ct] } },
    { '00080016': ct, SOPClassUID: mr },
  ]) {
    const study = await indexStudy(filesToEntries([
      new File([nii32], 'T1w.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'MPRAGE', ...meta })], 'T1w.json'),
    ]));
    assert.equal(study.series[0].conflictingSopClass, true, JSON.stringify(meta));
    assert.equal(study.series[0].defaultInclude, false, JSON.stringify(meta));
  }
  for (const firstMissing of [false, true]) {
    const files = Array.from({ length: 32 }, (_, i) => new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      ...(firstMissing && i === 0 ? [] : [explicitEl(0x00080016, 'UI', i === 31 ? ct : mr)]),
      explicitEl(0x00080018, 'UI', `1.2.3.5.${i}`),
      explicitEl(0x00080060, 'CS', 'MR'),
      explicitEl(0x0008103e, 'LO', 'MPRAGE'),
      explicitEl(0x00100020, 'LO', 'CODE4567'),
      explicitEl(0x0020000d, 'UI', '1.2.3'),
      explicitEl(0x0020000e, 'UI', '1.2.3.5'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], `m${i}.dcm`));
    const study = await indexStudy(filesToEntries(files));
    assert.equal(study.series[0].sliceCount, 32);
    assert.equal(study.series[0].conflictingSopClass, true, `firstMissing=${firstMissing}`);
    assert.equal(study.series[0].defaultInclude, false, `firstMissing=${firstMissing}`);
  }
  // Round 20: NUL-only / empty binary DICOM SOP Class UIDs (in dataset, file meta, or duplicate tags)
  // are distinct from absent tags and must hold the series by default.
  for (const [label, metaSop, datasetSops] of [
    ['mr meta + nul dataset', mr, ['\0\0']],
    ['nul meta + mr dataset', '\0\0', [mr]],
    ['nul duplicate + mr dataset', mr, ['\0\0', mr]],
    ['mr meta + empty dataset', mr, ['']],
  ]) {
    const files = Array.from({ length: 32 }, (_, i) => new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020002, 'UI', metaSop),
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      ...datasetSops.map(uid => explicitEl(0x00080016, 'UI', uid)),
      explicitEl(0x00080018, 'UI', `1.2.3.9.${i}`),
      explicitEl(0x00080060, 'CS', 'MR'),
      explicitEl(0x0008103e, 'LO', 'MPRAGE'),
      explicitEl(0x00100020, 'LO', 'CODE4567'),
      explicitEl(0x0020000d, 'UI', '1.2.3'),
      explicitEl(0x0020000e, 'UI', '1.2.3.9'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], `n${i}.dcm`));
    const study = await indexStudy(filesToEntries(files));
    assert.equal(study.series[0].sliceCount, 32, label);
    assert.equal(study.series[0].isSecondaryCapture, true, label);
    assert.equal(study.series[0].defaultInclude, false, label);
  }
  const absentSopFiles = Array.from({ length: 32 }, (_, i) => new File([
    Buffer.alloc(128), 'DICM',
    explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
    explicitEl(0x00080018, 'UI', `1.2.3.10.${i}`),
    explicitEl(0x00080060, 'CS', 'MR'),
    explicitEl(0x0008103e, 'LO', 'MPRAGE'),
    explicitEl(0x00100020, 'LO', 'CODE4567'),
    explicitEl(0x0020000d, 'UI', '1.2.3'),
    explicitEl(0x0020000e, 'UI', '1.2.3.10'),
    Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
  ], `a${i}.dcm`));
  const absentSopStudy = await indexStudy(filesToEntries(absentSopFiles));
  assert.equal(absentSopStudy.series[0].isSecondaryCapture, false);
  assert.equal(absentSopStudy.series[0].defaultInclude, true);

  // Round 15 + Round 16 B2: structured classification fields (Modality, SeriesDescription, etc.)
  // and raw DICOM-JSON classification aliases hold only the affected series individually without aborting indexing.
  for (const sidecar of [
    { Modality: { vr: 'CS', Value: ['MR'] }, SeriesDescription: 'MPRAGE' },
    { Modality: 'MR', SeriesDescription: ['SCREENSHOT'] },
    { Modality: 'MR', SeriesDescription: ['PHASE'] },
    { Modality: 'MR', SeriesDescription: ['SCOUT'] },
    { Modality: 'MR', SeriesDescription: { vr: 'LO', Value: ['SCREENSHOT'] } },
    { '00080060': { vr: 'CS', Value: ['CT'] }, '0008103E': { vr: 'LO', Value: ['LOCALIZER'] } },
    { DICOM: { '00080060': { vr: 'CS', Value: ['CT'] }, '0008103E': { vr: 'LO', Value: ['SCREENSHOT'] } } },
    { DICOM: { SeriesDescription: ['SCREENSHOT'] } },
    { SOPClassUID: ct },
    { Modality: 'MR', SOPClassUID: ct },
    { MediaStorageSOPClassUID: ct },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: `${ct}\u0000` },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', MediaStorageSOPClassUID: `${ct}\u0000` },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: `${mr}\\${ct}` },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: 'not-a-uid' },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: '\u0000' },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: `\u0000${mr}` },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: 12345 },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: true },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', '0x00080016': ct },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', '0x00080060': 'CT' },
  ]) {
    const structuredStudy = await indexStudy(filesToEntries([
      new File([nii32], 'T1w.nii'),
      new File([JSON.stringify(sidecar)], 'T1w.json'),
      new File([nii32], 'T2w.nii'),
    ]));
    assert.equal(structuredStudy.series.length, 2, JSON.stringify(sidecar));
    const structSeries = structuredStudy.series.find(s => s.files[0].name === 'T1w.nii');
    assert.equal(structSeries.defaultInclude, false, JSON.stringify(sidecar));
  }
  // Permitted DICOM trailing NUL padding on a valid MR SOP Class UID still includes normally.
  const paddedMrStudy = await indexStudy(filesToEntries([
    new File([nii32], 'T1w.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'MPRAGE', SOPClassUID: `${mr}\u0000` })], 'T1w.json'),
  ]));
  assert.equal(paddedMrStudy.series[0].defaultInclude, true);
  // 0x-prefixed BurnedInAnnotation alias sets isBurnedIn and holds with 'Burned-in annotation'.
  for (const burnedSidecar of [
    { Modality: 'MR', SeriesDescription: 'MPRAGE', '0x00280301': 'YES' },
    { Modality: 'MR', SeriesDescription: 'MPRAGE', DICOM: { '0x00280301': { vr: 'CS', Value: ['YES'] } } },
  ]) {
    const burnedStudy = await indexStudy(filesToEntries([
      new File([nii32], 'T1w.nii'),
      new File([JSON.stringify(burnedSidecar)], 'T1w.json'),
    ]));
    assert.equal(burnedStudy.series[0].isBurnedIn, true, JSON.stringify(burnedSidecar));
    assert.equal(burnedStudy.series[0].holdReason, 'Burned-in annotation', JSON.stringify(burnedSidecar));
    assert.equal(burnedStudy.series[0].defaultInclude, false, JSON.stringify(burnedSidecar));
  }

  // Round 18 #1 + Round 19 #1: nested/raw primary identity fields (including 0x hex aliases) are held with errors
  // so distinct patients in the same folder are never merged, while legitimate OtherPatientIDsSequence passes.
  for (const wrapper of [
    id => ({ DICOM: { PatientID: id } }),
    id => ({ DICOM: { '00100020': { vr: 'LO', Value: [id] } } }),
    id => ({ DICOM: { '0x00100020': { vr: 'LO', Value: [id] } } }),
    id => ({ DICOM: { '(0x0010,0x0020)': { vr: 'LO', Value: [id] } } }),
  ]) {
    const pair = (stem, fields) => [
      new File([nii32], `${stem}.nii`),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'MPRAGE', ...fields })], `${stem}.json`),
    ].map(f => Object.assign(f, { _webkitRelativePath: `study/${f.name}` }));
    const nestedIdStudy = await indexStudy(filesToEntries([
      ...pair('scan0_T1w', wrapper('UR76543')),
      ...pair('scan1_T1w', wrapper('UR76544')),
    ]));
    assert.ok(nestedIdStudy.series.every(s => !s.defaultInclude && s.errors.length > 0));
  }
  const altSeqStudy = await indexStudy(filesToEntries([
    new File([nii32], 'T1w.nii'),
    new File([JSON.stringify({
      Modality: 'MR', SeriesDescription: 'MPRAGE', PatientID: 'UR76543',
      OtherPatientIDsSequence: [{ PatientID: 'ALT9999' }],
    })], 'T1w.json'),
  ]));
  assert.equal(altSeqStudy.series[0].errors.length, 0);
  assert.equal(altSeqStudy.series[0].defaultInclude, true);
});

test('an existing BIDS dataset can be processed again: numbered labels stay out of the ledger, names do not', async () => {
  const files = ['sub-01/ses-02/anat', 'sub-DoeJane/anat'].map((folder, i) =>
    Object.assign(new File([String(i)], '1-001.dcm'), { _webkitRelativePath: 'ds/' + folder + '/1-001.dcm' }));
  const result = await indexStudy(filesToEntries(files), { groupBy: 'folder', parseDicomHeader(buffer) {
    const map = header('', '');
    map.set(0x0020000e, { str: '1.2.' + new Uint8Array(buffer)[0] });
    return { map, complete: true };
  } });
  assert.deepEqual(result.ledgerSeeds.filter(seed => seed.key === 'Path').map(seed => seed.value), ['ds', 'DoeJane']);
  const ledger = createLedger(result);
  assert.equal(ledger.contains('sub-01/ses-02/anat/sub-01_ses-02_T1w.nii.gz'), false);
  assert.ok(ledger.contains('sub-02/anat/sub-02_acq-doejane_T1w.nii.gz'));
});

test('volumetric CT, PET and NM classify for NIfTI export while XA, scouts and mismatched SOPs are held safely', async () => {
  const ctSop = '1.2.840.10008.5.1.4.1.1.2';
  const ptSop = '1.2.840.10008.5.1.4.1.1.128';
  const nmSop = '1.2.840.10008.5.1.4.1.1.20';
  const mrSop = '1.2.840.10008.5.1.4.1.1.4';
  const xaSop = '1.2.840.10008.5.1.4.1.1.12.1';
  const scSop = '1.2.840.10008.5.1.4.1.1.7';

  const ct = classifyStudySeries({ modality: 'CT', sopClassUid: ctSop, description: 'Head 5.0', sliceCount: 24 });
  assert.deepEqual(
    [ct.datatype, ct.suffix, ct.defaultInclude, ct.defaultDeface, ct.isUnsupportedModality, ct.holdReason],
    ['anat', 'CT', true, 'none', false, ''],
  );
  const pt = classifyStudySeries({ modality: 'PT', sopClassUid: ptSop, description: 'Brain FDG PET', sliceCount: 32 });
  assert.deepEqual(
    [pt.datatype, pt.suffix, pt.defaultInclude, pt.defaultDeface, pt.isUnsupportedModality, pt.holdReason],
    ['pet', 'pet', true, 'none', false, ''],
  );
  const nm = classifyStudySeries({ modality: 'NM', sopClassUid: nmSop, description: 'SPECT Brain', sliceCount: 20 });
  assert.deepEqual(
    [nm.datatype, nm.suffix, nm.defaultInclude, nm.defaultDeface, nm.isUnsupportedModality, nm.holdReason],
    ['other', 'nm', true, 'none', false, ''],
  );

  for (const scoutCase of [
    { modality: 'CT', sopClassUid: ctSop, description: 'Topogram 0.6', sliceCount: 2 },
    { modality: 'CT', sopClassUid: ctSop, description: 'Dose Report', sliceCount: 1 },
    { modality: 'CT', sopClassUid: ctSop, description: 'Patient Protocol', sliceCount: 1 },
    { modality: 'CT', sopClassUid: scSop, description: 'Head 5.0', sliceCount: 24 },
    { modality: 'CT', sopClassUid: ctSop, description: 'Head 5.0', sliceCount: 5 },
  ]) {
    const held = classifyStudySeries(scoutCase);
    assert.equal(held.defaultInclude, false, JSON.stringify(scoutCase));
    assert.equal(held.defaultDeface, 'none');
    assert.ok(held.holdReason);
  }

  // XA and unknown modalities are clearly labelled and untrusted modality text never leaks into holdReason.
  const xa = classifyStudySeries({ modality: 'XA', sopClassUid: xaSop, description: 'DSA Carotid', sliceCount: 30 });
  assert.equal(xa.isUnsupportedModality, true);
  assert.equal(xa.displayModality, 'XA');
  assert.equal(xa.defaultInclude, false);
  assert.equal(xa.holdReason, 'Unsupported modality (XA; NIfTI supports MR, CT, PET, NM)');

  const untrusted = classifyStudySeries({ modality: 'JaneDoe', sliceCount: 30 });
  assert.equal(untrusted.isUnsupportedModality, true);
  assert.equal(untrusted.displayModality, '');
  assert.equal(untrusted.holdReason, 'Unsupported modality (NIfTI supports MR, CT, PET, NM)');

  // Mismatched SOP and Modality tags hold the series as conflicting metadata.
  assert.equal(classifyStudySeries({ modality: 'CT', sopClassUid: mrSop, sliceCount: 32 }).holdReason, 'Conflicting or invalid DICOM metadata');
  assert.equal(classifyStudySeries({ modality: 'MR', sopClassUid: ctSop, description: 'MPRAGE', sliceCount: 32 }).holdReason, 'Conflicting or invalid DICOM metadata');

  // Indexing real Explicit VR CT DICOM slices keeps CT technical tags out of the ledger.
  const explicitEl = (tag, vr, value) => {
    const raw = Buffer.from(value);
    const len = raw.length + (raw.length % 2);
    const bytes = Buffer.alloc(8 + len, vr === 'UI' ? 0 : 32);
    bytes.writeUInt16LE(tag >>> 16, 0);
    bytes.writeUInt16LE(tag & 0xffff, 2);
    bytes.write(vr, 4);
    bytes.writeUInt16LE(len, 6);
    raw.copy(bytes, 8);
    return bytes;
  };
  const ctFiles = Array.from({ length: 24 }, (_, i) => {
    const f = new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020002, 'UI', ctSop),
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      explicitEl(0x00080016, 'UI', ctSop),
      explicitEl(0x00080018, 'UI', `1.2.3.40.${i}`),
      explicitEl(0x00080060, 'CS', 'CT'),
      explicitEl(0x0008103e, 'LO', 'Head 5.0'),
      explicitEl(0x00100010, 'PN', 'Quillfeather^Zenobia^Marie'),
      explicitEl(0x00100030, 'DA', '19630917'),
      explicitEl(0x00180015, 'CS', 'BRAIN'),
      explicitEl(0x00180060, 'DS', '120'),
      explicitEl(0x00181110, 'DS', '1085.6'),
      explicitEl(0x00181150, 'IS', '1000'),
      explicitEl(0x00181151, 'IS', '250'),
      explicitEl(0x00181210, 'SH', 'H31s'),
      explicitEl(0x0020000d, 'UI', '1.2.3.40'),
      explicitEl(0x0020000e, 'UI', '1.2.3.40.1'),
      explicitEl(0x00281052, 'DS', '-1024'),
      explicitEl(0x00281053, 'DS', '1'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], `ct_${i}.dcm`);
    return Object.assign(f, { _webkitRelativePath: `CT/ct_${i}.dcm` });
  });
  const ctStudy = await indexStudy(filesToEntries(ctFiles));
  assert.equal(ctStudy.series.length, 1);
  assert.equal(ctStudy.series[0].defaultInclude, true);
  assert.equal(ctStudy.series[0].defaultDeface, 'none');
  assert.equal(ctStudy.series[0].suffix, 'CT');
  const ctLedger = createLedger(ctStudy.ledgerSeeds);
  for (const techVal of ['BRAIN', '1085.6', 'H31s', '-1024']) {
    assert.equal(ctLedger.contains(techVal), false, `${techVal} should stay out of private ledger`);
  }
  assert.equal(ctLedger.contains('Marie'), true);

  // Mixed Modality across slices sharing a SeriesInstanceUID fails closed as conflicting metadata.
  const mixedModality = [
    new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      explicitEl(0x00080018, 'UI', '1.2.3.41.1'),
      explicitEl(0x00080060, 'CS', 'MR'),
      explicitEl(0x0008103e, 'LO', 'T1w MPRAGE'),
      explicitEl(0x0020000d, 'UI', '1.2.3.41'),
      explicitEl(0x0020000e, 'UI', '1.2.3.41.1'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], 'mix_1.dcm'),
    new File([
      Buffer.alloc(128), 'DICM',
      explicitEl(0x00020010, 'UI', '1.2.840.10008.1.2.1'),
      explicitEl(0x00080018, 'UI', '1.2.3.41.2'),
      explicitEl(0x00080060, 'CS', 'CT'),
      explicitEl(0x0008103e, 'LO', 'T1w MPRAGE'),
      explicitEl(0x0020000d, 'UI', '1.2.3.41'),
      explicitEl(0x0020000e, 'UI', '1.2.3.41.1'),
      Buffer.from([224, 127, 16, 0, 79, 87, 0, 0, 64, 0, 0, 0]), Buffer.alloc(64),
    ], 'mix_2.dcm'),
  ];
  const mixedStudy = await indexStudy(filesToEntries(mixedModality));
  assert.equal(mixedStudy.series[0].defaultInclude, false);
  assert.equal(mixedStudy.series[0].holdReason, 'Conflicting or invalid DICOM metadata');
});
