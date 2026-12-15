import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readMapping, normalizeDob, parseDelimited, toCsv, studyCsv, templateCsv, buildPlan, createLedger,
  buildPrivateNamingKeyCsv, detectCollisions, sanitizePath, CANONICAL_COLUMNS,
} from '../src/index.js';

const first = {
  participantId: 'p1', patientId: 'UR7509', patientName: 'Smith^Joan', patientBirthDate: '1980-05-06',
  seriesNumber: 1, studyUid: '1.20.30', seriesUid: '1.20.31', description: 'MPRAGE',
  sourceFolder: 'folder', defaultInclude: true, defaultDeface: 'default', suffix: 'T1w', datatype: 'anat',
};
const study = { series: [first] };
const header = 'patient name, DOB, UR number, research ID\n';

test('CSV guards formulas reversibly, preserves quotes, multiline and literal apostrophes', () => {
  const row = ['=1', ' +cmd', '@x', '\tstring', '\rstring', '-4', "'@x", "''hi", 'foo,\n"bar"', 'á'];
  const csv = toCsv(row.map((_, i) => 'c' + i), [row]);
  assert.ok(csv.includes("'=1"));
  assert.deepEqual(parseDelimited('\uFEFF# metadata\r\n\n' + csv).rows, [row]);
  for (const delimiter of [',', ';', '|', '\t']) {
    assert.equal(parseDelimited('a' + delimiter + '"b,c"').delimiter, delimiter);
  }
  const fallback = parseDelimited(new Uint8Array([97, 44, 98, 10, 233, 44, 99]));
  assert.equal(fallback.encoding, 'windows-1252');
  assert.equal(fallback.rows[0][0], 'é');
  assert.equal(fallback.warnings.length, 1);
  assert.throws(() => parseDelimited('a,b\n"open'));
});

test('ambiguous DOB prefers day first, validates calendar dates and includes both display orders', () => {
  const dob = normalizeDob('05/06/1980');
  assert.deepEqual(dob.candidates, ['1980-06-05', '1980-05-06']);
  assert.equal(dob.iso, '1980-06-05');
  for (const variant of ['19800605', '1980-06-05', '05/06/1980', '05-06-1980', '06/05/1980']) {
    assert.ok(dob.displayVariants.includes(variant));
  }
  assert.equal(normalizeDob('12/31/1999').iso, '1999-12-31');
  assert.equal(normalizeDob('31-12-1999').iso, '1999-12-31');
  assert.equal(normalizeDob('29/02/2001').iso, null);
});

test('clinical cross-verification, normalization and private naming key', () => {
  const mapping = readMapping(header + 'Joan Smith,05/06/1980,UR7509,R009');
  assert.equal(mapping.format, 'clinical');
  const ledger = createLedger();
  const plan = buildPlan(study, mapping, { ledger });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items[0].path, 'sub-R009/anat/sub-R009_T1w.nii.gz');
  assert.equal(plan.warnings.length, 2);
  assert.match(plan.warnings.join(' '), /DOB day and month order is ambiguous/);
  for (const variant of ['19800605', '19800506', '1980-06-05', '06/05/1980', '05-06-1980', 'Smith', 'UR7509']) {
    assert.ok(ledger.contains(variant), variant);
  }
  const key = parseDelimited(buildPrivateNamingKeyCsv(plan));
  assert.equal(key.header.join(','), 'patient_name,dob,ur_number,research_id,session,output_path');
  assert.equal(key.rows[0][2], 'UR7509');
  const csv = studyCsv(study, plan);
  assert.deepEqual(parseDelimited(csv).header, CANONICAL_COLUMNS);
  assert.equal(readMapping(csv).format, 'canonical');
  assert.equal(readMapping(templateCsv()).rows.length, 2);
  for (const row of ['Smith^Joan,1980-02-02,UR7509,R01', 'Jones^Jim,1980-05-06,UR7509,R01']) {
    const bad = buildPlan(study, readMapping(header + row));
    assert.match(bad.items[0].errors.join(' '), /Identity mismatch/);
  }
});

test('reject ambiguous or malformed selectors, flags, column aliases and unsafe targets', () => {
  for (const csv of ['id,participant', 'Name,DOB', 'PatientID,MRN', 'Unknown', 'ur,subject\n,R1',
    'ur,include\nU,maybe', 'ur,deface\nU,backup', 'ur,dob\nU,20010229']) assert.throws(() => readMapping(csv), csv);
  for (const target of ['sub-A/B', 'A%20B', 'Joan', 'XUR7509', '19800506', 'ses-invalid']) {
    assert.ok(buildPlan(study, readMapping('ur,sub\nUR7509,' + target)).errors.length, target);
  }
  const raw = readMapping('ur,sub\nUR7509,UR7509');
  assert.deepEqual(buildPlan(study, raw, { allowPatientIdAsCode: true }).errors, []);
  for (const file of ['CON', 'A.nii.gz', '../scan', 'file.json', 'COM1', 'x'.repeat(129)]) {
    assert.ok(buildPlan(study, readMapping('ur,sub,filename\nUR7509,R01,' + file)).errors.length, file);
  }
  assert.throws(() => sanitizePath('subject/../folder'));
  assert.equal(detectCollisions(['Café.json', 'CAFE\u0301.json', 'PARTICIPANTS.tsv']).length, 2);
});

test('specificity, conflicts, sessions, collisions, and unmapped behavior', () => {
  const csv = 'ur,sub,study_uid,series_description,acq\nUR7509,R01,,,base\nUR7509,,1.20.30,,study\nUR7509,,,M*GE,series';
  const plan = buildPlan(study, readMapping(csv), { layout: 'flat' });
  assert.equal(plan.items[0].path, 'sub-R01_acq-series_T1w.nii.gz');
  assert.ok(buildPlan(study, readMapping(csv + '\nUR7509,,,M*,other')).errors.length);
  const second = { ...first, participantId: 'p2', patientId: 'UR7510' };
  const pair = { series: [first, second] };
  const map = readMapping('ur,sub\nUR7509,A');
  assert.ok(buildPlan(pair, map).errors.length);
  assert.equal(buildPlan(pair, map, { unmapped: 'skip' }).items[1].include, false);
  assert.deepEqual(buildPlan(pair).items.map(i => i.participant), ['01', '02']);
  assert.ok(buildPlan(pair, readMapping('ur,sub\nUR7509,A\nUR7510,A')).errors.length);
  assert.deepEqual(buildPlan(pair, readMapping('ur,sub,ses\nUR7509,A,x\nUR7510,A,y')).errors, []);
  assert.ok(buildPlan(pair, readMapping('source_name,participant\nJoan Smith,X')).errors.length);
});

test('automatic runs are stable across input order and explicit collisions still block', () => {
  const earlier = { ...first, seriesNumber: '2' };
  const later = { ...first, seriesNumber: '10', seriesUid: '1.20.32' };
  for (const series of [[earlier, later], [later, earlier]]) {
    const plan = buildPlan({ series });
    assert.deepEqual(plan.errors, []);
    for (const item of plan.items) {
      const run = item.series.seriesNumber === '2' ? '1' : '2';
      assert.equal(item.run, run);
      assert.equal(item.path, 'sub-01/anat/sub-01_run-' + run + '_T1w.nii.gz');
    }
    for (const [field, value] of [['run', '1'], ['filename', 'chosen']]) {
      const map = readMapping('ur,sub,' + field + '\nUR7509,A,' + value);
      assert.ok(buildPlan({ series }, map).collisions.length);
    }
  }
});

test('spreadsheet UR normalization is unique, cross-checked and never an empty match', () => {
  const s = { ...first, patientId: '00104822' };
  const mapping = readMapping(header + 'Smith^Joan,1980-05-06,104822,RES-002');
  const plan = buildPlan({ series: [s] }, mapping);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items[0].participant, 'RES002');
  assert.match(plan.warnings.join(' '), /normalization/);
  const pair = [s, { ...s, patientId: '0104822', participantId: 'p2' }];
  assert.match(buildPlan({ series: pair }, mapping).errors.join(' '), /Ambiguous/);
  for (const bad of [{ patientName: 'Other' }, { patientBirthDate: '1980-05-07' }]) {
    assert.match(buildPlan({ series: [{ ...s, ...bad }] }, mapping).errors.join(' '), /mismatch/);
  }
  assert.equal(buildPlan({ series: [{ ...s, patientId: '000' }] }, readMapping('ur,sub\n0,A')).valid, false);
  const bare = buildPlan({ series: [s] }, readMapping('ur,sub\n104822,A'));
  assert.equal(bare.valid, false);
  assert.match(bare.errors.join(' '), /CSV row 2: UR number differs by leading zeros/);
  assert.equal(buildPlan({ series: [s] }, readMapping('ur,sub\n' + s.patientId + ',A')).valid, true);
});

test('a day above 12 settles the DOB order for the column, and mixed orders are refused', () => {
  const dayFirst = readMapping(header + 'Joan Smith,06/05/1980,UR7509,R009\nA B,25/12/1970,UR1,R010');
  assert.deepEqual(dayFirst.rows.map(row => row.source_dob), ['1980-05-06', '1970-12-25']);
  assert.deepEqual(dayFirst.warnings, []);
  assert.deepEqual(buildPlan(study, dayFirst, { unmapped: 'skip' }).errors, []);
  const monthFirst = readMapping(header + 'Joan Smith,06/05/1980,UR7509,R009\nA B,12/25/1970,UR1,R010');
  assert.equal(monthFirst.rows[0].source_dob, '1980-06-05');
  assert.match(buildPlan(study, monthFirst, { unmapped: 'skip' }).errors.join(' '), /Identity mismatch/);
  assert.throws(() => readMapping(header + 'A,25/12/1970,UR1,R1\nB,12/25/1970,UR2,R2'), /mixes day\/month and month\/day/);
  assert.deepEqual(readMapping(header + 'A,05/05/1980,UR1,R1\nB,1980-06-07,UR2,R2').warnings, []);
});

test('CSV suffix infers datatype, row choices respect CSV and acquisition names omit identifiers', () => {
  for (const [suffix, type] of Object.entries({ T1w: 'anat', T2w: 'anat', FLAIR: 'anat', dwi: 'dwi', bold: 'func', epi: 'fmap', xyz: 'other' })) {
    const map = readMapping('ur,sub,suffix,include\nUR7509,A,' + suffix + ',yes');
    const plan = buildPlan({ series: [{ ...first, suffix: '', description: 'MPRAGE Smith_Followup 1mm' }] }, map, {
      datasetName: 'Cohort', descriptionNames: true, overrides: { s1: { include: false, deface: 'none' } },
    });
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.datasetName, 'Cohort');
    assert.equal(plan.items[0].deface, 'none');
    assert.equal(plan.items[0].path, 'sub-A/' + type + '/sub-A_acq-MPRAGE1mm_' + suffix + '.nii.gz');
  }
  const hidden = buildPlan({ series: [{ ...first, description: 'Smith MRI' }] }, null, { descriptionNames: true });
  assert.equal(hidden.items[0].acq, '');
  // A NIfTI without a sidecar is described by its file name, which no ledger entry covers.
  const named = buildPlan({ series: [{ ...first, description: 'JohnDoe_T1' }] }, null, { descriptionNames: true });
  assert.equal(named.items[0].acq, 'T1');
});

test('an exact UR takes precedence even when a normalized candidate has another identity', () => {
  const series = [{ ...first, patientId: '1234' }, { ...first, participantId: 'p2', patientId: '001234', patientName: 'Other' }];
  const map = readMapping(header + 'Joan Smith,1980-05-06,1234,R01');
  const plan = buildPlan({ series }, map, { unmapped: 'skip' });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.items.map(item => item.include), [true, false]);
});

test('CSV errors identify their rows and undefaced head scans need explicit consent', () => {
  const map = readMapping('ur,sub,deface\nUR7509,R01,none');
  for (const extra of [{ sliceCount: 20 }, { isAnatomical3D: true }]) {
    const indexed = { series: [{ ...first, ...extra }] };
    assert.match(buildPlan(indexed, map).errors.join(' '), /CSV row 2 sets deface=none/);
    assert.deepEqual(buildPlan(indexed, map, { allowUndefaced: true }).errors, []);
  }
  const conflict = buildPlan(study, readMapping('ur,sub\nUR7509,R01\nUR7509,R02'));
  assert.match(conflict.errors.join(' '), /CSV row 2, CSV row 3: Conflicting/);
  const mismatch = buildPlan(study, readMapping(header + 'Other,1980-05-06,UR7509,R01'));
  assert.match(mismatch.errors.join(' '), /CSV row 2: Identity mismatch/);
  assert.match(mismatch.errors.join(' '), /Participants without a CSV row/);
});

test('excluded conflicting series are held with warnings without blocking clean included series', () => {
  const clean = { ...first, participantId: 'p2', patientId: 'UR8888', patientName: 'Clean^Pat', patientBirthDate: '1985-01-01', seriesUid: '1.20.99' };
  const conflicted = { ...first, defaultInclude: false, errors: ['Contradictory participant identity: patientSex'] };
  const plan = buildPlan({ series: [conflicted, clean], fatalErrors: [], errors: ['Contradictory participant identity: patientSex'] });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items[0].include, false);
  assert.deepEqual(plan.items[0].errors, ['Contradictory participant identity: patientSex']);
  assert.equal(plan.items[1].include, true);
  assert.match(plan.warnings.join(' '), /1 conflicting or unsafe series held and left out/);
});
