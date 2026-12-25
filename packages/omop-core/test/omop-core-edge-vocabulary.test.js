import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { evaluateOmopDqd } from '../src/dqd.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { loadAresBundle, runAresExplorer } from '../src/ares-explorer.js';
import { runEtlDesigner } from '../src/etl-designer.js';
import { exploreVocabulary } from '../src/vocab.js';
import { runAchillesExplorer } from '../src/achilles.js';
import { runOmopSketch } from '../src/sketch.js';
import { runVocabAudit } from '../src/vocab-audit.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeZipFile(name, entriesMap) {
  const payload = {};
  for (const [k, v] of Object.entries(entriesMap)) {
    payload[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  const zipped = zipSync(payload);
  return {
    name,
    arrayBuffer: async () => zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength),
  };
}

function makeComboVocabFiles() {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
    '21604254,hydrocodone and paracetamol,Drug,ATC,ATC 5th,,N02AJ22,1970-01-01,2099-12-31,',
    '21601855,atorvastatin and amlodipine,Drug,ATC,ATC 5th,,C10BX12,1970-01-01,2099-12-31,',
    '1174888,hydrocodone,Drug,RxNorm,Ingredient,S,5489,1970-01-01,2099-12-31,',
    '1125315,acetaminophen,Drug,RxNorm,Ingredient,S,161,1970-01-01,2099-12-31,',
    '1545958,atorvastatin,Drug,RxNorm,Ingredient,S,83367,1970-01-01,2099-12-31,',
    '1332418,amlodipine,Drug,RxNorm,Ingredient,S,17767,1970-01-01,2099-12-31,',
    '45576876,Type 2 diabetes,Condition,ICD10CM,4-char billing code,,E11.9,1970-01-01,2099-12-31,',
    '201826,Type 2 diabetes mellitus,Condition,SNOMED,Clinical Finding,S,44054006,1970-01-01,2099-12-31,',
  ].join('\n');
  const relCsv = [
    'concept_id_1,concept_id_2,relationship_id,valid_start_date,valid_end_date,invalid_reason',
    '21604254,1174888,Maps to,1970-01-01,2099-12-31,',
    '21604254,1125315,Maps to,1970-01-01,2099-12-31,',
    '21601855,1545958,Maps to,1970-01-01,2099-12-31,',
    '21601855,1332418,Maps to,1970-01-01,2099-12-31,',
    '45576876,201826,Maps to,1970-01-01,2099-12-31,',
  ].join('\n');
  return [makeFile('concept.csv', conceptCsv), makeFile('concept_relationship.csv', relCsv)];
}

test('DQD JSON with failed:0 and passed:0 is imported as PASS in omop-dqd and ares-explorer', async () => {
  const dqdJson = JSON.stringify({
    CheckResults: [
      { checkId: 'chk_1', category: 'Conformance', subcategory: 'Relational', cdmTableName: 'PERSON', passed: 0, failed: 0, isError: 0, notApplicable: 0, numViolatedRows: 0, numDenominatorRows: 100, pctViolatedRows: 0 },
      { checkId: 'chk_2', category: 'Completeness', subcategory: 'Value', cdmTableName: 'PERSON', passed: 0, failed: 0, isError: 0, notApplicable: 0, numViolatedRows: 0, numDenominatorRows: 100, pctViolatedRows: 0 },
      { checkId: 'chk_3', category: 'Plausibility', subcategory: 'Temporal', cdmTableName: 'DEATH', passed: 0, failed: 1, isError: 0, notApplicable: 0, numViolatedRows: 5, numDenominatorRows: 100, pctViolatedRows: 0.05 },
      { checkId: 'chk_legacy_fail', category: 'Completeness', subcategory: 'Value', cdmTableName: 'PERSON', passed: 0, numViolatedRows: 2, numDenominatorRows: 100, pctViolatedRows: 0.02 },
    ],
  });

  const bundle = await loadOmopFiles([makeFile('dqd_synpuf1k.json', dqdJson)]);
  const res = evaluateOmopDqd(bundle);
  assert.equal(res.details.passedCount, 2);
  assert.equal(res.details.failedCount, 2);
  assert.equal(res.stats['Pass Rate'], '50.0%');

  const aresZip = makeZipFile('ares_dqd_zero.zip', {
    'ReleaseA/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['1000'] } }),
    'ReleaseA/condition_treemap.json': JSON.stringify({
      CONCEPT_ID: [320128],
      CONCEPT_PATH: ['Circulatory||Hypertension'],
      NUM_PERSONS: [5],
      PERCENT_PERSONS: [0.5],
    }),
    'ReleaseA/dqd_results.json': JSON.stringify({
      CheckResults: [
        { checkId: 'chk_1', category: 'Conformance', passed: 0, failed: 0, isError: 0, notApplicable: 0 },
        { checkId: 'chk_2', category: 'Completeness', passed: 0, failed: 0, isError: 0, notApplicable: 0 },
      ],
    }),
    'ReleaseB/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['1000'] } }),
    'ReleaseB/condition_treemap.json': JSON.stringify({
      CONCEPT_ID: [320128],
      CONCEPT_PATH: ['Circulatory||Hypertension'],
      NUM_PERSONS: [55],
      PERCENT_PERSONS: [5.5],
    }),
  });
  const aresRes = runAresExplorer(await loadAresBundle([aresZip]), { minCellCount: 0 });
  assert.equal(aresRes.rows[0][8], '100.0%');
  assert.equal(aresRes.rows[0][9], '0 / 2');
  // Treemap with PERCENT_PERSONS=0.5 (already in %) uses NUM_PERSONS/persons = 0.5%, not 50%
  assert.equal(aresRes.details.topPrevalenceDrift[0].minPct, 0.5);
  assert.equal(aresRes.details.topPrevalenceDrift[0].maxPct, 5.5);
  assert.equal(aresRes.details.topPrevalenceDrift[0].spreadPct, 5);
});

test('DQD checks date datatypes and marks unevaluable temporal checks NOT_APPLICABLE', async () => {
  const personCsv = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1980,0,0`),
  ].join('\n');
  const obsCsv = [
    'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},2019-01-01,2022-12-31,44814724`),
  ].join('\n');
  const deathCsv = [
    'person_id,death_date',
    '1,2021-06-01',
    '2,2021-06-01',
  ].join('\n');

  // 1. ISO dates: 2 inverted out of 6 filled end dates, 4 empty end dates; 2 of 10 rows have a death date
  const isoCondCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    '1,1,201,2020-02-01,2020-01-01,32817',
    '2,2,201,2020-02-01,2020-01-01,32817',
    '3,3,201,2020-01-01,2020-01-05,32817',
    '4,4,201,2020-01-01,2020-01-05,32817',
    '5,5,201,2020-01-01,2020-01-05,32817',
    '6,6,201,2020-01-01,2020-01-05,32817',
    '7,7,201,2020-01-01,,32817',
    '8,8,201,2020-01-01,,32817',
    '9,9,201,2020-01-01,,32817',
    '10,10,201,2020-01-01,,32817',
  ].join('\n');
  const isoRes = evaluateOmopDqd(await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('observation_period.csv', obsCsv),
    makeFile('death.csv', deathCsv),
    makeFile('condition_occurrence.csv', isoCondCsv),
  ]));
  const isoById = new Map(isoRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(isoById.get('datatype_date_condition_occurrence_condition_start_date').status, 'PASS');
  assert.equal(isoById.get('datatype_date_condition_occurrence_condition_start_date').total, '10');
  assert.equal(isoById.get('datatype_date_condition_occurrence_condition_end_date').status, 'PASS');
  assert.equal(isoById.get('datatype_date_condition_occurrence_condition_end_date').total, '6');
  assert.equal(isoById.get('temporal_order_condition_occurrence').status, 'FAIL');
  assert.equal(isoById.get('temporal_order_condition_occurrence').violated, '2');
  assert.equal(isoById.get('temporal_order_condition_occurrence').total, '6');
  assert.equal(isoById.get('temporal_birth_condition_occurrence').status, 'PASS');
  assert.equal(isoById.get('temporal_birth_condition_occurrence').total, '10');
  assert.equal(isoById.get('temporal_death_condition_occurrence').status, 'PASS');
  assert.equal(isoById.get('temporal_death_condition_occurrence').total, '2');
  assert.equal(isoById.get('temporal_obs_period_condition_occurrence').status, 'PASS');
  assert.equal(isoById.get('temporal_obs_period_condition_occurrence').total, '10');

  // 2. Unreadable D-MON-YY dates: date datatype checks FAIL; temporal checks are NOT_APPLICABLE (excluded from pass rate)
  const badDateCondCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},201,01-JAN-20,05-JAN-20,32817`),
  ].join('\n');
  const badRes = evaluateOmopDqd(await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('observation_period.csv', obsCsv),
    makeFile('death.csv', deathCsv),
    makeFile('condition_occurrence.csv', badDateCondCsv),
  ]));
  const badById = new Map(badRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(badById.get('datatype_date_condition_occurrence_condition_start_date').status, 'FAIL');
  assert.equal(badById.get('datatype_date_condition_occurrence_condition_start_date').violated, '10');
  assert.equal(badById.get('datatype_date_condition_occurrence_condition_start_date').total, '10');
  assert.equal(badById.get('datatype_date_condition_occurrence_condition_end_date').status, 'FAIL');
  assert.equal(badById.get('temporal_order_condition_occurrence').status, 'NOT_APPLICABLE');
  assert.equal(badById.get('temporal_order_condition_occurrence').total, '0');
  assert.equal(badById.get('temporal_birth_condition_occurrence').status, 'NOT_APPLICABLE');
  assert.equal(badById.get('temporal_death_condition_occurrence').status, 'NOT_APPLICABLE');
  assert.equal(badById.get('temporal_obs_period_condition_occurrence').status, 'NOT_APPLICABLE');
  assert.equal(badRes.details.notApplicableCount, 4);

  // 3. Empty end dates: start date datatype PASS, end date datatype NOT_APPLICABLE, temporal_order NOT_APPLICABLE
  const emptyEndCondCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},201,2020-01-01,,32817`),
  ].join('\n');
  const emptyEndRes = evaluateOmopDqd(await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('condition_occurrence.csv', emptyEndCondCsv),
  ]));
  const emptyById = new Map(emptyEndRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(emptyById.get('datatype_date_condition_occurrence_condition_start_date').status, 'PASS');
  assert.equal(emptyById.get('datatype_date_condition_occurrence_condition_end_date').status, 'NOT_APPLICABLE');
  assert.equal(emptyById.get('temporal_order_condition_occurrence').status, 'NOT_APPLICABLE');
  assert.equal(emptyById.get('temporal_birth_condition_occurrence').status, 'PASS');

  // 4. Partial observation_period coverage: 60 people, 30 with a period -> FAIL 30/60
  const person60Csv = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 60 }, (_, i) => `${i + 1},8532,1980,0,0`),
  ].join('\n');
  const obs30Csv = [
    'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
    ...Array.from({ length: 30 }, (_, i) => `${i + 1},${i + 1},2019-01-01,2022-12-31,44814724`),
  ].join('\n');
  const cond60Csv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    ...Array.from({ length: 60 }, (_, i) => `${i + 1},${i + 1},201,2020-01-01,2020-01-05,32817`),
  ].join('\n');
  const partialObsRes = evaluateOmopDqd(await loadOmopFiles([
    makeFile('person.csv', person60Csv),
    makeFile('observation_period.csv', obs30Csv),
    makeFile('condition_occurrence.csv', cond60Csv),
  ]));
  const partialObsById = new Map(partialObsRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(partialObsById.get('temporal_obs_period_condition_occurrence').status, 'FAIL');
  assert.equal(partialObsById.get('temporal_obs_period_condition_occurrence').violated, '30');
  assert.equal(partialObsById.get('temporal_obs_period_condition_occurrence').total, '60');
});

test('code-mapper emits one row per standard target for multi-target Maps to relationships', async () => {
  const codesCsv = [
    'source_code,source_code_description,source_vocabulary_id,frequency',
    'N02AJ22,hydrocodone and paracetamol,ATC,25',
    'C10BX12,atorvastatin and amlodipine,ATC,30',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('multi.csv', codesCsv), ...makeComboVocabFiles()]);
  const res = mapSourceCodes(bundle, { minCellCount: 0 });

  const n02Targets = res.rows.filter(r => r[0] === 'N02AJ22').map(r => r[7]).sort((a, b) => a - b);
  assert.deepEqual(n02Targets, [1125315, 1174888]);
  const c10Targets = res.rows.filter(r => r[0] === 'C10BX12').map(r => r[7]).sort((a, b) => a - b);
  assert.deepEqual(c10Targets, [1332418, 1545958]);
  const stcmLines = res.stcmCsv.trim().split('\n').slice(1);
  assert.equal(stcmLines.length, 4);
  assert.match(res.note, /multiple standard concepts/i);
});

test('Ares Explorer reads AresIndexer CSVs and row-oriented JSONs, and warns on non-Ares zips', async () => {
  const aresZip = makeZipFile('ares_indexer.zip', {
    'SYNTH-A/20240101/cdmsource.csv': 'cdm_source_name,cdm_version,cdm_release_date,vocabulary_version\nSynth A,5.4,2024-01-01,v5.0\n',
    'SYNTH-A/20240101/person.json': JSON.stringify({
      SUMMARY: [
        { ATTRIBUTE_NAME: 'Source name', ATTRIBUTE_VALUE: 'Synth A' },
        { ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: '1000' },
      ],
      GENDER_DATA: [
        { CONCEPT_ID: 8532, CONCEPT_NAME: 'FEMALE', COUNT_VALUE: 520 },
        { CONCEPT_ID: 8507, CONCEPT_NAME: 'MALE', COUNT_VALUE: 480 },
      ],
    }),
    'SYNTH-A/20240101/observationperiod.json': JSON.stringify({
      OBSERVATION_LENGTH_STATS: [{ MIN_VALUE: 10, MAX_VALUE: 1000, MEDIAN_VALUE: 365 }],
    }),
    'SYNTH-A/20240101/records-by-domain.csv': 'domain,count_records\nCondition,5000\nDrug,3000\n',
    'SYNTH-A/20240101/domain-summary-condition_occurrence.csv': 'concept_id,concept_name,num_persons,percent_persons\n320128,Essential hypertension,400,0.4\n',
    'SYNTH-B/20240101/cdmsource.csv': 'cdm_source_name,cdm_version,cdm_release_date,vocabulary_version\nSynth B,5.3,2024-01-01,v5.0\n',
    'SYNTH-B/20240101/person.json': JSON.stringify({
      SUMMARY: [{ ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: '2000' }],
      GENDER_DATA: [
        { CONCEPT_ID: 8532, CONCEPT_NAME: 'FEMALE', COUNT_VALUE: 1000 },
        { CONCEPT_ID: 8507, CONCEPT_NAME: 'MALE', COUNT_VALUE: 1000 },
      ],
    }),
    'SYNTH-B/20240101/observationperiod.json': JSON.stringify({
      OBSERVATION_LENGTH_STATS: [{ MIN_VALUE: 0, MAX_VALUE: 900, INTERVAL_SIZE: 30 }],
      OBSERVATION_LENGTH_DATA: [
        { INTERVAL_INDEX: 0, COUNT_VALUE: 200 },
        { INTERVAL_INDEX: 10, COUNT_VALUE: 1000 },
        { INTERVAL_INDEX: 20, COUNT_VALUE: 800 },
      ],
    }),
    'SYNTH-B/20240101/records-by-domain.csv': 'domain,count_records\nCondition,12000\nDrug,8000\n',
    'SYNTH-B/20240101/domain-summary-condition_occurrence.csv': 'concept_id,concept_name,num_persons,percent_persons\n320128,Essential hypertension,1200,0.6\n',
  });
  const res = runAresExplorer(await loadAresBundle([aresZip]), { minCellCount: 5 });
  assert.equal(res.stats['Network Persons'], '3000');
  assert.equal(res.stats['Shared Concepts Tracked'], 1);
  const rowA = res.rows.find(r => r[0] === 'SYNTH-A/20240101');
  assert.equal(rowA[2], 'v5.4');
  assert.equal(rowA[4], '1000');
  assert.equal(rowA[5], '52.0%');
  assert.equal(rowA[6], '365 d');
  assert.equal(rowA[7], '8.0');
  const rowB = res.rows.find(r => r[0] === 'SYNTH-B/20240101');
  assert.equal(rowB[6], '315 d');

  const nonAresZip = makeZipFile('raw_omop.zip', {
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n1,8532,1980\n',
    'condition_occurrence.csv': 'condition_occurrence_id,person_id,condition_concept_id\n1,1,320128\n',
  });
  const nonAresRes = runAresExplorer(await loadAresBundle([nonAresZip]), { minCellCount: 5 });
  assert.equal(nonAresRes.stats['Network Persons'], '—');
  assert.ok(nonAresRes.details.warnings.length > 0);
  assert.match(nonAresRes.note, /no recognized Ares/i);
});

test('Ares Explorer loads release archives with >1024 per-concept drilldown entries', async () => {
  const manyEntries = {
    'NJ/20240101/cdmsource.csv': 'cdm_source_name,cdm_version,cdm_release_date\nNJ,5.4,2024-01-01\n',
    'NJ/20240101/person.json': JSON.stringify({ SUMMARY: [{ ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: '500' }] }),
  };
  for (let i = 0; i < 1105; i += 1) {
    manyEntries[`NJ/20240101/concepts/concept_${i}.json`] = `{"CONCEPT_ID":[${i}]}`;
  }
  const njZip = makeZipFile('ares_NJ.zip', manyEntries);
  const njRes = runAresExplorer(await loadAresBundle([njZip]), { minCellCount: 5 });
  assert.equal(njRes.stats['Network Persons'], '500');
});

test('ETL Designer avoids ROW_NUMBER on foreign keys, filters deathdate IS NOT NULL, and places PK ROW_NUMBER outside UNION ALL', async () => {
  const patientsCsv = [
    'Id,BIRTHDATE,DEATHDATE,GENDER,HEALTHCARE_EXPENSES',
    'p1,1980-01-01,2022-05-01,F,1000',
    'p2,1985-02-02,,M,500',
    'p3,1990-03-03,,F,200',
    'p4,1975-04-04,,M,800',
    'p5,1965-05-05,,F,900',
  ].join('\n');
  const encountersCsv = [
    'Id,PATIENT,START,STOP,TOTAL_CLAIM_COST',
    'e1,p1,2022-01-01,2022-01-02,400',
    'e2,p2,2022-02-01,2022-02-02,300',
    'e3,p3,2022-03-01,2022-03-02,250',
    'e4,p4,2022-04-01,2022-04-02,150',
    'e5,p5,2022-05-01,2022-05-02,500',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('patients.csv', patientsCsv),
    makeFile('encounters.csv', encountersCsv),
  ]);
  const res = runEtlDesigner(bundle, { targetCdmVersion: '5.5', minCellCount: 0 });

  const deathSection = res.dbtSql.split('-- model: models/omop/death.sql')[1].split('-- model:')[0];
  assert.ok(!/ROW_NUMBER\(\)\s+OVER\s*\(\)\s+AS\s+"person_id"/i.test(deathSection));
  assert.match(deathSection, /"id"\s+AS\s+"person_id"/);
  assert.match(deathSection, /WHERE\s+"deathdate"\s+IS\s+NOT\s+NULL/i);

  const costSection = res.dbtSql.split('-- model: models/omop/cost.sql')[1].split('-- model:')[0];
  assert.ok(!/ROW_NUMBER\(\)\s+OVER\s*\(\)\s+AS\s+"cost_event_id"/i.test(costSection));
  assert.match(costSection, /NULL\s+AS\s+"cost_event_id"/);
  const costIdRowNums = costSection.match(/ROW_NUMBER\(\)\s+OVER\s*\(\)\s+AS\s+"cost_id"/gi) ?? [];
  assert.equal(costIdRowNums.length, 1);
  assert.match(costSection, /WITH\s+combined\s+AS\s*\(/i);
});

test('vocab explorer exports all resolved concepts in ATLAS conceptSetJson', async () => {
  const rows = ['concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason'];
  for (let i = 1; i <= 75; i += 1) {
    rows.push(`${i},Blood test ${i},Measurement,LOINC,Lab Test,S,B-${i},1970-01-01,2099-12-31,`);
  }
  const bundle = await loadOmopFiles([makeFile('concept.csv', rows.join('\n'))]);
  const res = exploreVocabulary(bundle, { query: 'blood' });
  assert.equal(res.count, 75);
  assert.equal(res.conceptSetJson.items.length, 75);
});

test('code-mapper skips concept_id 0 lookup when stock Athena CONCEPT.csv includes concept 0', async () => {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
    '0,No matching concept,Metadata,None,Undefined,,No matching concept,1970-01-01,2099-12-31,',
    '1147311,concept,Metadata,CDM,Table,S,CDM44,1970-01-01,2099-12-31,',
    '4149519,Glucose measurement,Measurement,SNOMED,Procedure,S,36048009,1970-01-01,2099-12-31,',
    '4299360,Cholesterol measurement,Measurement,SNOMED,Procedure,S,121868005,1970-01-01,2099-12-31,',
  ].join('\n');
  const codesOnlyCsv = [
    'source_code,frequency',
    'Glucose,9',
    'Cholesterol,8',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('codes_only.csv', codesOnlyCsv),
    makeFile('concept.csv', conceptCsv),
  ]);
  const res = mapSourceCodes(bundle, { minCellCount: 0 });
  const glucose = res.rows.find(r => r[0] === 'Glucose');
  const chol = res.rows.find(r => r[0] === 'Cholesterol');
  assert.equal(glucose[4], 'SUGGESTED');
  assert.equal(glucose[7], 4149519);
  assert.equal(chol[4], 'SUGGESTED');
  assert.equal(chol[7], 4299360);
});

test('Achilles includes date-shifted birth years >2100 and observation years >2030', async () => {
  const personCsv = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    '1,8532,2080,8527,38003564',
    '2,8507,2125,8527,38003564',
    '3,8532,2150,8527,38003564',
  ].join('\n');
  const obsCsv = [
    'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
    '1,1,2140-01-01,2142-12-31,44814724',
    '2,2,2175-01-01,2176-12-31,44814724',
    '3,3,2190-01-01,2190-12-31,44814724',
  ].join('\n');
  const shiftedBundle = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('observation_period.csv', obsCsv),
  ]);
  const shiftedRes = runAchillesExplorer(shiftedBundle, { minCellCount: 0 });
  const a3Rows = shiftedRes.rows.filter(r => r[0] === 3);
  const a3Sum = a3Rows.reduce((s, r) => s + Number(r[4]), 0);
  assert.equal(a3Sum, 3);
  const a109Rows = shiftedRes.rows.filter(r => r[0] === 109);
  assert.ok(a109Rows.length >= 6);
});

test('OmopSketch reports Not assessable / WARNING when concepts are absent from loaded concept table', async () => {
  const persons = ['person_id,gender_concept_id,year_of_birth'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id'];
  const drugs = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id'];
  for (let i = 1; i <= 20; i += 1) {
    persons.push(`${i},8532,1980`);
    ops.push(`${i},${i},2020-01-01,2022-12-31`);
    conds.push(`${i},${i},999999,2021-01-01,32817`);
    const drugCid = i <= 5 ? 1001 : (i <= 10 ? 1002 : 888888);
    drugs.push(`${i},${i},${drugCid},2021-01-01,2021-01-10,32817`);
  }
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date',
    '1001,Std Drug,Drug,RxNorm,Ingredient,S,1,1970-01-01,2099-12-31',
    '1002,NonStd Drug,Drug,NDC,11-digit NDC,,2,1970-01-01,2099-12-31',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('person.csv', persons.join('\n')),
    makeFile('observation_period.csv', ops.join('\n')),
    makeFile('condition_occurrence.csv', conds.join('\n')),
    makeFile('drug_exposure.csv', drugs.join('\n')),
    makeFile('concept.csv', conceptCsv),
  ]);
  const res = runOmopSketch(bundle, { minCellCount: 5 });
  const condRow = res.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(condRow[6], 'Not assessable');
  assert.equal(condRow[9], 'WARNING');
  assert.match(condRow[10], /100\.0%.*not found/i);

  const drugRow = res.rows.find(r => r[0] === 'drug_exposure');
  assert.equal(drugRow[6], '50.0%');
  assert.equal(drugRow[9], 'WARNING');
  assert.match(drugRow[10], /50\.0%.*not found/i);
});

test('vocab-audit marks Standard & Valid as Not assessable without concept table and warns in CSV and note', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},320128,2022-01-01`),
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('condition_occurrence.csv', condCsv)]);
  const res = runVocabAudit(bundle, { minCellCount: 5 });

  assert.equal(res.stats['Standard & Valid'], 'Not assessable');
  assert.ok(!/active, standard, and domain-aligned/i.test(res.note));
  assert.match(res.note, /concept table/i);
  assert.equal(res.plot, null);
  assert.equal(res.rows[0][4], 'NOT_ASSESSABLE');
  assert.match(res.csv, /NOT_ASSESSABLE/);
  assert.match(res.csv, /LOAD_ATHENA_VOCAB/);
});

test('Achilles uses record total for x01/119 analyses, keeps person shares on 101/402, and tracks suppressed imported rows', async () => {
  const impCsv = [
    'analysis_id,stratum_1,count_value',
    '1,,100',
    '101,35,40',
    '118,,5',
    '119,44814724,120',
    '119,32817,80',
    '209,,4',
    '221,2020,40',
    '400,4281516,80',
    '401,4281516,400',
    '401,40481087,100',
    '402,202001,25',
    '409,,6',
    '420,202001,250',
    '701,1118084,300',
    '1101,CA,18',
    '2003,,70',
  ].join('\n');
  const impRes = runAchillesExplorer(await loadOmopFiles([makeFile('achilles_results.csv', impCsv)]), { minCellCount: 0 });
  const r101 = impRes.rows.find(r => r[0] === 101 && r[2] === '35');
  const r118 = impRes.rows.find(r => r[0] === 118);
  const r119a = impRes.rows.find(r => r[0] === 119 && r[2] === '44814724');
  const r119b = impRes.rows.find(r => r[0] === 119 && r[2] === '32817');
  const r209 = impRes.rows.find(r => r[0] === 209);
  const r221 = impRes.rows.find(r => r[0] === 221 && r[2] === '2020');
  const r400 = impRes.rows.find(r => r[0] === 400 && r[2] === '4281516');
  const r401a = impRes.rows.find(r => r[0] === 401 && r[2] === '4281516');
  const r401b = impRes.rows.find(r => r[0] === 401 && r[2] === '40481087');
  const r402 = impRes.rows.find(r => r[0] === 402 && r[2] === '202001');
  const r409 = impRes.rows.find(r => r[0] === 409);
  const r420 = impRes.rows.find(r => r[0] === 420 && r[2] === '202001');
  const r701 = impRes.rows.find(r => r[0] === 701 && r[2] === '1118084');
  const r1101 = impRes.rows.find(r => r[0] === 1101 && r[2] === 'CA');
  const r2003 = impRes.rows.find(r => r[0] === 2003);
  assert.equal(r101[5], '40.0%');
  assert.equal(r118[5], '—');
  assert.equal(r119a[5], '60.0%');
  assert.equal(r119b[5], '40.0%');
  assert.equal(r209[5], '—');
  assert.equal(r221[5], '40.0%');
  assert.equal(r400[5], '80.0%');
  assert.equal(r401a[5], '80.0%');
  assert.equal(r401b[5], '20.0%');
  assert.equal(r402[5], '25.0%');
  assert.equal(r409[5], '—');
  assert.equal(r420[5], '—');
  assert.equal(r701[5], '100.0%');
  assert.equal(r1101[5], '18.0%');
  assert.equal(r2003[5], '70.0%');

  // Local Achilles birth-year exclusion warning must stay count-free when complement (1 valid) is suppressed
  const badYobPerson = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    '1,8532,1980,0,0',
    ...Array.from({ length: 99 }, (_, i) => `${i + 2},8532,0,0,0`),
  ].join('\n');
  const badYobRes = runAchillesExplorer(await loadOmopFiles([makeFile('person.csv', badYobPerson)]), { minCellCount: 5 });
  assert.match(badYobRes.note, /Excluded row\(s\) with year_of_birth outside 1800–3000/);
  assert.ok(!/Excluded 99 row\(s\)/.test(badYobRes.note));

  // Reversed proportion: 99 valid (1980) + 1 excluded (0) -> Analysis 3 row and chart must suppress 1980 so 100 - 99 cannot leak 1
  const oneBadYobPerson = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    '1,8532,0,0,0',
    ...Array.from({ length: 99 }, (_, i) => `${i + 2},8532,1980,0,0`),
  ].join('\n');
  const oneBadYobRes = runAchillesExplorer(await loadOmopFiles([makeFile('person.csv', oneBadYobPerson)]), { minCellCount: 5 });
  const r3_1980 = oneBadYobRes.rows.find(r => r[0] === 3 && r[2] === '1980');
  assert.equal(r3_1980[4], '[suppressed]');
  assert.equal(r3_1980[5], '—');
  assert.equal(oneBadYobRes.plot, null);
  assert.equal(oneBadYobRes.details.table, null);
  assert.match(oneBadYobRes.note, /Excluded row\(s\) with year_of_birth outside 1800–3000/);
  assert.ok(!/Excluded 1 row\(s\)/.test(oneBadYobRes.note));

  // Complementary-suppressed residual (8 excluded complements 2 born in 1990) must also hide dist N and exclusion count
  const compResidPerson = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 90 }, (_, i) => `${i + 1},8532,1980,0,0`),
    '91,8532,1990,0,0',
    '92,8532,1990,0,0',
    ...Array.from({ length: 8 }, (_, i) => `${i + 93},8532,0,0,0`),
  ].join('\n');
  const compResidRes = runAchillesExplorer(await loadOmopFiles([makeFile('person.csv', compResidPerson)]), { minCellCount: 5 });
  assert.equal(compResidRes.details.table, null);
  assert.match(compResidRes.note, /Excluded row\(s\) with year_of_birth outside 1800–3000/);
  assert.ok(!/Excluded 8 row\(s\)/.test(compResidRes.note));

  // 8 born in 1980 + 2 born in 1990 -> yobSup suppresses both; distribution mean (1982) must not leak the 2
  const split82Person = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 8 }, (_, i) => `${i + 1},8532,1980,0,0`),
    '9,8532,1990,0,0',
    '10,8532,1990,0,0',
  ].join('\n');
  const split82Res = runAchillesExplorer(await loadOmopFiles([makeFile('person.csv', split82Person)]), { minCellCount: 5 });
  assert.equal(split82Res.details.table, null);

  // Textual suppression marker (<5) in imported 401 must not be dropped or inflate visible row to 100.0%
  const supImpCsv = [
    'analysis_id,stratum_1,count_value',
    '1,,100',
    '401,4281516,30',
    '401,40481087,<5',
  ].join('\n');
  const supRes = runAchillesExplorer(await loadOmopFiles([makeFile('achilles_results.csv', supImpCsv)]), { minCellCount: 5 });
  const supVis = supRes.rows.find(r => r[0] === 401 && r[2] === '4281516');
  const supMask = supRes.rows.find(r => r[0] === 401 && r[2] === '40481087');
  assert.equal(supVis[4], '30');
  assert.equal(supVis[5], '—');
  assert.equal(supMask[4], '<5');
  assert.equal(supMask[5], '—');
});

test('ETL Designer rejects unknown target columns and reports unused mapping overrides', async () => {
  const patientsCsv = 'Id,BIRTHDATE,GENDER\np1,1980-01-01,F\np2,1985-02-02,M\np3,1990-03-03,F\np4,1975-04-04,M\np5,1965-05-05,F\n';
  const bundle = await loadOmopFiles([makeFile('patients.csv', patientsCsv)]);
  const overrideRes = runEtlDesigner(bundle, {
    targetCdmVersion: '5.5',
    minCellCount: 0,
    customMappingJson: JSON.stringify([
      { source_table: 'patients', source_column: 'id', omop_target_table: 'person', omop_target_column: 'nope' },
      { source_table: 'nosuch', source_column: 'x', omop_target_table: 'person', omop_target_column: 'person_id' },
      { source_table: 'patients', source_column: 'gender', omop_target_table: 'person', omop_target_column: 'gender_source_value' },
    ]),
  });
  assert.ok(!overrideRes.dbtSql.includes('"nope"'));
  assert.match(overrideRes.dbtSql, /"gender"\s+AS\s+"gender_source_value"/);
  assert.match(overrideRes.details.warning ?? '', /person\.nope/);
  assert.match(overrideRes.details.warning ?? '', /nosuch\.x/);
  assert.match(overrideRes.note, /person\.nope/);
  assert.match(overrideRes.note, /nosuch\.x/);
});

test('code-mapper preserves declared source_vocabulary_id in source_to_concept_map.csv', async () => {
  const codesCsv = [
    'source_code,source_code_description,source_vocabulary_id,frequency',
    'N02AJ22,hydrocodone and paracetamol,ATC,25',
    'E11.9,Type 2 diabetes,,10',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('codes.csv', codesCsv), ...makeComboVocabFiles()]);
  const res = mapSourceCodes(bundle, { minCellCount: 0, sourceVocabularyId: 'LOCAL_SOURCE' });
  const stcmLines = res.stcmCsv.trim().split('\n').slice(1);
  assert.ok(stcmLines.some(l => l.startsWith('N02AJ22,0,ATC,')));
  assert.ok(stcmLines.some(l => l.startsWith('E11.9,0,LOCAL_SOURCE,')));
});

test('code-mapper parses comma-formatted frequencies and warns on unreadable frequencies', async () => {
  const codesCsv = [
    'source_code,source_code_description,source_vocabulary_id,frequency',
    'N02AJ22,hydrocodone and paracetamol,ATC,25',
    'C10BX12,atorvastatin and amlodipine,ATC,"1,234"',
    'E11.9,Type 2 diabetes,ICD10CM,approx',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('codes.csv', codesCsv), ...makeComboVocabFiles()]);
  const res = mapSourceCodes(bundle, { minCellCount: 0 });
  assert.equal(res.rows[0][0], 'C10BX12');
  assert.equal(res.rows[0][3], '1234');
  assert.ok(res.details.warnings.some(w => /frequency/i.test(w)));
  assert.match(res.note, /frequency/i);

  // When minCellCount=5 applies, small invalid-frequency count must not be disclosed in warning or note
  const singleBadCsv = 'source_code,source_code_description,source_vocabulary_id,frequency\nE11.9,Type 2 diabetes,ICD10CM,approx\n';
  const supRes = mapSourceCodes(
    await loadOmopFiles([makeFile('single.csv', singleBadCsv), ...makeComboVocabFiles()]),
    { minCellCount: 5 },
  );
  assert.ok(supRes.details.warnings.some(w => /Some source row\(s\)/i.test(w)));
  assert.ok(!/\b1 source row\(s\)/i.test(supRes.note));
  assert.ok(!supRes.details.warnings.some(w => /\b1 source row\(s\)/i.test(w)));

  // 6 suggested codes where 1 maps to 2 targets -> stcmCount and count must be suppressed so 7 - 6 cannot leak 1
  const sixCodesCsv = [
    'source_code,source_code_description,source_vocabulary_id,frequency',
    'N02AJ22,hydrocodone and paracetamol,ATC,20',
    'E11.9,Type 2 diabetes,ICD10CM,15',
    'C1,Type 2 diabetes mellitus,LOCAL,14',
    'C2,hydrocodone,LOCAL,13',
    'C3,acetaminophen,LOCAL,12',
    'C4,atorvastatin,LOCAL,11',
  ].join('\n');
  const multiSupRes = mapSourceCodes(
    await loadOmopFiles([makeFile('six.csv', sixCodesCsv), ...makeComboVocabFiles()]),
    { minCellCount: 5 },
  );
  assert.equal(multiSupRes.details.multiTargetCodes, '[suppressed]');
  assert.equal(multiSupRes.details.stcmCount, '[suppressed]');
  assert.equal(multiSupRes.count, '[suppressed]');
});

test('DQD applies complementary suppression on evaluable denominators, rejects date suffixes, and handles empty observation_period', async () => {
  const person100 = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 100 }, (_, i) => `${i + 1},8532,1980,0,0`),
  ].join('\n');
  const cond100 = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    '1,1,201,2020-01-01T00:00:00+99:99,2020-01-05,32817',
    ...Array.from({ length: 99 }, (_, i) => `${i + 2},${i + 2},201,2020-01-10,2020-01-05,32817`),
  ].join('\n');
  const res = evaluateOmopDqd(
    await loadOmopFiles([makeFile('person.csv', person100), makeFile('condition_occurrence.csv', cond100)]),
    { minCellCount: 5 },
  );
  const byId = new Map(res.dqdJson.CheckResults.map(c => [c.checkId, c]));
  const dtStart = byId.get('datatype_date_condition_occurrence_condition_start_date');
  assert.equal(dtStart.status, 'FAIL');
  assert.equal(dtStart.violated, '<5');
  assert.equal(dtStart.total, '100');
  assert.equal(dtStart.pctViolated, null);
  // All 99 evaluable rows fail temporal_order -> violated AND total must both be [suppressed] in JSON and CSV
  assert.equal(byId.get('temporal_order_condition_occurrence').violated, '[suppressed]');
  assert.equal(byId.get('temporal_order_condition_occurrence').total, '[suppressed]');
  assert.equal(byId.get('temporal_order_condition_occurrence').pctViolated, null);
  assert.match(res.csv, /temporal_order_condition_occurrence,Plausibility,Temporal,condition_occurrence,FAIL,\[suppressed\],\[suppressed\],—/);
  assert.equal(byId.get('temporal_birth_condition_occurrence').violated, '[suppressed]');
  assert.equal(byId.get('temporal_birth_condition_occurrence').total, '[suppressed]');
  assert.equal(byId.get('temporal_birth_condition_occurrence').pctViolated, null);

  // Reversed proportion: 99 unreadable + 1 valid start date -> datatype check must mask 99 so 100 - 99 cannot leak 1 valid row
  const cond99Bad = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    '1,1,201,2020-01-01,2020-01-05,32817',
    ...Array.from({ length: 99 }, (_, i) => `${i + 2},${i + 2},201,01-JAN-20,2020-01-05,32817`),
  ].join('\n');
  const revRes = evaluateOmopDqd(
    await loadOmopFiles([makeFile('person.csv', person100), makeFile('condition_occurrence.csv', cond99Bad)]),
    { minCellCount: 5 },
  );
  const revById = new Map(revRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(revById.get('datatype_date_condition_occurrence_condition_start_date').violated, '[suppressed]');
  assert.equal(revById.get('datatype_date_condition_occurrence_condition_start_date').pctViolated, null);
  assert.equal(revById.get('temporal_birth_condition_occurrence').total, '<5');

  // Header-only observation_period table still runs coverage and temporal_obs_period checks
  const person10 = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1980,0,0`),
  ].join('\n');
  const emptyObs = 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id\n';
  const cond10 = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
    '1,1,201,2015-03-01 00:00:00 UTC,2015-03-05 00:00:00 GMT,32817',
    '2,2,201,2015-03-01 00:00:00+00,2015-03-05 00:00:00-05,32817',
    ...Array.from({ length: 8 }, (_, i) => `${i + 3},${i + 3},201,2020-01-01,2020-01-05,32817`),
  ].join('\n');
  const emptyObsRes = evaluateOmopDqd(
    await loadOmopFiles([
      makeFile('person.csv', person10),
      makeFile('observation_period.csv', emptyObs),
      makeFile('condition_occurrence.csv', cond10),
    ]),
    { minCellCount: 0 },
  );
  const emptyObsById = new Map(emptyObsRes.dqdJson.CheckResults.map(c => [c.checkId, c]));
  assert.equal(emptyObsById.get('datatype_date_condition_occurrence_condition_start_date').status, 'PASS');
  assert.equal(emptyObsById.get('datatype_date_condition_occurrence_condition_end_date').status, 'PASS');
  assert.equal(emptyObsById.get('temporal_order_condition_occurrence').status, 'PASS');
  assert.equal(emptyObsById.get('temporal_order_condition_occurrence').total, '10');
  assert.equal(emptyObsById.get('completeness_obs_period_coverage').status, 'FAIL');
  assert.equal(emptyObsById.get('completeness_obs_period_coverage').violated, '10');
  assert.equal(emptyObsById.get('temporal_obs_period_condition_occurrence').status, 'FAIL');
  assert.equal(emptyObsById.get('temporal_obs_period_condition_occurrence').violated, '10');
  assert.equal(emptyObsById.get('temporal_obs_period_condition_occurrence').total, '10');
});

test('Ares deduplicates mixed domain record counts, recomputes treemap pct from Achilles persons, and skips >2048 nested drilldowns', async () => {
  const mixedZip = makeZipFile('ares_mixed.zip', {
    'RelA/records-by-domain.csv': 'domain,count_records\nCondition,5000\n',
    'RelA/achilles_results.csv': 'analysis_id,stratum_1,count_value\n1,,1000\n401,320128,5000\n',
    'RelA/condition_treemap.json': JSON.stringify({
      CONCEPT_ID: [320128],
      CONCEPT_PATH: ['Circulatory||Hypertension'],
      NUM_PERSONS: [5],
      PERCENT_PERSONS: [0.5],
    }),
    'RelB/achilles_results.csv': 'analysis_id,stratum_1,count_value\n1,,1000\n401,320128,5000\n',
    'RelB/condition_treemap.json': JSON.stringify({
      CONCEPT_ID: [320128],
      CONCEPT_PATH: ['Circulatory||Hypertension'],
      NUM_PERSONS: [55],
      PERCENT_PERSONS: [5.5],
    }),
  });
  const mixedRes = runAresExplorer(await loadAresBundle([mixedZip]), { minCellCount: 0 });
  const relARow = mixedRes.rows.find(r => r[0] === 'RelA');
  assert.equal(relARow[7], '5.0');
  assert.equal(mixedRes.details.topPrevalenceDrift[0].minPct, 0.5);
  assert.equal(mixedRes.details.topPrevalenceDrift[0].maxPct, 5.5);
  assert.equal(mixedRes.details.topPrevalenceDrift[0].spreadPct, 5);

  // Nested drilldown folder (R/2_achilles_json/conditions/*) with >2048 files skipped before inflation
  const nestedEntries = {
    'R/2_achilles_json/person.json': JSON.stringify({ SUMMARY: [{ ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: '500' }] }),
  };
  for (let i = 0; i < 2100; i += 1) {
    nestedEntries[`R/2_achilles_json/conditions/cond_${i}.json`] = `{"CONCEPT_ID":[${i}]}`;
  }
  const nestedZip = makeZipFile('ares_nested.zip', nestedEntries);
  const nestedRes = runAresExplorer(await loadAresBundle([nestedZip]), { minCellCount: 5 });
  assert.equal(nestedRes.stats['Network Persons'], '500');

  // Blank count in records-by-domain.csv must not turn into 0 and block Achilles 401 fallback
  const blankFallbackZip = makeZipFile('ares_blank_rbd.zip', {
    'RelA/records-by-domain.csv': 'domain,count_records\nCondition,\n',
    'RelA/achilles_results.csv': 'analysis_id,stratum_1,count_value\n1,,100\n401,320128,150\n',
  });
  const blankFallbackRes = runAresExplorer(await loadAresBundle([blankFallbackZip]), { minCellCount: 0 });
  assert.equal(blankFallbackRes.rows[0][7], '1.5');

  // Negative/null gender counts stay unavailable (—); explicit 0 domain count stays 0.0 and plots in chart
  const edgeGenderZeroZip = makeZipFile('ares_gender_zero.zip', {
    'RelNeg/person.json': JSON.stringify({
      SUMMARY: [{ ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: 100 }],
      GENDER_DATA: [{ CONCEPT_ID: 8532, CONCEPT_NAME: 'FEMALE', COUNT_VALUE: -5 }],
    }),
    'RelNeg/records-by-domain.csv': 'domain,count_records\nCondition,0\n',
    'RelNull/person.json': JSON.stringify({
      SUMMARY: [{ ATTRIBUTE_NAME: 'Number of persons', ATTRIBUTE_VALUE: 100 }],
      GENDER_DATA: [{ CONCEPT_ID: 8532, CONCEPT_NAME: 'FEMALE', COUNT_VALUE: null }],
    }),
  });
  const edgeRes = runAresExplorer(
    await loadAresBundle([edgeGenderZeroZip]),
    { minCellCount: 5, metricFocus: 'records_per_person' },
  );
  const negRow = edgeRes.rows.find(r => r[0] === 'RelNeg');
  const nullRow = edgeRes.rows.find(r => r[0] === 'RelNull');
  assert.equal(negRow[5], '—');
  assert.equal(nullRow[5], '—');
  assert.equal(negRow[7], '0.0');
  assert.equal(nullRow[7], '—');
  assert.deepEqual(edgeRes.plot.items, [{ label: 'RelNeg', value: 0 }]);
});

test('ETL Designer enforces CDM version restrictions on overrides and generates outer PK for mixed UNION ALL branches', async () => {
  const specimensCsv = 'id,patient,encounter,code,date\ns1,p1,e1,123,2022-01-01\ns2,p2,e2,123,2022-01-02\n';
  const specBundle = await loadOmopFiles([makeFile('specimens.csv', specimensCsv)]);
  const ov = JSON.stringify([
    { source_table: 'specimens', source_column: 'encounter', omop_target_table: 'specimen', omop_target_column: 'visit_occurrence_id' },
  ]);
  const res54 = runEtlDesigner(specBundle, { targetCdmVersion: '5.4', minCellCount: 0, customMappingJson: ov });
  assert.ok(!res54.dbtSql.includes('"visit_occurrence_id"'));
  assert.match(res54.details.warning ?? '', /specimen\.visit_occurrence_id/);
  const res55 = runEtlDesigner(specBundle, { targetCdmVersion: '5.5', minCellCount: 0, customMappingJson: ov });
  assert.match(res55.dbtSql, /"encounter"\s+AS\s+"visit_occurrence_id"/);

  // Mixed PK coverage: encounters has id, visits does not -> single outer ROW_NUMBER PK, crosswalk in CTE, downstream FK NULL + warning
  const encCsv = 'id,patient,start,stop\ne1,p1,2022-01-01,2022-01-02\ne2,p2,2022-01-03,2022-01-04\n';
  const visCsv = 'patient,start,stop\np3,2022-02-01,2022-02-02\np4,2022-02-03,2022-02-04\n';
  const condCsv = 'patient,encounter,code,start\np1,e1,44054006,2022-01-01\np2,e2,44054006,2022-01-03\n';
  const mixedPkRes = runEtlDesigner(
    await loadOmopFiles([makeFile('encounters.csv', encCsv), makeFile('visits.csv', visCsv), makeFile('conditions.csv', condCsv)]),
    { targetCdmVersion: '5.5', minCellCount: 0 },
  );
  const visitSection = mixedPkRes.dbtSql.split('-- model: models/omop/visit_occurrence.sql')[1].split('-- model:')[0];
  assert.match(visitSection, /WITH\s+combined\s+AS\s*\(/i);
  assert.match(visitSection, /"_source_visit_occurrence_id"/);
  assert.match(visitSection, /ROW_NUMBER\(\)\s+OVER\s*\(\)\s+AS\s+"visit_occurrence_id"/i);
  assert.ok(!/NULL\s+AS\s+"visit_occurrence_id"/i.test(visitSection));
  const condSection = mixedPkRes.dbtSql.split('-- model: models/omop/condition_occurrence.sql')[1].split('-- model:')[0];
  assert.match(condSection, /NULL\s+AS\s+"visit_occurrence_id"/i);
  assert.ok(!/"encounter"\s+AS\s+"visit_occurrence_id"/i.test(condSection));
  assert.match(mixedPkRes.details.warning ?? '', /condition_occurrence\.visit_occurrence_id/);

  // Mixed person PK (patients has id, demographics does not) -> death.person_id must not emit raw "id"
  const patDeathCsv = 'id,gender,deathdate\np1,F,2022-05-01\np2,M,\n';
  const demoCsv = 'gender,birthdate\nF,1980-01-01\nM,1985-02-02\n';
  const mixedPersonRes = runEtlDesigner(
    await loadOmopFiles([makeFile('patients.csv', patDeathCsv), makeFile('demographics.csv', demoCsv)]),
    { targetCdmVersion: '5.5', minCellCount: 0 },
  );
  const deathSec = mixedPersonRes.dbtSql.split('-- model: models/omop/death.sql')[1].split('-- model:')[0];
  assert.match(deathSec, /NULL\s+AS\s+"person_id"/i);
  assert.ok(!/"id"\s+AS\s+"person_id"/i.test(deathSec));
  assert.match(mixedPersonRes.details.warning ?? '', /death\.person_id/);

  // Single-branch visits.csv without PK -> conditions.encounter must emit NULL AS visit_occurrence_id + warning
  const noPkVisitRes = runEtlDesigner(
    await loadOmopFiles([makeFile('visits.csv', visCsv), makeFile('conditions.csv', condCsv)]),
    { targetCdmVersion: '5.5', minCellCount: 0 },
  );
  const condSec2 = noPkVisitRes.dbtSql.split('-- model: models/omop/condition_occurrence.sql')[1].split('-- model:')[0];
  assert.match(condSec2, /NULL\s+AS\s+"visit_occurrence_id"/i);
  assert.ok(!/"encounter"\s+AS\s+"visit_occurrence_id"/i.test(condSec2));
  assert.match(noPkVisitRes.details.warning ?? '', /condition_occurrence\.visit_occurrence_id/);

  // Self-referencing FK (preceding_visit_occurrence_id) on mixed-PK visit_occurrence must emit NULL + crosswalk TODO
  const encPrevCsv = 'id,previous,patient,start,stop\ne1,,p1,2022-01-01,2022-01-02\ne2,e1,p1,2022-01-03,2022-01-04\n';
  const selfRefRes = runEtlDesigner(
    await loadOmopFiles([makeFile('encounters.csv', encPrevCsv), makeFile('visits.csv', visCsv)]),
    {
      targetCdmVersion: '5.5',
      minCellCount: 0,
      customMappingJson: JSON.stringify([
        { source_table: 'encounters', source_column: 'previous', omop_target_table: 'visit_occurrence', omop_target_column: 'preceding_visit_occurrence_id' },
      ]),
    },
  );
  const selfVisitSec = selfRefRes.dbtSql.split('-- model: models/omop/visit_occurrence.sql')[1].split('-- model:')[0];
  assert.match(selfVisitSec, /NULL\s+AS\s+"preceding_visit_occurrence_id"/i);
  assert.ok(!/"previous"\s+AS\s+"preceding_visit_occurrence_id"/i.test(selfVisitSec));
  assert.match(selfRefRes.details.warning ?? '', /visit_occurrence\.preceding_visit_occurrence_id/);
});

test('OmopSketch and vocab-audit handle missing concept table and includeUnmapped=false consistently', async () => {
  const personCsv = [
    'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1980,0,0`),
  ].join('\n');
  const obsCsv = [
    'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},2019-01-01,2022-12-31,44814724`),
  ].join('\n');
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},320128,2021-01-01,32817`),
  ].join('\n');
  const noVocabBundle = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('observation_period.csv', obsCsv),
    makeFile('condition_occurrence.csv', condCsv),
  ]);
  const skRes = runOmopSketch(noVocabBundle, { minCellCount: 5 });
  const condRow = skRes.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(condRow[6], 'Not assessable');
  assert.ok(!/Meets DARWIN EU network-readiness thresholds/i.test(condRow[10]));
  assert.match(condRow[10], /no concept table loaded/i);

  const vaRes = runVocabAudit(noVocabBundle, { minCellCount: 5, includeUnmapped: false });
  assert.ok(!/0 unmapped found/i.test(vaRes.note));
  assert.match(vaRes.note, /no vocabulary checks could be evaluated/i);
});
