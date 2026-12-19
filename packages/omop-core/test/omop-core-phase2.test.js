import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8 } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { scanSourceSchema } from '../src/source-scan.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { runAchillesExplorer } from '../src/achilles.js';
import { byarPoissonRateCi, runCohortDiagnostics } from '../src/diagnostics.js';
import { buildOmopEras, unionCoveredDays } from '../src/eras.js';
import { computeAuc, fitRidgeLogistic, runPropensityBalance, weightedSmd } from '../src/propensity.js';
import { applyComplementarySuppression, findUniquelySolvableVars, runDisclosureAudit } from '../src/disclosure.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function makeRichPhase2Files() {
  return [
    makeFile('CDM_SOURCE.csv', 'CDM_SOURCE_NAME,CDM_VERSION,VOCABULARY_VERSION\nPhase2 Test,v5.3.1,v5.0\n'),
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,month_of_birth,day_of_birth,race_concept_id,ethnicity_concept_id,location_id,person_source_value',
      '1,8532,1930,5,12,8527,38003564,10,001f4a87-70d0-435c-a4b9-1425f6928d33', // age > 89! + UUID
      '2,8507,1960,1,2,8527,38003564,10,PAT-002',
      '3,8532,1962,3,14,8527,38003564,10,PAT-003',
      '4,8507,1965,7,20,8527,38003564,10,PAT-004',
      '5,8532,1968,8,1,8527,38003564,10,PAT-005',
      '6,8507,1970,9,10,8527,38003564,10,PAT-006',
      '7,8532,1972,4,5,8516,38003564,10,PAT-007',
      '8,8507,1975,6,18,8527,38003564,10,PAT-008',
      '9,8532,1978,11,22,8527,38003564,10,PAT-009',
      '10,8507,1980,2,9,8527,38003564,10,PAT-010',
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},2018-01-01,2023-12-31,44814724`),
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id,days_supply,drug_source_value',
      // Person 1: two Celebrex branded exposures with 10-day gap -> roll up to 1118084 ingredient & merge into 1 era
      '1,1,1118088,2020-01-01,2020-01-30,38000177,30,213469',
      '2,1,1118088,2020-02-10,2020-03-10,38000177,30,213469',
      // Person 2..5: Target celecoxib (1118084)
      '3,2,1118084,2020-01-15,2020-04-15,38000177,90,140587',
      '4,3,1118084,2020-02-01,2020-05-01,38000177,90,140587',
      '5,4,1118084,2020-03-01,2020-06-01,38000177,90,140587',
      '6,5,1118084,2020-04-01,2020-07-01,38000177,90,140587',
      // Person 5 also takes diclofenac later (for overlap test!)
      '7,5,1124300,2020-09-01,2020-12-01,38000177,90,3355',
      // Person 6..10: Comparator diclofenac (1124300)
      '8,6,1124300,2020-01-20,2020-04-20,38000177,90,3355',
      '9,7,1124300,2020-02-15,2020-05-15,38000177,90,3355',
      '10,8,1124300,2020-03-10,2020-06-10,38000177,90,3355',
      '11,9,1124300,2020-04-10,2020-07-10,38000177,90,3355',
      '12,10,1124300,2020-05-01,2020-08-01,38000177,90,3355',
    ].join('\n')),
    makeFile('DRUG_ERA.csv', [
      'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count',
      '1,1,1118084,2020-01-01,2020-03-10,2',
      '2,2,1118084,2020-01-15,2020-04-15,1',
      '3,3,1118084,2020-02-01,2020-05-01,1',
      '4,4,1118084,2020-03-01,2020-06-01,1',
      '5,5,1118084,2020-04-01,2020-07-01,1',
      '6,5,1124300,2020-09-01,2020-12-01,1',
      '7,6,1124300,2020-01-20,2020-04-20,1',
      '8,7,1124300,2020-02-15,2020-05-15,1',
      '9,8,1124300,2020-03-10,2020-06-10,1',
      '10,9,1124300,2020-04-10,2020-07-10,1',
      '11,10,1124300,2020-05-01,2020-08-01,1',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id,condition_source_value',
      '1,1,80180,2019-08-01,2019-08-01,32020,396275006',
      '2,2,80180,2019-09-01,2019-09-01,32020,396275006',
      '3,3,80180,2019-10-01,2019-10-01,32020,396275006',
      '4,4,201826,2019-11-01,2019-11-01,32020,E11.9',
      '5,6,80180,2019-10-15,2019-10-15,32020,396275006',
      '6,7,201826,2019-12-01,2019-12-01,32020,E11.9',
      '7,1,192671,2020-02-15,2020-02-20,32020,K92.2',
      '8,6,192671,2020-03-15,2020-03-18,32020,K92.2',
      '9,9,0,2019-11-15,2019-11-15,32020,Gastrointestinal hemorrhage',
    ].join('\n')),
    makeFile('LOCATION.csv', 'location_id,zip,city,state\n10,02115,Boston,MA\n'),
    makeFile('NOTE.csv', 'note_id,person_id,note_date,note_text\n1,1,2020-01-10,Contact alice.smith@hospital.org or SSN 123-45-6789\n'),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31,',
      '1118088,celecoxib 200 MG Oral Capsule,Drug,RxNorm,Clinical Drug,S,213469,1970-01-01,2099-12-31,',
      '1124300,diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31,',
      '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31,',
      '201826,Type 2 diabetes mellitus,Condition,SNOMED,Clinical Finding,S,44054006,1970-01-01,2099-12-31,',
      '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31,',
      '35208414,Gastrointestinal hemorrhage unspecified,Condition,ICD10CM,4-char billing code,,K92.2,1970-01-01,2099-12-31,',
      '45576876,Type 2 diabetes mellitus without complications,Condition,ICD10CM,4-char billing code,,E11.9,1970-01-01,2099-12-31,',
    ].join('\n')),
    makeFile('CONCEPT_ANCESTOR.csv', [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
      '1118084,1118084,0,0',
      '1118084,1118088,1,1',
      '1124300,1124300,0,0',
    ].join('\n')),
    makeFile('CONCEPT_RELATIONSHIP.csv', [
      'concept_id_1,concept_id_2,relationship_id,valid_start_date,valid_end_date',
      '35208414,192671,Maps to,1970-01-01,2099-12-31',
      '45576876,201826,Maps to,1970-01-01,2099-12-31',
    ].join('\n')),
  ];
}

test('source schema scanner infers types, date formats, OMOP hints and censors rare values', async () => {
  const rawFiles = [
    makeFile('patients_raw.csv', [
      'patient_id,sex,dob,zip_code',
      '101,F,1980-05-01,02115',
      '102,F,1982-06-02,02115',
      '103,F,1984-07-03,02115',
      '104,F,1986-08-04,02115',
      '105,F,1988-09-05,02115',
      '106,M,1990-10-06,99999',
    ].join('\n')),
  ];
  const bundle = await loadOmopFiles(rawFiles);
  const scan = scanSourceSchema(bundle, { minCellCount: 5 });
  assert.equal(scan.details.tablesScanned, 1);
  const dobRow = scan.rows.find(r => r[1] === 'dob');
  assert.equal(dobRow[2], 'date');
  assert.equal(dobRow[3], 'YYYY-MM-DD');
  const sexRow = scan.rows.find(r => r[1] === 'sex');
  const topValsIdx = scan.headers.indexOf('top_values_censored');
  // 'F' has count 5 (shown), 'M' has count 1 (<5 -> censored!)
  assert.ok(sexRow[topValsIdx].includes('F (5)'));
  assert.ok(!sexRow[topValsIdx].includes('M (1)'));
  assert.match(scan.sql, /Suggested OMOP target: person/);
});

test('source schema scanner generates valid SQL, escapes hostile table names, omits identifier values and validates compact dates', async () => {
  const rawFiles = [
    makeFile("patient's\n--drop.csv", [
      'mrn,sex,dob,bad_compact',
      'MRN-998877,F,20200229,20200000',
      'MRN-998877,F,20200315,20200000',
      'MRN-998877,F,20200420,20200000',
      'MRN-998877,F,20200510,20200000',
      'MRN-998877,F,20200612,20200000',
      'MRN-998877,F,20200701,20200000',
    ].join('\n')),
  ];
  const bundle = await loadOmopFiles(rawFiles);
  const scan = scanSourceSchema(bundle, { minCellCount: 5 });
  const topValsIdx = scan.headers.indexOf('top_values_censored');
  // Frequent MRN identifier values must be omitted even when count >= minCellCount
  const mrnRow = scan.rows.find(r => r[1] === 'mrn');
  assert.equal(mrnRow[topValsIdx], '[identifier values omitted]');
  assert.ok(!scan.csv.includes('MRN-998877'));
  // Valid compact date recognized, invalid month/day 00 rejected
  const dobRow = scan.rows.find(r => r[1] === 'dob');
  assert.equal(dobRow[2], 'date');
  assert.equal(dobRow[3], 'YYYYMMDD');
  const badCompactRow = scan.rows.find(r => r[1] === 'bad_compact');
  assert.notEqual(badCompactRow[2], 'date');
  // Starter SQL places commas BEFORE inline -- comments and escapes single quotes / newlines
  const selectLines = scan.sql.split('\n').filter(l => l.includes(' -- -> '));
  assert.ok(selectLines.length >= 2);
  assert.ok(selectLines[0].includes(', -- -> '));
  assert.ok(!scan.sql.includes("read_csv_auto('patient's"));
  assert.ok(!scan.sql.includes('\n--drop'));
});

test('code mapper resolves exact codes via Maps to and lexical TF-IDF as SUGGESTED without cross-domain false matches', async () => {
  const bundle = await loadOmopFiles(makeRichPhase2Files());
  const mapped = mapSourceCodes(bundle, { domain: 'Condition', minScore: 0.6, unmappedOnly: false });
  // K92.2 -> ICD10CM 35208414 -> Maps to SNOMED 192671 (human review required -> SUGGESTED)
  const k92 = mapped.rows.find(r => r[0] === 'K92.2');
  assert.equal(k92[4], 'SUGGESTED');
  assert.equal(k92[6], 'code_maps_to');
  assert.equal(k92[7], 192671);
  // Free-text unmapped source value "Gastrointestinal hemorrhage" matches SNOMED 192671 via TF-IDF
  const giText = mapped.rows.find(r => r[0] === 'Gastrointestinal hemorrhage');
  assert.equal(giText[4], 'SUGGESTED');
  assert.equal(giText[6], 'tfidf_lexical');
  assert.equal(giText[7], 192671);
  assert.ok(mapped.stcmCsv.startsWith('source_code,source_concept_id,source_vocabulary_id,'));
  assert.ok(mapped.stcmCsv.includes('K92.2,0,LOCAL_SOURCE,'));

  // Regression: hyphenated LOINC code '2345-7' (Measurement) must NOT match Condition source '23457',
  // all-digit strings must NOT auto-match by concept_id, and CDM metadata table must NOT hijack clinical mode.
  const regressionFiles = [
    ...makeRichPhase2Files(),
    makeFile('METADATA.csv', 'metadata_id,metadata_concept_id,name,value_as_string\n1,0,ETL run,v1\n'),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '3000963,Hemoglobin [Mass/volume] in Blood,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31,',
      '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31,',
      '35208414,Gastrointestinal hemorrhage unspecified,Condition,ICD10CM,4-char billing code,,K92.2,1970-01-01,2099-12-31,',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id,condition_source_value',
      '1,1,0,2020-01-01,2020-01-01,32020,23457',
      '2,2,0,2020-01-02,2020-01-02,32020,192671',
      '3,3,0,2020-01-03,2020-01-03,32020,K92.2',
      '4,4,0,2020-01-04,2020-01-04,32020,RARE-PATIENT-NOTE-99',
    ].join('\n')),
  ];
  const regBundle = await loadOmopFiles(regressionFiles);
  const regMap = mapSourceCodes(regBundle, { domain: 'all', minScore: 0.6, unmappedOnly: false, minCellCount: 0 });
  assert.ok(!regMap.rows.some(r => r[0] === 'ETL run'), 'CDM metadata table must not hijack clinical extraction');
  const code23457 = regMap.rows.find(r => r[0] === '23457');
  assert.equal(code23457[4], 'UNMAPPED');
  assert.notEqual(code23457[7], 3000963);
  const rawId = regMap.rows.find(r => r[0] === '192671');
  assert.equal(rawId[4], 'UNMAPPED');

  // Rare raw source strings must be redacted when minCellCount > 0
  const suppressedMap = mapSourceCodes(regBundle, { domain: 'all', minScore: 0.6, minCellCount: 5 });
  assert.ok(!suppressedMap.csv.includes('RARE-PATIENT-NOTE-99'));
  assert.ok(!suppressedMap.stcmCsv.includes('RARE-PATIENT-NOTE-99'));
});

test('Achilles explorer enforces Analysis 109 continuous full-year obs, Analysis 3 exact birth year, imported numeric strata and min/max suppression', async () => {
  const bundle = await loadOmopFiles(makeRichPhase2Files());
  const local = runAchillesExplorer(bundle, { focusDomain: 'Condition', minCellCount: 0 });
  assert.equal(local.details.mode, 'local-achilles');
  assert.equal(local.stats['Persons'], '10');
  assert.ok(local.rows.some(r => r[0] === 400 && r[2] === '80180'));
  // Analysis 3 emits exact birth years (not decades)
  const a3Rows = local.rows.filter(r => r[0] === 3);
  assert.ok(a3Rows.some(r => r[2] === '1930' && r[3] === '1930'));
  assert.ok(!a3Rows.some(r => /s$/.test(r[2])));

  // Analysis 109 counts only full-year continuous observation (Jan 1 – Dec 31)
  const partialBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1980\n2,8507,1980\n'),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,2020-01-01,2020-12-31,44814724', // full year 2020
      '2,2,2020-06-01,2020-12-31,44814724', // partial year 2020 -> must NOT count in Analysis 109
    ].join('\n')),
  ]);
  const partialAch = runAchillesExplorer(partialBundle, { minCellCount: 0 });
  const a109 = partialAch.rows.find(r => r[0] === 109 && r[2] === '2020');
  assert.equal(a109[4], '1');

  // Min/Max in distribution table masked when minCellCount > 0, and single small gender gets complementary suppression
  const smallGenderBundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1980`),
      ...Array.from({ length: 8 }, (_, i) => `${i + 11},8507,1985`),
      '19,0,1990',
      '20,0,1990',
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      ...Array.from({ length: 20 }, (_, i) => `${i + 1},${i + 1},2019-01-01,2022-12-31,44814724`),
    ].join('\n')),
  ]);
  const supAch = runAchillesExplorer(smallGenderBundle, { minCellCount: 5 });
  const a2Rows = supAch.rows.filter(r => r[0] === 2);
  // 2 gender rows (Unknown=2 and Male=8) must be suppressed so 20 - 10 cannot recover 2
  assert.equal(a2Rows.filter(r => r[4] === '[suppressed]').length, 2);
  const dist105 = supAch.details.table.rows.find(r => r[0] === 105);
  assert.equal(dist105[3], '—'); // Min masked
  assert.equal(dist105[7], '—'); // Max masked

  // Imported achilles_results must NOT look up numeric strata (year 1985 / 2020) as concept_ids
  const importedBundle = await loadOmopFiles([
    makeFile('achilles_results.csv', 'analysis_id,stratum_1,count_value\n1,,250\n2,8532,140\n3,1985,25\n109,2020,200\n'),
  ]);
  const imp = runAchillesExplorer(importedBundle, { minCellCount: 5 });
  assert.equal(imp.details.mode, 'imported-achilles');
  assert.equal(imp.stats['Persons'], '250');
  const impYob = imp.rows.find(r => r[0] === 3 && r[2] === '1985');
  assert.equal(impYob[3], '1985');
  const imp109 = imp.rows.find(r => r[0] === 109 && r[2] === '2020');
  assert.equal(imp109[3], '2020');
});

test('cohort diagnostics computes Byar Poisson 95% CIs, excludes prevalent cases, formats negative imported counts and applies complementary overlap suppression', async () => {
  const zeroCi = byarPoissonRateCi(0, 100);
  assert.equal(zeroCi.rate, 0);
  assert.ok(zeroCi.upper > 36 && zeroCi.upper < 38);
  const posCi = byarPoissonRateCi(25, 500);
  assert.equal(posCi.rate, 50);
  assert.ok(posCi.lower > 32 && posCi.lower < 35);
  assert.ok(posCi.upper > 72 && posCi.upper < 75);

  const bundle = await loadOmopFiles(makeRichPhase2Files());
  const diag = runCohortDiagnostics(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    minCellCount: 0,
  });
  assert.equal(diag.details.targetN, '5');
  assert.equal(diag.details.comparatorN, '6');
  // Person 5 is in both cohorts (celecoxib Apr 2020, diclofenac Sep 2020)
  assert.equal(diag.details.overlap.both, '1');
  assert.equal(diag.details.overlap.targetFirst, '1');
  assert.ok(diag.incidenceCsv.includes('IR / 1,000 PY'));

  // Complementary overlap suppression: when both=1 < 5, targetOnly & comparatorOnly must also be suppressed
  const diagSup = runCohortDiagnostics(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    minCellCount: 5,
  });
  assert.equal(diagSup.details.overlap.both, '[suppressed]');
  assert.equal(diagSup.details.overlap.targetOnly, '[suppressed]');
  assert.equal(diagSup.details.overlap.comparatorOnly, '[suppressed]');

  // Regression High 4: 2010 event with 2020 observation period is prevalent and must yield 0 incident cases
  const prevBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n2,8507,1970\n'),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,2020-01-01,2020-12-31,44814724',
      '2,2,2020-01-01,2020-12-31,44814724',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
      '1,1,201826,2010-05-01,2010-05-01,32020', // prevalent 10 years before obs start!
    ].join('\n')),
  ]);
  const prevDiag = runCohortDiagnostics(prevBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '201826',
    minCellCount: 0,
  });
  assert.equal(prevDiag.details.prevalentExcluded, '1');
  assert.equal(prevDiag.details.overallIncidence.rate, 0);

  // Imported OHDSI negative censored counts (e.g. -5) must be formatted as <5
  const negImport = await loadOmopFiles([
    makeFile('cohort_count.csv', 'cohort_id,cohort_subjects,cohort_entries\n1,-5,-5\n'),
  ]);
  const negRes = runCohortDiagnostics(negImport, { minCellCount: 5 });
  assert.equal(negRes.rows[0][3], '<5');
});

test('era builder matches OHDSI persistence boundary, keeps all combination-drug ingredients, handles stockpiling and computes exact PDC/MPR', async () => {
  assert.equal(unionCoveredDays([[1, 10], [5, 15], [20, 25]]), 21);

  const bundle = await loadOmopFiles(makeRichPhase2Files());
  // Person 1 had two Celebrex (1118088) fills: Jan 1..Jan 30 & Feb 10..Mar 10 (10-day gap <= 30d)
  const eras = buildOmopEras(bundle, {
    eraType: 'drug_era',
    persistenceDays: 30,
    rollupToIngredient: true,
    stockpile: false,
  });
  const p1Eras = eras.rows.filter(r => r[1] === '1');
  assert.equal(p1Eras.length, 1);
  assert.equal(p1Eras[0][2], 1118084); // rolled up to Ingredient celecoxib
  assert.equal(p1Eras[0][3], '2020-01-01');
  assert.equal(p1Eras[0][4], '2020-03-10');
  assert.equal(p1Eras[0][5], 2); // 2 exposures collapsed
  assert.equal(p1Eras[0][6], 10); // 10 gap days (Jan 31..Feb 9)

  // Shorter persistence window (5d) splits Person 1 into 2 separate eras
  const split = buildOmopEras(bundle, { eraType: 'drug_era', persistenceDays: 5, rollupToIngredient: true });
  assert.equal(split.rows.filter(r => r[1] === '1').length, 2);

  // Exact OHDSI boundary: 30 uncovered days (Jan 1..10 & Feb 10..20 => s - curE = 31 > 30) must SPLIT,
  // while 29 uncovered days (Jan 1..10 & Feb 9..20 => s - curE = 30 <= 30) must MERGE;
  // combination drug with 2 Ingredient ancestors at different separation levels must emit BOTH ingredients.
  const edgeBundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '101,Ingredient A,Drug,RxNorm,Ingredient,S,A,1970-01-01,2099-12-31,',
      '102,Ingredient B,Drug,RxNorm,Ingredient,S,B,1970-01-01,2099-12-31,',
      '999,Combo A+B,Drug,RxNorm,Clinical Drug,S,AB,1970-01-01,2099-12-31,',
    ].join('\n')),
    makeFile('CONCEPT_ANCESTOR.csv', [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
      '101,999,1,1',
      '102,999,2,2',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id',
      // Person 1: exact 30 uncovered days (Jan 11..Feb 9 inclusive) -> MUST split under 30d window
      '1,1,101,2020-01-01,2020-01-10,38000177',
      '2,1,101,2020-02-10,2020-02-20,38000177',
      // Person 2: 29 uncovered days (Jan 11..Feb 8) -> MUST merge under 30d window
      '3,2,101,2020-01-01,2020-01-10,38000177',
      '4,2,101,2020-02-09,2020-02-20,38000177',
      // Person 3: Combo drug -> MUST emit eras for both Ingredient 101 and Ingredient 102
      '5,3,999,2020-01-01,2020-01-30,38000177',
    ].join('\n')),
  ]);
  const edgeEras = buildOmopEras(edgeBundle, { eraType: 'drug_era', persistenceDays: 30, rollupToIngredient: true });
  assert.equal(edgeEras.rows.filter(r => r[1] === '1').length, 2);
  assert.equal(edgeEras.rows.filter(r => r[1] === '2').length, 1);
  assert.deepEqual(
    edgeEras.rows.filter(r => r[1] === '3').map(r => r[2]).sort((a, b) => a - b),
    [101, 102],
  );
});

test('propensity score engine fits L2 logistic regression, computes AUC/equipoise and caps only upper tail for ATT comparators', async () => {
  // Synthetic separable data for ridge logistic + AUC check
  const X = [[1, -2], [1, -1], [1, 0], [1, 1], [1, 2], [1, 3]];
  const y = [0, 0, 0, 1, 1, 1];
  const fit = fitRidgeLogistic(X, y, { lambda: 0.5 });
  assert.equal(fit.converged, true);
  assert.equal(computeAuc(y, fit.scores), 1);
  assert.equal(weightedSmd([1, 1], [1, 1], [0, 0], [1, 1], true), Infinity);

  const bundle = await loadOmopFiles(makeRichPhase2Files());
  const matched = runPropensityBalance(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    method: 'match_1_to_1',
    caliperSd: 1.0,
    topCovariates: 4,
  });
  assert.equal(matched.details.converged, true);
  assert.ok(matched.count >= 2);
  assert.ok(matched.transferCsv.startsWith('subject_id,arm,treatment,index_date,propensity_score,preference_score,weight,'));

  const iptw = runPropensityBalance(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    method: 'iptw_ate',
    trimPct: 1,
  });
  assert.equal(iptw.count, 9); // 10 persons minus Person 5 (overlap excluded)
  assert.ok(iptw.details.essTarget > 0 && iptw.details.essComparator > 0);

  // ATT upper-tail capping must NEVER raise small lower-tail comparator weights or touch treated w=1
  const attUncapped = runPropensityBalance(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    method: 'iptw_att',
    trimPct: 0,
  });
  const attCapped = runPropensityBalance(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    method: 'iptw_att',
    trimPct: 10,
  });
  const uncappedMinCtrl = Math.min(...attUncapped.rows.filter(r => r[2] === 0).map(r => r[6]));
  const cappedMinCtrl = Math.min(...attCapped.rows.filter(r => r[2] === 0).map(r => r[6]));
  assert.equal(cappedMinCtrl, uncappedMinCtrl);
  for (const r of attCapped.rows.filter(row => row[2] === 1)) {
    assert.equal(r[6], 1);
  }
});

test('disclosure audit catches full-schema PHI, protects cross-tab marginals from inversion and randomizes re-keyed person order', async () => {
  // Complementary suppression check: single cell < 5 in row 0 must trigger secondary suppression
  const mat = [
    [2, 10, 20],
    [15, 12, 30],
  ];
  const comp = applyComplementarySuppression(mat, 5);
  assert.equal(comp.primaryCount, 1);
  assert.ok(comp.secondaryCount >= 2);
  for (let r = 0; r < 2; r += 1) {
    const cnt = comp.suppressed[r].filter(Boolean).length;
    assert.ok(cnt === 0 || cnt >= 2);
  }
  for (let c = 0; c < 3; c += 1) {
    const cnt = [0, 1].filter(r => comp.suppressed[r][c]).length;
    assert.ok(cnt === 0 || cnt >= 2);
  }

  // Regression High 2: Female 50 / Male 47 / Other 3 all in one age band -> row totals & complements must prevent recovering 3 or 47
  const sparseMat = [
    [50, 0],
    [47, 0],
    [3, 0],
  ];
  const sparseComp = applyComplementarySuppression(sparseMat, 5);
  assert.equal(sparseComp.suppressed[2][0], true); // Other=3 primary suppressed
  assert.equal(sparseComp.suppressed[1][0], true); // Male=47 secondary suppressed
  assert.equal(sparseComp.rowTotalSuppressed[2], true); // Other row total suppressed
  assert.equal(sparseComp.rowTotalSuppressed[1], true); // Male row total suppressed

  // Regression High 1: email & ssn columns on person table MUST be flagged (never PASS!)
  const phiBundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,email,ssn,mrn',
      ...Array.from({ length: 50 }, (_, i) => `${i + 1},8532,1970,user${i}@example.org,123-45-6789,MRN-${i + 100}`),
      ...Array.from({ length: 47 }, (_, i) => `${i + 51},8507,1970,user${i + 50}@example.org,987-65-4321,MRN-${i + 200}`),
      ...Array.from({ length: 3 }, (_, i) => `${i + 98},0,1970,other${i}@example.org,555-55-5555,MRN-${i + 300}`),
    ].join('\n')),
  ]);
  const phiAudit = runDisclosureAudit(phiBundle, { kThreshold: 5, minCellCount: 5, randomSeed: 123 });
  assert.ok(!phiAudit.rows.some(r => r[0] === 'PASS'));
  assert.ok(phiAudit.rows.some(r => /Direct-identifier column/.test(r[1])));
  assert.ok(phiAudit.rows.some(r => /Email/.test(r[1])));
  assert.ok(phiAudit.rows.some(r => /US SSN/.test(r[1])));
  // Zero-echo invariant: no raw email, SSN or MRN anywhere in CSV or note
  assert.ok(!phiAudit.csv.includes('example.org'));
  assert.ok(!phiAudit.csv.includes('123-45-6789'));
  assert.ok(!phiAudit.csv.includes('MRN-'));
  // Uniform [suppressed] label & masked minK (<5, never exact 3)
  assert.ok(!phiAudit.crossTabCsv.includes('<5'));
  assert.ok(phiAudit.crossTabCsv.includes('[suppressed]'));
  assert.equal(phiAudit.details.minK, '<5');
  assert.ok(!phiAudit.note.includes('min k = 3'));
  // Chart must not allow 100 - 0 - 97 = 3 recovery (at-risk bucket count=3 is suppressed AND complement is suppressed)
  assert.equal(phiAudit.plot, null);

  const bundle = await loadOmopFiles(makeRichPhase2Files());
  const audit = runDisclosureAudit(bundle, { kThreshold: 5, minCellCount: 5, maxDateShiftDays: 30, randomSeed: 42 });
  assert.equal(audit.transferCsv, null); // handoff strictly disabled!
  assert.ok(audit.rows.some(r => /Age > 89/.test(r[1])));
  assert.ok(audit.rows.some(r => /US SSN/.test(r[1])));
  assert.ok(audit.rows.some(r => /Email/.test(r[1])));
  assert.ok(audit.rows.some(r => /UUID/.test(r[1])));
  assert.ok(audit.rows.some(r => /5-digit US ZIP/.test(r[1])));
  // Zero-echo invariant: raw SSN, email and UUID must NEVER appear in audit CSV or note!
  assert.ok(!audit.csv.includes('123-45-6789'));
  assert.ok(!audit.csv.includes('alice.smith@hospital.org'));
  assert.ok(!audit.csv.includes('001f4a87-70d0-435c'));
  assert.ok(!audit.note.includes('123-45-6789'));
  // De-identified person export top-codes 1930 birth year to refYear - 90 and scrubs UUID
  assert.ok(!audit.deidPersonCsv.includes('001f4a87'));
  assert.ok(!audit.deidPersonCsv.includes(',1930,'));
  // Shifted observation_period preserves exact duration (2018-01-01..2023-12-31 = 2190 days)
  const obsLine = audit.deidObsCsv.trim().split('\n')[1].split(',');
  const durMs = Date.parse(obsLine[3]) - Date.parse(obsLine[2]);
  assert.equal(Math.round(durMs / 86_400_000), 2190);
});

test('regression: disclosure scan catches *_id SSN, name, birth_date, person_source_value; RREF fuzz finds 0 leaks; k<minCellCount hides complement', async () => {
  // Finding 1: SSN inside patient_id (*_id), full names in `name`, dates in `birth_date`, MRNs in `person_source_value`
  const sneakyBundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,person_source_value',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1975,MRN-${9000 + i}`),
    ].join('\n')),
    makeFile('patient_link.csv', [
      'patient_id,name,birth_date',
      ...Array.from({ length: 10 }, (_, i) => `123-45-600${i},Alice Patient ${i},1975-03-1${i}`),
    ].join('\n')),
  ]);
  const sneakyAudit = runDisclosureAudit(sneakyBundle, { kThreshold: 5, minCellCount: 5 });
  assert.ok(!sneakyAudit.rows.some(r => r[0] === 'PASS'));
  assert.ok(sneakyAudit.rows.some(r => r[2] === 'patient_link' && r[3] === 'patient_id' && /US SSN/.test(r[1])));
  assert.ok(sneakyAudit.rows.some(r => r[2] === 'patient_link' && r[3] === 'name'));
  assert.ok(sneakyAudit.rows.some(r => r[2] === 'patient_link' && r[3] === 'birth_date'));
  assert.ok(sneakyAudit.rows.some(r => r[2] === 'person' && r[3] === 'person_source_value'));
  assert.ok(!sneakyAudit.csv.includes('123-45-6000'));
  assert.ok(!sneakyAudit.csv.includes('Alice Patient'));
  assert.ok(!sneakyAudit.csv.includes('MRN-9000'));

  // Finding 2: Exact Opus counterexample + 500-table deterministic RREF fuzz (0 linear leaks)
  const counterMat = [[0, 2, 3, 0, 4, 0, 4], [0, 19, 4, 8, 29, 1, 3], [17, 2, 2, 0, 4, 0, 7]];
  const counterRes = applyComplementarySuppression(counterMat, 5);
  assert.equal(
    findUniquelySolvableVars(counterMat, counterRes.suppressed, counterRes.rowTotalSuppressed, counterRes.colTotalSuppressed, counterRes.grandTotalSuppressed).length,
    0,
  );
  let seed = 0x51a7f00d;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let t = 0; t < 500; t += 1) {
    const nR = 2 + Math.floor(rng() * 4);
    const nC = 2 + Math.floor(rng() * 7);
    const m = Array.from({ length: nR }, () => Array.from({ length: nC }, () => {
      const p = rng();
      if (p < 0.35) return 0;
      if (p < 0.65) return 1 + Math.floor(rng() * 4);
      return 5 + Math.floor(rng() * 35);
    }));
    const out = applyComplementarySuppression(m, 5);
    const leaks = findUniquelySolvableVars(m, out.suppressed, out.rowTotalSuppressed, out.colTotalSuppressed, out.grandTotalSuppressed);
    assert.equal(leaks.length, 0);
  }

  // Low 2: When kThreshold < minCellCount and Safe bucket < minCellCount, riskyPersons must be suppressed
  const lowKBundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id',
      // 3 people in same class (k=3 >= kThreshold=2 -> Safe=3 < minCellCount=5!), plus 20 unique people (risky=20)
      '1,8532,1970,8527',
      '2,8532,1970,8527',
      '3,8532,1970,8527',
      ...Array.from({ length: 20 }, (_, i) => `${i + 4},8507,1970,${9000 + i}`),
    ].join('\n')),
    makeFile('CARE_SITE.csv', 'care_site_id,care_site_name\n1,General Hospital\n'),
  ]);
  const lowKAudit = runDisclosureAudit(lowKBundle, { kThreshold: 2, minCellCount: 5 });
  assert.equal(lowKAudit.details.riskyPersons, '[suppressed]');
  // care_site.care_site_name is a facility name, not a direct patient identifier
  assert.ok(!lowKAudit.rows.some(r => r[2] === 'care_site' && r[3] === 'care_site_name'));

  // Residual High 2 regression: when grandTotalSuppressed triggers, plot must be null and no published figure may reveal totalPersons
  const gplotMat = [[20, 27, 0, 0, 14, 0, 25], [1, 3, 2, 1, 4, 0, 15], [25, 1, 24, 0, 0, 20, 1]];
  const gplotOut = applyComplementarySuppression(gplotMat, 5);
  assert.equal(
    findUniquelySolvableVars(gplotMat, gplotOut.suppressed, gplotOut.rowTotalSuppressed, gplotOut.colTotalSuppressed, gplotOut.grandTotalSuppressed).length,
    0,
  );
  // Build a 67-person dataset whose cross-tab triggers grandTotalSuppressed = true,
  // and verify unconditionally that plot === null and NO published figure leaks 67.
  const gtMat = [[3, 0, 1, 0, 0, 0, 0], [0, 22, 0, 19, 0, 2, 0], [3, 0, 7, 0, 0, 2, 8]];
  const gtGenders = [8532, 8507, 0];
  const gtYobs = [2005, 1985, 1970, 1955, 1940, 1925, ''];
  const gtRows = ['person_id,gender_concept_id,year_of_birth,race_concept_id'];
  let gtId = 1;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 7; c += 1) {
      for (let k = 0; k < gtMat[r][c]; k += 1) {
        gtRows.push(`${gtId},${gtGenders[r]},${gtYobs[c]},8527`);
        gtId += 1;
      }
    }
  }
  const degBundle = await loadOmopFiles([makeFile('PERSON.csv', gtRows.join('\n'))]);
  const degAudit = runDisclosureAudit(degBundle, { kThreshold: 5, minCellCount: 5 });
  assert.equal(degAudit.details.totalPersons, '[suppressed]');
  assert.equal(degAudit.plot, null);
  assert.equal(degAudit.details.riskyPersons, '[suppressed]');
  assert.ok(!degAudit.note.includes(' 67 '));
  assert.ok(!degAudit.csv.includes(',67,'));

  // Regression: Ages > 89 (finding, stat, details) MUST be masked whenever the 90+ column total is suppressed
  const age90Mat = [[2, 0, 18, 0, 0, 0, 27], [0, 26, 25, 0, 0, 22, 0], [0, 0, 0, 0, 13, 0, 9]];
  const age90Rows = ['person_id,gender_concept_id,year_of_birth,race_concept_id'];
  let a90Id = 1;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 7; c += 1) {
      for (let k = 0; k < age90Mat[r][c]; k += 1) {
        age90Rows.push(`${a90Id},${gtGenders[r]},${gtYobs[c]},8527`);
        a90Id += 1;
      }
    }
  }
  const age90Bundle = await loadOmopFiles([makeFile('PERSON.csv', age90Rows.join('\n'))]);
  const age90Audit = runDisclosureAudit(age90Bundle, { kThreshold: 5, minCellCount: 5 });
  const colTotalRow = age90Audit.details.table.rows[age90Audit.details.table.rows.length - 1];
  assert.equal(colTotalRow[6], '[suppressed]'); // 90+ column total suppressed
  assert.equal(age90Audit.details.agesOver89, '[suppressed]');
  assert.equal(age90Audit.stats['Ages > 89'], '[suppressed]');
  const age90Finding = age90Audit.rows.find(r => r[1] === 'HIPAA Safe Harbor: Age > 89');
  assert.equal(age90Finding[4], '[suppressed]');
});

test('regression: diagnostics splits person-time by age without migration bias, hides overall IR when any stratum suppressed, and code mapper blocks cross-vocab exact hits', async () => {
  // Finding 5: 10 people born in 1958 observed 2015-01-01..2025-12-31 (ages 57..67);
  // 5 have incident event in 2024 (age 66), 5 have no event.
  // Both cases and non-cases MUST contribute person-time to 65-79 (so At Risk in 65-79 is 10, NOT 5!).
  const agingBundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1958`),
      // Plus 2 young females (<30) with events to test Finding 3 suppression
      '11,8532,2000',
      '12,8532,2000',
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},2015-01-01,2025-12-31,44814724`),
      '11,11,2020-01-01,2025-12-31,44814724',
      '12,12,2020-01-01,2025-12-31,44814724',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id',
      ...Array.from({ length: 5 }, (_, i) => `${i + 1},${i + 1},201826,2024-06-01,2024-06-01,32020`),
      '6,11,201826,2022-06-01,2022-06-01,32020',
      '7,12,201826,2022-07-01,2022-07-01,32020',
    ].join('\n')),
  ]);
  const agingUnsup = runCohortDiagnostics(agingBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '201826',
    minCellCount: 0,
  });
  const row65 = agingUnsup.details.table.rows.find(r => r[0] === '65–79 · Female');
  assert.equal(row65[1], '10'); // All 10 aging subjects contribute time at risk to 65-79!
  assert.equal(row65[2], '5');

  // Finding 3: With minCellCount=5, <30 · Female (2 cases) is suppressed -> overall IR/CI MUST be hidden too
  const agingSup = runCohortDiagnostics(agingBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '201826',
    minCellCount: 5,
  });
  assert.equal(agingSup.details.overallIncidence, null);
  assert.equal(agingSup.stats['Overall IR / 1,000 PY'], '—');
  assert.ok(agingSup.details.table.rows.filter(r => r[2] === '[suppressed]').length >= 2);

  // Finding 4: Undeclared-domain source list `23457` ("serum glucose") must NOT match SNOMED Condition code `23457`
  const crossVocabBundle = await loadOmopFiles([
    makeFile('local_labs.csv', 'source_code,source_code_description,frequency\n23457,serum glucose,25\n'),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '999001,Disorder of foot,Condition,SNOMED,Clinical Finding,S,23457,1970-01-01,2099-12-31,',
      '3004501,Glucose [Mass/volume] in Serum or Plasma,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31,',
    ].join('\n')),
  ]);
  const mapped = mapSourceCodes(crossVocabBundle, { domain: 'all', minScore: 0.6, minCellCount: 5 });
  assert.notEqual(mapped.rows[0][7], 999001);
  assert.equal(mapped.rows[0][7], 3004501); // TF-IDF matches Glucose in Serum!

  // Low 3: Imported achilles_results complementary suppression on gender (2) and ethnicity (5) partitions
  const impAchBundle = await loadOmopFiles([
    makeFile('achilles_results.csv', 'analysis_id,stratum_1,count_value\n1,,100\n2,8532,50\n2,8507,47\n2,0,3\n5,38003564,97\n5,38003563,3\n'),
  ]);
  const impAch = runAchillesExplorer(impAchBundle, { minCellCount: 5 });
  const a2 = impAch.rows.filter(r => r[0] === 2);
  assert.equal(a2.filter(r => r[4] === '[suppressed]').length, 2);
  const a5 = impAch.rows.filter(r => r[0] === 5);
  assert.equal(a5.filter(r => r[4] === '[suppressed]').length, 2);
});
