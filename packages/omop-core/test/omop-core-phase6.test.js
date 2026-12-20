import test from 'node:test';
import assert from 'node:assert/strict';

import { runVocabAudit } from '../src/vocab-audit.js';
import { runCohortOverlap } from '../src/cohort-overlap.js';
import { poolEffectEstimates, runNetworkAggregator } from '../src/network-aggregator.js';
import { runDoseProfiler } from '../src/dose-profiler.js';
import { runLabHarmonizer } from '../src/lab-harmonizer.js';
import { buildSafeRocPoints, runPatientLevelPrediction as runPlp } from '../src/plp.js';
import { runAchillesExplorer as runAchilles } from '../src/achilles.js';
import { runOncologyEpisodes as runOncology } from '../src/oncology.js';
import { runCohortDiagnostics } from '../src/diagnostics.js';

function makeTable(columns, rows) {
  return { columns, rows };
}

test('vocab auditor flags deprecated, non-standard, domain-mismatch and unmapped concepts, upgrades Concept Set JSON and suppresses small cells', () => {
  const dataset = {
    cdmVersion: '5.4',
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'invalid_reason', 'valid_end_date'],
        [
          ['100', 'Active Condition', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '100', '', '2099-12-31'],
          ['101', 'Deprecated Condition', 'Condition', 'SNOMED', 'Clinical Finding', '', '101', 'D', '2023-01-01'],
          ['102', 'Source ICD10 Code', 'Condition', 'ICD10CM', '4-char billing code', '', 'K92.2', '', '2099-12-31'],
          ['103', 'Lab Measurement Concept', 'Measurement', 'LOINC', 'Lab Test', 'S', '2345-7', '', '2099-12-31'],
          ['200', 'Replacement Standard Condition', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '200', '', '2099-12-31'],
          ['201', 'GI Hemorrhage Standard', 'Condition', 'SNOMED', 'Clinical Finding', 'S', '201', '', '2099-12-31'],
        ],
      ),
      concept_relationship: makeTable(
        ['concept_id_1', 'concept_id_2', 'relationship_id', 'invalid_reason'],
        [
          ['101', '200', 'Concept replaced by', ''],
          ['102', '201', 'Maps to', ''],
        ],
      ),
      vocabulary: makeTable(['vocabulary_id', 'vocabulary_version'], [['SNOMED', 'v2026-01']]),
      condition_occurrence: makeTable(
        ['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'],
        [
          // 12 clean rows
          ...Array.from({ length: 12 }, (_, i) => [String(i + 1), String(i + 1), '100', '2024-01-01']),
          // 2 deprecated rows (below minCellCount=5)
          ['20', '20', '101', '2024-01-02'],
          ['21', '21', '101', '2024-01-03'],
          // 8 non-standard rows
          ...Array.from({ length: 8 }, (_, i) => [String(30 + i), String(30 + i), '102', '2024-01-04']),
          // 7 domain-mismatch rows (Measurement inside condition_occurrence)
          ...Array.from({ length: 7 }, (_, i) => [String(50 + i), String(50 + i), '103', '2024-01-05']),
          // 6 unmapped rows
          ...Array.from({ length: 6 }, (_, i) => [String(70 + i), String(70 + i), '0', '2024-01-06']),
        ],
      ),
    },
    extraFiles: [
      {
        name: 'my_concept_set.json',
        bytes: new TextEncoder().encode(JSON.stringify({
          name: 'Legacy GI Set',
          items: [
            { concept: { CONCEPT_ID: 101, CONCEPT_NAME: 'Deprecated Condition', DOMAIN_ID: 'Condition' }, includeDescendants: true },
            { concept: { CONCEPT_ID: 100, CONCEPT_NAME: 'Active Condition', DOMAIN_ID: 'Condition' }, includeDescendants: true },
          ],
        })),
      },
    ],
  };

  const res = runVocabAudit(dataset, { minCellCount: 5 });
  assert.equal(res.stats['Deprecated (D/U)'], 2); // 1 clinical + 1 concept set
  assert.equal(res.stats['Non-Standard'], 1);
  assert.equal(res.stats['Domain Mismatches'], 1);
  assert.equal(res.stats['Unmapped (0)'], 1);
  assert.equal(res.stats['Upgraded in JSON'], 1);

  // Deprecated clinical row (count=2) must be suppressed AND at least one companion suppressed
  const clinicalRows = res.rows.filter(r => r[0] === 'condition_occurrence');
  const depRow = clinicalRows.find(r => r[1] === '101');
  assert.equal(depRow[8], '[suppressed]');
  assert.equal(depRow[9], '[suppressed]');
  assert.equal(depRow[10], '200');
  assert.equal(depRow[13], 'REMAP_IN_PLACE');
  const supClinical = clinicalRows.filter(r => r[8] === '[suppressed]');
  assert.ok(supClinical.length >= 2, 'complementary suppression must hide >= 2 clinical findings');

  // Upgraded Concept Set JSON artifact replaces 101 -> 200 while keeping 100
  const upgradedArt = res.artifacts.find(a => a.name === 'upgraded_concept_set.json');
  assert.ok(upgradedArt, 'must emit upgraded_concept_set.json');
  const upgradedJson = JSON.parse(upgradedArt.content);
  assert.equal(upgradedJson.items[0].concept.CONCEPT_ID, 200);
  assert.equal(upgradedJson.items[0].includeDescendants, true);
  assert.equal(upgradedJson.items[1].concept.CONCEPT_ID, 100);
});

test('cohort overlap computes exact UpSet intersections, pairwise Jaccard and enforces RREF anti-leak suppression', () => {
  // 2 cohorts: A has 50 only-A + 3 both = 53; B has 50 only-B + 3 both = 53; union = 103
  const rows = [];
  for (let i = 1; i <= 50; i += 1) rows.push(['1', String(i), '2023-01-01', '2023-06-01']);
  for (let i = 51; i <= 53; i += 1) {
    rows.push(['1', String(i), '2023-01-01', '2023-06-01']);
    rows.push(['2', String(i), '2023-01-01', '2023-06-01']);
  }
  for (let i = 54; i <= 103; i += 1) rows.push(['2', String(i), '2023-01-01', '2023-06-01']);

  const dataset = {
    tables: {
      cohort: makeTable(['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date'], rows),
      cohort_definition: makeTable(['cohort_definition_id', 'cohort_definition_name'], [['1', 'Cohort A'], ['2', 'Cohort B']]),
      person: makeTable(
        ['person_id', 'gender_concept_id', 'year_of_birth'],
        Array.from({ length: 103 }, (_, i) => [String(i + 1), i % 2 === 0 ? '8532' : '8507', '1970']),
      ),
    },
  };

  // With minCellCount=0, exact counts & Jaccard = 3 / 103 = 0.029
  const exact = runCohortOverlap(dataset, { minCellCount: 0 });
  assert.equal(exact.stats['Union Subjects'], 103);
  assert.equal(exact.stats['All-Cohorts Overlap'], '3');
  assert.equal(exact.stats['Max Pairwise Jaccard'], '0.029');

  // With minCellCount=5, the small overlap (3) must be rolled up AND cannot be reconstructed
  // from cohort totals (Cohort A + Cohort B - Union would leak 3 if both cohort totals were published!)
  const safe = runCohortOverlap(dataset, { minCellCount: 5 });
  assert.equal(safe.stats['All-Cohorts Overlap'], '[suppressed]');
  assert.equal(safe.stats['Max Pairwise Jaccard'], '[suppressed]');
  // At most ONE of the two cohort totals can be published alongside Union (since both + Union solves `both = 3`)
  const publishedCount = safe.details.cohortTotalsPublished.filter(Boolean).length;
  assert.ok(publishedCount <= 1 || !safe.details.publishUnion, 'must not publish linear system that solves both = 3');
  assert.ok(safe.rows.some(r => r[0] === 'Other / suppressed intersections'));
  assert.ok(!safe.rows.some(r => String(r[0]).includes('Cohort A ∩ Cohort B')), 'must not leak rare intersection label');
});

test('network aggregator computes exact DerSimonian-Laird RE, prediction interval, LOSO, censored IR bounds and Chan-Golub-LeVeque pooled SD', () => {
  // 1) Effect estimates across 4 sites
  const entries = [
    { site: 'SiteA', logEst: Math.log(1.2), se: 0.15 },
    { site: 'SiteB', logEst: Math.log(1.6), se: 0.20 },
    { site: 'SiteC', logEst: Math.log(1.4), se: 0.18 },
    { site: 'SiteD', logEst: Math.log(2.1), se: 0.25 },
  ];
  const pooled = poolEffectEstimates(entries);
  assert.equal(pooled.k, 4);
  assert.ok(pooled.re.rr > 1.3 && pooled.re.rr < 1.7);
  // 95% prediction interval must be wider than 95% RE CI (t_{2, 0.975} = 4.303 vs z = 1.96)
  assert.ok(pooled.piLower < pooled.re.lower);
  assert.ok(pooled.piUpper > pooled.re.upper);
  assert.ok(pooled.pQ > 0 && pooled.pQ <= 1);

  const effectDataset = {
    tables: {
      network_effects: makeTable(
        ['site', 'outcome_name', 'log_rr', 'se_log_rr'],
        entries.map(e => [e.site, 'GI Bleed', String(e.logEst), String(e.se)]),
      ),
    },
  };
  const effRes = runNetworkAggregator(effectDataset, { model: 'random' });
  assert.equal(effRes.stats['Contributing Sites'], 4);
  assert.equal(effRes.plot.kind, 'forest');
  assert.ok(!effRes.rows[0][9].includes('k<3'), 'k=4 must report numeric 95% prediction interval');
  assert.ok(effRes.rows[0][10].includes('–'), 'k=4 must report LOSO RR range');

  // 2) Incidence rates with OHDSI negative censored count (-5 means 1..4 cases)
  const irDataset = {
    tables: {
      site_ir: makeTable(
        ['site', 'stratum', 'cases', 'person_years'],
        [
          ['Site1', 'Stroke', '20', '1000'],
          ['Site2', 'Stroke', '-5', '500'],
          ['Site3', 'MI', '15', '1000'],
          ['Site4', 'MI', '25', '1000'],
        ],
      ),
    },
  };
  const irRes = runNetworkAggregator(irDataset, { minCellCount: 5 });
  const strokeRow = irRes.rows.find(r => r[0] === 'Stroke');
  const miRow = irRes.rows.find(r => r[0] === 'MI');
  assert.equal(strokeRow[2], 1); // 1 censored site
  assert.equal(strokeRow[3], '21–24 (bounded)');
  assert.equal(miRow[3], '40');
  assert.equal(miRow[5], '20.00'); // 40 / 2000 * 1000

  // 3) Table 1 parallel-variance exact pooled SD check
  // Group 1: [10, 20, 30] (n=3, mean=20, sd=10); Group 2: [40, 50, 60] (n=3, mean=50, sd=10)
  // Combined: [10,20,30,40,50,60] -> mean=35, SS = 2*(625+225+25) = 1750, sd = sqrt(1750/5) = sqrt(350) = 18.708
  const t1Dataset = {
    tables: {
      site_t1: makeTable(
        ['site', 'covariate', 'n_target', 'mean_target', 'sd_target', 'n_comp', 'mean_comp', 'sd_comp'],
        [
          ['S1', 'Age', '3', '20', '10', '3', '20', '10'],
          ['S2', 'Age', '3', '50', '10', '3', '50', '10'],
        ],
      ),
    },
  };
  const t1Res = runNetworkAggregator(t1Dataset);
  assert.equal(t1Res.rows[0][3], '35.000');
  assert.equal(t1Res.rows[0][4], '18.708');
  assert.equal(t1Res.rows[0][8], '0.000');
});

test('dose profiler resolves drug_strength, RxNorm strength, EHR prescriptions and suppresses rare drugs & tiers', () => {
  const dataset = {
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name'],
        [
          ['1001', 'Celecoxib 200 MG Oral Capsule'],
          ['1002', 'Acetaminophen 325 MG Oral Tablet'],
          ['1003', 'Acetaminophen 325 MG / Hydrocodone 7.5 MG Oral Tablet'],
          ['1004', 'Rare Oncology Drug 50 MG Oral Tablet'],
        ],
      ),
      drug_strength: makeTable(
        ['drug_concept_id', 'amount_value', 'amount_unit_concept_id', 'invalid_reason'],
        [['1001', '200', '8576', '']],
      ),
      drug_exposure: makeTable(
        ['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date', 'days_supply', 'quantity'],
        [
          // 6 persons on Celecoxib with drug_strength (200 mg * 60 tabs / 30 days = 400 mg/day, cum = 12,000 mg)
          ...Array.from({ length: 6 }, (_, i) => [String(i + 1), String(i + 1), '1001', '2024-01-01', '2024-01-30', '30', '60']),
          // 6 persons on Acetaminophen 325 mg with quantity=0 -> rxnorm_unit_strength (325 mg)
          ...Array.from({ length: 6 }, (_, i) => [String(20 + i), String(20 + i), '1002', '2024-01-01', '2024-01-14', '14', '0']),
          // 6 persons on multi-ingredient combo -> duration_only (must NOT misattribute 325 mg)
          ...Array.from({ length: 6 }, (_, i) => [String(40 + i), String(40 + i), '1003', '2024-01-01', '2024-01-10', '10', '0']),
          // 2 persons on rare drug -> suppressed + companion suppressed
          ['90', '90', '1004', '2024-01-01', '2024-01-30', '30', '30'],
          ['91', '91', '1004', '2024-01-01', '2024-01-30', '30', '30'],
        ],
      ),
    },
  };

  const exact = runDoseProfiler(dataset, { minCellCount: 0 });
  const cel = exact.rows.find(r => r[0] === '1001');
  const acet = exact.rows.find(r => r[0] === '1002');
  const combo = exact.rows.find(r => r[0] === '1003');
  assert.equal(cel[2], 'drug_strength');
  assert.equal(cel[3], 'mg');
  assert.equal(cel[8], '400.0');
  assert.equal(cel[10], '12000.0');
  assert.equal(acet[2], 'rxnorm_unit_strength');
  assert.equal(acet[8], '325.0');
  assert.equal(combo[2], 'duration_only');

  const safe = runDoseProfiler(dataset, { minCellCount: 5 });
  const rare = safe.rows.find(r => r[0] === '1004');
  assert.equal(rare[4], '[suppressed]');
  assert.equal(rare[8], '[suppressed]');
  assert.ok(safe.rows.filter(r => r[4] === '[suppressed]').length >= 2, 'complementary suppression must hide >= 2 drugs');
});

test('Item 2 polish: lab harmonizer MCHC/dimensionless, PLP roc_cal plot, Achilles 104 gender labels, oncology per-line suppression and diagnostics person_years format', () => {
  // 1) Lab harmonizer: MCHC % -> g/dL (1:1) and INR dimensionless -> OK (not MISSING_UNIT)
  const labDataset = {
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name'],
        [
          ['3009744', 'MCHC [Mass/volume] by Automated count'],
          ['3022217', 'INR in Platelet poor plasma by Coagulation assay'],
        ],
      ),
      measurement: makeTable(
        ['measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date', 'value_as_number', 'unit_source_value'],
        [
          ...Array.from({ length: 6 }, (_, i) => [String(i + 1), String(i + 1), '3009744', '2024-01-01', '33.5', '%']),
          ...Array.from({ length: 6 }, (_, i) => [String(20 + i), String(20 + i), '3022217', '2024-01-01', '1.1', '']),
        ],
      ),
    },
  };
  const labRes = runLabHarmonizer(labDataset, { targetSystem: 'conventional', minCellCount: 5 });
  const mchcRow = labRes.rows.find(r => String(r[0]) === '3009744');
  const inrRow = labRes.rows.find(r => String(r[0]) === '3022217');
  assert.equal(mchcRow[7], 'OK');
  assert.equal(mchcRow[8], '6');
  assert.equal(mchcRow[9], 'g/dL');
  assert.ok(mchcRow[10].startsWith('33.50'));
  assert.equal(inrRow[6], 'Dimensionless');
  assert.equal(inrRow[7], 'OK');

  // 2) Achilles imported distribution labels analysis 104 with Female/Male stratum
  const achDataset = {
    tables: {
      achilles_results: makeTable(['analysis_id', 'stratum_1', 'count_value'], [['1', '', '2694']]),
      achilles_results_dist: makeTable(
        ['analysis_id', 'stratum_1', 'count_value', 'min_value', 'p10_value', 'p25_value', 'median_value', 'p75_value', 'p90_value', 'max_value', 'avg_value', 'stdev_value'],
        [
          ['104', '8532', '1373', '10', '20', '30', '45', '60', '70', '85', '46.2', '15.1'],
          ['104', '8507', '1321', '12', '22', '32', '47', '62', '72', '86', '47.8', '14.9'],
        ],
      ),
    },
  };
  const achRes = runAchilles(achDataset, { minCellCount: 5 });
  const distRows = achRes.details?.table?.rows ?? [];
  assert.ok(distRows.some(r => String(r[1]).includes('Age at first observation period by gender') && String(r[1]).includes('(Female)')));
  assert.ok(distRows.some(r => String(r[1]).includes('Age at first observation period by gender') && String(r[1]).includes('(Male)')));

  // 3) Imported CohortDiagnostics person_years formatted consistently with 1 decimal place
  const diagDataset = {
    tables: {
      incidence_rate: makeTable(
        ['cohort_id', 'age_group', 'gender', 'calendar_year', 'cohort_count', 'person_years', 'incidence_rate'],
        [
          ['1', '<30', 'Female', 'All', '100', '38967.0', '2.57'],
          ['1', '30-49', 'Female', 'All', '200', '40498.7', '4.94'],
        ],
      ),
    },
  };
  const diagRes = runCohortDiagnostics(diagDataset, { minCellCount: 5 });
  assert.equal(diagRes.rows[0][4], '38967.0');
  assert.equal(diagRes.rows[1][4], '40498.7');

  // 4) PLP returns roc_cal plot when test set is unsuppressed
  const plpPersons = [];
  const plpObs = [];
  const plpDrug = [];
  const plpCond = [];
  for (let i = 1; i <= 800; i += 1) {
    const pid = String(i);
    const highRisk = i % 2 === 0;
    plpPersons.push([pid, highRisk ? '8532' : '8507', highRisk ? '1945' : '1985']);
    plpObs.push([pid, pid, '2020-01-01', '2025-12-31']);
    plpDrug.push([pid, pid, '1118084', '2022-01-01', '2022-02-01']);
    if (highRisk) {
      plpCond.push([`c1_${i}`, pid, '201826', '2021-06-01']);
      if (i % 4 === 0 || i % 6 === 0) plpCond.push([`o_${i}`, pid, '192671', '2022-03-01']);
    } else if (i % 3 === 0) {
      plpCond.push([`o_${i}`, pid, '192671', '2022-03-01']);
    }
  }
  const plpRes = runPlp({
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], plpPersons),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], plpObs),
      drug_exposure: makeTable(['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date'], plpDrug),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], plpCond),
      concept: makeTable(['concept_id', 'concept_name'], [['1118084', 'Celecoxib'], ['192671', 'GI Bleed'], ['201826', 'Diabetes']]),
    },
  }, { targetDomain: 'drug_exposure', targetConceptIds: '1118084', outcomeConceptIds: '192671', minCellCount: 5 });
  assert.equal(plpRes.plot.kind, 'roc_cal');
  assert.ok(plpRes.plot.rocPoints.length >= 2);
  assert.ok(plpRes.plot.calibrationPoints.length >= 2);

  // 5) Oncology per-line complementary suppression hides companion within same line
  const oncDrug = [];
  const oncCond = [];
  let deId = 1;
  // 20 pts: 1L Paclitaxel (1378382) -> 2L Carboplatin (1344965)
  // 3 pts: 1L Docetaxel (1315942) -> 2L Doxorubicin (1338512)
  // 10 pts: 1L Paclitaxel (1378382) only
  for (let i = 1; i <= 20; i += 1) {
    const pid = `p_${i}`;
    oncCond.push([`c_${i}`, pid, '4112853', '2023-01-01']);
    oncDrug.push([String(deId++), pid, '1378382', '2023-01-10', '2023-01-10']);
    oncDrug.push([String(deId++), pid, '1344965', '2023-05-10', '2023-05-10']);
  }
  for (let i = 21; i <= 23; i += 1) {
    const pid = `p_${i}`;
    oncCond.push([`c_${i}`, pid, '4112853', '2023-01-01']);
    oncDrug.push([String(deId++), pid, '1315942', '2023-01-10', '2023-01-10']);
    oncDrug.push([String(deId++), pid, '1338512', '2023-05-10', '2023-05-10']);
  }
  for (let i = 24; i <= 33; i += 1) {
    const pid = `p_${i}`;
    oncCond.push([`c_${i}`, pid, '4112853', '2023-01-01']);
    oncDrug.push([String(deId++), pid, '1378382', '2023-01-10', '2023-01-10']);
  }
  const oncRes = runOncology({
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id'],
        [
          ['4112853', 'Malignant neoplasm of breast', 'Condition'],
          ['1378382', 'Paclitaxel', 'Drug'],
          ['1344965', 'Carboplatin', 'Drug'],
          ['1315942', 'Docetaxel', 'Drug'],
          ['1338512', 'Doxorubicin', 'Drug'],
        ],
      ),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], oncCond),
      drug_exposure: makeTable(['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date'], oncDrug),
    },
  }, { minCellCount: 5 });
  const l1Rows = oncRes.rows.filter(r => r[0] === '1L');
  const l2Rows = oncRes.rows.filter(r => r[0] === '2L');
  // Both 1L and 2L have 2 regimens with 1 small (<5), so per-line protection must suppress BOTH regimens in 1L and BOTH in 2L
  assert.ok(l1Rows.every(r => r[2] === '[suppressed]'), '1L must hide companion regimen');
  assert.ok(l2Rows.every(r => r[2] === '[suppressed]'), '2L must hide companion regimen');
});

test('regression (Opus R1 H1/H2/M1/M2/M4/L1/L2/L5): LP cohort overlap, vocab residual bar guard, PLP ROC binning, federated washout, RxNorm quantified strength, dose quantiles and <1 censoring', () => {
  // H2 + L5: Vocab audit hides NON_STANDARD bar alongside DEPRECATED when DOMAIN_MISMATCH is fully visible, and upgrades uppercase CONCEPT
  const vocabDs = {
    cdmVersion: '5.4',
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id', 'standard_concept', 'concept_code', 'invalid_reason'],
        [
          ['100', 'Clean Cond', 'Condition', 'SNOMED', 'Finding', 'S', '100', ''],
          ['201', 'Dep Cond', 'Condition', 'SNOMED', 'Finding', '', '201', 'D'],
          ['202', 'Std Replacement', 'Condition', 'SNOMED', 'Finding', 'S', '202', ''],
          ['301', 'NonStd 1', 'Condition', 'ICD10CM', 'Code', '', 'A01', ''],
          ['302', 'NonStd 2', 'Condition', 'ICD10CM', 'Code', '', 'A02', ''],
          ['303', 'NonStd 3', 'Condition', 'ICD10CM', 'Code', '', 'A03', ''],
          ['401', 'Lab Meas', 'Measurement', 'LOINC', 'Lab', 'S', '401', ''],
        ],
      ),
      concept_relationship: makeTable(['concept_id_1', 'concept_id_2', 'relationship_id', 'invalid_reason'], [['201', '202', 'Concept replaced by', '']]),
      condition_occurrence: makeTable(
        ['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'],
        [
          ...Array.from({ length: 1000 }, (_, i) => [`c_${i}`, String(i + 1), '100', '2024-01-01']),
          ['d1', '2001', '201', '2024-01-01'], ['d2', '2002', '201', '2024-01-01'],
          ...Array.from({ length: 4 }, (_, i) => [`n1_${i}`, String(3000 + i), '301', '2024-01-01']),
          ...Array.from({ length: 6 }, (_, i) => [`n2_${i}`, String(4000 + i), '302', '2024-01-01']),
          ...Array.from({ length: 100 }, (_, i) => [`n3_${i}`, String(5000 + i), '303', '2024-01-01']),
          ...Array.from({ length: 50 }, (_, i) => [`m_${i}`, String(6000 + i), '401', '2024-01-01']),
        ],
      ),
    },
    extraFiles: [
      {
        name: 'upper.json',
        bytes: new TextEncoder().encode(JSON.stringify({
          name: 'Uppercase Set',
          items: [{ CONCEPT: { CONCEPT_ID: 201, CONCEPT_NAME: 'Dep Cond', DOMAIN_ID: 'Condition' } }],
        })),
      },
    ],
  };
  const va = runVocabAudit(vocabDs, { minCellCount: 5 });
  // NON_STANDARD bar must be hidden (so only DOMAIN_MISMATCH remains visible in plot), preventing 162 - 110 - 50 = 2 leak!
  assert.ok(!va.plot.items.some(it => it.label.startsWith('NON_STANDARD')), 'NON_STANDARD bar must be hidden to protect lone DEPRECATED finding');
  const upJson = JSON.parse(va.artifacts.find(a => a.name === 'upgraded_concept_set.json').content);
  assert.equal(upJson.items[0].CONCEPT.CONCEPT_ID, 202);
  assert.equal(va.stats['Upgraded in JSON'], 1);

  // M4 + L1 + L2: RxNorm quantified drug names, % strengths, and quantile suppression when < minCellCount values exist
  const doseDs = {
    tables: {
      concept: makeTable(
        ['concept_id', 'concept_name'],
        [
          ['9001', '1 ML Epoetin Alfa 4000 UNT/ML Injection'],
          ['9002', '10 ML Furosemide 10 MG/ML Injection'],
          ['9003', 'Hydrocortisone 1 % Topical Cream'],
          ['9004', 'Rare Days Drug 50 MG Oral Tablet'],
        ],
      ),
      drug_exposure: makeTable(
        ['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date', 'days_supply', 'quantity'],
        [
          ...Array.from({ length: 6 }, (_, i) => [`e1_${i}`, String(i + 1), '9001', '2024-01-01', '2024-01-10', '10', '0']),
          ...Array.from({ length: 6 }, (_, i) => [`e2_${i}`, String(10 + i), '9002', '2024-01-01', '2024-01-10', '10', '0']),
          ...Array.from({ length: 6 }, (_, i) => [`e3_${i}`, String(20 + i), '9003', '2024-01-01', '2024-01-10', '10', '0']),
          // 10 exposures across 10 persons, but ONLY 1 person has a known duration (173 days) -> median_days must be suppressed!
          ['e4_0', '100', '9004', '2024-01-01', '', '173', '0'],
          ...Array.from({ length: 9 }, (_, i) => [`e4_${i + 1}`, String(101 + i), '9004', '2024-01-01', '', '', '0']),
        ],
      ),
    },
  };
  const dp = runDoseProfiler(doseDs, { minCellCount: 5 });
  const epo = dp.rows.find(r => r[0] === '9001');
  const fur = dp.rows.find(r => r[0] === '9002');
  const hc = dp.rows.find(r => r[0] === '9003');
  const rareDays = dp.rows.find(r => r[0] === '9004');
  assert.equal(epo[3], 'unit/mL');
  assert.equal(epo[8], '4000.0');
  assert.equal(fur[3], 'mg/mL');
  assert.equal(fur[8], '10.00');
  assert.equal(hc[3], '%');
  assert.equal(hc[8], '1.00');
  assert.equal(rareDays[11], '[suppressed]', 'single known duration among 10 exposures must be suppressed');

  // L2: Censored count <1 or -1 represents 0 cases (not 1 case!)
  const lt1Res = runNetworkAggregator({
    tables: {
      ir: makeTable(
        ['site', 'stratum', 'cases', 'person_years'],
        [
          ['S1', 'OutcomeX', '10', '1000'],
          ['S2', 'OutcomeX', '<1', '500'],
          ['S3', 'OutcomeX', '-1', '500'],
        ],
      ),
    },
  }, { minCellCount: 5 });
  assert.equal(lt1Res.rows[0][2], 0, '<1 and -1 must not be counted as censored nonzero sites');
  assert.equal(lt1Res.rows[0][3], '10');

  // M2: Federated CDM split excludes prevalent cases (within 365-day washout) and truncates time-at-risk at first incident event
  const fedPersons = Array.from({ length: 40 }, (_, i) => [String(i + 1), '8532', '1970']);
  const fedObs = Array.from({ length: 40 }, (_, i) => [String(i + 1), String(i + 1), '2018-01-01', '2023-12-31']);
  // First 10 persons are prevalent (condition on 2018-06-01, inside 365-day washout); next 20 are incident on 2020-01-01; last 10 have no event
  const fedCond = [
    ...Array.from({ length: 10 }, (_, i) => [`p_${i}`, String(i + 1), '192671', '2018-06-01']),
    ...Array.from({ length: 20 }, (_, i) => [`i_${i}`, String(11 + i), '192671', '2020-01-01']),
  ];
  const fedRes = runNetworkAggregator({
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], fedPersons),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], fedObs),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], fedCond),
      concept: makeTable(['concept_id', 'concept_name'], [['192671', 'GI Bleed']]),
    },
  }, { minCellCount: 0 });
  assert.equal(fedRes.rows[0][3], '20', '10 prevalent cases must be excluded, leaving exactly 20 incident cases');
  // At-risk PY: 20 incident persons * ~1 yr (2019-01-01..2020-01-01) + 10 non-events * ~5 yr (2019-01-01..2023-12-31) ≈ 70 PY (not 240 PY!)
  const fedPy = Number(fedRes.rows[0][4]);
  assert.ok(fedPy > 65 && fedPy < 75, `truncated incident PY should be ~70, got ${fedPy}`);

  // M1: PLP ROC interior points must never expose <minCellCount true/false positive counts
  const smallPlpPersons = [];
  const smallPlpObs = [];
  const smallPlpDrug = [];
  const smallPlpCond = [];
  for (let i = 1; i <= 400; i += 1) {
    const pid = String(i);
    const hi = i % 2 === 0;
    smallPlpPersons.push([pid, hi ? '8532' : '8507', hi ? '1945' : '1985']);
    smallPlpObs.push([pid, pid, '2020-01-01', '2025-12-31']);
    smallPlpDrug.push([pid, pid, '1118084', '2022-01-01', '2022-02-01']);
    if (hi) {
      smallPlpCond.push([`c_${i}`, pid, '201826', '2021-06-01']);
      if (i % 4 === 0) smallPlpCond.push([`o_${i}`, pid, '192671', '2022-03-01']);
    } else if (i % 5 === 0) {
      smallPlpCond.push([`o_${i}`, pid, '192671', '2022-03-01']);
    }
  }
  const plpSafe = runPlp({
    tables: {
      person: makeTable(['person_id', 'gender_concept_id', 'year_of_birth'], smallPlpPersons),
      observation_period: makeTable(['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date'], smallPlpObs),
      drug_exposure: makeTable(['drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_end_date'], smallPlpDrug),
      condition_occurrence: makeTable(['condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date'], smallPlpCond),
      concept: makeTable(['concept_id', 'concept_name'], [['1118084', 'Celecoxib'], ['192671', 'GI Bleed'], ['201826', 'Diabetes']]),
    },
  }, { targetDomain: 'drug_exposure', targetConceptIds: '1118084', outcomeConceptIds: '192671', minCellCount: 5 });
  if (plpSafe.plot?.kind === 'roc_cal') {
    const nPos = Number(plpSafe.details.testEvents);
    const nNeg = Number(plpSafe.details.testN) - nPos;
    for (let k = 1; k < plpSafe.plot.rocPoints.length - 1; k += 1) {
      const pt = plpSafe.plot.rocPoints[k];
      const tp = Math.round(pt.tpr * nPos);
      const fp = Math.round(pt.fpr * nNeg);
      assert.ok(tp === 0 || tp >= 5, `ROC interior tp=${tp} must be 0 or >=5`);
      assert.ok(fp === 0 || fp >= 5, `ROC interior fp=${fp} must be 0 or >=5`);
    }
  }

  // H1: 6-cohort LP multi-row anti-leak check (old row-by-row RREF only suppressed 3/15 pairs and pinned mask 40 to <=4)
  const h1Counts = {
    1: 2, 3: 1, 4: 3, 5: 11, 7: 17, 9: 12, 12: 3, 13: 3, 14: 8, 15: 1, 18: 1, 19: 15,
    20: 3, 21: 6, 22: 4, 25: 9, 26: 9, 27: 5, 29: 15, 30: 2, 31: 3, 32: 2, 33: 1, 34: 8,
    35: 2, 36: 2, 37: 7, 38: 8, 39: 29, 40: 1, 41: 9, 42: 8, 43: 2, 46: 4, 49: 3, 50: 21,
    52: 5, 53: 10, 54: 5, 55: 4, 57: 10, 58: 1, 59: 4, 60: 2, 63: 1,
  };
  const h1Rows = [];
  let h1Pid = 1;
  for (const [mStr, cnt] of Object.entries(h1Counts)) {
    const m = Number(mStr);
    for (let t = 0; t < cnt; t += 1) {
      for (let i = 0; i < 6; i += 1) {
        if (m & (1 << i)) h1Rows.push([String(i + 1), String(h1Pid), '2024-01-01', '2024-06-01']);
      }
      h1Pid += 1;
    }
  }
  const h1Res = runCohortOverlap({
    tables: {
      cohort: makeTable(['cohort_definition_id', 'subject_id', 'cohort_start_date', 'cohort_end_date'], h1Rows),
    },
  }, { minCellCount: 5 });
  assert.ok(
    h1Res.details.pairwiseSuppressedCount >= 8 || h1Res.details.cohortTotalsPublished.some(v => !v) || !h1Res.details.publishUnion,
    `LP guard must block multi-row leakage on 6-cohort system (got pairwiseSuppressed=${h1Res.details.pairwiseSuppressedCount})`,
  );

  // M1: PLP ROC gap-sum guard blocks exact recovery when suppressed bins sum to < minCellCount + count - 1
  const m1Ev = [1, 1, 9, 1, 10, 3, 1, 27, 1, 2];
  const m1Bins = m1Ev.map((events, i) => ({ bin: i + 1, n: 40, events }));
  const m1Sup = m1Bins.map(b => b.events > 0 && b.events < 5);
  const m1Pts = buildSafeRocPoints(m1Bins, m1Sup, {
    testSup: false,
    testEvents: m1Ev.reduce((a, b) => a + b, 0),
    totalN: 400,
    minCellCount: 5,
  });
  assert.equal(m1Pts.length, 0, 'ROC must suppress points that leave 3 suppressed bins summing to 3 events');

  // Lowercase concept_id Concept Set wrapper stays consistent (no stale lowercase concept_id)
  const lowerRes = runVocabAudit({
    ...vocabDs,
    extraFiles: [
      {
        name: 'lower.json',
        bytes: new TextEncoder().encode(JSON.stringify({
          name: 'Lowercase Set',
          items: [{ concept: { concept_id: 201, concept_name: 'Dep Cond', domain_id: 'Condition' } }],
        })),
      },
    ],
  }, { minCellCount: 5 });
  const lowerJson = JSON.parse(lowerRes.artifacts.find(a => a.name === 'upgraded_concept_set.json').content);
  assert.equal(lowerJson.items[0].concept.concept_id, 202);
  assert.equal(lowerJson.items[0].concept.CONCEPT_ID, undefined);
});
