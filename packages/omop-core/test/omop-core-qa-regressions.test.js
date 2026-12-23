import test from 'node:test';
import assert from 'node:assert/strict';
import { runDisclosureAudit } from '../src/disclosure.js';
import { runPropensityBalance } from '../src/propensity.js';
import { fitSccsConditionalPoisson, runSccsAnalysis } from '../src/sccs.js';
import { mapSourceCodes } from '../src/code-mapper.js';
import { exploreVocabulary } from '../src/vocab.js';
import { buildOmopEras } from '../src/eras.js';
import { runNoteDeidAudit } from '../src/note-deid.js';
import { scanSourceSchema } from '../src/source-scan.js';
import { buildPatientTimeline } from '../src/patient.js';
import { formatOmopTableCell } from '../src/privacy.js';

function makeTable(columns, rows) {
  return { columns, rows, rowCount: rows.length };
}

test('disclosure audit generalizes exported deid_person birth years and avoids vocabulary UUID false positives', () => {
  const refYear = new Date().getUTCFullYear();
  const personRows = [];
  const sampleYears = [refYear - 95, refYear - 88, 1954, 1958, 1972, 1977, 1983, 1989];
  for (let i = 0; i < 40; i += 1) {
    const yob = sampleYears[i % sampleYears.length];
    personRows.push([i + 1, i % 2 === 0 ? 8532 : 8507, yob, 8527, 38003564, `uuid-row-${i}`]);
  }
  const bundle = {
    tableNames: ['person', 'vocabulary'],
    tables: {
      person: makeTable(
        ['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id', 'person_source_value'],
        personRows,
      ),
      vocabulary: makeTable(
        ['vocabulary_id', 'vocabulary_name', 'vocabulary_reference'],
        [
          ['SNOMED', 'SNOMED CT', '550e8400-e29b-41d4-a716-446655440000'],
          ['LOINC', 'LOINC', 'https://loinc.org'],
        ],
      ),
    },
  };

  const genRes = runDisclosureAudit(bundle, { generalizeBirthYear: true, kThreshold: 5, minCellCount: 5, randomSeed: 42 });
  const genYobs = new Set(genRes.deidPersonCsv.trim().split('\n').slice(1).map(l => Number(l.split(',')[2])));
  assert.ok(genYobs.has(refYear - 90), 'ages > 89 must be top-coded to refYear - 90');
  assert.ok(genYobs.has(Math.max(refYear - 89, Math.floor((refYear - 88) / 10) * 10)), 'age 88 must stay <= 89');
  assert.ok(genYobs.has(1950) && !genYobs.has(1954) && !genYobs.has(1958), 'decade generalization must apply to deid_person CSV');
  assert.ok(genYobs.has(1970) && !genYobs.has(1972) && !genYobs.has(1977), '1970s birth years must generalize to 1970');
  assert.equal(genRes.rows.filter(r => r[2] === 'vocabulary').length, 0, 'vocabulary_reference UUID must not be flagged as subject PHI');

  const exactRes = runDisclosureAudit(bundle, { generalizeBirthYear: false, kThreshold: 5, minCellCount: 5, randomSeed: 42 });
  const exactYobs = new Set(exactRes.deidPersonCsv.trim().split('\n').slice(1).map(l => Number(l.split(',')[2])));
  assert.ok(exactYobs.has(1954) && exactYobs.has(1958), 'exact birth years <=89 must remain when generalizeBirthYear is false');
  assert.ok(!exactYobs.has(refYear - 95) && exactYobs.has(refYear - 90), 'ages > 89 stay top-coded even when generalizeBirthYear is false');

  // Emails in vocabulary table must still be caught (only uuid_identifier is skipped on metadata tables)
  const emailBundle = {
    tableNames: ['person', 'vocabulary'],
    tables: {
      person: bundle.tables.person,
      vocabulary: makeTable(
        ['vocabulary_id', 'vocabulary_name', 'vocabulary_reference'],
        [['CUSTOM', 'Custom', 'admin.contact@hospital.org']],
      ),
    },
  };
  const emailRes = runDisclosureAudit(emailBundle, { minCellCount: 0, randomSeed: 1 });
  assert.ok(emailRes.rows.some(r => r[2] === 'vocabulary' && /email/i.test(r[1])), 'real email in metadata table must still be flagged');
});

test('propensity 1:1 caliper matching balances asymmetric cohorts instead of depleting one PS tail', () => {
  const personRows = [];
  const obsRows = [];
  const drugRows = [];
  const condRows = [];

  // 180 targets vs 80 controls with realistic baseline confounding on age, sex and baseline condition count
  let pid = 1;
  for (let i = 0; i < 260; i += 1) {
    const isTarget = i < 180;
    const u = ((i * 37 + 13) % 100) / 100;
    const female = isTarget ? (u < 0.62 ? 1 : 0) : (u < 0.42 ? 1 : 0);
    const yob = isTarget ? 1948 + (i % 34) : 1954 + (i % 34);
    personRows.push([pid, female ? 8532 : 8507, yob, 8527, 38003564]);
    const obsYr = isTarget ? 2011 + (i % 5) : 2012 + (i % 5);
    obsRows.push([pid, pid, `${obsYr}-01-01`, '2022-12-31']);
    drugRows.push([pid, pid, isTarget ? 1118084 : 1124300, '2018-06-01', '2018-07-01']);
    if ((isTarget && i % 3 === 0) || (!isTarget && i % 5 === 0)) {
      condRows.push([pid * 10, pid, 80180, '2018-01-15']);
    }
    if (i % 7 === 0) {
      condRows.push([pid * 10 + 1, pid, 192671, '2018-09-01']);
    }
    pid += 1;
  }

  const bundle = {
    tableNames: ['person', 'observation_period', 'drug_era', 'condition_occurrence', 'concept'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id'], personRows),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], obsRows),
      drug_era: makeTable(['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date'], drugRows),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], condRows),
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [
          [1118084, 'celecoxib', 'Drug', 'RxNorm', 'Ingredient', 'S', '140587', ''],
          [1124300, 'diclofenac', 'Drug', 'RxNorm', 'Ingredient', 'S', '3355', ''],
          [80180, 'Osteoarthritis', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '396275006', ''],
          [192671, 'Gastrointestinal hemorrhage', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '74474003', ''],
        ],
      ),
    },
  };

  const res = runPropensityBalance(bundle, {
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '192671',
    method: 'match_1_to_1',
    caliperSd: 0.2,
    minCellCount: 0,
  });

  const [preStr, postStr] = String(res.stats['Max |SMD| (Pre → Post)']).split('→').map(s => Number(s.trim()));
  assert.ok(preStr > 0.2, `expected pre-match imbalance > 0.2, got ${preStr}`);
  assert.ok(postStr < 0.1, `expected post-match max |SMD| < 0.1, got ${postStr}`);
  assert.equal(res.details.imbalancedAfter, 0, 'all covariates should satisfy |SMD| <= 0.1 after 1:1 caliper match');
  assert.equal(res.details.reverseMatched, true, 'asymmetric 1:1 with controls < targets must record reverseMatched');
  assert.match(res.note, /allowReverseMatch/i);

  // Also test 1:1 when controls >= targets (swapping arms so target=80, control=180)
  const resFwd = runPropensityBalance(bundle, {
    targetConceptIds: '1124300',
    comparatorConceptIds: '1118084',
    outcomeConceptIds: '192671',
    method: 'match_1_to_1',
    caliperSd: 0.2,
    minCellCount: 0,
  });
  const [fwdPre, fwdPost] = String(resFwd.stats['Max |SMD| (Pre → Post)']).split('→').map(s => Number(s.trim()));
  assert.ok(fwdPre > 0.5 && fwdPost < fwdPre * 0.3, `expected forward 1:1 match to cut max |SMD| by >70%, got ${fwdPre} -> ${fwdPost}`);
  assert.equal(resFwd.details.reverseMatched, false);

  // Test 1:k (ratio=2) round-robin passes & fractional control weights (0.5 when 2 controls match 1 target)
  const res1to2 = runPropensityBalance(bundle, {
    targetConceptIds: '1124300',
    comparatorConceptIds: '1118084',
    outcomeConceptIds: '192671',
    method: 'match_1_to_k',
    matchRatio: 2,
    caliperSd: 0.2,
    minCellCount: 0,
  });
  const ctrlWeights = res1to2.rows.filter(r => r[2] === 0).map(r => r[6]);
  assert.ok(ctrlWeights.some(w => Math.abs(w - 0.5) < 1e-6), '1:2 matching must assign weight 0.5 to controls in 2-control strata');
  assert.ok(Number(res1to2.details.retainedComparator) > Number(res1to2.details.retainedTarget), '1:2 round-robin passes must match >1 control per target on average');
});

test('SCCS fits estimable exposed arm cleanly when optional pre-exposure arm has zero events', () => {
  const cases = [];
  for (let i = 0; i < 30; i += 1) {
    // State 0 = baseline (300d), State 1 = pre-exposure (14d, 0 events), State 2 = exposed (30d, 10 events)
    const exposedEvent = i < 10 ? 1 : 0;
    const baseEvent = i < 10 ? 0 : 1;
    cases.push({ times: [300, 14, 30], events: [baseEvent, 0, exposedEvent] });
  }
  const fit3 = fitSccsConditionalPoisson(cases);
  const fit2 = fitSccsConditionalPoisson(cases.map(c => ({ times: [c.times[0], c.times[2]], events: [c.events[0], c.events[2]] })));

  assert.equal(fit3.converged, true);
  assert.equal(fit3.separated, false);
  assert.equal(fit3.partiallySeparated, true);
  assert.ok(Number.isNaN(fit3.beta[0]), 'zero-event pre-exposure arm must be NaN');
  assert.ok(Math.abs(fit3.beta[1] - fit2.beta[0]) < 1e-6, 'exposed beta must match exact 2-state profile conditional MLE');
  assert.ok(Math.abs(fit3.se[1] - fit2.se[0]) < 1e-6, 'exposed SE must match exact 2-state profile conditional MLE');

  // End-to-end runSccsAnalysis with preExposureDays = 14
  const obsRows = [];
  const expRows = [];
  const outRows = [];
  for (let i = 1; i <= 20; i += 1) {
    obsRows.push([i, i, '2020-01-01', '2021-12-31']);
    expRows.push([i, i, 1118084, '2020-06-01', '2020-06-30']);
    outRows.push([i, i, 192671, i <= 10 ? '2020-06-15' : '2021-02-15']);
  }
  const bundle = {
    tableNames: ['observation_period', 'drug_era', 'condition_occurrence', 'concept'],
    tables: {
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], obsRows),
      drug_era: makeTable(['drug_era_id', 'person_id', 'drug_concept_id', 'drug_era_start_date', 'drug_era_end_date'], expRows),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], outRows),
      concept: makeTable(
        ['concept_id', 'concept_name'],
        [[1118084, 'celecoxib'], [192671, 'Gastrointestinal hemorrhage']],
      ),
    },
  };
  const res = runSccsAnalysis(bundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    riskWindowEndOffset: 30,
    preExposureDays: 14,
    minCellCount: 5,
  });
  assert.equal(res.rows[1][3], 'Non-estimable (0 events)');
  assert.equal(typeof res.rows[2][3], 'number');
  assert.ok(res.rows[2][3] > 1, 'exposed arm must still produce finite IRR > 1');
  assert.equal(res.stats['Model Status'], 'Converged (0-event arm omitted)');

  // When the exposed arm itself has 0 events (while pre-exposure has events), status must report exposed separation
  const expZeroBundle = {
    tableNames: ['observation_period', 'drug_era', 'condition_occurrence', 'concept'],
    tables: {
      observation_period: bundle.tables.observation_period,
      drug_era: bundle.tables.drug_era,
      condition_occurrence: makeTable(
        ['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'],
        Array.from({ length: 20 }, (_, idx) => [idx + 1, idx + 1, 192671, idx < 8 ? '2020-05-25' : '2021-02-15']),
      ),
      concept: bundle.tables.concept,
    },
  };
  const expZeroRes = runSccsAnalysis(expZeroBundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    riskWindowEndOffset: 30,
    preExposureDays: 14,
    minCellCount: 5,
  });
  assert.equal(expZeroRes.stats['Model Status'], 'Separated (exposed arm has 0 events)');
  assert.equal(expZeroRes.rows[2][3], 'Non-estimable (0 events)');
});

test('code mapper clears unmapped targets, blocks specimen-only false matches and keeps rare counts consistent', () => {
  const bundle = {
    tableNames: ['local_labs', 'concept'],
    tables: {
      local_labs: makeTable(
        ['source_code', 'source_code_description', 'frequency', 'domain_id'],
        [
          ['50811', 'Hemoglobin (Blood)', 40, 'Measurement'],
          ['50999', 'H (Blood)', 30, 'Measurement'],
          ['50998', 'Troponin (Blood)', 28, 'Measurement'],
          ['50888', 'Potassium Chlorate Alpha Beta Gamma Delta Epsilon Zeta Eta Theta', 25, 'Measurement'],
          ['50777', 'Hemoglobin (Blood) Rare', 2, 'Measurement'],
        ],
      ),
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [
          [3000963, 'Hemoglobin [Mass/volume] in Blood', 'Measurement', 'LOINC', 'Lab Test', 'S', '718-7', ''],
          [3024128, 'Bilirubin.total [Mass/volume] in Blood', 'Measurement', 'LOINC', 'Lab Test', 'S', '1975-2', ''],
          [3023103, 'Potassium [Moles/volume] in Serum or Plasma Reference Range Assay', 'Measurement', 'LOINC', 'Lab Test', 'S', '2823-3', ''],
        ],
      ),
    },
  };
  const res = mapSourceCodes(bundle, { domain: 'Measurement', minScore: 0.7, minCellCount: 5 });
  const byCode = new Map(res.rows.map(r => [r[0], r]));
  assert.equal(byCode.get('50811')[4], 'SUGGESTED');
  assert.equal(byCode.get('50999')[4], 'UNMAPPED', 'specimen-only query "H (Blood)" must not match Bilirubin.total');
  assert.equal(byCode.get('50999')[7], 0, 'UNMAPPED rows must clear target_concept_id to 0');
  assert.equal(byCode.get('50998')[4], 'UNMAPPED', 'substantive query overlapping ONLY on specimen qualifier "blood" must be blocked by per-candidate guard');
  assert.equal(byCode.get('50998')[7], 0);
  assert.equal(byCode.get('50888')[4], 'UNMAPPED', 'low-score lexical overlap below review threshold must become UNMAPPED');
  assert.equal(byCode.get('50888')[7], 0, 'UNMAPPED rows with sub-threshold candidate must clear target_concept_id to 0');
  assert.equal(byCode.get('50888')[5], 0, 'UNMAPPED rows must clear score to 0');
  const rareRow = byCode.get('[redacted rare value]');
  assert.equal(rareRow[4], 'UNMAPPED', 'rare redacted source must not emit SUGGESTED target');
  assert.equal(rareRow[7], 0, 'rare redacted source must not leak matched concept_id');
  assert.equal(res.details.stcmCount, '[suppressed]', 'stcmCount must be suppressed when Suggested bucket is suppressed');
  assert.equal(res.stcmCsv.trimEnd().split('\n').length, 2, 'draft source_to_concept_map CSV must contain header + 1 non-rare SUGGESTED row');
  const unsup = mapSourceCodes(bundle, { domain: 'Measurement', minScore: 0.7, minCellCount: 0 });
  assert.equal(unsup.details.stcmCount, 1, 'unsuppressed stcmCount exposes the matching SUGGESTED row count');

  // Verify per-candidate specimen-only guard independently at low minScore (where specimen-only overlap would score ~0.22)
  const lowThresh = mapSourceCodes(bundle, { domain: 'Measurement', minScore: 0.2, minCellCount: 5 });
  const troponinLow = lowThresh.rows.find(r => r[0] === '50998');
  assert.equal(troponinLow[4], 'UNMAPPED', 'per-candidate specimen-only guard must block Troponin (Blood) -> Hemoglobin/Bilirubin even at minScore=0.2');
  assert.equal(troponinLow[7], 0);
});

test('vocab explorer rejects non-numeric and unknown seed concept IDs', () => {
  const bundle = {
    tableNames: ['concept', 'concept_ancestor'],
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [[1125315, 'acetaminophen', 'Drug', 'RxNorm', 'Ingredient', 'S', '161', '']],
      ),
      concept_ancestor: makeTable(['ancestor_concept_id', 'descendant_concept_id', 'min_levels_of_separation'], [[1125315, 1125315, 0]]),
    },
  };

  assert.throws(() => exploreVocabulary(bundle, { seedConceptIds: 'abc' }), /numeric concept IDs/i);
  assert.throws(() => exploreVocabulary(bundle, { seedConceptIds: '1e3' }), /numeric concept IDs/i);
  assert.throws(() => exploreVocabulary(bundle, { seedConceptIds: '99999999' }), /exist in the loaded concept table/i);

  const partial = exploreVocabulary(bundle, { seedConceptIds: '1125315, 99999999', excludeConceptIds: '88888888' });
  assert.equal(partial.rows.length, 1);
  assert.equal(partial.rows[0][0], 1125315);
  assert.ok(partial.details.warnings.some(w => /99999999/.test(w)));
  assert.ok(partial.details.warnings.some(w => /88888888/.test(w)), 'unknown exclude ID must warn and be skipped');
});

test('era builder drops non-ingredient exposures under OHDSI ingredient rollup and counts source exposures once', () => {
  const bundle = {
    tableNames: ['drug_exposure', 'concept', 'concept_ancestor'],
    tables: {
      drug_exposure: makeTable(
        ['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date', 'days_supply'],
        [
          [1, 10, 40213154, '2021-01-01', '2021-01-01', 1], // CVX vaccine without Ingredient ancestor
          [2, 10, 40162522, '2021-02-01', '2021-02-15', 15], // Combo product -> 2 standard Ingredients
        ],
      ),
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'invalid_reason'],
        [
          [1125315, 'acetaminophen', 'Drug', 'RxNorm', 'Ingredient', 'S', ''],
          [1110410, 'morphine', 'Drug', 'RxNorm', 'Ingredient', 'S', ''],
          [40162522, 'acetaminophen / morphine tablet', 'Drug', 'RxNorm', 'Clinical Drug', 'S', ''],
          [40213154, 'influenza vaccine', 'Drug', 'CVX', 'CVX', 'S', ''],
        ],
      ),
      concept_ancestor: makeTable(
        ['ancestor_concept_id', 'descendant_concept_id'],
        [
          [1125315, 40162522],
          [1110410, 40162522],
        ],
      ),
    },
  };

  const res = buildOmopEras(bundle, { eraType: 'drug_era', persistenceDays: 30, rollupToIngredient: true, minCellCount: 0 });
  assert.equal(res.count, 2, 'must emit 2 ingredient eras and omit the non-ingredient CVX vaccine');
  assert.equal(res.stats['Input Exposures'], '1', 'combo exposure must be counted once in Input Exposures');
  assert.equal(res.details.skippedNonIngredient, '1');

  // Filtering on a valid ingredient must not report unrelated non-ingredient exposures as skipped
  const filteredValid = buildOmopEras(bundle, { eraType: 'drug_era', conceptIds: '1125315', rollupToIngredient: true, minCellCount: 0 });
  assert.equal(filteredValid.details.skippedNonIngredient, '0');

  // Filtering exclusively on a non-ingredient CVX concept under rollup must give actionable guidance
  assert.throws(
    () => buildOmopEras(bundle, { eraType: 'drug_era', conceptIds: '40213154', rollupToIngredient: true, minCellCount: 0 }),
    /Roll up drugs to Ingredient/i,
  );
});

test('note de-ID redacts sentence-ending street addresses, source-scan maps MIMIC admissions/icustays, Birth Year and raw integer ID columns omit commas', () => {
  const noteRes = runNoteDeidAudit({
    tableNames: ['note'],
    tables: {
      note: makeTable(['note_id', 'person_id', 'note_date', 'note_title', 'note_text'], [
        [1, 1, '2023-01-10', 'Note', 'Home address: 412 Maple Avenue. Discharged stable.'],
      ]),
    },
  }, { minCellCount: 0 });
  assert.ok(noteRes.scrubbedCsv.includes('[REDACTED_ADDRESS]'), 'sentence-ending street address must be redacted');
  assert.ok(!noteRes.scrubbedCsv.includes('412 Maple Avenue'));

  const scanRes = scanSourceSchema({
    tableNames: ['admissions', 'icustays'],
    tables: {
      admissions: makeTable(['subject_id', 'hadm_id', 'admittime'], [[1, 100, '2021-01-01 10:00:00']]),
      icustays: makeTable(['subject_id', 'stay_id', 'intime'], [[1, 200, '2021-01-01 12:00:00']]),
    },
  }, {});
  assert.equal(scanRes.stats['OMOP Table Matches'], '2 / 2');

  const ptRes = buildPatientTimeline({
    tableNames: ['person', 'condition_occurrence'],
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], [[1, 8532, 1949]]),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], [[1, 1, 80180, '2020-05-01']]),
    },
  }, { personId: '1' });
  assert.equal(ptRes.stats['Birth Year'], '1949', 'Birth Year must not carry thousands separators');

  assert.equal(formatOmopTableCell(1949, 'year_of_birth'), '1949');
  assert.equal(formatOmopTableCell(1125315, 'concept_id'), '1125315');
  assert.equal(formatOmopTableCell(2020, 'stratum_1'), '2020');
  assert.equal(formatOmopTableCell(12345, 'person_years'), '12,345');
  assert.equal(formatOmopTableCell(12345, 'persons'), '12,345');
  assert.equal(formatOmopTableCell(1234.5, 'person_id'), '1234.50');
  assert.equal(formatOmopTableCell(null, 'concept_id'), '—');
});
