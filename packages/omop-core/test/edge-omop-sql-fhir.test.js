import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { executeOmopSql, runSqlStudio } from '../src/sql-studio.js';
import { runFhirToOmopBridge } from '../src/fhir-bridge.js';
import { runMetaCalibration } from '../src/meta-calibration.js';
import { runNetworkAggregator } from '../src/network-aggregator.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

test('sql-studio supports UNION, UNION ALL, INTERSECT, EXCEPT and rejects duplicate clauses', async () => {
  const bundle = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id\n1,8507\n2,8532\n3,8507\n4,8532\n5,8507\n'),
    makeFile('death.csv', 'person_id,death_date\n2,2022-01-01\n4,2022-05-01\n'),
  ]);

  const exceptRes = executeOmopSql(
    bundle.tables,
    'SELECT person_id FROM person EXCEPT SELECT person_id FROM death ORDER BY person_id ASC',
  );
  assert.deepEqual(exceptRes.rows, [['1'], ['3'], ['5']]);

  const unionAllRes = executeOmopSql(
    bundle.tables,
    'SELECT COUNT(*) AS n FROM person UNION ALL SELECT COUNT(*) AS n FROM death',
  );
  assert.deepEqual(unionAllRes.rows, [[5], [2]]);

  const unionDistinctRes = executeOmopSql(
    bundle.tables,
    'SELECT person_id FROM person UNION SELECT person_id FROM death ORDER BY person_id ASC',
  );
  assert.deepEqual(unionDistinctRes.rows, [['1'], ['2'], ['3'], ['4'], ['5']]);

  const intersectRes = executeOmopSql(
    bundle.tables,
    'SELECT person_id FROM person INTERSECT SELECT person_id FROM death ORDER BY person_id ASC',
  );
  assert.deepEqual(intersectRes.rows, [['2'], ['4']]);

  assert.throws(
    () => executeOmopSql(bundle.tables, 'SELECT person_id FROM person WHERE gender_concept_id = 8507 WHERE person_id = 1'),
    /Duplicate WHERE clause/i,
  );
});

test('sql-studio applies SQL three-valued logic to NOT, AND, OR, BETWEEN and IN over NULLs', async () => {
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', [
      'measurement_id,person_id,value_as_number',
      '1,1,3',
      '2,2,5',
      '3,3,8',
      '4,4,',
      '5,5,NULL',
      '6,6,NA',
    ].join('\n')),
  ]);

  const notGt = executeOmopSql(bundle.tables, 'SELECT COUNT(*) AS n FROM measurement WHERE NOT (value_as_number > 5)');
  const le = executeOmopSql(bundle.tables, 'SELECT COUNT(*) AS n FROM measurement WHERE value_as_number <= 5');
  assert.deepEqual(notGt.rows, [[2]]);
  assert.deepEqual(le.rows, [[2]]);

  const notBetween = executeOmopSql(bundle.tables, 'SELECT measurement_id FROM measurement WHERE value_as_number NOT BETWEEN 4 AND 10');
  assert.deepEqual(notBetween.rows, [['1']]);

  const notIn = executeOmopSql(bundle.tables, 'SELECT measurement_id FROM measurement WHERE value_as_number NOT IN (3, 8)');
  assert.deepEqual(notIn.rows, [['2']]);

  const orWithNull = executeOmopSql(bundle.tables, 'SELECT measurement_id FROM measurement WHERE value_as_number > 5 OR measurement_id = 4 ORDER BY measurement_id ASC');
  assert.deepEqual(orWithNull.rows, [['3'], ['4']]);

  const isNull = executeOmopSql(bundle.tables, 'SELECT COUNT(*) AS n FROM measurement WHERE value_as_number IS NULL');
  assert.deepEqual(isNull.rows, [[3]]);
});

test('sql-studio rejects LEFT JOIN to missing non-vocabulary tables while keeping optional vocabulary fallback', async () => {
  const bundle = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8507,1970\n2,8532,1975\n3,8507,1980\n'),
    makeFile('death.csv', 'person_id,death_date\n2,2022-01-01\n'),
  ]);

  assert.throws(
    () => executeOmopSql(bundle.tables, 'SELECT COUNT(*) AS survivors FROM person p LEFT JOIN deaths d ON p.person_id = d.person_id WHERE d.person_id IS NULL'),
    /Joined table "deaths" not found/i,
  );

  const okJoin = executeOmopSql(
    bundle.tables,
    'SELECT COUNT(*) AS survivors FROM person p LEFT JOIN death d ON p.person_id = d.person_id WHERE d.person_id IS NULL',
  );
  assert.deepEqual(okJoin.rows, [[2]]);

  const vocabFallback = runSqlStudio(bundle, {
    templateId: 'person_demographics',
    minCellCount: 0,
  });
  assert.equal(vocabFallback.rows.length, 2);
  assert.deepEqual(vocabFallback.details.missingOptionalTables, ['concept']);
  assert.match(vocabFallback.note, /Optional vocabulary table\(s\) not loaded \(concept\)/);
});

test('sql-studio compares quoted literals and *_source_value columns as text without merging leading-zero codes', async () => {
  const bundle = await loadOmopFiles([
    makeFile('condition_occurrence.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_source_value',
      '1,1,100,4111',
      '2,2,100,4111',
      '3,3,200,04111',
      '4,4,300,4149',
      '5,5,400,04149',
    ].join('\n')),
  ]);

  const eqRes = executeOmopSql(
    bundle.tables,
    "SELECT condition_source_value, COUNT(*) AS n FROM condition_occurrence WHERE condition_source_value = '4111' GROUP BY condition_source_value",
  );
  assert.deepEqual(eqRes.rows, [['4111', 2]]);

  const inRes = executeOmopSql(
    bundle.tables,
    "SELECT condition_source_value, COUNT(*) AS n FROM condition_occurrence WHERE condition_source_value IN ('4111', '04149') GROUP BY condition_source_value ORDER BY condition_source_value ASC",
  );
  assert.deepEqual(inRes.rows, [['04149', 1], ['4111', 2]]);

  // Normal numeric column control still compares numerically
  const numRes = executeOmopSql(
    bundle.tables,
    'SELECT condition_occurrence_id FROM condition_occurrence WHERE condition_concept_id >= 200 ORDER BY condition_occurrence_id ASC',
  );
  assert.deepEqual(numRes.rows, [['3'], ['4'], ['5']]);
});

test('sql-studio computes exact MIN, MAX and ORDER BY for 64-bit integer IDs beyond MAX_SAFE_INTEGER', async () => {
  const minId = '-9066461348710750123';
  const midId = '-9066461348710750122';
  const maxId = '8805478484003283789';
  const nearMaxId = '8805478484003283788';
  const bundle = await loadOmopFiles([
    makeFile('person.csv', [
      'person_id,year_of_birth',
      `${midId},1970`,
      `${maxId},1985`,
      `${minId},1960`,
      `${nearMaxId},1990`,
    ].join('\n')),
  ]);

  const res = executeOmopSql(
    bundle.tables,
    'SELECT MIN(person_id) AS lo, MAX(person_id) AS hi, MIN(year_of_birth) AS min_yob FROM person',
  );
  assert.deepEqual(res.rows, [[minId, maxId, 1960]]);

  const ordered = executeOmopSql(
    bundle.tables,
    'SELECT person_id FROM person ORDER BY person_id ASC',
  );
  assert.deepEqual(ordered.rows, [[minId], [midId], [nearMaxId], [maxId]]);
});

test('fhir-bridge skips entered-in-error, not-done, not-taken, cancelled, draft and refuted resources and reports status counts', async () => {
  const fhirBundle = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1980-01-01' } },
      {
        resource: {
          resourceType: 'Procedure',
          id: 'proc-not-done',
          status: 'not-done',
          subject: { reference: 'Patient/p1' },
          code: { coding: [{ system: 'http://snomed.info/sct', code: '62013009', display: 'Ambulation' }] },
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-err',
          status: 'entered-in-error',
          subject: { reference: 'Patient/p1' },
          code: { coding: [{ system: 'http://loinc.org', code: '8310-5', display: 'Temperature' }] },
          valueQuantity: { value: 39, code: 'Cel' },
        },
      },
      {
        resource: {
          resourceType: 'MedicationStatement',
          id: 'med-err',
          status: 'entered-in-error',
          subject: { reference: 'Patient/p1' },
          medicationCodeableConcept: { coding: [{ system: 'http://snomed.info/sct', code: '27658006', display: 'Amoxicillin' }] },
        },
      },
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'med-draft',
          status: 'draft',
          subject: { reference: 'Patient/p1' },
          medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '140587', display: 'celecoxib' }] },
        },
      },
      {
        resource: {
          resourceType: 'Condition',
          id: 'cond-refuted',
          verificationStatus: { coding: [{ code: 'refuted' }] },
          subject: { reference: 'Patient/p1' },
          code: { coding: [{ system: 'http://snomed.info/sct', code: '44054006', display: 'Diabetes' }] },
        },
      },
      // Valid control observation must still convert
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-valid',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-01-05',
          code: { coding: [{ system: 'http://loinc.org', code: '8867-4', display: 'Heart rate' }] },
          valueQuantity: { value: 72, code: '/min' },
        },
      },
    ],
  };

  const bundle = await loadOmopFiles([makeFile('status_test.json', JSON.stringify(fhirBundle))]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const procLines = new TextDecoder().decode(unzipped['omop_v5.4/procedure_occurrence.csv']).trimEnd().split('\n');
  const drugLines = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']).trimEnd().split('\n');
  const condLines = new TextDecoder().decode(unzipped['omop_v5.4/condition_occurrence.csv']).trimEnd().split('\n');
  const measLines = new TextDecoder().decode(unzipped['omop_v5.4/measurement.csv']).trimEnd().split('\n');

  assert.equal(procLines.length, 1, 'not-done Procedure must not emit a procedure_occurrence row');
  assert.equal(drugLines.length, 1, 'entered-in-error and draft medications must not emit drug_exposure rows');
  assert.equal(condLines.length, 1, 'refuted Condition must not emit a condition_occurrence row');
  assert.equal(measLines.length, 2, 'Only the final Heart rate Observation should emit a measurement row');
  assert.ok(measLines[1].includes(',3027018,') && measLines[1].includes(',72,'));

  assert.equal(res.details.skippedStatusTotal, '5');
  assert.deepEqual(res.details.skippedByStatus, {
    draft: 1,
    'entered-in-error': 2,
    'not-done': 1,
    refuted: 1,
  });
  assert.match(res.note, /Skipped 5 resource\(s\) by status/i);

  // Small-cell suppression must mask skipped status counts when minCellCount > 0
  const supRes = runFhirToOmopBridge(bundle, { minCellCount: 5 });
  assert.equal(supRes.stats['Skipped (Status)'], '[suppressed]');
  assert.ok(!supRes.note.includes('entered-in-error: 2'));
});

test('fhir-bridge converts Observation panels with parent values and coded/string components without dropping rows', async () => {
  const apgar = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'newborn', gender: 'male', birthDate: '2016-05-18' } },
      {
        resource: {
          resourceType: 'Observation',
          id: 'apgar-10min',
          status: 'final',
          subject: { reference: 'Patient/newborn' },
          effectiveDateTime: '2016-05-18T22:33:22Z',
          code: { coding: [{ system: 'http://loinc.org', code: '9271-8', display: '10 minute Apgar Score' }] },
          valueQuantity: { value: 10, code: '{score}' },
          component: [
            {
              code: { coding: [{ system: 'http://loinc.org', code: '32401-2', display: 'Apgar color' }] },
              valueCodeableConcept: {
                coding: [{ system: 'http://loinc.org', code: 'LA6724-4', display: 'Good color all over' }],
                text: '2. Good color all over',
              },
            },
            {
              code: { coding: [{ system: 'http://loinc.org', code: '32402-0', display: 'Apgar heart rate' }] },
              valueString: '2. At least 100 beats per minute',
            },
          ],
        },
      },
    ],
  };

  const bundle = await loadOmopFiles([makeFile('apgar.json', JSON.stringify(apgar))]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const measLines = new TextDecoder().decode(unzipped['omop_v5.4/measurement.csv']).trimEnd().split('\n');
  const obsLines = new TextDecoder().decode(unzipped['omop_v5.4/observation.csv']).trimEnd().split('\n');

  assert.equal(measLines.length, 2, 'Parent valueQuantity must emit 1 measurement row');
  assert.ok(measLines[1].includes(',10,') && measLines[1].includes(',9271-8,'));
  assert.equal(obsLines.length, 3, 'Coded and string components must emit 2 observation rows');
  assert.ok(obsLines[1].includes('2. Good color all over') && obsLines[1].includes(',32401-2,'));
  assert.ok(obsLines[2].includes('2. At least 100 beats per minute') && obsLines[2].includes(',32402-0,'));
});

test('fhir-bridge resolves contained #Medication references in MedicationRequest and MedicationStatement', async () => {
  const fhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1', gender: 'male', birthDate: '1970-01-01' } },
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'medrx0301',
          status: 'completed',
          contained: [
            {
              resourceType: 'Medication',
              id: 'med0310',
              code: { coding: [{ system: 'http://snomed.info/sct', code: '430127000', display: 'Oral Form Oxycodone' }] },
            },
          ],
          subject: { reference: 'Patient/p1' },
          authoredOn: '2015-01-15',
          medicationReference: { reference: '#med0310' },
        },
      },
    ],
  };
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason',
    '1124957,oxycodone,Drug,SNOMED,S,430127000,',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('contained_med.json', JSON.stringify(fhir)),
    makeFile('concept.csv', conceptCsv),
  ]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const drugLines = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']).trimEnd().split('\n');

  assert.equal(drugLines.length, 2);
  const cols = drugLines[1].split(',');
  assert.equal(cols[2], '1124957', 'Contained Medication code must resolve to standard OMOP drug_concept_id');
  assert.equal(cols[19], '430127000', 'Contained Medication code must populate drug_source_value');
});

test('fhir-bridge maps valueQuantity.comparator to OMOP operator_concept_id and preserves signed value_source_value', async () => {
  const fhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1980-01-01' } },
      {
        resource: {
          resourceType: 'Observation',
          id: 'lab-gt',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-03-01',
          code: { coding: [{ system: 'http://loinc.org', code: '51492', display: 'Protein' }] },
          valueQuantity: { value: 300, unit: 'mg/dL', code: 'mg/dL', comparator: '>' },
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'lab-le',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-03-02',
          code: { coding: [{ system: 'http://loinc.org', code: '51498', display: 'Specific Gravity' }] },
          valueQuantity: { value: 1.005, comparator: '<=' },
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'lab-exact',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-03-03',
          code: { coding: [{ system: 'http://loinc.org', code: '2345-7', display: 'Glucose' }] },
          valueQuantity: { value: 98, code: 'mg/dL' },
        },
      },
    ],
  };

  const bundle = await loadOmopFiles([makeFile('labs_cmp.json', JSON.stringify(fhir))]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const measLines = new TextDecoder().decode(unzipped['omop_v5.4/measurement.csv']).trimEnd().split('\n');
  assert.equal(measLines.length, 4);

  const gtCols = measLines[1].split(',');
  assert.equal(gtCols[7], '4172704', '">" comparator must map to OMOP operator_concept_id 4172704');
  assert.equal(gtCols[8], '300');
  assert.equal(gtCols[20], '>300 mg/dL');

  const leCols = measLines[2].split(',');
  assert.equal(leCols[7], '4171754', '"<=" comparator must map to OMOP operator_concept_id 4171754');
  assert.equal(leCols[20], '<=1.005');

  const exactCols = measLines[3].split(',');
  assert.equal(exactCols[7], '0', 'Exact measurement without comparator keeps operator_concept_id 0');
  assert.equal(exactCols[20], '');
});

test('meta-calibration groups multi-outcome and multi-analysis estimates separately instead of pooling across outcomes', async () => {
  const multiOutcomeCsv = [
    'site,outcome_name,log_rr,se_log_rr',
    'DB1,Anaphylaxis,0.20,0.10',
    'DB2,Anaphylaxis,0.40,0.10',
    'DB1,Appendicitis,1.50,0.10',
    'DB2,Appendicitis,1.70,0.10',
  ].join('\n');
  const outBundle = await loadOmopFiles([makeFile('multi_outcome.csv', multiOutcomeCsv)]);
  const outRes = runMetaCalibration(outBundle, { minCellCount: 0 });

  assert.equal(outRes.details.groupCount, 2);
  assert.equal(outRes.details.distinctSites, 2);
  assert.equal(outRes.details.k, 2, 'Primary outcome Anaphylaxis must pool only its 2 site estimates, not all 4 rows');
  assert.equal(outRes.rows.length, 2);
  assert.equal(outRes.rows[0][2], 'Anaphylaxis');
  assert.ok(Math.abs(outRes.rows[0][3] - Math.exp(0.30)) < 0.01);
  assert.equal(outRes.rows[1][2], 'Appendicitis');
  assert.ok(Math.abs(outRes.rows[1][3] - Math.exp(1.60)) < 0.01);

  const cmCsv = [
    'target_comparator_id,outcome_id,analysis_id,database_id,log_rr,se_log_rr',
    '1.0,1,1,1,0.10,0.20',
    '1.0,1,1,2,0.30,0.20',
    '1.0,1,2,1,1.10,0.20',
    '1.0,1,2,2,1.30,0.20',
  ].join('\n');
  const cmBundle = await loadOmopFiles([makeFile('cm_result.csv', cmCsv)]);
  const cmRes = runMetaCalibration(cmBundle, { minCellCount: 0 });
  assert.equal(cmRes.details.groupCount, 2);
  assert.equal(cmRes.details.distinctSites, 2);
  assert.equal(cmRes.rows[0][2], 'Outcome 1 · Analysis 1');
  assert.equal(cmRes.rows[1][2], 'Outcome 1 · Analysis 2');
});

test('network-aggregator separates cohorts, age groups and calendar years in incidence_rate tables and counts distinct sites', async () => {
  const irCsv = [
    'cohort_count,person_years,gender,age_group,calendar_year,incidence_rate,cohort_id,database_id',
    '830,77832.32,,,,10.66,14907,Eunomia',
    '400,40000.00,,,2020,10.00,14907,Eunomia',
    '430,37832.32,,,2021,11.37,14907,Eunomia',
    '479,112582.88,,,,4.25,14909,Eunomia',
    '200,50000.00,Female,30-39,2020,4.00,14909,Eunomia',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('incidence_rate.csv', irCsv)]);
  const res = runNetworkAggregator(bundle, { minCellCount: 0 });

  assert.equal(res.stats['Contributing Sites'], 1);
  assert.equal(res.rows.length, 5, 'Distinct cohorts, age groups and calendar years must remain separate strata');
  // Overall cohort rows sort ahead of calendar-year / age-gender strata
  assert.equal(res.rows[0][0], 'Cohort 14907 · Overall');
  assert.equal(res.rows[0][1], 1);
  assert.equal(res.rows[0][3], '830');
  assert.equal(res.rows[0][5], '10.66');
  assert.equal(res.rows[1][0], 'Cohort 14909 · Overall');
  assert.equal(res.rows[1][1], 1);
  assert.equal(res.rows[1][3], '479');
  assert.equal(res.rows[1][5], '4.25');
});

test('network-aggregator groups effect estimates by analysis_id and comparison and warns on duplicate sites within a group', async () => {
  const cmCsv = [
    'target_comparator_id,outcome_id,analysis_id,database_id,log_rr,se_log_rr',
    '1.0,1,1,1,0.20,0.40',
    '1.0,1,1,2,0.40,0.40',
    '1.0,1,2,1,1.00,0.40',
    '1.0,1,2,2,1.20,0.40',
    '2.0,1,1,1,-0.30,0.40',
    '2.0,1,1,2,-0.10,0.40',
  ].join('\n');
  const cmBundle = await loadOmopFiles([makeFile('cm_result.csv', cmCsv)]);
  const cmRes = runNetworkAggregator(cmBundle, { model: 'random' });

  assert.equal(cmRes.stats['Contributing Sites'], 2);
  assert.equal(cmRes.stats['Analyses Pooled'], 3);
  assert.equal(cmRes.details.duplicateSiteGroups, 0);
  assert.equal(cmRes.rows[0][0], 'TC 1 · Outcome 1 · Analysis 1');
  assert.equal(cmRes.rows[0][1], 2);
  assert.equal(cmRes.rows[1][0], 'TC 1 · Outcome 1 · Analysis 2');
  assert.equal(cmRes.rows[2][0], 'TC 2 · Outcome 1 · Analysis 1');

  // When a table still has multiple rows for the same site in one group, warn explicitly
  const dupCsv = [
    'site,outcome_name,log_rr,se_log_rr',
    'SiteA,GI Bleed,0.30,0.20',
    'SiteA,GI Bleed,0.35,0.20',
    'SiteB,GI Bleed,0.40,0.20',
  ].join('\n');
  const dupBundle = await loadOmopFiles([makeFile('dup_sites.csv', dupCsv)]);
  const dupRes = runNetworkAggregator(dupBundle, { model: 'random' });
  assert.equal(dupRes.details.duplicateSiteGroups, 1);
  assert.equal(dupRes.rows[0][1], '2 (3 rows)');
  assert.match(dupRes.note, /Warning: 1 group\(s\) contain multiple estimates from the same site/i);
});

test('sql-studio compares quoted numeric literals numerically on numeric columns while keeping leading-zero text codes distinct', async () => {
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', [
      'measurement_id,person_id,value_as_number,custom_tag',
      '1,1,10,4111',
      '2,1,.5,04111',
      '3,2,9,4111',
      '4,2,1.5E+2,04111',
      '5,3,5.0,4111',
    ].join('\n')),
    makeFile('person.csv', 'person_id,year_of_birth\n1,1950\n2,1960\n3,1970\n'),
  ]);

  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE value_as_number > '5' ORDER BY measurement_id ASC").rows,
    [['1'], ['3'], ['4']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE value_as_number = '5'").rows,
    [['5']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT person_id FROM person WHERE year_of_birth BETWEEN '955' AND '1965' ORDER BY person_id ASC").rows,
    [['1'], ['2']],
  );
  // Control: leading-zero codes remain distinct even on columns not named *_source_value
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE custom_tag = '4111' ORDER BY measurement_id ASC").rows,
    [['1'], ['3'], ['5']],
  );
});

test('sql-studio handles decimal-point and scientific-notation numbers in MIN, MAX, ORDER BY and comparisons', async () => {
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', [
      'measurement_id,measurement_date,value_as_number',
      '1,2020-01-01,10',
      '2,2020-01-02,.5',
      '3,2020-01-03,9',
      '4,2020-01-04,1.5E+2',
      '5,2020-01-05,5.',
    ].join('\n')),
  ]);

  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT MIN(value_as_number) AS lo, MAX(value_as_number) AS hi FROM measurement').rows,
    [[0.5, 150]],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM measurement ORDER BY value_as_number ASC').rows,
    [['.5'], ['5.'], ['9'], ['10'], ['1.5E+2']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT measurement_id FROM measurement WHERE value_as_number > 5 ORDER BY measurement_id ASC').rows,
    [['1'], ['3'], ['4']],
  );
  // Control: ISO dates continue to compare chronologically as strings
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE measurement_date >= '2020-01-03' ORDER BY measurement_id ASC").rows,
    [['3'], ['4'], ['5']],
  );
});

test('sql-studio treats column comparisons against empty-string literal as IS NULL / IS NOT NULL', async () => {
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', [
      'measurement_id,unit_source_value',
      '1,mg',
      '2,g',
      '3,',
      '4,NULL',
    ].join('\n')),
  ]);

  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE unit_source_value <> '' ORDER BY measurement_id ASC").rows,
    [['1'], ['2']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE unit_source_value = '' ORDER BY measurement_id ASC").rows,
    [['3'], ['4']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, "SELECT measurement_id FROM measurement WHERE NOT (unit_source_value = '') ORDER BY measurement_id ASC").rows,
    [['1'], ['2']],
  );
  // Control: explicit NULL literal still follows SQL three-valued logic (unknown -> 0 rows)
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT measurement_id FROM measurement WHERE unit_source_value = NULL').rows,
    [],
  );
});

test('sql-studio refuses set-operator branches truncated by the browser row cap while allowing explicit branch LIMIT', async () => {
  const rows = ['id'];
  for (let i = 1; i <= 10; i += 1) rows.push(String(i));
  const bundle = await loadOmopFiles([
    makeFile('t1.csv', rows.join('\n')),
    makeFile('t2.csv', 'id\n1\n2\n3\n'),
  ]);

  assert.throws(
    () => executeOmopSql(bundle.tables, 'SELECT id FROM t1 EXCEPT SELECT id FROM t2', { maxBranchRows: 5 }),
    /exceeded the 5-row browser limit/i,
  );
  // Control: explicit user LIMIT inside a parenthesized branch is respected without error
  const limited = executeOmopSql(
    bundle.tables,
    '(SELECT id FROM t1 ORDER BY id ASC LIMIT 4) EXCEPT SELECT id FROM t2',
    { maxBranchRows: 5 },
  );
  assert.deepEqual(limited.rows, [['4']]);
});

test('fhir-bridge skips MedicationRequest doNotPerform, MedicationStatement intended, Procedure preparation and Encounter planned', async () => {
  const pat = { resourceType: 'Patient', id: 'p1', gender: 'male', birthDate: '1950-01-01' };
  const sub = { reference: 'Patient/p1' };
  const med = {
    medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '1191', display: 'aspirin' }] },
    subject: sub,
  };
  const fhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: pat },
      { resource: { resourceType: 'MedicationRequest', id: 'mr-dnp', status: 'active', intent: 'order', doNotPerform: true, ...med } },
      { resource: { resourceType: 'MedicationStatement', id: 'ms-int', status: 'intended', ...med } },
      { resource: { resourceType: 'Procedure', id: 'pr-prep', status: 'preparation', subject: sub, code: { coding: [{ code: '1', system: 'http://snomed.info/sct' }] }, performedDateTime: '2020-01-01' } },
      { resource: { resourceType: 'Encounter', id: 'enc-plan', status: 'planned', class: { code: 'AMB' }, subject: sub, period: { start: '2030-01-01' } } },
      // Controls that DID occur must still convert
      { resource: { resourceType: 'Procedure', id: 'pr-done', status: 'completed', subject: sub, code: { coding: [{ code: '2', system: 'http://snomed.info/sct' }] }, performedDateTime: '2020-01-02' } },
      { resource: { resourceType: 'Encounter', id: 'enc-done', status: 'finished', class: { code: 'AMB' }, subject: sub, period: { start: '2020-01-02' } } },
    ],
  };

  const bundle = await loadOmopFiles([makeFile('non_occurred.json', JSON.stringify(fhir))]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const drugLines = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']).trimEnd().split('\n');
  const procLines = new TextDecoder().decode(unzipped['omop_v5.4/procedure_occurrence.csv']).trimEnd().split('\n');
  const visitLines = new TextDecoder().decode(unzipped['omop_v5.4/visit_occurrence.csv']).trimEnd().split('\n');

  assert.equal(drugLines.length, 1, 'doNotPerform and intended medications must emit 0 drug_exposure rows');
  assert.equal(procLines.length, 2, 'Only the completed Procedure should emit a procedure_occurrence row');
  assert.equal(visitLines.length, 2, 'Only the finished Encounter should emit a visit_occurrence row');
  assert.equal(res.details.skippedStatusTotal, '4');
  assert.deepEqual(res.details.skippedByStatus, {
    'do-not-perform': 1,
    intended: 1,
    planned: 1,
    preparation: 1,
  });
});

test('network-aggregator keeps cohort_id and outcome_id separate in incidence_rate tables', async () => {
  const irCsv = [
    'database_id,cohort_id,outcome_id,cohort_count,person_years',
    '1,10,100,50,1000',
    '1,10,200,5,1000',
    '2,10,100,60,1000',
    '2,10,200,6,1000',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('incidence_rate.csv', irCsv)]);
  const res = runNetworkAggregator(bundle, { minCellCount: 0 });

  assert.equal(res.rows.length, 2);
  assert.equal(res.details.duplicateSiteGroups, 0);
  assert.equal(res.rows[0][0], 'Cohort 10 · Outcome 100');
  assert.equal(res.rows[0][1], 2);
  assert.equal(res.rows[0][3], '110');
  assert.equal(res.rows[0][5], '55.00');
  assert.equal(res.rows[1][0], 'Cohort 10 · Outcome 200');
  assert.equal(res.rows[1][1], 2);
  assert.equal(res.rows[1][3], '11');
  assert.equal(res.rows[1][5], '5.50');
});

test('network-aggregator and meta-calibration group target_name/comparator_name comparisons separately', async () => {
  const estCsv = [
    'site,target_name,comparator_name,outcome_name,log_rr,se_log_rr',
    'A,X,Y,Bleed,0.1,0.1',
    'B,X,Y,Bleed,0.2,0.1',
    'A,X,Z,Bleed,1.1,0.1',
    'B,X,Z,Bleed,1.2,0.1',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('estimates.csv', estCsv)]);

  const netRes = runNetworkAggregator(bundle, { model: 'random' });
  assert.equal(netRes.rows.length, 2);
  assert.equal(netRes.details.duplicateSiteGroups, 0);
  assert.equal(netRes.rows[0][0], 'X vs Y · Bleed');
  assert.equal(netRes.rows[0][1], 2);
  assert.ok(Math.abs(Number(netRes.rows[0][3]) - Math.exp(0.15)) < 0.01);
  assert.equal(netRes.rows[1][0], 'X vs Z · Bleed');
  assert.equal(netRes.rows[1][1], 2);
  assert.ok(Math.abs(Number(netRes.rows[1][3]) - Math.exp(1.15)) < 0.01);

  const metaRes = runMetaCalibration(bundle, { minCellCount: 0 });
  assert.equal(metaRes.details.groupCount, 2);
  assert.equal(metaRes.rows[0][2], 'X vs Y · Bleed');
  assert.equal(metaRes.rows[1][2], 'X vs Z · Bleed');

  // Control: single comparison omits redundant comparison prefix
  const singleCompCsv = [
    'site,target_name,comparator_name,outcome_name,log_rr,se_log_rr',
    'A,X,Y,Bleed,0.1,0.1',
    'B,X,Y,Bleed,0.2,0.1',
  ].join('\n');
  const singleRes = runNetworkAggregator(await loadOmopFiles([makeFile('single.csv', singleCompCsv)]), { model: 'random' });
  assert.equal(singleRes.rows.length, 1);
  assert.equal(singleRes.rows[0][0], 'Bleed');
});

test('meta-calibration isolates negative controls per analysis, calibrates NC rows with own null and notes unjudgeable label kinds', async () => {
  // Multi-group: analysis 1 has only 1 NC (must stay uncalibrated); analysis 2 has 3 NCs
  const multiNcCsv = [
    'site,analysis_id,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,TargetA,target,0,0.1',
    'B,1,TargetA,target,0,0.1',
    'A,2,TargetA,target,0,0.1',
    'B,2,TargetA,target,0,0.1',
    'A,1,NC0,negative_control,0.02,0.1',
    'A,2,NC1,negative_control,0.4,0.1',
    'A,2,NC2,negative_control,0.5,0.1',
    'A,2,NC3,negative_control,0.6,0.1',
  ].join('\n');
  const multiRes = runMetaCalibration(await loadOmopFiles([makeFile('multi_nc.csv', multiNcCsv)]), { minCellCount: 0 });
  assert.equal(multiRes.details.groups.length, 2);
  const g1 = multiRes.details.groups.find(g => g.label.includes('Analysis 1'));
  const g2 = multiRes.details.groups.find(g => g.label.includes('Analysis 2'));
  assert.equal(g1.calibratedRandom, null, 'Analysis 1 with < 3 matching NCs must remain uncalibrated');
  assert.equal(g1.matchingNegativeControls, 1);
  assert.ok(g2.calibratedRandom, 'Analysis 2 with 3 matching NCs must be calibrated');
  assert.ok(Math.abs(g2.calibratedRandom.rr - Math.exp(-0.5)) < 0.02);
  assert.match(multiRes.note, /not calibrated: only 1 negative controls for this analysis/i);
  const calRows = multiRes.rows.filter(r => r[0] === 'Calibrated (OHDSI)');
  assert.equal(calRows.length, 1);
  assert.ok(calRows[0][2].includes('Analysis 2'));

  // NC table cal_p must use each NC's own analysis null (so NC0 stays '—' and NC1..3 match Analysis-2-only null)
  const ncTableRows = multiRes.details.table.rows;
  const nc0Row = ncTableRows.find(r => r[0] === 'NC0');
  const nc2Row = ncTableRows.find(r => r[0] === 'NC2');
  assert.equal(nc0Row[6], '—', 'NC in analysis with < 3 NCs must not receive a calibrated p-value from another analysis');
  const a2OnlyCsv = [
    'site,analysis_id,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,2,TargetA,target,0,0.1',
    'B,2,TargetA,target,0,0.1',
    'A,2,NC1,negative_control,0.4,0.1',
    'A,2,NC2,negative_control,0.5,0.1',
    'A,2,NC3,negative_control,0.6,0.1',
  ].join('\n');
  const a2OnlyRes = runMetaCalibration(await loadOmopFiles([makeFile('a2_only.csv', a2OnlyCsv)]), { minCellCount: 0 });
  const expectedNc2CalP = a2OnlyRes.details.table.rows.find(r => r[0] === 'NC2')[6];
  assert.equal(nc2Row[6], expectedNc2CalP);

  // Single-group path must also refuse NCs from another analysis
  const singleMismatchCsv = [
    'site,analysis_id,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,TargetA,target,0,0.1',
    'B,1,TargetA,target,0,0.1',
    'A,2,NC1,negative_control,0.4,0.1',
    'A,2,NC2,negative_control,0.5,0.1',
    'A,2,NC3,negative_control,0.6,0.1',
  ].join('\n');
  const singleMismatch = runMetaCalibration(await loadOmopFiles([makeFile('single_mm.csv', singleMismatchCsv)]), { minCellCount: 0 });
  assert.equal(singleMismatch.details.calibratedRandom, null);
  assert.equal(singleMismatch.details.matchingNegativeControls, 0);
  assert.match(singleMismatch.note, /not calibrated: only 0 negative controls for this analysis/i);

  // Incompatible label kinds (analysis_id on targets vs analysis_name on NCs): retain NCs and note it
  const diffKindCsv = [
    'site,analysis_id,analysis_name,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,,TargetA,target,0,0.1',
    'B,1,,TargetA,target,0,0.1',
    'A,,Primary,NC1,negative_control,0.4,0.1',
    'A,,Primary,NC2,negative_control,0.5,0.1',
    'A,,Primary,NC3,negative_control,0.6,0.1',
  ].join('\n');
  const diffKindRes = runMetaCalibration(await loadOmopFiles([makeFile('diff_kind.csv', diffKindCsv)]), { minCellCount: 0 });
  assert.ok(diffKindRes.details.calibratedRandom, 'Unjudgeable label kinds should retain NCs');
  assert.match(diffKindRes.note, /analysis matching could not be judged/i);

  // Stratum must NOT filter out negative controls belonging to the same analysis
  const strataNcCsv = [
    'site,analysis_id,stratum,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,Female,Bleed,target,0,0.1',
    'B,1,Male,Bleed,target,0.5,0.1',
    'A,1,,NC1,negative_control,0.1,0.1',
    'A,1,,NC2,negative_control,0.2,0.1',
    'A,1,,NC3,negative_control,0.3,0.1',
  ].join('\n');
  const strataNcRes = runMetaCalibration(await loadOmopFiles([makeFile('strata_nc.csv', strataNcCsv)]), { minCellCount: 0 });
  assert.equal(strataNcRes.details.groups.length, 2);
  assert.ok(strataNcRes.details.groups.every(g => g.calibratedRandom !== null));
});

test('meta-calibration and network-aggregator fall back from blank names to IDs and unify partial blank names via unique ID map', async () => {
  // All-blank outcome_name with populated outcome_id must stay separate in both apps
  const blankOutcomeCsv = [
    'site,outcome_name,outcome_id,log_rr,se_log_rr',
    'A,,100,0,0.1',
    'B,,200,1,0.1',
  ].join('\n');
  const blankBundle = await loadOmopFiles([makeFile('blank_outcome.csv', blankOutcomeCsv)]);
  const blankMeta = runMetaCalibration(blankBundle, { minCellCount: 0 });
  assert.equal(blankMeta.details.groupCount, 2);
  assert.equal(blankMeta.rows[0][2], 'Outcome 100');
  assert.ok(Math.abs(blankMeta.rows[0][3] - 1) < 0.01);
  assert.equal(blankMeta.rows[1][2], 'Outcome 200');
  assert.ok(Math.abs(blankMeta.rows[1][3] - Math.exp(1)) < 0.01);

  const blankNet = runNetworkAggregator(blankBundle, { model: 'random' });
  assert.equal(blankNet.rows.length, 2);
  assert.equal(blankNet.rows[0][0], 'Outcome 100');
  assert.equal(blankNet.rows[1][0], 'Outcome 200');

  // All-blank cohort_name with populated cohort_id in incidence_rate must not merge cohorts
  const blankIrCsv = [
    'site,cohort_name,cohort_id,cases,person_years',
    'A,,10,10,1000',
    'B,,20,90,1000',
  ].join('\n');
  const blankIrRes = runNetworkAggregator(await loadOmopFiles([makeFile('ir_blank.csv', blankIrCsv)]), { minCellCount: 0 });
  assert.equal(blankIrRes.rows.length, 2);
  assert.equal(blankIrRes.rows[0][0], 'Cohort 10');
  assert.equal(blankIrRes.rows[0][5], '10.00');
  assert.equal(blankIrRes.rows[1][0], 'Cohort 20');
  assert.equal(blankIrRes.rows[1][5], '90.00');

  // Partial blank name: one site names ID 100 uniquely while another site leaves the name blank -> unified group
  const partialCsv = [
    'site,outcome_name,outcome_id,log_rr,se_log_rr',
    'A,GI Bleed,100,0.2,0.1',
    'B,,100,0.4,0.1',
  ].join('\n');
  const partialMeta = runMetaCalibration(await loadOmopFiles([makeFile('partial.csv', partialCsv)]), { minCellCount: 0 });
  assert.equal(partialMeta.details.groupCount, 1);
  assert.equal(partialMeta.details.k, 2);
  assert.ok(Math.abs(partialMeta.details.random.rr - Math.exp(0.3)) < 0.01);

  // Cross-file partial blank name in network-aggregator (one site file omits the name) -> unified group
  const crossFileBundle = await loadOmopFiles([
    makeFile('site_a.csv', 'site,outcome_name,outcome_id,log_rr,se_log_rr\nA,GI Bleed,100,0.2,0.1\n'),
    makeFile('site_b.csv', 'site,outcome_name,outcome_id,log_rr,se_log_rr\nB,,100,0.4,0.1\n'),
  ]);
  const crossFileNet = runNetworkAggregator(crossFileBundle, { model: 'random' });
  assert.equal(crossFileNet.rows.length, 1);
  assert.equal(crossFileNet.rows[0][0], 'GI Bleed');
  assert.equal(crossFileNet.rows[0][1], 2);

  // Ambiguous ID (2 distinct names for ID 100) -> blank-name row falls back to Outcome 100 instead of guessing
  const ambigCsv = [
    'site,outcome_name,outcome_id,log_rr,se_log_rr',
    'A,GI Bleed,100,0.2,0.1',
    'B,Upper GI Bleed,100,0.3,0.1',
    'C,,100,0.4,0.1',
  ].join('\n');
  const ambigNet = runNetworkAggregator(await loadOmopFiles([makeFile('ambig.csv', ambigCsv)]), { model: 'random' });
  assert.deepEqual(ambigNet.rows.map(r => r[0]), ['GI Bleed', 'Upper GI Bleed', 'Outcome 100']);
});

test('network-aggregator and meta-calibration preserve effect-estimate strata separately alongside outcome_id', async () => {
  const strataCsv = [
    'site,stratum,outcome_id,log_rr,se_log_rr',
    'A,Female,100,0,0.1',
    'B,Male,100,1,0.1',
  ].join('\n');
  const bundle = await loadOmopFiles([makeFile('strata_est.csv', strataCsv)]);

  const netRes = runNetworkAggregator(bundle, { model: 'random' });
  assert.equal(netRes.rows.length, 2);
  assert.equal(netRes.rows[0][0], 'Outcome 100 · Female');
  assert.equal(netRes.rows[0][3], '1.000');
  assert.equal(netRes.rows[1][0], 'Outcome 100 · Male');
  assert.equal(netRes.rows[1][3], '2.718');

  const metaRes = runMetaCalibration(bundle, { minCellCount: 0 });
  assert.equal(metaRes.details.groupCount, 2);
  assert.equal(metaRes.rows[0][2], 'Outcome 100 · Female');
  assert.equal(metaRes.rows[1][2], 'Outcome 100 · Male');
});

test('fhir-bridge ignores null or blank quantity values instead of emitting zero while keeping genuine zero values', async () => {
  const fhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1980-01-01' } },
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-null-panel',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-01-01',
          code: { coding: [{ system: 'http://loinc.org', code: '85354-9', display: 'BP panel' }] },
          valueQuantity: { value: null, unit: 'mg/dL' },
          component: [
            {
              code: { coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Systolic BP' }] },
              valueQuantity: { value: 120, unit: 'mmHg', code: 'mm[Hg]' },
              referenceRange: [{ low: { value: null }, high: { value: '' } }],
            },
          ],
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-empty-str',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-01-02',
          code: { coding: [{ system: 'http://loinc.org', code: '2345-7', display: 'Glucose' }] },
          valueQuantity: { value: '', unit: 'mg/dL' },
        },
      },
      {
        resource: {
          resourceType: 'Observation',
          id: 'obs-true-zero',
          status: 'final',
          subject: { reference: 'Patient/p1' },
          effectiveDateTime: '2024-01-03',
          code: { coding: [{ system: 'http://loinc.org', code: '2160-0', display: 'Zero marker' }] },
          valueQuantity: { value: 0, unit: 'mg/dL', code: 'mg/dL' },
        },
      },
      {
        resource: {
          resourceType: 'MedicationRequest',
          id: 'mr-blank-supply',
          status: 'completed',
          subject: { reference: 'Patient/p1' },
          authoredOn: '2024-01-04',
          medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '1191', display: 'aspirin' }] },
          dispenseRequest: {
            expectedSupplyDuration: { value: null },
            quantity: { value: '' },
          },
        },
      },
    ],
  };

  const bundle = await loadOmopFiles([makeFile('null_qty.json', JSON.stringify(fhir))]);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 0 });
  const unzipped = unzipSync(res.omopZipBytes);
  const measLines = new TextDecoder().decode(unzipped['omop_v5.4/measurement.csv']).trimEnd().split('\n');
  const drugLines = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']).trimEnd().split('\n');

  // Header + Systolic BP (120) + true zero (0); null and '' must NOT emit bogus 0 rows
  assert.equal(measLines.length, 3);
  const bpCols = measLines[1].split(',');
  assert.equal(bpCols[8], '120');
  assert.equal(bpCols[11], '', 'null referenceRange.low must stay blank, not 0');
  assert.equal(bpCols[12], '', 'empty referenceRange.high must stay blank, not 0');

  const zeroCols = measLines[2].split(',');
  assert.equal(zeroCols[8], '0', 'Genuine numeric 0 valueQuantity must still emit 0');

  assert.equal(drugLines.length, 2);
  const drugCols = drugLines[1].split(',');
  assert.equal(drugCols[11], '', 'empty quantity must stay blank, not 0');
  assert.equal(drugCols[12], '', 'null daysSupply must stay blank, not 0');
});

test('sql-studio unifies equivalent numeric values across set ops, DISTINCT, COUNT(DISTINCT), GROUP BY and JOIN while preserving text columns', async () => {
  const bundle = await loadOmopFiles([
    makeFile('a.csv', 'subject_num,value_as_number,measurement_source_value\n123.0,5.0,5.0\n123,5,5\n'),
    makeFile('b.csv', 'subject_num,value_as_number,label\n123,5,matched\n'),
  ]);

  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM a INTERSECT SELECT value_as_number FROM b').rows,
    [['5.0']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM a UNION SELECT value_as_number FROM b').rows,
    [['5.0']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM a EXCEPT SELECT value_as_number FROM b').rows,
    [],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT DISTINCT value_as_number FROM a').rows,
    [['5.0']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT COUNT(DISTINCT value_as_number) AS n FROM a').rows,
    [[1]],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT subject_num, COUNT(*) AS n FROM a GROUP BY subject_num').rows,
    [['123.0', 2]],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT a.subject_num, b.label FROM a INNER JOIN b ON a.subject_num = b.subject_num').rows,
    [['123.0', 'matched'], ['123', 'matched']],
  );
  // If a column is text in any branch of a set op, keep text representations distinct
  assert.deepEqual(
    executeOmopSql(
      bundle.tables,
      'SELECT measurement_source_value AS v FROM a UNION SELECT value_as_number AS v FROM b ORDER BY v ASC',
    ).rows,
    [['5'], ['5.0']],
  );
});

test('sql-studio aligns text-column ORDER BY with MIN/MAX using alphabetical locale order and places NULLs last in both directions', async () => {
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', [
      'measurement_id,measurement_source_value,concept_name,value_as_number',
      '1,2,Cherry,5',
      '2,10,banana,5.0',
      '3,30,Apple,',
      '4,30,Apple,NULL',
    ].join('\n')),
  ]);

  // Text code column: ORDER BY agrees with MIN and MAX ('10' < '2' < '30')
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT measurement_source_value FROM measurement ORDER BY measurement_source_value ASC LIMIT 1').rows,
    [['10']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT MIN(measurement_source_value) AS lo, MAX(measurement_source_value) AS hi FROM measurement').rows,
    [['10', '30']],
  );

  // Name column keeps alphabetical locale order ('Apple' < 'banana' < 'Cherry'), not code-unit order
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT DISTINCT concept_name FROM measurement ORDER BY concept_name ASC').rows,
    [['Apple'], ['banana'], ['Cherry']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT MIN(concept_name) AS lo, MAX(concept_name) AS hi FROM measurement').rows,
    [['Apple', 'Cherry']],
  );

  // NULLs remain last in both ASC and DESC
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM measurement ORDER BY value_as_number DESC LIMIT 1').rows,
    [['5']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM measurement ORDER BY value_as_number DESC').rows,
    [['5'], ['5.0'], [''], ['']],
  );
  assert.deepEqual(
    executeOmopSql(bundle.tables, 'SELECT value_as_number FROM measurement ORDER BY value_as_number ASC').rows,
    [['5'], ['5.0'], [''], ['']],
  );
});

test('network-aggregator counts distinct censored sites separately from censored rows in incidence_rate tables', async () => {
  const dupCensoredCsv = [
    'site,cohort_id,cases,person_years',
    'A,10,<5,500',
    'A,10,<5,500',
  ].join('\n');
  const dupRes = runNetworkAggregator(await loadOmopFiles([makeFile('dup_censored.csv', dupCensoredCsv)]), { minCellCount: 5 });
  assert.equal(dupRes.rows.length, 1);
  assert.equal(dupRes.rows[0][1], '1 (2 rows)');
  assert.equal(dupRes.rows[0][2], '1 (2 rows)');

  // Control: two distinct sites with 1 censored row each keep plain integer 2
  const twoSitesCsv = [
    'site,cohort_id,cases,person_years',
    'A,10,<5,500',
    'B,10,<5,500',
  ].join('\n');
  const twoSitesRes = runNetworkAggregator(await loadOmopFiles([makeFile('two_censored.csv', twoSitesCsv)]), { minCellCount: 5 });
  assert.equal(twoSitesRes.rows[0][1], 2);
  assert.equal(twoSitesRes.rows[0][2], 2);
});

test('meta-calibration and network-aggregator disambiguate names shared by multiple IDs within one site while keeping site-local IDs pooled by name', async () => {
  // Same analysis_name "Cox" for analysis_id 1 and 2 within one site -> separate groups in both apps
  const ambigAnalysisCsv = [
    'site,analysis_id,analysis_name,outcome_name,log_rr,se_log_rr',
    'A,1,Cox,MI,0,0.1',
    'B,1,Cox,MI,0,0.1',
    'A,2,Cox,MI,1,0.1',
    'B,2,Cox,MI,1,0.1',
  ].join('\n');
  const ambigBundle = await loadOmopFiles([makeFile('ambig_analysis.csv', ambigAnalysisCsv)]);

  const metaRes = runMetaCalibration(ambigBundle, { minCellCount: 0 });
  assert.equal(metaRes.details.groupCount, 2);
  assert.equal(metaRes.rows[0][2], 'MI · Cox (Analysis 1)');
  assert.ok(Math.abs(metaRes.rows[0][3] - 1) < 0.01);
  assert.equal(metaRes.rows[1][2], 'MI · Cox (Analysis 2)');
  assert.ok(Math.abs(metaRes.rows[1][3] - Math.exp(1)) < 0.01);

  const netRes = runNetworkAggregator(ambigBundle, { model: 'random' });
  assert.equal(netRes.rows.length, 2);
  assert.equal(netRes.rows[0][0], 'MI · Cox (Analysis 1)');
  assert.equal(netRes.rows[0][3], '1.000');
  assert.equal(netRes.rows[1][0], 'MI · Cox (Analysis 2)');
  assert.equal(netRes.rows[1][3], '2.718');

  // Ambiguous analysis names with 3 NCs each -> each analysis gets its own empirical null
  const ambigNcCsv = [
    'site,analysis_id,analysis_name,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,Cox,MI,target,0,0.1',
    'B,1,Cox,MI,target,0,0.1',
    'A,2,Cox,MI,target,0,0.1',
    'B,2,Cox,MI,target,0,0.1',
    'A,1,Cox,NC1a,negative_control,-0.02,0.1',
    'A,1,Cox,NC1b,negative_control,0.00,0.1',
    'A,1,Cox,NC1c,negative_control,0.02,0.1',
    'A,2,Cox,NC2a,negative_control,0.40,0.1',
    'A,2,Cox,NC2b,negative_control,0.50,0.1',
    'A,2,Cox,NC2c,negative_control,0.60,0.1',
  ].join('\n');
  const ambigNcRes = runMetaCalibration(await loadOmopFiles([makeFile('ambig_nc.csv', ambigNcCsv)]), { minCellCount: 0 });
  assert.equal(ambigNcRes.details.groups.length, 2);
  const g1 = ambigNcRes.details.groups.find(g => g.label === 'MI · Cox (Analysis 1)');
  const g2 = ambigNcRes.details.groups.find(g => g.label === 'MI · Cox (Analysis 2)');
  assert.ok(g1?.calibratedRandom && g2?.calibratedRandom);
  assert.ok(Math.abs(g1.calibratedRandom.rr - 1.0) < 0.02, 'Analysis 1 should calibrate against near-zero null');
  assert.ok(Math.abs(g2.calibratedRandom.rr - Math.exp(-0.5)) < 0.02, 'Analysis 2 should calibrate against 0.5 null');

  // Ambiguous comparison text with target_comparator_id 1 vs 2 within one site
  const ambigTcCsv = [
    'site,target_comparator_id,comparison,outcome_name,log_rr,se_log_rr',
    'A,1,X vs Y,MI,0,0.1',
    'A,2,X vs Y,MI,1,0.1',
  ].join('\n');
  const ambigTcNet = runNetworkAggregator(await loadOmopFiles([makeFile('ambig_tc.csv', ambigTcCsv)]), { model: 'random' });
  assert.deepEqual(ambigTcNet.rows.map(r => r[0]), ['X vs Y (TC 1) · MI', 'X vs Y (TC 2) · MI']);

  // Ambiguous name + a site having only the plain name (no ID) stays its own group without guessing
  const missingIdCsv = [
    'site,analysis_id,analysis_name,outcome_name,log_rr,se_log_rr',
    'A,1,Cox,MI,0,0.1',
    'A,2,Cox,MI,1,0.1',
    'B,1,,MI,0,0.1',
    'C,,Cox,MI,0.5,0.1',
  ].join('\n');
  const missingIdNet = runNetworkAggregator(await loadOmopFiles([makeFile('ambig_missing_id.csv', missingIdCsv)]), { model: 'random' });
  assert.deepEqual(missingIdNet.rows.map(r => r[0]), ['MI · Cox (Analysis 1)', 'MI · Cox (Analysis 2)', 'MI · Cox']);
  assert.equal(missingIdNet.rows[0][1], 2, 'Blank-name row with analysis_id=1 should unify with Cox (Analysis 1)');
  assert.equal(missingIdNet.rows[2][1], 1, 'Row with ambiguous name and no ID must stay its own group');

  // Control: site-local IDs differing ONLY BETWEEN sites must still pool by name
  const siteLocalCsv = [
    'site,outcome_id,outcome_name,log_rr,se_log_rr',
    'A,1,MI,0.2,0.1',
    'B,77,MI,0.4,0.1',
  ].join('\n');
  const siteLocalBundle = await loadOmopFiles([makeFile('site_local.csv', siteLocalCsv)]);
  const siteLocalNet = runNetworkAggregator(siteLocalBundle, { model: 'random' });
  assert.equal(siteLocalNet.rows.length, 1);
  assert.equal(siteLocalNet.rows[0][0], 'MI');
  assert.equal(siteLocalNet.rows[0][1], 2);
  const siteLocalMeta = runMetaCalibration(siteLocalBundle, { minCellCount: 0 });
  assert.equal(siteLocalMeta.details.groupCount, 1);
  assert.equal(siteLocalMeta.details.k, 2);

  // Incidence aggregator: disambiguate within-site ambiguous cohort/outcome names, keep plain name when ID missing, and pool site-local IDs
  const irAmbigCsv = [
    'site,cohort_id,cohort_name,outcome_id,outcome_name,cases,person_years',
    'A,10,T2DM,100,MI,10,1000',
    'A,20,T2DM,100,MI,90,1000',
    'B,,T2DM,200,MI,30,1000',
  ].join('\n');
  const irAmbigRes = runNetworkAggregator(await loadOmopFiles([makeFile('ir_ambig.csv', irAmbigCsv)]), { minCellCount: 0 });
  assert.deepEqual(
    irAmbigRes.rows.map(r => r[0]),
    ['T2DM (Cohort 10) · MI', 'T2DM (Cohort 20) · MI', 'T2DM · MI'],
  );
  assert.equal(irAmbigRes.rows[0][5], '10.00');
  assert.equal(irAmbigRes.rows[1][5], '90.00');
  assert.equal(irAmbigRes.rows[2][5], '30.00');
});

test('meta-calibration explains how to disambiguate controls with a shared analysis name', async () => {
  const run = async id => runMetaCalibration(await loadOmopFiles([makeFile('estimates.csv', [
    'site,analysis_id,analysis_name,outcome_name,estimate_type,log_rr,se_log_rr',
    'A,1,Primary,Target,target,0,0.1',
    'A,2,Primary,Target,target,0,0.1',
    ...[1, 2, 3].map(i => `A,${id},Primary,NC${i},negative_control,0.${i},0.1`),
  ].join('\n'))]));
  const ambiguous = await run('');
  assert.deepEqual(ambiguous.details.groups.map(g => g.matchingNegativeControls), [0, 0]);
  assert.match(ambiguous.note, /not calibrated.*at least 3.*analysis_id/i);
  const resolved = await run('1');
  const target = resolved.details.groups.find(g => g.label.includes('Analysis 1'));
  assert.equal(target.matchingNegativeControls, 3);
  assert.ok(target.calibratedRandom);
  assert.equal(resolved.details.groups.find(g => g.label.includes('Analysis 2')).calibratedRandom, null);
});
