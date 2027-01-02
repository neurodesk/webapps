import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readMapping, normalizeDob, matchPatientName, parseDelimited, toCsv, studyCsv, templateCsv, buildPlan, createLedger,
  buildPrivateNamingKeyCsv, detectCollisions, sanitizePath, CANONICAL_COLUMNS,
} from '../src/core/index.js';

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

test('CSV suffix infers datatype, row choices respect CSV and acquisition names keep only safe sequence tokens', () => {
  for (const [suffix, type] of Object.entries({ T1w: 'anat', T2w: 'anat', FLAIR: 'anat', dwi: 'dwi', bold: 'func', epi: 'fmap', xyz: 'other' })) {
    const map = readMapping('ur,sub,suffix,include\nUR7509,A,' + suffix + ',yes');
    const plan = buildPlan({ series: [{ ...first, suffix: '', description: 'Follow up Dr Jones t1_mprage_3D' }] }, map, {
      datasetName: 'Cohort', descriptionNames: true, overrides: { s1: { include: false, deface: 'none' } },
    });
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.datasetName, 'Cohort');
    assert.equal(plan.items[0].deface, 'none');
    assert.equal(plan.items[0].path, 'sub-A/' + type + '/sub-A_acq-t1mprage3D_' + suffix + '.nii.gz');
  }
  const hidden = buildPlan({ series: [{ ...first, description: 'Smith MRI headaches' }] }, null, { descriptionNames: true });
  assert.equal(hidden.items[0].acq, '');
  // A NIfTI without a sidecar is described by its file name, which no ledger entry covers.
  const named = buildPlan({ series: [{ ...first, description: 'JohnDoe_T1' }] }, null, { descriptionNames: true });
  assert.equal(named.items[0].acq, 'T1');
});

test('short numeric IDs and short name tokens do not block standard suffixes or automatic numbering', () => {
  const shortId = { ...first, patientId: '01', patientName: 'Air^Bob', suffix: 'FLAIR' };
  const plan = buildPlan({ series: [shortId] });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items[0].participant, '02');
  assert.equal(plan.items[0].path, 'sub-02/anat/sub-02_FLAIR.nii.gz');
  const singleDigit = { ...first, patientId: '1', patientName: 'Example^Pat', suffix: 'T1w' };
  assert.deepEqual(buildPlan({ series: [singleDigit] }).errors, []);
  assert.ok(buildPlan({ series: [shortId] }, readMapping('ur,sub\n01,Air')).errors.length);
  assert.ok(buildPlan({ series: [shortId] }, readMapping('ur,sub\n01,01')).errors.length);
});

test('missing series numbers sort after numbered series when assigning automatic runs', () => {
  const numbered = { ...first, id: 's1', seriesNumber: '2', seriesUid: '1.20.99' };
  const unnumbered = { ...first, id: 's2', seriesNumber: '', seriesUid: '1.20.01' };
  const plan = buildPlan({ series: [unnumbered, numbered] });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.items.find(i => i.id === 's1').run, '1');
  assert.equal(plan.items.find(i => i.id === 's2').run, '2');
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

test('source ID variants, StudyID, multivalued OtherPatientIDs and accession filenames are blocked at plan time', () => {
  const cases = [
    { series: { id: 's1', patientId: '00104822', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }, code: '104822' },
    { series: { id: 's1', patientId: 'UR7731904', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }, code: '7731904' },
    { series: { id: 's1', patientId: 'UR100', studyId: 'PAT3377', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }, code: 'PAT3377' },
    {
      series: { id: 's1', patientId: 'UR100', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' },
      seeds: [{ key: 'OtherPatientIDs', value: 'ALT1111\\ALT2222' }],
      code: 'ALT1111',
    },
  ];
  for (const { series, seeds = [], code } of cases) {
    const map = readMapping(parseDelimited(`source_id,participant\n${series.patientId},${code}\n`));
    const plan = buildPlan({ series: [series], ledgerSeeds: seeds }, map);
    assert.ok(plan.errors.some(e => /Source identifier in output target/.test(e)), `expected ${code} to be blocked`);
  }
  const accStudy = { series: [{ id: 's1', patientId: 'UR500', accessionNumber: 'ACC4567', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }] };
  const accMap = readMapping(parseDelimited('source_id,participant,filename\nUR500,R01,ACC4567\n'));
  const accPlan = buildPlan(accStudy, accMap);
  assert.ok(accPlan.errors.some(e => /Source identifier in output target/.test(e)));
  const nestedStudy = {
    series: [{ id: 's1', patientId: 'RES01', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
    ledgerSeeds: [{ key: 'PatientID', value: 'RES01' }, { key: 'OtherPatientIDs', value: 'OLD9999' }],
  };
  const nestedMap = readMapping(parseDelimited('source_id,participant\nRES01,OLD9999\n'));
  const nestedPlan = buildPlan(nestedStudy, nestedMap, { allowPatientIdAsCode: true });
  assert.ok(nestedPlan.errors.some(e => /Source identifier in output target/.test(e)));
});

test('auto-numbering avoids source folder collisions, CSV suffix updates datatype, and excluded unmapped series do not block stop mode', () => {
  const folderStudy = {
    series: [{ id: 's1', sourceFolder: 'sub-01', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
    ledgerSeeds: [{ key: 'Path', value: 'sub-01' }],
  };
  const folderPlan = buildPlan(folderStudy, null);
  assert.equal(folderPlan.errors.length, 0);
  assert.equal(folderPlan.items[0].participant, '02');

  const codeFolderStudy = {
    series: [{ id: 's1', patientId: 'STUDY01', sourceFolder: 'STUDY01', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
    ledgerSeeds: [{ key: 'PatientID', value: 'STUDY01' }, { key: 'Path', value: 'STUDY01' }],
  };
  const codeFolderMap = readMapping(parseDelimited('source_id,participant\nSTUDY01,STUDY01\n'));
  const codeFolderPlan = buildPlan(codeFolderStudy, codeFolderMap, { allowPatientIdAsCode: true });
  assert.equal(codeFolderPlan.errors.length, 0);

  const shortStudy = {
    series: [{ id: 's1', patientId: '1', suffix: 'FLAIR', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
    ledgerSeeds: [{ key: 'PatientID', value: '1' }, { key: 'StudyDescription', value: 'FLAIR' }],
  };
  const shortPlan = buildPlan(shortStudy, null);
  assert.equal(shortPlan.errors.length, 0);
  assert.equal(shortPlan.items[0].path, 'sub-02/anat/sub-02_FLAIR.nii.gz');

  const overrideMap = readMapping(parseDelimited('source_id,participant,suffix\nUR1,AA,dwi\n'));
  const overridePlan = buildPlan({
    series: [
      { id: 's1', patientId: 'UR1', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' },
      { id: 's2', patientId: 'UR2', suffix: 'dwi', datatype: 'dwi', defaultInclude: false, defaultDeface: 'none' },
    ],
  }, overrideMap, { unmapped: 'stop' });
  assert.equal(overridePlan.errors.length, 0);
  assert.equal(overridePlan.items[0].path, 'sub-AA/dwi/sub-AA_dwi.nii.gz');

  const bareNormMap = readMapping(parseDelimited('source_id,participant\n12345,R01\n'));
  const bareNormPlan = buildPlan({
    series: [{ id: 's1', patientId: '00012345', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
  }, bareNormMap);
  assert.equal(bareNormPlan.valid, false);
  assert.ok(bareNormPlan.errors.some(e => /UR number differs by leading zeros/.test(e)));

  const normMap = readMapping(parseDelimited('source_id,dob,participant\n12345,1980-05-06,R01\n'));
  const normPlan = buildPlan({
    series: [{ id: 's1', patientId: '00012345', patientBirthDate: '1980-05-06', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
  }, normMap);
  assert.equal(normPlan.items[0].normalizedMatch, true);
  assert.ok(normPlan.warnings.some(w => /normalization/i.test(w)));
});

test('indexed StudyID variants, array OtherPatientIDs, unmatched CSV source_id under code exemption, numeric JSON PatientID and SUB prefix collision are handled safely', async () => {
  const { indexStudy, filesToEntries, createLedger } = await import('../src/core/index.js');
  const { image } = await import('./fixtures.js');
  // Indexed NIfTI with StudyID 00104822 and array OtherPatientIDs ["ALT55555"] + numeric PatientID 123457.
  const indexed = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'),
    new File([JSON.stringify({
      Modality: 'MR',
      SeriesDescription: 'T1w',
      PatientID: 123457,
      StudyID: '00104822',
      OtherPatientIDs: ['ALT55555'],
    })], 'scan.json'),
  ]));
  const mapNumeric = readMapping(parseDelimited('source_id,participant,include\n123457,R01,yes\n'));
  const planNumeric = buildPlan(indexed, mapNumeric);
  assert.deepEqual(planNumeric.errors, []);
  assert.equal(planNumeric.items[0].participant, 'R01');

  for (const leak of ['104822', '55555']) {
    const leakMap = readMapping(parseDelimited(`source_id,participant,include\n123457,${leak},yes\n`));
    const leakPlan = buildPlan(indexed, leakMap);
    assert.ok(leakPlan.errors.some(e => /Source identifier in output target/.test(e)), `expected ${leak} to be blocked`);
  }

  // With app-supplied ledger and allowPatientIdAsCode: true, an unmatched CSV source_id stays blocked.
  const ledger = createLedger(indexed.ledgerSeeds);
  const unmatchedMap = readMapping(parseDelimited('source_id,participant,include\n123457,SECRET999,yes\nSECRET999,OTHER01,yes\n'));
  const unmatchedPlan = buildPlan(indexed, unmatchedMap, { allowPatientIdAsCode: true, ledger });
  assert.ok(unmatchedPlan.errors.some(e => /Source identifier in output target/.test(e)));

  // PatientID "SUB" must terminate cleanly instead of hanging automatic numbering.
  const subPlan = buildPlan({
    series: [{ id: 's1', patientId: 'SUB', suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
  }, null);
  assert.ok(subPlan.errors.some(e => /Automatic participant numbering is blocked/.test(e)));

  // Aliased ID keys, 5-digit folders, identifying filenames and derived numeric fragments under code exemption stay blocked.
  for (const field of ['NHSNumber', 'MRNNumber', 'ChartNumber']) {
    const aliasIndexed = await indexStudy(filesToEntries([
      new File([image()], 'scan.nii'),
      new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'UR900', [field]: 'ALT55555' })], 'scan.json'),
    ]));
    const aliasPlan = buildPlan(aliasIndexed, readMapping(parseDelimited('source_id,participant,include\nUR900,55555,yes\n')));
    assert.ok(aliasPlan.errors.some(e => /Source identifier in output target/.test(e)), `${field} variant 55555 must block`);
  }
  const folderEntry = Object.assign(new File([image()], 'T1w.nii'), { _webkitRelativePath: '12345/T1w.nii' });
  const folderIndexed = await indexStudy(filesToEntries([folderEntry]));
  const folderPlan = buildPlan(folderIndexed, readMapping(parseDelimited('source_folder,participant,suffix,include\n12345,12345,T1w,yes\n')));
  assert.ok(folderPlan.errors.some(e => /Source identifier in output target/.test(e)));
  const namedIndexed = await indexStudy(filesToEntries([new File([image()], 'AliceSmith_T1w.nii')]));
  const namedPlan = buildPlan(namedIndexed, readMapping(parseDelimited('series_description,participant,suffix,include\n*,AliceSmith,T1w,yes\n')));
  assert.ok(namedPlan.errors.some(e => /Source identifier in output target/.test(e)));
  // Primary PatientID ABC123456 with allowPatientIdAsCode only waives exact ABC123456, not derived fragment 123456.
  const exactIndexed = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'ABC123456' })], 'scan.json'),
  ]));
  const exactLedger = createLedger(exactIndexed.ledgerSeeds);
  const exactMap = readMapping(parseDelimited('source_id,participant,include,deface\nABC123456,123456,yes,default\n123456,OTHER,yes,default\n'));
  const exactPlan = buildPlan(exactIndexed, exactMap, { allowPatientIdAsCode: true, ledger: exactLedger });
  assert.ok(exactPlan.errors.some(e => /Source identifier in output target/.test(e)));

  // Numeric primary ID 123456 with allowPatientIdAsCode rejects wrapped participant PRE123456POST.
  const numIndexed = await indexStudy(filesToEntries([
    new File([image()], 'scan.nii'),
    new File([JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w', PatientID: '123456' })], 'scan.json'),
  ]));
  const numPlan = buildPlan(numIndexed, readMapping(parseDelimited('source_id,participant,include\n123456,PRE123456POST,yes\n')), {
    allowPatientIdAsCode: true,
    ledger: createLedger(numIndexed.ledgerSeeds),
  });
  assert.ok(numPlan.errors.some(e => /Source identifier in output target/.test(e)));

  // Embedded 5+ digit numeric fragments in filename (MRN123456_T1w.nii) and CSV source_folder (MRN123456) block 123456.
  const mrnFileIndexed = await indexStudy(filesToEntries([new File([image()], 'MRN123456_T1w.nii')]));
  const mrnFilePlan = buildPlan(mrnFileIndexed, readMapping(parseDelimited('series_description,participant,suffix,include\n*,123456,T1w,yes\n')));
  assert.ok(mrnFilePlan.errors.some(e => /Source identifier in output target/.test(e)));
  const mrnFolderEntry = Object.assign(new File([image()], 'T1w.nii'), { _webkitRelativePath: 'MRN123456/T1w.nii' });
  const mrnFolderIndexed = await indexStudy(filesToEntries([mrnFolderEntry]));
  const mrnFolderPlan = buildPlan(mrnFolderIndexed, readMapping(parseDelimited('source_folder,participant,suffix,include\nMRN123456,123456,T1w,yes\n')));
  assert.ok(mrnFolderPlan.errors.some(e => /Source identifier in output target/.test(e)));

  // Generic folders (anat, study, MRI) never block planning or default dataset names.
  for (const rel of ['sub-01/anat/sub-01_T1w.nii', 'study/T1w.nii', 'MRI/T1w.nii']) {
    const genericFile = Object.assign(new File([image()], rel.split('/').at(-1)), { _webkitRelativePath: rel });
    const genericIndexed = await indexStudy(filesToEntries([genericFile]));
    const genericPlan = buildPlan(genericIndexed, null, { overrides: { s1: { include: true, deface: 'default' } } });
    assert.deepEqual(genericPlan.errors, [], `generic path ${rel} should not block planning`);
  }

  // Multi-session BIDS without UIDs and identical SeriesDescription round-trips cleanly through studyCsv.
  const entryOf = (path, content) => ({
    path, name: path.split('/').at(-1), size: content.byteLength ?? content.length,
    file: async () => new File([content], path.split('/').at(-1)),
  });
  const count = 32 * 32 * 32;
  const vol = new Uint8Array(352 + count);
  const v = new DataView(vol.buffer);
  v.setInt32(0, 348, true);
  for (const [i, n] of [3, 32, 32, 32].entries()) v.setInt16(40 + 2 * i, n, true);
  v.setInt16(70, 2, true);
  v.setInt16(72, 8, true);
  v.setFloat32(108, 352, true);
  vol.set([110, 43, 49, 0], 344);
  vol.fill(25, 352);
  const sesStudy = await indexStudy([
    entryOf('sub-01/ses-01/anat/sub-01_ses-01_T1w.nii', vol),
    entryOf('sub-01/ses-01/anat/sub-01_ses-01_T1w.json', JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w' })),
    entryOf('sub-01/ses-02/anat/sub-01_ses-02_T1w.nii', vol),
    entryOf('sub-01/ses-02/anat/sub-01_ses-02_T1w.json', JSON.stringify({ Modality: 'MR', SeriesDescription: 'T1w' })),
  ]);
  const sesPlan = buildPlan(sesStudy);
  assert.deepEqual(sesPlan.errors, []);
  const exportedCsv = studyCsv(sesStudy, sesPlan);
  const reimported = readMapping(parseDelimited(exportedCsv));
  const roundTripped = buildPlan(sesStudy, reimported);
  assert.deepEqual(roundTripped.errors, []);
  assert.equal(roundTripped.items.every(item => item.errors.length === 0), true);
  assert.equal(new Set(roundTripped.items.map(item => item.path)).size, 2);

  // Per-session Include and Defacing overrides on identical-description BIDS sessions round-trip without conflict.
  const overriddenPlan = buildPlan(sesStudy, null, {
    overrides: { [sesStudy.series[1].id]: { include: false, deface: 'mindgrab' } },
  });
  assert.deepEqual(overriddenPlan.errors, []);
  const overriddenReimported = readMapping(parseDelimited(studyCsv(sesStudy, overriddenPlan)));
  const overriddenRoundTrip = buildPlan(sesStudy, overriddenReimported);
  assert.deepEqual(overriddenRoundTrip.errors, []);
  assert.equal(overriddenRoundTrip.items.every(item => item.errors.length === 0), true);
  assert.equal(overriddenRoundTrip.items[0].include, true);
  assert.equal(overriddenRoundTrip.items[1].include, false);
  assert.equal(overriddenRoundTrip.items[1].deface, 'mindgrab');

  // Overlapping non-identical selectors (T1w vs t1w, missing vs populated SeriesNumber, T2* glob, shared ID across issuers) round-trip cleanly.
  for (const [j1, j2] of [
    [{ Modality: 'MR', SeriesDescription: 'T1w' }, { Modality: 'MR', SeriesDescription: 't1w' }],
    [{ Modality: 'MR', SeriesDescription: 'T1w' }, { Modality: 'MR', SeriesDescription: 'T1w', SeriesNumber: 2 }],
    [{ Modality: 'MR', SeriesDescription: 'T2* GRE' }, { Modality: 'MR', SeriesDescription: 'T2star GRE' }],
    [
      { Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'X100', IssuerOfPatientID: 'IssuerA', PatientName: 'Alpha^Alice' },
      { Modality: 'MR', SeriesDescription: 'T1w', PatientID: 'X100', IssuerOfPatientID: 'IssuerB', PatientName: 'Beta^Bob' },
    ],
  ]) {
    const overlapStudy = await indexStudy([
      entryOf('sub-01/ses-01/anat/sub-01_ses-01_T1w.nii', vol),
      entryOf('sub-01/ses-01/anat/sub-01_ses-01_T1w.json', JSON.stringify(j1)),
      entryOf('sub-01/ses-02/anat/sub-01_ses-02_T1w.nii', vol),
      entryOf('sub-01/ses-02/anat/sub-01_ses-02_T1w.json', JSON.stringify(j2)),
    ]);
    const ovPlan = buildPlan(overlapStudy, null, {
      overrides: { [overlapStudy.series[1].id]: { include: false, deface: 'mindgrab' } },
    });
    const ovRoundTrip = buildPlan(overlapStudy, readMapping(parseDelimited(studyCsv(overlapStudy, ovPlan))));
    assert.deepEqual(ovRoundTrip.errors, [], JSON.stringify([j1, j2]));
    assert.equal(ovRoundTrip.items.every(item => item.errors.length === 0), true, JSON.stringify([j1, j2]));
    assert.equal(ovRoundTrip.items[0].include, true);
    assert.equal(ovRoundTrip.items[1].include, false);
    assert.equal(ovRoundTrip.items[1].deface, 'mindgrab');
  }

  // Auto-numbering skips 01 for zero-padded PatientIDs 001 and 000001 without rejecting its own choice.
  for (const pid of ['001', '000001']) {
    const paddedAuto = buildPlan({
      series: [{ id: 's1', patientId: pid, suffix: 'T1w', datatype: 'anat', defaultInclude: true, defaultDeface: 'default' }],
      ledgerSeeds: [{ key: 'PatientID', value: pid }],
    });
    assert.deepEqual(paddedAuto.errors, [], pid);
    assert.equal(paddedAuto.items[0].errors.length, 0, pid);
    assert.equal(paddedAuto.items[0].participant, '02', pid);
  }
});

test('name matching handles DICOM PN formats, middle names, punctuation, diacritics, and DOB-corroborated variations while rejecting twins', () => {
  // Month-name DOBs work alongside numeric dates, while invalid calendar dates are rejected.
  for (const dob of ['06-May-1980', '6 May 1980', '06/May/1980', 'May 6, 1980', 'May. 6, 1980', '1980-May-06', '1980/May/06']) {
    assert.equal(normalizeDob(dob).iso, '1980-05-06', dob);
  }
  assert.equal(normalizeDob('31-Feb-1980').iso, null);

  // Level 1 & Level 2 normalized matches work without requiring DOB or UR.
  for (const [csvName, dicomName] of [
    ['Joan Smith', 'Smith^Joan^Marie'],
    ['Joan Smith', 'Smith^Joan^Marie^Dr^Jr'],
    ['Dr Joan Smith Jr', 'Smith^Joan^Marie'],
    ['Joan M Smith', 'Smith^Joan^Marie'],
    ['Joan Marie Smith', 'Smith^Joan^M'],
    ['Rene Muller', 'Müller^René'],
    ['John OBrien', "O'Brien^John"],
    ['John O Brien', "O'Brien^John"],
    ['Mary Smith Jones', 'Smith-Jones^Mary'],
    ['Mary Smith', 'Smith-Jones^Mary'],
    ['John William Smith', 'Smith^John'],
  ]) {
    assert.equal(matchPatientName(csvName, dicomName, { dobMatched: false }), 'normalized', `${csvName} vs ${dicomName}`);
  }

  // Level 3 fuzzy variations require DOB corroboration and reject without DOB.
  for (const [csvName, dicomName] of [
    ['J Smith', 'Smith^John^William'],
    ['Rob Smith', 'Smith^Robert^Alan'],
    ['Jonathon Smith', 'Smith^Jonathan^Lee'],
    ['Micheal Brown', 'Brown^Michael'],
    ['John Smyth', 'Smith^John'],
    ['John David Smith', 'Smith^John^William'],
    ['Christina Lee', 'Lee^Kristina'],
  ]) {
    assert.equal(matchPatientName(csvName, dicomName, { dobMatched: false }), null, `${csvName} must not match without DOB`);
    assert.equal(matchPatientName(csvName, dicomName, { dobMatched: true }), 'fuzzy', `${csvName} should fuzzy-match with DOB`);
  }

  // Twins and distinct people are rejected even when DOB matches.
  for (const [csvName, dicomName] of [
    ['Jones^Jim', 'Smith^Joan'],
    ['Other', 'Smith^Joan'],
    ['Smith^Bob', 'Smith^Joan'],
    ['Smith^John', 'Smith^Joan'],
    ['Smith^Mary', 'Smith^Mark'],
    ['J S', 'Smith^John'],
  ]) {
    assert.equal(matchPatientName(csvName, dicomName, { dobMatched: true }), null, `${csvName} must reject ${dicomName}`);
  }

  // Collaborator scenario: SN^FN^Middle in DICOM vs FN SN + DOB in CSV without UR match.
  const midSeries = {
    ...first,
    id: 's1',
    patientId: '',
    patientName: 'Quillfeather^Zenobia^Marie',
    patientBirthDate: '1963-09-17',
  };
  const collabCsv = readMapping(header + 'Zenobia Quillfeather,17-Sep-1963,,RES-101\n');
  const collabPlan = buildPlan({ series: [midSeries] }, collabCsv);
  assert.deepEqual(collabPlan.errors, []);
  assert.equal(collabPlan.items[0].participant, 'RES101');
  assert.equal(collabPlan.items[0].normalizedMatch, true);
  assert.match(collabPlan.warnings.join(' '), /normalization/);

  // DOB-corroborated spelling variation seeds both CSV and DICOM tokens into the ledger and blocks leaked targets.
  const typoSeries = { ...first, id: 's1', patientId: '', patientName: 'Smith^John^William', patientBirthDate: '1980-05-06' };
  const typoLedger = createLedger();
  const typoPlan = buildPlan({ series: [typoSeries] }, readMapping(header + 'John Smyth,06-May-1980,,R01\n'), { ledger: typoLedger });
  assert.deepEqual(typoPlan.errors, []);
  assert.equal(typoPlan.items[0].normalizedMatch, true);
  assert.ok(typoLedger.contains('William'));
  assert.ok(typoLedger.contains('Smyth'));
  assert.ok(buildPlan({ series: [midSeries] }, readMapping(header + 'Zenobia Quillfeather,17-Sep-1963,,Marie\n')).errors.length > 0);
  assert.ok(buildPlan({ series: [typoSeries] }, readMapping(header + 'John Smyth,06-May-1980,,Smyth\n')).errors.length > 0);

  // Tier precedence: exact/normalized match on one twin wins cleanly over fuzzy match on another twin.
  const twinStudy = {
    series: [
      { ...first, id: 's1', participantId: 'p1', patientId: '', patientName: 'Smith^Joan', patientBirthDate: '1980-05-06' },
      { ...first, id: 's2', participantId: 'p2', patientId: '', patientName: 'Smith^Joanna', patientBirthDate: '1980-05-06', seriesUid: '1.20.32' },
    ],
  };
  const twinPlan = buildPlan(twinStudy, readMapping('source_name,source_dob,participant\nJoan Smith,1980-05-06,R01\n'), { unmapped: 'skip' });
  assert.deepEqual(twinPlan.errors, []);
  assert.equal(twinPlan.items[0].participant, 'R01');
  assert.equal(twinPlan.items[1].include, false);

  // Truly ambiguous fuzzy match across two twins with same DOB blocks with ambiguity error.
  const ambigTwins = {
    series: [
      { ...first, id: 's1', participantId: 'p1', patientId: '', patientName: 'Smith^Jane', patientBirthDate: '1980-05-06' },
      { ...first, id: 's2', participantId: 'p2', patientId: '', patientName: 'Smith^Joan', patientBirthDate: '1980-05-06', seriesUid: '1.20.32' },
    ],
  };
  const ambigPlan = buildPlan(ambigTwins, readMapping('source_name,source_dob,participant\nJ Smith,1980-05-06,R01\n'));
  assert.match(ambigPlan.errors.join(' '), /Ambiguous/);

  // Diacritic, hyphenated and apostrophe names seed ASCII/stripped/component tokens into both ledger and forbidden targets.
  for (const [dicomName, leakedCode] of [
    ['Müller^René', 'Muller'],
    ['Müller^René', 'Rene'],
    ['Smith-Jones^Mary', 'Jones'],
    ["O'Brien^John", 'OBrien'],
    ["O'Brien^John", 'Brien'],
  ]) {
    const l = createLedger([['PatientName', dicomName]]);
    assert.equal(l.contains(leakedCode), true, `${dicomName} ledger should contain ${leakedCode}`);
    const leakPlan = buildPlan(
      { series: [{ ...first, id: 's1', patientId: 'UR900', patientName: dicomName }] },
      readMapping(`source_id,participant\nUR900,${leakedCode}\n`),
    );
    assert.ok(leakPlan.errors.some(e => /Source identifier in output target/.test(e)), `${dicomName} should block ${leakedCode}`);
  }
  // Hyphenated coded names containing digits (e.g. VS-SEG-001, sub-001) stay intact and do not block sub-01 auto-numbering.
  for (const codedName of ['VS-SEG-001', 'sub-001']) {
    const codedPlan = buildPlan({ series: [{ ...first, id: 's1', patientId: '', patientName: codedName }] });
    assert.deepEqual(codedPlan.errors, [], codedName);
    assert.equal(codedPlan.items[0].participant, '01', codedName);
  }

  // CSV rules cannot force unsupported modalities into export or MRI defacing onto CT/PET/NM series.
  const xaSeries = {
    ...first, id: 's1', modality: 'XA', suffix: '', datatype: 'other',
    isUnsupportedModality: true, displayModality: 'XA', defaultInclude: false, defaultDeface: 'none',
    holdReason: 'Unsupported modality (XA; NIfTI supports MR, CT, PET, NM)',
  };
  const xaForced = buildPlan({ series: [xaSeries] }, readMapping('ur,sub,include,suffix\nUR7509,R01,yes,xa\n'));
  assert.ok(xaForced.errors.some(e => /Unsupported modality/.test(e)));
  assert.ok(!xaForced.errors.some(e => /Select a suffix/.test(e)));

  const ctSeries = {
    ...first, id: 's1', modality: 'CT', suffix: 'CT', datatype: 'anat',
    isAnatomical3D: true, defaultInclude: true, defaultDeface: 'none',
  };
  const ctDefaceForced = buildPlan({ series: [ctSeries] }, readMapping('ur,sub,deface\nUR7509,R01,allineate\n'));
  assert.ok(ctDefaceForced.errors.some(e => /Defacing supports MRI only/.test(e)));
});
