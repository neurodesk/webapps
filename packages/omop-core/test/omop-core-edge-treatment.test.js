import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { strToU8, unzipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runTreatmentPathways } from '../src/pathways.js';
import { runOncologyEpisodes } from '../src/oncology.js';
import { runSyntheticGen } from '../src/synthetic-gen.js';
import { runUtilizationProfile } from '../src/utilization.js';
import { buildOmopEras } from '../src/eras.js';
import { runDoseProfiler } from '../src/dose-profiler.js';
import { runStrategusStudio } from '../src/strategus-studio.js';
import { runPropensityBalance } from '../src/propensity.js';
import { runSccsAnalysis } from '../src/sccs.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeJsonFile(name, obj) {
  return makeFile(name, JSON.stringify(obj));
}

test('treatment pathways are invariant to eventConceptIds order for combination drug products', async () => {
  const bundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
      '80180,Osteoarthritis,Condition,SNOMED,Clinical Finding,S,',
      '1125315,Acetaminophen,Drug,RxNorm,Ingredient,S,',
      '1174888,Hydrocodone,Drug,RxNorm,Ingredient,S,',
      '1124957,Oxycodone,Drug,RxNorm,Ingredient,S,',
      '40222846,Acetaminophen 325 MG / Hydrocodone 5 MG Oral Tablet,Drug,RxNorm,Clinical Drug,S,',
      '40223764,Acetaminophen 325 MG / Oxycodone 5 MG Oral Tablet,Drug,RxNorm,Clinical Drug,S,',
    ].join('\n')),
    makeFile('CONCEPT_ANCESTOR.csv', [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
      '1125315,1125315,0,0',
      '1174888,1174888,0,0',
      '1124957,1124957,0,0',
      '1125315,40222846,1,1',
      '1174888,40222846,1,1',
      '1125315,40223764,1,1',
      '1124957,40223764,1,1',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
      '1,1,80180,2020-01-01',
      '2,2,80180,2020-01-01',
      '3,3,80180,2020-01-01',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      '1,1,1125315,2020-01-05,2020-01-15',
      '2,2,40222846,2020-01-05,2020-01-20',
      '3,3,1125315,2020-01-05,2020-01-15',
      '4,3,40223764,2020-03-01,2020-03-15',
    ].join('\n')),
  ]);

  const baseParams = {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '80180',
    eventDomain: 'drug_exposure',
    minCellCount: 0,
  };
  const fwd = runTreatmentPathways(bundle, { ...baseParams, eventConceptIds: '1125315,1174888,1124957' });
  const rev = runTreatmentPathways(bundle, { ...baseParams, eventConceptIds: '1124957,1174888,1125315' });

  assert.deepEqual(fwd.rows, rev.rows);
  assert.deepEqual(fwd.stats, rev.stats);
  assert.equal(fwd.csv, rev.csv);
  assert.ok(fwd.rows.some(r => r[0] === 'Acetaminophen + Hydrocodone'));
  assert.ok(fwd.rows.some(r => r[0] === 'Acetaminophen → Acetaminophen + Oxycodone'));
  assert.ok(fwd.stats['Combination Therapy'].startsWith('2 ('));
  assert.ok(fwd.stats['Switched (>= 2 lines)'].startsWith('1 ('));

  // Nested seeds (drug class + member ingredient) must keep only the most specific seed in both orders
  const nestedBundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
      '201,Hypertension,Condition,SNOMED,Clinical Finding,S,',
      '11,lisinopril,Drug,RxNorm,Ingredient,S,',
      '12,hydrochlorothiazide,Drug,RxNorm,Ingredient,S,',
      '31,ACE INHIBITORS,Drug,ATC,ATC 4th,C,',
      '21,lisinopril/HCTZ 20/12.5 tab,Drug,RxNorm,Clinical Drug,S,',
      '22,lisinopril 10 tab,Drug,RxNorm,Clinical Drug,S,',
    ].join('\n')),
    makeFile('CONCEPT_ANCESTOR.csv', [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
      '11,11,0,0',
      '12,12,0,0',
      '31,31,0,0',
      '31,11,1,1',
      '31,21,1,1',
      '31,22,1,1',
      '11,21,1,1',
      '12,21,1,1',
      '11,22,1,1',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
      '1,1,201,2020-01-01',
      '2,2,201,2020-01-01',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      '1,1,22,2020-01-02,2020-04-01',
      '2,2,21,2020-01-02,2020-04-01',
    ].join('\n')),
  ]);
  const nestedA = runTreatmentPathways(nestedBundle, {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '201',
    eventDomain: 'drug_exposure',
    eventConceptIds: '31,11,12',
    minCellCount: 0,
  });
  const nestedB = runTreatmentPathways(nestedBundle, {
    targetDomain: 'condition_occurrence',
    targetConceptIds: '201',
    eventDomain: 'drug_exposure',
    eventConceptIds: '12,11,31',
    minCellCount: 0,
  });
  assert.deepEqual(nestedA.rows, nestedB.rows);
  assert.deepEqual(nestedA.stats, nestedB.stats);
  assert.ok(nestedA.rows.some(r => r[0] === 'lisinopril' && r[2] === '1'));
  assert.ok(nestedA.rows.some(r => r[0] === 'hydrochlorothiazide + lisinopril' && r[2] === '1'));
  assert.ok(!nestedA.rows.some(r => r[0].includes('ACE INHIBITORS')));
});

test('oncology preserves 64-bit drug_exposure_id and episode_id values without Number rounding', async () => {
  const bigIds = ['5441377795562259123', '5441377795562259127', '-9007199254740993123'];
  const bundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
      '1118084,celecoxib,Drug,RxNorm,Ingredient,S,',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      `${bigIds[0]},1,1118084,2020-01-01,2020-01-10`,
      `${bigIds[1]},1,1118084,2020-01-20,2020-01-30`,
      `${bigIds[2]},2,1118084,2020-02-01,2020-02-15`,
    ].join('\n')),
  ]);

  const res = runOncologyEpisodes(bundle, { minCellCount: 0 });
  const entries = unzipSync(res.episodeZipBytes);
  const evText = new TextDecoder().decode(entries['omop_oncology_v5.4/episode_event.csv']);
  const exportedIds = evText.trim().split('\n').slice(1).map(line => line.split(',')[1]);
  assert.deepEqual(exportedIds.sort(), [...bigIds].sort());

  // Existing v5.4 episode + episode_event tables with 64-bit episode_id and event_id
  const existingBundle = await loadOmopFiles([
    makeFile('EPISODE.csv', [
      'episode_id,person_id,episode_concept_id,episode_start_date,episode_end_date,episode_number,episode_object_concept_id,episode_source_value',
      '5441377795562259111,1,32531,2020-01-01,2020-02-01,1,1118084,celecoxib',
      '5441377795562259112,2,32531,2020-01-01,2020-02-01,1,1118084,celecoxib',
    ].join('\n')),
    makeFile('EPISODE_EVENT.csv', [
      'episode_id,event_id,episode_event_field_concept_id',
      '5441377795562259111,5441377795562259991,1147094',
      '5441377795562259112,5441377795562259992,1147094',
    ].join('\n')),
  ]);
  const audited = runOncologyEpisodes(existingBundle, { minCellCount: 0 });
  assert.equal(audited.stats['Episode Events Linked'], '2');
});

test('oncology unfiltered rollup keeps only standard Drug Ingredient ancestors', async () => {
  const bundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
      '1125315,Acetaminophen,Drug,RxNorm,Ingredient,S,',
      '21604303,Anilides,Drug,ATC,ATC 4th,C,',
      '40162522,Acetaminophen Oral Tablet,Drug,RxNorm,Clinical Drug Form,S,',
      '40222846,Acetaminophen 325 MG Oral Tablet,Drug,RxNorm,Clinical Drug,S,',
    ].join('\n')),
    makeFile('CONCEPT_ANCESTOR.csv', [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
      '1125315,40222846,2,2',
      '21604303,40222846,3,3',
      '40162522,40222846,1,1',
      '21000716,40222846,4,4',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      '1,1,40222846,2020-01-01,2020-01-10',
      '2,2,40222846,2020-01-05,2020-01-15',
    ].join('\n')),
  ]);

  const res = runOncologyEpisodes(bundle, { regimenDrugIds: '', minCellCount: 0 });
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0][1], 'Acetaminophen');
  assert.ok(res.stats['Combination Regimens'].startsWith('0 ('));
  assert.equal(res.stats['Episode Events Linked'], '2');
  assert.equal(res.stats.Warning, undefined);

  // Missing concept_class_id or missing concept table with concept_ancestor present must warn visibly
  const noClassBundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', 'concept_id,concept_name\n1125315,Acetaminophen\n40222846,Acetaminophen 325 MG\n'),
    makeFile('CONCEPT_ANCESTOR.csv', 'ancestor_concept_id,descendant_concept_id\n1125315,40222846\n'),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
      '1,1,40222846,2020-01-01,2020-01-10',
    ].join('\n')),
  ]);
  const noClassRes = runOncologyEpisodes(noClassBundle, { regimenDrugIds: '', minCellCount: 0 });
  assert.match(noClassRes.stats.Warning, /^Warning: concept table is missing concept_id or concept_class_id columns;/);
  assert.match(noClassRes.note, /^Warning: concept table is missing concept_id or concept_class_id columns;/);
  assert.equal(noClassRes.details.warnings.length, 1);
});

test('synthetic-gen reports browser per-person event caps across UI stats, notes, CSV, vocab JSON and cdm_source.csv', async () => {
  const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const meas = ['measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number,unit_concept_id'];
  let cid = 1;
  let mid = 1;
  for (let i = 1; i <= 20; i += 1) {
    persons.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1960 + (i % 20)},8527,38003564`);
    ops.push(`${i},${i},2020-01-01,2022-12-31,32817`);
    for (let k = 0; k < 60; k += 1) {
      conds.push(`${cid++},${i},320128,2021-01-01,2021-01-01,32817`);
    }
    for (let k = 0; k < 50; k += 1) {
      meas.push(`${mid++},${i},3004410,2021-01-01,32817,6.5,8554`);
    }
  }
  const denseBundle = await loadOmopFiles([
    makeFile('person.csv', persons.join('\n')),
    makeFile('observation_period.csv', ops.join('\n')),
    makeFile('condition_occurrence.csv', conds.join('\n')),
    makeFile('measurement.csv', meas.join('\n')),
  ]);

  // At targetPersons=2000, maxDomEvents=40 and maxAuxEvents=30, so 60 conds and 50 meas are capped
  const capped = runSyntheticGen(denseBundle, { targetPersons: 2000, minCellCount: 5, seed: 11 });
  assert.ok(capped.stats['Event Cap Warning'], 'Stats must expose Event Cap Warning when events are truncated');
  assert.match(capped.note, /Warning: Browser row-budget caps/);
  assert.ok(capped.details.eventCaps.anyCappedPatients > 0);
  assert.ok(capped.details.eventCaps.byTable.condition_occurrence.cappedPatients > 0);
  assert.ok(capped.details.eventCaps.byTable.measurement.cappedPatients > 0);
  const condSummary = capped.rows.find(r => r[0] === 'condition_occurrence');
  assert.match(condSummary[4], /Warning: capped at 40\/person/);
  const vocab = JSON.parse(capped.tokenVocabJson);
  assert.ok(Array.isArray(vocab.warnings) && vocab.warnings.length === 1);
  const zipEntries = unzipSync(capped.syntheticZipBytes);
  const cdmSourceText = new TextDecoder().decode(zipEntries['synthetic_omop_v5.5/cdm_source.csv']);
  assert.match(cdmSourceText, /Warning: per-person event caps applied/);

  // Control: at targetPersons=50, maxDomEvents=250 and maxAuxEvents=200 -> zero capping and zero warning
  const uncapped = runSyntheticGen(denseBundle, { targetPersons: 50, minCellCount: 5, seed: 11 });
  assert.equal(uncapped.stats['Event Cap Warning'], undefined);
  assert.equal(uncapped.details.eventCaps.anyCappedPatients, 0);
  assert.equal(uncapped.details.warnings.length, 0);
});

test('utilization restricts observation_period denominator to PERSON ids when person table is loaded', async () => {
  const personRows = ['person_id,gender_concept_id,year_of_birth'];
  const obsRows = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const visitRows = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date'];
  for (let i = 1; i <= 10; i += 1) {
    personRows.push(`${i},8532,1975`);
    obsRows.push(`${i},${i},2020-01-01,2020-12-31`);
    // 10 orphan observation periods for persons not in PERSON
    obsRows.push(`${100 + i},${100 + i},2020-01-01,2020-12-31`);
    visitRows.push(`${i},${i},9202,2020-06-01,2020-06-01`);
  }
  const withPerson = await loadOmopFiles([
    makeFile('PERSON.csv', personRows.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', [
      ...visitRows,
      // 10 orphan visits for persons 101..110 (must also be excluded so numerator and denominator match!)
      ...Array.from({ length: 10 }, (_, idx) => `${100 + idx + 1},${100 + idx + 1},9202,2020-06-01,2020-06-01`),
    ].join('\n')),
  ]);
  const res = runUtilizationProfile(withPerson, { minCellCount: 0 });
  assert.ok(Math.abs(res.details.personYears - 10.02) < 0.05, `Expected ~10.02 PY, got ${res.details.personYears}`);
  assert.equal(res.stats['Total Visits'], '10');
  assert.equal(res.stats['Patients with Visits'], '10');
  assert.equal(res.details.orphanObsPeriodsDropped, '10');
  assert.equal(res.details.orphanVisitsDropped, '10');
  assert.match(res.note, /Excluded 10 observation period\(s\) and 10 visit\(s\)/);

  // Person table from a different extract (zero matching person_ids) must fail clearly
  const mismatchBundle = await loadOmopFiles([
    makeFile('PERSON.csv', 'person_id,gender_concept_id,year_of_birth\n9001,8507,1960\n9002,8532,1970\n'),
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', visitRows.join('\n')),
  ]);
  assert.throws(
    () => runUtilizationProfile(mismatchBundle, { minCellCount: 5 }),
    /None of the .*person_id values match the loaded person table/i,
  );

  // Control: when person table is not loaded, all 20 observation periods are counted
  const withoutPerson = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obsRows.join('\n')),
    makeFile('VISIT_OCCURRENCE.csv', visitRows.join('\n')),
  ]);
  const resNoPerson = runUtilizationProfile(withoutPerson, { minCellCount: 0 });
  assert.ok(Math.abs(resNoPerson.details.personYears - 20.04) < 0.05);
  assert.equal(resNoPerson.details.orphanObsPeriodsDropped, '0');
  assert.equal(resNoPerson.details.orphanVisitsDropped, '0');
});

test('condition_era sets null condition_end_date to condition_start_date + 1 day per OHDSI SQL', async () => {
  const bundle = await loadOmopFiles([
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
      '1,1,80180,2020-05-10,',
      '2,2,80180,2020-06-01,2020-06-05',
    ].join('\n')),
  ]);
  const res = buildOmopEras(bundle, { eraType: 'condition_era', persistenceDays: 30, minCellCount: 0 });
  const p1 = res.rows.find(r => r[1] === '1');
  const p2 = res.rows.find(r => r[1] === '2');
  assert.equal(p1[3], '2020-05-10');
  assert.equal(p1[4], '2020-05-11');
  assert.equal(p2[3], '2020-06-01');
  assert.equal(p2[4], '2020-06-05');
  assert.match(res.note, /1 record\(s\) without an end date defaulted to start \+ 1 day/);
});

test('drug_era warns when rollupToIngredient is enabled and concept_ancestor is missing, empty, or lacks ID columns', async () => {
  const drugCsv = [
    'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
    '1,1,40222846,2020-01-01,2020-01-10',
  ].join('\n');

  const missingBundle = await loadOmopFiles([makeFile('DRUG_EXPOSURE.csv', drugCsv)]);
  const missingRes = buildOmopEras(missingBundle, { eraType: 'drug_era', rollupToIngredient: true });
  assert.match(missingRes.note, /^Warning: concept_ancestor table is missing;/);
  assert.match(missingRes.stats.Warning, /^Warning: concept_ancestor table is missing;/);
  assert.equal(missingRes.details.warnings.length, 1);

  const emptyBundle = await loadOmopFiles([
    makeFile('DRUG_EXPOSURE.csv', drugCsv),
    makeFile('CONCEPT_ANCESTOR.csv', 'ancestor_concept_id,descendant_concept_id\n'),
  ]);
  const emptyRes = buildOmopEras(emptyBundle, { eraType: 'drug_era', rollupToIngredient: true });
  assert.match(emptyRes.note, /^Warning: concept_ancestor table is empty;/);

  const badColsBundle = await loadOmopFiles([
    makeFile('DRUG_EXPOSURE.csv', drugCsv),
    makeFile('CONCEPT_ANCESTOR.csv', 'ancestor_id,descendant_id\n1125315,40222846\n'),
  ]);
  const badColsRes = buildOmopEras(badColsBundle, { eraType: 'drug_era', rollupToIngredient: true });
  assert.match(badColsRes.note, /^Warning: concept_ancestor table is missing ancestor_concept_id or descendant_concept_id columns;/);

  // Control: no warning when rollupToIngredient is disabled
  const disabledRes = buildOmopEras(missingBundle, { eraType: 'drug_era', rollupToIngredient: false });
  assert.equal(disabledRes.stats.Warning, undefined);
  assert.equal(disabledRes.details.warnings.length, 0);
});

test('dose profiler reports percentage concentrations with quantity as quantity_rate instead of daily % dose', async () => {
  const bundle = await loadOmopFiles([
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name',
      '19076324,0.9% Sodium Chloride 100 mL Bag',
      '19020053,Acetaminophen 500 MG Oral Tablet',
    ].join('\n')),
    makeFile('DRUG_EXPOSURE.csv', [
      'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,days_supply,quantity',
      '1,1,19076324,2020-01-01,2020-01-04,4,2',
      '2,2,19076324,2020-01-01,2020-01-04,4,2',
      '3,1,19020053,2020-01-01,2020-01-04,4,8',
    ].join('\n')),
  ]);

  const res = runDoseProfiler(bundle, { minCellCount: 0 });
  const saline = res.rows.find(r => r[0] === '19076324');
  const acet = res.rows.find(r => r[0] === '19020053');
  assert.equal(saline[2], 'quantity_rate');
  assert.equal(saline[3], 'units/day');
  assert.equal(saline[8], '0.500');
  assert.equal(acet[2], 'rxnorm_daily');
  assert.equal(acet[3], 'mg');
  assert.equal(acet[8], '1000.0');
  assert.equal(res.stats['Drugs with Dose'], 1);
});

test('Strategus R script filename matches downloaded JSON and CohortIncidence irDesign targets and TARs are validated', async () => {
  const makeSpec = ({ targetDefId = 1, analysisTarget = 1, tarStart = 0, tarEnd = 0, startField = 'start', endField = 'end' } = {}) => ({
    strategusVersion: '1.6.0',
    sharedResources: [
      {
        cohortDefinitions: [
          { cohortId: 1, cohortName: 'Target', cohortDefinition: '{"ConceptSets":[]}' },
          { cohortId: 3, cohortName: 'Outcome', cohortDefinition: '{"ConceptSets":[]}' },
        ],
      },
      { negativeControlOutcomes: [] },
    ],
    moduleSpecifications: [
      {
        module: 'CohortIncidenceModule',
        settings: {
          irDesign: {
            targetDefs: [{ id: targetDefId, name: 'Target 1' }],
            outcomeDefs: [{ id: 1, name: 'Outcome 1', cohortId: 3, cleanWindow: 9999 }],
            timeAtRiskDefs: [
              { id: 1, start: { dateField: startField, offset: tarStart }, end: { dateField: endField, offset: tarEnd } },
            ],
            analysisList: [{ targets: [analysisTarget], outcomes: [1], tars: [1] }],
          },
        },
      },
    ],
  });

  // Valid spec + filename match check
  const validBundle = await loadOmopFiles([makeJsonFile('cdmModulesAnalysisSpecifications.json', makeSpec())]);
  const validRes = runStrategusStudio(validBundle, { governanceMinCellCount: 5 });
  assert.equal(validRes.details.overallStatus, 'PASS');
  assert.equal(validRes.details.danglingRefsTotal, 0);
  const expectedFile = 'cdmModulesAnalysisSpecifications_omop-strategus-studio_governed_strategus.json';
  assert.equal(validRes.specFilename, expectedFile);
  assert.ok(validRes.rScript.includes(`ParallelLogger::loadSettingsFromJson("${expectedFile}")`));

  // Spaces, parentheses, and accented filenames: R script path must equal exported result.specFilename
  for (const fname of ['my spec (1).json', 'étude.v2.json']) {
    const fBundle = await loadOmopFiles([makeJsonFile(fname, makeSpec())]);
    const fRes = runStrategusStudio(fBundle, { governanceMinCellCount: 5 });
    const scriptName = fRes.rScript.match(/ParallelLogger::loadSettingsFromJson\("([^"]+)"\)/)?.[1];
    assert.equal(scriptName, fRes.specFilename, `R script filename must equal result.specFilename for ${fname}`);
  }
  const appMainSrc = fs.readFileSync(new URL('../../../apps/omop-strategus-studio/src/main.js', import.meta.url), 'utf8');
  assert.ok(appMainSrc.includes('result.specFilename'), 'apps/omop-strategus-studio/src/main.js must name the exported JSON with result.specFilename');

  // Dangling targetDefs[].id
  const badTarget = await loadOmopFiles([makeJsonFile('ci_bad_target.json', makeSpec({ targetDefId: 9999, analysisTarget: 9999 }))]);
  const badTargetRes = runStrategusStudio(badTarget, { governanceMinCellCount: 5 });
  assert.equal(badTargetRes.details.overallStatus, 'FAIL');
  assert.equal(badTargetRes.details.danglingRefsTotal, 1);
  assert.match(badTargetRes.rows[1][5], /Unresolved cohort ID\(s\): 9999/);

  // Dangling analysisList[].targets
  const badAnalysis = await loadOmopFiles([makeJsonFile('ci_bad_analysis.json', makeSpec({ targetDefId: 1, analysisTarget: 8888 }))]);
  const badAnalysisRes = runStrategusStudio(badAnalysis, { governanceMinCellCount: 5 });
  assert.equal(badAnalysisRes.details.overallStatus, 'FAIL');
  assert.equal(badAnalysisRes.details.danglingRefsTotal, 1);
  assert.match(badAnalysisRes.rows[1][5], /Unresolved cohort ID\(s\): 8888/);

  // Inverted timeAtRiskDefs with same anchor
  const badTar = await loadOmopFiles([makeJsonFile('ci_bad_tar.json', makeSpec({ tarStart: 30, tarEnd: 10, startField: 'start', endField: 'start' }))]);
  const badTarRes = runStrategusStudio(badTar, { governanceMinCellCount: 5 });
  assert.equal(badTarRes.details.overallStatus, 'FAIL');
  assert.match(badTarRes.rows[1][5], /ends before it starts/);
});

test('propensity reports em-dash balance and warns when caliper matching retains zero pairs', async () => {
  const persons = ['person_id,gender_concept_id,year_of_birth'];
  const obs = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const eras = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  for (let i = 1; i <= 12; i += 1) {
    const isTarget = i <= 6;
    // Complete separation by age and sex so tight caliper yields 0 matched pairs
    persons.push(`${i},${isTarget ? 8532 : 8507},${isTarget ? 1940 + i : 1995 + (i - 6)}`);
    obs.push(`${i},${i},2015-01-01,2022-12-31`);
    eras.push(`${i},${i},${isTarget ? 1367571 : 1560524},2020-01-01,2020-06-01`);
  }
  const bundle = await loadOmopFiles([
    makeFile('PERSON.csv', persons.join('\n')),
    makeFile('OBSERVATION_PERIOD.csv', obs.join('\n')),
    makeFile('DRUG_ERA.csv', eras.join('\n')),
  ]);

  const res = runPropensityBalance(bundle, {
    targetConceptIds: '1367571',
    comparatorConceptIds: '1560524',
    method: 'match_1_to_1',
    caliperSd: 0.05,
    regularization: 0.05,
    minCellCount: 0,
  });

  assert.equal(res.stats['Retained (T / C)'], '0 / 0');
  assert.ok(res.stats['Max |SMD| (Pre → Post)'].endsWith('→ —'), `Expected post SMD to be —, got ${res.stats['Max |SMD| (Pre → Post)']}`);
  assert.ok(res.stats.Warning, 'Expected Warning stat when zero pairs match');
  assert.match(res.note, /Warning: No matched pairs were found/);
  assert.equal(res.details.imbalancedAfter, null);
  for (const row of res.details.table.rows) {
    assert.equal(row[2], '—');
    assert.equal(row[4], '—');
  }
});

test('SCCS refuses risk windows ending before start across all exposures and warns on partial short exposures', async () => {
  const obs = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date'];
  const eras = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  for (let i = 1; i <= 20; i += 1) {
    obs.push(`${i},${i},2020-01-01,2020-12-31`);
    // 20-day drug era (span 19d): start +60 > end +30 (s + 60 > s + 19 + 30 = s + 49)
    eras.push(`${i},${i},1118084,2020-05-01,2020-05-20`);
    conds.push(`${i},${i},192671,${i <= 10 ? '2020-05-10' : '2020-02-10'}`);
  }
  const shortBundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obs.join('\n')),
    makeFile('DRUG_ERA.csv', eras.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', conds.join('\n')),
  ]);

  assert.throws(
    () => runSccsAnalysis(shortBundle, {
      exposureConceptIds: '1118084',
      outcomeConceptIds: '192671',
      riskWindowStartOffset: 60,
      riskWindowEndOffset: 30,
      minCellCount: 0,
    }),
    /risk window end.*before.*risk window start/i,
  );

  // Small-cell suppression in SCCS inverted-window error message (3 cases with minCellCount=5 must not leak 3 or max span)
  const smallBundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obs.slice(0, 4).join('\n')),
    makeFile('DRUG_ERA.csv', eras.slice(0, 4).join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', conds.slice(0, 4).join('\n')),
  ]);
  assert.throws(
    () => runSccsAnalysis(smallBundle, {
      exposureConceptIds: '1118084',
      outcomeConceptIds: '192671',
      riskWindowStartOffset: 60,
      riskWindowEndOffset: 30,
      minCellCount: 5,
    }),
    err => /for all <5 case exposure\(s\)\./.test(err.message) && !err.message.includes('max exposure span') && !err.message.includes(' 3 '),
  );

  // Control: ordinary offsets still succeed and converge
  const ok = runSccsAnalysis(shortBundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    riskWindowStartOffset: 0,
    riskWindowEndOffset: 30,
    minCellCount: 0,
  });
  assert.equal(ok.details.converged, true);
  assert.equal(ok.details.invalidWindowExposures, '0');

  // Mixed bundle: 18 long eras (60d span) + 2 short eras (10d span) with start +40, end +10 -> warns and succeeds
  const mixedEras = ['drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date'];
  const mixedConds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date'];
  for (let i = 1; i <= 20; i += 1) {
    mixedEras.push(`${i},${i},1118084,2020-05-01,${i <= 18 ? '2020-06-30' : '2020-05-11'}`);
    mixedConds.push(`${i},${i},192671,${i <= 9 ? '2020-06-20' : '2020-02-10'}`);
  }
  const mixedBundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', obs.join('\n')),
    makeFile('DRUG_ERA.csv', mixedEras.join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', mixedConds.join('\n')),
  ]);
  const partial = runSccsAnalysis(mixedBundle, {
    exposureConceptIds: '1118084',
    outcomeConceptIds: '192671',
    riskWindowStartOffset: 40,
    riskWindowEndOffset: 10,
    minCellCount: 0,
  });
  assert.equal(partial.details.converged, true);
  assert.equal(partial.details.invalidWindowExposures, '2');
  assert.match(partial.note, /Warning: 2 of 20 case exposure\(s\) were omitted/);
});

test('eras and oncology share active Drug ingredient selection across normal, mixed blank/S, all-blank, and missing-column concept tables', async () => {
  const ancCsv = [
    'ancestor_concept_id,descendant_concept_id',
    '101,201',
    '102,201',
    '103,201',
  ].join('\n');
  const drugCsv = [
    'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date',
    '1,1,201,2020-01-01,2020-01-10',
  ].join('\n');

  const cases = [
    {
      label: 'normal table',
      conceptCsv: [
        'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
        '101,StandardDrug,Drug,RxNorm,Ingredient,S,',
        '102,ClassDrug,Drug,ATC,Ingredient,C,',
        '103,CondIngredient,Condition,SNOMED,Ingredient,S,',
        '201,Product 10mg,Drug,RxNorm,Clinical Drug,S,',
      ].join('\n'),
      expectedIds: [101],
      expectedRegimen: 'StandardDrug',
    },
    {
      label: 'mixed blank and S',
      conceptCsv: [
        'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
        '101,StandardDrug,Drug,RxNorm,Ingredient,S,',
        '102,NonStandardDrug,Drug,VANDF,Ingredient,,',
        '103,BlankDomainDrug,,RxNorm,Ingredient,S,',
        '201,Product 10mg,Drug,RxNorm,Clinical Drug,S,',
      ].join('\n'),
      expectedIds: [101],
      expectedRegimen: 'StandardDrug',
    },
    {
      label: 'all blank standard_concept and domain_id',
      conceptCsv: [
        'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,invalid_reason',
        '101,AlphaDrug,,RxNorm,Ingredient,,',
        '102,BetaDrug,,RxNorm,Ingredient,,',
        '103,RetiredDrug,,RxNorm,Ingredient,,D',
        '201,Combo Product,,RxNorm,Clinical Drug,,',
      ].join('\n'),
      expectedIds: [101, 102],
      expectedRegimen: 'AlphaDrug + BetaDrug',
    },
    {
      label: 'missing standard_concept and domain_id columns',
      conceptCsv: [
        'concept_id,concept_name,concept_class_id',
        '101,AlphaDrug,Ingredient',
        '102,BetaDrug,Ingredient',
        '201,Combo Product,Clinical Drug',
      ].join('\n'),
      expectedIds: [101, 102],
      expectedRegimen: 'AlphaDrug + BetaDrug',
    },
  ];

  for (const tc of cases) {
    const bundle = await loadOmopFiles([
      makeFile('CONCEPT.csv', tc.conceptCsv),
      makeFile('CONCEPT_ANCESTOR.csv', ancCsv),
      makeFile('DRUG_EXPOSURE.csv', drugCsv),
    ]);
    const eraRes = buildOmopEras(bundle, { eraType: 'drug_era', rollupToIngredient: true, minCellCount: 0 });
    const eraIds = eraRes.rows.map(r => r[2]).sort((a, b) => a - b);
    assert.deepEqual(eraIds, tc.expectedIds, `eras mismatch for ${tc.label}`);

    const oncRes = runOncologyEpisodes(bundle, { regimenDrugIds: '', minCellCount: 0 });
    assert.equal(oncRes.rows[0][1], tc.expectedRegimen, `oncology mismatch for ${tc.label}`);
  }
});

test('Strategus validates CohortIncidence analysisList targets, outcomes, and TARs against empty or populated irDesign definition arrays while allowing omitted arrays', async () => {
  const baseResources = [
    {
      cohortDefinitions: [
        { cohortId: 1, cohortName: 'Target', cohortDefinition: '{"ConceptSets":[]}' },
        { cohortId: 3, cohortName: 'Outcome', cohortDefinition: '{"ConceptSets":[]}' },
      ],
    },
    { negativeControlOutcomes: [] },
  ];
  const makeCiBundle = irDesign => loadOmopFiles([
    makeJsonFile('ci_check.json', {
      strategusVersion: '1.6.0',
      sharedResources: baseResources,
      moduleSpecifications: [{ module: 'CohortIncidenceModule', settings: { irDesign } }],
    }),
  ]);

  // Empty targetDefs array must fail when analysisList references a target
  const emptyTargets = runStrategusStudio(await makeCiBundle({
    targetDefs: [],
    outcomeDefs: [{ id: 1, cohortId: 3 }],
    timeAtRiskDefs: [{ id: 1, start: { dateField: 'start', offset: 0 }, end: { dateField: 'end', offset: 0 } }],
    analysisList: [{ targets: [1], outcomes: [1], tars: [1] }],
  }), { governanceMinCellCount: 5 });
  assert.equal(emptyTargets.details.overallStatus, 'FAIL');
  assert.match(emptyTargets.rows[1][5], /analysisList target \(1\) is not in irDesign\.targetDefs/);

  // Omitted targetDefs/outcomeDefs/timeAtRiskDefs arrays must not produce false FAIL
  const omittedDefs = runStrategusStudio(await makeCiBundle({
    analysisList: [{ targets: [1], outcomes: [1], tars: [1] }],
  }), { governanceMinCellCount: 5 });
  assert.equal(omittedDefs.details.overallStatus, 'PASS');

  // Missing outcomeDef id referenced in analysisList.outcomes must fail
  const badOutcome = runStrategusStudio(await makeCiBundle({
    targetDefs: [{ id: 1, name: 'Target' }],
    outcomeDefs: [{ id: 1, cohortId: 3 }],
    timeAtRiskDefs: [{ id: 1, start: { dateField: 'start', offset: 0 }, end: { dateField: 'end', offset: 0 } }],
    analysisList: [{ targets: [1], outcomes: [99], tars: [1] }],
  }), { governanceMinCellCount: 5 });
  assert.equal(badOutcome.details.overallStatus, 'FAIL');
  assert.match(badOutcome.rows[1][5], /analysisList outcome \(99\) is not in irDesign\.outcomeDefs/);

  // Missing timeAtRiskDef id referenced in analysisList.tars must fail
  const badTar = runStrategusStudio(await makeCiBundle({
    targetDefs: [{ id: 1, name: 'Target' }],
    outcomeDefs: [{ id: 1, cohortId: 3 }],
    timeAtRiskDefs: [{ id: 1, start: { dateField: 'start', offset: 0 }, end: { dateField: 'end', offset: 0 } }],
    analysisList: [{ targets: [1], outcomes: [1], tars: [77] }],
  }), { governanceMinCellCount: 5 });
  assert.equal(badTar.details.overallStatus, 'FAIL');
  assert.match(badTar.rows[1][5], /analysisList TAR \(77\) is not in irDesign\.timeAtRiskDefs/);
});

test('SCCS suppresses exposure count as [suppressed] rather than <minCellCount when fewer than minCellCount cases have >= minCellCount inverted exposures', async () => {
  const bundle = await loadOmopFiles([
    makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date',
      '1,1,2020-01-01,2020-12-31',
      '2,2,2020-01-01,2020-12-31',
      '3,3,2020-01-01,2020-12-31',
    ].join('\n')),
    makeFile('DRUG_ERA.csv', [
      'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date',
      '1,1,1118084,2020-02-01,2020-02-10',
      '2,1,1118084,2020-05-01,2020-05-10',
      '3,2,1118084,2020-02-01,2020-02-10',
      '4,2,1118084,2020-05-01,2020-05-10',
      '5,3,1118084,2020-02-01,2020-02-10',
      '6,3,1118084,2020-05-01,2020-05-10',
    ].join('\n')),
    makeFile('CONDITION_OCCURRENCE.csv', [
      'condition_occurrence_id,person_id,condition_concept_id,condition_start_date',
      '1,1,192671,2020-02-05',
      '2,2,192671,2020-02-05',
      '3,3,192671,2020-08-05',
    ].join('\n')),
  ]);

  assert.throws(
    () => runSccsAnalysis(bundle, {
      exposureConceptIds: '1118084',
      outcomeConceptIds: '192671',
      riskWindowStartOffset: 60,
      riskWindowEndOffset: 30,
      minCellCount: 5,
    }),
    err => err.message.includes('for all [suppressed] case exposure(s).')
      && !err.message.includes('<5')
      && !err.message.includes(' 6 ')
      && !err.message.includes('max exposure span'),
  );
});
