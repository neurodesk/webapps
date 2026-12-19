import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8 } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { buildPersonPathway, runTreatmentPathways } from '../src/pathways.js';
import { fitSccsConditionalPoisson, normalTwoSidedP, runSccsAnalysis } from '../src/sccs.js';
import { computeAuprc, deLongAucCi, runPatientLevelPrediction } from '../src/plp.js';
import { calibrateEstimate, fitEmpiricalNull, poolMetaAnalysis, runMetaCalibration } from '../src/meta-calibration.js';
import { convertClinicalUnit, runLabHarmonizer } from '../src/lab-harmonizer.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

test('treatment pathways traces lines, detects combination therapy, collapses repeats and rolls up small pathways with complementary suppression', async () => {
  // Unit test for combination merging & repeat collapse
  const pw = buildPersonPathway([
    { startDay: 10, endDay: 60, label: 'Drug B' },
    { startDay: 20, endDay: 70, label: 'Drug A' }, // starts within 30d & overlaps -> "Drug A + Drug B"
    { startDay: 100, endDay: 130, label: 'Drug C' },
    { startDay: 140, endDay: 170, label: 'Drug C' }, // consecutive repeat -> collapses
  ], { indexDay: 5, combinationWindow: 30, collapseRepeats: true });
  assert.deepEqual(pw.steps, ['Drug A + Drug B', 'Drug C']);
  assert.equal(pw.firstStartDay, 10);
  assert.equal(pw.secondStartDay, 100);

  // Full dataset test: 12 persons on Celecoxib, 8 on Diclofenac, 2 on Celecoxib -> Diclofenac (<5 -> rolled up + absorbs smallest visible so complement can't solve 2!)
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  let eid = 1;
  for (let i = 1; i <= 22; i += 1) {
    personRows.push(`${i},8532,1970`);
    obsRows.push(`${i},${i},2019-01-01,2023-12-31,44814724`);
    condRows.push(`${i},${i},80180,2020-01-01,2020-01-01,32020`);
    if (i <= 12) {
      eraRows.push(`${eid++},${i},1118084,2020-01-10,2020-04-10,1`);
    } else if (i <= 20) {
      eraRows.push(`${eid++},${i},1124300,2020-01-10,2020-04-10,1`);
    } else {
      eraRows.push(`${eid++},${i},1118084,2020-01-10,2020-02-10,1`);
      eraRows.push(`${eid++},${i},1124300,2020-04-01,2020-06-01,1`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
    makeFile('DRUG_ERA.csv', eraRows.join('\n')),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31,',
      '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31,',
      '1124300,diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31,',
    ].join('\n')),
  ]);

  const res = runTreatmentPathways(bundle, {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    eventConceptIds: '1118084,1124300',
    minCellCount: 5,
  });
  // Exact unique pathway count is withheld when pathways are suppressed; only visible count is exposed
  assert.equal(res.details.uniquePathways, null);
  assert.equal(res.details.visiblePathways, 1);
  assert.equal(res.stats['Switched (>= 2 lines)'], '[suppressed]');
  assert.ok(res.rows.some(r => r[0] === 'celecoxib' && r[2] === '12'));
  assert.ok(res.rows.some(r => r[0] === 'Other / suppressed pathways' && r[2] === '10'));
  // Suppressed transitions must roll up without revealing rare drug labels or Layer-1 totals
  assert.ok(!res.transitionsCsv.includes('diclofenac'));
});

test('treatment pathways protects Switched stat, per-layer transitions and multi-layer roll-up against subtraction leaks', async () => {
  // Reproduces H1 (50 A, 40 A->C, 3 A->B, 20 C) and H1b (+ 6 A->C->D)
  const buildPathwaysBundle = includeThreeLine => {
    const personRows = ['person_id,gender_concept_id,year_of_birth'];
    const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
    const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
    const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
    let pid = 0;
    let eid = 1;
    const addPerson = seq => {
      pid += 1;
      personRows.push(`${pid},8532,1970`);
      obsRows.push(`${pid},${pid},2019-01-01,2023-12-31,44814724`);
      condRows.push(`${pid},${pid},80180,2020-01-01,2020-01-01,32020`);
      seq.forEach((cid, idx) => {
        const m = 1 + idx * 3;
        const mm = String(m).padStart(2, '0');
        const mmEnd = String(m + 1).padStart(2, '0');
        eraRows.push(`${eid++},${pid},${cid},2020-${mm}-10,2020-${mmEnd}-10,1`);
      });
    };
    for (let i = 0; i < 50; i += 1) addPerson([1]);
    for (let i = 0; i < 40; i += 1) addPerson([1, 3]);
    for (let i = 0; i < 3; i += 1) addPerson([1, 2]);
    for (let i = 0; i < 20; i += 1) addPerson([3]);
    if (includeThreeLine) {
      for (let i = 0; i < 6; i += 1) addPerson([1, 3, 4]);
    }
    return loadOmopFiles([
      makeFile('PERSON.csv', personRows.join('\n')),
      makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
      makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
      makeFile('DRUG_ERA.csv', eraRows.join('\n')),
      makeFile('CONCEPT.csv', [
        'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
        '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,396275006,1970-01-01,2099-12-31,',
        '1,DrugA,Drug,RxNorm,Ingredient,S,1,1970-01-01,2099-12-31,',
        '2,DrugB,Drug,RxNorm,Ingredient,S,2,1970-01-01,2099-12-31,',
        '3,DrugC,Drug,RxNorm,Ingredient,S,3,1970-01-01,2099-12-31,',
        '4,DrugD,Drug,RxNorm,Ingredient,S,4,1970-01-01,2099-12-31,',
      ].join('\n')),
    ]);
  };

  // Case 1: only 1 multi-line pathway absorbed (A->B = 3) alongside single-line C = 20 -> Switched & Layer 1 total must be suppressed!
  const b1 = await buildPathwaysBundle(false);
  const r1 = runTreatmentPathways(b1, { targetDomain: 'condition_occurrence', targetConceptIds: '80180', eventConceptIds: '1,2,3', minCellCount: 5 });
  assert.equal(r1.stats['Switched (>= 2 lines)'], '[suppressed]');
  assert.ok(!r1.transitionsCsv.includes('DrugB'));
  assert.ok(!r1.transitionsCsv.includes(',43,'), 'Layer 1 transition must not publish total 43 when Switched is suppressed');
  assert.ok(r1.transitionsCsv.includes('Line 1: Other / suppressed,Line 2: Other / suppressed,[suppressed]'));

  // Case 2: two multi-line pathways absorbed (A->B = 3 and A->C->D = 6) -> Layer 2 single-source Other must be suppressed so 9 - 6 cannot reveal 3!
  const b2 = await buildPathwaysBundle(true);
  const r2 = runTreatmentPathways(b2, { targetDomain: 'condition_occurrence', targetConceptIds: '80180', eventConceptIds: '1,2,3,4', minCellCount: 5 });
  assert.ok(!r2.transitionsCsv.includes('DrugB'));
  assert.ok(!r2.transitionsCsv.includes('DrugD'));
  assert.ok(r2.transitionsCsv.includes('Line 2: Other / suppressed,Line 3: Other / suppressed,[suppressed]'));

  // Case 3 (High 1): untreated < minCellCount must suppress Target Cohort & share_of_target_pct so Target - Treated cannot solve untreated!
  const p3 = ['person_id,gender_concept_id,year_of_birth'];
  const o3 = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const c3 = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const e3 = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  let id3 = 0;
  let ed3 = 1;
  const push3 = seq => {
    id3 += 1;
    p3.push(`${id3},8532,1970`);
    o3.push(`${id3},${id3},2019-01-01,2023-12-31,44814724`);
    c3.push(`${id3},${id3},80180,2020-01-01,2020-01-01,32020`);
    seq.forEach((cid, i) => {
      const m = String(1 + i * 2).padStart(2, '0');
      e3.push(`${ed3++},${id3},${cid},2020-${m}-10,2020-${m}-28,1`);
    });
  };
  for (let i = 0; i < 40; i += 1) push3([1]);
  for (let i = 0; i < 30; i += 1) push3([2]);
  for (let i = 0; i < 3; i += 1) push3([3]);
  for (let i = 0; i < 3; i += 1) push3([4]);
  for (let i = 0; i < 2; i += 1) push3([]); // 2 untreated!
  const b3 = await loadOmopFiles([
    makeFile('PERSON.csv', p3.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', o3.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', c3.join('\n')),
    makeFile('DRUG_ERA.csv', e3.join('\n')),
    makeFile('CONCEPT.csv', 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason\n80180,OA,Condition,SNOMED,Clinical Finding,S,1,1970-01-01,2099-12-31,\n1,DrugA,Drug,RxNorm,Ingredient,S,1,1970-01-01,2099-12-31,\n2,DrugB,Drug,RxNorm,Ingredient,S,2,1970-01-01,2099-12-31,\n3,DrugC,Drug,RxNorm,Ingredient,S,3,1970-01-01,2099-12-31,\n4,DrugD,Drug,RxNorm,Ingredient,S,4,1970-01-01,2099-12-31,\n'),
  ]);
  const r3 = runTreatmentPathways(b3, { targetDomain: 'condition_occurrence', targetConceptIds: '80180', eventConceptIds: '1,2,3,4', minCellCount: 5 });
  assert.equal(r3.stats['Target Cohort'], '[suppressed]');
  assert.equal(r3.stats['Treated Persons'], '[suppressed]');
  assert.equal(r3.details.targetN, '[suppressed]');
  assert.equal(r3.details.untreatedN, '[suppressed]');
  assert.ok(r3.rows.every(row => row[4] === '—'));

  // Case 4 (Medium 3 & Medium 4): Combination complement inside Other AND adjacent layer differences (depth 2, 3, 4)
  const p4 = ['person_id,gender_concept_id,year_of_birth'];
  const o4 = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const c4 = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const e4 = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  let id4 = 0;
  let ed4 = 1;
  const pushCombo = (lines) => {
    id4 += 1;
    p4.push(`${id4},8532,1970`);
    o4.push(`${id4},${id4},2019-01-01,2023-12-31,44814724`);
    c4.push(`${id4},${id4},80180,2020-01-01,2020-01-01,32020`);
    lines.forEach((drugs, lIdx) => {
      const m = String(1 + lIdx * 2).padStart(2, '0');
      drugs.forEach(cid => {
        e4.push(`${ed4++},${id4},${cid},2020-${m}-10,2020-${m}-28,1`);
      });
    });
  };
  for (let i = 0; i < 40; i += 1) pushCombo([[1]]);
  for (let i = 0; i < 30; i += 1) pushCombo([[2]]);
  for (let i = 0; i < 20; i += 1) pushCombo([[1, 2]]); // visible combo A+B = 20
  for (let i = 0; i < 3; i += 1) pushCombo([[1, 3]]);  // absorbed combo A+C = 3
  for (let i = 0; i < 3; i += 1) pushCombo([[2, 3]]);  // absorbed combo B+C = 3
  for (let i = 0; i < 2; i += 1) pushCombo([[4]]);     // absorbed single non-combo D = 2 -> Other(8) - Combo(6) would leak 2!
  // Plus absorbed 2-line (4), 3-line (2), 4-line (3) to test adjacent layer differences (Layer 2 vs Layer 3)
  for (let i = 0; i < 4; i += 1) pushCombo([[1], [4]]);
  for (let i = 0; i < 2; i += 1) pushCombo([[1], [2], [4]]);
  for (let i = 0; i < 3; i += 1) pushCombo([[2], [1], [3], [4]]);
  const b4 = await loadOmopFiles([
    makeFile('PERSON.csv', p4.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', o4.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', c4.join('\n')),
    makeFile('DRUG_ERA.csv', e4.join('\n')),
    makeFile('CONCEPT.csv', 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason\n80180,OA,Condition,SNOMED,Clinical Finding,S,1,1970-01-01,2099-12-31,\n1,DrugA,Drug,RxNorm,Ingredient,S,1,1970-01-01,2099-12-31,\n2,DrugB,Drug,RxNorm,Ingredient,S,2,1970-01-01,2099-12-31,\n3,DrugC,Drug,RxNorm,Ingredient,S,3,1970-01-01,2099-12-31,\n4,DrugD,Drug,RxNorm,Ingredient,S,4,1970-01-01,2099-12-31,\n'),
  ]);
  const r4 = runTreatmentPathways(b4, { targetDomain: 'condition_occurrence', targetConceptIds: '80180', eventConceptIds: '1,2,3,4', minCellCount: 5 });
  assert.equal(r4.stats['Combination Therapy'], '[suppressed]');
  assert.ok(r4.transitionsCsv.includes('Line 2: Other / suppressed,Line 3: Other / suppressed,[suppressed]'));
  assert.ok(r4.transitionsCsv.includes('Line 3: Other / suppressed,Line 4: Other / suppressed,[suppressed]'));
});

test('Farrington SCCS conditional Poisson MLE recovers exact closed-form IRR, handles pre-exposure window and applies suppression', async () => {
  // Exact analytical check: symmetric cases each with t0 = 300d unexposed, t1 = 100d exposed;
  // 20 events in exposed, 20 events in unexposed -> exact conditional MLE is IRR = (20/100) / (20/300) = 3.000!
  const syntheticCases = [
    ...Array.from({ length: 20 }, () => ({ times: [300, 100], events: [0, 1] })),
    ...Array.from({ length: 20 }, () => ({ times: [300, 100], events: [1, 0] })),
  ];
  const mle = fitSccsConditionalPoisson(syntheticCases);
  assert.equal(mle.converged, true);
  assert.ok(Math.abs(Math.exp(mle.beta[0]) - 3.0) < 1e-5);
  // Exact Fisher information for symmetric binary cases: n * p * (1 - p) with p = (100*3)/(300+100*3) = 0.5 -> I = 40 * 0.25 = 10 -> SE = sqrt(0.1)
  assert.ok(Math.abs(mle.se[0] - Math.sqrt(0.1)) < 1e-5);
  assert.ok(normalTwoSidedP(1.959964) > 0.049 && normalTwoSidedP(1.959964) < 0.051);

  // Full OMOP dataset check with 10 exposed cases + 10 unexposed cases
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const eraRows = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  for (let i = 1; i <= 20; i += 1) {
    obsRows.push(`${i},${i},2020-01-01,2020-12-31,44814724`);
    eraRows.push(`${i},${i},1118084,2020-06-01,2020-07-30,1`); // 60d exposed
    // First 10 have event during exposure (June 15), next 10 during unexposed baseline (Feb 15)
    condRows.push(`${i},${i},192671,${i <= 10 ? '2020-06-15' : '2020-02-15'},${i <= 10 ? '2020-06-15' : '2020-02-15'},32020`);
  }
  const bundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('DRUG_ERA.csv', eraRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
  ]);
  const sccs = runSccsAnalysis(bundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    minCellCount: 5,
  });
  assert.equal(sccs.details.converged, true);
  assert.equal(sccs.details.informativeCases, '20');
  // 60d exposed vs 306d unexposed with 10 vs 10 events -> IRR = 306 / 60 = 5.10
  const expRow = sccs.rows.find(r => r[0] === 'Exposed risk window');
  assert.ok(Math.abs(expRow[3] - 5.1) < 0.05);
  assert.equal(sccs.plot.kind, 'forest');

  // Regression M2: when firstOutcomeOnly is true, an outcome during the naive period (day 10 with naive=30)
  // prevents a later recurrence during exposure from counting as an incident first outcome!
  const naiveObs = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const naiveEra = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date,drug_exposure_count'];
  const naiveCond = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  let ncid = 1;
  for (let i = 1; i <= 10; i += 1) {
    naiveObs.push(`${i},${i},2020-01-01,2020-12-31,44814724`);
    naiveEra.push(`${i},${i},1118084,2020-06-01,2020-07-30,1`);
    if (i <= 3) {
      // Naive-period event (day 10) + exposed recurrence (June 15): must be excluded when firstOutcomeOnly=true!
      naiveCond.push(`${ncid++},${i},192671,2020-01-10,2020-01-10,32020`);
      naiveCond.push(`${ncid++},${i},192671,2020-06-15,2020-06-15,32020`);
    } else if (i <= 6) {
      naiveCond.push(`${ncid++},${i},192671,2020-06-15,2020-06-15,32020`);
    } else {
      naiveCond.push(`${ncid++},${i},192671,2020-03-15,2020-03-15,32020`);
    }
  }
  const naiveBundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', naiveObs.join('\n')),
    makeFile('DRUG_ERA.csv', naiveEra.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', naiveCond.join('\n')),
  ]);
  const naiveRes = runSccsAnalysis(naiveBundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    naivePeriodDays: 30,
    firstOutcomeOnly: true,
    minCellCount: 0,
  });
  assert.equal(naiveRes.details.priorOrNaiveExcluded, '3');
  assert.equal(naiveRes.details.informativeCases, '7');
  const naiveExpRow = naiveRes.rows.find(r => r[0] === 'Exposed risk window');
  assert.equal(naiveExpRow[1], '3');
});

test('patient-level prediction performs zero-leakage stratified train/test L2 logistic modeling, DeLong AUROC CI and AUPRC', async () => {
  // Exact DeLong & AUPRC unit checks
  const dl = deLongAucCi([0, 0, 0, 1, 1, 1], [0.1, 0.2, 0.3, 0.7, 0.8, 0.9]);
  assert.equal(dl.auc, 1);
  assert.equal(dl.se, 0);
  assert.equal(computeAuprc([0, 0, 1, 1], [0.1, 0.2, 0.8, 0.9]), 1);

  // Synthetic 60-person OMOP cohort where older subjects (yob <= 1945) have high outcome risk
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  let cid = 1;
  for (let i = 1; i <= 60; i += 1) {
    const isOld = i <= 30;
    personRows.push(`${i},${i % 2 === 0 ? 8532 : 8507},${isOld ? 1940 : 1985}`);
    obsRows.push(`${i},${i},2018-01-01,2023-12-31,44814724`);
    condRows.push(`${cid++},${i},80180,2020-01-01,2020-01-01,32020`);
    // 22/30 older patients have outcome, 4/30 younger patients have outcome
    if ((isOld && i <= 22) || (!isOld && i <= 34)) {
      condRows.push(`${cid++},${i},192671,2020-06-01,2020-06-01,32020`);
    }
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
  ]);
  const plp = runPatientLevelPrediction(bundle, {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    outcomeConceptIds: '192671',
    testFraction: 0.3,
    minCellCount: 0,
    seed: 7,
  });
  assert.equal(plp.details.converged, true);
  assert.ok(plp.details.testAuc > 0.75, `Expected strong held-out AUROC, got ${plp.details.testAuc}`);
  assert.ok(plp.details.brier < 0.25);
  assert.ok(Number.isFinite(plp.details.calibrationInTheLarge));
  assert.ok(Number.isFinite(plp.details.recalibrationIntercept));
  assert.ok(plp.predictionsCsv.startsWith('subject_id,index_date,observed_outcome,predicted_risk,'));
  // M6: transferCsv must export aggregate coefficients, NEVER patient-level predictions!
  assert.ok(plp.transferCsv.startsWith('predictor,std_log_or,'));
  assert.ok(!plp.transferCsv.includes('subject_id'));

  // Regression M5 + Low 2: requireTimeAtRisk excludes non-cases censored early by obs_end OR death
  const shortObsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const deathRows = ['person_id,death_date'];
  for (let i = 1; i <= 60; i += 1) {
    // Persons 51..58 censored by obs_end after 30 days; persons 59..60 censored by death after 30 days
    const endDate = i >= 51 && i <= 58 ? '2020-01-31' : '2023-12-31';
    shortObsRows.push(`${i},${i},2018-01-01,${endDate},44814724`);
    if (i >= 59) deathRows.push(`${i},2020-01-31`);
  }
  const shortBundle = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', shortObsRows.join('\n')),
    makeFile('DEATH.csv', deathRows.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
  ]);
  const plpTar = runPatientLevelPrediction(shortBundle, {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    outcomeConceptIds: '192671',
    requireTimeAtRisk: true,
    minCellCount: 0,
    seed: 7,
  });
  assert.equal(plpTar.details.lostToFollowUpExcluded, '10');
  assert.equal(Number(plpTar.details.trainN) + Number(plpTar.details.testN), 50);
});

test('meta-analysis pools fixed & DerSimonian-Laird random effects and calibrates against OHDSI empirical null', async () => {
  // Analytical meta-analysis check: 3 identical-SE sites [0.2, 0.4, 0.6], SE = 0.1
  // Fixed mean = 0.4, w_i = 100, Q = 100*(0.04 + 0 + 0.04) = 8, df = 2, I^2 = (8-2)/8 = 75%, C = 300 - 30000/300 = 200, tau^2 = 6/200 = 0.03
  const meta = poolMetaAnalysis([
    { logRr: 0.2, se: 0.1 },
    { logRr: 0.4, se: 0.1 },
    { logRr: 0.6, se: 0.1 },
  ]);
  assert.ok(Math.abs(meta.fixed.logRr - 0.4) < 1e-9);
  assert.ok(Math.abs(meta.Q - 8.0) < 1e-9);
  assert.ok(Math.abs(meta.I2 - 75.0) < 1e-9);
  assert.ok(Math.abs(meta.tau2 - 0.03) < 1e-9);

  // Empirical null with systematic positive bias (+0.3) and overdispersion across 8 negative controls
  const ncs = [0.1, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.35].map(v => ({ logRr: v, se: 0.05 }));
  const nullDist = fitEmpiricalNull(ncs);
  assert.ok(Math.abs(nullDist.mu - 0.3) < 0.02);
  assert.ok(nullDist.sigma > 0.05);
  const cal = calibrateEstimate(0.3, 0.05, nullDist);
  assert.ok(cal.p > 0.8, 'Target estimate equal to systematic bias should calibrate to null p > 0.8');

  // Mode A CSV import check — also verifies M4: positive_control rows must NEVER enter the empirical null!
  const csvBundle = await loadOmopFiles([
    makeFile('network_estimates.csv', [
      'site,estimate_type,outcome_name,log_rr,se_log_rr',
      'Site_A,target,GI Bleed,0.65,0.12',
      'Site_B,target,GI Bleed,0.52,0.15',
      'Site_C,composite,GI Bleed,0.70,0.14',
      'Site_A,negative_control,Ingrown nail,0.18,0.08',
      'Site_A,negative_control,Sprain,0.22,0.09',
      'Site_B,negative_control,Sinusitis,0.15,0.08',
      'Site_C,negative_control,Otitis,0.25,0.10',
      'Site_A,positive_control,Known Harm,1.40,0.10',
      'Site_B,positive_control,Known Harm,1.50,0.10',
    ].join('\n')),
  ]);
  const res = runMetaCalibration(csvBundle, { minCellCount: 0 });
  assert.equal(res.details.mode, 'imported-estimates');
  assert.equal(res.details.k, 3);
  assert.equal(res.stats['Negative Controls'], '4');
  assert.ok(res.details.empiricalNull.mu < 0.3, 'positive_control rows must not shift empirical null');
  assert.ok(res.details.calibratedRandom.rr < res.details.random.rr);
  assert.equal(res.plot.kind, 'forest');

  // Verify per-site calibration before pooling activates when every target site has >= 3 site-level NCs
  const perSiteBundle = await loadOmopFiles([
    makeFile('per_site_estimates.csv', [
      'site,estimate_type,outcome_name,log_rr,se_log_rr',
      'Site_A,target,GI Bleed,0.65,0.12',
      'Site_B,target,GI Bleed,0.52,0.15',
      'Site_A,negative_control,NC1,0.15,0.08',
      'Site_A,negative_control,NC2,0.20,0.09',
      'Site_A,negative_control,NC3,0.25,0.08',
      'Site_B,negative_control,NC1,0.05,0.08',
      'Site_B,negative_control,NC2,0.10,0.09',
      'Site_B,negative_control,NC3,0.15,0.10',
    ].join('\n')),
  ]);
  const perSiteRes = runMetaCalibration(perSiteBundle, { minCellCount: 0 });
  assert.equal(perSiteRes.details.calibrationScope, 'per-site-before-pooling');

  // Regression H2: local OMOP mode with sparse arm counts (< minCellCount) must throw, never fall back to unsuppressed strata!
  const sparseBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n1,8532,1970\n2,8532,1970\n3,8507,1970\n4,8507,1970\n5,8532,1970\n6,8507,1970\n'),
    makeFile('OBSERVATION_PERIOD.csv', 'observation_period_id,person_id,observation_period_start_date,observation_period_end_date\n1,1,2019-01-01,2023-12-31\n2,2,2019-01-01,2023-12-31\n3,3,2019-01-01,2023-12-31\n4,4,2019-01-01,2023-12-31\n5,5,2019-01-01,2023-12-31\n6,6,2019-01-01,2023-12-31\n'),
    makeFile('DRUG_ERA.csv', 'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date\n1,1,1118084,2020-01-01,2020-06-01\n2,2,1118084,2020-01-01,2020-06-01\n3,3,1118084,2020-01-01,2020-06-01\n4,4,1124300,2020-01-01,2020-06-01\n5,5,1124300,2020-01-01,2020-06-01\n6,6,1124300,2020-01-01,2020-06-01\n'),
    makeFile('CONDITION_OCCURRENCE.csv', 'condition_occurrence_id,person_id,condition_concept_id,condition_start_date\n1,1,192671,2020-02-01\n2,2,192671,2020-02-01\n3,4,192671,2020-02-01\n4,5,192671,2020-02-01\n5,6,192671,2020-02-01\n'),
  ]);
  assert.throws(
    () => runMetaCalibration(sparseBundle, { targetConceptIds: '1118084', comparatorConceptIds: '1124300', outcomeConceptIds: '192671', minCellCount: 5 }),
    /below minCellCount/,
  );
});

test('lab harmonizer detects multi-unit mixing, converts UCUM units accurately and flags implausible values', async () => {
  // Exact conversion checks
  const glu = convertClinicalUnit(5.55, 'mmol/L', 'Glucose [Moles/volume] in Serum', 'conventional');
  assert.equal(glu.unit, 'mg/dL');
  assert.equal(glu.converted, true);
  assert.ok(Math.abs(glu.value - 100.0) < 0.2);

  const cr = convertClinicalUnit(88.4, 'umol/L', 'Creatinine [Moles/volume]', 'conventional');
  assert.equal(cr.unit, 'mg/dL');
  assert.ok(Math.abs(cr.value - 1.0) < 0.01);

  const temp = convertClinicalUnit(98.6, '[degF]', 'Body temperature', 'conventional');
  assert.equal(temp.unit, 'Cel');
  assert.ok(Math.abs(temp.value - 37.0) < 0.01);

  // Full OMOP measurement multi-unit audit
  const measRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value,range_low,range_high'];
  let id = 1;
  for (let i = 1; i <= 6; i += 1) measRows.push(`${id++},${i},3004501,2020-01-01,100,8840,mg/dL,70,110`);
  for (let i = 7; i <= 12; i += 1) measRows.push(`${id++},${i},3004501,2020-01-01,5.55,8753,mmol/L,3.9,6.1`);
  measRows.push(`${id++},13,3004501,2020-01-01,5000,8840,mg/dL,70,110`); // implausible & out of range!

  const bundle = await loadOmopFiles([
    makeFile('MEASUREMENT.csv', measRows.join('\n')),
    makeFile('CONCEPT.csv', 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason\n3004501,Glucose in Serum,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31,\n'),
  ]);
  const res = runLabHarmonizer(bundle, { targetUnitSystem: 'conventional', minCellCount: 5 });
  assert.equal(res.details.multiUnitConcepts, 1);
  assert.equal(res.details.convertedRows, '6');
  assert.equal(res.rows[0][7], 'MULTI_UNIT');
  assert.ok(res.harmonizedCsv.includes(',mg/dL,Yes'));

  // Regression M3: distinct Urea vs BUN factors, no false-positive CRP/ratio/HbA1c/urine matching, and unit 8588 = mm (not m)
  const urea = convertClinicalUnit(30, 'mg/dL', 'Urea [Mass/volume] in Serum or Plasma', 'si');
  assert.equal(urea.unit, 'mmol/L');
  assert.ok(Math.abs(urea.value - (30 / 6.006)) < 0.02, `Urea must use 6.006 factor, got ${urea.value}`);
  const bun = convertClinicalUnit(14, 'mg/dL', 'Urea nitrogen [Mass/volume] in Serum or Plasma', 'si');
  assert.ok(Math.abs(bun.value - (14 / 2.801)) < 0.02);
  const crp = convertClinicalUnit(45, 'mg/L', 'C reactive protein [Mass/volume] in Serum', 'conventional');
  assert.equal(crp.spec, null, 'CRP must not match total protein rule');
  const acr = convertClinicalUnit(120, 'mg/g', 'Albumin/Creatinine [Mass Ratio] in Urine', 'conventional');
  assert.equal(acr.spec, null, 'ACR must not match serum creatinine rule');
  const a1c = convertClinicalUnit(48, 'mmol/mol', 'Hemoglobin A1c/Hemoglobin.total in Blood', 'conventional');
  assert.equal(a1c.spec, null, 'HbA1c must not match hemoglobin rule');

  // Regression H3: complementary suppression across concepts AND within-concept unit partitions prevents subtraction recovery
  const h3Rows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value'];
  let hid = 1;
  for (let i = 1; i <= 20; i += 1) h3Rows.push(`${hid++},${i},3004501,2020-01-01,95,8840,mg/dL`);
  for (let i = 21; i <= 23; i += 1) h3Rows.push(`${hid++},${i},3004501,2020-01-01,5.5,8753,mmol/L`);
  for (let i = 1; i <= 2; i += 1) h3Rows.push(`${hid++},${i},3099999,2020-01-01,1000,8840,copies/mL`);
  // Plus a CRP concept (10 rows at 45 mg/L) to verify CRP is never flagged IMPLAUSIBLE
  for (let i = 1; i <= 10; i += 1) h3Rows.push(`${hid++},${i},3020460,2020-01-01,45,8751,mg/L`);
  const h3Bundle = await loadOmopFiles([
    makeFile('MEASUREMENT.csv', h3Rows.join('\n')),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '3004501,Glucose [Mass/volume] in Serum,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31,',
      '3099999,HIV 1 RNA,Measurement,LOINC,Lab Test,S,20447-9,1970-01-01,2099-12-31,',
      '3020460,C reactive protein [Mass/volume] in Serum,Measurement,LOINC,Lab Test,S,1988-5,1970-01-01,2099-12-31,',
    ].join('\n')),
  ]);
  const h3Res = runLabHarmonizer(h3Bundle, { targetUnitSystem: 'conventional', minCellCount: 5 });
  const hivRow = h3Res.rows.find(r => r[0] === 3099999);
  const crpRow = h3Res.rows.find(r => r[0] === 3020460);
  const gluRow = h3Res.rows.find(r => r[0] === 3004501);
  // Both HIV (2) and its smallest complement CRP (10) must be suppressed across concepts
  assert.equal(hivRow[2], '[suppressed]');
  assert.equal(crpRow[2], '[suppressed]');
  assert.equal(crpRow[7], 'OK', 'CRP 45 mg/L must not be marked IMPLAUSIBLE');
  // Within Glucose, both mg/dL (20) and mmol/L (3) must be suppressed AND converted summary masked
  assert.ok(gluRow[6].includes('mg/dL ([suppressed])') && gluRow[6].includes('mmol/L ([suppressed])'));
  assert.equal(gluRow[5], '—');
  assert.equal(h3Res.stats['UCUM Converted'], '[suppressed]');
  // Complement CRP's unit count must also be masked so 10 cannot be read out of distinct_units
  assert.ok(crpRow[6].includes('mg/L ([suppressed])'));

  // Regression High 2 (converted_rows unit leak): 98 mmol/L + 2 mg/dL -> converted_rows & UCUM Converted MUST be suppressed!
  const convLeakRows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value'];
  let clid = 1;
  for (let i = 1; i <= 98; i += 1) convLeakRows.push(`${clid++},${i},3004501,2020-01-01,5.5,8753,mmol/L`);
  for (let i = 99; i <= 100; i += 1) convLeakRows.push(`${clid++},${i},3004501,2020-01-01,95,8840,mg/dL`);
  const convLeakBundle = await loadOmopFiles([
    makeFile('MEASUREMENT.csv', convLeakRows.join('\n')),
    makeFile('CONCEPT.csv', 'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason\n3004501,Glucose [Mass/volume] in Serum,Measurement,LOINC,Lab Test,S,2345-7,1970-01-01,2099-12-31,\n'),
  ]);
  const convLeakRes = runLabHarmonizer(convLeakBundle, { targetUnitSystem: 'conventional', minCellCount: 5 });
  assert.equal(convLeakRes.rows[0][8], '[suppressed]', 'converted_rows must be suppressed when within-concept units are suppressed');
  assert.equal(convLeakRes.stats['UCUM Converted'], '[suppressed]');

  // Regression Medium 5 + flagged_rows lower-bound leak (F1):
  // Sodium=100, Potassium=60 (all 60 out-of-range!), RareA=1, RareB=1 -> Potassium must be absorbed AND its
  // flagged_rows (60) must ALSO be suppressed so `62 - 60 = 2` cannot pin RareA=1, RareB=1!
  const m5Rows = ['measurement_id,person_id,measurement_concept_id,measurement_date,value_as_number,unit_concept_id,unit_source_value,range_low,range_high'];
  let m5id = 1;
  for (let i = 1; i <= 100; i += 1) m5Rows.push(`${m5id++},${i},3019550,2020-01-01,140,9557,mmol/L,135,145`);
  for (let i = 1; i <= 60; i += 1) m5Rows.push(`${m5id++},${i},3023103,2020-01-01,8.5,9557,mmol/L,3.5,5.0`);
  m5Rows.push(`${m5id++},1,3099901,2020-01-01,10,9557,mmol/L,5,20`);
  m5Rows.push(`${m5id++},2,3099902,2020-01-01,20,9557,mmol/L,5,30`);
  const m5Bundle = await loadOmopFiles([
    makeFile('MEASUREMENT.csv', m5Rows.join('\n')),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '3019550,Sodium,Measurement,LOINC,Lab Test,S,2951-2,1970-01-01,2099-12-31,',
      '3023103,Potassium,Measurement,LOINC,Lab Test,S,2823-3,1970-01-01,2099-12-31,',
      '3099901,RareA,Measurement,LOINC,Lab Test,S,1,1970-01-01,2099-12-31,',
      '3099902,RareB,Measurement,LOINC,Lab Test,S,2,1970-01-01,2099-12-31,',
    ].join('\n')),
  ]);
  const m5Res = runLabHarmonizer(m5Bundle, { targetUnitSystem: 'conventional', minCellCount: 5 });
  const kRow = m5Res.rows.find(r => r[0] === 3023103);
  assert.equal(m5Res.rows.find(r => r[0] === 3019550)[2], '100');
  assert.equal(kRow[2], '[suppressed]', 'Potassium must be absorbed so 1+1=2 cannot be recovered');
  assert.equal(kRow[11], '[suppressed]', 'Potassium flagged_rows (60) must be suppressed so 62-60 cannot pin RareA=1, RareB=1');
  assert.equal(m5Res.details.outOfRangeRows, '[suppressed]');
  assert.equal(m5Res.rows.find(r => r[0] === 3099901)[2], '[suppressed]');
  assert.equal(m5Res.rows.find(r => r[0] === 3099902)[2], '[suppressed]');
});
