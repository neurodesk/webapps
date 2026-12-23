import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runVocabAudit } from '../src/vocab-audit.js';
import { scanSourceSchema } from '../src/source-scan.js';
import { runEtlDesigner } from '../src/etl-designer.js';
import { runFhirToOmopBridge } from '../src/fhir-bridge.js';
import { OMOP_SQL_TEMPLATES, runSqlStudio } from '../src/sql-studio.js';
import { runCdmMigrator } from '../src/cdm-migrator.js';
import { isKnownOmopTable, OMOP_TABLES } from '../src/schema.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { runLabHarmonizer } from '../src/lab-harmonizer.js';
import { runOncologyEpisodes } from '../src/oncology.js';
import { runDoseProfiler } from '../src/dose-profiler.js';
import { evaluateOmopDqd } from '../src/dqd.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

test('vocab-audit loads ATLAS Concept Set and Circe Cohort JSON via loadOmopFiles jsonArtifacts standalone and paired', async () => {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,invalid_reason,valid_end_date',
    '100,Active Finding,Condition,SNOMED,Clinical Finding,S,100,,2099-12-31',
    '101,Deprecated Finding,Condition,SNOMED,Clinical Finding,,101,D,2022-01-01',
    '102,ICD10 Type 2 DM,Condition,ICD10CM,4-char billing code,,E11.9,,2099-12-31',
    '200,Standard Replacement,Condition,SNOMED,Clinical Finding,S,200,,2099-12-31',
    '201826,Type 2 diabetes mellitus,Condition,SNOMED,Clinical Finding,S,44054006,,2099-12-31',
  ].join('\n');
  const relCsv = [
    'concept_id_1,concept_id_2,relationship_id,invalid_reason',
    '101,200,Concept replaced by,',
    '102,201826,Maps to,',
  ].join('\n');

  // 1. Standalone Concept Set JSON + vocabulary tables (NO clinical tables!) loaded via real loadOmopFiles()
  const csJson = JSON.stringify({
    name: 'Diabetes Legacy Set',
    expression: {
      items: [
        { concept: { CONCEPT_ID: 101, CONCEPT_NAME: 'Deprecated Finding', DOMAIN_ID: 'Condition' }, includeDescendants: true },
        { concept: { CONCEPT_ID: 102, CONCEPT_NAME: 'ICD10 Type 2 DM', DOMAIN_ID: 'Condition' }, includeDescendants: false },
        { concept: { CONCEPT_ID: 100, CONCEPT_NAME: 'Active Finding', DOMAIN_ID: 'Condition' }, includeDescendants: false },
      ],
    },
  });
  const standaloneBundle = await loadOmopFiles([
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
    makeFile('diabetes_set.json', csJson),
  ]);
  const standaloneRes = runVocabAudit(standaloneBundle, { minCellCount: 5 });
  assert.equal(standaloneRes.details.conceptSetIssues, 2);
  assert.equal(standaloneRes.details.upgradedCount, 2);
  assert.equal(standaloneRes.stats['Concept Set Items'], 3);
  assert.equal(standaloneRes.stats['Upgraded in JSON'], 2);
  const upgradedStandalone = standaloneRes.artifacts.find(a => a.name === 'upgraded_concept_set.json');
  assert.ok(upgradedStandalone, 'Standalone Concept Set JSON must emit upgraded_concept_set.json');
  const parsedUpgraded = JSON.parse(upgradedStandalone.content);
  assert.equal(parsedUpgraded.expression.items[0].concept.CONCEPT_ID, 200);
  assert.equal(parsedUpgraded.expression.items[1].concept.CONCEPT_ID, 201826);
  assert.equal(parsedUpgraded.expression.items[2].concept.CONCEPT_ID, 100);

  // 2. Circe Cohort JSON loaded via real loadOmopFiles() alongside clinical table
  const condRows = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},100,2024-01-01`),
  ].join('\n');
  const circeJson = JSON.stringify({
    ConceptSets: [
      {
        id: 0,
        name: 'Circe Set A',
        expression: {
          items: [
            { concept: { CONCEPT_ID: 101, CONCEPT_NAME: 'Deprecated Finding', DOMAIN_ID: 'Condition' } },
          ],
        },
      },
    ],
    PrimaryCriteria: { CriteriaList: [] },
  });
  const pairedBundle = await loadOmopFiles([
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
    makeFile('condition_occurrence.csv', condRows),
    makeFile('circe_cohort.json', circeJson),
  ]);
  const pairedRes = runVocabAudit(pairedBundle, { minCellCount: 5 });
  assert.equal(pairedRes.details.conceptSetIssues, 1);
  assert.equal(pairedRes.details.upgradedCount, 1);
  const upgradedCirce = pairedRes.artifacts.find(a => a.name === 'upgraded_concept_set.json');
  assert.ok(upgradedCirce, 'Circe Cohort JSON must emit upgraded_concept_set.json');
  assert.equal(JSON.parse(upgradedCirce.content).ConceptSets[0].expression.items[0].concept.CONCEPT_ID, 200);

  // 3. Standalone JSON with zero CSV tables still audits without throwing
  const jsonOnlyBundle = await loadOmopFiles([
    makeFile('only_set.json', JSON.stringify({
      name: 'Unmapped Set',
      items: [{ concept: { CONCEPT_ID: 0, CONCEPT_NAME: 'Unmapped' } }],
    })),
  ]);
  const jsonOnlyRes = runVocabAudit(jsonOnlyBundle, { minCellCount: 5 });
  assert.equal(jsonOnlyRes.details.conceptSetIssues, 1);
  assert.ok(jsonOnlyRes.artifacts.some(a => a.name === 'upgraded_concept_set.json'));
});

test('etl-designer imports source-scan CSV missing_pct/rows_total accurately and exempts non-patient lookup tables from row suppression', async () => {
  // 1. Roundtrip: scanSourceSchema() -> CSV -> loadOmopFiles() -> runEtlDesigner()
  const patientRows = [
    'Id,BIRTHDATE,GENDER,DEATHDATE',
    ...Array.from({ length: 20 }, (_, i) => `p${i + 1},1980-01-01,${i % 2 ? 'M' : 'F'},${i < 6 ? '2023-05-01' : ''}`),
  ].join('\n');
  const condRows = [
    'PATIENT,START,CODE,STOP',
    ...Array.from({ length: 10 }, (_, i) => `p${i + 1},2023-01-01,E11.9,${i < 2 ? '2023-02-01' : ''}`),
  ].join('\n');
  const rawBundle = await loadOmopFiles([
    makeFile('patients.csv', patientRows),
    makeFile('conditions.csv', condRows),
  ]);
  const scan = scanSourceSchema(rawBundle, { minCellCount: 5 });
  const scanBundle = await loadOmopFiles([makeFile('source_scan.csv', scan.csv)]);
  const fromScan = runEtlDesigner(scanBundle, { targetCdmVersion: '5.5', minCellCount: 5 });

  assert.equal(fromScan.details.mode, 'source-scan-profile');
  assert.equal(fromScan.stats['Total Source Rows'], '30', 'rows_total must populate Total Source Rows instead of Profile-only');
  const genderRow = fromScan.rows.find(r => r[0] === 'patients' && r[1] === 'gender');
  const deathRow = fromScan.rows.find(r => r[0] === 'patients' && r[1] === 'deathdate');
  const suppressedStopRow = fromScan.rows.find(r => r[0] === 'conditions' && r[1] === 'stop');
  assert.equal(genderRow[3], '100.0%', '0.0% missing_pct must import as 100.0% completeness');
  assert.equal(deathRow[3], '30.0%', '70.0% missing_pct (6/20 non-null) must import as 30.0% completeness');
  assert.equal(suppressedStopRow[3], '[suppressed]', 'Suppressed source-scan column must remain suppressed and never silently become 0.0%');

  // 2. Non-patient lookup table (payers = 2 rows, no patient key) must NOT suppress Total Source Rows
  const withPayersBundle = await loadOmopFiles([
    makeFile('patients.csv', patientRows),
    makeFile('conditions.csv', condRows),
    makeFile('payers.csv', 'Id,NAME,CITY\npay1,Medicare,Brisbane\npay2,Private,Brisbane\n'),
  ]);
  const withPayers = runEtlDesigner(withPayersBundle, { targetCdmVersion: '5.5', minCellCount: 5 });
  assert.equal(withPayers.stats['Total Source Rows'], '32', 'Small non-patient lookup table payers must not mask Total Source Rows');

  // 3. Small patient-level table (2 rows) MUST still suppress Total Source Rows
  const smallPatientBundle = await loadOmopFiles([
    makeFile('patients.csv', patientRows),
    makeFile('conditions.csv', 'PATIENT,START,CODE\np1,2023-01-01,E11.9\np2,2023-01-02,I10\n'),
  ]);
  const smallPatient = runEtlDesigner(smallPatientBundle, { targetCdmVersion: '5.5', minCellCount: 5 });
  assert.equal(smallPatient.stats['Total Source Rows'], '[suppressed]');
});

test('fhir-bridge resolves non-standard ICD-10-CM/ICD-9-CM/NDC codes via Maps to and relabels unmapped KPI when source values omitted', async () => {
  const fhirBundle = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      ...Array.from({ length: 6 }, (_, i) => ({
        resource: { resourceType: 'Patient', id: `p${i + 1}`, gender: 'female', birthDate: '1975-01-01' },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        resource: {
          resourceType: 'Condition',
          id: `c10-${i + 1}`,
          subject: { reference: `Patient/p${i + 1}` },
          onsetDateTime: '2024-01-01',
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9', display: 'Type 2 diabetes' }] },
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        resource: {
          resourceType: 'Condition',
          id: `c9-${i + 1}`,
          subject: { reference: `Patient/p${i + 1}` },
          onsetDateTime: '2024-01-02',
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-9-cm', code: '401.9', display: 'Essential hypertension' }] },
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        resource: {
          resourceType: 'MedicationRequest',
          id: `m-${i + 1}`,
          subject: { reference: `Patient/p${i + 1}` },
          authoredOn: '2024-01-03',
          medicationCodeableConcept: {
            coding: [{ system: 'http://hl7.org/fhir/sid/ndc', code: '00069-0150-01', display: 'Amlodipine 5mg' }],
          },
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        resource: {
          resourceType: 'Procedure',
          id: `pr-${i + 1}`,
          subject: { reference: `Patient/p${i + 1}` },
          performedDateTime: '2024-01-04',
          code: { coding: [{ system: 'http://example.org/local-proc', code: `LOC-${i + 1}`, display: `Local ${i + 1}` }] },
        },
      })),
    ],
  };

  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason',
    '45576876,Type 2 DM without complications,Condition,ICD10CM,,E11.9,',
    '201826,Type 2 diabetes mellitus,Condition,SNOMED,S,44054006,',
    '44821949,Unspecified essential hypertension,Condition,ICD9CM,,401.9,',
    '320128,Essential hypertension,Condition,SNOMED,S,59621000,',
    '750000,Amlodipine NDC,Drug,NDC,,00069-0150-01,',
    '1332418,amlodipine,Drug,RxNorm,S,17767,',
  ].join('\n');
  const relCsv = [
    'concept_id_1,concept_id_2,relationship_id,invalid_reason',
    '45576876,201826,Maps to,',
    '44821949,320128,Maps to,',
    '750000,1332418,Maps to,',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('fhir.json', JSON.stringify(fhirBundle)),
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
  ]);

  const withSrc = runFhirToOmopBridge(bundle, { includeSourceValues: true, minCellCount: 5 });
  const unzipped = unzipSync(withSrc.omopZipBytes);
  const condCsv = new TextDecoder().decode(unzipped['omop_v5.4/condition_occurrence.csv']);
  const drugCsv = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']);
  assert.ok(condCsv.includes(',201826,'), 'ICD-10-CM E11.9 must resolve via Maps to standard SNOMED 201826');
  assert.ok(condCsv.includes(',320128,'), 'ICD-9-CM 401.9 must resolve via Maps to standard SNOMED 320128');
  assert.ok(drugCsv.includes(',1332418,'), 'NDC 00069-0150-01 must resolve via Maps to standard RxNorm 1332418');
  assert.equal(withSrc.stats['Unmapped Distinct Codes'], 6);
  assert.equal(withSrc.stats['Unmapped Code Systems'], undefined);

  const noSrc = runFhirToOmopBridge(bundle, { includeSourceValues: false, minCellCount: 5 });
  assert.equal(noSrc.stats['Unmapped Code Systems'], 1, 'includeSourceValues=false must label KPI Unmapped Code Systems');
  assert.equal(noSrc.stats['Unmapped Distinct Codes'], undefined);
  assert.ok(!noSrc.unmappedCsv.includes('LOC-1'));
});

test('sql-studio prefers descriptive chart labels, honors non-empty customSql and aligns person_demographics label', async () => {
  assert.equal(OMOP_SQL_TEMPLATES.person_demographics.label, 'Person demographics by gender');

  const condRows = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
    ...Array.from({ length: 12 }, (_, i) => `${i + 1},${i + 1},80180,2022-01-01`),
    ...Array.from({ length: 8 }, (_, i) => `${i + 20},${i + 20},192671,2022-02-01`),
  ].join('\n');
  const personRows = [
    'person_id,gender_concept_id,year_of_birth',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},8532,1975`),
    ...Array.from({ length: 8 }, (_, i) => `${i + 11},8507,1978`),
  ].join('\n');
  const conceptRows = [
    'concept_id,concept_name',
    '80180,Osteoarthritis',
    '192671,GI Hemorrhage',
    '8532,FEMALE',
    '8507,MALE',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('condition_occurrence.csv', condRows),
    makeFile('person.csv', personRows),
    makeFile('concept.csv', conceptRows),
  ]);

  // Chart picks concept_name rather than concept_id
  const condPlot = runSqlStudio(bundle, { templateId: 'top_conditions', minCellCount: 5 });
  assert.deepEqual(condPlot.plot.items.map(it => it.label), ['Osteoarthritis', 'GI Hemorrhage']);

  // person_demographics chart picks gender text column rather than gender_concept_id
  const demoPlot = runSqlStudio(bundle, { templateId: 'person_demographics', minCellCount: 5 });
  assert.deepEqual(demoPlot.plot.items.map(it => it.label), ['FEMALE', 'MALE']);
  assert.equal(demoPlot.plot.title, 'Person demographics by gender');

  // When concept table is missing (c.concept_name blank), chart falls back to non-blank ID column instead of '(blank)'
  const noConceptBundle = await loadOmopFiles([makeFile('condition_occurrence.csv', condRows)]);
  const fallbackPlot = runSqlStudio(noConceptBundle, {
    templateId: 'custom',
    customSql: 'SELECT co.condition_concept_id, c.concept_name, COUNT(*) AS n FROM condition_occurrence co LEFT JOIN concept c ON co.condition_concept_id = c.concept_id GROUP BY co.condition_concept_id, c.concept_name ORDER BY n DESC',
    minCellCount: 5,
  });
  assert.deepEqual(fallbackPlot.plot.items.map(it => it.label), ['80180', '192671']);

  // Non-empty customSql executes even if templateId remained set to a preset
  const autoCustom = runSqlStudio(bundle, {
    templateId: 'top_conditions',
    customSql: 'SELECT gender_concept_id, COUNT(*) AS n FROM @cdmDatabaseSchema.person GROUP BY gender_concept_id ORDER BY n DESC',
    minCellCount: 5,
  });
  assert.equal(autoCustom.details.templateId, 'custom');
  assert.deepEqual(autoCustom.headers, ['gender_concept_id', 'n']);
  assert.equal(autoCustom.rows[0][1], 10);
});

test('cdm-migrator deprecates cohort_attribute, exempts cdm_source/vocab from suppression and omits (<0) when minCellCount=0', async () => {
  assert.equal(isKnownOmopTable('cohort_attribute'), true);
  assert.equal(OMOP_TABLES.cohort_attribute.group, 'results');

  const bundle = await loadOmopFiles([
    makeFile('cdm_source.csv', 'cdm_source_name,cdm_version\nDemo,v5.3.1\n'),
    makeFile('vocabulary.csv', 'vocabulary_id,vocabulary_name,vocabulary_concept_id\nSNOMED,SNOMED CT,44819097\nLOINC,LOINC,44819098\n'),
    makeFile('cohort_attribute.csv', 'cohort_definition_id,subject_id,cohort_start_date,cohort_end_date,attribute_definition_id\n'),
    makeFile('person.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
      ...Array.from({ length: 8 }, (_, i) => `${i + 1},8532,1975,8527,38003564`),
    ].join('\n')),
  ]);
  assert.ok(!bundle.warnings.some(w => w.includes('cohort_attribute')), 'cohort_attribute must not trigger non-standard table warning');

  const to54 = runCdmMigrator(bundle, { targetVersion: '5.4', minCellCount: 5 });
  const cdmSourceRow = to54.rows.find(r => r[0] === 'cdm_source');
  const vocabRow = to54.rows.find(r => r[0] === 'vocabulary');
  const attrRow = to54.rows.find(r => r[0] === 'cohort_attribute');
  assert.equal(cdmSourceRow[4], '1', '1-row cdm_source metadata table must not be masked as [suppressed]');
  assert.equal(vocabRow[4], '2', '2-row vocabulary table must not be masked as [suppressed]');
  assert.equal(attrRow[1], 'DEPRECATE_TABLE');
  assert.equal(to54.details.exportedRows, '11', 'Metadata/vocab counts must not suppress exportedRows when patient tables are safe');
  const entries = unzipSync(to54.migratedZipBytes);
  assert.ok(!entries['omop_v5.4/cohort_attribute.csv'], 'cohort_attribute must be omitted from migrated v5.4 ZIP');

  // Small patient table (2 rows) MUST still suppress exportedRows
  const smallPatientBundle = await loadOmopFiles([
    makeFile('cdm_source.csv', 'cdm_source_name,cdm_version\nDemo,v5.3.1\n'),
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id\n1,8532,1975,8527,38003564\n2,8507,1980,8527,38003564\n'),
  ]);
  const smallMig = runCdmMigrator(smallPatientBundle, { targetVersion: '5.4', minCellCount: 5 });
  assert.equal(smallMig.details.exportedRows, '[suppressed]');

  const noSup = runCdmMigrator(bundle, { targetVersion: '5.5', minCellCount: 0 });
  assert.ok(!noSup.note.includes('(<0)'), 'minCellCount=0 must never print (<0) in migrator narrative');
  const entries55 = unzipSync(noSup.migratedZipBytes);
  assert.ok(!entries55['omop_v5.5/cohort_attribute.csv'], 'cohort_attribute must be omitted from migrated v5.5 ZIP');
});

test('code-mapper suppresses Exact Code Hits and stcmCount whenever any status bucket is suppressed', async () => {
  const conceptRows = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
    ...Array.from({ length: 10 }, (_, i) => `${1000 + i},Condition ${i},Condition,SNOMED,Clinical Finding,S,SN-${i},1970-01-01,2099-12-31,`),
  ].join('\n');
  const condRows = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_source_value',
    // 10 distinct mapped codes each occurring 8 times (>= minCellCount) -> 10 Suggested (all Exact Code Hits)
    ...Array.from({ length: 10 }, (_, i) => Array.from({ length: 8 }, (_, k) => `${i * 10 + k + 1},${k + 1},${1000 + i},2023-01-01,SN-${i}`)).flat(),
    // 2 distinct unmapped codes (< 5 bucket -> triggers complementary suppression of Suggested + Unmapped!)
    ...Array.from({ length: 6 }, (_, k) => `${200 + k},${k + 1},0,2023-01-01,UNKNOWN-A`),
    ...Array.from({ length: 6 }, (_, k) => `${300 + k},${k + 1},0,2023-01-01,UNKNOWN-B`),
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('concept.csv', conceptRows),
    makeFile('condition_occurrence.csv', condRows),
  ]);

  const sup = mapSourceCodes(bundle, { domain: 'Condition', minScore: 0.6, minCellCount: 5 });
  assert.equal(sup.stats['Suggested'], '[suppressed]');
  assert.equal(sup.stats['Unmapped'], '[suppressed]');
  assert.equal(sup.stats['Exact Code Hits'], '[suppressed]', 'Exact Code Hits must be suppressed so Suggested/Unmapped cannot be recovered');
  assert.equal(sup.details.stcmCount, '[suppressed]', 'details.stcmCount must be suppressed when Suggested bucket is suppressed');
  assert.equal(sup.details.exactCodeMatches, '[suppressed]');

  const exact = mapSourceCodes(bundle, { domain: 'Condition', minScore: 0.6, minCellCount: 0 });
  assert.equal(exact.stats['Suggested'], '10');
  assert.equal(exact.stats['Exact Code Hits'], '10');
  assert.equal(exact.details.stcmCount, 10);
});

test('lab-harmonizer preserves grand-total KPIs when complementary suppression succeeds and exports >50k harmonized rows', async () => {
  // 1. Multi-concept dataset with >=2 positive suppressed converted & missing-unit rows so complementary suppression protects totals
  const measRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value'];
  let id = 1;
  // Large concepts (safe)
  for (let i = 1; i <= 30; i += 1) measRows.push(`${id++},${i},3004501,2023-01-01,5.5,8753,mmol/L`); // Glucose SI -> converted
  for (let i = 1; i <= 20; i += 1) measRows.push(`${id++},${i},3016723,2023-01-01,88.4,8749,umol/L`); // Creatinine SI -> converted
  for (let i = 1; i <= 15; i += 1) measRows.push(`${id++},${i},3000963,2023-01-01,13.5,0,`); // Hemoglobin missing unit
  // Small concepts (< 5) that get suppressed with >= 2 positive cells and >= 5 sum in both converted & missing partitions
  for (let i = 1; i <= 2; i += 1) measRows.push(`${id++},${i},3004502,2023-01-01,5.2,8753,mmol/L`); // Glucose small (converted=2)
  for (let i = 1; i <= 4; i += 1) measRows.push(`${id++},${i},3004504,2023-01-01,5.6,8753,mmol/L`); // Glucose small (converted=4 -> hidden converted sum = 6)
  for (let i = 1; i <= 2; i += 1) measRows.push(`${id++},${i},3099901,2023-01-01,10,0,`); // Small missing unit (2)
  for (let i = 1; i <= 4; i += 1) measRows.push(`${id++},${i},3099903,2023-01-01,11,0,`); // Small missing unit (4 -> hidden missing sum = 6)
  for (let i = 1; i <= 7; i += 1) measRows.push(`${id++},${i},3099902,2023-01-01,12,0,`); // Visible missing unit (7)

  const conceptRows = [
    'concept_id,concept_name',
    '3004501,Glucose [Mass/volume] in Serum',
    '3016723,Creatinine [Mass/volume] in Serum',
    '3000963,Hemoglobin [Mass/volume] in Blood',
    '3004502,Glucose [Moles/volume] in Plasma',
    '3004504,Glucose [Moles/volume] in Venous blood',
    '3099901,Rare Lab Alpha',
    '3099903,Rare Lab Gamma',
    '3099902,Rare Lab Beta',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', measRows.join('\n')),
    makeFile('concept.csv', conceptRows),
  ]);
  const res = runLabHarmonizer(bundle, { targetUnitSystem: 'conventional', minCellCount: 5 });
  assert.equal(res.stats['Measurement Rows'], '84');
  assert.equal(res.stats['Numeric Values'], '84');
  assert.equal(res.stats['UCUM Converted'], '56', 'Grand total UCUM Converted must stay visible when complementary suppression succeeds');
  assert.equal(res.stats['Missing Units (Numeric)'], '28', 'Grand total Missing Units must stay visible when complementary suppression succeeds');
  const smallRow = res.rows.find(r => r[0] === 3004502);
  assert.equal(smallRow[2], '[suppressed]');
  assert.equal(smallRow[8], '[suppressed]');

  // 2. Harmonized CSV export must not truncate at 50,000 rows
  const bigRows = Array.from({ length: 50_050 }, (_, i) => [String(i + 1), String((i % 20) + 1), '3004501', '2023-01-01', '100', '8840', 'mg/dL']);
  const bigRes = runLabHarmonizer({
    tables: {
      measurement: {
        columns: ['measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date', 'value_as_number', 'unit_concept_id', 'unit_source_value'],
        rows: bigRows,
      },
      concept: { columns: ['concept_id', 'concept_name'], rows: [['3004501', 'Glucose [Mass/volume] in Serum']] },
    },
  }, { targetUnitSystem: 'conventional', minCellCount: 5 });
  assert.equal(bigRes.details.harmonizedTruncated, false, '50,050 rows must export completely without 50k truncation');
  assert.equal(bigRes.details.harmonizedExportedRows, '50050');
});

test('oncology preserves safe grand-total KPIs and share_pct under complementary suppression, guards single-combo leaks and avoids (<0)', async () => {
  // Multi-line cohort with visible regimens + multiple small regimens in 1L and 2L (mirrors breast cancer structure)
  const drugRows = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date'];
  let eid = 1;
  // 1L: 12 Paclitaxel, 10 Doxorubicin, 6 Tamoxifen+Ribociclib, plus 4 small combos/monos (3, 2, 2, 1 -> sum=8 >= 5+4-1=8)
  for (let p = 1; p <= 12; p += 1) drugRows.push(`${eid++},${p},101,2022-01-01,2022-01-21`);
  for (let p = 13; p <= 22; p += 1) drugRows.push(`${eid++},${p},102,2022-01-01,2022-01-21`);
  for (let p = 23; p <= 28; p += 1) {
    drugRows.push(`${eid++},${p},103,2022-01-01,2022-01-21`);
    drugRows.push(`${eid++},${p},104,2022-01-01,2022-01-21`);
  }
  // Small 1L regimens: 3x (105+106), 2x (107+108), 2x (109), 1x (110) -> 2 hidden combos (sum 5) and 2 hidden monos (sum 3 -> absorbs or safe with 2L!)
  for (let p = 29; p <= 31; p += 1) {
    drugRows.push(`${eid++},${p},105,2022-01-01,2022-01-21`);
    drugRows.push(`${eid++},${p},106,2022-01-01,2022-01-21`);
  }
  for (let p = 32; p <= 33; p += 1) {
    drugRows.push(`${eid++},${p},107,2022-01-01,2022-01-21`);
    drugRows.push(`${eid++},${p},108,2022-01-01,2022-01-21`);
  }
  for (let p = 34; p <= 36; p += 1) drugRows.push(`${eid++},${p},109,2022-01-01,2022-01-21`);
  for (let p = 37; p <= 38; p += 1) drugRows.push(`${eid++},${p},110,2022-01-01,2022-01-21`);

  // 2L for patients 1..18: 8x 103, 6x 104, 2x 105, 2x 106 (small 2L sum=4 < 6 -> absorbs companion 104=6 -> 3 hidden sum=10!)
  for (let p = 1; p <= 8; p += 1) drugRows.push(`${eid++},${p},103,2022-08-01,2022-08-21`);
  for (let p = 9; p <= 14; p += 1) drugRows.push(`${eid++},${p},104,2022-08-01,2022-08-21`);
  for (let p = 15; p <= 16; p += 1) drugRows.push(`${eid++},${p},105,2022-08-01,2022-08-21`);
  for (let p = 17; p <= 18; p += 1) drugRows.push(`${eid++},${p},106,2022-08-01,2022-08-21`);

  const conceptCsv = [
    'concept_id,concept_name',
    '101,Paclitaxel', '102,Doxorubicin', '103,Tamoxifen', '104,Ribociclib',
    '105,Letrozole', '106,Palbociclib', '107,Anastrozole', '108,Abemaciclib',
    '109,Fulvestrant', '110,Exemestane',
  ].join('\n');

  const bundle = await loadOmopFiles([
    makeFile('drug_exposure.csv', drugRows.join('\n')),
    makeFile('concept.csv', conceptCsv),
  ]);

  const res = runOncologyEpisodes(bundle, { minCellCount: 5 });
  assert.equal(res.stats['Patients with Regimens'], '38');
  assert.equal(res.stats['Regimen Episodes (32531)'], '56');
  assert.equal(res.stats['Line Distribution'], '1L: 38 · 2L: 18');
  assert.ok(res.stats['Combination Regimens'].startsWith('11 ('));
  assert.notEqual(res.stats['Episode Events Linked'], '[suppressed]');

  const pacRow = res.rows.find(r => r[0] === '1L' && r[1] === 'Paclitaxel');
  assert.equal(pacRow[2], '12');
  assert.equal(pacRow[4], '21.4%', 'Visible regimen row must display share_pct when totals are safe');
  // 2L companion (Ribociclib, 6) must be absorbed alongside 2+2 so 2L hidden sum = 10 >= 7
  const l2Sup = res.rows.filter(r => r[0] === '2L' && r[2] === '[suppressed]');
  assert.equal(l2Sup.length, 3);

  // minCellCount=0 must never print (<0)
  const noSup = runOncologyEpisodes(bundle, { minCellCount: 0 });
  assert.ok(!noSup.note.includes('(<0)'), 'Oncology narrative must never print (<0)');
});

test('dose-profiler disambiguates bar labels when the same drugName spans multiple doseSource/unit strata', async () => {
  const rxRows = [
    'subject_id,drug,dose_val_rx,dose_unit_rx,doses_per_24_hrs,starttime,stoptime',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},0.9% Sodium Chloride,250,mL,,2024-01-01,2024-01-02`),
    ...Array.from({ length: 8 }, (_, i) => `${i + 1},0.9% Sodium Chloride,250,mL,1,2024-01-03,2024-01-05`),
    ...Array.from({ length: 6 }, (_, i) => `${i + 1},0.9% Sodium Chloride,1,BAG,,2024-01-06,2024-01-07`),
    ...Array.from({ length: 9 }, (_, i) => `${i + 1},Heparin,5000,UNIT,2,2024-01-01,2024-01-04`),
  ].join('\n');

  const bundle = await loadOmopFiles([makeFile('prescriptions.csv', rxRows)]);
  const res = runDoseProfiler(bundle, { minCellCount: 5 });
  const labels = res.plot.items.map(it => it.label);
  assert.equal(new Set(labels).size, labels.length, `All bar labels must be unique, got: ${labels.join(', ')}`);
  assert.ok(labels.includes('Heparin'), 'Unique drug keeps clean bare drugName');
  assert.ok(labels.includes('0.9% Sodium Chloride (order, mL)'));
  assert.ok(labels.includes('0.9% Sodium Chloride (daily, mL)'));
  assert.ok(labels.includes('0.9% Sodium Chloride (BAG)'));
});

test('dqd sorts ERROR and FAIL checks ahead of PASS and caps preview rows at 500 while preserving full count and CSV', async () => {
  const checkResults = [
    ...Array.from({ length: 520 }, (_, i) => ({
      CHECK_ID: `pass_check_${i + 1}`,
      CATEGORY: 'Conformance',
      SUBCATEGORY: 'Relational',
      CDM_TABLE_NAME: 'PERSON',
      PASSED: 1,
      FAILED: 0,
      NUM_VIOLATED_ROWS: 0,
      NUM_DENOMINATOR_ROWS: 100,
      PCT_VIOLATED_ROWS: 0,
    })),
    {
      CHECK_ID: 'late_fail_check',
      CATEGORY: 'Completeness',
      SUBCATEGORY: 'Value',
      CDM_TABLE_NAME: 'CONDITION_OCCURRENCE',
      PASSED: 0,
      FAILED: 1,
      NUM_VIOLATED_ROWS: 12,
      NUM_DENOMINATOR_ROWS: 100,
      PCT_VIOLATED_ROWS: 0.12,
    },
    {
      CHECK_ID: 'late_error_check',
      CATEGORY: 'Plausibility',
      SUBCATEGORY: 'Temporal',
      CDM_TABLE_NAME: 'VISIT_OCCURRENCE',
      IS_ERROR: 1,
      FAILED: 0,
      NUM_VIOLATED_ROWS: 0,
      NUM_DENOMINATOR_ROWS: 0,
    },
  ];
  const bundle = await loadOmopFiles([
    makeFile('dqd_results.json', JSON.stringify({ CheckResults: checkResults })),
  ]);
  const res = evaluateOmopDqd(bundle, { minCellCount: 5 });
  assert.equal(res.count, 522);
  assert.equal(res.rows.length, 500, 'Preview rows must cap at 500');
  assert.equal(res.rows[0][0], 'late_error_check', 'ERROR check must sort to index 0');
  assert.equal(res.rows[0][4], 'ERROR');
  assert.equal(res.rows[1][0], 'late_fail_check', 'FAIL check must sort immediately after ERROR');
  assert.equal(res.rows[1][4], 'FAIL');
  assert.equal(res.rows[2][4], 'PASS');
  const csvLines = res.csv.trimEnd().split('\n');
  assert.equal(csvLines.length, 523, 'Full CSV must retain header + all 522 checks');
});
