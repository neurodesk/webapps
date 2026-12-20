import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { detectCdmVersion, OMOP_TABLES } from '../src/schema.js';
import { loadOmopFiles } from '../src/loader.js';
import { runCdmMigrator } from '../src/cdm-migrator.js';
import { runEtlDesigner } from '../src/etl-designer.js';
import { loadAresBundle, runAresExplorer } from '../src/ares-explorer.js';
import { loadSyntheticPairBundle, runSyntheticEval } from '../src/synthetic-eval.js';
import { runStrategusStudio } from '../src/strategus-studio.js';
import { runOmopSketch } from '../src/sketch.js';

function makeZipFile(name, entriesObj) {
  const mapped = {};
  for (const [k, v] of Object.entries(entriesObj)) {
    mapped[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  const bytes = zipSync(mapped, { level: 1 });
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeJsonFile(name, obj) {
  const bytes = strToU8(JSON.stringify(obj));
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

test('CDM v5.5 schema detection and bidirectional v5.3 <-> v5.4 <-> v5.5 migration', async () => {
  assert.equal(OMOP_TABLES.pack_content.v55Only, true);
  assert.equal(OMOP_TABLES.concept_metadata.v55Only, true);
  assert.equal(OMOP_TABLES.concept_relationship_metadata.v55Only, true);

  const v53Zip = makeZipFile('sample_v53.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_source_abbreviation,cdm_holder,cdm_release_date,cdm_version\nTestDB,TDB,Org,2024-01-01,v5.3.1\n',
    'visit_occurrence.csv': 'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id,admitting_source_concept_id,discharge_to_concept_id\n1,1,9201,2023-01-01,2023-01-02,32817,0,0\n',
    'measurement.csv': 'measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id\n1,1,3000963,2023-01-01,32817\n',
    'observation.csv': 'observation_id,person_id,observation_concept_id,observation_date,observation_type_concept_id\n1,1,4005823,2023-01-01,32817\n',
    'specimen.csv': 'specimen_id,person_id,specimen_concept_id,specimen_type_concept_id,specimen_date\n1,1,4048506,32817,2023-01-01\n',
    'vocabulary.csv': 'vocabulary_id,vocabulary_name,vocabulary_concept_id\nSNOMED,SNOMED CT,44819097\n',
  });
  const v53Bundle = await loadOmopFiles([v53Zip]);

  // Upgrade v5.3.1 -> v5.5
  const to55 = runCdmMigrator(v53Bundle, { targetVersion: '5.5', includeEmptyV54Tables: true, exportMigratedZip: true, minCellCount: 0 });
  assert.equal(to55.details.targetVersion, 'v5.5');
  assert.match(to55.migrationSql, /ADD COLUMN "value_as_source_concept_id" INTEGER/);
  assert.match(to55.migrationSql, /ADD COLUMN "value_as_date" DATE/);
  assert.match(to55.migrationSql, /ADD COLUMN "visit_occurrence_id" INTEGER/);
  assert.match(to55.migrationSql, /ADD COLUMN "cdm_release_identifier" VARCHAR\(255\)/);
  assert.match(to55.migrationSql, /CREATE TABLE IF NOT EXISTS "pack_content"/);
  assert.match(to55.migrationSql, /CREATE TABLE IF NOT EXISTS "concept_metadata"/);
  assert.match(to55.migrationSql, /CREATE TABLE IF NOT EXISTS "concept_relationship_metadata"/);
  assert.match(to55.migrationSql, /ADD CONSTRAINT "unq_vocabulary" UNIQUE \("vocabulary_id"\)/);

  // Reload migrated v5.5 ZIP and confirm v5.5 schema detection + idempotent 5.5->5.5 + downgrade to v5.4
  const migrated55File = {
    name: 'migrated_v55.zip',
    arrayBuffer: async () => to55.migratedZipBytes.buffer.slice(to55.migratedZipBytes.byteOffset, to55.migratedZipBytes.byteOffset + to55.migratedZipBytes.byteLength),
  };
  const v55Bundle = await loadOmopFiles([migrated55File]);
  assert.equal(v55Bundle.cdmVersion, 'v5.5');
  assert.equal(OMOP_TABLES.concept_metadata.primaryKey, undefined);
  const rerun55 = runCdmMigrator(v55Bundle, { targetVersion: '5.5', exportMigratedZip: false, minCellCount: 0 });
  assert.ok(!rerun55.migrationSql.includes('ADD CONSTRAINT'), 'Re-running v5.5 -> v5.5 must not re-emit ADD CONSTRAINT');
  // Inferred version without cdm_source still recognizes v5.5
  const withoutSrc = { ...v55Bundle.tables };
  delete withoutSrc.cdm_source;
  assert.equal(detectCdmVersion(withoutSrc).version, 'v5.5 (inferred)');

  const back54 = runCdmMigrator(v55Bundle, { targetVersion: '5.4', exportMigratedZip: true, minCellCount: 0 });
  assert.match(back54.migrationSql, /DROP_V55_TABLE: DROP TABLE IF EXISTS "pack_content"/);
  assert.match(back54.migrationSql, /DROP COLUMN "value_as_date"/);
  assert.match(back54.migrationSql, /DROP COLUMN "cdm_release_identifier"/);
});

test('OMOP ETL designer maps source EHR tables to CDM v5.5, excludes PHI, escapes SQL and enforces suppression', async () => {
  const srcZip = makeZipFile('raw_ehr.zip', {
    'patients.csv': [
      'Id,BIRTHDATE,GENDER,SSN,FIRST,LAST,ZIP',
      ...Array.from({ length: 12 }, (_, i) => `p${i},1980-01-01,${i % 2 ? 'M' : 'F'},999-00-000${i},Alice${i},Smith${i},4000`),
    ].join('\n') + '\n',
    'specimens.csv': [
      'specimen_id,patient_id,encounter_id,stay_id,specimen_date',
      's1,p1,e1,st1,2024-01-01',
      's2,p2,e2,st2,2024-01-02',
    ].join('\n') + '\n',
    'labs.csv': [
      'patient_id,itemid,charttime,valuenum,value,valueuom',
      ...Array.from({ length: 10 }, (_, i) => `p${i},50912,2024-01-01,1.${i},normal,mg/dL`),
    ].join('\n') + '\n',
  });
  const bundle = await loadOmopFiles([srcZip]);
  const res = runEtlDesigner(bundle, {
    targetCdmVersion: '5.5',
    includeDqdbtTests: true,
    minCellCount: 5,
    customMappingJson: JSON.stringify([
      { source_table: 'labs', source_column: 'itemid', omop_target_table: 'measurement', omop_target_column: 'measurement_concept_id' },
    ]),
  });

  assert.equal(res.details.targetCdmVersion, 'v5.5');
  assert.equal(res.details.phiDroppedColumns, 3); // ssn, first, last
  // specimens has 2 rows (< 5), so totalSourceRows must be suppressed AND specimens completeness suppressed
  assert.equal(res.stats['Total Source Rows'], '[suppressed]');
  const specVisitRow = res.rows.find(r => r[0] === 'specimens' && r[1] === 'encounter_id');
  assert.ok(specVisitRow);
  assert.equal(specVisitRow[3], '[suppressed]');
  assert.equal(specVisitRow[4], 'specimen');
  assert.equal(specVisitRow[5], 'visit_occurrence_id');
  assert.match(res.dbtSql, /models\/omop\/person\.sql/);
  assert.match(res.dbtSql, /models\/omop\/specimen\.sql/);
  assert.ok(!res.csv.includes('Alice0'), 'Raw patient values must never appear in ETL specification');
  assert.ok(!res.dbtSql.includes('999-00-000'), 'Raw SSN must never appear in dbt SQL');
  const carrot = JSON.parse(res.carrotSpecJson);
  assert.equal(carrot.metadata.target_cdm_version, 'v5.5');
  assert.ok(Array.isArray(carrot.dqdbt_schema.models));
});

test('Ares network explorer compares multi-release Achilles + DQD bundles and suppresses small releases', async () => {
  const aresZip = makeZipFile('ares_multi.zip', {
    'SiteA-v1/achilles/cdm_source.json': JSON.stringify({ MESSAGES: { CDM_SOURCE_NAME: 'Site A', CDM_VERSION: '5.4', CDM_RELEASE_DATE: '2025-01-01' } }),
    'SiteA-v1/achilles/person.json': JSON.stringify({
      SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['100'] },
      GENDER_DATA: { CONCEPT_ID: [8532, 8507], COUNT_VALUE: [55, 45] },
    }),
    'SiteA-v1/achilles/condition_treemap.json': JSON.stringify({
      CONCEPT_ID: [320128, 201826],
      CONCEPT_PATH: ['Circulatory||Hypertension', 'Endocrine||Type 2 diabetes'],
      NUM_PERSONS: [40, 20],
      PERCENT_PERSONS: [0.4, 0.2],
    }),
    'SiteA-v1/dqd_results.json': JSON.stringify({
      CheckResults: [
        { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
        { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 0, FAILED: 1 },
      ],
    }),
    'SiteB-small/achilles/person.json': JSON.stringify({
      SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['3'] },
      GENDER_DATA: { CONCEPT_ID: [8532, 8507], COUNT_VALUE: [2, 1] },
    }),
    'SiteB-small/dqd_results.json': JSON.stringify({
      CheckResults: [
        { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
        { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 0, FAILED: 1 },
      ],
    }),
    'SiteC-v2/achilles_results.csv': 'analysis_id,stratum_1,stratum_name,count_value\n1,,All,200\n2,8532,Female,120\n2,8507,Male,80\n400,320128,Hypertension,120\n400,201826,Type 2 diabetes,20\n401,,,4000\n',
    'SiteC-v2/dqd_results.json': JSON.stringify({
      CheckResults: [
        { CHECK_ID: 'c1', CATEGORY: 'Conformance', PASSED: 1, FAILED: 0 },
        { CHECK_ID: 'c2', CATEGORY: 'Completeness', PASSED: 1, FAILED: 0 },
      ],
    }),
  });

  const bundle = await loadAresBundle([aresZip]);
  const res = runAresExplorer(bundle, { metricFocus: 'dqd_pass_rate', minCellCount: 5 });
  assert.equal(res.count, 3);
  // SiteB has 3 persons (< 5) -> suppressed, AND network total persons must be suppressed so 3 cannot be recovered!
  assert.equal(res.stats['Network Persons'], '[suppressed]');
  const siteBRow = res.rows.find(r => r[0] === 'SiteB-small');
  assert.equal(siteBRow[4], '[suppressed]');
  assert.equal(siteBRow[5], '[suppressed]');
  // Hypertension prevalence drifted from 40% (SiteA) to 60% (SiteC) -> 20 pp spread
  assert.equal(res.details.sharedConceptsTracked, 2);
  assert.equal(res.details.topPrevalenceDrift[0].spreadPct, 20);
  // c2 failed in 2 releases (SiteA and SiteB)
  assert.equal(res.details.topDqdHotspots[0].checkName, 'c2');
  assert.equal(res.details.topDqdHotspots[0].releasesFailed, 2);
});

test('Synthetic OMOP evaluator detects memorization on identical copy and guards small cohorts', async () => {
  const buildCohortZip = (name, n, ageOffset, femaleFrac, condId) => {
    const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
    const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
    const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id'];
    for (let i = 1; i <= n; i += 1) {
      const gender = i <= Math.round(n * femaleFrac) ? 8532 : 8507;
      const yob = 1950 + (i % 40) - ageOffset;
      persons.push(`${i},${gender},${yob},8527,38003564`);
      ops.push(`${i},${i},2020-01-01,2022-01-01,32817`);
      conds.push(`${i},${i},${condId},2021-01-01,32817`);
    }
    return makeZipFile(name, {
      'person.csv': `${persons.join('\n')}\n`,
      'observation_period.csv': `${ops.join('\n')}\n`,
      'condition_occurrence.csv': `${conds.join('\n')}\n`,
    });
  };

  // Identical copy: KS=0, TVD=0, exact QI match=100%, DCR=0 (privacy warning!), AUROC~0.5
  const refZip = buildCohortZip('ref.zip', 40, 0, 0.5, 320128);
  const copyZip = buildCohortZip('copy.zip', 40, 0, 0.5, 320128);
  const copyPair = await loadSyntheticPairBundle([refZip, copyZip]);
  const copyEval = runSyntheticEval(copyPair, { minCellCount: 5 });
  assert.equal(copyEval.details.marginalFidelity.ageKs, 0);
  assert.equal(copyEval.details.marginalFidelity.genderTvd, 0);
  assert.equal(copyEval.details.privacyRisk.exactQiMatchRatePct, 100);
  assert.equal(copyEval.details.privacyRisk.medianDcrSynToRef, 0);
  assert.equal(copyEval.rows.find(r => r[1].includes('DCR Privacy Ratio'))[4], 'WARNING');

  // Tiny cohort (n=6 < 10) must suppress DCR/NNDR and discriminator AUROC
  const tinyRef = buildCohortZip('tiny_ref.zip', 6, 0, 0.5, 320128);
  const tinySyn = buildCohortZip('tiny_syn.zip', 6, 10, 0.8, 201826);
  const tinyEval = runSyntheticEval(await loadSyntheticPairBundle([tinyRef, tinySyn]), { minCellCount: 5 });
  assert.equal(tinyEval.stats['Privacy DCR Ratio'], '[suppressed]');
  assert.equal(tinyEval.stats['Discriminator AUROC'], '[suppressed]');
});

test('Strategus study studio catches dangling refs, enforces governance floors, composes from Circe and escapes R script', async () => {
  const brokenSpec = makeJsonFile('study"; system("bad").json', {
    strategusVersion: '1.6.0',
    sharedResources: [
      {
        cohortDefinitions: [
          { cohortId: 1, cohortName: 'Target', cohortDefinition: '{"ConceptSets":[{"id":0}]}' },
        ],
      },
      { negativeControlOutcomes: [] },
    ],
    moduleSpecifications: [
      { module: 'CohortGeneratorModule', settings: { generateStats: true } },
      {
        module: 'CohortMethodModule',
        settings: {
          targetId: 1,
          comparatorId: 99, // dangling cohort ref!
          riskWindowStart: 30,
          riskWindowEnd: 10, // inverted TAR!
          minCellCount: 1,
        },
      },
    ],
  });

  const bundle = await loadOmopFiles([brokenSpec]);
  const res = runStrategusStudio(bundle, { governanceMinCellCount: 5, enforceGovernanceFloor: true });
  assert.equal(res.details.overallStatus, 'FAIL');
  assert.equal(res.details.danglingRefsTotal, 1);
  assert.ok(res.details.totalFloorsPatched >= 1);
  const patchedSpec = JSON.parse(res.strategusJson);
  assert.equal(patchedSpec.moduleSpecifications[1].settings.minCellCount, 5);
  // Hostile filename characters must be stripped from R script path
  assert.ok(!res.rScript.includes('system("bad")'), 'Hostile filename must be sanitized in R script');

  // Compose directly from an ATLAS Circe Cohort JSON
  const circeFile = makeJsonFile('hypertension.json', {
    name: 'Hypertension',
    ConceptSets: [{ id: 0, name: 'HTN', expression: { items: [] } }],
    PrimaryCriteria: { CriteriaList: [] },
  });
  const composed = runStrategusStudio(await loadOmopFiles([circeFile]), { governanceMinCellCount: 5 });
  assert.equal(composed.details.mode, 'circe-composed');
  assert.equal(composed.details.overallStatus, 'PASS');
  assert.equal(composed.details.cohortCount, 1);
});

test('OmopSketch readiness detects overlaps, out-of-obs records and enforces complementary suppression', async () => {
  const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id'];
  for (let i = 1; i <= 20; i += 1) {
    persons.push(`${i},${i % 2 ? 8532 : 8507},1975,8527,38003564`);
    if (i <= 18) {
      ops.push(`${i},${i},2020-01-01,2022-12-31,32817`);
    }
    // 2 persons with overlapping second period (< 5 -> multi-period bucket suppressed + complementary!)
    if (i <= 2) {
      ops.push(`${100 + i},${i},2021-06-01,2023-06-01,32817`);
    }
    // 2 conditions outside observation_period (persons 19 & 20 have 0 periods -> outOfObs=2 < 5 -> MUST suppress outOfObsPct!)
    conds.push(`${i},${i},${i === 1 ? 0 : 320128},2021-03-01,32817`);
  }
  const zip = makeZipFile('sketch_test.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_source_abbreviation,cdm_holder,cdm_release_date,cdm_version,vocabulary_version\nSketchDB,SDB,Org,2025-01-01,v5.5,v5.0\n',
    'person.csv': `${persons.join('\n')}\n`,
    'observation_period.csv': `${ops.join('\n')}\n`,
    'condition_occurrence.csv': `${conds.join('\n')}\n`,
  });

  const bundle = await loadOmopFiles([zip]);
  assert.equal(bundle.cdmVersion, 'v5.5');
  const res = runOmopSketch(bundle, { minCellCount: 5 });
  assert.equal(res.details.observationPeriods.personsWithZeroPeriods, '[suppressed]');
  assert.equal(res.details.observationPeriods.personsWithMultiPeriods, '[suppressed]');
  assert.equal(res.details.observationPeriods.overlappingPairs, '<5');
  // condition_occurrence has 1 unmapped (<5) and 2 out-of-obs (<5) -> BOTH rates must be [suppressed] so round(20*pct) cannot recover 1 or 2!
  const condRow = res.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(condRow[5], '[suppressed]');
  assert.equal(condRow[8], '[suppressed]');
  // H2: observation_period unique_persons must also be suppressed when zero-period count is suppressed!
  const opRow = res.rows.find(r => r[0] === 'observation_period');
  assert.equal(opRow[3], '[suppressed]');
});

test('regression (Opus R1 H1-H4, M1-M8, L1-L7): Strategus do.call safety, Sketch cross-denom, dbt Jinja/SQL, Synthetic shuffle/pMSE/DCR, Ares multi-release', async () => {
  // H1 + M3 + M4 + M5 + L7: Strategus does not inject minCellCount into CohortMethod, catches string/null floors & >=10000 dangling IDs, unwraps ATLAS Circe
  const stratSpec = makeJsonFile('spec.json', {
    strategusVersion: '1.6.0',
    sharedResources: [
      { cohortDefinitions: [{ cohortId: 1, cohortName: 'T', cohortDefinition: '{"ConceptSets":[]}' }] },
      { negativeControlOutcomes: [] },
    ],
    moduleSpecifications: [
      { module: 'CohortMethodModule', settings: { targetId: 1, comparatorId: 99999999 } },
      { module: 'CharacterizationModule', settings: { minCovariateCount: '1', minCaseSize: null } },
    ],
  });
  const stratRes = runStrategusStudio(await loadOmopFiles([stratSpec]), { governanceMinCellCount: Number.NaN, enforceGovernanceFloor: true });
  assert.equal(stratRes.details.governanceMinCellCount, 5);
  assert.equal(stratRes.details.danglingRefsTotal, 1); // 99999999 caught!
  const outSpec = JSON.parse(stratRes.strategusJson);
  assert.equal(Object.hasOwn(outSpec.moduleSpecifications[0].settings, 'minCellCount'), false, 'Must not inject minCellCount into CohortMethod settings');
  assert.equal(outSpec.moduleSpecifications[1].settings.minCovariateCount, 5);
  assert.equal(outSpec.moduleSpecifications[1].settings.minCaseSize, 5);

  // M5: ATLAS wrapper unwrapping strips createdBy PII and exposes PrimaryCriteria/ConceptSets
  const atlasWrap = makeJsonFile('atlas.json', {
    id: 42,
    name: 'Wrapped Cohort',
    createdBy: 'doctor@hospital.org',
    expression: { ConceptSets: [{ id: 0, name: 'A' }], PrimaryCriteria: { CriteriaList: [] } },
  });
  const composed = runStrategusStudio(await loadOmopFiles([atlasWrap]), { governanceMinCellCount: 5 });
  const compSpec = JSON.parse(composed.strategusJson);
  assert.ok(!compSpec.sharedResources[0].cohortDefinitions[0].cohortDefinition.includes('doctor@hospital.org'));
  assert.equal(compSpec.sharedResources[1].attr_class[0], 'NegativeControlOutcomeSharedResources');
  assert.ok(compSpec.moduleSpecifications[2].settings.analysis);
  assert.equal(Object.hasOwn(compSpec.moduleSpecifications[1].settings, 'minCellCount'), false);

  // H3 + M1: dbt SQL strips Jinja {{ }} / {% %}, puts commas before comments, uses EXTRACT(YEAR ...), omits semicolons, aligns UNION ALL
  const hostileZip = makeZipFile('hostile.zip', {
    'patients.csv': 'Id,BIRTHDATE,GENDER\np1,1980-05-01,F\np2,1981-06-02,M\np3,1982-07-03,F\np4,1983-08-04,M\np5,1984-09-05,F\n',
    'allergies.csv': 'patient,code,start,description\np1,1,2022-01-01,a\np2,2,2022-01-01,b\np3,3,2022-01-01,c\np4,4,2022-01-01,d\np5,5,2022-01-01,e\n',
    'careplans.csv': 'patient,code,start,units\np1,1,2022-01-01,mg\np2,2,2022-01-01,mg\np3,3,2022-01-01,mg\np4,4,2022-01-01,mg\np5,5,2022-01-01,mg\n',
  });
  const hBundle = await loadOmopFiles([hostileZip]);
  hBundle.tables['obs{{ run_query("DROP") }}'] = { columns: ['patient_id', 'code{% raw %}'], rows: [['p1', '1'], ['p2', '2'], ['p3', '3'], ['p4', '4'], ['p5', '5']], format: 'csv' };
  const etlRes = runEtlDesigner(hBundle, { targetCdmVersion: '5.5', minCellCount: 5 });
  const jinjaTags = etlRes.dbtSql.match(/\{\{[^}]*\}\}|\{%[^%]*%\}/g) ?? [];
  assert.ok(jinjaTags.every(tag => /^\{\{\s*(?:config|source)\(/.test(tag)), `Only safe config()/source() Jinja tags allowed, found: ${jinjaTags.join(', ')}`);
  assert.ok(!etlRes.dbtSql.includes('{%'), 'No {% Jinja tags from input names');
  assert.match(etlRes.dbtSql, /EXTRACT\(YEAR FROM CAST\("birthdate" AS DATE\)\) AS "year_of_birth"/);
  assert.ok(!/--[^\n]*,\s*$/m.test(etlRes.dbtSql), 'Commas must precede SQL line comments');
  assert.ok(!/;\s*$/m.test(etlRes.dbtSql), 'dbt models must not terminate with semicolons');

  // H4 + M6: Synthetic eval shuffles sorted data so identical sorted cohorts yield AUROC near 0.50 & near-constant feature does not explode DCR
  const makeSortedZip = (name, n) => {
    const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
    const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
    for (let i = 1; i <= n; i += 1) {
      // Sorted strictly by year_of_birth, and obs period starts at birth (constant age=0!)
      const yob = 1940 + Math.floor((i * 50) / n);
      persons.push(`${i},${i % 2 ? 8532 : 8507},${yob},8527,38003564`);
      ops.push(`${i},${i},${yob}-01-01,2020-01-01,32817`);
    }
    return makeZipFile(name, { 'person.csv': `${persons.join('\n')}\n`, 'observation_period.csv': `${ops.join('\n')}\n` });
  };
  const sortedEval = runSyntheticEval(
    await loadSyntheticPairBundle([makeSortedZip('r.zip', 120), makeSortedZip('s.zip', 120)]),
    { minCellCount: 5 }
  );
  assert.ok(sortedEval.details.utility.discriminatorAuroc >= 0.40 && sortedEval.details.utility.discriminatorAuroc <= 0.60,
    `Expected shuffled split AUROC near 0.50, got ${sortedEval.details.utility.discriminatorAuroc}`);
  assert.ok(sortedEval.details.privacyRisk.medianDcrSynToRef < 10, 'Constant age=0 feature must not explode DCR');

  // M7: Ares preserves data/<source>/<release> paths without merging two releases of the same source
  const multiRelZip = makeZipFile('ares_layout.zip', {
    'data/SYNPUF/20230101/achilles/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['1000'] } }),
    'data/SYNPUF/20240101/achilles/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['2000'] } }),
  });
  const aresRes = runAresExplorer(await loadAresBundle([multiRelZip]), { minCellCount: 5 });
  assert.equal(aresRes.count, 2);
  assert.deepEqual(aresRes.rows.map(r => r[0]), ['SYNPUF/20230101', 'SYNPUF/20240101']);

  // M2 + L2: Sketch suppresses non_standard_pct when unmapped is suppressed, and status does not reveal suppressed non-standard > 0
  const m2Persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const m2Ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const m2Conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_type_concept_id'];
  for (let i = 1; i <= 50; i += 1) {
    m2Persons.push(`${i},8532,1980,8527,38003564`);
    m2Ops.push(`${i},${i},2020-01-01,2022-12-31,32817`);
    const cid = i <= 3 ? 0 : (i <= 13 ? 999 : 320128);
    m2Conds.push(`${i},${i},${cid},2021-01-01,32817`);
  }
  const m2Zip = makeZipFile('sketch_m2.zip', {
    'person.csv': `${m2Persons.join('\n')}\n`,
    'observation_period.csv': `${m2Ops.join('\n')}\n`,
    'condition_occurrence.csv': `${m2Conds.join('\n')}\n`,
    'concept.csv': 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date\n320128,HTN,Condition,SNOMED,Clinical Finding,S,1,1970-01-01,2099-12-31\n999,NonStd,Condition,ICD10,Code,,I10,1970-01-01,2099-12-31\n',
  });
  const m2Sketch = runOmopSketch(await loadOmopFiles([m2Zip]), { minCellCount: 5 });
  const m2CondRow = m2Sketch.rows.find(r => r[0] === 'condition_occurrence');
  assert.equal(m2CondRow[5], '[suppressed]');
  assert.equal(m2CondRow[6], '[suppressed]', 'non_standard_pct must be suppressed when unmapped count is suppressed');
});

test('Phase 7 Round 2 regressions: sketch obs rows, migrator COALESCE, synthetic DCR floor, Ares multi-zip, Strategus string expression & ETL dqdbt', async () => {
  // H2: Zero-period persons cannot be recovered from Persons - observation_period.records
  const h2Persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const h2Ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  for (let i = 1; i <= 100; i += 1) {
    h2Persons.push(`${i},${i % 2 ? 8532 : 8507},1980,8527,38003564`);
    if (i > 3) h2Ops.push(`${i},${i},2020-01-01,2022-12-31,32817`); // 3 persons with 0 periods
  }
  const h2Zip = makeZipFile('sketch_h2.zip', {
    'person.csv': `${h2Persons.join('\n')}\n`,
    'observation_period.csv': `${h2Ops.join('\n')}\n`,
  });
  const h2Sketch = runOmopSketch(await loadOmopFiles([h2Zip]), { minCellCount: 5 });
  const h2OpRow = h2Sketch.rows.find(r => r[0] === 'observation_period');
  assert.equal(h2OpRow[2], '[suppressed]', 'observation_period records must be suppressed when zero-period count is suppressed');
  assert.equal(h2OpRow[3], '[suppressed]', 'observation_period unique_persons must be suppressed');
  assert.equal(h2Sketch.details.observationPeriods.totalRows, '[suppressed]');

  // H2b: Multi-period count in 1..minCellCount-1 (with 0 zero-period persons) also suppresses observation_period records
  const h2MultiOps = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  let mOpId = 1;
  for (let i = 1; i <= 100; i += 1) {
    h2MultiOps.push(`${mOpId++},${i},2020-01-01,2021-12-31,32817`);
    if (i <= 3) h2MultiOps.push(`${mOpId++},${i},2022-02-01,2022-12-31,32817`);
  }
  const h2MultiZip = makeZipFile('sketch_h2_multi.zip', {
    'person.csv': `${h2Persons.join('\n')}\n`,
    'observation_period.csv': `${h2MultiOps.join('\n')}\n`,
  });
  const h2MultiSketch = runOmopSketch(await loadOmopFiles([h2MultiZip]), { minCellCount: 5 });
  assert.equal(h2MultiSketch.rows.find(r => r[0] === 'observation_period')[2], '[suppressed]');

  // L1: v5.4 -> v5.5 migration without CDM v5.5 concept in vocabulary uses COALESCE and matches CSV path
  const l1Zip = makeZipFile('v54_no_v55_concept.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_source_abbreviation,cdm_holder,source_release_date,cdm_release_date,cdm_version,cdm_version_concept_id,vocabulary_version\nTestDB,TDB,Org,2024-01-01,2024-01-01,v5.4,756265,v5.0\n',
    'concept.csv': 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date\n756265,OMOP CDM Version 5.4,Metadata,CDM,CDM,S,CDM v5.4,1970-01-01,2099-12-31\n',
  });
  const l1Res = runCdmMigrator(await loadOmopFiles([l1Zip]), { targetVersion: '5.5', exportMigratedZip: true });
  assert.match(l1Res.migrationSql, /COALESCE\(\(SELECT MIN\(concept_id\).*?"cdm_version_concept_id", 0\)/);
  const { unzipSync } = await import('fflate');
  const l1Entries = unzipSync(l1Res.migratedZipBytes);
  const l1Csv = new TextDecoder().decode(l1Entries['omop_v5.5/cdm_source.csv']);
  assert.match(l1Csv, /,v5\.5,756265,/);

  // L1b: v5.3 -> v5.5 ADD_COLUMN path also wraps v5.5 subquery in COALESCE(..., 0)
  const l1AddZip = makeZipFile('v53_no_v55_concept.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_source_abbreviation,cdm_holder,source_release_date,cdm_release_date,cdm_version,vocabulary_version\nTestDB,TDB,Org,2024-01-01,2024-01-01,v5.3.1,v5.0\n',
  });
  const l1AddRes = runCdmMigrator(await loadOmopFiles([l1AddZip]), { targetVersion: '5.5', exportMigratedZip: false });
  assert.match(l1AddRes.migrationSql, /COALESCE\(\(SELECT MIN\(concept_id\).*?\), 0\)/);

  // M6: Near-constant age (sd ≈ 0.045) full copy shifted by +1 yr is caught by DCR (< 0.90 WARNING)
  const makeNearConstZip = (name, shiftAge = 0) => {
    const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
    const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
    const visits = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id'];
    let vid = 1;
    for (let i = 1; i <= 200; i += 1) {
      const baseAge = i === 1 ? 1 : 0; // single outlier -> refSd ≈ 0.07
      const yob = 1970 - baseAge - shiftAge;
      const obsEndYear = 1971 + Math.floor((i * 40) / 200);
      const obsEndMonth = String(1 + (i % 12)).padStart(2, '0');
      const obsEndDay = String(1 + (i % 28)).padStart(2, '0');
      persons.push(`${i},${i % 2 ? 8532 : 8507},${yob},8527,38003564`);
      ops.push(`${i},${i},1970-01-01,${obsEndYear}-${obsEndMonth}-${obsEndDay},32817`);
      const nVis = 1 + (i % 15);
      for (let v = 0; v < nVis; v += 1) {
        visits.push(`${vid},${i},9202,1970-06-01,1970-06-01,32817`);
        vid += 1;
      }
    }
    return makeZipFile(name, {
      'person.csv': `${persons.join('\n')}\n`,
      'observation_period.csv': `${ops.join('\n')}\n`,
      'visit_occurrence.csv': `${visits.join('\n')}\n`,
    });
  };
  const m6Eval = runSyntheticEval(
    await loadSyntheticPairBundle([makeNearConstZip('ref.zip', 0), makeNearConstZip('copy1yr.zip', 1)]),
    { minCellCount: 5 }
  );
  const m6DcrRow = m6Eval.rows.find(r => r[1].includes('DCR Privacy Ratio'));
  assert.equal(m6DcrRow[4], 'WARNING', `1-year shifted copy must trigger DCR WARNING, got ratio=${m6Eval.details.privacyRisk.dcrPrivacyRatio}`);
  assert.ok(m6Eval.details.privacyRisk.medianDcrSynToRef <= 0.15, `Expected small DCR <= 0.15, got ${m6Eval.details.privacyRisk.medianDcrSynToRef}`);

  // M7: Two identically named ZIPs with SRC/conditions/ layout never collide and never spawn a phantom conditions release
  const aresZip1 = makeZipFile('ares.zip', {
    'SRC/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['1000'] } }),
    'SRC/conditions/condition_201826.json': JSON.stringify({ CONCEPT_ID: [201826] }),
  });
  const aresZip2 = makeZipFile('ares.zip', {
    'SRC/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['5000'] } }),
  });
  const aresMulti = runAresExplorer(await loadAresBundle([aresZip1, aresZip2]), { minCellCount: 5 });
  assert.equal(aresMulti.count, 2, 'Two identically named zips with AchillesWeb conditions/ must remain 2 distinct releases');
  assert.equal(aresMulti.details.networkTotalPersons, '6000');

  // M5 + Strategus Low: stringified ATLAS expression unwraps cleanly without PII, and outcomeConceptId is not accepted as a cohortId
  const strAtlas = makeJsonFile('webapi_atlas.json', {
    id: 99,
    name: 'WebAPI String Cohort',
    createdBy: 'nurse@clinic.org',
    expression: JSON.stringify({ ConceptSets: [{ id: 0, name: 'T2D' }], PrimaryCriteria: { CriteriaList: [] } }),
  });
  const strComposed = runStrategusStudio(await loadOmopFiles([strAtlas]), { governanceMinCellCount: 5 });
  const strSpec = JSON.parse(strComposed.strategusJson);
  assert.ok(!strComposed.strategusJson.includes('nurse@clinic.org'), 'Must strip createdBy PII even when expression is a JSON string');
  assert.equal(strComposed.details.cohorts[0].conceptSetCount, 1);
  assert.equal(JSON.parse(strSpec.sharedResources[0].cohortDefinitions[0].cohortDefinition).ConceptSets.length, 1);

  const ncSpecFile = makeJsonFile('nc_ocid.json', {
    strategusVersion: '1.6.0',
    sharedResources: [
      { cohortDefinitions: [{ cohortId: 1, cohortName: 'Target', cohortDefinition: '{}' }] },
      { negativeControlOutcomes: { negativeControlOutcomeCohortSet: [{ cohortId: 10037, cohortName: 'NC1', outcomeConceptId: 375671 }] } },
    ],
    moduleSpecifications: [
      { module: 'CohortMethodModule', settings: { targetId: 1, comparatorId: 375671 } },
    ],
  });
  const ncChecked = runStrategusStudio(await loadOmopFiles([ncSpecFile]), { governanceMinCellCount: 5 });
  assert.equal(ncChecked.details.danglingRefsTotal, 1, 'outcomeConceptId must not be treated as a valid cohortId reference');
  const cmRow = ncChecked.rows.find(r => r[0] === 'CohortMethodModule');
  assert.match(cmRow[5], /375671/);

  // ETL Designer Low: unknown/Jinja-injected omop_target_table overrides are rejected and dqdbt schema contains zero Jinja
  const etlInjectZip = makeZipFile('etl_inject.zip', {
    'patients.csv': 'Id,BIRTHDATE,GENDER\np1,1980-05-01,F\np2,1981-06-02,M\np3,1982-07-03,F\np4,1983-08-04,M\np5,1984-09-05,F\n',
  });
  const etlInjRes = runEtlDesigner(await loadOmopFiles([etlInjectZip]), {
    targetCdmVersion: '5.5',
    customMappingJson: JSON.stringify([
      { source_table: 'patients', source_column: 'gender', omop_target_table: '{{ run_query("DROP") }}', omop_target_column: 'bad_col' },
      { source_table: 'patients', source_column: 'birthdate', omop_target_table: 'person', omop_target_column: 'year_of_birth', transform_rule: '{{ run_query("LEAK") }}' },
    ]),
  });
  assert.ok(!etlInjRes.carrotSpecJson.includes('{{'), 'Carrot/dqdbt JSON must never contain raw Jinja from custom overrides');
  assert.ok(!etlInjRes.carrotSpecJson.includes('DROP'), 'Unknown target table override must be rejected');
});
