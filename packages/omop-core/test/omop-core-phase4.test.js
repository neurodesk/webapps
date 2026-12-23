import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { planTableMigration, runCdmMigrator } from '../src/cdm-migrator.js';
import { computeAalenJohansen, computeLogRankTest, fitCoxPh, runSurvivalAnalysis } from '../src/survival.js';
import { computeReadmissions, runUtilizationProfile } from '../src/utilization.js';
import { runNoteDeidAudit, scrubClinicalNoteText } from '../src/note-deid.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

test('CDM migrator renames v5.3 visit columns to v5.4, adds v5.4 columns, generates SQL and round-trips back to v5.3', async () => {
  const visitPlan = planTableMigration('visit_occurrence', [
    'visit_occurrence_id', 'person_id', 'visit_concept_id',
    'admitting_source_concept_id', 'admitting_source_value',
    'discharge_to_concept_id', 'discharge_to_source_value',
  ], '5.3_to_5.4');
  assert.ok(visitPlan.nextHeaders.includes('admitted_from_concept_id'));
  assert.ok(visitPlan.nextHeaders.includes('discharged_to_source_value'));
  assert.equal(visitPlan.actions.filter(a => a.action === 'RENAME_COLUMN').length, 4);

  const bundle = await loadOmopFiles([
    makeFile('cdm_source.csv', 'cdm_source_name,cdm_version\nTestCDM,v5.3.1\n'),
    makeFile('visit_occurrence.csv', [
      'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,admitting_source_concept_id,admitting_source_value,discharge_to_concept_id,discharge_to_source_value',
      '1,1,9201,2020-01-01,2020-01-05,8870,ER,8536,HOME',
      '2,2,9201,2020-02-01,2020-02-04,8870,ER,8536,HOME',
      '3,3,9201,2020-03-01,2020-03-02,8870,ER,8536,HOME',
      '4,4,9201,2020-04-01,2020-04-03,8870,ER,8536,HOME',
      '5,5,9201,2020-05-01,2020-05-06,8870,ER,8536,HOME',
    ].join('\n')),
    makeFile('procedure_occurrence.csv', 'procedure_occurrence_id,person_id,procedure_concept_id,procedure_date\n1,1,4000,2020-01-02\n'),
    makeFile('attribute_definition.csv', 'attribute_definition_id,attribute_name\n1,legacy\n'),
  ]);

  const fwd = runCdmMigrator(bundle, { targetVersion: '5.4', minCellCount: 5 });
  assert.equal(fwd.details.renamedCount, 4);
  assert.ok(fwd.details.addedColCount >= 3); // cdm_version_concept_id + 2 procedure_end cols
  assert.equal(fwd.details.exportedRows, '[suppressed]', 'Must mask exportedRows when small tables are suppressed');
  assert.ok(fwd.migrationSql.includes('RENAME COLUMN "admitting_source_concept_id" TO "admitted_from_concept_id"'));
  assert.ok(fwd.migratedZipBytes instanceof Uint8Array);

  // Verify the migrated ZIP actually contains renamed columns, updated cdm_version, and omits deprecated attribute_definition
  const entries = unzipSync(fwd.migratedZipBytes);
  assert.ok(!entries['omop_v5.4/attribute_definition.csv']);
  assert.ok(entries['omop_v5.4/episode.csv']);
  const migratedVisit = new TextDecoder().decode(entries['omop_v5.4/visit_occurrence.csv']);
  assert.ok(migratedVisit.startsWith('visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,admitted_from_concept_id,'));
  const migratedCdm = new TextDecoder().decode(entries['omop_v5.4/cdm_source.csv']);
  assert.ok(migratedCdm.includes('v5.4,756265'));

  // Reverse migration back to v5.3.1
  const v54Bundle = await loadOmopFiles([
    { name: 'migrated.zip', arrayBuffer: async () => fwd.migratedZipBytes.buffer.slice(fwd.migratedZipBytes.byteOffset, fwd.migratedZipBytes.byteOffset + fwd.migratedZipBytes.byteLength) },
  ]);
  const rev = runCdmMigrator(v54Bundle, { targetVersion: '5.3', minCellCount: 0 });
  assert.equal(rev.details.renamedCount, 4);
  assert.ok(rev.details.droppedColCount >= 3);
  assert.ok(rev.migrationSql.includes('RENAME COLUMN "admitted_from_concept_id" TO "admitting_source_concept_id"'));
});

test('survival engine computes exact Aalen-Johansen CIF, Greenwood RMST, log-rank test and Cox PH with competing risks', async () => {
  // Exact Aalen-Johansen check: 4 subjects at risk at t=0:
  // t=10: 1 primary event (status=1) -> CIF1 = 1 * (1/4) = 0.25, S_all = 0.75
  // t=20: 1 competing death (status=2) -> CIF2 = 0.75 * (1/3) = 0.25, S_all = 0.50
  // t=30: 1 primary event (status=1) -> CIF1 = 0.25 + 0.50 * (1/2) = 0.50, S_all = 0.25
  // t=40: 1 censored (status=0)
  const aj = computeAalenJohansen([
    { time: 10, status: 1 },
    { time: 20, status: 2 },
    { time: 30, status: 1 },
    { time: 40, status: 0 },
  ], 40);
  assert.ok(Math.abs(aj.cifAtHorizon - 0.5) < 1e-9);
  assert.ok(Math.abs(aj.competingCifAtHorizon - 0.25) < 1e-9);
  // Cause-specific KM for status=1: S1=1 on [0,10), 0.75 on [10,30), 0.75*(1-1/2)=0.375 on [30,40]
  // RMST = 10*1 + 20*0.75 + 10*0.375 = 28.75
  assert.ok(Math.abs(aj.rmst - 28.75) < 1e-9);

  // Two-arm synthetic OMOP cohort: 22 Target (12 early events, 5 competing deaths, 5 censored) vs 22 Comparator (6 late events, 5 competing deaths, 11 censored)
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const deathRows = ['person_id,death_date'];
  let cid = 1;
  for (let i = 1; i <= 44; i += 1) {
    const isTarget = i <= 22;
    personRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1950 + (i % 20)}`);
    obsRows.push(`${i},${i},2018-01-01,2023-12-31,44814724`);
    eraRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2020-01-01,2020-06-01,1`);
    if (isTarget && i <= 12) {
      condRows.push(`${cid++},${i},192671,2020-02-15,2020-02-15,32020`);
    } else if (isTarget && i <= 17) {
      deathRows.push(`${i},2020-03-01`);
    } else if (!isTarget && i <= 28) {
      condRows.push(`${cid++},${i},192671,2020-09-01,2020-09-01,32020`);
    } else if (!isTarget && i <= 33) {
      deathRows.push(`${i},2020-04-01`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('DRUG_ERA.csv', eraRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
    makeFile('DEATH.csv', deathRows.join('\n')),
  ]);

  const surv = runSurvivalAnalysis(bundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    minCellCount: 5,
  });
  assert.ok(surv.details.adjustedHr > 2.0, `Expected elevated HR for early target events, got ${surv.details.adjustedHr}`);
  assert.ok(surv.details.logRankP < 0.05);
  assert.ok(surv.details.rmstDiff < 0);
  assert.equal(surv.details.targetDeaths, '5');
  assert.equal(surv.details.comparatorDeaths, '5');
  assert.equal(surv.plot.kind, 'step');
  assert.equal(surv.plot.series.length, 4); // Target CIF, Comp CIF + 2 competing death curves

  // Standalone Cox PH & Log-Rank sanity check
  const lr = computeLogRankTest([
    ...Array.from({ length: 10 }, () => ({ arm: 1, time: 10, status: 1 })),
    ...Array.from({ length: 10 }, () => ({ arm: 0, time: 100, status: 1 })),
  ]);
  assert.ok(lr.chi2 > 15 && lr.p < 0.001);
  const cox = fitCoxPh(
    [
      ...Array.from({ length: 10 }, () => ({ time: 10, status: 1 })),
      ...Array.from({ length: 10 }, () => ({ time: 100, status: 1 })),
    ],
    [
      ...Array.from({ length: 10 }, () => [1]),
      ...Array.from({ length: 10 }, () => [0]),
    ],
  );
  assert.ok(cox.beta[0] > 1.0 && cox.cIndex > 0.7);
});

test('utilization profiler computes visits/1000 PY, LOS IQR, 30-day readmissions excluding deaths/transfers and complementary suppression', async () => {
  // Unit check for computeReadmissions:
  // Person 1: stay [1,5] then [20,25] (gap 15d -> readmission!), stay [20,25] -> no next (eligible, no readm)
  // Person 2: stay [1,5] then [5,10] (same-day transfer -> excluded!), stay [5,10] with death on day 10 (in-hospital death -> excluded!)
  const byP = new Map([
    ['1', [{ startDay: 1, endDay: 5 }, { startDay: 20, endDay: 25 }]],
    ['2', [{ startDay: 1, endDay: 5 }, { startDay: 5, endDay: 10 }]],
  ]);
  const deaths = new Map([['2', 10]]);
  const rd = computeReadmissions(byP, deaths, 30);
  assert.equal(rd.eligibleDischarges, 2);
  assert.equal(rd.readmissions, 1);
  assert.equal(rd.sameDayTransfersExcluded, 1);
  assert.equal(rd.inHospitalDeathsExcluded, 1);
  assert.equal(rd.rate, 0.5);

  // Full OMOP bundle with 10 Inpatient visits, 8 Outpatient visits, and 2 ER visits (<5 -> complementary suppression absorbs Outpatient too!)
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const visitRows = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date'];
  let vid = 1;
  for (let i = 1; i <= 10; i += 1) {
    obsRows.push(`${i},${i},2020-01-01,2020-12-31`);
    visitRows.push(`${vid++},${i},9201,2020-02-01,2020-02-06`); // 5d LOS inpatient
    if (i <= 8) visitRows.push(`${vid++},${i},9202,2020-05-01,2020-05-01`); // outpatient
    if (i <= 2) visitRows.push(`${vid++},${i},9203,2020-07-01,2020-07-01`); // 2 ER (<5)
  }
  const bundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', visitRows.join('\n')),
  ]);
  const util = runUtilizationProfile(bundle, { readmissionWindowDays: 30, minCellCount: 5 });
  const erRow = util.rows.find(r => r[0] === 9203);
  const opRow = util.rows.find(r => r[0] === 9202);
  const ipRow = util.rows.find(r => r[0] === 9201);
  assert.equal(erRow[2], '[suppressed]');
  assert.equal(opRow[2], '[suppressed]', 'Complementary suppression must absorb Outpatient so Total - visible cannot reveal ER=2');
  assert.equal(ipRow[2], '10');
  assert.equal(ipRow[8], 5);
  assert.equal(util.stats['Visits / 1,000 PY'], '[suppressed]', 'Overall rate must hide when any setting is suppressed');
});

test('clinical note de-ID detects and redacts HIPAA Safe Harbor text PHI without echoing raw identifiers and summarizes note_nlp', async () => {
  const sample = 'Patient Mr. John Doe (age 94, MRN: 88442211, SSN 123-45-6789) seen on 2024-03-14 by Dr. Alice Smith at 123 Main Street, Boston MA 02115. Call 617-555-0199 or john.doe@example.org. Prior note: ___.';
  const res = scrubClinicalNoteText(sample);
  assert.ok(!res.scrubbed.includes('123-45-6789'));
  assert.ok(!res.scrubbed.includes('john.doe@example.org'));
  assert.ok(!res.scrubbed.includes('617-555-0199'));
  assert.ok(!res.scrubbed.includes('88442211'));
  assert.ok(!res.scrubbed.includes('2024-03-14'));
  assert.ok(!res.scrubbed.includes('John Doe'));
  assert.ok(!res.scrubbed.includes('Alice Smith'));
  assert.ok(!res.scrubbed.includes('02115'));
  assert.ok(res.scrubbed.includes('[REDACTED_SSN]'));
  assert.ok(res.scrubbed.includes('[REDACTED_EMAIL]'));
  assert.ok(res.scrubbed.includes('[REDACTED_PHONE]'));
  assert.ok(res.scrubbed.includes('[REDACTED_DATE]'));
  assert.ok(res.scrubbed.includes('[REDACTED_NAME]'));
  assert.ok(res.scrubbed.includes('[REDACTED_AGE_90+]'));
  assert.equal(res.hitsByRule.get('existing_deid_marker'), 1);

  const noteRows = ['note_id,person_id,note_date,note_title,note_text'];
  for (let i = 1; i <= 6; i += 1) {
    noteRows.push(`${i},${i},2024-03-14,Progress Note,"Seen on 2024-03-14, phone 617-555-01${String(i).padStart(2, '0')}, prior ___."`);
  }
  for (let i = 7; i <= 12; i += 1) {
    noteRows.push(`${i},${i},2024-03-14,Lab Comment,"Normal electrolyte panel."`);
  }
  const nlpRows = [
    'note_nlp_id,note_id,note_nlp_concept_id,lexical_variant,term_exists',
    ...Array.from({ length: 6 }, (_, i) => `${i + 1},${i + 1},192671,GI bleed,Y`),
    ...Array.from({ length: 6 }, (_, i) => `${i + 7},${i + 7},192671,no GI bleed,N`),
  ];
  const bundle = await loadOmopFiles([
    makeFile('note.csv', noteRows.join('\n')),
    makeFile('note_nlp.csv', nlpRows.join('\n')),
  ]);
  const audit = runNoteDeidAudit(bundle, { minCellCount: 5 });
  assert.equal(audit.transferCsv, null, 'Privacy audit report must block cross-app handoff');
  assert.ok(!audit.csv.includes('617-555-'), 'Aggregate report must never echo raw PHI');
  assert.ok(!audit.scrubbedCsv.includes('617-555-'), 'Scrubbed notes CSV must redact phones');
  assert.equal(audit.details.notesWithPhi, '6');
  assert.equal(audit.details.nlpNegated, '6');
});

test('regression (C1, H2, M7, M8, L1, L6): note de-ID scrubs titles/formats, guards ReDoS, avoids clinical FPs, hides note_nlp lexical_variant and suppresses NLP counts', async () => {
  // C1: title scrubbing + tricky formats
  const noteBundle = await loadOmopFiles([
    makeFile('note.csv', [
      'note_id,person_id,note_date,note_title,note_text',
      '1,1,2023-01-15,"Discharge summary - Jane Q. Doe, 12 Elm Ave.","- Patient ID number 99887766; Medical Record number 1234567; call (617) 555-1234 or 5551234567; SSN 123 45 6789."',
      '2,2,2023-01-15,"Follow-up note","45 Oak St., seen 2023-01-15T10:30, 15/01/2023, 15 Jan 2023, January 2023, 3/15 by Dr. McDonald, Dr. O\x27Brien, Dr Smith, DR. SMITH. John Smith is 92 y.o. www.clinic.org/p."',
      '3,3,2023-01-15,"Clinical check","Patient identified with asthma; Patient Identification OK; Patient may 2 days later titrate 5/10/20 mg daily; strength 4/5."',
    ].join('\n')),
    makeFile('note_nlp.csv', [
      'note_nlp_id,note_id,note_nlp_concept_id,lexical_variant,term_exists',
      '1,1,999001,"Jane Q. Doe (daughter 617-555-0199)",Y',
      '2,2,999002,"Normal chest",Y',
      '3,2,999002,"Normal chest",Y',
      '4,2,999002,"Normal chest",Y',
      '5,2,999002,"Normal chest",Y',
      '6,2,999002,"Normal chest",Y',
      '7,3,0,"unmapped raw phrase",N',
      '8,3,0,"unmapped raw phrase 2",N',
    ].join('\n')),
  ]);
  const res = runNoteDeidAudit(noteBundle, { minCellCount: 5 });

  // C1: No raw PHI in scrubbed title or text
  for (const leaked of ['Jane Q. Doe', '12 Elm', '99887766', '1234567', '(617) 555-1234', '5551234567', '123 45 6789', '45 Oak', '2023-01-15T10:30', '15/01/2023', '15 Jan 2023', 'January 2023', '3/15', 'McDonald', 'O\'Brien', 'Dr Smith', 'DR. SMITH', 'John Smith', '92 y.o.', 'www.clinic.org']) {
    assert.ok(!res.scrubbedCsv.includes(leaked), `Scrubbed CSV must not leak ${leaked}`);
  }
  // M8: Clinical text preserved without false positives
  assert.ok(res.scrubbedCsv.includes('Patient identified with asthma'));
  assert.ok(res.scrubbedCsv.includes('Patient may 2 days later titrate 5/10/20 mg daily; strength 4/5.'));
  // L6: Leading '-' not mutated with spreadsheet apostrophe
  assert.ok(!res.scrubbedCsv.includes('\'- '), 'Scrubbed note text must not inject leading apostrophe');
  // H2: note_nlp aggregate table must NEVER echo raw lexical_variant
  const nlpTableStr = JSON.stringify(res.details.table);
  assert.ok(!nlpTableStr.includes('Jane Q. Doe'), 'note_nlp summary must never echo lexical_variant');
  assert.ok(!nlpTableStr.includes('617-555-0199'), 'note_nlp summary must never echo phone from lexical_variant');
  assert.ok(nlpTableStr.includes('OMOP Concept 999001'));
  // L1: Complementary suppression protects single small concept (1) and small unmapped count (2)
  assert.equal(res.details.nlpMapped, '[suppressed]');
  assert.equal(res.details.nlpRowsTotal, '[suppressed]');
  for (const row of res.details.table.rows) {
    assert.equal(row[2], '[suppressed]', 'Complementary suppression must absorb companion NLP concept');
  }
  // M7: Linear-time execution on 200 KB adversarial dotted & base64 notes
  const t0 = performance.now();
  scrubClinicalNoteText('a.'.repeat(100_000));
  scrubClinicalNoteText('AbCdEf0123456789+/'.repeat(12_000));
  assert.ok(performance.now() - t0 < 2000, 'Scrubbing 200 KB adversarial inputs must stay linear-time (<2s)');

  // Extended C1 / M8 recall & precision regression cases (hyphenated ages, initials, Last/First, MR#, eponyms, titers)
  const mustRedact = [
    ['92-year-old woman', '[REDACTED_AGE_90+]', '92'],
    ['A 92-year-old female', '[REDACTED_AGE_90+]', '92'],
    ['102-year-old man', '[REDACTED_AGE_90+]', '102'],
    ['Age: 95', '[REDACTED_AGE_90+]', '95'],
    ['Dr. J. Smith', '[REDACTED_NAME]', 'Smith'],
    ['Dr. J Smith', '[REDACTED_NAME]', 'Smith'],
    ['Dr.Smith', '[REDACTED_NAME]', 'Smith'],
    ['Dr. A. Smith-Jones', '[REDACTED_NAME]', 'Smith'],
    ['Patient Name: SMITH, JOHN', '[REDACTED_NAME]', 'SMITH'],
    ['Pt: Smith, John A.', '[REDACTED_NAME]', 'Smith'],
    ['MR#: 12345678', '[REDACTED_MRN]', '12345678'],
    ['MR # 1234567', '[REDACTED_MRN]', '1234567'],
    ['Med Rec #: 1234567', '[REDACTED_MRN]', '1234567'],
    ['Unit No: 12345678', '[REDACTED_MRN]', '12345678'],
    ['SSN: 123456789', '[REDACTED_SSN]', '123456789'],
    ['15-Jan-2023', '[REDACTED_DATE]', '2023'],
    ['2023.01.15', '[REDACTED_DATE]', '2023'],
    ['123 N. Main St.', '[REDACTED_ADDRESS]', 'Main'],
    ['call 555-1234', '[REDACTED_PHONE]', '555-1234'],
  ];
  for (const [inp, tok, leaked] of mustRedact) {
    const out = scrubClinicalNoteText(inp).scrubbed;
    assert.ok(out.includes(tok) && !out.includes(leaked), `Failed to redact ${inp} -> ${out}`);
  }
  const mustKeep = [
    'Patient: has been stable',
    'Provider: please review labs',
    'Contact - call back tomorrow',
    'Son - lives nearby',
    'Austin Flint murmur heard on exam',
    'Charles Bonnet syndrome suspected',
    'Frank Blood noted in stool',
    'Rose Bengal stain positive',
    'Jack Knife position during procedure',
    'Varicella titer 1/16',
    'Ratio 12/14',
    'BP 11/13',
    'MR Angiography of the brain',
    'MR Brain without contrast',
    'Hx of MS Relapse',
    'DR Screening normal',
    'Fluids 250-1000 mL',
    'Lot 345-6789A',
  ];
  for (const inp of mustKeep) {
    const out = scrubClinicalNoteText(inp);
    assert.equal(out.phiCount, 0, `False positive on "${inp}" -> "${out.scrubbed}"`);
    assert.equal(out.scrubbed, inp);
  }
});

test('regression (H1, M9): CDM migrator blocks SQL comment injection, backfills 756265, emits typed episode DDL and warns on duplicate columns', async () => {
  const res = runCdmMigrator({
    cdmVersion: 'legacy\nDROP TABLE person; --',
    tables: {
      cdm_source: { columns: ['cdm_source_name', 'cdm_version'], rows: [['X', 'legacy\nDROP TABLE person; --']] },
      visit_occurrence: {
        columns: ['visit_occurrence_id', 'person_id', 'admitting_source_concept_id', 'admitted_from_concept_id'],
        rows: [[1, 1, 8870, ''], [2, 2, 8870, 9201]],
      },
    },
  }, { targetVersion: '5.4', minCellCount: 0 });
  assert.ok(!res.migrationSql.includes('\nDROP TABLE person'), 'Newline in cdm_version must never break out of SQL comment');
  assert.ok(res.migrationSql.includes('UPDATE "cdm_source" SET "cdm_version_concept_id" = 756265 WHERE "cdm_version_concept_id" IS NULL;'));
  assert.ok(res.migrationSql.includes('CREATE TABLE IF NOT EXISTS "episode" ("episode_id" BIGINT NOT NULL,'));
  assert.ok(res.rows.some(r => r[1] === 'COALESCE_DUPLICATE_COLUMN' && r[5] === 'WARNING'));
  // Coalesced ZIP keeps admitted_from_concept_id and fills empty value from legacy column
  const entries = unzipSync(res.migratedZipBytes);
  const visitCsv = new TextDecoder().decode(entries['omop_v5.4/visit_occurrence.csv']);
  assert.ok(!visitCsv.includes('admitting_source_concept_id'));
  assert.ok(visitCsv.includes('1,1,8870') && visitCsv.includes('2,2,9201'));
});

test('regression (H3, M1, M10, L3): survival PH test uses full covariance matrix and chart hides flat points of suppressed competing deaths', async () => {
  // H3: Deterministic confounded dataset where arm has true proportional hazard (HR=exp(0.4))
  // but strong confounder (beta_c=1.2) is correlated with arm. Multivariate Schoenfeld test must NOT reject PH!
  let state = 1234567;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
  const randn = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  const records = [];
  const X = [];
  for (let i = 0; i < 400; i += 1) {
    const conf = randn();
    const arm = rand() < 1 / (1 + Math.exp(-1.5 * conf)) ? 1 : 0;
    const rate = 0.02 * Math.exp(0.4 * arm + 1.2 * conf);
    const t = Math.max(1, Math.min(365, Math.round((-Math.log(rand()) / rate) * 10) / 10));
    records.push({ time: t, status: t < 365 ? 1 : 0 });
    X.push([arm, conf]);
  }
  const fit = fitCoxPh(records, X, 1, { ridge: 1e-8 });
  assert.equal(fit.converged, true);
  assert.ok(Math.abs(fit.beta[0] - 0.4) < 0.35, `Expected beta_arm near 0.4, got ${fit.beta[0]}`);
  assert.ok(fit.phP > 0.1, `Multivariate PH test under true PH should not falsely reject (got chi2=${fit.phChi2}, p=${fit.phP})`);

  // M1: Suppressed competing deaths (3 in target, 0 in comparator) must NOT appear as flat points on Target CIF curve
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const deathRows = ['person_id,death_date'];
  let cid = 1;
  for (let i = 1; i <= 30; i += 1) {
    const isTarget = i <= 15;
    personRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1955 + (i % 15)}`);
    obsRows.push(`${i},${i},2018-01-01,2023-12-31,44814724`);
    eraRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2020-01-01,2020-06-01,1`);
    if (isTarget && i <= 6) condRows.push(`${cid++},${i},192671,2020-02-10,2020-02-10,32020`);
    else if (isTarget && i <= 9) deathRows.push(`${i},2020-03-${10 + i}`); // 3 distinct hidden death days (<5)
    else if (!isTarget && i <= 21) condRows.push(`${cid++},${i},192671,2020-05-01,2020-05-01,32020`);
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('DRUG_ERA.csv', eraRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
    makeFile('DEATH.csv', deathRows.join('\n')),
  ]);
  const surv = runSurvivalAnalysis(bundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    adjustCovariates: false,
    minCellCount: 5,
  });
  assert.equal(surv.details.targetDeaths, '[suppressed]');
  assert.ok('Unadjusted HR (95% CI)' in surv.stats, 'Unadjusted mode must label stat Unadjusted HR');
  assert.ok('Cause-Specific RMST Δ @ 365d' in surv.stats, 'RMST stat must clearly specify Cause-Specific');
  const targetSeries = surv.plot.series[0];
  // Only t=0, t=40 (event jump), and t=365 (horizon) — ZERO flat points at hidden death days!
  assert.equal(targetSeries.points.length, 3, `Expected 3 points (0, event day, 365), got ${JSON.stringify(targetSeries.points)}`);
  assert.equal(targetSeries.points[0].atRisk, undefined, 'Must omit atRisk from plot points when competing deaths are suppressed');
});

test('regression (M2, M3, M4, M5, M6): utilization merges nested stays, requires follow-up, unions/truncates PY, fixes null cost fallback and suppresses cost/exclusions', async () => {
  // M2: Nested stays [0,20], [2,3], [10,12] collapse into 1 episode (0 readmissions, 2 merged overlaps)
  const nested = computeReadmissions(
    new Map([['1', [{ startDay: 0, endDay: 20 }, { startDay: 2, endDay: 3 }, { startDay: 10, endDay: 12 }]]]),
    new Map(),
    30,
  );
  assert.equal(nested.eligibleDischarges, 1);
  assert.equal(nested.readmissions, 0);
  assert.equal(nested.sameDayTransfersExcluded, 2);

  // M2: Discharge without 30d post-discharge observation follow-up is excluded
  const censored = computeReadmissions(
    new Map([['1', [{ startDay: 10, endDay: 15 }]]]),
    new Map(),
    30,
    new Map([['1', [[0, 25]]]]), // obs ends 10 days after discharge (< 30)
  );
  assert.equal(censored.eligibleDischarges, 0);
  assert.equal(censored.insufficientFollowUpExcluded, 1);

  // M3, M4, M5, M6: Duplicated obs period truncated at death, null total_paid falling back to total_charge,
  // 1 costed visit suppressed, and 3 excluded stays protected from subtraction
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const visitRows = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date'];
  const deathRows = ['person_id,death_date'];
  const costRows = ['cost_id,cost_event_id,cost_domain_id,total_paid,total_charge'];
  // Person 1 has duplicated 2020 obs period and dies 2020-02-01 -> exact 32 days (0.0876 PY), NOT 2.0 PY!
  obsRows.push('1,1,2020-01-01,2020-12-31');
  obsRows.push('2,1,2020-01-01,2020-12-31');
  deathRows.push('1,2020-02-01');
  // 43 inpatient stays across 43 patients, 3 in-hospital deaths (persons 1, 2, 3) -> excluded=3 (<5 -> readmSup!)
  visitRows.push('1,1,9201,2020-01-25,2020-02-01');
  costRows.push('1,1,Visit,,48213.17'); // single costed visit with empty total_paid and real total_charge
  for (let i = 2; i <= 43; i += 1) {
    obsRows.push(`${i + 1},${i},2020-01-01,2020-12-31`);
    visitRows.push(`${i},${i},9201,2020-03-01,2020-03-05`);
    if (i <= 3) deathRows.push(`${i},2020-03-04`);
  }
  const bundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', visitRows.join('\n')),
    makeFile('DEATH.csv', deathRows.join('\n')),
    makeFile('COST.csv', costRows.join('\n')),
  ]);
  const util = runUtilizationProfile(bundle, { readmissionWindowDays: 30, minCellCount: 5 });
  // M3: Person 1 contributes 32 days; persons 2..3 contribute 64 days each; persons 4..43 contribute 366 days each
  const expectedPy = (32 + 2 * 64 + 40 * 366) / 365.25;
  assert.ok(Math.abs(util.details.personYears - expectedPy) < 0.05, `Expected ~${expectedPy.toFixed(2)} PY, got ${util.details.personYears}`);
  // M5: Single costed visit must be suppressed (not $48,213.17 and not $0.00!)
  assert.equal(util.rows[0][10], '[suppressed]', 'Single costed visit must be suppressed');
  // M6: 43 - 40 = 3 excluded stays -> eligibleDischarges must be suppressed so 3 cannot be recovered
  assert.equal(util.details.eligibleDischarges, '[suppressed]');
  assert.equal(util.details.inHospitalDeathsExcluded, '[suppressed]');

  // M4: With >=5 costed visits having empty total_paid and non-empty total_charge, median_cost reflects total_charge (not 0.00)
  for (let i = 4; i <= 9; i += 1) costRows.push(`${i},${i},Visit,,1000`);
  const bundle2 = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', visitRows.join('\n')),
    makeFile('DEATH.csv', deathRows.join('\n')),
    makeFile('COST.csv', costRows.join('\n')),
  ]);
  const util2 = runUtilizationProfile(bundle2, { readmissionWindowDays: 30, minCellCount: 5 });
  assert.equal(util2.rows[0][10], '1000.00', 'Empty total_paid must fall back to total_charge rather than 0.00');
  assert.equal(util2.details.costColumnUsed, 'total_charge');

  // Coverage-first readmission symmetry & missing observation_period exclusion:
  // 100 people with an in-obs non-readmitted stay + an out-of-obs stay (20 followed by out-of-obs readmission) -> 0/100 = 0%, NOT 20/120!
  const symByP = new Map();
  const symObs = new Map();
  for (let i = 1; i <= 100; i += 1) {
    symObs.set(String(i), [[100, 300]]);
    const stays = [{ startDay: 120, endDay: 125 }, { startDay: 400, endDay: 405 }];
    if (i <= 20) stays.push({ startDay: 415, endDay: 420 });
    symByP.set(String(i), stays);
  }
  const symRd = computeReadmissions(symByP, new Map(), 30, symObs);
  assert.equal(symRd.eligibleDischarges, 100, 'Out-of-observation discharges must be excluded symmetrically even when followed by readmission');
  assert.equal(symRd.readmissions, 0);
  assert.equal(symRd.rate, 0);

  // Patients with no observation_period row when observation_period is loaded are excluded (10 eligible, 10 excluded)
  const b9ByP = new Map();
  const b9Obs = new Map();
  for (let i = 1; i <= 20; i += 1) {
    b9ByP.set(String(i), [{ startDay: 100, endDay: 105 }]);
    if (i <= 10) b9Obs.set(String(i), [[0, 365]]);
  }
  const b9Rd = computeReadmissions(b9ByP, new Map(), 30, b9Obs);
  assert.equal(b9Rd.eligibleDischarges, 10);
  assert.equal(b9Rd.insufficientFollowUpExcluded, 10);

  // Mixed cost columns: total_paid populated on rows 1..10 (100) and only total_charge on rows 11..20 (5000) -> uses total_paid only, median 100.00
  const mixObs = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const mixVis = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date'];
  const mixCost = ['cost_id,cost_event_id,cost_domain_id,total_paid,total_charge'];
  for (let i = 1; i <= 20; i += 1) {
    mixObs.push(`${i},${i},2020-01-01,2020-12-31`);
    mixVis.push(`${i},${i},9201,2020-02-01,2020-02-04`);
    mixCost.push(i <= 10 ? `${i},${i},Visit,100,5000` : `${i},${i},Visit,,5000`);
  }
  const mixBundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', mixObs.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', mixVis.join('\n')),
    makeFile('COST.csv', mixCost.join('\n')),
  ]);
  const mixUtil = runUtilizationProfile(mixBundle, { minCellCount: 5 });
  assert.equal(mixUtil.details.costColumnUsed, 'total_paid');
  assert.equal(mixUtil.rows[0][10], '100.00');
});
