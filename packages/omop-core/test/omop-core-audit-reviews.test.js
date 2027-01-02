import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadOmopFiles } from '../src/loader.js';
import { runOncologyEpisodes } from '../src/oncology.js';
import { runLabHarmonizer } from '../src/lab-harmonizer.js';
import { runSurvivalAnalysis } from '../src/survival.js';
import { scrubClinicalNoteText } from '../src/note-deid.js';
import { runSyntheticGen } from '../src/synthetic-gen.js';
import { runEtlDesigner } from '../src/etl-designer.js';
import { scanSourceSchema } from '../src/source-scan.js';
import { buildOmopCohort } from '../src/cohort.js';
import { runFhirToOmopBridge } from '../src/fhir-bridge.js';
import { runVocabAudit } from '../src/vocab-audit.js';
import { runDisclosureAudit } from '../src/disclosure.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { runAchillesExplorer } from '../src/achilles.js';
import { runCohortDiagnostics } from '../src/diagnostics.js';
import { runPropensityBalance } from '../src/propensity.js';
import { drawOmopChart } from '../src/charts.js';
import { getCanvasHitRegions } from '@neurodesk/webapp-components/canvas';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { strToU8, unzipSync, zipSync } from 'fflate';

function makeFile(name, text) {
  return new File([text], name, { type: 'text/plain' });
}

function makeTable(columns, rows) {
  return { columns, rows, format: 'csv' };
}

test('oncology suppresses patient totals when hidden later lines would leak via episodes minus patients', async () => {
  // Astra/Opus exploit: 1L has [30, 20, 10] = 60 patients, and 2L has 3 patients (<5).
  // Publishing both Patients=60 and Episodes=63 would let 63 - 60 = 3 recover the suppressed 2L count.
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  let eid = 1;
  for (let i = 1; i <= 60; i += 1) {
    const cid = i <= 30 ? 1118084 : i <= 50 ? 1124300 : 1125315;
    eraRows.push(`${eid++},${i},${cid},2020-01-01,2020-02-01`);
    if (i <= 3) {
      eraRows.push(`${eid++},${i},1177480,2020-08-01,2020-09-01`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('drug_era.csv', eraRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n1118084,DrugA\n1124300,DrugB\n1125315,DrugC\n1177480,DrugD\n'),
  ]);
  const res = runOncologyEpisodes(bundle, { minCellCount: 5 });
  assert.equal(res.stats['Line Distribution'], '[suppressed]');
  assert.equal(res.stats['Patients with Regimens'], '[suppressed]');
  assert.equal(res.details.uniquePersons, '[suppressed]');
  assert.ok(!res.note.includes('across 60 patient(s)'), 'narrative must not leak unsuppressed patient count');
});

test('lab-harmonizer withholds UCUM Converted KPI when visible companion unit counts would reconstruct a small conversion', async () => {
  // 10 glucose rows (9 mmol/L + 1 mg/dL converted) and 5 creatinine rows (all 5 mg/dL converted to umol/L).
  // Creatinine's visible numeric_rows=5 and distinct_units=mg/dL(5) would expose glucose's 1 conversion if total=6 is published.
  const rows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
  let id = 1;
  for (let i = 1; i <= 9; i += 1) rows.push(`${id++},${i},3004501,2021-01-01,5.2,mmol/L`);
  rows.push(`${id++},10,3004501,2021-01-01,95,mg/dL`);
  for (let i = 1; i <= 5; i += 1) rows.push(`${id++},${i},3016723,2021-01-01,1.1,mg/dL`);
  const bundle = await loadOmopFiles([
    makeFile('measurement.csv', rows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n3004501,Glucose [Mass/volume] in Serum or Plasma\n3016723,Creatinine [Mass/volume] in Serum or Plasma\n'),
  ]);
  const res = runLabHarmonizer(bundle, { targetUnitSystem: 'si', minCellCount: 5 });
  assert.equal(res.stats['UCUM Converted'], '[suppressed]');
  assert.equal(res.details.convertedRows, '[suppressed]');
});

test('survival suppresses post-baseline landmark at-risk when events are small and computes exact intermediate landmark risk', async () => {
  // 1. Privacy: 10 target subjects, 1 outcome (<5), 10 comparator subjects, 6 outcomes.
  // Events are suppressed, so Day 365 target_at_risk (9) must NOT leak 10 - 9 = 1.
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const drugRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let cid = 1;
  for (let i = 1; i <= 20; i += 1) {
    personRows.push(`${i},8532,1965`);
    obsRows.push(`${i},${i},2019-01-01,2023-12-31`);
    drugRows.push(`${i},${i},${i <= 10 ? 1118084 : 1124300},2020-01-01,2020-06-01`);
    if (i === 1 || (i >= 11 && i <= 16)) {
      condRows.push(`${cid++},${i},192671,2020-03-01`);
    }
  }
  const smallBundle = await loadOmopFiles([
    makeFile('person.csv', personRows.join('\n')),
    makeFile('observation_period.csv', obsRows.join('\n')),
    makeFile('drug_era.csv', drugRows.join('\n')),
    makeFile('condition_occurrence.csv', condRows.join('\n')),
  ]);
  const smallRes = runSurvivalAnalysis(smallBundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    minCellCount: 5,
  });
  assert.equal(smallRes.stats['Events (T / C)'], '[suppressed]');
  const day365Small = smallRes.details.table.rows.find(r => r[0] === 365);
  assert.equal(day365Small[1], '[suppressed]', 'Horizon at-risk must be suppressed when arm events are suppressed');

  // 2. Intermediate landmark accuracy: 100 target subjects with 10 events on Day 10 and 80 censored on Day 20 -> Day 91 at-risk = 10 (not 100)
  const p2 = ['person_id,gender_concept_id,year_of_birth'];
  const o2 = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const d2 = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const c2 = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let cid2 = 1;
  for (let i = 1; i <= 120; i += 1) {
    const isT = i <= 100;
    p2.push(`${i},${i % 2 ? 8532 : 8507},1965`);
    const obsEnd = isT && i > 10 && i <= 90 ? '2020-01-21' : '2022-01-01';
    o2.push(`${i},${i},2019-01-01,${obsEnd}`);
    d2.push(`${i},${i},${isT ? 1118084 : 1124300},2020-01-01,2020-01-15`);
    if (isT && i <= 10) c2.push(`${cid2++},${i},192671,2020-01-11`);
    if (!isT && i <= 108) c2.push(`${cid2++},${i},192671,2020-01-11`);
  }
  const midBundle = await loadOmopFiles([
    makeFile('person.csv', p2.join('\n')),
    makeFile('observation_period.csv', o2.join('\n')),
    makeFile('drug_era.csv', d2.join('\n')),
    makeFile('condition_occurrence.csv', c2.join('\n')),
  ]);
  const midRes = runSurvivalAnalysis(midBundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    minCellCount: 5,
  });
  const day91 = midRes.details.table.rows.find(r => r[0] === 91);
  assert.equal(day91[1], '10', 'Intermediate Day 91 landmark must reflect both Day 10 events and Day 20 censor-only exits');
});

test('note-deid redacts typographic apostrophes, multi-word names, ALL-CAPS names and names before test/index while preserving eponyms', () => {
  const cases = [
    ['Patient John O\u2019Connor presented today.', 'O\u2019Connor'],
    ['Seen by Dr. Jane O\u2019Connor in clinic.', 'O\u2019Connor'],
    ['Patient Mary Ann Smith discharged.', 'Smith'],
    ['Mary Jane Smith seen.', 'Smith'],
    ['John Smith Jones seen in follow-up.', 'Jones'],
    ['Patient John Smith test results reviewed.', 'John Smith'],
    ['Seen by John Smith index visit.', 'John Smith'],
    ['Patient JOHN SMITH.', 'JOHN SMITH'],
  ];
  for (const [text, leaked] of cases) {
    const out = scrubClinicalNoteText(text).scrubbed;
    assert.ok(!out.includes(leaked), `Expected "${leaked}" redacted in "${text}", got "${out}"`);
    assert.ok(out.includes('[REDACTED_NAME]'), `Expected [REDACTED_NAME] in "${out}"`);
  }
  const eponyms = [
    'Austin Flint murmur heard on exam.',
    'Charles Bonnet syndrome suspected.',
    'Frank Blood in stool.',
    'Rose Bengal stain positive.',
    'Jack Knife position used.',
  ];
  for (const text of eponyms) {
    assert.equal(scrubClinicalNoteText(text).scrubbed, text);
  }
});

test('synthetic-gen uses safe fallback bounds when cohort has fewer than 2*k observation periods in a single year', () => {
  // 10 patients, k=10, distinct Jan 1..10 starts in 2020 -> < 2*10=20, so must use fallback [2005..2024] instead of collapsing to Jan 5.
  const personRows = Array.from({ length: 10 }, (_, i) => [String(i + 1), i % 2 ? '8532' : '8507', '1970']);
  const obsRows = Array.from({ length: 10 }, (_, i) => [
    String(i + 1),
    String(i + 1),
    `2020-01-${String(i + 1).padStart(2, '0')}`,
    `2020-06-${String(i + 1).padStart(2, '0')}`,
  ]);
  const bundle = {
    tableNames: ['person', 'observation_period'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], personRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], obsRows),
    },
    cdmVersion: 'v5.4',
  };
  const res = runSyntheticGen(bundle, { targetPatients: 20, minCellCount: 10, seed: 42 });
  const unpacked = unzipSync(res.syntheticZipBytes);
  const obsKey = Object.keys(unpacked).find(k => k.endsWith('observation_period.csv'));
  const starts = new TextDecoder().decode(unpacked[obsKey]).trim().split('\n').slice(1).map(l => l.split(',')[2]);
  assert.ok(new Set(starts).size > 5, `Expected spread across fallback window, got collapsed starts: ${[...new Set(starts)].join(', ')}`);
  assert.ok(!starts.every(d => d === '2020-01-05'), 'Must not collapse onto 5-patient tail median 2020-01-05 at k=10');
});

test('etl-designer protects note_nlp/cost/claims/mrn-keyed tables and re-suppresses k=0 source-scan imports at k=5', async () => {
  // 1. Patient-linked tables without standard person_id column must NOT be exempted as lookup tables
  const nlpBundle = await loadOmopFiles([
    makeFile('note_nlp.csv', 'note_nlp_id,note_id,lexical_variant\n1,10,fever\n2,11,\n'),
    makeFile('claims.csv', 'claim_id,patientid,amount\n1,p1,100\n2,p2,200\n3,p3,300\n'),
    makeFile('location.csv', 'location_id,mrn,city\n1,M001,Brisbane\n2,M002,Sydney\n'),
  ]);
  const nlpRes = runEtlDesigner(nlpBundle, { targetCdmVersion: '5.5', minCellCount: 5 });
  assert.equal(nlpRes.stats['Total Source Rows'], '[suppressed]');
  const nlpLexRow = nlpRes.rows.find(r => r[0] === 'note_nlp' && r[1] === 'lexical_variant');
  assert.equal(nlpLexRow[3], '[suppressed]', '2-row note_nlp completeness must be suppressed at k=5');

  // 2. Source Scan produced at k=0 imported into ETL designer at k=5 must re-suppress small non-null counts (1/10 = 10%)
  const pCsv = [
    'person_id,death_date',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i === 0 ? '2022-05-01' : ''}`),
  ].join('\n');
  const rawBundle = await loadOmopFiles([makeFile('patients.csv', pCsv)]);
  const scanAt0 = scanSourceSchema(rawBundle, { minCellCount: 0 });
  const scanBundle = await loadOmopFiles([makeFile('source_scan.csv', scanAt0.csv)]);
  const etlAt5 = runEtlDesigner(scanBundle, { targetCdmVersion: '5.5', minCellCount: 5 });
  const deathCol = etlAt5.rows.find(r => r[0] === 'patients' && r[1] === 'death_date');
  assert.equal(deathCol[3], '[suppressed]', '10% death_date completeness among 10 patients (1 non-null < 5) must be suppressed');
});

test('cohort builder rejects orphan subjects in unrestricted Circe, supports !bt age exclusion and rejects null Circe bounds', async () => {
  const personCsv = 'person_id,gender_concept_id,year_of_birth\n1,8532,1980\n2,8507,1945\n3,8532,\n';
  const drugCsv = 'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date\n'
    + '1,1,1118084,2020-01-01,2020-02-01\n'
    + '2,2,1118084,2020-01-01,2020-02-01\n'
    + '3,3,1118084,2020-01-01,2020-02-01\n'
    + '4,999,1118084,2020-01-01,2020-02-01\n';
  const baseCirce = {
    ConceptSets: [{ id: 0, name: 'Drug', expression: { items: [{ concept: { CONCEPT_ID: 1118084 } }] } }],
    PrimaryCriteria: { CriteriaList: [{ DrugEra: { CodesetId: 0 } }], ObservationWindow: { PriorDays: 0, PostDays: 0 } },
    QualifiedLimit: { Type: 'First' },
    ExpressionLimit: { Type: 'First' },
  };
  const orphanBundle = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('drug_era.csv', drugCsv),
    makeFile('cohort.json', JSON.stringify(baseCirce)),
  ]);
  const res1 = buildOmopCohort(orphanBundle, { minAge: 18, maxAge: 120, minCellCount: 0 });
  assert.equal(res1.stats['Unique Subjects'], '3', 'Orphan person_id=999 must be excluded while valid person_id=3 with null YOB passes');
  assert.equal(res1.stats['CDM Share'], '100.0%');

  // !bt exclusion of ages 20..65 must exclude person 1 (age 40) and keep person 2 (age 75)
  const notBtCirce = {
    ...baseCirce,
    AdditionalCriteria: { Type: 'ALL', DemographicCriteriaList: [{ Age: { Op: '!bt', Value: 20, Extent: 65 } }] },
  };
  const notBtBundle = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('drug_era.csv', drugCsv),
    makeFile('cohort.json', JSON.stringify(notBtCirce)),
  ]);
  const res2 = buildOmopCohort(notBtBundle, { minCellCount: 0 });
  assert.equal(res2.stats['Unique Subjects'], '1');
  assert.equal(res2.rows[0][1], '2', 'Only person 2 (age 75) survives !bt 20..65');
  assert.match(res2.sql, /NOT \(\(EXTRACT\(YEAR FROM e\.index_date\) - p\.year_of_birth\) BETWEEN 20 AND 65\)/);

  // bt with Extent: null must NOT silently become 0..18
  const nullExtCirce = {
    ...baseCirce,
    AdditionalCriteria: { Type: 'ALL', DemographicCriteriaList: [{ Age: { Op: 'bt', Value: 18, Extent: null } }] },
  };
  const nullExtBundle = await loadOmopFiles([
    makeFile('person.csv', personCsv),
    makeFile('drug_era.csv', drugCsv),
    makeFile('cohort.json', JSON.stringify(nullExtCirce)),
  ]);
  const res3 = buildOmopCohort(nullExtBundle, { minCellCount: 0 });
  assert.ok(res3.details.warnings.some(w => /AdditionalCriteria/.test(w)), 'bt with null Extent must flag unsupported warning rather than coercing null to 0');
});

test('fhir-bridge emits all deterministic 1-to-many Maps to targets and deduplicates unmapped code systems', async () => {
  const fhirBundle = JSON.stringify({
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1975-01-01' } },
      {
        resource: {
          resourceType: 'Condition',
          id: 'c1',
          subject: { reference: 'Patient/p1' },
          onsetDateTime: '2021-01-10',
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.65' }] },
        },
      },
      {
        resource: {
          resourceType: 'Condition',
          id: 'c2',
          subject: { reference: 'Patient/p1' },
          onsetDateTime: '2021-01-10',
          code: { coding: [{ system: 'http://example.org/custom', code: 'X1' }] },
        },
      },
      {
        resource: {
          resourceType: 'Procedure',
          id: 'pr1',
          subject: { reference: 'Patient/p1' },
          performedDateTime: '2021-01-10',
          code: { coding: [{ system: 'http://example.org/custom', code: 'P1' }] },
        },
      },
    ],
  });
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason',
    '100,ICD E11.65,Condition,ICD10CM,,E11.65,',
    '201826,Type 2 diabetes mellitus,Condition,SNOMED,S,44054006,',
    '43531010,Hyperglycemia,Condition,SNOMED,S,80394007,',
  ].join('\n');
  const relA = 'concept_id_1,concept_id_2,relationship_id,invalid_reason\n100,201826,Maps to,\n100,43531010,Maps to,\n';
  const relB = 'concept_id_1,concept_id_2,relationship_id,invalid_reason\n100,43531010,Maps to,\n100,201826,Maps to,\n';

  const bA = await loadOmopFiles([makeFile('fhir.json', fhirBundle), makeFile('concept.csv', conceptCsv), makeFile('concept_relationship.csv', relA)]);
  const bB = await loadOmopFiles([makeFile('fhir.json', fhirBundle), makeFile('concept.csv', conceptCsv), makeFile('concept_relationship.csv', relB)]);
  const rA = runFhirToOmopBridge(bA, { includeSourceValues: false, minCellCount: 0 });
  const rB = runFhirToOmopBridge(bB, { includeSourceValues: false, minCellCount: 0 });
  const zipA = unzipSync(rA.omopZipBytes);
  const zipB = unzipSync(rB.omopZipBytes);
  const condKey = Object.keys(zipA).find(k => k.endsWith('condition_occurrence.csv'));
  assert.ok(condKey, `Expected condition_occurrence.csv in ZIP; keys=${Object.keys(zipA).join(',')}`);
  const condCsvA = new TextDecoder().decode(zipA[condKey]);
  const condCsvB = new TextDecoder().decode(zipB[condKey]);
  assert.equal(condCsvA, condCsvB, '1-to-many Maps to emission must be deterministic regardless of CSV row order');
  assert.ok(condCsvA.includes(',201826,') && condCsvA.includes(',43531010,'), `Both 1-to-many standard targets must be emitted; got:\n${condCsvA}`);
  assert.equal(rA.stats['Unmapped Code Systems'], 1, 'Same unmapped system across Condition and Procedure counts as 1 distinct code system');
});

test('vocab-audit exports all upgraded concept set files, preserves camelCase keys and parses string expressions', async () => {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,invalid_reason',
    '1,Old One,Condition,SNOMED,Clinical Finding,,1,D',
    '2,Old Two,Condition,SNOMED,Clinical Finding,,2,D',
    '3,New One,Condition,SNOMED,Clinical Finding,S,3,',
    '4,New Two,Condition,SNOMED,Clinical Finding,S,4,',
  ].join('\n');
  const relCsv = 'concept_id_1,concept_id_2,relationship_id,invalid_reason\n1,3,Concept replaced by,\n2,4,Concept replaced by,\n';
  const camelSet = JSON.stringify({
    name: 'Camel Set',
    items: [{ concept: { conceptId: 1, conceptName: 'Old One', domainId: 'Condition' } }],
  });
  const stringExprSet = JSON.stringify({
    name: 'String Expr Cohort',
    expression: JSON.stringify({
      ConceptSets: [{ id: 0, name: 'Set B', expression: { items: [{ concept: { CONCEPT_ID: 2, CONCEPT_NAME: 'Old Two' } }] } }],
    }),
  });
  const bundle = await loadOmopFiles([
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
    makeFile('camel.json', camelSet),
    makeFile('string_expr.json', stringExprSet),
  ]);
  const res = runVocabAudit(bundle, { minCellCount: 0 });
  const upgradedArts = res.artifacts.filter(a => a.name.startsWith('upgraded_') && a.name.endsWith('.json'));
  assert.equal(upgradedArts.length, 2, 'Both upgraded concept set JSON files must be exported');
  const up1 = JSON.parse(upgradedArts[0].content);
  assert.equal(up1.items[0].concept.conceptId, 3);
  assert.equal('CONCEPT_ID' in up1.items[0].concept, false, 'Must preserve camelCase key convention without duplicating CONCEPT_ID');
  const up2 = JSON.parse(upgradedArts[1].content);
  assert.equal(typeof up2.expression, 'string', 'String expression must be serialized back as string');
  assert.equal(JSON.parse(up2.expression).ConceptSets[0].expression.items[0].concept.CONCEPT_ID, 4);
});

test('disclosure drops wholly pre-birth periods and merges clipped intervals; code-mapper enforces residual slack; Achilles enforces valid person IDs; diagnostics handles calendar_year; narrow forest plot fits 320px; reverse 1:k labels ATC', async () => {
  // 1. Disclosure: 3 disjoint periods before/crossing top-coded birth year for age > 89 patient
  const discBundle = await loadOmopFiles([
    makeFile('person.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1910\n2,8507,1970\n'),
    makeFile('observation_period.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,1915-01-01,1920-01-01,32817',
      '2,1,1925-01-01,1930-01-01,32817',
      '3,1,1932-01-01,1950-01-01,32817',
      '4,2,2010-01-01,2020-01-01,32817',
    ].join('\n')),
  ]);
  const discRes = runDisclosureAudit(discBundle, { generalizeBirthYear: true, maxDateShiftDays: 0, minCellCount: 0 });
  const obsLines = discRes.deidObsCsv.trim().split('\n').slice(1);
  assert.equal(obsLines.length, 2, 'Two wholly pre-birth periods for person 1 must be dropped, leaving 1 clipped period + person 2');

  // 2. Code mapper residual slack: [1, 1, 10] at k=5 must absorb Unmapped (10) so [1, 1] cannot be pinned
  const cmBundle = {
    tableNames: ['local_codes', 'concept'],
    tables: {
      local_codes: makeTable(
        ['source_code', 'source_code_description', 'frequency', 'domain_id'],
        [
          ['C1', 'Hemoglobin Blood', 20, 'Measurement'],
          ['C2', 'Hemoglobin', 20, 'Measurement'],
          ...Array.from({ length: 10 }, (_, i) => [`U${i}`, `Completely Unrelated Code ${i}`, 20, 'Measurement']),
        ],
      ),
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [[3000963, 'Hemoglobin Blood', 'Measurement', 'LOINC', 'S', '718-7', '']],
      ),
    },
  };
  const cmRes = mapSourceCodes(cmBundle, { domain: 'Measurement', minScore: 0.7, minCellCount: 5 });
  assert.equal(cmRes.stats.Suggested, '[suppressed]');
  assert.equal(cmRes.stats['Needs Review'], '[suppressed]');
  assert.equal(cmRes.stats.Unmapped, '[suppressed]', 'Unmapped=10 must be absorbed when [1, 1, 10] has insufficient residual slack');

  // 3. Achilles with empty validPersonIds (null person_id) must reject orphan conditions
  const achNullBundle = {
    tableNames: ['person', 'condition_occurrence'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], [[null, 8532, 1970]]),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id'], [[1, '99', '80180'], [2, '100', '80180']]),
    },
    cdmVersion: 'v5.4',
  };
  const achNullRes = runAchillesExplorer(achNullBundle, { minCellCount: 0 });
  assert.equal(achNullRes.rows.filter(r => r[0] === 400).length, 0, 'Orphan conditions must not produce 200% prevalence when person has only null IDs');

  // 4. Diagnostics imported incidence_rate with calendar_year
  const diagBundle = await loadOmopFiles([
    makeFile('incidence_rate.csv', [
      'cohort_id,age_group,gender,calendar_year,cohort_count,person_years,incidence_rate',
      '1,All,All,,100,1000,100.0',
      '1,All,All,2020,40,400,100.0',
      '1,All,All,2021,60,600,100.0',
    ].join('\n')),
  ]);
  const diagRes = runCohortDiagnostics(diagBundle, { minCellCount: 5 });
  assert.ok(diagRes.rows.some(r => r[2].includes('(2020)')), 'Calendar year must appear in imported incidence stratum label');
  assert.equal(diagRes.plot.items.length, 1, 'Plot should prefer overall (non-year-stratified) rows when present');

  // 5. Narrow 320px drawForestPlot fits all drawn text within canvas width
  const drawnTexts = [];
  const mockCanvas = {
    width: 320,
    height: 220,
    style: {},
    ownerDocument: { defaultView: { devicePixelRatio: 1 } },
    getBoundingClientRect: () => ({ width: 320, height: 220 }),
    getContext: () => ({
      setTransform() {},
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      fill() {},
      save() {},
      restore() {},
      setLineDash() {},
      measureText: t => ({ width: String(t).length * 6.5 }),
      fillText(t, x) { drawnTexts.push({ t: String(t), x }); },
    }),
  };
  drawOmopChart(mockCanvas, {
    kind: 'forest',
    title: 'Narrow Forest',
    items: [
      { label: 'Very Long Database Site Name Example', estimate: 2.58, lower: 1.4, upper: 4.75 },
      { label: 'Pooled Random Effects', estimate: 1.95, lower: 1.2, upper: 3.15, summary: true },
    ],
  });
  assert.equal(getCanvasHitRegions(mockCanvas)?.regions.length, 2);
  const ciDraws = drawnTexts.filter(d => /^\d/.test(d.t) && d.t.includes('('));
  assert.equal(ciDraws.length, 2);
  assert.ok(ciDraws.every(d => d.x + d.t.length * 6.5 <= 320), `CI text must fit inside 320px canvas: ${JSON.stringify(ciDraws)}`);

  // 6. Propensity reverse 1:2 matching labels ATC clearly
  const pRows = [];
  const oRows = [];
  const dRows = [];
  for (let i = 1; i <= 40; i += 1) {
    pRows.push([String(i), i % 2 ? '8532' : '8507', String(1955 + (i % 25))]);
    oRows.push([String(i), String(i), '2018-01-01', '2023-12-31']);
    dRows.push([String(i), String(i), i <= 30 ? '1118084' : '1124300', '2020-01-01', '2020-04-01']);
  }
  const propRes = runPropensityBalance({
    tableNames: ['person', 'observation_period', 'drug_era'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], pRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], oRows),
      drug_era: makeTable(['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date'], dRows),
    },
    cdmVersion: 'v5.4',
  }, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', method: 'match_1_to_k', matchRatio: 2, minCellCount: 0 });
  assert.equal(propRes.stats.Method, 'Reverse 2:1 Caliper Match (ATC)');
});

test('round-2 oncology: suppresses total episodes and TTNT when 1L=[30,20,10], 2L=[5], 3L+=[1] would pin later lines', async () => {
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  let eid = 1;
  for (let i = 1; i <= 60; i += 1) {
    const cid = i <= 30 ? 100 : i <= 50 ? 200 : 300;
    eraRows.push(`${eid++},${i},${cid},2020-01-01,2020-02-01`);
    if (i <= 5) {
      eraRows.push(`${eid++},${i},400,2020-08-01,2020-09-01`);
    }
    if (i === 1) {
      eraRows.push(`${eid++},${i},500,2021-03-01,2021-04-01`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('drug_era.csv', eraRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n100,RegA\n200,RegB\n300,RegC\n400,Reg2L\n500,Reg3L\n'),
  ]);
  const res = runOncologyEpisodes(bundle, { minCellCount: 5 });
  assert.equal(res.stats['Patients with Regimens'], '[suppressed]');
  assert.equal(res.stats['Regimen Episodes (32531)'], '[suppressed]', 'Total episodes must be suppressed when any line is hidden');
  assert.equal(res.stats['Line Distribution'], '[suppressed]');
  assert.equal(res.stats['Episode Events Linked'], '[suppressed]');
  const row1L = res.rows.find(r => r[1] === 'RegA');
  assert.equal(row1L[4], '—', 'share_pct must be withheld when total episodes are suppressed');
  assert.equal(row1L[7], '[suppressed]', 'median_ttnt_days must be withheld when later lines are hidden');
});

test('round-2 lab-harmonizer: blocks non-converting hidden-unit bypass and complement (unconverted / non-missing) leaks', async () => {
  // 1. Astra repro: Glucose (9 mmol/L + 1 mg/dL) + Creatinine (10 mg/dL + 5 umol/L + 1 unknown) at SI k=5
  const astraRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
  let id = 1;
  for (let i = 1; i <= 9; i += 1) astraRows.push(`${id++},${i},3004501,2022-01-01,5.5,mmol/L`);
  astraRows.push(`${id++},10,3004501,2022-01-01,100,mg/dL`);
  for (let i = 1; i <= 10; i += 1) astraRows.push(`${id++},${i},3016723,2022-01-01,1.1,mg/dL`);
  for (let i = 11; i <= 15; i += 1) astraRows.push(`${id++},${i},3016723,2022-01-01,95,umol/L`);
  astraRows.push(`${id++},16,3016723,2022-01-01,1.0,unknown_unit`);
  const conceptCsv = 'concept_id,concept_name\n3004501,Glucose [Mass/volume] in Serum or Plasma\n3016723,Creatinine [Mass/volume] in Serum or Plasma\n';
  const astraRes = runLabHarmonizer(await loadOmopFiles([makeFile('measurement.csv', astraRows.join('\n')), makeFile('concept.csv', conceptCsv)]), {
    targetUnitSystem: 'si',
    minCellCount: 5,
  });
  assert.equal(astraRes.stats['UCUM Converted'], '[suppressed]', 'Non-converting hidden Creatinine units do not hide Glucose conversion count');

  // 2. Opus conversion complement repro: Glucose (97 mg/dL + 3 mmol/L) + Creatinine (5 mg/dL + 10 umol/L) at SI k=5
  const opusConvRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
  id = 1;
  for (let i = 1; i <= 97; i += 1) opusConvRows.push(`${id++},${i},3004501,2022-01-01,100,mg/dL`);
  for (let i = 98; i <= 100; i += 1) opusConvRows.push(`${id++},${i},3004501,2022-01-01,5.5,mmol/L`);
  for (let i = 1; i <= 5; i += 1) opusConvRows.push(`${id++},${i},3016723,2022-01-01,1.1,mg/dL`);
  for (let i = 6; i <= 15; i += 1) opusConvRows.push(`${id++},${i},3016723,2022-01-01,95,umol/L`);
  const opusConvRes = runLabHarmonizer(await loadOmopFiles([makeFile('measurement.csv', opusConvRows.join('\n')), makeFile('concept.csv', conceptCsv)]), {
    targetUnitSystem: 'si',
    minCellCount: 5,
  });
  assert.equal(opusConvRes.stats['UCUM Converted'], '[suppressed]', 'Complement conversion leak (102 - 5 = 97 -> 3) must be suppressed');

  // 3. Opus missing-unit complement repro: Glucose (97 missing + 3 mg/dL) + Creatinine (5 missing + 10 mg/dL) at k=5
  const opusMissRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
  id = 1;
  for (let i = 1; i <= 97; i += 1) opusMissRows.push(`${id++},${i},3004501,2022-01-01,100,`);
  for (let i = 98; i <= 100; i += 1) opusMissRows.push(`${id++},${i},3004501,2022-01-01,100,mg/dL`);
  for (let i = 1; i <= 5; i += 1) opusMissRows.push(`${id++},${i},3016723,2022-01-01,1.1,`);
  for (let i = 6; i <= 15; i += 1) opusMissRows.push(`${id++},${i},3016723,2022-01-01,1.1,mg/dL`);
  const opusMissRes = runLabHarmonizer(await loadOmopFiles([makeFile('measurement.csv', opusMissRows.join('\n')), makeFile('concept.csv', conceptCsv)]), {
    targetUnitSystem: 'si',
    minCellCount: 5,
  });
  assert.equal(opusMissRes.stats['Missing Units (Numeric)'], '[suppressed]', 'Complement missing-unit leak (102 - 5 = 97 -> 3) must be suppressed');
});

test('round-2 survival: prevents cross-output risk subtraction, small CIF step jumps, competing-death pinning and early-censoring leaks', async () => {
  const buildSurvBundle = ({ targetN, compN, targetEvents, compEvents, targetDeaths, compDeaths, targetCensors = [] }) => {
    const pRows = ['person_id,gender_concept_id,year_of_birth'];
    const oRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
    const eRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
    const cRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
    const dRows = ['person_id,death_date'];
    const addDays = (iso, d) => new Date(Date.parse(`${iso}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
    let cid = 1;
    let pid = 1;
    const censMap = new Map(targetCensors);
    for (let i = 0; i < targetN; i += 1) {
      const id = pid++;
      const endDate = censMap.has(i) ? addDays('2020-01-01', censMap.get(i)) : '2023-12-31';
      pRows.push(`${id},8532,1965`);
      oRows.push(`${id},${id},2018-01-01,${endDate}`);
      eRows.push(`${id},${id},1118084,2020-01-01,2020-06-01`);
    }
    targetEvents.forEach(([idx, day]) => cRows.push(`${cid++},${idx + 1},192671,${addDays('2020-01-01', day)}`));
    targetDeaths.forEach(([idx, day]) => dRows.push(`${idx + 1},${addDays('2020-01-01', day)}`));
    const baseComp = pid;
    for (let i = 0; i < compN; i += 1) {
      const id = pid++;
      pRows.push(`${id},8507,1965`);
      oRows.push(`${id},${id},2018-01-01,2023-12-31`);
      eRows.push(`${id},${id},1124300,2020-01-01,2020-06-01`);
    }
    compEvents.forEach(([idx, day]) => cRows.push(`${cid++},${baseComp + idx},192671,${addDays('2020-01-01', day)}`));
    compDeaths.forEach(([idx, day]) => dRows.push(`${baseComp + idx},${addDays('2020-01-01', day)}`));
    const files = [
      makeFile('PERSON.csv', pRows.join('\n')),
      makeFile('OBSERVATION_PERIOD.csv', oRows.join('\n')),
      makeFile('DRUG_ERA.csv', eRows.join('\n')),
      makeFile('CONDITION_OCCURRENCE.csv', cRows.join('\n')),
    ];
    if (dRows.length > 1) files.push(makeFile('DEATH.csv', dRows.join('\n')));
    return loadOmopFiles(files);
  };

  // 1. Cross-output subtraction + early censoring (Astra #3a): 20 subjects, 5 events d10, 1 censor d100, 5 events d120
  const b1 = await buildSurvBundle({
    targetN: 20,
    compN: 20,
    targetEvents: [[0, 10], [1, 10], [2, 10], [3, 10], [4, 10], [6, 120], [7, 120], [8, 120], [9, 120], [10, 120]],
    targetCensors: [[5, 100]],
    compEvents: [[0, 20], [1, 20], [2, 20], [3, 20], [4, 20]],
    targetDeaths: [],
    compDeaths: [],
  });
  const s1 = runSurvivalAnalysis(b1, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  assert.ok(s1.plot.series.every(ser => ser.points.every(pt => pt.atRisk === undefined)), 'Plot points must omit atRisk when minCellCount > 0');
  const d183 = s1.details.table.rows.find(r => r[0] === 183);
  assert.equal(d183[1], '[suppressed]', 'Landmark at-risk must suppress single early censoring between Day 91 and Day 183');

  // 2. CIF step reconstruction (Astra #3b): 1 event Day 10 + 5 events Day 200 on N=20
  const b2 = await buildSurvBundle({
    targetN: 20,
    compN: 20,
    targetEvents: [[0, 10], [1, 200], [2, 200], [3, 200], [4, 200], [5, 200]],
    compEvents: [[0, 100], [1, 100], [2, 100], [3, 100], [4, 100]],
    targetDeaths: [],
    compDeaths: [],
  });
  const s2 = runSurvivalAnalysis(b2, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  const tPts2 = s2.plot.series[0].points;
  assert.ok(!tPts2.some(pt => pt.t === 10), 'Single-event step at Day 10 (CIF=0.05) must not be emitted on step curve');
  const d91Row2 = s2.details.table.rows.find(r => r[0] === 91);
  assert.equal(d91Row2[2], 0, 'Landmark CIF at Day 91 must sample the shared coarsened schedule (0%, never 5%)');
  assert.equal(d91Row2[1], '[suppressed]', 'Landmark at-risk at Day 91 must be suppressed when 1 event occurred');

  // 3. Competing-death pinning (Astra #3c): N=20/20, primary events 19/20, deaths 1/0
  const b3 = await buildSurvBundle({
    targetN: 20,
    compN: 20,
    targetEvents: Array.from({ length: 19 }, (_, i) => [i, 30]),
    targetDeaths: [[19, 40]],
    compEvents: Array.from({ length: 20 }, (_, i) => [i, 30]),
    compDeaths: [],
  });
  const s3 = runSurvivalAnalysis(b3, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  assert.equal(s3.stats['Competing Deaths (T / C)'], '[suppressed]');
  assert.equal(s3.stats['Events (T / C)'], '[suppressed]', 'Events must be suppressed jointly when N - Events would pin suppressed deaths');
});

test('round-2 note-deid: redacts non-US labeled names, multi-word/apostrophe/McDonald/all-caps names without eating headings or clinical verbs', () => {
  // Opus #1 & Astra #4 labeled names outside COMMON_GIVEN_NAMES followed by lowercase prose or newlines
  const labeledCases = [
    ['Patient: Priya Sharma was admitted.', 'Patient: [REDACTED_NAME] was admitted.'],
    ['Patient: Priya Sharma is a 45 year old female.', 'Patient: [REDACTED_NAME] is a 45 year old female.'],
    ['Attending: Wei Zhang reviewed the films.', 'Attending: [REDACTED_NAME] reviewed the films.'],
    ['Signed by: Olga Petrova on call', 'Signed by: [REDACTED_NAME] on call'],
    ['Patient: Priya Sharma\nHospital Course: stable', 'Patient: [REDACTED_NAME]\nHospital Course: stable'],
    ['Patient: Taylor Brooks presented today.', 'Patient: [REDACTED_NAME] presented today.'],
    ['Patient: Zane White seen today.', 'Patient: [REDACTED_NAME] seen today.'],
    ['Patient: Jane Doe\nDiagnosis: Pneumonia', 'Patient: [REDACTED_NAME]\nDiagnosis: Pneumonia'],
    ['Dr. Jane Smith\nAssessment: stable', '[REDACTED_NAME]\nAssessment: stable'],
  ];
  for (const [input, expected] of labeledCases) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Failed on: ${input}`);
  }

  // Astra #4 & Opus non-blocking name variants + clinical preservation
  const variantCases = [
    ['Mary Ann McDonald discharged.', '[REDACTED_NAME] discharged.'],
    ['Patient Mary Ann O\u2019Neill-Jones seen', 'Patient [REDACTED_NAME] seen'],
    ['Patient JOHN O\u2019Connor presented today.', 'Patient [REDACTED_NAME] presented today.'],
    ['Patient Charles Smith syndrome suspected.', 'Patient [REDACTED_NAME] syndrome suspected.'],
    ['Patient Frank Miller sign and symptoms', 'Patient [REDACTED_NAME] sign and symptoms'],
    ['Rose Smith position changed', '[REDACTED_NAME] position changed'],
    ['Mary A Smith seen.', '[REDACTED_NAME] seen.'],
    ['John Smith Denies chest pain', '[REDACTED_NAME] Denies chest pain'],
    ['John Smith Chest X-ray', '[REDACTED_NAME] Chest X-ray'],
    // Eponyms still preserved
    ['Austin Flint murmur and Charles Bonnet syndrome noted.', 'Austin Flint murmur and Charles Bonnet syndrome noted.'],
    ['Rose Bengal stain and Jack Knife position.', 'Rose Bengal stain and Jack Knife position.'],
  ];
  for (const [input, expected] of variantCases) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Failed on: ${input}`);
  }
});

test('round-2 fhir-bridge: blocks 1-to-many emitted-row subtraction and unmapped worklist coverage recovery', async () => {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason',
    '1,ICD source,Condition,ICD10CM,,E11.65,',
    '2,Target A,Condition,SNOMED,S,111,',
    '3,Target B,Condition,SNOMED,S,222,',
  ].join('\n');
  const relCsv = [
    'concept_id_1,concept_id_2,relationship_id,invalid_reason',
    '1,2,Maps to,',
    '1,3,Maps to,',
  ].join('\n');

  // Opus #2: 100 Conditions (3 mapping 1-to-2 -> 103 emitted rows), 100 Patients, 100 Encounters at k=5
  const opusFhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      ...Array.from({ length: 100 }, (_, i) => ({ resource: { resourceType: 'Patient', id: `p${i}`, gender: 'female', birthDate: '1980' } })),
      ...Array.from({ length: 100 }, (_, i) => ({ resource: { resourceType: 'Encounter', id: `e${i}`, subject: { reference: `Patient/p${i}` }, period: { start: '2022-01-01' } } })),
      ...Array.from({ length: 100 }, (_, i) => ({
        resource: {
          resourceType: 'Condition',
          id: `c${i}`,
          subject: { reference: `Patient/p${i}` },
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: i < 3 ? 'E11.65' : `UNMAP_${i % 2}` }] },
          onsetDateTime: '2022-01-01',
        },
      })),
    ],
  };
  const b1 = await loadOmopFiles([
    makeFile('fhir.json', JSON.stringify(opusFhir)),
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
  ]);
  const r1 = runFhirToOmopBridge(b1, { minCellCount: 5 });
  const condRow1 = r1.rows.find(r => r[0] === 'Condition');
  assert.equal(condRow1[2], '[suppressed]', '1-to-many expansion with small delta must suppress Condition input count');
  assert.equal(condRow1[3], '[suppressed]', '1-to-many expansion with small delta must suppress Condition emitted count');
  assert.equal(r1.stats['OMOP Rows Emitted'], '[suppressed]', 'Total OMOP Rows Emitted must be suppressed to block 303-300=3');

  // Astra #5: 10 Conditions (1 mapped 1-to-2, 9 unmapped) -> unmapped worklist must NOT publish frequency 9
  const astraFhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: Array.from({ length: 10 }, (_, i) => ({
      resource: {
        resourceType: 'Condition',
        id: `c${i}`,
        subject: { reference: `Patient/p${i}` },
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: i === 0 ? 'E11.65' : 'Z99.9' }] },
        onsetDateTime: '2022-01-01',
      },
    })),
  };
  const b2 = await loadOmopFiles([
    makeFile('fhir.json', JSON.stringify(astraFhir)),
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
  ]);
  const r2 = runFhirToOmopBridge(b2, { minCellCount: 5 });
  assert.ok(!r2.unmappedCsv.includes(',9'), `Unmapped worklist must suppress frequency 9 when Condition mapping coverage is suppressed: ${r2.unmappedCsv}`);
});

test('round-2 vocab-audit: parses nested ConceptSets string expressions and passes multi-file automation contract', async () => {
  const conceptCsv = [
    'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason',
    '1,Old A,Condition,SNOMED,,C1,D',
    '2,Old B,Condition,SNOMED,,C2,D',
    '3,New A,Condition,SNOMED,S,C3,',
    '4,New B,Condition,SNOMED,S,C4,',
  ].join('\n');
  const relCsv = [
    'concept_id_1,concept_id_2,relationship_id,invalid_reason',
    '1,3,Maps to,',
    '2,4,Maps to,',
  ].join('\n');
  const nestedCohort = {
    ConceptSets: [
      { id: 0, name: 'Nested String Set', expression: JSON.stringify({ items: [{ concept: { CONCEPT_ID: 1, CONCEPT_NAME: 'Old A' } }] }) },
    ],
  };
  const secondSet = { items: [{ concept: { conceptId: 2, conceptName: 'Old B' } }] };
  const bundle = await loadOmopFiles([
    makeFile('concept.csv', conceptCsv),
    makeFile('concept_relationship.csv', relCsv),
    makeFile('cohort_nested.json', JSON.stringify(nestedCohort)),
    makeFile('set_two.json', JSON.stringify(secondSet)),
  ]);
  const res = runVocabAudit(bundle, { minCellCount: 0 });
  assert.equal(res.stats['Concept Set Items'], 2, 'Must audit items inside nested stringified ConceptSets[i].expression');
  assert.equal(res.stats['Upgraded in JSON'], 2);
  const upgradedArts = res.artifacts.filter(a => a.name.startsWith('upgraded_') && a.name.endsWith('.json'));
  assert.equal(upgradedArts.length, 2);
  const upNested = JSON.parse(upgradedArts[0].content);
  assert.equal(typeof upNested.ConceptSets[0].expression, 'string', 'Nested string expression must stay serialized as string');
  assert.equal(JSON.parse(upNested.ConceptSets[0].expression).items[0].concept.CONCEPT_ID, 3);

  // Verify the real omop-vocab-audit automation.json contract accepts 2+ upgradedJson artifacts under role "upgradedJson"
  const contract = JSON.parse(fs.readFileSync(new URL('../../../apps/omop-vocab-audit/automation.json', import.meta.url), 'utf8'));
  const mockDoc = {
    baseURI: 'http://localhost/',
    createElement: () => ({ dataset: {} }),
    getElementById: () => null,
    body: { append() {} },
  };
  const mockTarget = {};
  let resolveRunDone;
  const runDone = new Promise(resolve => { resolveRunDone = resolve; });
  const api = registerAppAutomation({
    contract: { ...contract, appVersion: '0.1.20261223' },
    app: 'omop-vocab-audit',
    document: mockDoc,
    target: mockTarget,
    operations: {
      analyze: async () => {
        const entries = {
          table: { file: new File([res.csv], 'out.csv', { type: 'text/csv' }) },
          summary: { file: new File(['{}'], 'summary.json', { type: 'application/json' }) },
        };
        upgradedArts.forEach((a, idx) => {
          const key = idx === 0 ? 'upgradedJson' : `upgradedJson_${idx + 1}`;
          entries[key] = { role: 'upgradedJson', file: new File([a.content], `run_${a.name}`, { type: 'application/json' }) };
        });
        const mappedArtifacts = Object.entries(entries).map(([key, entry]) => ({ role: entry.role ?? key, file: entry.file }));
        setTimeout(resolveRunDone, 25);
        return { artifacts: mappedArtifacts, provenance: { app: 'omop-vocab-audit' } };
      },
    },
  });
  await mockTarget.neurodeskAutomation.adopt('dataset', [new File([conceptCsv], 'concept.csv', { type: 'text/csv' })]);
  const started = await api.dispatch('start', { operation: 'analyze', parameters: {} });
  await runDone;
  let snap = await api.dispatch('snapshot', { runId: started.runId });
  for (let i = 0; i < 20 && snap.state === 'running'; i += 1) {
    await new Promise(r => setTimeout(r, 10));
    snap = await api.dispatch('snapshot', { runId: started.runId });
  }
  assert.equal(snap.state, 'succeeded', `Automation contract must succeed with 2 upgradedJson files: ${JSON.stringify(snap.error)}`);
  assert.ok(snap.report?.artifacts?.['upgradedJson-1'] && snap.report?.artifacts?.['upgradedJson-2']);
});

test('round-2 etl-designer, diagnostics, cohort, achilles, code-mapper provenance/summary protections', async () => {
  // 1. ETL Designer: patient-keyed location tables (visit_occurrence_id, medical_record_number, person_source_value)
  for (const keyCol of ['visit_occurrence_id', 'medical_record_number', 'person_source_value']) {
    const locBundle = await loadOmopFiles([makeFile('location.csv', `${keyCol},city\n1,Boston\n2,\n`)]);
    const locRes = runEtlDesigner(locBundle, { minCellCount: 5 });
    assert.equal(locRes.stats['Total Source Rows'], '[suppressed]', `location keyed by ${keyCol} must be suppressed`);
    const cityRow = locRes.rows.find(r => r[1] === 'city');
    assert.equal(cityRow[3], '[suppressed]', `city completeness in ${keyCol}-keyed location must be suppressed`);
  }
  // ETL Designer: imported profile with small non_null_scanned=1 and NO denominator must suppress non_null_pct
  const noDenomCsv = [
    'table_name,column_name,inferred_type,non_null_scanned,non_null_pct',
    'person,death_date,date,1,10.0',
  ].join('\n');
  const noDenomRes = runEtlDesigner(await loadOmopFiles([makeFile('scan.csv', noDenomCsv)]), { minCellCount: 5 });
  assert.equal(noDenomRes.rows[0][3], '[suppressed]', 'Known small numerator without denominator must still be suppressed');

  // 2. Diagnostics: complementary suppression on annual strata (Overall=100, 2020=99, 2021=1) and null cohort_count
  const diagCsv = [
    'cohort_id,age_group,gender,calendar_year,cohort_count,person_years,incidence_rate',
    '1,All,All,,100,1000,100.0',
    '1,All,All,2020,99,990,100.0',
    '1,All,All,2021,1,10,100.0',
    '2,All,All,,,500,20.0',
  ].join('\n');
  const diagRes = runCohortDiagnostics(await loadOmopFiles([makeFile('incidence_rate.csv', diagCsv)]), { minCellCount: 5 });
  const row2020 = diagRes.rows.find(r => r[2].includes('(2020)'));
  const row2021 = diagRes.rows.find(r => r[2].includes('(2021)'));
  const rowNull = diagRes.rows.find(r => String(r[1]) === '2');
  assert.equal(row2020[3], '[suppressed]', '2020=99 must be complementarily suppressed alongside 2021=1');
  assert.equal(row2021[3], '[suppressed]');
  assert.equal(rowNull[3], '—', 'Missing cohort_count must not coerce to 0');
  assert.equal(rowNull[4], '—', 'Missing cohort_count must withhold person_years');
  assert.equal(rowNull[5], '—', 'Missing cohort_count must withhold incidence_rate');

  // 3. Cohort Builder: reject boolean false and [] in Circe age bounds + expose suppressed provenanceOutputRows
  const badCirce = {
    ConceptSets: [{ id: 0, name: 'Drug', expression: { items: [{ concept: { CONCEPT_ID: 1125315 } }] } }],
    PrimaryCriteria: { CriteriaList: [{ DrugExposure: { CodesetId: 0 } }] },
    AdditionalCriteria: {
      Type: 'ALL',
      DemographicCriteriaList: [
        { Age: { Op: '!bt', Value: false, Extent: 20 } },
        { Age: { Op: '!bt', Value: [], Extent: 20 } },
      ],
    },
  };
  const circeBadBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1980\n'),
    makeFile('DRUG_EXPOSURE.csv', 'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date\n1,1,1125315,2020-01-01\n'),
    makeFile('bad_cohort.json', JSON.stringify(badCirce)),
  ]);
  const cohortBadRes = buildOmopCohort(circeBadBundle, { minCellCount: 5 });
  assert.ok(cohortBadRes.details.warnings.some(w => w.includes('AdditionalCriteria')), 'Boolean false / [] in Circe Age.Value must trigger unsupported warning');
  assert.ok(!cohortBadRes.sql.includes('NOT BETWEEN 0 AND 20'), 'Boolean false / [] must not coerce to 0 in generated SQL');
  assert.equal(cohortBadRes.provenanceOutputRows, '<5', 'Small cohort must provide suppressed provenanceOutputRows');

  // 4. Achilles: deduplicate valid non-null person_ids in prevalence denominator
  const achDupBundle = {
    tableNames: ['person', 'condition_occurrence'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], [['1', 8532, 1970], ['1', 8532, 1970], [null, 8507, 1980]]),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id'], [[1, '1', '80180']]),
    },
    cdmVersion: 'v5.4',
  };
  const achDupRes = runAchillesExplorer(achDupBundle, { minCellCount: 0 });
  const cond400 = achDupRes.rows.find(r => r[0] === 400);
  assert.equal(achDupRes.stats.Persons, '1', 'Duplicate and null person_ids must not inflate totalPersons');
  assert.equal(cond400[5], '100.0%', 'Condition prevalence denominator must match distinct valid persons (100.0%, not 33.3%)');

  // 5. Code Mapper: narrative and provenanceOutputRows must match suppressed Source Codes on [1, 0, 4]
  const cm5Bundle = {
    tableNames: ['local_codes', 'concept'],
    tables: {
      local_codes: makeTable(
        ['source_code', 'source_code_description', 'frequency', 'domain_id'],
        [
          ['C1', 'Hemoglobin Blood', 20, 'Measurement'],
          ...Array.from({ length: 4 }, (_, i) => [`U${i}`, `Completely Unrelated Code ${i}`, 20, 'Measurement']),
        ],
      ),
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [[3000963, 'Hemoglobin Blood', 'Measurement', 'LOINC', 'S', '718-7', '']],
      ),
    },
  };
  const cm5Res = mapSourceCodes(cm5Bundle, { domain: 'Measurement', minScore: 0.7, minCellCount: 5 });
  assert.equal(cm5Res.stats['Source Codes'], '[suppressed]');
  assert.equal(cm5Res.provenanceOutputRows, '[suppressed]', 'Provenance outputRows must not leak 5 when Source Codes is suppressed');
  assert.ok(!cm5Res.note.includes('Matched 5 source codes'), `Narrative must not leak 5 source codes: ${cm5Res.note}`);
  assert.ok(cm5Res.note.includes('Matched [suppressed] source codes'));
});

test('round-3 note-deid: redacts comma-without-space, newline-after-label/honorific, surname words (Head/May/Flint/Day), colon-after-name and ALL-CAPS surnames', () => {
  const cases = [
    ['Patient: Sharma,Priya', 'Patient: [REDACTED_NAME]'],
    ['Patient: SMITH,JOHN A', 'Patient: [REDACTED_NAME]'],
    ['Attending: SMITH,JOHN MD', 'Attending: [REDACTED_NAME] MD'],
    ['Patient Name:\nPriya Sharma\nDOB: 1980-01-01', 'Patient Name:\n[REDACTED_NAME]\nDOB: [REDACTED_DATE]'],
    ['Seen by Dr.\nSmith', 'Seen by [REDACTED_NAME]'],
    ['Dr. May reviewed', '[REDACTED_NAME] reviewed'],
    ['Dr. Flint', '[REDACTED_NAME]'],
    ['Mr. Day', '[REDACTED_NAME]'],
    ['Dr. Emma Head reviewed', '[REDACTED_NAME] reviewed'],
    ['Patient: Priya Head', 'Patient: [REDACTED_NAME]'],
    ['Patient: Priya Sharma: stable', 'Patient: [REDACTED_NAME]: stable'],
    ['Dr. Priya SHARMA reviewed', '[REDACTED_NAME] reviewed'],
    // Must still preserve genuine clinical headings, verbs, and radiology abbreviations
    ['Patient: Hospital Course: stable', 'Patient: Hospital Course: stable'],
    ['Dr. Smith Denies fever', '[REDACTED_NAME] Denies fever'],
    ['John Smith Chest X-ray', '[REDACTED_NAME] Chest X-ray'],
    ['MR Brain without contrast', 'MR Brain without contrast'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(scrubClinicalNoteText(input).scrubbed, expected, `Failed on: ${input}`);
  }
});

test('round-3 survival: chart and landmark table share one coarsened publication schedule', async () => {
  const makeSurv = async (targetEvents, compEvents) => {
    const pRows = ['person_id,gender_concept_id,year_of_birth'];
    const oRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
    const eRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
    const cRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
    const addDays = d => new Date(Date.parse('2020-01-01T00:00:00Z') + d * 86_400_000).toISOString().slice(0, 10);
    let cid = 1;
    for (let i = 1; i <= 40; i += 1) {
      pRows.push(`${i},${i <= 20 ? 8532 : 8507},1965`);
      oRows.push(`${i},${i},2018-01-01,2023-12-31`);
      eRows.push(`${i},${i},${i <= 20 ? 1118084 : 1124300},2020-01-01,2020-06-01`);
    }
    targetEvents.forEach(([idx, day]) => cRows.push(`${cid++},${idx + 1},192671,${addDays(day)}`));
    compEvents.forEach(([idx, day]) => cRows.push(`${cid++},${21 + idx},192671,${addDays(day)}`));
    return loadOmopFiles([
      makeFile('PERSON.csv', pRows.join('\n')),
      makeFile('OBSERVATION_PERIOD.csv', oRows.join('\n')),
      makeFile('DRUG_ERA.csv', eRows.join('\n')),
      makeFile('CONDITION_OCCURRENCE.csv', cRows.join('\n')),
    ]);
  };

  // Astra #2: 5 events d10, 1 event d50, 5 events d200 on N=20 -> Day 91 landmark MUST match chart 25% (not 30%)!
  const bAstra = await makeSurv(
    [[0, 10], [1, 10], [2, 10], [3, 10], [4, 10], [5, 50], [6, 200], [7, 200], [8, 200], [9, 200], [10, 200]],
    [[0, 30], [1, 30], [2, 30], [3, 30], [4, 30]],
  );
  const sAstra = runSurvivalAnalysis(bAstra, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  const astraD91 = sAstra.details.table.rows.find(r => r[0] === 91);
  assert.equal(astraD91[2], 25, 'Day 91 landmark CIF must match coarsened Day 10 chart step (25%, never 30%)');
  assert.equal(astraD91[1], '[suppressed]', 'Day 91 at-risk must be suppressed when 1 held-back event occurred by Day 91');

  // Opus #3: events d10,20,...,80 (8 events) + d200..240 (5 events) on N=20 -> Day 91 landmark MUST match Day 50 chart (25%, not 40%)!
  const bOpus = await makeSurv(
    [[0, 10], [1, 20], [2, 30], [3, 40], [4, 50], [5, 60], [6, 70], [7, 80], [8, 200], [9, 210], [10, 220], [11, 230], [12, 240]],
    [[0, 30], [1, 30], [2, 30], [3, 30], [4, 30]],
  );
  const sOpus = runSurvivalAnalysis(bOpus, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  const opusD91 = sOpus.details.table.rows.find(r => r[0] === 91);
  assert.equal(opusD91[2], 25, 'Day 91 landmark CIF must match Day 50 chart step (25%, never 40%)');
  assert.equal(opusD91[1], '[suppressed]');
});

test('round-3 lab-harmonizer: guards 3-way partition (Numeric - Converted - Missing) and multi-slot hidden sub-cells', async () => {
  const conceptCsv = 'concept_id,concept_name\n3004501,Glucose [Mass/volume] in Serum or Plasma\n3016723,Creatinine [Mass/volume] in Serum or Plasma\n';
  const runCase = async ([gA, gB, gC], [cA, cB, cC]) => {
    const rows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
    let id = 1;
    for (let i = 0; i < gA; i += 1) rows.push(`${id++},${id},3004501,2022-01-01,100,mg/dL`);
    for (let i = 0; i < gB; i += 1) rows.push(`${id++},${id},3004501,2022-01-01,100,`);
    for (let i = 0; i < gC; i += 1) rows.push(`${id++},${id},3004501,2022-01-01,5.5,mmol/L`);
    for (let i = 0; i < cA; i += 1) rows.push(`${id++},${id},3016723,2022-01-01,1.1,mg/dL`);
    for (let i = 0; i < cB; i += 1) rows.push(`${id++},${id},3016723,2022-01-01,1.1,`);
    for (let i = 0; i < cC; i += 1) rows.push(`${id++},${id},3016723,2022-01-01,95,umol/L`);
    const bundle = await loadOmopFiles([makeFile('measurement.csv', rows.join('\n')), makeFile('concept.csv', conceptCsv)]);
    return runLabHarmonizer(bundle, { targetUnitSystem: 'si', minCellCount: 5 });
  };

  // Astra #3: [3,3,1] + [3,3,0] -> 13 - 6 - 6 = 1 must not be exposed
  const rAstra = await runCase([3, 3, 1], [3, 3, 0]);
  assert.equal(rAstra.stats['UCUM Converted'], '[suppressed]');
  assert.equal(rAstra.stats['Missing Units (Numeric)'], '[suppressed]');

  // Opus #2: [4,15,0] + [3,3,4] -> 29 - 7 - 18 = 4 must not be exposed
  const rOpus = await runCase([4, 15, 0], [3, 3, 4]);
  assert.equal(rOpus.stats['UCUM Converted'], '[suppressed]');
  assert.equal(rOpus.stats['Missing Units (Numeric)'], '[suppressed]');

  // Multi-slot sub-cell leak cases: [3,0,0] + [15,1,4] (unconverted=5 across 2 slots) and [13,9,0] + [1,16,4] (present=5 across 2 slots)
  const rSub1 = await runCase([3, 0, 0], [15, 1, 4]);
  assert.equal(rSub1.stats['UCUM Converted'], '[suppressed]');
  const rSub2 = await runCase([13, 9, 0], [1, 16, 4]);
  assert.equal(rSub2.stats['Missing Units (Numeric)'], '[suppressed]');
});

test('round-3 oncology, fhir-bridge, diagnostics, etl-designer and 65-file vocab-audit automation', async () => {
  // 1. Oncology TTNT complementary suppression (Astra #4): 1L [10, 10] with [5, 1] progressing to 2L (6 total)
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  let eid = 1;
  for (let i = 1; i <= 20; i += 1) {
    const cid = i <= 10 ? 100 : 200;
    eraRows.push(`${eid++},${i},${cid},2020-01-01,2020-02-01`);
    if (i <= 5 || i === 11) {
      eraRows.push(`${eid++},${i},300,2020-07-01,2020-08-01`);
    }
  }
  const oncBundle = await loadOmopFiles([
    makeFile('drug_era.csv', eraRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n100,RegA\n200,RegB\n300,Reg2L\n'),
  ]);
  const oncRes = runOncologyEpisodes(oncBundle, { minCellCount: 5 });
  const rowA = oncRes.rows.find(r => r[1] === 'RegA');
  const rowB = oncRes.rows.find(r => r[1] === 'RegB');
  assert.equal(rowA[7], '[suppressed]', 'Complementary TTNT suppression must withhold RegA median TTNT so 6 - (>=5) cannot pin RegB=1');
  assert.equal(rowB[7], '[suppressed]');

  // 2. FHIR Bridge per-domain unmapped complementary suppression (Astra #5) + Observation row loss (Opus #4)
  const fhirDomain = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      ...Array.from({ length: 10 }, (_, i) => ({
        resource: {
          resourceType: 'Condition',
          id: `c${i}`,
          subject: { reference: `Patient/p${i}` },
          code: { coding: [{ system: i < 9 ? 'http://sys.a' : 'http://sys.b', code: i < 9 ? 'A1' : 'B1' }] },
          onsetDateTime: '2022-01-01',
        },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        resource: {
          resourceType: 'Procedure',
          id: `pr${i}`,
          subject: { reference: `Patient/p${i}` },
          code: { coding: [{ system: 'http://sys.p', code: 'P1' }] },
          performedDateTime: '2022-01-01',
        },
      })),
    ],
  };
  const rFhirDom = runFhirToOmopBridge(await loadOmopFiles([makeFile('fhir.json', JSON.stringify(fhirDomain))]), { minCellCount: 5 });
  assert.ok(!rFhirDom.unmappedCsv.includes(',9'), `Condition unmapped frequency 9 must be suppressed within Condition domain: ${rFhirDom.unmappedCsv}`);
  assert.ok(rFhirDom.unmappedCsv.includes('Procedure,http://sys.p,P1,,5'), 'Procedure unmapped frequency 5 stays visible independently');

  const fhirLoss = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      ...Array.from({ length: 100 }, (_, i) => ({ resource: { resourceType: 'Patient', id: `p${i}`, gender: 'female', birthDate: '1980' } })),
      ...Array.from({ length: 100 }, (_, i) => ({ resource: { resourceType: 'Encounter', id: `e${i}`, subject: { reference: `Patient/p${i}` }, period: { start: '2022-01-01' } } })),
      ...Array.from({ length: 100 }, (_, i) => ({
        resource: i < 3
          ? { resourceType: 'Observation', id: `o${i}`, subject: { reference: `Patient/p${i}` }, code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] }, component: [{ code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] } }] }
          : { resourceType: 'Observation', id: `o${i}`, subject: { reference: `Patient/p${i}` }, code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }] }, valueQuantity: { value: 100, unit: 'mg/dL' } },
      })),
    ],
  };
  const rFhirLoss = runFhirToOmopBridge(await loadOmopFiles([makeFile('fhir.json', JSON.stringify(fhirLoss))]), { minCellCount: 5 });
  const obsRow = rFhirLoss.rows.find(r => r[0] === 'Observation');
  assert.equal(obsRow[2], '[suppressed]', 'Observation row loss (100 -> 97) must suppress inputCount');
  assert.equal(obsRow[3], '[suppressed]', 'Observation row loss (100 -> 97) must suppress outputRows');
  assert.equal(rFhirLoss.stats['OMOP Rows Emitted'], '[suppressed]');

  // 3. Diagnostics joint age-by-year complementary suppression without intermediate subtotals (Astra #6)
  const diagJointCsv = [
    'cohort_id,age_group,gender,calendar_year,cohort_count,person_years,incidence_rate',
    '1,All,All,,100,1000,100.0',
    '1,18-49,All,2020,60,600,100.0',
    '1,50+,All,2020,20,200,100.0',
    '1,18-49,All,2021,19,190,100.0',
    '1,50+,All,2021,1,10,100.0',
  ].join('\n');
  const diagJointRes = runCohortDiagnostics(await loadOmopFiles([makeFile('incidence_rate.csv', diagJointCsv)]), { minCellCount: 5 });
  const row19 = diagJointRes.rows.find(r => r[2].includes('18-49') && r[2].includes('(2021)'));
  const row1 = diagJointRes.rows.find(r => r[2].includes('50+') && r[2].includes('(2021)'));
  assert.equal(row19[3], '[suppressed]', 'Joint age×year cell 19 must be complementarily suppressed alongside cell 1');
  assert.equal(row1[3], '[suppressed]');

  // 4. ETL Designer camelCase/PascalCase patient key columns (Astra #7)
  for (const keyCol of ['MedicalRecordNumber', 'VisitOccurrenceId', 'personSourceValue']) {
    const rawRes = runEtlDesigner(await loadOmopFiles([makeFile('location.csv', `${keyCol},city\n1,Boston\n2,\n`)]), { minCellCount: 5 });
    assert.equal(rawRes.stats['Total Source Rows'], '[suppressed]', `Raw location keyed by ${keyCol} must be suppressed`);
    assert.equal(rawRes.rows.find(r => r[1] === 'city')[3], '[suppressed]');

    const scanCsv = `table_name,column_name,inferred_type,rows_total,missing_pct\nlocation,${keyCol},integer,2,0.0\nlocation,city,string,2,50.0\n`;
    const profRes = runEtlDesigner(await loadOmopFiles([makeFile('scan.csv', scanCsv)]), { minCellCount: 5 });
    assert.equal(profRes.stats['Total Source Rows'], '[suppressed]', `Imported profile location keyed by ${keyCol} must be suppressed`);
    assert.equal(profRes.rows.find(r => r[1] === 'city')[3], '[suppressed]');
  }

  // 5. Vocab Audit 65-file ZIP passes real automation registration (Astra #8)
  const conceptCsv = 'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code,invalid_reason\n1,Old,Condition,SNOMED,,C1,D\n2,New,Condition,SNOMED,S,C2,\n';
  const relCsv = 'concept_id_1,concept_id_2,relationship_id,invalid_reason\n1,2,Maps to,\n';
  const zipEntries = { 'concept.csv': strToU8(conceptCsv), 'concept_relationship.csv': strToU8(relCsv) };
  for (let i = 1; i <= 65; i += 1) {
    zipEntries[`sets/set_${i}.json`] = strToU8(JSON.stringify({ items: [{ concept: { CONCEPT_ID: 1, CONCEPT_NAME: 'Old' } }] }));
  }
  const zipBytes = zipSync(zipEntries);
  const zipFile = new File([zipBytes], 'many_sets.zip', { type: 'application/zip' });
  const vRes = runVocabAudit(await loadOmopFiles([zipFile]), { minCellCount: 0 });
  const upArts = vRes.artifacts.filter(a => a.name.startsWith('upgraded_') && a.name.endsWith('.json'));
  assert.equal(upArts.length, 65);
  const contract = JSON.parse(fs.readFileSync(new URL('../../../apps/omop-vocab-audit/automation.json', import.meta.url), 'utf8'));
  const mockDoc = { baseURI: 'http://localhost/', createElement: () => ({ dataset: {} }), getElementById: () => null, body: { append() {} } };
  const mockTarget = {};
  let done;
  const doneP = new Promise(resolve => { done = resolve; });
  const api = registerAppAutomation({
    contract: { ...contract, appVersion: '0.1.20261223' },
    app: 'omop-vocab-audit',
    document: mockDoc,
    target: mockTarget,
    operations: {
      analyze: async () => {
        const artifacts = [
          { role: 'table', file: new File([vRes.csv], 'out.csv', { type: 'text/csv' }) },
          { role: 'summary', file: new File(['{}'], 'summary.json', { type: 'application/json' }) },
          ...upArts.map(a => ({ role: 'upgradedJson', file: new File([a.content], `run_${a.name}`, { type: 'application/json' }) })),
        ];
        setTimeout(done, 25);
        return { artifacts, provenance: { app: 'omop-vocab-audit' } };
      },
    },
  });
  await mockTarget.neurodeskAutomation.adopt('dataset', [zipFile]);
  const started = await api.dispatch('start', { operation: 'analyze', parameters: {} });
  await doneP;
  let snap = await api.dispatch('snapshot', { runId: started.runId });
  for (let i = 0; i < 30 && snap.state === 'running'; i += 1) {
    await new Promise(r => setTimeout(r, 15));
    snap = await api.dispatch('snapshot', { runId: started.runId });
  }
  assert.equal(snap.state, 'succeeded', `65-file ZIP automation must succeed: ${JSON.stringify(snap.error)}`);
  assert.ok(snap.report?.artifacts?.['upgradedJson-65']);
});

test('round-4 regressions: note-deid See/Chest/Blood Pressure, survival landmark-day gap, lab unit ordering, FHIR >500 partition, diagnostics peer margins, oncology 1L-2L complement, ETL aliases', async () => {
  // 1. Note De-ID: "See"/"Blood"/"Course" surnames & spaced-comma redacted while clinical headings/phrases & honorific non-names are preserved
  assert.equal(scrubClinicalNoteText('Patient: See, Wei').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya See').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Blood, Wei').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya Blood').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya Pain').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Wei Pain').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('John A Pain').scrubbed, '[REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya Anne Pain').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya Scale').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Priya Smith Scale: 4').scrubbed, 'Patient: [REDACTED_NAME] Scale: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Smith Blood Pressure: 120/80').scrubbed, 'Patient: [REDACTED_NAME] Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Sharma , Priya').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Course, Mary').scrubbed, 'Patient: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Dr. Smith Chest X-ray').scrubbed, '[REDACTED_NAME] Chest X-ray');
  assert.equal(scrubClinicalNoteText('Patient: Blood Pressure: 120/80').scrubbed, 'Patient: Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Pain Score: 4').scrubbed, 'Patient: Pain Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Pain Scale: 4').scrubbed, 'Patient: Pain Scale: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Smith Pain Score: 4').scrubbed, 'Patient: [REDACTED_NAME] Pain Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya A. Pain Score: 4').scrubbed, 'Patient: [REDACTED_NAME] Pain Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Pain Score: 4').scrubbed, 'Patient: [REDACTED_NAME] Pain Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Pain Scale: 4').scrubbed, 'Patient: [REDACTED_NAME] Pain Scale: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Blood Pressure: 120/80').scrubbed, 'Patient: [REDACTED_NAME] Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Wei Blood Pressure 120/80').scrubbed, 'Patient: [REDACTED_NAME] Blood Pressure 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Priya Heart Rate: 80').scrubbed, 'Patient: [REDACTED_NAME] Heart Rate: 80');
  assert.equal(scrubClinicalNoteText('Name: Priya Pain Level: 3').scrubbed, 'Name: [REDACTED_NAME] Pain Level: 3');
  assert.equal(scrubClinicalNoteText('Dr. Smith Scale: 4').scrubbed, '[REDACTED_NAME] Scale: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya Smith Pain 4/10').scrubbed, 'Patient: [REDACTED_NAME] Pain 4/10');
  assert.equal(scrubClinicalNoteText('Patient: Priya Assessment: stable').scrubbed, 'Patient: [REDACTED_NAME] Assessment: stable');
  assert.equal(scrubClinicalNoteText('Patient: Priya Score: 4').scrubbed, 'Patient: [REDACTED_NAME] Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Priya DOB: 1980-01-01').scrubbed, 'Patient: [REDACTED_NAME] DOB: [REDACTED_DATE]');
  assert.equal(scrubClinicalNoteText('Patient: High Blood Pressure: 120/80').scrubbed, 'Patient: High Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Baseline Pain Score: 4').scrubbed, 'Patient: Baseline Pain Score: 4');
  assert.equal(scrubClinicalNoteText('John A. Pain Score: 4').scrubbed, '[REDACTED_NAME] Pain Score: 4');
  assert.equal(scrubClinicalNoteText('John Pain Score: 4').scrubbed, '[REDACTED_NAME] Pain Score: 4');
  assert.equal(scrubClinicalNoteText('John A. Blood Pressure: 120/80').scrubbed, '[REDACTED_NAME] Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Priya Blood 36-year-old female').scrubbed, 'Patient: [REDACTED_NAME] 36-year-old female');
  assert.equal(scrubClinicalNoteText('Name: Wei Pain 42M').scrubbed, 'Name: [REDACTED_NAME] 42M');
  assert.equal(scrubClinicalNoteText('Patient: Wei Pain 45F').scrubbed, 'Patient: [REDACTED_NAME] 45F');
  assert.equal(scrubClinicalNoteText('Patient: Priya Pain 34 y/o').scrubbed, 'Patient: [REDACTED_NAME] 34 y/o');
  assert.equal(scrubClinicalNoteText('Name: John Heart 52M').scrubbed, 'Name: [REDACTED_NAME] 52M');
  assert.equal(scrubClinicalNoteText('Patient: Mary Stage 61 F').scrubbed, 'Patient: [REDACTED_NAME] 61 F');
  assert.equal(scrubClinicalNoteText('John Pain 45M').scrubbed, '[REDACTED_NAME] 45M');
  assert.equal(scrubClinicalNoteText('Patient: Priya Anne Pain 42M').scrubbed, 'Patient: [REDACTED_NAME] 42M');
  assert.equal(scrubClinicalNoteText('Patient: Wells Score: 4').scrubbed, 'Patient: Wells Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Apgar Score: 9').scrubbed, 'Patient: Apgar Score: 9');
  assert.equal(scrubClinicalNoteText('Patient: Abdominal Pain Score: 4').scrubbed, 'Patient: Abdominal Pain Score: 4');
  assert.equal(scrubClinicalNoteText('Patient: Morning Blood Pressure: 120/80').scrubbed, 'Patient: Morning Blood Pressure: 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Priya BP 120/80').scrubbed, 'Patient: [REDACTED_NAME] BP 120/80');
  assert.equal(scrubClinicalNoteText('Patient: Priya HR 80').scrubbed, 'Patient: [REDACTED_NAME] HR 80');
  assert.equal(scrubClinicalNoteText('Patient: Priya SPO2 98%').scrubbed, 'Patient: [REDACTED_NAME] SPO2 98%');
  assert.equal(scrubClinicalNoteText('Patient: Priya SpO2 98%').scrubbed, 'Patient: [REDACTED_NAME] SpO2 98%');
  assert.equal(scrubClinicalNoteText('Patient: Priya Spo2 98%').scrubbed, 'Patient: [REDACTED_NAME] Spo2 98%');
  assert.equal(scrubClinicalNoteText('Name: Charles A. Bonnet 52M').scrubbed, 'Name: [REDACTED_NAME] 52M');
  assert.equal(scrubClinicalNoteText('Charles A. Bonnet 52M was seen').scrubbed, '[REDACTED_NAME] 52M was seen');
  assert.equal(scrubClinicalNoteText('Charles A Bonnet 52M was seen').scrubbed, '[REDACTED_NAME] 52M was seen');
  assert.equal(scrubClinicalNoteText('Frank A Blood 52M was seen').scrubbed, '[REDACTED_NAME] 52M was seen');
  assert.equal(scrubClinicalNoteText('Frank Blood, 52M was seen').scrubbed, '[REDACTED_NAME], 52M was seen');
  assert.equal(scrubClinicalNoteText('Marie Tooth was discharged.').scrubbed, '[REDACTED_NAME] was discharged.');
  assert.equal(scrubClinicalNoteText('Patient: Charcot Marie Tooth').scrubbed, 'Patient: Charcot Marie Tooth');
  assert.equal(scrubClinicalNoteText('Name: Frank Blood 52M').scrubbed, 'Name: [REDACTED_NAME] 52M');
  assert.equal(scrubClinicalNoteText('Patient Name: Frank Blood 36-year-old male').scrubbed, 'Patient Name: [REDACTED_NAME] 36-year-old male');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood 45M').scrubbed, 'Patient: [REDACTED_NAME] 45M');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood in stool').scrubbed, 'Patient: Frank Blood in stool');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood seen in stool').scrubbed, 'Patient: Frank Blood seen in stool');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood in wound.').scrubbed, 'Patient: Frank Blood in wound.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood on rectal exam.').scrubbed, 'Patient: Frank Blood on rectal exam.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood seen in the exam room today.').scrubbed, 'Patient: [REDACTED_NAME] seen in the exam room today.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood seen in wound clinic.').scrubbed, 'Patient: [REDACTED_NAME] seen in wound clinic.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood seen in clinic today.').scrubbed, 'Patient: [REDACTED_NAME] seen in clinic today.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood seen at home.').scrubbed, 'Patient: [REDACTED_NAME] seen at home.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood on dialysis.').scrubbed, 'Patient: [REDACTED_NAME] on dialysis.');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood on aspirin').scrubbed, 'Patient: [REDACTED_NAME] on aspirin');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood from Sydney, 52M').scrubbed, 'Patient: [REDACTED_NAME] from Sydney, 52M');
  assert.equal(scrubClinicalNoteText('Patient: Frank Blood absent from appointment').scrubbed, 'Patient: [REDACTED_NAME] absent from appointment');
  assert.equal(scrubClinicalNoteText('Patient Name: Mallory Weiss 42F').scrubbed, 'Patient Name: [REDACTED_NAME] 42F');
  assert.equal(scrubClinicalNoteText('Provider: Salter Harris III, MD').scrubbed, 'Provider: [REDACTED_NAME] III, MD');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III MD').scrubbed, 'Patient: [REDACTED_NAME] III MD');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III, M.D.').scrubbed, 'Patient: [REDACTED_NAME] III, M.D.');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III, MD/PhD').scrubbed, 'Patient: [REDACTED_NAME] III, MD/PhD');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III, PA-C').scrubbed, 'Patient: [REDACTED_NAME] III, PA-C');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III, RN-BC').scrubbed, 'Patient: [REDACTED_NAME] III, RN-BC');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III, MD/MPH').scrubbed, 'Patient: [REDACTED_NAME] III, MD/MPH');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III MBBS').scrubbed, 'Patient: [REDACTED_NAME] III MBBS');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris III 52M').scrubbed, 'Patient: [REDACTED_NAME] III 52M');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris II').scrubbed, 'Patient: Salter Harris II');
  assert.equal(scrubClinicalNoteText('Name: Salter, Harris').scrubbed, 'Name: [REDACTED_NAME]');
  assert.equal(scrubClinicalNoteText('Patient: Salter Harris Fracture').scrubbed, 'Patient: Salter Harris Fracture');
  assert.equal(scrubClinicalNoteText('Patient: Hill Sachs Lesion').scrubbed, 'Patient: Hill Sachs Lesion');
  assert.equal(scrubClinicalNoteText('Patient: Rose Bengal test').scrubbed, 'Patient: Rose Bengal test');
  assert.equal(scrubClinicalNoteText('Patient: Henoch Schonlein purpura').scrubbed, 'Patient: Henoch Schonlein purpura');
  assert.equal(scrubClinicalNoteText('Patient: Child Pugh B').scrubbed, 'Patient: Child Pugh B');
  assert.equal(scrubClinicalNoteText('Patient: Baseline Pain 4').scrubbed, 'Patient: Baseline Pain 4');
  assert.equal(scrubClinicalNoteText('Patient: Current Pain 3').scrubbed, 'Patient: Current Pain 3');
  assert.equal(scrubClinicalNoteText('Patient: Child Pugh: B').scrubbed, 'Patient: Child Pugh: B');
  assert.equal(scrubClinicalNoteText('Patient: Glasgow Coma Scale: 15').scrubbed, 'Patient: Glasgow Coma Scale: 15');
  assert.equal(scrubClinicalNoteText('Provider: Emergency Department').scrubbed, 'Provider: Emergency Department');
  assert.equal(scrubClinicalNoteText('Mr. The').scrubbed, 'Mr. The');
  assert.equal(scrubClinicalNoteText('Seen by Dr.\nPatient tolerated well.').scrubbed, 'Seen by Dr.\nPatient tolerated well.');

  // 2. Survival: N=20 with 5xd10, 4xd50, 1xd91, 5xd200 -> Day 91 landmark at-risk must be suppressed (10 - 9 = 1)
  const addDays = d => new Date(Date.parse('2020-01-01T00:00:00Z') + d * 86_400_000).toISOString().slice(0, 10);
  const pRows = ['person_id,gender_concept_id,year_of_birth'];
  const oRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const eRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const cRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let cid = 1;
  for (let i = 1; i <= 40; i += 1) {
    pRows.push(`${i},${i <= 20 ? 8532 : 8507},1965`);
    oRows.push(`${i},${i},2018-01-01,2023-12-31`);
    eRows.push(`${i},${i},${i <= 20 ? 1118084 : 1124300},2020-01-01,2020-06-01`);
  }
  const tEvDays = [10, 10, 10, 10, 10, 50, 50, 50, 50, 91, 200, 200, 200, 200, 200];
  tEvDays.forEach((day, idx) => cRows.push(`${cid++},${idx + 1},192671,${addDays(day)}`));
  for (let i = 0; i < 5; i += 1) cRows.push(`${cid++},${21 + i},192671,${addDays(30)}`);
  const survBundle = await loadOmopFiles([
    makeFile('PERSON.csv', pRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', oRows.join('\n')),
    makeFile('DRUG_ERA.csv', eRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', cRows.join('\n')),
  ]);
  const survRes = runSurvivalAnalysis(survBundle, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', adjustCovariates: false, minCellCount: 5 });
  const d91 = survRes.details.table.rows.find(r => r[0] === 91);
  assert.equal(d91[1], '[suppressed]', 'Day 91 at-risk must be suppressed when 1 event occurs on Day 91 itself');

  // 3. Lab Harmonizer: hidden units must be ordered lexicographically, NOT by frequency (so count order never leaks)
  const makeLabPair = async (gMg, gMmol) => {
    const mRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_source_value'];
    let id = 1;
    for (let i = 0; i < gMg; i += 1) mRows.push(`${id++},${id},3004501,2022-01-01,100,mg/dL`);
    for (let i = 0; i < gMmol; i += 1) mRows.push(`${id++},${id},3004501,2022-01-01,5.5,mmol/L`);
    const b = await loadOmopFiles([
      makeFile('measurement.csv', mRows.join('\n')),
      makeFile('concept.csv', 'concept_id,concept_name\n3004501,Glucose [Mass/volume] in Serum or Plasma\n'),
    ]);
    return runLabHarmonizer(b, { targetUnitSystem: 'si', minCellCount: 5 }).rows[0][6];
  };
  const uOrderHigh = await makeLabPair(5, 1);
  const uOrderLow = await makeLabPair(1, 5);
  assert.equal(uOrderHigh, uOrderLow, 'Suppressed unit ordering must be invariant to unit frequency');
  assert.equal(uOrderLow, 'mg/dL ([suppressed]); mmol/L ([suppressed])');

  // 4. FHIR Bridge: partition full unmappedList BEFORE truncating to 500 so 500x5 + 1 singleton hides a visible companion
  const fhirEntries = [];
  for (let codeIdx = 0; codeIdx < 500; codeIdx += 1) {
    for (let k = 0; k < 5; k += 1) {
      fhirEntries.push({
        resource: {
          resourceType: 'Condition',
          id: `c_${codeIdx}_${k}`,
          subject: { reference: `Patient/p${k}` },
          code: { coding: [{ system: 'http://sys.test', code: `C${String(codeIdx).padStart(3, '0')}` }] },
          onsetDateTime: '2022-01-01',
        },
      });
    }
  }
  fhirEntries.push({
    resource: {
      resourceType: 'Condition',
      id: 'c_singleton',
      subject: { reference: 'Patient/p0' },
      code: { coding: [{ system: 'http://sys.test', code: 'C_RARE' }] },
      onsetDateTime: '2022-01-01',
    },
  });
  const fhir501Res = runFhirToOmopBridge(await loadOmopFiles([makeFile('fhir.json', JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: fhirEntries }))]), { minCellCount: 5 });
  const unmappedLines = fhir501Res.unmappedCsv.trim().split('\n').slice(1);
  assert.equal(unmappedLines.length, 500);
  assert.ok(!unmappedLines[0].endsWith(',[suppressed]'), 'Suppressed entry must NOT appear at row 0 before visible frequency-5 rows');
  assert.ok(unmappedLines[499].endsWith(',[suppressed]'), 'Suppressed companion must be placed after visible rows (independent of frequency ordering)');

  // 5. Diagnostics: peer complete margins without an overall parent (Age [40, 60] + Gender [99, 1]) must absorb 99
  const diagPeerCsv = [
    'cohort_id,age_group,gender,calendar_year,cohort_count,person_years,incidence_rate',
    '1,18-49,All,,40,400,100.0',
    '1,50+,All,,60,600,100.0',
    '1,All,Male,,99,990,100.0',
    '1,All,Female,,1,10,100.0',
  ].join('\n');
  const diagPeerRes = runCohortDiagnostics(await loadOmopFiles([makeFile('incidence_rate.csv', diagPeerCsv)]), { minCellCount: 5 });
  const maleRow = diagPeerRes.rows.find(r => r[2].includes('Male'));
  const femaleRow = diagPeerRes.rows.find(r => r[2].includes('Female'));
  assert.equal(maleRow[3], '[suppressed]', 'Male=99 must be complementarily suppressed when peer Age margin exposes total 100');
  assert.equal(femaleRow[3], '[suppressed]');

  // 6. Oncology: derived 1L=10 with 9 advancing to 2L (1 non-progressor) must withhold Line Distribution / totals
  const oncEra = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  let oeid = 1;
  for (let i = 1; i <= 10; i += 1) {
    oncEra.push(`${oeid++},${i},100,2020-01-01,2020-02-01`);
    if (i <= 9) oncEra.push(`${oeid++},${i},200,2020-07-01,2020-08-01`);
  }
  const oncCompRes = runOncologyEpisodes(await loadOmopFiles([
    makeFile('drug_era.csv', oncEra.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n100,RegA\n200,RegB\n'),
  ]), { minCellCount: 5 });
  assert.equal(oncCompRes.stats['Line Distribution'], '[suppressed]', '1L=10 and 2L=9 must not publish both (10 - 9 = 1 non-progressor)');
  assert.equal(oncCompRes.stats['Regimen Episodes (32531)'], '[suppressed]');
  assert.ok(oncCompRes.rows.every(r => r[2] === '[suppressed]'), '1L=10, 2L=9 regimen rows must also be suppressed in CSV/table');
  assert.equal(oncCompRes.plot, null, '1L=10, 2L=9 chart must not publish both counts either');

  // 6b. Oncology tail complement: 30 1L regimens of 5 patients (150) + 149 advancing to one 2L regimen in tail (Other regimens=149)
  const tailEra = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const tailConc = ['concept_id,concept_name'];
  let teid = 1;
  let tpid = 1;
  for (let r = 0; r < 30; r += 1) {
    const cid1 = 1000 + r;
    tailConc.push(`${cid1},Reg1L_${r}`);
    for (let k = 0; k < 5; k += 1) {
      const p = tpid++;
      tailEra.push(`${teid++},${p},${cid1},2020-01-01,2020-02-01`);
      if (p <= 149) tailEra.push(`${teid++},${p},2000,2020-07-01,2020-08-01`);
    }
  }
  tailConc.push('2000,Reg2L_Tail');
  const oncTailRes = runOncologyEpisodes(await loadOmopFiles([
    makeFile('drug_era.csv', tailEra.join('\n')),
    makeFile('concept.csv', tailConc.join('\n')),
  ]), { minCellCount: 5 });
  const tailRow = oncTailRes.rows.find(r => r[1] === 'Other regimens');
  assert.equal(tailRow?.[2], '[suppressed]', 'Other regimens tail row (149) must be suppressed when 1L=150 vs 2L=149 leaves 1 non-progressor');
  assert.ok(oncTailRes.rows.some(r => r[0] === '1L' && r[2] === '[suppressed]'), 'Complementary 1L companion row must also be suppressed');

  // 7. ETL Designer: PatientNumber, MemberNumber, PatientIdentifier aliases in location tables
  for (const keyCol of ['PatientNumber', 'MemberNumber', 'PatientIdentifier']) {
    const etlRes = runEtlDesigner(await loadOmopFiles([makeFile('location.csv', `${keyCol},city\n1,Boston\n2,\n`)]), { minCellCount: 5 });
    assert.equal(etlRes.stats['Total Source Rows'], '[suppressed]', `location keyed by ${keyCol} must be suppressed`);
    assert.equal(etlRes.rows.find(r => r[1] === 'city')[3], '[suppressed]');
  }
});
