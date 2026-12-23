import test from 'node:test';
import assert from 'node:assert/strict';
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
import { getCanvasHitRegions } from '@neurodesk/genomics-core/plots';
import { unzipSync } from 'fflate';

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
          ['C2', 'Hemoglobin Serum Extra Words', 20, 'Measurement'],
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
  assert.equal(cmRes.stats.Unmapped, '[suppressed]', 'Unmapped=10 must be absorbed when hidden sum < k + supCount - 1');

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
