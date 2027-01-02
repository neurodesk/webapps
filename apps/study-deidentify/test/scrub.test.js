import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'fflate';
import {
  DIRECT_IDENTIFIERS, DCM2NIIX_ANONYMIZE_DROPPED_FLOOR, DICOM_TAGS, createUidMapper, defaultPolicy,
  scrubSidecar, scrubNifti, compressNiftiGzip, sanitizeGradients, createLedger, scanResidual,
  seriesOutputs, ResidualIdentifierError, assertReportClean, buildReport, REPORT_TSV_HEADER,
} from '../src/core/index.js';
import packageJson from '../package.json' with { type: 'json' };
import { image } from './fixtures.js';

const source = {
  PatientName: 'Example^Alice', PatientBirthDate: '19800605', PatientID: 'UR8507',
  PatientAddress: '742 Evergreen Road', PatientTelephoneNumbers: '555-9876', OtherPatientIDs: 'MRN4501',
  OtherPatientNames: 'Example^Ally', OtherPatientIDsSequence: [{ PatientID: 'Nested' }],
  AccessionNumber: 'ACC345678', StudyDate: '20240620', SeriesDate: '2024.06.21',
  AcquisitionDateTime: '2024-06-22T12:34:56', StudyTime: '133000', SeriesTime: '133100',
  AcquisitionTime: '133150', ContentTime: '133200', InstitutionName: 'Facility X', StationName: 'West',
  DeviceSerialNumber: 'TEST999', StudyInstanceUID: '1.2.840.99', SeriesInstanceUID: '1.2.840.100',
  FrameOfReferenceUID: '1.2.840.101', SOPInstanceUID: '1.2.840.102', StudyID: 'A012',
  StudyDescription: 'Check Alice', SeriesDescription: 'UR8507 T1', ImageComments: 'Alice 555-9876',
  ProtocolName: 'Alice 3D', VendorPrivate: 'secret', RepetitionTime: 2, Modality: 'MR',
  PatientAge: '044Y', PatientSex: 'F', PatientWeight: 70,
};
const context = {
  researchId: 'R009', uidMapper: createUidMapper('fixed-test-salt'),
  dicomDates: { AcquisitionDate: '20240622' },
};

test('strict allowlist validates values, drops the anonymization floor and never mutates input', () => {
  const before = structuredClone(source);
  const { sidecar } = scrubSidecar({ ...source, EchoTime: Infinity, ImageType: ['bad\nvalue'], Manufacturer: 'x'.repeat(65) });
  assert.deepEqual(sidecar, { RepetitionTime: 2, Modality: 'MR' });
  assert.deepEqual(source, before);
  for (const key of DCM2NIIX_ANONYMIZE_DROPPED_FLOOR) {
    assert.ok(!(key in scrubSidecar({ [key]: 'secret' }).sidecar), key);
  }
  for (const { category, keyword } of DICOM_TAGS.values()) {
    if (['patientId', 'dates', 'times', 'uids', 'demographics', 'direct'].includes(category)) {
      assert.ok(DCM2NIIX_ANONYMIZE_DROPPED_FLOOR.has(keyword), keyword);
    }
  }
});

test('all direct identifiers, including personnel, addresses, telephone and birth information, are immutable exclusions', () => {
  const fields = ['PatientName', 'PatientBirthDate', 'PatientBirthTime', 'PatientAddress', 'PatientTelephoneNumbers',
    'OtherPatientIDs', 'OtherPatientIDsSequence', 'OtherPatientNames', 'InstitutionAddress', 'PatientComments',
    'ReferringPhysicianName', 'ReferringPhysicianAddress', 'ReferringPhysicianTelephoneNumbers',
    'ReferringPhysicianIdentificationSequence', 'PhysiciansOfRecord', 'PerformingPhysicianName',
    'PerformingPhysicianIdentificationSequence', 'NameOfPhysiciansReadingStudy', 'OperatorsName', 'OperatorsIdentificationSequence'];
  for (const key of fields) {
    assert.ok(DIRECT_IDENTIFIERS.has(key), key);
    assert.throws(() => defaultPolicy({ preset: 'selective', keepExtra: [key] }), /protected/);
    assert.ok(!(key in scrubSidecar({ [key]: 'secret' }, 'clinical_research', context).sidecar));
  }
  for (const key of ['PatientID', 'StudyInstanceUID', 'StudyDate', 'ImageComments', 'InstitutionName', 'AccessionNumber']) {
    assert.ok(!DIRECT_IDENTIFIERS.has(key));
    assert.throws(() => defaultPolicy({ preset: 'selective', keepExtra: [key] }));
  }
});

test('clinical policy keeps validated dates, drops clocks and assigns consistent study and unique series pseudonyms', () => {
  const policy = defaultPolicy('clinical_research');
  const { sidecar, keptDates } = scrubSidecar(source, policy, context);
  assert.deepEqual(keptDates, { StudyDate: '2024-06-20', SeriesDate: '2024-06-21', AcquisitionDate: '2024-06-22' });
  assert.equal(sidecar.PatientID, 'R009');
  assert.equal(sidecar.AcquisitionDateTime, '2024-06-22');
  for (const key of ['StudyTime', 'SeriesTime', 'AcquisitionTime', 'ContentTime', 'AccessionNumber',
    'InstitutionName', 'DeviceSerialNumber', 'StationName', 'PatientAge', 'PatientWeight', 'PatientSex',
    'SeriesDescription', 'ImageComments', 'StudyDescription', 'ProtocolName', 'VendorPrivate']) {
    assert.ok(!(key in sidecar), key);
  }
  for (const key of ['StudyInstanceUID', 'SeriesInstanceUID', 'FrameOfReferenceUID', 'SOPInstanceUID']) {
    assert.match(sidecar[key], /^2\.25\.\d{1,39}$/);
    assert.notEqual(sidecar[key], source[key]);
  }
  assert.match(sidecar.StudyID, /^STUDY-[\da-f]{8}$/);
  const next = scrubSidecar({ ...source, SeriesInstanceUID: '1.2.22' }, policy, context).sidecar;
  assert.equal(sidecar.StudyInstanceUID, next.StudyInstanceUID);
  assert.notEqual(sidecar.SeriesInstanceUID, next.SeriesInstanceUID);
  assert.notEqual(createUidMapper().mapUid(source.StudyInstanceUID), sidecar.StudyInstanceUID);
  assert.throws(() => scrubSidecar(source, policy, { ...context, researchId: source.PatientID }));
  assert.throws(() => scrubSidecar(source, policy, { ...context, researchId: '../path' }));
  const invalid = scrubSidecar({ StudyDate: '20010229', AcquisitionDateTime: '2001-02-30T00:00:00' }, policy, context);
  assert.equal(invalid.sidecar.StudyDate, undefined);
  assert.equal(invalid.sidecar.AcquisitionDateTime, undefined);
});

test('selective overrides clean text and retain only explicitly approved extras', () => {
  const ledger = createLedger([['PatientName', source.PatientName], ['PatientID', source.PatientID],
    ['PatientTelephoneNumbers', source.PatientTelephoneNumbers]]);
  const policy = defaultPolicy({ preset: 'selective',
    actions: { freeText: 'clean', accession: 'replace_consistent', dates: 'year_only' },
    scrubExtra: ['RepetitionTime'], keepExtra: ['TxRefAmp'] });
  const { sidecar } = scrubSidecar({ ...source, TxRefAmp: 245 }, policy, { ...context, ledger });
  assert.equal(sidecar.StudyDate, '2024');
  assert.equal(sidecar.TxRefAmp, 245);
  assert.equal(sidecar.RepetitionTime, undefined);
  assert.equal(sidecar.VendorPrivate, undefined);
  assert.match(sidecar.AccessionNumber, /^ACC-[\da-f]{12}$/);
  assert.equal(sidecar.SeriesDescription, 'T1');
  assert.deepEqual(scanResidual(sidecar, ledger), []);
});

test('residual checks scope date exemptions to exact approved JSON fields and never waive DOB, times, names or paths', () => {
  const ledger = createLedger([['StudyDate', '20240620'], ['AcquisitionTime', '152021'], ['PatientName', 'Smith^Jon']]);
  const opts = { keptDates: { StudyDate: '2024-06-20' }, policy: defaultPolicy('clinical_research') };
  assert.deepEqual(scanResidual(opts.keptDates, ledger, opts), []);
  for (const value of ['15:20:21', 'Jon', '2024-06-20', { nested: opts.keptDates }, { Other: '2024-06-20' }]) {
    assert.ok(scanResidual(value, ledger, opts).length);
  }
  assert.ok(scanResidual({ path: 'Smith.nii', text: '' }, ledger).length);
  ledger.add('PatientBirthDate', '20240620');
  assert.ok(scanResidual(opts.keptDates, ledger, opts).length);
  assert.throws(() => assertReportClean({ field: 'Jon' }, ledger), ResidualIdentifierError);
});

test('clear NIfTI text, extensions and trailing payload, preserve geometry and voxels, reject unsafe shapes and formats', async () => {
  const original = image();
  const bytes = scrubNifti(original);
  assert.equal(bytes.length, 376);
  for (const [start, end] of [[4, 39], [148, 252], [328, 344], [348, 368]]) {
    assert.ok(bytes.subarray(start, end).every(n => n === 0));
    assert.equal(original[start], 65);
  }
  assert.equal(bytes[39], 7);
  assert.deepEqual(bytes.slice(368), original.slice(368, 376));
  assert.throws(() => scrubNifti(bytes.slice(0, -1)), /truncated/);
  for (const magic of ['ni1', 'n+2']) {
    const bad = original.slice();
    bad.set(new TextEncoder().encode(magic), 344);
    assert.throws(() => scrubNifti(bad), /NIfTI/);
  }
  const gz = await compressNiftiGzip(bytes);
  assert.deepEqual([...gz.slice(3, 8)], [0, 0, 0, 0, 0]);
  assert.deepEqual(gunzipSync(gz), bytes);
});

test('converter suffixes are closed and gradients are numeric, finite and volume-aligned', async () => {
  const options = { ledger: createLedger(['Alice']), policy: defaultPolicy() };
  const item = { basePath: 'sub-01_T1w', suffix: 'T1w' };
  const volume = { nifti: image(), suffix: '_e2_ph' };
  const { files } = await seriesOutputs(item, volume, options);
  assert.equal(files[0].path, 'sub-01_echo-2_part-phase_T1w.nii.gz');
  await assert.rejects(seriesOutputs(item, { ...volume, suffix: '_private' }, options), /suffix/);
  await assert.rejects(seriesOutputs(item, { ...volume, json: { Manufacturer: 'Alice' } }, options), ResidualIdentifierError);
  assert.equal(sanitizeGradients('0 1000', '0 1\n0 0\n0 0', 2).bval, '0 1000\n');
  assert.throws(() => sanitizeGradients('0', '0\n0\n0', 2));
  assert.throws(() => sanitizeGradients('0', '0\n0\nNaN', 1));
});

test('a duplicate content date does not block the approved study date or authorize another field', () => {
  const ledger = createLedger([['StudyDate', '20240517'], ['ContentDate', '20240517']]);
  const keptDates = { StudyDate: '2024-05-17' };
  const options = { keptDates, policy: defaultPolicy('clinical_research') };
  assert.deepEqual(scanResidual(keptDates, ledger, options), []);
  assert.ok(scanResidual({ ContentDate: keptDates.StudyDate }, ledger, options).length);
  ledger.add('PatientBirthDate', '20240517');
  assert.ok(scanResidual(keptDates, ledger, options).length);
});

test('preserve validated magnitude and physics values matching excluded demographics', () => {
  const ledger = createLedger([['PatientSex', 'M'], ['PatientWeight', '70']]);
  const { sidecar } = scrubSidecar({ ImageType: ['PRIMARY', 'M'], FlipAngle: 70, EchoTime: 0.01 }, defaultPolicy(), { ledger });
  assert.deepEqual(sidecar, { ImageType: ['PRIMARY', 'M'], FlipAngle: 70, EchoTime: 0.01 });
});

test('numeric identifiers require whole tokens, generated values and counts have narrow structural exemptions', () => {
  const ledger = createLedger([['AccessionNumber', '2001'], ['PatientTelephoneNumbers', '(04) 1255-5999']]);
  assert.equal(ledger.contains('120010'), false);
  assert.ok(ledger.contains('id-2001.txt'));
  for (const phone of ['0412555999', '0412 555 999', '(04) 1255-5999']) {
    assert.ok(ledger.contains(phone));
    assert.doesNotMatch(ledger.redactor()(phone), /555/);
  }
  assert.ok(createLedger([['Phone', '0412555999']]).contains('(04) 1255-5999'));
  const policy = defaultPolicy({ preset: 'clinical_research', actions: { accession: 'replace_consistent' } });
  const codes = { StudyInstanceUID: '2.25.2001', AccessionNumber: 'ACC-abcd2001abcd', StudyID: 'STUDY-ab2001ab' };
  assert.deepEqual(scanResidual(codes, ledger, { policy }), []);
  assert.ok(scanResidual(codes, ledger).length);
  assert.ok(scanResidual({ Other: codes.AccessionNumber }, ledger, { policy }).length);
  assert.ok(scanResidual({ StudyInstanceUID: '2.25.2001 leaked' }, ledger, { policy }).length);
  const report = { completed: 2001, failed: 2001, blocked: 2001, series: [{ removedCount: 2001, keptExemptCount: 2001 }] };
  assertReportClean(report, ledger);
  assert.ok(scanResidual(report, ledger).length);
  assert.throws(() => assertReportClean({ ...report, participant: '2001' }, ledger), ResidualIdentifierError);
  const physics = { FlipAngle: 70, RepetitionTime: 2.001, EchoTime: 0.2001, ImageOrientationPatientDICOM: [1, 0, 0, 0, 1, 0] };
  const { sidecar } = scrubSidecar({ ...physics, PatientWeight: 70, StudyID: '1', AccessionNumber: '2001' },
    defaultPolicy(), { ledger });
  assert.deepEqual(sidecar, physics);
  assert.deepEqual(scanResidual(sidecar, ledger), []);
});

test('the report\'s own words are not identifiers, and every source-derived value in it still is', () => {
  // dcm2niix writes InstitutionalDepartmentName "None"; a study can be dated like a release.
  const words = ['none', 'failed', 'completed', 'status', 'method', 'series', 'true', 'strict', 'remove', 'outputs',
    'conversion-failed', packageJson.version];
  const ledger = createLedger([...words.map(word => ['InstitutionalDepartmentName', word]), ['PatientID', 'UR8507']]);
  for (const word of words) assert.ok(ledger.contains(word), word);
  const rows = [
    { id: 's1', participant: 'sub-01', session: 'ses-01', status: 'completed', method: 'none', defaced: false,
      outputs: ['sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz'], removedFields: ['PatientName'], keptExemptFields: [] },
    { id: 's2', participant: 'sub-01', session: '', status: 'failed', reasonCode: 'conversion-failed', method: 'allineate',
      removedFields: [], keptExemptFields: [] },
  ];
  const options = { appVersion: packageJson.version, allowUndefaced: true };
  const report = buildReport(rows, defaultPolicy(), options);
  assertReportClean(report, ledger);
  const path = 'deidentification_report.json';
  const scan = value => scanResidual({ path, bytes: new TextEncoder().encode(JSON.stringify(value)) }, ledger);
  assert.deepEqual(scan(report), []);
  // The same text under any other name is scanned as before.
  assert.ok(scanResidual(report, ledger).length);
  assert.ok(scanResidual({ path: 'dataset_description.json', bytes: new TextEncoder().encode(JSON.stringify(report)) }, ledger).length);

  const row = change => ({ ...report, series: [{ ...report.series[0], ...change }, report.series[1]] });
  for (const leaked of [
    { ...report, preset: 'UR8507' }, { ...report, status: 'UR8507' }, { ...report, appVersion: 'UR8507' },
    { ...report, completed: 'UR8507' }, { ...report, UR8507: true }, { ...report, policyActions: { ...report.policyActions, dates: 'UR8507' } },
    { ...report, policyActions: { ...report.policyActions, UR8507: 'remove' } },
    row({ method: 'UR8507' }), row({ reasonCode: 'UR8507' }), row({ status: 'UR8507' }), row({ defaced: 'UR8507' }),
    row({ id: 'UR8507' }), row({ participant: 'sub-UR8507' }), row({ session: 'UR8507' }), row({ outputs: ['sub-01/UR8507.nii.gz'] }),
    row({ removedFields: ['UR8507'] }), row({ keptExemptFields: ['UR8507'] }), row({ keptFreeTextTokens: ['UR8507'] }),
    row({ UR8507: 1 }), row({ note: 'none' }),
    // A closed word in the wrong place is not the report's own.
    { ...report, preset: 'none' }, { ...report, note: 'none' }, row({ participant: 'none' }), row({ method: 'failed' }),
  ]) {
    assert.throws(() => assertReportClean(leaked, ledger), ResidualIdentifierError, JSON.stringify(leaked).slice(0, 200));
    assert.ok(scan(leaked).length);
  }

  const table = lines => scanResidual({ path: 'deidentification_report.tsv',
    bytes: new TextEncoder().encode([REPORT_TSV_HEADER, ...lines].join('\n') + '\n') }, ledger);
  assert.deepEqual(table(['sub-01\tses-01\tcompleted\tfalse\tsub-01/x.nii.gz', 'sub-01\t\tfailed\ttrue\t']), []);
  for (const line of [
    'sub-UR8507\tses-01\tcompleted\tfalse\tx.nii.gz', 'sub-01\tUR8507\tcompleted\tfalse\tx.nii.gz',
    'sub-01\tses-01\tcompleted\tfalse\tsub-01/UR8507.nii.gz', 'sub-01\tses-01\tUR8507\tfalse\tx.nii.gz',
    'sub-01\tses-01\tcompleted\tUR8507\tx.nii.gz', 'none\tses-01\tcompleted\tfalse\tx.nii.gz',
    'sub-01\tses-01\tcompleted\tfalse\tx.nii.gz\tUR8507',
  ]) assert.ok(table([line]).length, line);
  // Without the report's header the table is ordinary text.
  assert.ok(scanResidual({ path: 'deidentification_report.tsv',
    bytes: new TextEncoder().encode('sub-01\tses-01\tcompleted\tfalse\tx.nii.gz\n') }, ledger).length);
  assert.ok(scanResidual({ path: 'participants.tsv',
    bytes: new TextEncoder().encode(REPORT_TSV_HEADER + '\nsub-01\tses-01\tcompleted\tfalse\tx.nii.gz\n') }, ledger).length);
});

test('clean mode reconstructs only verified MRI tokens and never emits clinical prose', () => {
  const policy = defaultPolicy({ actions: { freeText: 'clean' } });
  const ledger = createLedger([['PatientName', 'SAG']]);
  const comment = 'Dr Jones reviewed. Patient Smith, ph 0412 555 999';
  const result = scrubSidecar({
    SeriesDescription: comment + ' T1w_MPRAGE SAG 1.5mm', ProtocolName: '3D',
    ImageComments: 'FLAIR', StudyComments: 'MRA', PatientComments: 'EPI',
    PerformedProcedureStepDescription: 'DWI', StudyDescription: 'T2',
  }, policy, { ledger });
  assert.deepEqual(result.sidecar, { SeriesDescription: 'T1w MPRAGE 1.5mm', ProtocolName: '3D' });
  assert.deepEqual(result.keptFreeTextTokens, ['T1w', 'MPRAGE', '1.5mm', '3D']);
  assert.deepEqual(scrubSidecar({ ProtocolName: comment }, policy).keptFreeTextTokens, []);
});

test('extra fields must have approved technical names and bounded code, boolean or finite numeric values', () => {
  const denied = 'mrn urn ur referrer referring surgeon clinician doctor ward clinic hospital clinical history diagnosis note comment phone tel email address dob birth ssn medicare accession uid name operator physician institution station serial';
  for (const key of denied.split(' ')) assert.throws(() => defaultPolicy({ keepExtra: ['Vendor_' + key] }), /protected/);
  const policy = defaultPolicy({ keepExtra: ['CoilString'] });
  for (const value of ['hello world', 'a'.repeat(41), 'private', Infinity, [], 'a/b']) {
    const ledger = createLedger(['private']);
    assert.deepEqual(scrubSidecar({ CoilString: value }, policy, { ledger }).sidecar, {});
  }
  for (const value of ['A-1.2_3', 70, true]) {
    assert.equal(scrubSidecar({ CoilString: value }, policy).sidecar.CoilString, value);
  }
});

test('opting to keep header text never preserves extensions', () => {
  const policy = defaultPolicy({ actions: { niftiHeader: false } });
  const bytes = scrubNifti(image(), policy);
  assert.equal(bytes[148], 65);
  assert.ok(bytes.subarray(348, 368).every(value => !value));
  assert.equal(bytes[368], 25);
});

test('keeping institution fields passes residual scans only in institution keys and never waives patient identifiers', () => {
  const ledger = createLedger([
    ['InstitutionName', 'Saint Larkspur Infirmary'],
    ['StationName', 'Larkspur'],
    ['DeviceSerialNumber', '660173'],
    ['PatientName', 'Example^Alice'],
  ]);
  const policy = defaultPolicy({ preset: 'selective', actions: { institution: false } });
  const { sidecar } = scrubSidecar({
    InstitutionName: 'Saint Larkspur Infirmary',
    StationName: 'Larkspur',
    DeviceSerialNumber: '660173',
    PatientName: 'Example^Alice',
    Modality: 'MR',
  }, policy, { ledger });
  assert.equal(sidecar.InstitutionName, 'Saint Larkspur Infirmary');
  assert.equal(sidecar.StationName, 'Larkspur');
  assert.equal(sidecar.DeviceSerialNumber, '660173');
  assert.deepEqual(scanResidual(sidecar, ledger, { policy }), []);
  // Leaking the same value into another field or keeping institution:true still blocks.
  assert.ok(scanResidual({ Manufacturer: 'Saint Larkspur Infirmary' }, ledger, { policy }).length);
  assert.ok(scanResidual(sidecar, ledger, { policy: defaultPolicy('strict') }).length);
  // A direct identifier inside an institution field is never kept.
  const tainted = scrubSidecar({ InstitutionName: 'Alice Hospital', PatientName: 'Example^Alice' }, policy, { ledger });
  assert.equal(tainted.sidecar.InstitutionName, undefined);
  ledger.add('PatientName', 'Larkspur');
  assert.ok(scanResidual(sidecar, ledger, { policy }).length);
});

test('date-only AcquisitionDateTime passes residual scan when AcquisitionDate is absent, but rejects times and DOB', async () => {
  const ledger = createLedger([['StudyDate', '20240620'], ['AcquisitionDateTime', '2024-06-20T12:13:14']]);
  const policy = defaultPolicy('clinical_research');
  const item = { basePath: 'sub-01_T1w', suffix: 'T1w', participant: '01' };
  const volume = { nifti: image(), json: { StudyDate: '20240620', AcquisitionDateTime: '2024-06-20T12:13:14', Modality: 'MR' } };
  const { files } = await seriesOutputs(item, volume, { policy, ledger });
  const saved = JSON.parse(new TextDecoder().decode(files[1].bytes));
  assert.equal(saved.StudyDate, '2024-06-20');
  assert.equal(saved.AcquisitionDateTime, '2024-06-20');
  // A time component or a coincident DOB still fails residual scan.
  assert.ok(scanResidual({ AcquisitionDateTime: '2024-06-20T12:13:14' }, ledger, { policy, keptDates: { AcquisitionDateTime: '2024-06-20T12:13:14' } }).length);
  ledger.add('PatientBirthDate', '20240620');
  await assert.rejects(seriesOutputs(item, volume, { policy, ledger }), ResidualIdentifierError);
});

test('protected identifier aliases are rejected in keepExtra, prose ImageType is dropped, and redactor catches short embedded names', async () => {
  for (const key of [
    'MedicalRecordNumber', 'ChartNumber', 'AccountNumber', 'RadiologistCode', 'WardCode',
    'PID', 'NHSNumber', 'NationalID', 'HealthCardNumber', 'MedRecNo',
    'MrnNumber', 'mrnNumber', 'mrnNo', 'NhsNumber', 'nhsnumber', 'urNumber', 'pidNumber',
    'IDNumber', 'ID_No', 'IDCode', 'LocalIDNumber', 'EMPI', 'M_R_N',
    'I_D_Number', 'U_R', 'P_I_D', 'LocalIdValue', 'LocalUrNumber', 'H_I_N', 'P_H_I', 'ClientPID', 'VendorID',
    'VENDORID', 'vendorid', 'CLIENTID', 'LOCALPID', 'Local_I_D', 'DicomTag00100020', 'VendorCode', 'ArbitraryField',
  ]) {
    assert.throws(() => defaultPolicy({ preset: 'selective', keepExtra: [key] }), /Cannot keep/, `expected ${key} rejected`);
  }
  assert.deepEqual(defaultPolicy({ preset: 'selective', keepExtra: ['MatrixCoilMode', 'GridSpacing'] }).keepExtra,
    ['MatrixCoilMode', 'GridSpacing']);
  assert.throws(() => defaultPolicy({ preset: 'selective', keepExtra: ['PatientName'] }),
    /^Error: Cannot keep a protected field or raw identifier\.$/);
  const { ALLOWED_EXTRA_FIELDS } = await import('../src/core/scrub.js');
  for (const field of ALLOWED_EXTRA_FIELDS) {
    assert.deepEqual(defaultPolicy({ preset: 'selective', keepExtra: [field] }).keepExtra, [field], field);
  }
  const strict = defaultPolicy('strict');
  const { sidecar } = scrubSidecar({
    Modality: 'MR',
    BidsGuess: ['anat', '_T1w'],
    SequenceVariant: 'SP\\MP',
    Manufacturer: 'Patient Alice Smith',
    ManufacturersModelName: 'MAGNETOM Alice Smith',
    ManufacturerModelName: 'Prisma Chart-123456',
    ConversionSoftware: 'Chart 123456',
    ConversionSoftwareVersion: '1.2-Jane.Doe',
    ImageType: ['ORIGINAL', 'PRIMARY', 'PATIENT_ALICE'],
    ScanningSequence: 'Smith Ann',
    FlipAngle: 123456,
    EchoTime: 123456,
    RepetitionTime: 123456,
    SAR: 123456,
    PhaseResolution: 123456,
    BaseResolution: 123456,
    EffectiveEchoSpacing: 123456,
    SliceTiming: [0, 123456],
    ImageOrientationPatientDICOM: [123456, 0, 0, 0, 1, 0],
  }, strict);
  assert.equal(sidecar.Manufacturer, undefined);
  assert.equal(sidecar.ManufacturersModelName, undefined);
  assert.equal(sidecar.ManufacturerModelName, undefined);
  assert.equal(sidecar.ConversionSoftware, undefined);
  assert.equal(sidecar.ConversionSoftwareVersion, undefined);
  assert.equal(scrubSidecar({ Modality: 'MR', ConversionSoftwareVersion: '1.2-MRN123456' }, strict).sidecar.ConversionSoftwareVersion, undefined);
  assert.equal(sidecar.ImageType, undefined);
  assert.equal(sidecar.ScanningSequence, undefined);
  assert.equal(sidecar.FlipAngle, undefined);
  assert.equal(sidecar.EchoTime, undefined);
  assert.equal(sidecar.RepetitionTime, undefined);
  assert.equal(sidecar.SAR, undefined);
  assert.equal(sidecar.PhaseResolution, undefined);
  assert.equal(sidecar.BaseResolution, undefined);
  assert.equal(sidecar.EffectiveEchoSpacing, undefined);
  assert.equal(sidecar.SliceTiming, undefined);
  assert.equal(sidecar.ImageOrientationPatientDICOM, undefined);
  assert.equal(sidecar.SequenceVariant, 'SP\\MP');
  assert.equal(sidecar.BidsGuess, undefined);
  // Demographic retention only keeps valid DICOM demographic values, never arbitrary prose.
  const demoPolicy = defaultPolicy({ preset: 'selective', actions: { demographics: false } });
  const demoOut = scrubSidecar({
    Modality: 'MR',
    PatientAge: 'Alice Smith',
    PatientWeight: 'Chart 478239',
    PatientSex: 'F',
    PatientSize: 1.72,
  }, demoPolicy).sidecar;
  assert.equal(demoOut.PatientAge, undefined);
  assert.equal(demoOut.PatientWeight, undefined);
  assert.equal(demoOut.PatientSex, 'F');
  assert.equal(demoOut.PatientSize, 1.72);
  const valid = scrubSidecar({
    Modality: 'MR',
    Manufacturer: 'Siemens',
    ManufacturersModelName: 'MAGNETOM Prisma',
    ConversionSoftware: 'dcm2niix',
    ConversionSoftwareVersion: 'v1.0.20240202',
    ImageType: ['ORIGINAL', 'PRIMARY', 'M', 'ND', 'NORM'],
    ScanningSequence: 'GR\\IR',
    SequenceVariant: 'SK\\SP\\MP',
    ScanOptions: 'IR',
  }, strict).sidecar;
  assert.equal(valid.Manufacturer, 'Siemens');
  assert.equal(valid.ManufacturersModelName, 'MAGNETOM Prisma');
  assert.equal(valid.ConversionSoftware, 'dcm2niix');
  assert.equal(valid.ConversionSoftwareVersion, 'v1.0.20240202');
  assert.deepEqual(valid.ImageType, ['ORIGINAL', 'PRIMARY', 'M', 'ND', 'NORM']);
  const ledger = createLedger([['PatientName', 'Smith^John'], ['Path', 'sub01'], ['PatientID', '123456']]);
  const redact = ledger.redactor();
  assert.equal(redact('patientSmith99'), 'patient[REDACTED]99');
  assert.equal(redact('xsub01y'), 'xsub01y');
  assert.equal(ledger.contains('Project-00123456'), true);
  assert.equal(redact('Project-00123456'), 'Project-[REDACTED]');
});

test('indexed NIfTI sidecar CoilString can be retained via keepExtra unless it collides with another identifier', async () => {
  const { indexStudy, filesToEntries } = await import('../src/core/index.js');
  const study = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'),
    new File([JSON.stringify({ Modality: 'MR', PatientName: 'Jane Doe', CoilString: 'A-1.2_3' })], 'scan.json'),
  ]));
  const ledger = createLedger(study.ledgerSeeds);
  const policy = defaultPolicy({ preset: 'selective', keepExtra: ['CoilString'] });
  const result = scrubSidecar(study.series[0].sidecar, policy, { ledger });
  assert.equal(result.sidecar.CoilString, 'A-1.2_3');
  assert.deepEqual(scanResidual(result.sidecar, ledger, { policy }), []);
  // If another identifier holds the same token, keepExtra must drop it.
  ledger.add('PatientID', 'A-1.2_3');
  const blocked = scrubSidecar(study.series[0].sidecar, policy, { ledger });
  assert.equal(blocked.sidecar.CoilString, undefined);
});

test('private header text naming a sidecar field blocks neither the field nor a clean value', () => {
  const ledger = createLedger([['Private', 'EchoTime'], ['Private', 'BandwidthPerPixelPhaseEncode'],
    ['Private', 'Manufacturer'], ['Private', 'Smith']]);
  const sidecar = { EchoTime: 0.003, BandwidthPerPixelPhaseEncode: 30.5, Manufacturer: 'Siemens' };
  assert.deepEqual(scanResidual(sidecar, ledger), []);
  assert.equal(scanResidual({ ...sidecar, Manufacturer: 'Smith' }, ledger).length, 1);
  assert.equal(scanResidual({ ...sidecar, Smith: 1 }, ledger).length, 1);
  assert.equal(scanResidual({ nested: { EchoTime: 1 } }, ledger).length, 1);
});

test('custom can keep institution fields, which still may not repeat another identifier', () => {
  const policy = defaultPolicy({ preset: 'selective', actions: { institution: false } });
  const ledger = createLedger([['PatientName', source.PatientName], ['PatientID', source.PatientID]]);
  const { sidecar } = scrubSidecar(source, policy, { ...context, ledger });
  assert.equal(sidecar.InstitutionName, 'Facility X');
  assert.equal(sidecar.StationName, 'West');
  assert.deepEqual(scanResidual(sidecar, ledger, { policy }), []);
  assert.ok(scanResidual(sidecar, ledger, { policy: defaultPolicy('strict') }).length);
  ledger.add('ReferringPhysicianName', 'West');
  assert.equal(scanResidual(sidecar, ledger, { policy }).length, 1);
  const named = { ...source, InstitutionName: 'Alice Clinic' };
  const kept = scrubSidecar(named, policy, { ...context, ledger: createLedger([['PatientName', source.PatientName]]) });
  assert.equal(kept.sidecar.InstitutionName, undefined);
});

test('CT and PET technical physics fields scrub cleanly without triggering false residual blocks', () => {
  const ctJson = {
    Modality: 'CT',
    Manufacturer: 'Siemens',
    ManufacturerModelName: 'SOMATOM Definition AS',
    ImageType: ['ORIGINAL', 'PRIMARY', 'AXIAL', 'CT'],
    KVP: 120,
    XRayTubeCurrent: 250,
    ExposureTime: 1000,
    DistanceSourceToDetector: 1085.6,
    ConvolutionKernel: 'H31s',
    RescaleIntercept: -1024,
    RescaleSlope: 1,
    SeriesDescription: 'Patient Zenobia Head CT Axial',
    PatientName: 'Quillfeather^Zenobia^Marie',
  };
  const ledger = createLedger([['PatientName', 'Quillfeather^Zenobia^Marie']]);
  const cleanPolicy = defaultPolicy({ preset: 'selective', actions: { freeText: 'clean' } });
  const { sidecar, keptFreeTextTokens, removedFields } = scrubSidecar(ctJson, cleanPolicy, { ledger });
  assert.equal(sidecar.Modality, 'CT');
  assert.equal(sidecar.KVP, 120);
  assert.equal(sidecar.XRayTubeCurrent, 250);
  assert.equal(sidecar.DistanceSourceToDetector, 1085.6);
  assert.equal(sidecar.ConvolutionKernel, undefined);
  assert.equal(sidecar.PatientName, undefined);
  assert.equal(sidecar.SeriesDescription, 'Head CT Axial');
  assert.deepEqual(keptFreeTextTokens, ['Head', 'CT', 'Axial']);
  assert.ok(removedFields.includes('ConvolutionKernel'));
  assert.deepEqual(scanResidual(sidecar, ledger, { policy: cleanPolicy }), []);
});
