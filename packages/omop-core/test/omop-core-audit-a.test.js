import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runSyntheticGen } from '../src/synthetic-gen.js';
import { runSyntheticEval } from '../src/synthetic-eval.js';
import { runOmopSketch } from '../src/sketch.js';
import { scrubClinicalNoteText } from '../src/note-deid.js';
import { runDisclosureAudit } from '../src/disclosure.js';
import { runAchillesExplorer } from '../src/achilles.js';
import { computeAalenJohansen, runSurvivalAnalysis } from '../src/survival.js';
import { buildOmopCohort } from '../src/cohort.js';
import { formatNumber, formatOmopTableCell, formatPValue } from '../src/privacy.js';
import { runSccsAnalysis } from '../src/sccs.js';
import { runMetaCalibration } from '../src/meta-calibration.js';
import { runPropensityBalance } from '../src/propensity.js';
import { buildPatientTimeline } from '../src/patient.js';
import { runCohortDiagnostics } from '../src/diagnostics.js';
import { runPhenotypeEvaluation } from '../src/phenotype-eval.js';
import { runCohortOverlap } from '../src/cohort-overlap.js';
import { runNetworkAggregator } from '../src/network-aggregator.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function makeZipFile(name, entries) {
  const mapped = {};
  for (const [k, v] of Object.entries(entries)) {
    mapped[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  const bytes = zipSync(mapped, { level: 6 });
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeTable(columns, rows) {
  return { columns, rows, rowCount: rows.length };
}

test('synthetic-gen preserves shifted MIMIC-style epoch, multi-month durations, TIME_GAP tokens and passes Eval + Sketch', async () => {
  // 100 patients spread 1-per-year across 2110..2209 (zero single years have >= 5 patients!)
  const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const visits = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const drugs = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id'];
  const procs = ['procedure_occurrence_id,person_id,procedure_concept_id,procedure_date,procedure_type_concept_id'];

  let vid = 1;
  let cid = 1;
  let did = 1;
  let pid = 1;
  for (let i = 1; i <= 100; i += 1) {
    const startYear = 2109 + i; // unique calendar year 2110..2209
    const age = 35 + (i % 45);
    const yob = startYear - age;
    const gender = i % 2 === 0 ? 8532 : 8507;
    const durMonths = 4 + (i % 18); // 4..21 months duration
    const startMs = Date.UTC(startYear, (i % 12), 1 + (i % 20));
    const endMs = startMs + durMonths * 30 * 86_400_000;
    const startIso = new Date(startMs).toISOString().slice(0, 10);
    const endIso = new Date(endMs).toISOString().slice(0, 10);
    persons.push(`${i},${gender},${yob},8527,38003564`);
    ops.push(`${i},${i},${startIso},${endIso},32817`);

    const nEvents = 15 + (i % 55); // exceeds legacy 40 cap to test budget-aware cap
    for (let k = 0; k < 2 + (i % 5); k += 1) {
      const evIso = new Date(startMs + Math.floor((k / 6) * (endMs - startMs))).toISOString().slice(0, 10);
      visits.push(`${vid++},${i},9201,${evIso},${evIso},32817`);
    }
    for (let k = 0; k < nEvents; k += 1) {
      const evIso = new Date(startMs + Math.floor((k / nEvents) * (endMs - startMs))).toISOString().slice(0, 10);
      conds.push(`${cid++},${i},${k % 2 === 0 ? 320128 : 201826},${evIso},${evIso},32817`);
      drugs.push(`${did++},${i},${k % 2 === 0 ? 1118084 : 1125315},${evIso},${evIso},32817`);
      if (k % 2 === 0) procs.push(`${pid++},${i},4214956,${evIso},32817`);
    }
  }

  const refBundle = await loadOmopFiles([makeZipFile('mimic_shifted.zip', {
    'person.csv': `${persons.join('\n')}\n`,
    'observation_period.csv': `${ops.join('\n')}\n`,
    'visit_occurrence.csv': `${visits.join('\n')}\n`,
    'condition_occurrence.csv': `${conds.join('\n')}\n`,
    'drug_exposure.csv': `${drugs.join('\n')}\n`,
    'procedure_occurrence.csv': `${procs.join('\n')}\n`,
  })]);

  const gen = runSyntheticGen(refBundle, {
    targetPersons: 150,
    targetCdmVersion: '5.5',
    privacyNoise: 'medium',
    maxTokensPerPatient: 64,
    minCellCount: 5,
    seed: 2026,
  });

  const synBundle = await loadOmopFiles([{
    name: 'syn_mimic.zip',
    arrayBuffer: async () => gen.syntheticZipBytes.buffer.slice(gen.syntheticZipBytes.byteOffset, gen.syntheticZipBytes.byteOffset + gen.syntheticZipBytes.byteLength),
  }]);

  // Every synthetic obs_start must remain in the shifted 2110..2210 epoch (never collapsed to 2024-12-31!)
  const opCols = synBundle.tables.observation_period.columns;
  const sIdx = opCols.indexOf('observation_period_start_date');
  const eIdx = opCols.indexOf('observation_period_end_date');
  const durations = [];
  for (const r of synBundle.tables.observation_period.rows) {
    const startStr = String(r[sIdx]);
    const endStr = String(r[eIdx]);
    assert.ok(startStr >= '2110-01-01' && startStr <= '2210-12-31', `Shifted obs_start ${startStr} fell outside 2110..2210`);
    assert.ok(endStr >= startStr, `obs_end ${endStr} preceded obs_start ${startStr}`);
    durations.push(Math.round((Date.parse(endStr) - Date.parse(startStr)) / 86_400_000) + 1);
  }
  const medianDur = durations.slice().sort((a, b) => a - b)[Math.floor(durations.length / 2)];
  assert.ok(medianDur > 180, `Expected multi-month median duration (>180d), got ${medianDur}d`);

  // MEDS vocabulary must include TIME_GAP tokens
  const vocab = JSON.parse(gen.tokenVocabJson);
  const gapTokens = vocab.tokens.filter(t => t.domain === 'TIME_GAP');
  assert.ok(gapTokens.length >= 2, `Expected >=2 TIME_GAP token types, got ${gapTokens.length}`);

  // Round-trip Synthetic Evaluator + OmopSketch readiness
  const ev = runSyntheticEval({ syntheticPair: { refBundle, synBundle, refLabel: 'ShiftedRef', synLabel: 'Syn' } }, { minCellCount: 5 });
  assert.ok(ev.details.marginalFidelity.obsDaysKs < 0.25, `Expected obsDaysKs < 0.25, got ${ev.details.marginalFidelity.obsDaysKs}`);
  assert.ok(ev.details.utility.discriminatorAuroc < 0.80, `Expected AUROC < 0.80 (not 1.0 collapse), got ${ev.details.utility.discriminatorAuroc}`);
  const sketch = runOmopSketch(synBundle, { minCellCount: 5 });
  assert.equal(sketch.details.overallReadiness, 'PASS');

  // Also check fallback path when n < 2*kBound and no single year reaches kBound: must NOT collapse to 1-day 2024-12-31!
  const fbPersons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const fbOps = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  for (let i = 1; i <= 14; i += 1) {
    fbPersons.push(`${i},${i % 2 === 0 ? 8532 : 8507},${2060 + i},8527,38003564`);
    fbOps.push(`${i},${i},${2110 + i}-01-01,${2111 + i}-06-01,32817`);
  }
  const fbBundle = await loadOmopFiles([makeZipFile('fallback_small_k.zip', {
    'person.csv': `${fbPersons.join('\n')}\n`,
    'observation_period.csv': `${fbOps.join('\n')}\n`,
  })]);
  const fbGen = runSyntheticGen(fbBundle, { targetPersons: 30, minCellCount: 10, seed: 7 });
  const fbSyn = await loadOmopFiles([{
    name: 'fb_syn.zip',
    arrayBuffer: async () => fbGen.syntheticZipBytes.buffer.slice(fbGen.syntheticZipBytes.byteOffset, fbGen.syntheticZipBytes.byteOffset + fbGen.syntheticZipBytes.byteLength),
  }]);
  const fbOpCols = fbSyn.tables.observation_period.columns;
  const fbDurs = fbSyn.tables.observation_period.rows.map(r => (
    Math.round((Date.parse(String(r[fbOpCols.indexOf('observation_period_end_date')])) - Date.parse(String(r[fbOpCols.indexOf('observation_period_start_date')]))) / 86_400_000) + 1
  ));
  assert.ok(fbDurs.every(d => d > 30), `Fallback obs periods must preserve multi-month durations, got min ${Math.min(...fbDurs)}d`);
});

test('note-deid catches names preceded by capitalized prefixes without breaking clinical eponyms', () => {
  const clinicalNote = 'Patient John Smith (MRN: 123456, SSN 123-45-6789) is a 92-year-old seen by Dr. Alice Carter on 03/15/2024. Call 617-555-1234 or john.smith@example.org.';
  const scrubbed = scrubClinicalNoteText(clinicalNote);
  assert.ok(!scrubbed.scrubbed.includes('John Smith'), `Must redact John Smith after Patient prefix: ${scrubbed.scrubbed}`);
  assert.ok(!scrubbed.scrubbed.includes('Alice Carter'), `Must redact Dr. Alice Carter: ${scrubbed.scrubbed}`);
  assert.ok(scrubbed.scrubbed.startsWith('Patient [REDACTED_NAME]'), `Must preserve Patient prefix: ${scrubbed.scrubbed}`);
  assert.ok(scrubbed.scrubbed.includes('[REDACTED_MRN]') && scrubbed.scrubbed.includes('[REDACTED_SSN]'));
  assert.ok(scrubbed.scrubbed.includes('[REDACTED_AGE_90+]') && scrubbed.scrubbed.includes('[REDACTED_DATE]'));
  assert.ok(scrubbed.scrubbed.includes('[REDACTED_PHONE]') && scrubbed.scrubbed.includes('[REDACTED_EMAIL]'));

  const prefixedCases = [
    ['Subject Jane Q. Doe presented with dyspnea.', 'Jane', 'Subject [REDACTED_NAME]'],
    ['Today Mary Johnson reported chest pain.', 'Mary', 'Today [REDACTED_NAME]'],
    ['Per Robert Brown the medication was paused.', 'Robert', 'Per [REDACTED_NAME]'],
    ['Husband David Wilson called the clinic.', 'David', 'Husband [REDACTED_NAME]'],
    ['Mother Sarah Miller accompanied the patient.', 'Sarah', 'Mother [REDACTED_NAME]'],
    ['Per Frank Blood John Smith was discharged.', 'John Smith', 'Per Frank Blood [REDACTED_NAME]'],
    ['Mr. Thomas Davis and Mrs. Susan Clark visited.', 'Thomas', '[REDACTED_NAME]'],
    ['Ms. Emily Lewis reviewed with Prof. William Harris.', 'William', '[REDACTED_NAME]'],
  ];
  for (const [input, secret, expectedSnippet] of prefixedCases) {
    const out = scrubClinicalNoteText(input).scrubbed;
    assert.ok(!out.includes(secret), `Failed to redact "${secret}" in "${input}" -> "${out}"`);
    assert.ok(out.includes(expectedSnippet), `Expected "${expectedSnippet}" in "${out}"`);
  }

  // Prefixed clinical eponyms must NOT be falsely redacted
  const safeClinical = [
    'Patient Austin Flint murmur heard on cardiac exam.',
    'Today Charles Bonnet syndrome suspected.',
    'Per Frank Blood noted in specimen.',
    'Subject Rose Bengal stain positive.',
  ];
  for (const phrase of safeClinical) {
    const out = scrubClinicalNoteText(phrase);
    assert.equal(out.phiCount, 0, `False positive on "${phrase}" -> "${out.scrubbed}"`);
    assert.equal(out.scrubbed, phrase);
  }
});

test('disclosure audit clamps top-coded age>89 observation_period dates so true birth year never leaks', async () => {
  const refYear = new Date().getUTCFullYear();
  const topCodedYob = refYear - 90;
  const ancientYob = refYear - 114; // e.g. 1912 in 2026
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
      `1,8532,${ancientYob},8527,38003564`, // top-coded with obs starting at birth!
      `2,8507,${ancientYob},8527,38003564`, // top-coded with obs ending before topCodedYob!
      `3,8532,${refYear - 95},8527,38003564`, // top-coded with modern obs 2018..2023 (duration preserved)
      ...Array.from({ length: 12 }, (_, i) => `${i + 4},${i % 2 === 0 ? 8532 : 8507},1970,8527,38003564`),
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      `1,1,${ancientYob}-08-20,2019-05-01,32817`,
      `2,2,${ancientYob}-03-10,${topCodedYob - 2}-06-15,32817`,
      '3,3,2018-01-01,2023-12-31,32817',
      ...Array.from({ length: 12 }, (_, i) => `${i + 4},${i + 4},2018-01-01,2023-12-31,32817`),
    ].join('\n')),
  ]);

  const audit = runDisclosureAudit(bundle, {
    kThreshold: 5,
    minCellCount: 5,
    generalizeBirthYear: true,
    maxDateShiftDays: 30,
    randomSeed: 42,
  });

  // Never leak ancient birth year anywhere in de-identified person or observation_period CSVs
  assert.ok(!audit.deidPersonCsv.includes(String(ancientYob)));
  assert.ok(!audit.deidObsCsv.includes(String(ancientYob)), 'deid_observation_period must never leak pre-top-code birth year');

  const yobByNewId = new Map(
    audit.deidPersonCsv.trim().split('\n').slice(1).map(l => {
      const cols = l.split(',');
      return [cols[0], Number(cols[2])];
    }),
  );
  const obsLines = audit.deidObsCsv.trim().split('\n').slice(1).map(l => l.split(','));
  assert.equal(obsLines.length, 14, 'Wholly pre-birth period for person 2 must be dropped instead of emitting a duplicate 1-day period');
  let foundClampedToTopCode = false;
  let foundPreserved2190 = false;
  for (const cols of obsLines) {
    const deidYob = yobByNewId.get(cols[1]);
    const startDate = cols[2];
    const endDate = cols[3];
    assert.ok(startDate >= `${deidYob}-01-01`, `obs_start ${startDate} preceded deid year_of_birth ${deidYob}`);
    assert.ok(endDate >= startDate, `obs_end ${endDate} preceded obs_start ${startDate}`);
    if (deidYob === topCodedYob && startDate === `${topCodedYob}-01-01`) foundClampedToTopCode = true;
    const dur = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000);
    if (deidYob === topCodedYob && dur === 2190) foundPreserved2190 = true;
  }
  assert.ok(foundClampedToTopCode, 'Expected top-coded birth-start obs to clamp cleanly to topCodedYob-01-01');
  assert.ok(foundPreserved2190, 'Expected post-top-code obs period (2018..2023) to preserve exact 2190d duration');
});

test('Achilles inner-joins observation_period and clinical domains to valid person_ids and formats Analysis 3 birth years without commas', async () => {
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i % 2 === 0 ? 8532 : 8507},${1950 + i * 3},8527`),
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      // 10 valid persons: 2000-01-01..2020-01-01 (~7,305 days each)
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},2000-01-01,2020-01-01,32817`),
      // 15 orphan observation_period rows NOT in person table (~365 days each, would distort median & inflate Analysis 109 to 250%!)
      ...Array.from({ length: 15 }, (_, i) => `${i + 101},${i + 101},2019-01-01,2019-12-31,32817`),
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
      ...Array.from({ length: 10 }, (_, i) => `${i + 1},${i + 1},80180,2019-05-01`),
      ...Array.from({ length: 15 }, (_, i) => `${i + 101},${i + 101},80180,2019-05-01`),
    ].join('\n')),
  ]);

  const res = runAchillesExplorer(bundle, { focusDomain: 'Condition', minCellCount: 0 });
  const dist105 = res.details.table.rows.find(r => r[0] === 105);
  assert.equal(dist105[2], '10', 'Analysis 105 N must exclude orphan observation_period rows');
  assert.ok(dist105[5] > 7000, `Analysis 105 median must reflect valid persons (~7305d), got ${dist105[5]}`);

  const a109_2019 = res.rows.find(r => r[0] === 109 && r[2] === '2019');
  assert.equal(a109_2019[4], '10', 'Analysis 109 count must exclude orphans');
  assert.equal(a109_2019[5], '100.0%', 'Analysis 109 share must never exceed 100%');

  const a400 = res.rows.find(r => r[0] === 400 && r[2] === '80180');
  assert.equal(a400[4], '10', 'Analysis 400 must exclude orphan person_ids');
  assert.equal(a400[5], '100.0%');

  // Analysis 3 birth-year quantiles must format without thousands commas while Analysis 105 durations keep commas
  const dist3 = res.details.table.rows.find(r => r[0] === 3);
  assert.equal(formatOmopTableCell(dist3[3], 'Min'), '1950');
  assert.equal(formatOmopTableCell(dist3[5], 'Median'), '1964');
  assert.equal(formatOmopTableCell(dist3[7], 'Max'), '1977');
  assert.equal(formatOmopTableCell(dist105[5], 'Median'), '7,305');
});

test('survival preserves atRisk at horizon before administrative censoring and emits 4-decimal p-values', async () => {
  // 100 subjects: 20 events at day 30, 80 administratively censored at horizon day 365
  const aj = computeAalenJohansen([
    ...Array.from({ length: 20 }, () => ({ time: 30, status: 1 })),
    ...Array.from({ length: 80 }, () => ({ time: 365, status: 0 })),
  ], 365);
  const lastPt = aj.points[aj.points.length - 1];
  assert.equal(lastPt.t, 365);
  assert.equal(lastPt.atRisk, 80, 'Horizon point must record atRisk=80 BEFORE subtracting Day-365 administrative censoring');

  // When all subjects exit strictly before horizon, horizon atRisk is genuinely 0
  const ajEmptyEnd = computeAalenJohansen([
    { time: 10, status: 1 },
    { time: 50, status: 0 },
  ], 365);
  assert.equal(ajEmptyEnd.points[ajEmptyEnd.points.length - 1].atRisk, 0);

  // Full survival run producing 0.0001 <= p < 0.005 so p_value formatting is tested end-to-end
  const pRows = ['person_id,gender_concept_id,year_of_birth'];
  const oRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const eRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const cRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  let cid = 1;
  for (let i = 1; i <= 200; i += 1) {
    const isTarget = i <= 100;
    pRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1955 + (i % 25)}`);
    oRows.push(`${i},${i},2018-01-01,2023-12-31`);
    eRows.push(`${i},${i},${isTarget ? 1118084 : 1124300},2020-01-01,2020-06-01`);
    if (isTarget && i <= 32) {
      cRows.push(`${cid++},${i},192671,2020-02-15`);
    } else if (!isTarget && i <= 114) {
      cRows.push(`${cid++},${i},192671,2020-03-15`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', pRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', oRows.join('\n')),
    makeFile('DRUG_ERA.csv', eRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', cRows.join('\n')),
  ]);
  const surv = runSurvivalAnalysis(bundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    followUpDays: 365,
    adjustCovariates: false,
    minCellCount: 5,
  });

  const day365Row = surv.details.table.rows.find(r => r[0] === 365);
  assert.equal(day365Row[1], '68', 'Target at_risk at Day 365 must be 68 (100 - 32 events), not 0');
  assert.equal(day365Row[4], '86', 'Comparator at_risk at Day 365 must be 86 (100 - 14 events), not 0');

  const unadjP = surv.rows[0][7];
  assert.equal(typeof unadjP, 'string', 'p_value cell must be a 4-decimal string (never truncated to 0.00)');
  assert.match(unadjP, /^0\.00\d\d$/);
  assert.equal(formatOmopTableCell(unadjP, 'p_value'), unadjP);
});

test('cohort builder ignores manual sidebar minAge/maxAge for verbatim Circe JSON unless Circe specifies age criteria', async () => {
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth',
      '1,8532,2012', // age 8 in 2020 (pediatric!)
      '2,8507,2006', // age 14 in 2020 (pediatric!)
      '3,8532,1980', // age 40 in 2020
      '4,8507,1950', // age 70 in 2020
    ].join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date',
      '1,1,2018-01-01,2023-12-31',
      '2,2,2018-01-01,2023-12-31',
      '3,3,2018-01-01,2023-12-31',
      '4,4,2018-01-01,2023-12-31',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      '1,1,1125315,2020-01-10,2020-01-24',
      '2,2,1125315,2020-02-10,2020-02-24',
      '3,3,1125315,2020-03-10,2020-03-24',
      '4,4,1125315,2020-04-10,2020-04-24',
    ].join('\n')),
  ]);

  const unrestrictedCirce = {
    ConceptSets: [{ id: 0, name: 'Acetaminophen', expression: { items: [{ concept: { CONCEPT_ID: 1125315 }, includeDescendants: true, isExcluded: false }] } }],
    PrimaryCriteria: { CriteriaList: [{ DrugExposure: { CodesetId: 0 } }], ObservationWindow: { PriorDays: 0, PostDays: 0 }, PrimaryCriteriaLimit: { Type: 'First' } },
  };
  const resCirce = buildOmopCohort(
    { ...bundle, jsonArtifacts: [{ name: 'acet.json', data: unrestrictedCirce }] },
    { cohortDefinitionId: 4, minAge: 18, maxAge: 120 },
  );
  assert.equal(resCirce.count, 4, 'Verbatim Circe without age criteria must keep pediatric subjects even when sidebar minAge=18');
  assert.ok(!resCirce.sql.includes('BETWEEN 18 AND 120'), 'Unrestricted Circe SQL must not inject sidebar age filter');

  // Circe JSON WITH explicit DemographicCriteriaList age bounds (20..65) must enforce Circe bounds (keeps only person 3)
  const boundedCirce = {
    ...unrestrictedCirce,
    AdditionalCriteria: {
      Type: 'ALL',
      CriteriaList: [],
      DemographicCriteriaList: [{ Age: { Value: 20, Extent: 65, Op: 'bt' } }],
      Groups: [],
    },
  };
  const resBounded = buildOmopCohort(
    { ...bundle, jsonArtifacts: [{ name: 'acet_20_65.json', data: boundedCirce }] },
    { cohortDefinitionId: 4, minAge: 18, maxAge: 120 },
  );
  assert.deepEqual(resBounded.rows.map(r => r[1]), ['3']);
  assert.ok(!resBounded.details.warnings.some(w => /AdditionalCriteria/i.test(w)), 'Supported pure-age AdditionalCriteria must not emit false unsupported warning');
  assert.match(resBounded.sql, /BETWEEN 20 AND 65/);
});

test('privacy formatters, SCCS and meta-calibration preserve 4-decimal p-values and raw year/ID columns', async () => {
  assert.equal(formatOmopTableCell(1908, 'min_yob'), '1908');
  assert.equal(formatOmopTableCell(2024, 'max_yob'), '2024');
  assert.equal(formatOmopTableCell(1975, 'index_year'), '1975');
  assert.equal(formatOmopTableCell(40498.7, 'person_years'), '40,498.70');
  assert.equal(formatOmopTableCell(1234.5, 'person_id'), '1234.50');
  assert.equal(formatOmopTableCell(12, 'rate', { fixedDecimals: true }), '12.00');
  assert.equal(formatNumber(1234.5, 2, { fixed: true, group: true }), '1,234.50');
  assert.equal(formatPValue(0.00001), '<0.0001');
  assert.equal(formatPValue(0.0001), '0.0001');
  assert.equal(formatPValue(0.0044), '0.0044');
  assert.equal(formatPValue(null), '—');
  assert.equal(formatPValue(NaN), '—');

  // SCCS p-value in [0.0001, 0.005)
  const sccsObs = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const sccsEra = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const sccsCond = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  for (let i = 1; i <= 40; i += 1) {
    sccsObs.push(`${i},${i},2020-01-01,2020-12-31`);
    sccsEra.push(`${i},${i},1118084,2020-06-01,2020-07-30`); // 60d exposed vs 306d baseline
    sccsCond.push(`${i},${i},192671,${i <= 14 ? '2020-06-15' : '2020-02-15'}`);
  }
  const sccsRes = runSccsAnalysis(await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', sccsObs.join('\n')),
    makeFile('DRUG_ERA.csv', sccsEra.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', sccsCond.join('\n')),
  ]), { exposureConceptIds: '1118084', outcomeConceptIds: '192671', minCellCount: 5 });
  const sccsP = sccsRes.rows[1][6];
  assert.equal(typeof sccsP, 'string');
  assert.match(sccsP, /^0\.00\d\d$/);
  assert.equal(formatOmopTableCell(sccsP, 'p_value'), sccsP);

  // Meta-calibration p-value in [0.0001, 0.005)
  const metaBundle = await loadOmopFiles([
    makeFile('est.csv', [
      'site,estimate_type,outcome_name,log_rr,se_log_rr',
      'SiteA,target,GI Bleed,0.40,0.14',
      'SiteB,target,GI Bleed,0.38,0.14',
    ].join('\n')),
  ]);
  const metaRes = runMetaCalibration(metaBundle, { minCellCount: 0 });
  const siteAP = metaRes.rows[0][8];
  assert.equal(typeof siteAP, 'string');
  assert.match(siteAP, /^0\.00\d\d$/);
  assert.equal(formatOmopTableCell(siteAP, 'p_value'), siteAP);
});

test('propensity 1:k matching reverse-matches asymmetric cohorts with fractional target weights and strong balance', () => {
  const personRows = [];
  const obsRows = [];
  const drugRows = [];
  const condRows = [];
  for (let i = 1; i <= 260; i += 1) {
    const isTarget = i <= 180; // 180 targets vs 80 controls (asymmetric!)
    const u = ((i * 37 + 13) % 100) / 100;
    const female = isTarget ? (u < 0.62 ? 1 : 0) : (u < 0.42 ? 1 : 0);
    const yob = isTarget ? 1948 + (i % 34) : 1954 + (i % 34);
    personRows.push([i, female ? 8532 : 8507, yob, 8527, 38003564]);
    obsRows.push([i, i, `${isTarget ? 2011 + (i % 5) : 2012 + (i % 5)}-01-01`, '2022-12-31']);
    drugRows.push([i, i, isTarget ? 1118084 : 1124300, '2018-06-01', '2018-07-01']);
    if ((isTarget && i % 3 === 0) || (!isTarget && i % 5 === 0)) condRows.push([i * 10, i, 80180, '2018-01-15']);
  }
  const bundle = {
    tableNames: ['person', 'observation_period', 'drug_era', 'condition_occurrence'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], personRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], obsRows),
      drug_era: makeTable(['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date'], drugRows),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], condRows),
    },
  };

  const res1to1 = runPropensityBalance(bundle, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', method: 'match_1_to_1', caliperSd: 0.2, minCellCount: 0 });
  const res1to2 = runPropensityBalance(bundle, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', method: 'match_1_to_k', matchRatio: 2, caliperSd: 0.2, minCellCount: 0 });

  assert.equal(res1to2.details.reverseMatched, true, '1:2 with fewer controls than targets must reverse-match');
  assert.ok(Number(res1to2.details.retainedTarget) > Number(res1to2.details.retainedComparator), 'Reverse 1:2 must retain >1 target per control');
  assert.ok(res1to2.details.essTarget > res1to1.details.essTarget, 'Reverse 1:2 must improve target effective sample size over 1:1');
  assert.equal(res1to2.details.imbalancedAfter, 0, 'All covariates must stay balanced (|SMD| <= 0.1) under reverse 1:2');
  const targetWeights = res1to2.rows.filter(r => r[2] === 1).map(r => r[6]);
  assert.ok(targetWeights.some(w => Math.abs(w - 0.5) < 1e-6), 'Reverse 1:2 must assign weight 0.5 to targets in 2:1 strata');
  assert.ok(res1to2.rows.filter(r => r[2] === 0).every(r => r[6] === 1), 'Reverse 1:2 anchor comparators must have weight 1');
});

test('patient caption, imported diagnostics plot/tableLabel, phenotype KPI, cohort-overlap table, network focusOutcome and sketch minCellCount=0', async () => {
  // 1. Patient Day 0 resolves concept name
  const ptBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1965\n'),
    makeFile('DRUG_ERA.csv', 'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date\n1,1,1118084,2020-01-15,2020-04-15\n'),
    makeFile('CONCEPT.csv', 'concept_id,concept_name\n1118084,celecoxib\n'),
  ]);
  const ptRes = buildPatientTimeline(ptBundle, { personId: '1', indexConceptId: '1118084' });
  assert.ok(ptRes.note.includes('Day 0 = celecoxib (1118084)'), `Expected resolved concept name in note, got: ${ptRes.note}`);
  assert.ok(!ptRes.note.includes('concept_1118084'));

  // 2. Imported CohortDiagnostics emits hbar plot & tableLabel (and skips suppressed rows from plot)
  const diagRes = runCohortDiagnostics({
    tables: {
      cohort_count: makeTable(['cohort_id', 'cohort_subjects', 'cohort_entries'], [['1', '1800', '1800'], ['2', '-5', '-5']]),
      incidence_rate: makeTable(
        ['cohort_id', 'age_group', 'gender', 'cohort_count', 'person_years', 'incidence_rate'],
        [
          ['1', '50-64', 'Female', '120', '2000.0', '60.0'],
          ['1', '65-79', 'Male', '90', '1800.0', '50.0'],
          ['1', '<30', 'Female', '-5', '500.0', '4.0'],
        ],
      ),
    },
  }, { minCellCount: 5 });
  assert.equal(diagRes.tableLabel, 'Imported CohortDiagnostics summary');
  assert.equal(diagRes.plot?.kind, 'hbar');
  assert.equal(diagRes.plot.items.length, 2, 'Suppressed negative-count stratum must be excluded from imported plot');

  // 3. Phenotype Reference Mode KPI avoids snake_case overflow while note retains full table name
  const phRes = runPhenotypeEvaluation({
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], Array.from({ length: 40 }, (_, i) => [String(i + 1), '8532', '1970'])),
      condition_occurrence: makeTable(
        ['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'],
        [
          ...Array.from({ length: 15 }, (_, i) => [String(i + 1), String(i + 1), '80180', '2020-01-01']),
          ...Array.from({ length: 12 }, (_, i) => [String(i + 100), String(i + 1), '192671', '2020-01-05']),
          ...Array.from({ length: 8 }, (_, i) => [String(i + 200), String(i + 20), '192671', '2020-01-05']),
        ],
      ),
    },
  }, { candidateDomain: 'condition_occurrence', candidateConceptIds: '80180', referenceDomain: 'condition_occurrence', referenceConceptIds: '192671', minCellCount: 0 });
  assert.equal(phRes.stats['Reference Mode'], 'Independent (condition)');
  assert.ok(phRes.note.includes('condition_occurrence'));

  // 4. Cohort overlap exposes pairwise Jaccard table in details.table & accurate plot title
  const ovRes = runCohortOverlap({
    tables: {
      cohort: makeTable(
        ['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date'],
        [
          ...Array.from({ length: 20 }, (_, i) => ['1', String(i + 1), '2023-01-01', '2023-06-01']),
          ...Array.from({ length: 10 }, (_, i) => ['2', String(i + 11), '2023-01-01', '2023-06-01']),
          ...Array.from({ length: 10 }, (_, i) => ['2', String(i + 21), '2023-01-01', '2023-06-01']),
        ],
      ),
      cohort_definition: makeTable(['cohort_definition_id', 'cohort_definition_name'], [['1', 'Celecoxib'], ['2', 'GI Bleed']]),
    },
  }, { minCellCount: 5 });
  assert.equal(ovRes.plot.title, 'Exclusive Cohort Intersections (2 cohorts)');
  assert.ok(ovRes.details.table && ovRes.details.table.rows.length === 1);
  assert.equal(ovRes.details.table.rows[0][6], '0.333');

  // 5. Network aggregator normalizes apostrophes/punctuation in focusOutcome
  const netRes = runNetworkAggregator({
    tables: {
      aesi: makeTable(
        ['site', 'outcome_name', 'log_rr', 'se_log_rr'],
        [
          ['SiteA', 'Appendicitis', '0.02', '0.10'],
          ['SiteB', 'Appendicitis', '-0.04', '0.12'],
          ['SiteA', 'Bells palsy', '0.95', '0.15'],
          ['SiteB', 'Bells palsy', '0.88', '0.14'],
        ],
      ),
    },
  }, { analysisMode: 'effect_estimates', model: 'random', focusOutcome: "Bell's palsy" });
  assert.equal(netRes.details.primaryKey, 'Bells palsy');
  assert.equal(netRes.plot.title, 'Network Forest Plot: Bells palsy');

  // 6. OmopSketch minCellCount=0 never prints '(<0)'
  const skRes = runOmopSketch({
    cdmVersion: 'v5.4',
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], [['1', '8532', '1970'], ['2', '8507', '1980']]),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], [['1', '1', '2020-01-01', '2022-01-01'], ['2', '2', '2020-01-01', '2022-01-01']]),
    },
  }, { minCellCount: 0 });
  assert.ok(!skRes.note.includes('(<0)'), `Sketch note must not contain "(<0)": ${skRes.note}`);
  assert.ok(skRes.note.includes('minCellCount = 0'));
});
