import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { executeOmopSql, renderOhdsiSql, runSqlStudio } from '../src/sql-studio.js';
import { collectFhirResources, runFhirToOmopBridge } from '../src/fhir-bridge.js';
import { computePhenotypeMetrics, runPhenotypeEvaluation, wilsonScoreCi } from '../src/phenotype-eval.js';
import { deriveRegimenEpisodes, runOncologyEpisodes } from '../src/oncology.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

test('OMOP SQL studio executes read-only joins/aggregates, renders SqlRender params, blocks DDL/DML and suppresses small counts', async () => {
  const rendered = renderOhdsiSql('SELECT * FROM @cdmDatabaseSchema.person WHERE person_id = @targetConceptId', {
    cdmSchema: 'my_cdm; DROP TABLE person',
    targetConceptId: '42; DROP',
  });
  assert.ok(rendered.renderedForExport.includes('my_cdmDROPTABLEperson.person'));
  assert.ok(!rendered.renderedForExport.includes(';'));
  assert.ok(rendered.localSql.includes('FROM person WHERE person_id = 42'));

  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  for (let i = 1; i <= 10; i += 1) condRows.push(`${i},${i},80180,2020-01-01`);
  for (let i = 11; i <= 13; i += 1) condRows.push(`${i},${i},192671,2020-02-01`); // 3 rows (<5 -> suppressed!)
  const bundle = await loadOmopFiles([
    makeFile('condition_occurrence.csv', condRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n80180,Osteoarthritis\n192671,GI Hemorrhage\n'),
  ]);

  // Write/DDL queries must be rejected
  assert.throws(() => executeOmopSql(bundle.tables, 'DROP TABLE condition_occurrence'), /read-only/i);
  assert.throws(() => executeOmopSql(bundle.tables, 'DELETE FROM condition_occurrence'), /read-only/i);
  assert.throws(() => executeOmopSql(bundle.tables, 'SELECT * FROM concept; DROP TABLE concept'), /single read-only/i);

  const res = runSqlStudio(bundle, { templateId: 'top_conditions', minCellCount: 5 });
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0][1], 'Osteoarthritis');
  assert.equal(res.rows[0][2], 10);
  assert.equal(res.rows[1][1], 'GI Hemorrhage');
  assert.equal(res.rows[1][2], '[suppressed]', 'Grouped COUNT below minCellCount must be masked');
  assert.equal(res.details.suppressedRows, 1);

  // Custom WHERE + HAVING query
  const custom = runSqlStudio(bundle, {
    templateId: 'custom',
    customSql: 'SELECT condition_concept_id, COUNT(*) AS n FROM @cdmDatabaseSchema.condition_occurrence WHERE condition_concept_id IN (80180, 192671) GROUP BY condition_concept_id HAVING n >= 5',
    minCellCount: 0,
  });
  assert.equal(custom.rows.length, 1);
  assert.equal(custom.rows[0][0], '80180');
  assert.equal(custom.rows[0][1], 10);
});

test('FHIR R4 bridge converts Bundle & NDJSON resources (with Medication refs and BP components) into OMOP CDM v5.4 ZIP', async () => {
  const fhirNdjson = [
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Patient',
      id: `pat-${i + 1}`,
      gender: i % 2 === 0 ? 'female' : 'male',
      birthDate: `197${i}-05-12`,
      deceasedDateTime: i === 0 ? '2022-06-01T12:00:00Z' : undefined,
      extension: [
        { url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-race', extension: [{ url: 'ombCategory', valueCoding: { code: '2106-3', display: 'White' } }] },
        { url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-ethnicity', extension: [{ url: 'ombCategory', valueCoding: { code: '2186-5', display: 'Not Hispanic or Latino' } }] },
      ],
    })),
    JSON.stringify({
      resourceType: 'Medication',
      id: 'med-1',
      code: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '140587', display: 'celecoxib' }] },
    }),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Encounter',
      id: `enc-${i + 1}`,
      class: { code: 'IMP', display: 'inpatient' },
      subject: { reference: `Patient/pat-${i + 1}` },
      period: { start: '2021-01-10T08:00:00Z', end: '2021-01-14T16:00:00Z' },
    })),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'MedicationRequest',
      id: `mr-${i + 1}`,
      subject: { reference: `Patient/pat-${i + 1}` },
      encounter: { reference: `Encounter/enc-${i + 1}` },
      authoredOn: '2021-01-11T09:00:00Z',
      medicationReference: { reference: 'Medication/med-1' },
      dispenseRequest: { expectedSupplyDuration: { value: 30 } },
    })),
    ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
      resourceType: 'Observation',
      id: `obs-${i + 1}`,
      subject: { reference: `Patient/pat-${i + 1}` },
      encounter: { reference: `Encounter/enc-${i + 1}` },
      effectiveDateTime: '2021-01-11T10:00:00Z',
      code: { coding: [{ system: 'http://loinc.org', code: '85354-9', display: 'BP Panel' }] },
      component: [
        { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: { value: 122 + i, code: 'mm[Hg]' } },
        { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueQuantity: { value: 78 + i, code: 'mm[Hg]' } },
      ],
    })),
  ].join('\n');

  const bundle = await loadOmopFiles([makeFile('fhir_demo.ndjson', fhirNdjson)]);
  assert.equal(collectFhirResources(bundle.jsonArtifacts).length, 25);
  const res = runFhirToOmopBridge(bundle, { minCellCount: 5 });
  assert.equal(res.details.persons, '6');
  assert.ok(res.omopZipBytes instanceof Uint8Array);

  // Verify the exported OMOP CDM v5.4 ZIP round-trips cleanly through loadOmopFiles
  const entries = unzipSync(res.omopZipBytes);
  assert.ok(entries['omop_v5.4/person.csv']);
  assert.ok(entries['omop_v5.4/death.csv']);
  assert.ok(entries['omop_v5.4/measurement.csv']);
  const measCsv = new TextDecoder().decode(entries['omop_v5.4/measurement.csv']);
  // 6 BP panels * 2 components = 12 measurement rows with LOINC 3004249/3012888 and UCUM 8876
  assert.equal(measCsv.trimEnd().split('\n').length, 13);
  assert.ok(measCsv.includes('3004249') && measCsv.includes('3012888') && measCsv.includes('8876'));
  const omopRoundTrip = await loadOmopFiles([
    { name: 'omop_from_fhir_v5.4.zip', arrayBuffer: async () => res.omopZipBytes.buffer.slice(res.omopZipBytes.byteOffset, res.omopZipBytes.byteOffset + res.omopZipBytes.byteLength) },
  ]);
  assert.equal(omopRoundTrip.cdmVersion, 'v5.4');
  assert.equal(omopRoundTrip.tables.person.rows.length, 6);
  assert.equal(omopRoundTrip.tables.visit_occurrence.rows.length, 6);
  assert.equal(omopRoundTrip.tables.drug_exposure.rows.length, 6);
  assert.equal(omopRoundTrip.tables.death.rows.length, 1);
});

test('phenotype evaluator computes exact Wilson CIs, kappa, MCC, Rogan-Gladen prevalence and strict 2x2 suppression', async () => {
  // Exact closed-form check: TP=80, FP=20, FN=10, TN=90 (N=200)
  // Se = 80/90 = 0.888889, Sp = 90/110 = 0.818182, PPV = 80/100 = 0.80, NPV = 90/100 = 0.90
  // p_app = 100/200 = 0.50, Rogan-Gladen = (0.50 + 90/110 - 1) / (80/90 + 90/110 - 1) = (35/110) / (700/990) = 0.45 exactly!
  const m = computePhenotypeMetrics(80, 20, 10, 90);
  assert.ok(Math.abs(m.sens.p - 80 / 90) < 1e-9);
  assert.ok(Math.abs(m.spec.p - 90 / 110) < 1e-9);
  assert.ok(Math.abs(m.ppv.p - 0.8) < 1e-9);
  assert.ok(Math.abs(m.npv.p - 0.9) < 1e-9);
  assert.ok(Math.abs(m.roganGladen - 0.45) < 1e-9, `Expected exact Rogan-Gladen 0.45, got ${m.roganGladen}`);
  assert.ok(Math.abs(m.kappa - 0.7) < 1e-9);
  const w = wilsonScoreCi(80, 100);
  assert.ok(w.lower > 0.71 && w.lower < 0.72 && w.upper > 0.86 && w.upper < 0.87);

  // Full OMOP bundle where FP = 2 (<5): strict 2x2 suppression must mask ALL 4 cells and derived metrics!
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let cid = 1;
  for (let i = 1; i <= 40; i += 1) {
    personRows.push(`${i},8532,1970`);
    if (i <= 10) {
      condRows.push(`${cid++},${i},80180,2020-01-01`);
      condRows.push(`${cid++},${i},192671,2020-01-05`); // TP (10)
    } else if (i <= 12) {
      condRows.push(`${cid++},${i},80180,2020-01-01`); // FP (2 < 5!)
    } else if (i <= 20) {
      condRows.push(`${cid++},${i},192671,2020-01-05`); // FN (8)
    }
    // 21..40: TN (20)
  }
  const bundle = await loadOmopFiles([
    makeFile('person.csv', personRows.join('\n')),
    makeFile('condition_occurrence.csv', condRows.join('\n')),
  ]);
  const supRes = runPhenotypeEvaluation(bundle, {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '80180',
    referenceDomain: 'condition_occurrence',
    referenceConceptIds: '192671',
    minCellCount: 5,
  });
  assert.equal(supRes.details.tp, '[suppressed]');
  assert.equal(supRes.details.fp, '[suppressed]');
  assert.equal(supRes.details.fn, '[suppressed]');
  assert.equal(supRes.details.tn, '[suppressed]');
  assert.equal(supRes.details.sensitivity, null);
  assert.equal(supRes.stats.Sensitivity, '[suppressed]');
});

test('oncology episode engine derives combination regimens, cycles, line numbers, TTNT, v5.4 episode CSVs and enforces suppression', async () => {
  // Unit check: Person 1 gets Drug A (day 0) + Drug B (day 5) -> 1L combo (A+B), repeats on day 35 (cycle 2),
  // then switches to Drug C on day 100 -> 2L monotherapy (C), TTNT = 100 days.
  const derived = deriveRegimenEpisodes(new Map([
    ['1', [
      { eventId: 1, conceptId: 100, label: 'DrugA', startDay: 0, endDay: 14, fieldConceptId: 1147094 },
      { eventId: 2, conceptId: 200, label: 'DrugB', startDay: 5, endDay: 14, fieldConceptId: 1147094 },
      { eventId: 3, conceptId: 100, label: 'DrugA', startDay: 35, endDay: 49, fieldConceptId: 1147094 },
      { eventId: 4, conceptId: 200, label: 'DrugB', startDay: 37, endDay: 49, fieldConceptId: 1147094 },
      { eventId: 5, conceptId: 300, label: 'DrugC', startDay: 100, endDay: 130, fieldConceptId: 1147094 },
    ]],
  ]), { regimenWindowDays: 28, gapWindowDays: 90 });

  assert.equal(derived.episodes.length, 2);
  assert.equal(derived.episodes[0].episodeNumber, 1);
  assert.equal(derived.episodes[0].regimenLabel, 'DrugA + DrugB');
  assert.equal(derived.episodes[0].cycles, 2);
  assert.equal(derived.episodes[0].ttntDays, 100);
  assert.equal(derived.episodes[1].episodeNumber, 2);
  assert.equal(derived.episodes[1].regimenLabel, 'DrugC');
  assert.equal(derived.episodeEvents.length, 5);

  // Full OMOP bundle with 8 patients on 1L Regimen A, 6 on 1L Regimen B, and 2 on 1L Regimen C (<5 -> complementary suppression absorbs Regimen B!)
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  for (let i = 1; i <= 16; i += 1) {
    const cid = i <= 8 ? 1118084 : i <= 14 ? 1124300 : 1125315;
    eraRows.push(`${i},${i},${cid},2020-01-01,2020-02-01`);
  }
  const bundle = await loadOmopFiles([
    makeFile('drug_era.csv', eraRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n1118084,celecoxib\n1124300,Diclofenac\n1125315,Acetaminophen\n'),
  ]);
  const onc = runOncologyEpisodes(bundle, { minCellCount: 5 });
  assert.equal(onc.rows[0][1], 'celecoxib');
  assert.equal(onc.rows[0][2], '8');
  assert.equal(onc.rows[1][1], '[suppressed regimen]', 'Complementary suppression must absorb companion regimen and mask label');
  assert.equal(onc.rows[2][1], '[suppressed regimen]');
  assert.equal(onc.stats['Line Distribution'], '1L: 16', 'Complementary suppression across 2 hidden 1L regimens preserves safe line total');
  assert.ok(onc.episodeCsv.startsWith('episode_id,person_id,episode_concept_id,'));
  assert.ok(onc.episodeEventCsv.startsWith('episode_id,event_id,episode_event_field_concept_id'));
  assert.ok(onc.episodeZipBytes instanceof Uint8Array);
});

test('regression (H1, H5, Mediums): FHIR hides OMOP Persons/Rows when Patient suppressed, resolves urn:uuid/partial dates, checks vocab/domain and escapes formulas', async () => {
  // H1 repro: 6 Patients, 50 Encounters, 3 Conditions, threshold 5 -> Condition + Patient suppressed,
  // OMOP Persons & OMOP Rows Emitted MUST also be [suppressed] so 59 - 50 - 6 = 3 cannot be recovered!
  const h1Bundle = {
    resourceType: 'Bundle',
    type: 'transaction',
    entry: [
      ...Array.from({ length: 6 }, (_, i) => ({
        fullUrl: `urn:uuid:pat-${i + 1}`,
        resource: { resourceType: 'Patient', id: `pat-${i + 1}`, gender: 'female', birthDate: '1980' },
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        fullUrl: `urn:uuid:enc-${i + 1}`,
        resource: {
          resourceType: 'Encounter',
          id: `enc-${i + 1}`,
          class: { code: 'AMB' },
          subject: { reference: `urn:uuid:pat-${(i % 6) + 1}` },
          period: { start: '2022-01-10' },
        },
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        fullUrl: `urn:uuid:cond-${i + 1}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-${i + 1}`,
          subject: { reference: `urn:uuid:pat-${i + 1}` },
          encounter: { reference: `urn:uuid:enc-${i + 1}` },
          code: { coding: [{ system: 'http://snomed.info/sct', code: '2345-7', display: '=HYPERLINK("http://evil")' }] },
          onsetDateTime: '2022-01-10',
        },
      })),
      // Add 6 conditions with a formula-like code to verify spreadsheetSafe escaping & includeSourceValues=false
      ...Array.from({ length: 6 }, (_, i) => ({
        fullUrl: `urn:uuid:mr-${i + 1}`,
        resource: {
          resourceType: 'MedicationRequest',
          id: `mr-${i + 1}`,
          subject: { reference: `urn:uuid:pat-${(i % 6) + 1}` },
          medicationReference: { reference: 'urn:uuid:missing-med-secret-uuid' },
          authoredOn: '2022-01-11',
        },
      })),
    ],
  };

  // Include an Athena concept table with LOINC 2345-7 (Measurement) to verify Condition SNOMED 2345-7 does NOT falsely collide!
  const conceptCsv = 'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code\n3004501,Glucose,Measurement,LOINC,S,2345-7\n';
  const bundle = await loadOmopFiles([
    makeFile('tx_bundle.json', JSON.stringify(h1Bundle)),
    makeFile('concept.csv', conceptCsv),
  ]);

  const res = runFhirToOmopBridge(bundle, { includeSourceValues: true, minCellCount: 5 });
  assert.equal(res.details.persons, '[suppressed]', 'H1: OMOP Persons must be suppressed when Patient row is suppressed');
  assert.equal(res.details.totalOmopRows, '[suppressed]', 'H1: OMOP Rows Emitted must be suppressed when Patient row is suppressed');
  assert.ok(!res.unmappedCsv.includes('missing-med-secret-uuid'), 'Unresolved Medication UUID must not leak into unmapped worklist');
  assert.ok(!res.unmappedCsv.includes(',=HYPERLINK('), 'Unmapped CSV must escape spreadsheet formulas');

  // H5: verify urn:uuid references linked to the exact 6 Patients (no orphan person 7), partial birthDate '1980' set year_of_birth=1980,
  // encounter visit_occurrence_id linked on conditions, drug_type_concept_id=32838 for MedicationRequest, and NO cross-vocab collision!
  const unzipped = unzipSync(res.omopZipBytes);
  const personCsv = new TextDecoder().decode(unzipped['omop_v5.4/person.csv']);
  const condCsv = new TextDecoder().decode(unzipped['omop_v5.4/condition_occurrence.csv']);
  const drugCsv = new TextDecoder().decode(unzipped['omop_v5.4/drug_exposure.csv']);
  const personLines = personCsv.trimEnd().split('\n');
  assert.equal(personLines.length, 7, 'H5: urn:uuid Patient references must not create orphan persons');
  assert.ok(personLines[1].includes(',1980,,'), 'H5: partial birthDate "1980" must populate year_of_birth=1980');
  const condLines = condCsv.trimEnd().split('\n');
  assert.ok(!condLines[1].includes(',3004501,'), 'SNOMED Condition code 2345-7 must not match LOINC Measurement 3004501');
  assert.equal(condLines[1].split(',')[11], '1', 'H5: urn:uuid Encounter reference must populate visit_occurrence_id=1');
  assert.equal(drugCsv.trimEnd().split('\n')[1].split(',')[8], '32838', 'MedicationRequest must use drug_type_concept_id 32838');

  // includeSourceValues=false must omit source codes and displays from unmappedCsv
  const noSrc = runFhirToOmopBridge(bundle, { includeSourceValues: false, minCellCount: 0 });
  assert.ok(!noSrc.unmappedCsv.includes('HYPERLINK'), 'includeSourceValues=false must not echo display strings into unmappedCsv');
  assert.ok(!noSrc.unmappedCsv.includes('2345-7'), 'includeSourceValues=false must not echo source codes into unmappedCsv');
});

test('regression (H2, SQL parser): SQL masks all non-key columns in small groups, blocks HAVING probing, supports parens/OFFSET/ORDER BY COUNT(*)/hyphenated tables/quoted keywords', async () => {
  const bundle = await loadOmopFiles([
    makeFile('person.csv', [
      'person_id,gender_concept_id,year_of_birth,birth_datetime',
      '1,8532,1970,1970-01-01T00:00:00',
      '2,8532,1971,1971-01-01T00:00:00',
      '3,8532,1972,1972-01-01T00:00:00',
      '4,8532,1973,1973-01-01T00:00:00',
      '5,8532,1974,1974-01-01T00:00:00',
      '777,8507,1951,1951-03-04T05:06:00',
    ].join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n8532,FEMALE\n8507,Drop attack\n'),
    makeFile('gibleed_5.3_omop-table1.csv', 'metric,value\na,1\nb,2\nc,3\n'),
  ]);

  // H2a: non-key text columns (person_id, MIN(birth_datetime)) in suppressed group MUST be masked!
  const textLeak = runSqlStudio(bundle, {
    templateId: 'custom',
    customSql: 'SELECT gender_concept_id, person_id, MIN(birth_datetime) AS bdt, COUNT(*) AS n FROM person GROUP BY gender_concept_id ORDER BY COUNT(*) DESC',
    minCellCount: 5,
  });
  assert.equal(textLeak.rows.length, 2);
  assert.equal(textLeak.rows[0][0], '8532');
  assert.equal(textLeak.rows[0][3], 5);
  assert.equal(textLeak.rows[1][0], '8507');
  assert.equal(textLeak.rows[1][1], '[suppressed]', 'H2: text person_id in small group must be masked');
  assert.equal(textLeak.rows[1][2], '[suppressed]', 'H2: MIN(birth_datetime) in small group must be masked');
  assert.equal(textLeak.rows[1][3], '[suppressed]');

  // H2b: grouped query WITHOUT COUNT(*) must still suppress small groups!
  const noCount = runSqlStudio(bundle, {
    templateId: 'custom',
    customSql: 'SELECT gender_concept_id, MIN(person_id) AS first_id FROM person GROUP BY gender_concept_id',
    minCellCount: 5,
  });
  const smallRow = noCount.rows.find(r => r[0] === '8507');
  assert.equal(smallRow[1], '[suppressed]', 'H2: grouped query without COUNT(*) must still mask small group');

  // H2c: HAVING n = 1 must NOT return a suppressed small group!
  const havingProbe = runSqlStudio(bundle, {
    templateId: 'custom',
    customSql: 'SELECT gender_concept_id, COUNT(*) AS n FROM person GROUP BY gender_concept_id HAVING n = 1',
    minCellCount: 5,
  });
  assert.equal(havingProbe.rows.length, 0, 'H2: HAVING probing on small groups must be blocked');
  assert.equal(havingProbe.details.havingBlockedSmallGroups, 1);

  // Parenthesized boolean precedence: (a = 1 OR b = 2) AND c = 3
  const parens = executeOmopSql(bundle.tables, 'SELECT person_id FROM person WHERE (gender_concept_id = 8532 OR person_id = 777) AND year_of_birth = 1951');
  assert.deepEqual(parens.rows, [['777']], 'Parenthesized OR inside AND must evaluate accurately');

  // LIMIT ... OFFSET ...
  const paged = executeOmopSql(bundle.tables, 'SELECT person_id FROM person ORDER BY person_id ASC LIMIT 2 OFFSET 2');
  assert.deepEqual(paged.rows, [['3'], ['4']], 'LIMIT OFFSET must skip offset rows');

  // Unknown column & unsupported arithmetic expression must throw instead of silently returning blank
  assert.throws(() => executeOmopSql(bundle.tables, 'SELECT nonexistent_col FROM person'), /Unknown column/i);
  assert.throws(() => executeOmopSql(bundle.tables, 'SELECT gender_concept_id, COUNT(*) + 0 AS n FROM person GROUP BY gender_concept_id'), /Unsupported SELECT expression/i);

  // Hyphenated / dotted CSV handoff table names & string literals containing 'Drop' or ';'
  const hyphenRes = executeOmopSql(bundle.tables, 'SELECT metric, value FROM "gibleed_5.3_omop-table1" LIMIT 2');
  assert.equal(hyphenRes.rows.length, 2);
  const dropLiteral = executeOmopSql(bundle.tables, "SELECT concept_id, concept_name FROM concept WHERE concept_name = 'Drop attack'");
  assert.deepEqual(dropLiteral.rows, [['8507', 'Drop attack']], "Quoted literal 'Drop attack' must not trigger DDL block");
});

test('regression (H3, sweep differencing): phenotype eval excludes indeterminate xSpec/xSens subjects, flags circularity and blocks sweep differencing', async () => {
  // Construct cohort where fp(>=1) = 12 and fp(>=2) = 10 -> difference is 2 (<5)!
  // Reference positive: persons 1..20 (10 have 2 candidate days, 10 have 1 candidate day -> tp(>=1)=20, tp(>=2)=10, diff=10 safe)
  // Reference negative: persons 21..60 (10 have 2 candidate days, 2 have 1 candidate day -> fp(>=1)=12, fp(>=2)=10, diff=2 UNSAFE!)
  const pRows = ['person_id,gender_concept_id,year_of_birth'];
  const cRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let eid = 1;
  for (let i = 1; i <= 60; i += 1) {
    pRows.push(`${i},8532,1975`);
    if (i <= 20) {
      cRows.push(`${eid++},${i},192671,2020-01-01`); // ref positive
      cRows.push(`${eid++},${i},80180,2020-01-02`);
      if (i <= 10) cRows.push(`${eid++},${i},80180,2020-01-10`);
    } else if (i <= 30) {
      cRows.push(`${eid++},${i},80180,2020-01-02`);
      cRows.push(`${eid++},${i},80180,2020-01-10`); // 10 ref-neg with 2 days
    } else if (i <= 32) {
      cRows.push(`${eid++},${i},80180,2020-01-02`); // 2 ref-neg with exactly 1 day -> diff=2!
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('person.csv', pRows.join('\n')),
    makeFile('condition_occurrence.csv', cRows.join('\n')),
  ]);

  const res = runPhenotypeEvaluation(bundle, {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '80180',
    referenceDomain: 'condition_occurrence',
    referenceConceptIds: '192671',
    minOccurrences: 1,
    minCellCount: 5,
  });
  assert.equal(res.details.isCircularReference, false);
  assert.equal(res.details.fp, '12');
  const sweepGe2 = res.details.table.rows.find(r => r[0] === '>= 2');
  assert.equal(sweepGe2[2], '[suppressed]', 'Sweep row >=2 must be suppressed because fp(>=1)-fp(>=2)=2 < 5');

  // H3: xSpec/xSens proxy mode must exclude indeterminate (1..xSpec-1 day) subjects and flag circularity
  const xspec = runPhenotypeEvaluation(bundle, {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '80180',
    referenceConceptIds: '',
    minOccurrences: 1,
    xSpecMinOccurrences: 2,
    minCellCount: 5,
  });
  assert.equal(xspec.details.isCircularReference, true);
  assert.equal(xspec.details.excludedIndeterminate, '12', '12 subjects with exactly 1 day must be excluded as indeterminate per xSens');
  assert.equal(xspec.details.populationN, '48', 'Evaluated N must exclude the 12 indeterminate subjects (60 - 12 = 48)');
});

test('regression (H4, cycles): oncology audits existing episode tables without corrupting/exporting ZIP, filters to 32531, and counts q21/AC cycles accurately', async () => {
  // Cycle accuracy: q21 x 6 (days 0, 21, 42, 63, 84, 105) -> 6 cycles; AC x 4 (days 0, 21, 42, 63) -> 4 cycles
  const q21 = deriveRegimenEpisodes(new Map([
    ['1', [0, 21, 42, 63, 84, 105].map((d, idx) => ({ eventId: idx + 1, conceptId: 1378382, label: 'paclitaxel', startDay: d, endDay: d, fieldConceptId: 1147094 }))],
    ['2', [0, 21, 42, 63].flatMap((d, idx) => [
      { eventId: idx * 2 + 10, conceptId: 1338512, label: 'doxorubicin', startDay: d, endDay: d, fieldConceptId: 1147094 },
      { eventId: idx * 2 + 11, conceptId: 1310317, label: 'cyclophosphamide', startDay: d, endDay: d, fieldConceptId: 1147094 },
    ])],
  ]), { regimenWindowDays: 28, gapWindowDays: 90 });

  const ep1 = q21.episodes.find(e => e.personId === '1');
  const ep2 = q21.episodes.find(e => e.personId === '2');
  assert.equal(ep1.cycles, 6, 'q21 x 6 must count exactly 6 cycles');
  assert.equal(ep2.cycles, 4, 'AC q21 x 4 must count exactly 4 cycles');
  assert.equal(ep2.regimenLabel, 'cyclophosphamide + doxorubicin');

  // H4: existing v5.4 episode table with Disease Episodes (32528) + Regimen Episodes (32531) + episode_event
  const epRows = ['episode_id,person_id,episode_concept_id,episode_start_date,episode_end_date,episode_parent_id,episode_number,episode_object_concept_id,episode_type_concept_id,episode_source_value'];
  const evRows = ['episode_id,event_id,episode_event_field_concept_id'];
  let id = 1;
  for (let p = 1; p <= 6; p += 1) {
    const disId = id++;
    epRows.push(`${disId},${p},32528,2020-01-01,2020-12-31,,1,4112853,32545,Breast cancer`);
    const regId = id++;
    epRows.push(`${regId},${p},32531,2020-02-01,2020-06-01,${disId},1,1378382,32545,paclitaxel`);
    evRows.push(`${regId},${100 + p},1147094`);
  }
  const bundle = await loadOmopFiles([
    makeFile('episode.csv', epRows.join('\n')),
    makeFile('episode_event.csv', evRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n1378382,paclitaxel\n4112853,Malignant tumor of breast\n'),
  ]);
  const audit = runOncologyEpisodes(bundle, { minCellCount: 5 });
  assert.equal(audit.details.sourceMode, 'existing_episode_table');
  assert.equal(audit.details.totalEpisodes, '6', 'H4: must count only 6 regimen episodes (32531), excluding 6 disease episodes (32528)');
  assert.equal(audit.details.nonRegimenEpisodes, '6');
  assert.equal(audit.details.episodeEventCount, '6', 'H4: must read existing episode_event rows faithfully');
  assert.equal(audit.episodeZipBytes, null, 'H4: audit mode must not synthesize/corrupt a regenerated ZIP');
});

test('regression (R2 findings 1-4 & test gaps): oncology patient total, FHIR skipped types & coupling/fullUrl/domain, SQL duplicate column names, Gem/Cis D1+D8 cycles, and undefined kappa', async () => {
  // Finding 1 (High): 1L has A=20 and B=3; 2L has D=10 and C=6 -> Patients with Regimens MUST be [suppressed]!
  const oncRows = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date'];
  let deId = 1;
  for (let p = 1; p <= 23; p += 1) {
    const firstDrug = p <= 20 ? 1378382 : 1338512; // 20 paclitaxel, 3 doxorubicin
    oncRows.push(`${deId++},${p},${firstDrug},2020-01-01,2020-01-01`);
    if (p <= 10) oncRows.push(`${deId++},${p},1436678,2020-06-01,2020-06-01`); // 10 2L tamoxifen
    else if (p <= 16) oncRows.push(`${deId++},${p},1348265,2020-06-01,2020-06-01`); // 6 2L anastrozole
  }
  const oncBundle = await loadOmopFiles([
    makeFile('drug_exposure.csv', oncRows.join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n1378382,paclitaxel\n1338512,doxorubicin\n1436678,tamoxifen\n1348265,anastrozole\n'),
  ]);
  const oncRes = runOncologyEpisodes(oncBundle, { minCellCount: 5 });
  assert.equal(oncRes.details.uniquePersons, '[suppressed]', 'Finding 1: Patients with Regimens must be suppressed when any regimen row is hidden');
  assert.equal(oncRes.details.totalEpisodes, '[suppressed]', 'Regimen Episodes total must be suppressed when any regimen row is hidden');
  assert.equal(oncRes.rows[0][4], '—', 'share_pct must be suppressed whenever any regimen row is hidden so total cannot be recovered from share');
  assert.equal(oncRes.stats['Line Distribution'], '[suppressed]');

  // Finding 4 + R3-3: Gem/Cis D1+D8 q21d x 4 (4), Gem + nab-Pac D1/D8/D15 q28d x 6 (6),
  // weekly x 12 + Day-0 one-off drug (12), and q21 x 6 + Day-0 one-off drug (6).
  const gemCis = [];
  let ev = 1;
  for (let cyc = 0; cyc < 4; cyc += 1) {
    const d1 = cyc * 21;
    gemCis.push({ eventId: ev++, conceptId: 1397599, label: 'cisplatin', startDay: d1, endDay: d1, fieldConceptId: 1147094 });
    gemCis.push({ eventId: ev++, conceptId: 1314924, label: 'gemcitabine', startDay: d1, endDay: d1, fieldConceptId: 1147094 });
    gemCis.push({ eventId: ev++, conceptId: 1314924, label: 'gemcitabine', startDay: d1 + 7, endDay: d1 + 7, fieldConceptId: 1147094 });
  }
  const gemNab = [];
  for (let cyc = 0; cyc < 6; cyc += 1) {
    for (const off of [0, 7, 14]) {
      const day = cyc * 28 + off;
      gemNab.push({ eventId: ev++, conceptId: 1314924, label: 'gemcitabine', startDay: day, endDay: day, fieldConceptId: 1147094 });
      gemNab.push({ eventId: ev++, conceptId: 1378382, label: 'nab-paclitaxel', startDay: day, endDay: day, fieldConceptId: 1147094 });
    }
  }
  const weeklyPlusOneOff = [
    { eventId: ev++, conceptId: 999999, label: 'dexamethasone', startDay: 0, endDay: 0, fieldConceptId: 1147094 },
    ...Array.from({ length: 12 }, (_, k) => ({ eventId: ev++, conceptId: 1378382, label: 'paclitaxel', startDay: k * 7, endDay: k * 7, fieldConceptId: 1147094 })),
  ];
  const q21PlusOneOff = [
    { eventId: ev++, conceptId: 999999, label: 'dexamethasone', startDay: 0, endDay: 0, fieldConceptId: 1147094 },
    ...Array.from({ length: 6 }, (_, k) => ({ eventId: ev++, conceptId: 1338512, label: 'doxorubicin', startDay: k * 21, endDay: k * 21, fieldConceptId: 1147094 })),
  ];
  // Weekly regimens with 1-week holds (must NOT collapse to split-dose cycles) & delayed D1/D8 / D1/D8/D15 cycles (+7d delay)
  const weekly8Hold = [0, 7, 14, 21, 35, 42, 49, 56].map(d => ({ eventId: ev++, conceptId: 1378382, label: 'paclitaxel', startDay: d, endDay: d, fieldConceptId: 1147094 }));
  const weekly12Holds = [0, 7, 14, 21, 35, 42, 49, 56, 70, 77, 84, 91].map(d => ({ eventId: ev++, conceptId: 1378382, label: 'paclitaxel', startDay: d, endDay: d, fieldConceptId: 1147094 }));
  const gemDelayed = [0, 7, 21, 28, 49, 56, 70, 77].map(d => ({ eventId: ev++, conceptId: 1314924, label: 'gemcitabine', startDay: d, endDay: d, fieldConceptId: 1147094 }));
  const gemNabDelayed = [0, 7, 14, 28, 35, 42, 63, 70, 77, 91, 98, 105, 119, 126, 133, 147, 154, 161].flatMap(d => [
    { eventId: ev++, conceptId: 1314924, label: 'gemcitabine', startDay: d, endDay: d, fieldConceptId: 1147094 },
    { eventId: ev++, conceptId: 1378382, label: 'nab-paclitaxel', startDay: d, endDay: d, fieldConceptId: 1147094 },
  ]);
  const carboPembroMaint = [
    ...[0, 21, 42, 63].flatMap(d => [
      { eventId: ev++, conceptId: 1344905, label: 'carboplatin', startDay: d, endDay: d, fieldConceptId: 1147094 },
      { eventId: ev++, conceptId: 45775965, label: 'pembrolizumab', startDay: d, endDay: d, fieldConceptId: 1147094 },
    ]),
    ...[84, 105, 126].map(d => ({ eventId: ev++, conceptId: 45775965, label: 'pembrolizumab', startDay: d, endDay: d, fieldConceptId: 1147094 })),
  ];
  const schedDerived = deriveRegimenEpisodes(new Map([
    ['1', gemCis],
    ['2', gemNab],
    ['3', weeklyPlusOneOff],
    ['4', q21PlusOneOff],
    ['5', weekly8Hold],
    ['6', weekly12Holds],
    ['7', gemDelayed],
    ['8', gemNabDelayed],
    ['9', carboPembroMaint],
  ]), { regimenWindowDays: 28, gapWindowDays: 90 });
  assert.equal(schedDerived.episodes.find(e => e.personId === '1').cycles, 4, 'Gem/Cis D1+D8 q21d x 4 must count 4 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '2').cycles, 6, 'Gem + nab-Pac D1/D8/D15 q28d x 6 must count 6 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '3').cycles, 12, 'Weekly x 12 + Day-0 one-off drug must count 12 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '4').cycles, 6, 'q21 x 6 + Day-0 one-off drug must count 6 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '5').cycles, 8, 'Weekly x 8 with 1-week hold after dose 4 must count 8 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '6').cycles, 12, 'Weekly x 12 with holds after doses 4 & 8 must count 12 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '7').cycles, 4, 'Gem D1/D8 q21 x 4 with 7d cycle-3 delay must count 4 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '8').cycles, 6, 'Gem + nab-Pac D1/D8/D15 q28 x 6 with 7d delay must count 6 cycles');
  assert.equal(schedDerived.episodes.find(e => e.personId === '9').cycles, 7, 'Carbo + Pembro x 4 + Pembro maintenance x 3 must count 7 cycles');

  // Finding 2 + test gaps (skipped Immunization, BP coupling 3->6, opaque fullUrl != id, same-vocab wrong-domain, minCellCount=0 UUID)
  const fhirBundle = {
    resourceType: 'Bundle',
    type: 'transaction',
    entry: [
      ...Array.from({ length: 20 }, (_, i) => ({
        fullUrl: `urn:uuid:opaque-pat-guid-${i + 1}`,
        resource: { resourceType: 'Patient', id: `local-pat-${i + 1}`, gender: 'female', birthDate: '1975-02-03' },
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        fullUrl: `urn:uuid:opaque-enc-guid-${i + 1}`,
        resource: {
          resourceType: 'Encounter',
          id: `local-enc-${i + 1}`,
          class: { code: 'AMB' },
          subject: { reference: `urn:uuid:opaque-pat-guid-${i + 1}` },
          period: { start: '2023-03-01' },
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        fullUrl: `urn:uuid:proc-${i + 1}`,
        resource: {
          resourceType: 'Procedure',
          id: `proc-${i + 1}`,
          subject: { reference: `urn:uuid:opaque-pat-guid-${i + 1}` },
          encounter: { reference: `urn:uuid:opaque-enc-guid-${i + 1}` },
          performedDateTime: '2023-03-01',
          code: { coding: [{ system: 'http://snomed.info/sct', code: '999001', display: 'Biopsy' }] },
        },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        fullUrl: `urn:uuid:imm-${i + 1}`,
        resource: { resourceType: 'Immunization', id: `imm-${i + 1}` },
      })),
      // 3 BP panel Observations -> 6 measurement rows (input 3 < 5, output 6 >= 5 -> tests input/output coupling!)
      ...Array.from({ length: 3 }, (_, i) => ({
        fullUrl: `urn:uuid:bp-${i + 1}`,
        resource: {
          resourceType: 'Observation',
          id: `bp-${i + 1}`,
          subject: { reference: `urn:uuid:opaque-pat-guid-${i + 1}` },
          encounter: { reference: `urn:uuid:opaque-enc-guid-${i + 1}` },
          effectiveDateTime: '2023-03-01',
          code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
          component: [
            { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: { value: 120, code: 'mm[Hg]' } },
            { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueQuantity: { value: 80, code: 'mm[Hg]' } },
          ],
        },
      })),
      // Condition with SNOMED code 999001 (which is domain=Procedure in concept.csv, NOT Condition) + opaque fullUrl ref
      ...Array.from({ length: 6 }, (_, i) => ({
        fullUrl: `urn:uuid:cond-${i + 1}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-${i + 1}`,
          subject: { reference: `urn:uuid:opaque-pat-guid-${i + 1}` },
          encounter: { reference: `urn:uuid:opaque-enc-guid-${i + 1}` },
          onsetDateTime: '2023-03-01',
          code: { coding: [{ system: 'http://snomed.info/sct', code: '999001', display: 'Same-vocab procedure code' }] },
        },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        fullUrl: `urn:uuid:mr-${i + 1}`,
        resource: {
          resourceType: 'MedicationRequest',
          id: `mr-${i + 1}`,
          subject: { reference: `urn:uuid:opaque-pat-guid-${i + 1}` },
          authoredOn: '2023-03-02',
          medicationReference: { reference: 'urn:uuid:unmapped-secret-med-guid' },
        },
      })),
    ],
  };
  const conceptCsv = 'concept_id,concept_name,domain_id,vocabulary_id,standard_concept,concept_code\n4000001,Biopsy,Procedure,SNOMED,S,999001\n';
  const fBundle = await loadOmopFiles([
    makeFile('r2_bundle.json', JSON.stringify(fhirBundle)),
    makeFile('concept.csv', conceptCsv),
  ]);
  const fSup = runFhirToOmopBridge(fBundle, { includeSourceValues: true, minCellCount: 5 });
  assert.equal(fSup.details.totalResources, '[suppressed]', 'FHIR Resources total must be suppressed when any resource row is hidden');
  assert.equal(fSup.details.totalOmopRows, '[suppressed]', 'Finding 2: OMOP Rows Emitted must be suppressed when any resource row (including skipped Immunization) is hidden');
  const immRow = fSup.rows.find(r => r[0] === 'Immunization');
  assert.equal(immRow[1], 'skipped (unmapped resource type)');
  const obsRow = fSup.rows.find(r => r[0] === 'Observation');
  assert.equal(obsRow[2], '[suppressed]');
  assert.equal(obsRow[3], '[suppressed]', 'Coupling: 3 BP Observations -> 6 measurements must suppress output column too');

  // Verify opaque fullUrl indexing (checking observation_period & condition person_id foreign keys!), same-vocab domain check, and unresolved Medication UUID with minCellCount=0!
  const fUnsup = runFhirToOmopBridge(fBundle, { includeSourceValues: true, minCellCount: 0 });
  assert.ok(!fUnsup.unmappedCsv.includes('unmapped-secret-med-guid'), 'Unresolved Medication UUID must not leak even when minCellCount=0');
  const unzipped = unzipSync(fUnsup.omopZipBytes);
  const pLines = new TextDecoder().decode(unzipped['omop_v5.4/person.csv']).trimEnd().split('\n');
  const opLines = new TextDecoder().decode(unzipped['omop_v5.4/observation_period.csv']).trimEnd().split('\n');
  const cLines = new TextDecoder().decode(unzipped['omop_v5.4/condition_occurrence.csv']).trimEnd().split('\n');
  const prLines = new TextDecoder().decode(unzipped['omop_v5.4/procedure_occurrence.csv']).trimEnd().split('\n');
  const validPersonIds = new Set(pLines.slice(1).map(line => line.split(',')[0]));
  assert.equal(validPersonIds.size, 20);
  assert.equal(opLines.length, 21, 'Opaque fullUrl urn:uuid references must yield exactly 20 observation_period rows with zero orphan persons');
  for (const cLine of cLines.slice(1)) {
    const cPid = cLine.split(',')[1];
    assert.ok(validPersonIds.has(cPid), `Condition person_id ${cPid} must reference one of the 20 Patients via opaque fullUrl`);
  }
  assert.ok(!cLines[1].includes(',4000001,'), 'Domain check: Condition SNOMED 999001 must NOT match SNOMED Procedure 4000001');
  assert.ok(prLines[1].includes(',4000001,'), 'Domain check: Procedure SNOMED 999001 MUST match SNOMED Procedure 4000001');

  // Verify unmapped worklist hides frequencies for domains whose resource row is suppressed (7 unmapped Procedures + 1 Immunization)
  const procImmBundle = await loadOmopFiles([makeFile('proc_imm.json', JSON.stringify({
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      ...Array.from({ length: 20 }, (_, i) => ({ resource: { resourceType: 'Patient', id: `p${i + 1}`, gender: 'male', birthDate: '1980-01-01' } })),
      ...Array.from({ length: 20 }, (_, i) => ({ resource: { resourceType: 'Encounter', id: `e${i + 1}`, class: { code: 'AMB' }, subject: { reference: `Patient/p${i + 1}` }, period: { start: '2023-01-01' } } })),
      ...Array.from({ length: 7 }, (_, i) => ({ resource: { resourceType: 'Procedure', id: `pr${i + 1}`, subject: { reference: `Patient/p${i + 1}` }, performedDateTime: '2023-01-01', code: { coding: [{ system: 'http://local/proc', code: 'UNMAPPED_P', display: 'Local proc' }] } } })),
      { resource: { resourceType: 'Immunization', id: 'im1' } },
    ],
  }))]);
  const piRes = runFhirToOmopBridge(procImmBundle, { includeSourceValues: true, minCellCount: 5 });
  assert.equal(piRes.details.totalResources, '[suppressed]');
  assert.equal(piRes.details.totalOmopRows, '[suppressed]');
  assert.ok(!piRes.unmappedCsv.includes(',7'), 'Worklist must suppress frequency 7 for hidden Procedure domain');

  // Finding 3: SQL duplicate output column names & short-name group-key isolation
  const sqlBundle = await loadOmopFiles([
    makeFile('condition_occurrence.csv', [
      'condition_occurrence_id,person_id,condition_concept_id',
      '1,1,100',
      '2,2,100',
    ].join('\n')),
    makeFile('drug_exposure.csv', [
      'drug_exposure_id,person_id,drug_concept_id',
      '1,1,200',
      '2,2,200',
    ].join('\n')),
    makeFile('concept.csv', 'concept_id,concept_name\n100,Headache\n200,Aspirin\n'),
  ]);
  const dupCols = executeOmopSql(
    sqlBundle.tables,
    'SELECT c1.concept_name, c2.concept_name FROM condition_occurrence co INNER JOIN drug_exposure de ON co.person_id = de.person_id LEFT JOIN concept c1 ON co.condition_concept_id = c1.concept_id LEFT JOIN concept c2 ON de.drug_concept_id = c2.concept_id LIMIT 1',
  );
  assert.deepEqual(dupCols.rows, [['Headache', 'Aspirin']], 'Finding 3: duplicate output column names must not overwrite each other');

  const grpShort = runSqlStudio(sqlBundle, {
    templateId: 'custom',
    customSql: 'SELECT c1.concept_name, c2.concept_name, COUNT(*) AS n FROM condition_occurrence co INNER JOIN drug_exposure de ON co.person_id = de.person_id LEFT JOIN concept c1 ON co.condition_concept_id = c1.concept_id LEFT JOIN concept c2 ON de.drug_concept_id = c2.concept_id GROUP BY c1.concept_name',
    minCellCount: 5,
  });
  assert.equal(grpShort.rows[0][0], 'Headache', 'GROUP BY key c1.concept_name remains visible');
  assert.equal(grpShort.rows[0][1], '[suppressed]', 'Finding 3: non-grouped c2.concept_name with same short name must be masked in small group');
  assert.equal(grpShort.rows[0][2], '[suppressed]');

  // Low nit: all-TN 2x2 table must produce NaN kappa (not 1.000)
  const allTn = computePhenotypeMetrics(0, 0, 0, 50);
  assert.ok(Number.isNaN(allTn.kappa), 'All-TN kappa must be NaN (undefined), not 1');
});
