import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import {
  buildConceptLookup,
  loadOmopFiles,
  normalizeCell,
  parseDelimited,
  sniffDelimiter,
} from '../src/loader.js';
import { evaluateOmopDqd } from '../src/dqd.js';
import { runOmopSketch } from '../src/sketch.js';
import { inspectOmopDataset } from '../src/inspector.js';
import { runDisclosureAudit } from '../src/disclosure.js';
import { runSccsAnalysis } from '../src/sccs.js';
import { buildOmopCohort } from '../src/cohort.js';
import { runLabHarmonizer } from '../src/lab-harmonizer.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { scanSourceSchema } from '../src/source-scan.js';
import { serveOmopAnalysis } from '../src/worker.js';

function makeFile(name, bytesOrText) {
  const bytes = typeof bytesOrText === 'string' ? strToU8(bytesOrText) : bytesOrText;
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeZipFile(name, entries) {
  const payload = {};
  for (const [k, v] of Object.entries(entries)) {
    payload[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  const zipped = zipSync(payload);
  return makeFile(name, zipped);
}

function encodeUtf16(text, { endian = 'le', bom = true } = {}) {
  const out = new Uint8Array((bom ? 2 : 0) + text.length * 2);
  let offset = 0;
  if (bom) {
    out[0] = endian === 'le' ? 0xff : 0xfe;
    out[1] = endian === 'le' ? 0xfe : 0xff;
    offset = 2;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (endian === 'le') {
      out[offset + i * 2] = code & 0xff;
      out[offset + i * 2 + 1] = code >>> 8;
    } else {
      out[offset + i * 2] = code >>> 8;
      out[offset + i * 2 + 1] = code & 0xff;
    }
  }
  return out;
}

function makeCoreCdmCsvs({ sep = ',', dateFn = d => d } = {}) {
  const row = (...cols) => cols.join(sep);
  const persons = [
    row('person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'),
  ];
  const obs = [
    row('observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'),
  ];
  const drugs = [
    row('drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date', 'drug_type_concept_id'),
  ];
  const conds = [
    row('condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date', 'condition_end_date', 'condition_type_concept_id'),
  ];
  for (let i = 1; i <= 12; i += 1) {
    persons.push(row(i, i % 2 === 0 ? 8532 : 8507, i <= 2 ? 1925 : 1965 + (i % 10), 8527, 38003564));
    obs.push(row(i, i, dateFn('2019-01-15'), dateFn('2021-12-20'), 44814724));
    const dEnd = i === 1 ? '2020-02-10' : '2020-04-20';
    drugs.push(row(i, i, 1118084, dateFn('2020-03-15'), dateFn(dEnd), 38000177));
    if (i <= 8) {
      const cDate = i <= 6 ? '2020-03-25' : '2021-06-18';
      conds.push(row(i, i, 192671, dateFn(cDate), dateFn(cDate), 32020));
    }
  }
  const concepts = [
    row('concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'valid_start_date', 'valid_end_date'),
    row(1118084, 'celecoxib', 'Drug', 'RxNorm', 'Ingredient', 'S', '140587', dateFn('1970-01-01'), dateFn('2099-12-31')),
    row(192671, 'Gastrointestinal hemorrhage', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '74474003', dateFn('1970-01-01'), dateFn('2099-12-31')),
  ];
  return {
    'person.csv': `${persons.join('\n')}\n`,
    'observation_period.csv': `${obs.join('\n')}\n`,
    'drug_exposure.csv': `${drugs.join('\n')}\n`,
    'condition_occurrence.csv': `${conds.join('\n')}\n`,
    'concept.csv': `${concepts.join('\n')}\n`,
  };
}

test('sharded parts append cleanly, identical duplicates are skipped without doubling, and key conflicts warn instead of merging', async () => {
  const part1 = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id',
    '1,1,192671,2020-03-15,32020',
    '2,2,192671,2020-03-16,32020',
  ].join('\n');
  const part2 = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id',
    '3,3,192671,2020-03-17,32020',
    '4,4,192671,2020-03-18,32020',
  ].join('\n');
  const part3Reordered = [
    'person_id,condition_occurrence_id,condition_start_date,condition_concept_id,condition_type_concept_id',
    '5,5,2020-03-19,192671,32020',
  ].join('\n');
  const personCsv = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    '1,8532,1970,8527,38003564',
    '2,8507,1971,8527,38003564',
    '3,8532,1972,8527,38003564',
    '4,8507,1973,8527,38003564',
    '5,8532,1974,8527,38003564',
  ].join('\n');

  const shardedZip = makeZipFile('sharded_cdm.zip', {
    'person.csv': personCsv,
    'part1/condition_occurrence.csv': part1,
    'part2/condition_occurrence.csv': part2,
    'part3/condition_occurrence.csv': part3Reordered,
  });

  const bundle = await loadOmopFiles([shardedZip]);
  assert.equal(bundle.tables.condition_occurrence.rows.length, 5);
  assert.equal(bundle.tables.condition_occurrence.rows[4][0], '5');
  assert.equal(bundle.tables.condition_occurrence.rows[4][1], '5');
  assert.equal(bundle.tables.condition_occurrence.rows[4][2], '192671');
  assert.ok(bundle.warnings.some(w => /Duplicate table "condition_occurrence".*appended/i.test(w)));

  const inspected = inspectOmopDataset(bundle, { minCellCount: 0 });
  const condRow = inspected.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(condRow[2], '5');

  // Keyed table selected twice with identical rows skips duplicate rows instead of doubling counts
  const sameKeyed = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('PERSON.csv', personCsv),
  ]);
  assert.equal(sameKeyed.tables.person.rows.length, 5);
  assert.ok(sameKeyed.warnings.some(w => /Duplicate table "person".*skipped 5 identical duplicate row/i.test(w)));

  // Keyed table with partial overlap appends only new rows and reports skipped duplicates
  const partialOverlap = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n2,8507,1971\n'),
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n2,8507,1971\n3,8532,1972\n'),
  ]);
  assert.equal(partialOverlap.tables.person.rows.length, 3);
  assert.ok(partialOverlap.warnings.some(w => /appended 1 new row.*skipped 1 identical duplicate row/i.test(w)));

  // Keyed table with same primary key and different row values warns clearly instead of merging two datasets
  const conflicting = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n2,8507,1971\n'),
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8507,1988\n'),
  ]);
  assert.equal(conflicting.tables.person.rows.length, 1);
  assert.ok(conflicting.warnings.some(w => /Duplicate table "person".*conflicting "person_id" key.*two different datasets/i.test(w)));

  // Unkeyed table selected twice with identical content skips the duplicate file
  const cohortCsv = 'cohort_definition_id,subject_id,cohort_start_date,cohort_end_date\n1,1,2020-01-01,2020-06-01\n1,2,2020-02-01,2020-07-01\n';
  const sameUnkeyed = await loadOmopFiles([
    makeFile('cohort.csv', cohortCsv),
    makeFile('COHORT.csv', cohortCsv),
  ]);
  assert.equal(sameUnkeyed.tables.cohort.rows.length, 2);
  assert.ok(sameUnkeyed.warnings.some(w => /Duplicate table "cohort".*skipped identical duplicate file/i.test(w)));

  // Unkeyed table with distinct shards appends cleanly
  const cohortPart2 = 'cohort_definition_id,subject_id,cohort_start_date,cohort_end_date\n1,3,2020-03-01,2020-08-01\n';
  const splitUnkeyed = await loadOmopFiles([
    makeZipFile('split_cohort.zip', {
      'part1/cohort.csv': cohortCsv,
      'part2/cohort.csv': cohortPart2,
    }),
  ]);
  assert.equal(splitUnkeyed.tables.cohort.rows.length, 3);
  assert.ok(splitUnkeyed.warnings.some(w => /Duplicate table "cohort".*appended/i.test(w)));

  // Different column schemas across two loose files replace and warn explicitly
  const mismatch = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n'),
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth,race_concept_id\n2,8507,1980,8527\n'),
  ]);
  assert.equal(mismatch.tables.person.rows.length, 1);
  assert.ok(mismatch.warnings.some(w => /Duplicate table "person".*different columns.*replaced/i.test(w)));
});

test('selecting two separate ZIP archives with overlapping tables is refused while disjoint archives succeed', async () => {
  const zipA = makeZipFile('dataset_a.zip', {
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n',
    'observation_period.csv': 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date\n1,1,2020-01-01,2021-01-01\n',
  });
  const zipB = makeZipFile('dataset_b.zip', {
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n2,8507,1980\n',
    'observation_period.csv': 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date\n2,2,2020-01-01,2021-01-01\n',
  });

  await assert.rejects(
    () => loadOmopFiles([zipA, zipB]),
    /Duplicate OMOP tables found across multiple archives.*dataset_a\.zip.*dataset_b\.zip.*person/i,
  );

  // Control: complementary archives with disjoint tables load cleanly
  const vocabZip = makeZipFile('vocab.zip', {
    'concept.csv': 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date\n8532,FEMALE,Gender,Gender,Gender,S,F,1970-01-01,2099-12-31\n',
  });
  const combined = await loadOmopFiles([zipA, vocabZip]);
  assert.deepEqual(combined.tableNames, ['concept', 'observation_period', 'person']);
  assert.equal(combined.warnings.length, 0);
});

test('semicolon, pipe, UTF-16LE/BE and BOM-less UTF-16 match comma UTF-8; unreadable single-column tables are refused', async () => {
  const commaCsvs = makeCoreCdmCsvs({ sep: ',' });
  const semiCsvs = makeCoreCdmCsvs({ sep: ';' });
  const pipeCsvs = makeCoreCdmCsvs({ sep: '|' });

  const commaBundle = await loadOmopFiles(Object.entries(commaCsvs).map(([n, t]) => makeFile(n, t)));
  const semiBundle = await loadOmopFiles(Object.entries(semiCsvs).map(([n, t]) => makeFile(n, t)));
  const pipeBundle = await loadOmopFiles(Object.entries(pipeCsvs).map(([n, t]) => makeFile(n, t)));
  const u16LeBundle = await loadOmopFiles(
    Object.entries(commaCsvs).map(([n, t]) => makeFile(n, encodeUtf16(t, { endian: 'le', bom: true }))),
  );
  const u16BeBundle = await loadOmopFiles(
    Object.entries(commaCsvs).map(([n, t]) => makeFile(n, encodeUtf16(t, { endian: 'be', bom: true }))),
  );
  const u16NoBomBundle = await loadOmopFiles(
    Object.entries(commaCsvs).map(([n, t]) => makeFile(n, encodeUtf16(t, { endian: 'le', bom: false }))),
  );

  const expectedPersons = commaBundle.tables.person.rows.length;
  assert.equal(semiBundle.tables.person.rows.length, expectedPersons);
  assert.equal(pipeBundle.tables.person.rows.length, expectedPersons);
  assert.equal(u16LeBundle.tables.person.rows.length, expectedPersons);
  assert.equal(u16BeBundle.tables.person.rows.length, expectedPersons);
  assert.equal(u16NoBomBundle.tables.person.rows.length, expectedPersons);

  const commaAudit = runDisclosureAudit(commaBundle, { minCellCount: 5 });
  const semiAudit = runDisclosureAudit(semiBundle, { minCellCount: 5 });
  const u16Audit = runDisclosureAudit(u16LeBundle, { minCellCount: 5 });
  assert.equal(semiAudit.stats['High Findings'], commaAudit.stats['High Findings']);
  assert.equal(semiAudit.stats['Ages > 89'], commaAudit.stats['Ages > 89']);
  assert.equal(u16Audit.stats['High Findings'], commaAudit.stats['High Findings']);
  assert.equal(u16Audit.stats['Ages > 89'], commaAudit.stats['Ages > 89']);

  const commaSccs = runSccsAnalysis(commaBundle, {
    exposureDomain: 'drug_exposure',
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    minCellCount: 0,
  });
  const semiSccs = runSccsAnalysis(semiBundle, {
    exposureDomain: 'drug_exposure',
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    minCellCount: 0,
  });
  assert.equal(semiSccs.stats['Events'], commaSccs.stats['Events']);

  // Quoted commas with embedded semicolons/pipes must still sniff as comma-delimited
  const quotedCsv = 'col_a,col_b\n"x;y;z|w","1;2|3"\n';
  assert.equal(sniffDelimiter(quotedCsv).delimiter, ',');

  // Unsupported delimiter producing one column on a known OMOP table must be refused
  const badDelim = makeFile('person.csv', 'person_id~gender_concept_id~year_of_birth\n1~8532~1970\n');
  await assert.rejects(
    () => loadOmopFiles([badDelim]),
    /Table "person".*single column.*delimiter or text encoding/i,
  );
});

test('exact "Na", quoted "NA", and vocabulary NA stay text in code/name columns while typed columns stay null', async () => {
  assert.equal(normalizeCell('Na', false, { allowSodiumNa: true }), 'Na');
  assert.equal(normalizeCell('Na', false, { allowSodiumNa: false }), null);
  assert.equal(normalizeCell('NA', false, { allowUpperNa: true }), 'NA');
  assert.equal(normalizeCell('NA', false), null);
  assert.equal(normalizeCell('NULL', false, { allowSodiumNa: true, allowUpperNa: true }), null);

  // Table-driven check: quoted and unquoted NA/Na across typed vs text/code columns
  const naCases = [
    {
      label: 'all-quoted measurement export',
      csv: [
        '"measurement_id","person_id","measurement_concept_id","measurement_date","value_as_number","unit_concept_id","unit_source_value"',
        '"1","1","3000","2020-01-01","NA","NA","NA"',
        '"2","NA","3000","NA","5","8541","Na"',
      ].join('\n'),
      expectedRows: [
        ['1', '1', '3000', '2020-01-01', null, null, 'NA'],
        ['2', null, '3000', null, '5', '8541', 'Na'],
      ],
    },
    {
      label: 'unquoted R-style measurement export',
      csv: [
        'measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value',
        '1,1,3000,2020-01-01,NA,NA,NA',
        '2,NA,3000,NA,5,8541,Na',
      ].join('\n'),
      expectedRows: [
        ['1', '1', '3000', '2020-01-01', null, null, null],
        ['2', null, '3000', null, '5', '8541', 'Na'],
      ],
    },
  ];
  for (const tc of naCases) {
    const b = await loadOmopFiles([makeFile('measurement.csv', tc.csv)]);
    assert.deepEqual(b.tables.measurement.rows, tc.expectedRows, tc.label);
    assert.equal(b.warnings.length, 0, `${tc.label} must not emit false unreadable-date warnings`);
  }

  // Vocabulary concept.csv: concept_code keeps Na and NA, while concept_id / valid_start_date / invalid_reason turn NA into null
  const vocabConceptCsv = [
    '"concept_id","concept_name","domain_id","vocabulary_id","concept_class_id","standard_concept","concept_code","valid_start_date","valid_end_date","invalid_reason"',
    '"3019550","Sodium","Measurement","LOINC","Lab Test","S","Na","1970-01-01","2099-12-31","NA"',
    '"999001","Namibia","Geography","ISO3166","Country","S","NA","1970-01-01","2099-12-31",NA',
    '"NA","Missing ID row","Observation","Local","Code","S","Na","NA","2099-12-31","NA"',
  ].join('\n');
  const vocabBundle = await loadOmopFiles([makeFile('concept.csv', vocabConceptCsv)]);
  assert.equal(vocabBundle.warnings.length, 0);
  assert.equal(vocabBundle.tables.concept.rows[0][6], 'Na');
  assert.equal(vocabBundle.tables.concept.rows[0][9], null);
  assert.equal(vocabBundle.tables.concept.rows[1][6], 'NA');
  assert.equal(vocabBundle.tables.concept.rows[1][9], null);
  assert.equal(vocabBundle.tables.concept.rows[2][0], null);
  assert.equal(vocabBundle.tables.concept.rows[2][6], 'Na');
  assert.equal(vocabBundle.tables.concept.rows[2][7], null);
  assert.equal(vocabBundle.tables.concept.rows[2][9], null);
  const vocabLookup = buildConceptLookup(vocabBundle.tables);
  assert.equal(vocabLookup.get('3019550')?.concept_code, 'Na');
  assert.equal(vocabLookup.get('999001')?.concept_code, 'NA');

  const labsCsv = [
    'person_id,measurement_date,measurement_concept_id,measurement_source_value,value_as_number,unit_source_value',
    '1,2020-01-15,0,Na,140,mmol/L',
    '2,2020-01-16,0,Na,138,mmol/L',
    '3,2020-01-17,0,Na,NA,mmol/L',
    '4,2020-01-18,0,K,4.2,mmol/L',
  ].join('\n');
  const labBundle = await loadOmopFiles([makeFile('physionet_labs.csv', labsCsv)]);
  assert.equal(labBundle.tables.physionet_labs.rows[0][3], 'Na');
  assert.equal(labBundle.tables.physionet_labs.rows[2][4], null);

  const harm = runLabHarmonizer(labBundle, { minCellCount: 0 });
  const names = harm.rows.map(r => r[1]);
  assert.ok(names.includes('Na'), 'Expected sodium "Na" to be preserved as measurement_name');
  assert.ok(!names.includes('Concept 0'), 'Sodium must not collapse into Concept 0');

  const codesCsv = [
    'source_code,description,frequency',
    'Na,Sodium,7',
    'K,Potassium,9',
  ].join('\n');
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date',
    '3019550,Sodium [Moles/volume] in Serum or Plasma,Measurement,LOINC,Lab Test,S,2951-2,1970-01-01,2099-12-31',
    '3023103,Potassium [Moles/volume] in Serum or Plasma,Measurement,LOINC,Lab Test,S,2823-3,1970-01-01,2099-12-31',
    '999001,Namibia,Geography,ISO3166,Country,S,NA,1970-01-01,2099-12-31',
  ].join('\n');
  const mapBundle = await loadOmopFiles([
    makeFile('local_codes.csv', codesCsv),
    makeFile('concept.csv', conceptCsv),
  ]);
  const mapped = mapSourceCodes(mapBundle, { minCellCount: 0 });
  assert.equal(mapped.count, 2);
  assert.ok(mapped.rows.some(r => r[0] === 'Na'));
  assert.ok(mapped.rows.some(r => r[0] === 'K'));
  assert.equal(buildConceptLookup(mapBundle.tables).get('999001')?.concept_code, 'NA');

  // R-style clinical tables with bare NA in text columns must match empty cells identically
  const makeRStyle = naToken => [
    makeFile('person.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id,gender_source_value',
      `1,8532,1970,8527,38003564,${naToken}`,
      `2,8507,1975,8527,38003564,"NA"`,
    ].join('\n')),
    makeFile('measurement.csv', [
      'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number,unit_concept_id,unit_source_value,measurement_source_value',
      `1,1,3027018,2020-01-15,44818702,72,0,${naToken},${naToken}`,
      `2,2,3027018,2020-01-16,44818702,76,8840,mg/dL,glucose`,
    ].join('\n')),
    makeFile('condition_occurrence.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id,stop_reason,condition_source_value',
      `1,1,192671,2020-01-15,32020,${naToken},${naToken}`,
    ].join('\n')),
  ];
  const rNaBundle = await loadOmopFiles(makeRStyle('NA'));
  const rEmptyBundle = await loadOmopFiles(makeRStyle(''));

  // Bare NA in clinical text columns parses as null, while quoted "NA" is kept as text
  assert.equal(rNaBundle.tables.person.rows[0][5], null);
  assert.equal(rNaBundle.tables.person.rows[1][5], 'NA');
  assert.equal(rNaBundle.tables.measurement.rows[0][7], null);
  assert.equal(rNaBundle.tables.condition_occurrence.rows[0][5], null);
  assert.deepEqual(rNaBundle.tables.measurement.rows, rEmptyBundle.tables.measurement.rows);
  assert.deepEqual(rNaBundle.tables.condition_occurrence.rows, rEmptyBundle.tables.condition_occurrence.rows);

  const rNaHarm = runLabHarmonizer(rNaBundle, { minCellCount: 0 });
  const rEmptyHarm = runLabHarmonizer(rEmptyBundle, { minCellCount: 0 });
  assert.equal(rNaHarm.stats['Missing Units (Numeric)'], rEmptyHarm.stats['Missing Units (Numeric)']);
  assert.equal(rNaHarm.stats['Missing Units (Numeric)'], '1');
  assert.equal(rNaHarm.csv, rEmptyHarm.csv);
});

test('buildConceptLookup retains concept_code so lab harmonizer resolves unit_concept_id when unit_source_value is empty', async () => {
  const measCsv = [
    'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number,unit_concept_id,unit_source_value',
    '1,1,3027018,2020-01-15,44818702,72,8541,',
    '2,2,3027018,2020-01-16,44818702,76,8541,',
    '3,1,3000905,2020-01-15,44818702,6.4,8848,',
    '4,2,3000905,2020-01-16,44818702,7.1,0,',
  ].join('\n');
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date',
    '3027018,Heart rate,Measurement,LOINC,Lab Test,S,8867-4,1970-01-01,2099-12-31',
    '3000905,Leukocytes [#/volume] in Blood,Measurement,LOINC,Lab Test,S,6690-2,1970-01-01,2099-12-31',
    '8541,per minute,Unit,UCUM,Unit,S,/min,1970-01-01,2099-12-31',
    '8848,thousand per microliter,Unit,UCUM,Unit,S,10*3/uL,1970-01-01,2099-12-31',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', measCsv),
    makeFile('concept.csv', conceptCsv),
  ]);
  const lookup = buildConceptLookup(bundle.tables);
  assert.equal(lookup.get('8541')?.concept_code, '/min');
  assert.equal(lookup.get('8848')?.concept_code, '10*3/uL');

  const harm = runLabHarmonizer(bundle, { minCellCount: 0 });
  assert.equal(harm.stats['Missing Units (Numeric)'], '1');
  const hrRow = harm.rows.find(r => r[1] === 'Heart rate');
  assert.equal(hrRow[5], '0.0%');
  assert.match(hrRow[6], /\/min/);
});

test('unambiguous M/D/YYYY and D/M/YYYY dates normalize with warning; ambiguous or unreadable dates are reported without guessing', async () => {
  const toUsDate = iso => {
    const [y, m, d] = iso.split('-');
    return `${Number(m)}/${Number(d)}/${y}`;
  };
  const isoCsvs = makeCoreCdmCsvs({ dateFn: d => d });
  const usCsvs = makeCoreCdmCsvs({ dateFn: toUsDate });

  const isoBundle = await loadOmopFiles(Object.entries(isoCsvs).map(([n, t]) => makeFile(n, t)));
  const usBundle = await loadOmopFiles(Object.entries(usCsvs).map(([n, t]) => makeFile(n, t)));

  assert.equal(isoBundle.warnings.length, 0);
  assert.ok(usBundle.warnings.some(w => /Non-ISO dates \(M\/D\/YYYY\).*normalized to ISO/i.test(w)));
  // Warnings must never echo actual row-level dates
  for (const w of usBundle.warnings) {
    assert.ok(!/\b\d{1,2}\/\d{1,2}\/\d{4}\b/.test(w), `Warning leaked raw date value: ${w}`);
  }

  // DQD catches the exact same temporal_order_drug_exposure failure on M/D/YYYY as ISO
  const isoDqd = evaluateOmopDqd(isoBundle, { minCellCount: 0 });
  const usDqd = evaluateOmopDqd(usBundle, { minCellCount: 0 });
  const isoDrugOrder = isoDqd.dqdJson.CheckResults.find(c => c.checkId === 'temporal_order_drug_exposure');
  const usDrugOrder = usDqd.dqdJson.CheckResults.find(c => c.checkId === 'temporal_order_drug_exposure');
  assert.equal(isoDrugOrder.status, 'FAIL');
  assert.equal(usDrugOrder.status, 'FAIL');
  assert.equal(usDrugOrder.violated, isoDrugOrder.violated);

  // OmopSketch computes identical non-zero Person-Years
  const isoSketch = runOmopSketch(isoBundle, { minCellCount: 0 });
  const usSketch = runOmopSketch(usBundle, { minCellCount: 0 });
  assert.equal(usSketch.stats['Person-Years'], isoSketch.stats['Person-Years']);
  assert.notEqual(usSketch.stats['Person-Years'], '0.0');

  // Cohort Builder and SCCS match ISO results exactly
  const isoCohort = buildOmopCohort(isoBundle, {
    entryDomain: 'condition_occurrence',
    entryConceptIds: '192671',
    priorObsDays: 0,
    minCellCount: 0,
  });
  const usCohort = buildOmopCohort(usBundle, {
    entryDomain: 'condition_occurrence',
    entryConceptIds: '192671',
    priorObsDays: 0,
    minCellCount: 0,
  });
  assert.equal(usCohort.stats['Unique Subjects'], isoCohort.stats['Unique Subjects']);
  assert.ok(Number(usCohort.stats['Unique Subjects']) > 0);

  const isoSccs = runSccsAnalysis(isoBundle, {
    exposureDomain: 'drug_exposure',
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    minCellCount: 0,
  });
  const usSccs = runSccsAnalysis(usBundle, {
    exposureDomain: 'drug_exposure',
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    minCellCount: 0,
  });
  assert.equal(usSccs.stats['Events'], isoSccs.stats['Events']);

  // Ambiguous slash dates (all <= 12) must NOT be guessed and must warn without leaking row values
  const ambigBundle = await loadOmopFiles([
    makeFile('observation_period.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,01/05/2020,02/06/2021,44814724',
    ].join('\n')),
  ]);
  assert.equal(ambigBundle.tables.observation_period.rows[0][2], '01/05/2020');
  assert.ok(ambigBundle.warnings.some(w => /Ambiguous non-ISO dates \(M\/D\/YYYY vs D\/M\/YYYY\) in observation_period\.observation_period_start_date/i.test(w)));
  assert.ok(ambigBundle.warnings.every(w => !w.includes('01/05/2020') && !w.includes('02/06/2021')));

  // Unreadable 2-digit-year dates must NOT be guessed and must warn by shape without leaking row values
  const badDateBundle = await loadOmopFiles([
    makeFile('observation_period.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,15-JAN-20,20-DEC-21,44814724',
    ].join('\n')),
  ]);
  assert.equal(badDateBundle.tables.observation_period.rows[0][2], '15-JAN-20');
  assert.ok(badDateBundle.warnings.some(w => /Unreadable dates \(two-digit year \(DD-MON-YY\)\) in observation_period\.observation_period_start_date/i.test(w)));
  assert.ok(badDateBundle.warnings.every(w => !w.includes('15-JAN-20') && !w.includes('20-DEC-21')));

  // Raw non-OMOP tables for source-scan keep original slash date strings intact
  const rawScanBundle = await loadOmopFiles([
    makeFile('patients.csv', 'patient_id,admit_date\n1,06/17/2020\n2,06/18/2020\n'),
  ]);
  assert.equal(rawScanBundle.tables.patients.rows[0][1], '06/17/2020');
  const profile = scanSourceSchema(rawScanBundle, { minCellCount: 0 });
  const dateRow = profile.rows.find(r => r[1] === 'admit_date');
  assert.equal(dateRow[2], 'date');
});

test('worker keeps file names unredacted, still redacts personId, and appends date warnings to analysis errors', async () => {
  const prevSelf = globalThis.self;
  const messages = [];
  globalThis.self = {
    onmessage: null,
    postMessage(msg) {
      messages.push(msg);
    },
  };
  try {
    serveOmopAnalysis({
      analyze: (bundle, params) => {
        if (params?.triggerMissingCode) {
          throw new Error('No source codes found. Load a CSV alongside concept.csv.');
        }
        if (params?.personId) {
          throw new Error(`No events found for person ${params.personId}.`);
        }
        if (params?.triggerNoEvents) {
          throw new Error('No qualifying outcome events occurred inside observation periods.');
        }
        return { ok: true };
      },
    });

    // 1. Filename in load error (e.g. >512 entries) is NOT replaced with [redacted]
    const manyEntries = {};
    for (let i = 0; i < 515; i += 1) {
      manyEntries[`f_${i}.txt`] = 'x';
    }
    const bigZip = makeZipFile('ares_NJ.zip', manyEntries);
    await globalThis.self.onmessage({ data: { id: 1, action: 'load', files: [bigZip] } });
    const loadErr = messages.find(m => m.id === 1 && m.type === 'error');
    assert.ok(loadErr);
    assert.match(loadErr.message, /ares_NJ\.zip has more than 512 archive entries/);
    assert.ok(!loadErr.message.includes('[redacted]'));

    // 2. Loaded filename "concept.csv" in analysis help message is NOT replaced with [redacted]
    const conceptOnly = makeFile(
      'concept.csv',
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date\n1,Test,Condition,SNOMED,Clinical Finding,S,1,1970-01-01,2099-12-31\n',
    );
    await globalThis.self.onmessage({ data: { id: 2, action: 'load', files: [conceptOnly] } });
    await globalThis.self.onmessage({ data: { id: 3, action: 'analyze', parameters: { triggerMissingCode: true } } });
    const codeErr = messages.find(m => m.id === 3 && m.type === 'error');
    assert.ok(codeErr);
    assert.match(codeErr.message, /alongside concept\.csv\./);
    assert.ok(!codeErr.message.includes('[redacted]'));

    // 3. personId parameter IS still redacted from error messages
    await globalThis.self.onmessage({ data: { id: 4, action: 'analyze', parameters: { personId: '987654' } } });
    const pidErr = messages.find(m => m.id === 4 && m.type === 'error');
    assert.ok(pidErr);
    assert.ok(!pidErr.message.includes('987654'));
    assert.match(pidErr.message, /\[redacted\]/);

    // 4. Unreadable date warning is appended when a downstream analysis throws a generic no-events error
    const badDateObs = makeFile(
      'observation_period.csv',
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id\n1,1,15-JAN-20,20-DEC-21,44814724\n',
    );
    await globalThis.self.onmessage({ data: { id: 5, action: 'load', files: [badDateObs] } });
    await globalThis.self.onmessage({ data: { id: 6, action: 'analyze', parameters: { triggerNoEvents: true } } });
    const dateHintErr = messages.find(m => m.id === 6 && m.type === 'error');
    assert.ok(dateHintErr);
    assert.match(dateHintErr.message, /Unreadable dates \(two-digit year \(DD-MON-YY\)\) in observation_period\.observation_period_start_date/);
    assert.ok(!dateHintErr.message.includes('15-JAN-20'));
  } finally {
    globalThis.self = prevSelf;
  }
});

test('parseDelimited handles semicolon and pipe delimiters directly while keeping quoted comma control identical', () => {
  const semi = parseDelimited('person_id;gender_concept_id;year_of_birth\n1;8532;1970\n2;8507;1980\n');
  assert.deepEqual(semi.columns, ['person_id', 'gender_concept_id', 'year_of_birth']);
  assert.equal(semi.rows.length, 2);
  assert.deepEqual(semi.rows[0], ['1', '8532', '1970']);

  const pipe = parseDelimited('person_id|gender_concept_id|year_of_birth\n1|8532|1970\n');
  assert.deepEqual(pipe.columns, ['person_id', 'gender_concept_id', 'year_of_birth']);
  assert.deepEqual(pipe.rows[0], ['1', '8532', '1970']);
});

test('mixed slash orders stay local and ambiguous columns warn when borrowing the bundle order', async () => {
  const visits = makeFile('visit_occurrence.csv', 'visit_occurrence_id,visit_start_date\n1,25/03/2022');
  const notes = makeFile('note.csv', 'note_id,note_date\n1,03/04/2022');
  const mixed = await loadOmopFiles([visits, notes, makeFile('death.csv', 'person_id,death_date\n1,12/31/2022')]);
  assert.equal(mixed.tables.visit_occurrence.rows[0][1], '2022-03-25');
  assert.equal(mixed.tables.death.rows[0][1], '2022-12-31');
  assert.equal(mixed.tables.note.rows[0][1], '03/04/2022');
  assert.match(mixed.warnings.join('\n'), /Ambiguous non-ISO dates .*note\.note_date/);

  const inferred = await loadOmopFiles([visits, notes]);
  assert.equal(inferred.tables.note.rows[0][1], '2022-04-03');
  assert.match(inferred.warnings.join('\n'), /assumed D\/M\/YYYY .*note\.note_date.*other columns/i);
  assert.doesNotMatch(inferred.warnings.join('\n'), /03\/04\/2022/);
});
