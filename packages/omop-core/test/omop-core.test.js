import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { detectCdmVersion, normalizeTableName } from '../src/schema.js';
import {
  csvSafe,
  daysBetween,
  formatSuppressedPercent,
  normalizeId,
  parseIsoDate,
  redactText,
  suppressSmallCell,
  toCsv,
} from '../src/privacy.js';
import { loadOmopFiles, parseDelimited } from '../src/loader.js';
import { inspectOmopDataset } from '../src/inspector.js';
import { evaluateOmopDqd } from '../src/dqd.js';
import { exploreVocabulary, listVocabDomains } from '../src/vocab.js';
import { buildOmopCohort } from '../src/cohort.js';
import { buildPatientTimeline, listPersonIds } from '../src/patient.js';
import { binarySmd, buildCohortTable1, continuousSmd } from '../src/table1.js';

function makeCsvFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function makeSyntheticOmopBundle(extraCsvs = {}) {
  const csvs = {
    'CDM_SOURCE.csv': [
      'CDM_SOURCE_NAME,CDM_SOURCE_ABBREVIATION,CDM_HOLDER,CDM_RELEASE_DATE,CDM_VERSION,VOCABULARY_VERSION',
      'Synthetic OMOP Test,SYN,Test Lab,2026-01-01,v5.3.1,v5.0',
    ].join('\n'),
    'PERSON.csv': [
      'PERSON_ID,GENDER_CONCEPT_ID,YEAR_OF_BIRTH,RACE_CONCEPT_ID,ETHNICITY_CONCEPT_ID',
      '1,8532,1960,8527,38003564',
      '2,8507,1955,8527,38003564',
      '3,8532,1975,8516,38003564',
      '4,8507,1980,8527,38003564',
    ].join('\n'),
    'OBSERVATION_PERIOD.csv': [
      'OBSERVATION_PERIOD_ID,PERSON_ID,OBSERVATION_PERIOD_START_DATE,OBSERVATION_PERIOD_END_DATE,PERIOD_TYPE_CONCEPT_ID',
      '1,1,2018-01-01,2023-12-31,44814724',
      '2,2,2018-01-01,2023-12-31,44814724',
      '3,3,2019-06-01,2023-12-31,44814724',
      '4,4,2018-01-01,2023-12-31,44814724',
    ].join('\n'),
    'DRUG_ERA.csv': [
      'DRUG_ERA_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_ERA_START_DATE,DRUG_ERA_END_DATE,DRUG_EXPOSURE_COUNT',
      '1,1,1118084,2020-01-15,2020-04-15,1',
      '2,2,1118084,2020-03-01,2020-06-01,1',
      '3,3,1124300,2020-02-01,2020-05-01,1',
      '4,4,1124300,2020-05-10,2020-08-10,1',
    ].join('\n'),
    'DRUG_EXPOSURE.csv': [
      'DRUG_EXPOSURE_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_EXPOSURE_START_DATE,DRUG_EXPOSURE_END_DATE,DRUG_TYPE_CONCEPT_ID,DAYS_SUPPLY',
      '10,1,1118084,2020-01-15,2020-04-15,38000177,90',
      '11,2,1118084,2020-03-01,2020-06-01,38000177,90',
      '12,3,1124300,2020-02-01,2020-05-01,38000177,90',
      '13,4,1124300,2020-05-10,2020-08-10,38000177,90',
    ].join('\n'),
    'CONDITION_OCCURRENCE.csv': [
      'CONDITION_OCCURRENCE_ID,PERSON_ID,CONDITION_CONCEPT_ID,CONDITION_START_DATE,CONDITION_END_DATE,CONDITION_TYPE_CONCEPT_ID',
      '100,1,80180,2019-06-01,2019-06-01,32020',
      '101,1,201826,2019-10-01,2019-10-01,32020',
      '102,1,192671,2020-03-01,2020-03-05,32020',
      '103,2,80180,2019-11-01,2019-11-01,32020',
      '104,3,80180,2019-12-01,2019-12-01,32020',
      '105,4,192671,2020-07-01,2020-07-04,32020',
    ].join('\n'),
    'VISIT_OCCURRENCE.csv': [
      'VISIT_OCCURRENCE_ID,PERSON_ID,VISIT_CONCEPT_ID,VISIT_START_DATE,VISIT_END_DATE,VISIT_TYPE_CONCEPT_ID',
      '1,1,9202,2019-10-01,2019-10-01,44818517',
      '2,1,9201,2020-03-01,2020-03-05,44818517',
    ].join('\n'),
    'MEASUREMENT.csv': [
      'MEASUREMENT_ID,PERSON_ID,MEASUREMENT_CONCEPT_ID,MEASUREMENT_DATE,MEASUREMENT_TYPE_CONCEPT_ID,VALUE_AS_NUMBER,UNIT_SOURCE_VALUE',
      '1,1,3006322,2020-01-15,44818702,37.1,Cel',
    ].join('\n'),
    'CONCEPT.csv': [
      'CONCEPT_ID,CONCEPT_NAME,DOMAIN_ID,VOCABULARY_ID,CONCEPT_CLASS_ID,STANDARD_CONCEPT,CONCEPT_CODE,VALID_START_DATE,VALID_END_DATE,INVALID_REASON',
      '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31,',
      '1124300,Diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31,',
      '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31,',
      '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31,',
      '201820,Diabetes mellitus,Condition,SNOMED,Clinical Finding,S,73211009,1970-01-01,2099-12-31,',
      '201826,Type 2 diabetes mellitus,Condition,SNOMED,Clinical Finding,S,44054006,1970-01-01,2099-12-31,',
      '4193704,Type 2 DM without complication,Condition,SNOMED,Clinical Finding,S,313436004,1970-01-01,2099-12-31,',
      '999001,Deprecated diabetes code,Condition,SNOMED,Clinical Finding,,999001,1970-01-01,2020-01-01,D',
      '45576876,ICD10 Type 2 DM,Condition,ICD10CM,4-char billing code,,E11.9,1970-01-01,2099-12-31,',
      '3006322,Oral temperature,Measurement,LOINC,Lab Test,S,8331-1,1970-01-01,2099-12-31,',
      '9201,Inpatient Visit,Visit,Visit,Visit,S,IP,1970-01-01,2099-12-31,',
      '9202,Outpatient Visit,Visit,Visit,Visit,S,OP,1970-01-01,2099-12-31,',
      '4048108,Coronary stent,Device,SNOMED,Physical Object,S,36965003,1970-01-01,2099-12-31,',
    ].join('\n'),
    'CONCEPT_ANCESTOR.csv': [
      'ANCESTOR_CONCEPT_ID,DESCENDANT_CONCEPT_ID,MIN_LEVELS_OF_SEPARATION,MAX_LEVELS_OF_SEPARATION',
      '201820,201820,0,0',
      '201820,201826,1,1',
      '201820,4193704,2,2',
      '201826,201826,0,0',
      '201826,4193704,1,1',
      '201820,999001,1,1',
    ].join('\n'),
    'CONCEPT_RELATIONSHIP.csv': [
      'CONCEPT_ID_1,CONCEPT_ID_2,RELATIONSHIP_ID,VALID_START_DATE,VALID_END_DATE',
      '45576876,201826,Maps to,1970-01-01,2099-12-31',
    ].join('\n'),
    ...extraCsvs,
  };

  const zipPayload = {};
  for (const [name, content] of Object.entries(csvs)) {
    zipPayload[`synth_omop/${name}`] = strToU8(content);
  }
  zipPayload['__MACOSX/synth_omop/._PERSON.csv'] = strToU8('mac resource fork garbage');
  const zipped = zipSync(zipPayload);
  return {
    name: 'synth_omop.zip',
    arrayBuffer: async () => zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength),
  };
}

test('privacy helpers protect formulas while preserving signed numbers, normalize IDs and suppress complement shares', () => {
  assert.equal(csvSafe('=SUM(A1:A2)', { spreadsheetSafe: true }), "'=SUM(A1:A2)");
  assert.equal(csvSafe('+CMD()', { spreadsheetSafe: true }), "'+CMD()");
  assert.equal(csvSafe('-1.25', { spreadsheetSafe: true }), '-1.25');
  assert.equal(csvSafe(-365, { spreadsheetSafe: true }), '-365');
  assert.equal(csvSafe('=SUM(A1:A2)', { spreadsheetSafe: false }), '=SUM(A1:A2)');
  assert.equal(csvSafe('a,"b"'), '"a,""b"""');
  assert.equal(toCsv(['a', 'b'], [['-0.42', '@SUM(1,1)']]), `a,b\n-0.42,"'@SUM(1,1)"\n`);
  assert.equal(normalizeId('1.0'), '1');
  assert.equal(normalizeId('42.00'), '42');
  assert.equal(normalizeId('123'), '123');
  assert.equal(suppressSmallCell(0, 5), '0');
  assert.equal(suppressSmallCell(3, 5), '<5');
  assert.equal(suppressSmallCell(5, 5), '5');
  assert.equal(formatSuppressedPercent(3, 20, 5), '—');
  assert.equal(formatSuppressedPercent(19, 20, 5), '—');
  assert.equal(formatSuppressedPercent(10, 20, 5), '50.0%');
  assert.equal(redactText('Error for person 123456 in file', ['123456']), 'Error for person [redacted] in file');
  const d1 = parseIsoDate('2020-01-01');
  const d2 = parseIsoDate('20200131');
  assert.equal(daysBetween(d1, d2), 30);
  assert.equal(parseIsoDate('2020-02-31'), null);
});

test('schema normalization and CDM version detection cover v5.3 and v5.4 column renames', () => {
  assert.equal(normalizeTableName('dir/PERSON.csv.gz'), 'person');
  assert.equal(normalizeTableName('GiBleed/CONCEPT_ANCESTOR.parquet'), 'concept_ancestor');
  const v54 = detectCdmVersion({
    device_exposure: { columns: ['production_id', 'unit_concept_id'], rows: [] },
    observation: { columns: ['value_source_value'], rows: [] },
  });
  assert.equal(v54.version, 'v5.4 (inferred)');
  const v53 = detectCdmVersion({
    visit_detail: { columns: ['admitting_source_concept_id', 'discharge_to_concept_id'], rows: [] },
    note: { columns: ['note_event_id'], rows: [] },
  });
  assert.equal(v53.version, 'v5.3 (inferred)');
});

test('delimited parser handles BOM, quoted commas, Athena tab-delimited unescaped quotes and ID normalization', async () => {
  const parsed = parseDelimited('\uFEFFID,NAME,VAL\r\n1,"Smith, ""Jr""",NA\r\n2,Jane,NULL\r\n');
  assert.deepEqual(parsed.columns, ['id', 'name', 'val']);
  assert.deepEqual(parsed.rows, [
    ['1', 'Smith, "Jr"', null],
    ['2', 'Jane', null],
  ]);

  // Athena CONCEPT.csv is tab-delimited with unquoted double-quote characters in concept names
  const athena = [
    'concept_id\tconcept_name\tdomain_id\tvocabulary_id\tconcept_class_id\tstandard_concept\tconcept_code\tvalid_start_date\tvalid_end_date\tinvalid_reason',
    '1001.0\t5" surgical needle\tDevice\tSNOMED\tPhysical Object\tS\t1001\t19700101\t20991231\t',
    '1002.0\tPatient "left" knee\tObservation\tSNOMED\tQualifier\tS\t1002\t19700101\t20991231\t',
  ].join('\n');
  const bundle = await loadOmopFiles([makeCsvFile('CONCEPT.csv', athena)]);
  assert.equal(bundle.tables.concept.rows.length, 2);
  assert.equal(bundle.tables.concept.rows[0][0], '1001');
  assert.equal(bundle.tables.concept.rows[0][1], '5" surgical needle');
  // Quoted TSV (e.g. pandas sep='\t') strips RFC-4180 quotes cleanly
  const quotedTsv = 'person_id\tperson_source_value\n1\t"Smith, ""Jr"""\n';
  const qBundle = await loadOmopFiles([makeCsvFile('PERSON.tsv', quotedTsv)]);
  assert.equal(qBundle.tables.person.rows[0][1], 'Smith, "Jr"');
});

test('loader unpacks OMOP ZIPs, warns on duplicate tables and rejects oversized archives', async () => {
  const bundle = await loadOmopFiles([makeSyntheticOmopBundle()]);
  assert.equal(bundle.cdmVersion, 'v5.3.1');
  assert.equal(bundle.tables.person.rows.length, 4);
  assert.equal(bundle.tables.condition_occurrence.rows.length, 6);
  assert.equal(bundle.warnings.length, 0);

  // Duplicate table warning
  const dup = await loadOmopFiles([
    makeCsvFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n'),
    makeCsvFile('PERSON.tsv', 'person_id\tgender_concept_id\tyear_of_birth\n2\t8507\t1980\n'),
  ]);
  assert.ok(dup.warnings.some(w => /Duplicate table/i.test(w)));

  // Pre-inflation ZIP cap check (maxDecompressedBytes)
  await assert.rejects(
    () => loadOmopFiles([makeSyntheticOmopBundle()], { maxDecompressedBytes: 128 }),
    /decompressed workspace limit/i,
  );
});

test('inspector applies small-cell suppression uniformly without leaking exact counts or derived rates', async () => {
  const bundle = await loadOmopFiles([makeSyntheticOmopBundle()]);
  const report = inspectOmopDataset(bundle, { minCellCount: 5 });
  assert.equal(report.details.totalPersons, '<5');
  assert.equal(report.stats['Persons'], '<5');
  assert.equal(report.details.schemaIssues, 0);
  const personRow = report.rows.find(r => r[0] === 'person');
  assert.equal(personRow[2], '<5');
  assert.equal(personRow[3], '<5');
  const condRow = report.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(condRow[2], '6');
  assert.equal(condRow[3], '<5');
  // Demographics counts (<5) and shares must both be suppressed
  for (const [, count, share] of report.details.table.rows) {
    assert.equal(count, '<5');
    assert.equal(share, '—');
  }
  // Chart omits suppressed bars
  assert.ok(!report.plot.items.some(it => it.label === 'person'));
});

test('DQD evaluates Kahn checks, honors 1850 birth-year bound and handles full OHDSI DQD JSON semantics', async () => {
  const badFiles = [
    makeCsvFile('person.csv', 'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id\n1,8532,1850,0,0\n1,0,1800,0,0\n'),
    makeCsvFile('observation_period.csv', 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id\n1,1,2021-01-01,2020-01-01,0\n'),
    makeCsvFile('condition_occurrence.csv', 'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id\n1,999,0,1980-01-01,0\n2,1,0,1840-05-01,0\n'),
    makeCsvFile('drug_exposure.csv', 'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id,days_supply\n1,1,1118084,2021-02-01,2021-01-01,0,-5\n'),
  ];
  const bundle = await loadOmopFiles(badFiles);
  const dqd = evaluateOmopDqd(bundle, { unmappedThresholdPct: 5, minCellCount: 5 });
  const byId = new Map(dqd.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(byId.get('pk_person_unique').status, 'FAIL');
  assert.equal(byId.get('plausibility_person_yob').status, 'FAIL');
  // Exactly 1 row (year 1800, not 1850) violated, so suppressed to '<5'
  assert.equal(byId.get('plausibility_person_yob').violated, '<5');
  assert.equal(byId.get('temporal_order_observation_period').status, 'FAIL');
  assert.equal(byId.get('fk_person_condition_occurrence').status, 'FAIL');
  assert.equal(byId.get('temporal_birth_condition_occurrence').status, 'FAIL');
  assert.equal(byId.get('completeness_unmapped_condition_occurrence').status, 'FAIL');
  assert.equal(byId.get('plausibility_drug_days_supply').status, 'FAIL');
  // Schema column counts must NOT be suppressed by minCellCount
  assert.equal(byId.get('cdm_required_cols_person').total, '5');

  // Imported OHDSI DQD JSON mode: ERROR, NOT_APPLICABLE, PASSED:0, NA threshold, fraction scaling
  const dqdJsonFile = makeCsvFile('dqd_results.json', JSON.stringify({
    CheckResults: [
      { CHECK_ID: 'measurePersonCompleteness', CATEGORY: 'Completeness', SUBCATEGORY: 'Value', CDM_TABLE_NAME: 'PERSON', PASSED: 1, NUM_VIOLATED_ROWS: 0, NUM_DENOMINATOR_ROWS: 100, PCT_VIOLATED_ROWS: 0 },
      { CHECK_ID: 'plausibleDuringLife', CATEGORY: 'Plausibility', SUBCATEGORY: 'Temporal', CDM_TABLE_NAME: 'CONDITION_OCCURRENCE', PASSED: 0, NUM_VIOLATED_ROWS: 3, NUM_DENOMINATOR_ROWS: 100, PCT_VIOLATED_ROWS: 0.03, THRESHOLD_VALUE: 'NA' },
      { CHECK_ID: 'sqlCrashCheck', CATEGORY: 'Conformance', SUBCATEGORY: 'Relational', CDM_TABLE_NAME: 'VISIT_OCCURRENCE', IS_ERROR: 1, FAILED: 0, NUM_VIOLATED_ROWS: 0, NUM_DENOMINATOR_ROWS: 0 },
      { CHECK_ID: 'emptyTableCheck', CATEGORY: 'Completeness', SUBCATEGORY: 'Value', CDM_TABLE_NAME: 'DEATH', NOT_APPLICABLE: 1, FAILED: 0, NUM_VIOLATED_ROWS: 0, NUM_DENOMINATOR_ROWS: 0 },
    ],
  }));
  const imported = evaluateOmopDqd(await loadOmopFiles([dqdJsonFile]));
  assert.equal(imported.details.mode, 'imported-dqd-json');
  assert.equal(imported.details.passedCount, 1);
  assert.equal(imported.details.failedCount, 1);
  assert.equal(imported.details.errorCount, 1);
  assert.equal(imported.details.notApplicableCount, 1);
  const lifeRow = imported.rows.find(r => r[0] === 'plausibleDuringLife');
  assert.equal(lifeRow[4], 'FAIL');
  assert.equal(lifeRow[7], 3);
});

test('vocabulary explorer drops invalid descendants, separates excludeDescendants and lists all domains', async () => {
  const bundle = await loadOmopFiles([makeSyntheticOmopBundle()]);
  const domains = listVocabDomains(bundle.tables);
  assert.ok(domains.includes('Device'));

  const res = exploreVocabulary(bundle, {
    seedConceptIds: '201820',
    includeDescendants: true,
    includeMapped: true,
  });
  const ids = res.rows.map(r => r[0]);
  assert.ok(ids.includes(201820));
  assert.ok(ids.includes(201826));
  assert.ok(ids.includes(4193704));
  assert.ok(ids.includes(45576876));
  // Deprecated descendant (invalid_reason = 'D') is excluded
  assert.ok(!ids.includes(999001));

  // excludeDescendants: false removes 201826 and its mapped code 45576876, keeping child 4193704
  const exclSingle = exploreVocabulary(bundle, {
    seedConceptIds: '201820',
    excludeConceptIds: '201826',
    includeDescendants: true,
    excludeDescendants: false,
    includeMapped: true,
  });
  assert.deepEqual(exclSingle.rows.map(r => r[0]), [201820, 4193704]);

  // excludeDescendants: true also removes child 4193704
  const exclTree = exploreVocabulary(bundle, {
    seedConceptIds: '201820',
    excludeConceptIds: '201826',
    includeDescendants: true,
    excludeDescendants: true,
    includeMapped: true,
  });
  assert.deepEqual(exclTree.rows.map(r => r[0]), [201820]);

  // Search mode filters by non-standard domain (Device)
  const search = exploreVocabulary(bundle, { query: 'stent', domain: 'Device', standardOnly: true });
  assert.equal(search.count, 1);
  assert.equal(search.rows[0][0], 4048108);
});

test('cohort builder handles manual rules, Circe JSON without double-expansion, unbounded windows and missing observation_period', async () => {
  const bundle = await loadOmopFiles([makeSyntheticOmopBundle()]);
  const res = buildOmopCohort(bundle, {
    cohortDefinitionId: 10,
    entryDomain: 'drug_era',
    entryConceptIds: '1118084',
    priorObsDays: 365,
    minAge: 18,
    maxAge: 90,
    inclusionMode: 'require',
    inclusionDomain: 'condition_occurrence',
    inclusionConceptIds: '80180',
    inclusionWindowStart: -365,
    inclusionWindowEnd: 0,
    exitStrategy: 'event_end',
  });
  assert.equal(res.count, 2);
  assert.deepEqual(res.rows.map(r => r[1]), ['1', '2']);
  assert.equal(res.rows[0][3], '2020-04-15');
  assert.equal(res.circeJson.EndStrategy.DateOffset.DateField, 'EndDate');
  assert.equal(res.circeJson.EndStrategy.DateOffset.Offset, 0);
  // Manual Circe export includes age bounds in AdditionalCriteria and keeps PrimaryCriteriaLimit='All' so age runs before First
  assert.deepEqual(res.circeJson.AdditionalCriteria.DemographicCriteriaList[0].Age, { Value: 18, Extent: 90, Op: 'bt' });
  assert.equal(res.circeJson.PrimaryCriteria.PrimaryCriteriaLimit.Type, 'All');
  assert.equal(res.circeJson.QualifiedLimit.Type, 'First');

  // Circe JSON with concept set exclusion + unbounded StartWindow + Occurrence.Type=0 (exact 0) + unsupported CensoringCriteria
  const circeJson = {
    ConceptSets: [
      {
        id: 0,
        name: 'Celecoxib',
        expression: { items: [{ concept: { CONCEPT_ID: 1118084 }, includeDescendants: true, isExcluded: false }] },
      },
      {
        id: 1,
        name: 'Diabetes except T2DM',
        expression: {
          items: [
            { concept: { CONCEPT_ID: 201820 }, includeDescendants: true, isExcluded: false },
            { concept: { CONCEPT_ID: 201826 }, includeDescendants: true, isExcluded: true },
          ],
        },
      },
    ],
    PrimaryCriteria: {
      CriteriaList: [{ DrugEra: { CodesetId: 0, First: true } }],
      ObservationWindow: { PriorDays: 365, PostDays: 30 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    InclusionRules: [
      {
        name: 'Exclude non-T2DM diabetes (none exist, so both persons kept)',
        expression: {
          Type: 'ALL',
          CriteriaList: [
            {
              Criteria: { ConditionOccurrence: { CodesetId: 1 } },
              StartWindow: {
                Start: { Days: null, Coeff: -1 },
                End: { Days: 0, Coeff: 1 },
              },
              Occurrence: { Type: 0, Count: 0 },
            },
          ],
        },
      },
    ],
    CensoringCriteria: [{ Death: {} }],
  };
  const circeBundle = await loadOmopFiles([
    makeSyntheticOmopBundle(),
    makeCsvFile('circe_cohort.json', JSON.stringify(circeJson)),
  ]);
  const circeRes = buildOmopCohort(circeBundle, { entryConceptIds: '', minCellCount: 5 });
  // Person 1 has 201826 (excluded from ConceptSet 1!), so without double-expansion Person 1 stays in!
  assert.deepEqual(circeRes.rows.map(r => r[1]), ['1', '2']);
  assert.ok(circeRes.details.warnings.some(w => /CensoringCriteria/i.test(w)));
  assert.equal(circeRes.stats['Unique Subjects'], '<5');

  // Missing observation_period with priorObsDays > 0 must throw
  const noObsBundle = await loadOmopFiles([
    makeCsvFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1960\n'),
    makeCsvFile('drug_era.csv', 'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date\n1,1,1118084,2020-01-15,2020-04-15\n'),
  ]);
  assert.throws(
    () => buildOmopCohort(noObsBundle, { entryDomain: 'drug_era', entryConceptIds: '1118084', priorObsDays: 30 }),
    /observation_period/i,
  );
});

test('cohort builder Circe import handles AT_MOST 0 exclusions, limits, era collapse, obs-period bounds and First SQL parity', async () => {
  const overlappingDrugs = [
    'DRUG_ERA_ID,PERSON_ID,DRUG_CONCEPT_ID,DRUG_ERA_START_DATE,DRUG_ERA_END_DATE,DRUG_EXPOSURE_COUNT',
    '1,1,1118084,2020-01-15,2020-04-15,1',
    '2,1,1118084,2020-03-01,2020-06-01,1', // overlaps era 1 for person 1
    '3,2,1118084,2020-03-01,2020-06-01,1',
  ].join('\n');
  const condWithPreObs = [
    'CONDITION_OCCURRENCE_ID,PERSON_ID,CONDITION_CONCEPT_ID,CONDITION_START_DATE,CONDITION_END_DATE,CONDITION_TYPE_CONCEPT_ID',
    '101,1,201826,2019-10-01,2019-10-01,32020', // inside obs period for person 1
    '102,2,201826,2010-01-01,2010-01-01,32020', // BEFORE 2018 obs_start for person 2
  ].join('\n');

  // 1) ATLAS AT_MOST 0 exclusion + IgnoreObservationPeriod default (false) + falsy ConditionTypeExclude + RestrictVisit warning
  const excludeCirce = {
    ConceptSets: [
      { id: 0, name: 'Celecoxib', expression: { items: [{ concept: { CONCEPT_ID: 1118084 }, includeDescendants: false, isExcluded: false }] } },
      { id: 1, name: 'T2DM', expression: { items: [{ concept: { CONCEPT_ID: 201826 }, includeDescendants: false, isExcluded: false }] } },
    ],
    PrimaryCriteria: {
      CriteriaList: [{ DrugEra: { CodesetId: 0, First: true } }],
      ObservationWindow: { PriorDays: 365, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    InclusionRules: [
      {
        name: 'No prior T2DM in observation period',
        expression: {
          Type: 'AT_MOST',
          Count: 0,
          CriteriaList: [
            {
              Criteria: { ConditionOccurrence: { CodesetId: 1, ConditionTypeExclude: false } },
              StartWindow: { Start: { Days: null, Coeff: -1 }, End: { Days: 0, Coeff: 1 } },
              Occurrence: { Type: 2, Count: 1 },
              RestrictVisit: true,
            },
          ],
        },
      },
    ],
  };
  const b1 = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DRUG_ERA.csv': overlappingDrugs, 'CONDITION_OCCURRENCE.csv': condWithPreObs }),
    makeCsvFile('excl.json', JSON.stringify(excludeCirce)),
  ]);
  const r1 = buildOmopCohort(b1, { entryConceptIds: '' });
  // Person 1 excluded (2019 T2DM inside obs period); Person 2 KEPT (2010 T2DM is outside 2018 obs period!)
  assert.deepEqual(r1.rows.map(r => r[1]), ['2']);
  assert.match(r1.sql, /hist_rn = 1/);
  assert.match(r1.sql, /AND NOT \(\(/);
  assert.match(r1.sql, /BETWEEN q\.observation_period_start_date AND q\.observation_period_end_date/);
  assert.ok(r1.details.warnings.some(w => /RestrictVisit/i.test(w)));
  assert.ok(!r1.details.warnings.some(w => /ConditionTypeExclude/i.test(w)));

  // 2) Same rule with IgnoreObservationPeriod: true excludes Person 2 as well
  const ignoreObsCirce = structuredClone(excludeCirce);
  ignoreObsCirce.InclusionRules[0].expression.CriteriaList[0].IgnoreObservationPeriod = true;
  const b2 = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DRUG_ERA.csv': overlappingDrugs, 'CONDITION_OCCURRENCE.csv': condWithPreObs }),
    makeCsvFile('excl_ignore.json', JSON.stringify(ignoreObsCirce)),
  ]);
  const r2 = buildOmopCohort(b2, { entryConceptIds: '' });
  assert.equal(r2.count, 0);

  // 3) PrimaryCriteriaLimit: All + QualifiedLimit: All + ExpressionLimit: First vs All (era collapse) + Last
  const allEventsCirce = {
    ConceptSets: [{ id: 0, name: 'Celecoxib', expression: { items: [{ concept: { CONCEPT_ID: 1118084 }, includeDescendants: false, isExcluded: false }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ DrugEra: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'All' },
    },
    QualifiedLimit: { Type: 'All' },
    ExpressionLimit: { Type: 'All' },
    EndStrategy: { DateOffset: { DateField: 'EndDate', Offset: 0 } },
  };
  const bAll = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DRUG_ERA.csv': overlappingDrugs }),
    makeCsvFile('all.json', JSON.stringify(allEventsCirce)),
  ]);
  const rCollapse = buildOmopCohort(bAll, { entryConceptIds: '' });
  // Person 1's overlapping eras (Jan 15..Apr 15 + Mar 1..Jun 1) collapse into ONE era Jan 15..Jun 1
  const p1Rows = rCollapse.rows.filter(r => r[1] === '1');
  assert.equal(p1Rows.length, 1);
  assert.equal(p1Rows[0][2], '2020-01-15');
  assert.equal(p1Rows[0][3], '2020-06-01');

  // ExpressionLimit: First returns earliest era for Person 1 (end Apr 15)
  const exprFirstCirce = structuredClone(allEventsCirce);
  exprFirstCirce.ExpressionLimit = { Type: 'First' };
  const bFirst = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DRUG_ERA.csv': overlappingDrugs }),
    makeCsvFile('first.json', JSON.stringify(exprFirstCirce)),
  ]);
  const rFirst = buildOmopCohort(bFirst, { entryConceptIds: '' });
  assert.equal(rFirst.rows.find(r => r[1] === '1')[3], '2020-04-15');

  // PrimaryCriteriaLimit: Last returns latest era for Person 1 (start Mar 1)
  const primLastCirce = structuredClone(allEventsCirce);
  primLastCirce.PrimaryCriteria.PrimaryCriteriaLimit = { Type: 'Last' };
  const bLast = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DRUG_ERA.csv': overlappingDrugs }),
    makeCsvFile('last.json', JSON.stringify(primLastCirce)),
  ]);
  const rLast = buildOmopCohort(bLast, { entryConceptIds: '' });
  assert.equal(rLast.rows.find(r => r[1] === '1')[2], '2020-03-01');
});

test('patient timeline keeps Day 0 invariant across domain filters and respects cohortDefinitionId', async () => {
  const cohortCsv = [
    'cohort_definition_id,subject_id,cohort_start_date,cohort_end_date',
    '1,1,2020-01-15,2020-06-01',
    '2,1,2020-03-01,2020-06-01',
  ].join('\n');
  const bundle = await loadOmopFiles([makeSyntheticOmopBundle({ 'COHORT.csv': cohortCsv })]);
  assert.deepEqual(listPersonIds(bundle.tables), ['1', '2', '3', '4']);

  // Filtering to Measurement must keep Day 0 from earliest unfiltered event / cohort, not shift Day 0 to measurement date
  const tlAll = buildPatientTimeline(bundle, { personId: '1', indexConceptId: '1118084', domains: 'all' });
  const tlCond = buildPatientTimeline(bundle, { personId: '1', indexConceptId: '1118084', domains: 'Condition' });
  assert.equal(tlAll.details.indexDate, '2020-01-15');
  assert.equal(tlCond.details.indexDate, '2020-01-15');
  assert.equal(tlCond.rows.find(r => r[4] === '192671')[0], 46);

  // Explicit cohortDefinitionId selects cohort 2's Day 0 (2020-03-01)
  const tlCohort2 = buildPatientTimeline(bundle, { personId: '1', cohortDefinitionId: '2' });
  assert.equal(tlCohort2.details.indexDate, '2020-03-01');
  assert.throws(() => buildPatientTimeline(bundle, { personId: '9999' }), /not found/);
});

test('cohort Table 1 computes 17-group Charlson hierarchy, death/obs censoring, baseline-only SMDs and suppression', async () => {
  assert.equal(Number(continuousSmd([10, 12], [10, 12]).toFixed(4)), 0);
  assert.ok(binarySmd(0.8, 0.2) > 1.0);
  // Perfect separation yields ±Infinity, not 0
  assert.equal(continuousSmd([10, 10], [20, 20]), -Infinity);
  assert.equal(binarySmd(1, 0), Infinity);

  const deathCsv = [
    'PERSON_ID,DEATH_DATE,DEATH_TYPE_CONCEPT_ID',
    '2,2020-04-01,38003569',
  ].join('\n');
  const extraCond = [
    'CONDITION_OCCURRENCE_ID,PERSON_ID,CONDITION_CONCEPT_ID,CONDITION_START_DATE,CONDITION_END_DATE,CONDITION_TYPE_CONCEPT_ID',
    '100,1,80180,2019-06-01,2019-06-01,32020',
    '101,1,201826,2019-10-01,2019-10-01,32020', // DM uncomplicated (weight 1)
    '102,1,443767,2019-11-01,2019-11-01,32020', // DM with chronic complications (weight 2 -> overrides weight 1!)
    '103,1,443392,2019-12-01,2019-12-01,32020', // Any malignancy (weight 2)
    '104,1,432851,2019-12-15,2019-12-15,32020', // Metastatic solid tumor (weight 6 -> overrides weight 2!)
    '105,1,192671,2020-03-01,2020-03-05,32020', // GI bleed outcome at day 46
    '106,2,80180,2019-11-01,2019-11-01,32020',
    '107,3,80180,2019-12-01,2019-12-01,32020',
    '108,4,192671,2020-07-01,2020-07-04,32020',
  ].join('\n');
  const bundle = await loadOmopFiles([
    makeSyntheticOmopBundle({ 'DEATH.csv': deathCsv, 'CONDITION_OCCURRENCE.csv': extraCond }),
  ]);

  const t1 = buildCohortTable1(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    lookbackDays: 365,
    followUpDays: 365,
  });
  assert.equal(t1.details.targetN, '2');
  assert.equal(t1.details.comparatorN, '2');
  // Person 1 Charlson: DM w/ complications (2) + metastatic tumor (6) = 8 (not 1+2+2+6=11!)
  const p1 = t1.rows.find(r => r[0] === '1');
  assert.equal(p1[12], 8);
  assert.equal(p1[13], 46);
  assert.equal(p1[14], 1);
  assert.equal(p1[16], 'outcome');
  // Person 2 died on 2020-04-01 (31 days after 2020-03-01 index) -> censored at death
  const p2 = t1.rows.find(r => r[0] === '2');
  assert.equal(p2[13], 31);
  assert.equal(p2[15], 1);
  assert.equal(p2[16], 'death');
  // Outcome rows must NOT appear in baseline Love plot
  assert.ok(!t1.plot.items.some(it => /Outcome|Follow-up/i.test(it.label)));

  // lookbackDays: 0 must be respected (not defaulted to 365)
  const lb0 = buildCohortTable1(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    lookbackDays: 0,
    followUpDays: 365,
  });
  assert.equal(lb0.rows.find(r => r[0] === '1')[8], 0); // 0 prior conditions on exact index day

  // Small-cell suppression masks arm counts, continuous summaries and SMDs
  const supp = buildCohortTable1(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    minCellCount: 5,
  });
  assert.equal(supp.stats['Target N'], '<5');
  assert.equal(supp.stats['Max Baseline |SMD|'], '—');
  assert.equal(supp.plot, null);
});
