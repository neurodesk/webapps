import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runUtilizationProfile } from '../src/utilization.js';
import { runSurvivalAnalysis } from '../src/survival.js';

const UTILIZATION_TABLES = new Set([
  'person',
  'visit_occurrence',
  'observation_period',
  'death',
  'cost',
  'concept',
  'concept_ancestor',
  'cdm_source',
]);

const SURVIVAL_TABLES = new Set([
  'person',
  'observation_period',
  'death',
  'drug_era',
  'drug_exposure',
  'condition_occurrence',
  'procedure_occurrence',
  'measurement',
  'observation',
  'visit_occurrence',
  'cohort',
  'concept',
  'concept_ancestor',
  'cdm_source',
]);

function makeZipFile(name, entries) {
  const zipped = zipSync(
    Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])),
  );
  return {
    name,
    size: zipped.byteLength,
    arrayBuffer: async () => zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength),
  };
}

function buildFullOmopZip() {
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsPeriodRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const visitRows = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id'];
  const costRows = ['cost_id,cost_event_id,cost_domain_id,cost_type_concept_id,currency_concept_id,total_paid'];
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  const drugRows = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const procRows = ['procedure_occurrence_id,person_id,procedure_concept_id,procedure_date,procedure_type_concept_id'];
  const measRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number'];
  const obsRows = ['observation_id,person_id,observation_concept_id,observation_date,observation_type_concept_id'];
  const deathRows = ['person_id,death_date'];
  const noteRows = ['note_id,person_id,note_date,note_text'];
  const deviceRows = ['device_exposure_id,person_id,device_concept_id,device_exposure_start_date'];

  let vid = 1;
  let cid = 1;
  let pid = 1;
  let mid = 1;
  let oid = 1;
  for (let i = 1; i <= 40; i += 1) {
    const isTarget = i <= 20;
    personRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1950 + (i % 25)}`);
    obsPeriodRows.push(`${i},${i},2019-01-01,2022-12-31,44814724`);
    visitRows.push(`${vid},${i},9201,2020-01-10,2020-01-14,32817`);
    costRows.push(`${vid},${vid},Visit,32814,44818668,${1200 + i * 25}`);
    vid += 1;
    if (i % 3 === 0) {
      visitRows.push(`${vid},${i},9201,2020-01-25,2020-01-28,32817`);
      costRows.push(`${vid},${vid},Visit,32814,44818668,${900 + i * 10}`);
      vid += 1;
    }
    eraRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2020-01-01,2020-06-01,1`);
    drugRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2019-11-15,2019-12-15,32817`);
    measRows.push(`${mid++},${i},3004249,2019-12-01,32817,${120 + (i % 15)}`);
    if (isTarget && i <= 10) {
      condRows.push(`${cid++},${i},192671,2020-02-15,2020-02-15,32020`);
      procRows.push(`${pid++},${i},4180790,2020-02-20,32817`);
    } else if (isTarget && i <= 15) {
      deathRows.push(`${i},2020-03-05`);
    } else if (!isTarget && i <= 26) {
      condRows.push(`${cid++},${i},192671,2020-09-10,2020-09-10,32020`);
      procRows.push(`${pid++},${i},4180790,2020-09-15,32817`);
    } else if (!isTarget && i <= 31) {
      deathRows.push(`${i},2020-04-05`);
    }
    if (i <= 8) {
      obsRows.push(`${oid++},${i},4005823,2020-03-01,32817`);
    }
    noteRows.push(`${i},${i},2020-01-12,"Unneeded clinical note text ${i}"`);
    deviceRows.push(`${i},${i},45767879,2020-01-12`);
  }

  return makeZipFile('full-omop.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_version\nSyntheticCDM,v5.4\n',
    'concept.csv': [
      'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code',
      '9201,Inpatient Visit,Visit,Visit,S,IP',
      '1118084,celecoxib,Drug,RxNorm,S,140587',
      '1124300,diclofenac,Drug,RxNorm,S,3355',
      '192671,Gastrointestinal hemorrhage,Condition,SNOMED,S,74474003',
      '4180790,Endoscopy,Procedure,SNOMED,S,423827005',
      '44818668,USD,Currency,UCUM,S,USD',
    ].join('\n'),
    'concept_ancestor.csv': 'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation\n9201,9201,0,0\n',
    'person.csv': personRows.join('\n'),
    'observation_period.csv': obsPeriodRows.join('\n'),
    'visit_occurrence.csv': visitRows.join('\n'),
    'cost.csv': costRows.join('\n'),
    'drug_era.csv': eraRows.join('\n'),
    'drug_exposure.csv': drugRows.join('\n'),
    'condition_occurrence.csv': condRows.join('\n'),
    'procedure_occurrence.csv': procRows.join('\n'),
    'measurement.csv': measRows.join('\n'),
    'observation.csv': obsRows.join('\n'),
    'death.csv': deathRows.join('\n'),
    'note.csv': noteRows.join('\n'),
    'device_exposure.csv': deviceRows.join('\n'),
  });
}

test('loadOmopFiles filters ZIP entries for both Array and Set allowedTables before parsing', async () => {
  const archive = makeZipFile('filtered.zip', {
    'person.csv': 'person_id,gender_concept_id,year_of_birth\n1,8507,1980\n',
    'visit_occurrence.csv': 'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date\n1,1,9201,2020-01-01,2020-01-03\n',
    // Unreadable single-column garbage that would throw validateParsedTable if not skipped.
    'note.csv': 'not_an_omop_header\n\u0000broken\n',
    'device_exposure.csv': 'not_an_omop_header\n\u0000broken\n',
  });

  const fromArray = await loadOmopFiles([archive], { allowedTables: ['person', 'visit_occurrence'] });
  const fromSet = await loadOmopFiles([archive], { allowedTables: new Set(['person', 'visit_occurrence']) });

  assert.deepEqual(fromArray.tableNames, ['person', 'visit_occurrence']);
  assert.deepEqual(fromSet.tableNames, ['person', 'visit_occurrence']);
  await assert.rejects(
    loadOmopFiles([archive], { allowedTables: 'person' }),
    TypeError,
  );
  await assert.rejects(
    loadOmopFiles([archive], { allowedTables: 42 }),
    TypeError,
  );
});

test('allowedTables preserves bundle-wide slash-date order evidence from excluded tables', async () => {
  const entries = {
    'cdm_source.csv': 'cdm_source_name,cdm_version\nSlashCDM,v5.4\n',
    'person.csv': [
      'person_id,gender_concept_id,year_of_birth',
      '1,8507,1980',
      '2,8532,1975',
    ].join('\n'),
    'observation_period.csv': [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,01/01/2020,12/12/2020,44814724',
      '2,2,01/01/2020,12/12/2020,44814724',
    ].join('\n'),
    // All visit dates are individually ambiguous (day <= 12 and month <= 12).
    // Under DMY (inferred from measurement.csv), 01/05 -> 03/05 and 10/05 -> 12/05 is a 7-day readmission.
    'visit_occurrence.csv': [
      'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id',
      '1,1,9201,01/05/2020,03/05/2020,32817',
      '2,1,9201,10/05/2020,12/05/2020,32817',
    ].join('\n'),
    // Excluded by UTILIZATION_TABLES, yet provides the sole unambiguous DMY evidence (25/01/2020).
    'measurement.csv': [
      'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number',
      '1,1,3004249,25/01/2020,32817,120',
    ].join('\n'),
  };

  const zip = makeZipFile('slash-dates.zip', entries);
  const fullZip = await loadOmopFiles([zip]);
  const filteredZip = await loadOmopFiles([zip], { allowedTables: UTILIZATION_TABLES });
  assert.ok(!filteredZip.tableNames.includes('measurement'));

  const params = { readmissionWindowDays: 30, minCellCount: 0 };
  const fullUtil = runUtilizationProfile(fullZip, params);
  const filteredUtil = runUtilizationProfile(filteredZip, params);
  assert.deepEqual(filteredUtil, fullUtil);

  // Also verify loose multi-file uploads preserve identical slash-date inference.
  const looseFiles = Object.entries(entries).map(([name, text]) => {
    const bytes = strToU8(text);
    return {
      name,
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  });
  const filteredLoose = await loadOmopFiles(looseFiles, { allowedTables: UTILIZATION_TABLES });
  assert.ok(!filteredLoose.tableNames.includes('measurement'));
  assert.deepEqual(runUtilizationProfile(filteredLoose, params), fullUtil);

  // Conflicting-PK duplicate replacement in an excluded table must match full loader semantics:
  // file 1 has MDY (01/25/2020) and file 2 replaces PK=1 with DMY (25/01/2020).
  const dupLoose = [
    ...looseFiles.filter(f => f.name !== 'measurement.csv'),
    {
      name: 'batch1/measurement.csv',
      size: 130,
      arrayBuffer: async () => {
        const bytes = strToU8(
          'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number\n1,1,3004249,01/25/2020,32817,110\n',
        );
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    },
    {
      name: 'batch2/measurement.csv',
      size: 130,
      arrayBuffer: async () => {
        const bytes = strToU8(
          'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number\n1,1,3004249,25/01/2020,32817,120\n',
        );
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    },
  ];
  const fullDup = await loadOmopFiles(dupLoose);
  const filteredDup = await loadOmopFiles(dupLoose, { allowedTables: UTILIZATION_TABLES });
  assert.deepEqual(
    filteredDup.tables.visit_occurrence.rows,
    fullDup.tables.visit_occurrence.rows,
  );

  // Decompression budget must be respected across retained + excluded tables (single ZIP, multi-ZIP, and ZIP+GZIP).
  const tightZip = makeZipFile('tight-slash.zip', {
    'visit_occurrence.csv': 'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date\n1,1,9201,01/05/2020,03/05/2020\n',
    'measurement.csv': 'measurement_id,person_id,measurement_concept_id,measurement_date\n1,1,3004249,25/01/2020\n',
  });
  await assert.rejects(
    loadOmopFiles([tightZip], { allowedTables: new Set(['visit_occurrence']), maxDecompressedBytes: 120 }),
    /exceeds the decompressed workspace limit/,
  );

  const zipPartA = makeZipFile('part-a.zip', {
    'visit_occurrence.csv': 'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date\n1,1,9201,01/05/2020,03/05/2020\n',
  });
  const zipPartB = makeZipFile('part-b.zip', {
    'measurement.csv': 'measurement_id,person_id,measurement_concept_id,measurement_date\n1,1,3004249,25/01/2020\n',
  });
  await assert.rejects(
    loadOmopFiles([zipPartA, zipPartB], { allowedTables: new Set(['visit_occurrence']), maxDecompressedBytes: 120 }),
    /exceeds the decompressed workspace limit/,
  );

  const gzBytes = gzipSync(strToU8('measurement_id,person_id,measurement_concept_id,measurement_date\n1,1,3004249,25/01/2020\n'));
  const gzMeas = {
    name: 'measurement.csv.gz',
    size: gzBytes.byteLength,
    arrayBuffer: async () => gzBytes.buffer.slice(gzBytes.byteOffset, gzBytes.byteOffset + gzBytes.byteLength),
  };
  await assert.rejects(
    loadOmopFiles([zipPartA, gzMeas], { allowedTables: new Set(['visit_occurrence']), maxDecompressedBytes: 120 }),
    /exceeds the decompressed workspace limit/,
  );

  // Retained gzipped NDJSON bytes also count toward the combined probe decompression budget.
  const ndjsonGzBytes = gzipSync(strToU8('{"resourceType":"Patient","id":"1","note":"padded payload for budget check"}\n'));
  const ndjsonGzFile = {
    name: 'patients.ndjson.gz',
    size: ndjsonGzBytes.byteLength,
    arrayBuffer: async () => ndjsonGzBytes.buffer.slice(ndjsonGzBytes.byteOffset, ndjsonGzBytes.byteOffset + ndjsonGzBytes.byteLength),
  };
  await assert.rejects(
    loadOmopFiles([zipPartA, ndjsonGzFile, gzMeas], {
      allowedTables: new Set(['visit_occurrence']),
      maxDecompressedBytes: 200,
    }),
    /exceeds the decompressed workspace limit/,
  );

  // Malformed excluded tables must not abort a filtered import when slash-date probing runs.
  const vocabWithCorruptNote = makeZipFile('vocab-corrupt-note.zip', {
    'concept.csv': 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,concept_code,valid_start_date,valid_end_date\n9201,Inpatient,Visit,Visit,Visit,IP,01/05/2020,12/12/2099\n',
    'note.csv': 'not_an_omop_header\n\u0000broken\n',
  });
  const loadedVocab = await loadOmopFiles([vocabWithCorruptNote], { allowedTables: new Set(['concept']) });
  assert.deepEqual(loadedVocab.tableNames, ['concept']);
});

test('omop-utilization allowedTables skips unrelated tables and preserves exact scientific output', async () => {
  const zip = buildFullOmopZip();
  const fullBundle = await loadOmopFiles([zip]);
  const filteredBundle = await loadOmopFiles([zip], { allowedTables: UTILIZATION_TABLES });

  assert.ok(!filteredBundle.tableNames.includes('condition_occurrence'));
  assert.ok(!filteredBundle.tableNames.includes('drug_exposure'));
  assert.ok(!filteredBundle.tableNames.includes('measurement'));
  assert.ok(!filteredBundle.tableNames.includes('note'));
  assert.ok(filteredBundle.tableNames.includes('person'));
  assert.equal(filteredBundle.cdmVersion, fullBundle.cdmVersion);

  const params = { readmissionWindowDays: 30, minCellCount: 5 };
  assert.deepEqual(
    runUtilizationProfile(filteredBundle, params),
    runUtilizationProfile(fullBundle, params),
  );
});

test('omop-survival allowedTables skips unrelated tables and preserves exact scientific output across domains', async () => {
  const zip = buildFullOmopZip();
  const fullBundle = await loadOmopFiles([zip]);
  const filteredBundle = await loadOmopFiles([zip], { allowedTables: SURVIVAL_TABLES });

  assert.ok(!filteredBundle.tableNames.includes('cost'));
  assert.ok(!filteredBundle.tableNames.includes('note'));
  assert.ok(!filteredBundle.tableNames.includes('device_exposure'));
  assert.equal(filteredBundle.cdmVersion, fullBundle.cdmVersion);

  const conditionParams = {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    minCellCount: 5,
  };
  assert.deepEqual(
    runSurvivalAnalysis(filteredBundle, conditionParams),
    runSurvivalAnalysis(fullBundle, conditionParams),
  );

  // Also verify procedure outcome domain (would break if procedure_occurrence were omitted).
  const procedureParams = {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '4180790',
    followUpDays: 365,
    minCellCount: 5,
  };
  assert.deepEqual(
    runSurvivalAnalysis(filteredBundle, procedureParams),
    runSurvivalAnalysis(fullBundle, procedureParams),
  );
});
