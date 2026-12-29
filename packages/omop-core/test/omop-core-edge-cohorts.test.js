import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8 } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { buildOmopCohort } from '../src/cohort.js';
import { buildCohortTable1 } from '../src/table1.js';
import { runCohortDiagnostics } from '../src/diagnostics.js';
import { runPhenotypeEvaluation } from '../src/phenotype-eval.js';
import { runCohortOverlap } from '../src/cohort-overlap.js';

function makeFile(name, text) {
  const bytes = strToU8(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeBaseTables({ includeConceptAncestor = true, emptyConceptAncestor = false, includeObsPeriod = true } = {}) {
  const files = [
    makeFile('PERSON.csv', [
      'person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id',
      '1,8532,1995,8527,38003564',
      '2,8507,1980,8527,38003564',
      '3,8532,1970,8527,38003564',
      '4,8507,1965,8527,38003564',
      '5,8532,1985,8527,38003564',
      '6,8507,1975,8527,38003564',
    ].join('\n')),
    makeFile('CONCEPT.csv', [
      'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
      '28060,Pharyngitis,Condition,SNOMED,Clinical Finding,S,405737000,1970-01-01,2099-12-31,',
      '260139,Acute bronchitis,Condition,SNOMED,Clinical Finding,S,10509002,1970-01-01,2099-12-31,',
      '192671,Gastrointestinal hemorrhage,Condition,SNOMED,Clinical Finding,S,74474003,1970-01-01,2099-12-31,',
      '316139,Heart failure,Condition,SNOMED,Clinical Finding,S,84114007,1970-01-01,2099-12-31,',
      '4229440,Chronic congestive heart failure,Condition,SNOMED,Clinical Finding,S,88805009,1970-01-01,2099-12-31,',
      '313217,Atrial fibrillation,Condition,SNOMED,Clinical Finding,S,49436004,1970-01-01,2099-12-31,',
      '40481087,Viral sinusitis,Condition,SNOMED,Clinical Finding,S,444814009,1970-01-01,2099-12-31,',
      '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31,',
      '1124300,diclofenac,Drug,RxNorm,Ingredient,S,3355,1970-01-01,2099-12-31,',
      '4163872,Colonoscopy,Procedure,SNOMED,Procedure,S,73761001,1970-01-01,2099-12-31,',
      '9201,Inpatient Visit,Visit,Visit,Visit,S,IP,1970-01-01,2099-12-31,',
      '9202,Outpatient Visit,Visit,Visit,Visit,S,OP,1970-01-01,2099-12-31,',
    ].join('\n')),
  ];
  if (includeObsPeriod) {
    files.push(makeFile('OBSERVATION_PERIOD.csv', [
      'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
      '1,1,1995-01-01,2024-12-31,44814724',
      '2,2,1990-01-01,2024-12-31,44814724',
      '3,3,1990-01-01,2024-12-31,44814724',
      '4,4,1990-01-01,2024-12-31,44814724',
      '5,5,1990-01-01,2024-12-31,44814724',
      '6,6,1990-01-01,2024-12-31,44814724',
    ].join('\n')));
  }
  if (includeConceptAncestor) {
    const rows = [
      'ancestor_concept_id,descendant_concept_id,min_levels_of_separation,max_levels_of_separation',
    ];
    if (!emptyConceptAncestor) {
      rows.push(
        '316139,316139,0,0',
        '316139,4229440,1,1',
        '313217,313217,0,0',
        '1118084,1118084,0,0',
        '1124300,1124300,0,0',
      );
    }
    files.push(makeFile('CONCEPT_ANCESTOR.csv', rows.join('\n')));
  }
  return files;
}

test('Circe all-events cohort ignores QualifiedLimit when AdditionalCriteria is absent', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,28060,2020-01-10,2020-01-15',
    '2,1,28060,2020-06-10,2020-06-15',
    '3,1,28060,2021-02-01,2021-02-05',
    '4,2,28060,2020-03-01,2020-03-04',
    '5,2,28060,2020-09-01,2020-09-04',
  ].join('\n');
  const circe = {
    ConceptSets: [
      { id: 0, name: 'Pharyngitis', expression: { items: [{ concept: { CONCEPT_ID: 28060 }, includeDescendants: false }] } },
    ],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'All' },
    },
    QualifiedLimit: { Type: 'First' },
    ExpressionLimit: { Type: 'All' },
    EndStrategy: { DateOffset: { DateField: 'EndDate', Offset: 0 } },
    CollapseSettings: { CollapseType: 'ERA', EraPad: 0 },
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('pharyngitis.json', JSON.stringify(circe)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.equal(res.count, 5, 'All 5 non-overlapping repeat entries must be kept when AdditionalCriteria is absent');
  assert.equal(res.stats['Unique Subjects'], '2');
  assert.ok(!res.sql.includes('q.qual_rn = 1'), 'SQL must not filter qual_rn = 1 when AdditionalCriteria is absent');
  assert.ok(!res.sql.includes('e.prim_rn = 1'), 'SQL must not filter prim_rn = 1 when PrimaryCriteriaLimit is All');

  // Control: when AdditionalCriteria IS present (including an empty group object), QualifiedLimit: First MUST still apply
  const circeWithEmptyAdd = {
    ...circe,
    AdditionalCriteria: {
      Type: 'ALL',
      CriteriaList: [],
      DemographicCriteriaList: [],
      Groups: [],
    },
  };
  const bundleWithEmptyAdd = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('pharyngitis_empty_add.json', JSON.stringify(circeWithEmptyAdd)),
  ]);
  const resWithEmptyAdd = buildOmopCohort(bundleWithEmptyAdd, { entryConceptIds: '' });
  assert.equal(resWithEmptyAdd.count, 2, 'QualifiedLimit: First applies when AdditionalCriteria is a non-null empty group');
  assert.match(resWithEmptyAdd.sql, /q\.qual_rn = 1/);

  const circeWithAdd = {
    ...circe,
    AdditionalCriteria: {
      Type: 'ALL',
      CriteriaList: [],
      DemographicCriteriaList: [{ Age: { Op: 'gte', Value: 18 } }],
      Groups: [],
    },
  };
  const bundleWithAdd = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('pharyngitis_add.json', JSON.stringify(circeWithAdd)),
  ]);
  const resWithAdd = buildOmopCohort(bundleWithAdd, { entryConceptIds: '' });
  assert.equal(resWithAdd.count, 2, 'QualifiedLimit: First applies when AdditionalCriteria is present');
  assert.match(resWithAdd.sql, /q\.qual_rn = 1/);
});

test('missing or empty concept_ancestor warns across cohort, table1, diagnostics, phenotype-eval and overlap, and marks Charlson not computable', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,316139,2020-01-10,2020-01-15',
    '2,2,4229440,2020-01-10,2020-01-15',
    '3,3,313217,2020-02-01,2020-02-05',
    '4,4,313217,2020-02-01,2020-02-05',
    '5,1,4229440,2019-11-01,2019-11-05',
  ].join('\n');

  const noAncBundle = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  const emptyAncBundle = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: true, emptyConceptAncestor: true }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  const fullAncBundle = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: true, emptyConceptAncestor: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);

  // 1. Cohort Builder
  const cbNoAnc = buildOmopCohort(noAncBundle, { entryDomain: 'condition_occurrence', entryConceptIds: '316139', includeDescendants: true });
  assert.equal(cbNoAnc.count, 1);
  assert.ok(cbNoAnc.details.warnings.some(w => /concept_ancestor table is missing/i.test(w)));
  assert.match(cbNoAnc.note, /concept_ancestor table is missing/i);
  const cbEmptyAnc = buildOmopCohort(emptyAncBundle, { entryDomain: 'condition_occurrence', entryConceptIds: '316139', includeDescendants: true });
  assert.ok(cbEmptyAnc.details.warnings.some(w => /concept_ancestor table is empty/i.test(w)));
  const malformed = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('CONCEPT_ANCESTOR.csv', 'ancestor_id,descendant_id\n316139,4229440'),
  ]);
  const cbMalformed = buildOmopCohort(malformed, { entryDomain: 'condition_occurrence', entryConceptIds: '316139', includeDescendants: true });
  assert.equal(cbMalformed.count, 1);
  assert.match(cbMalformed.note, /missing ancestor_concept_id or descendant_concept_id columns/);
  const cbFull = buildOmopCohort(fullAncBundle, { entryDomain: 'condition_occurrence', entryConceptIds: '316139', includeDescendants: true });
  assert.equal(cbFull.count, 2, 'Normal control expands descendant 4229440');
  assert.equal(cbFull.details.warnings.length, 0);

  // 2. Table 1: warns AND marks Charlson as not computable
  const t1NoAnc = buildCohortTable1(noAncBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '316139',
    comparatorConceptIds: '313217',
    includeDescendants: true,
  });
  assert.equal(t1NoAnc.details.charlsonComputable, false);
  assert.ok(t1NoAnc.details.warnings.some(w => /concept_ancestor/i.test(w)));
  assert.ok(t1NoAnc.details.warnings.some(w => /Charlson/i.test(w)));
  assert.match(t1NoAnc.note, /Charlson/i);
  const charlsonRow = t1NoAnc.details.table.rows.find(r => /Charlson/i.test(r[1]));
  assert.match(charlsonRow[2], /Not computable/i);
  assert.match(charlsonRow[3], /Not computable/i);
  assert.equal(charlsonRow[4], '—');
  assert.ok(t1NoAnc.rows.every(r => r[12] === ''), 'Feature CSV must leave charlson_index blank rather than inventing 0');
  assert.ok(!t1NoAnc.plot.items.some(it => /Charlson/i.test(it.label)), 'Not-computable Charlson must not enter Love plot');

  const t1Full = buildCohortTable1(fullAncBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '316139',
    comparatorConceptIds: '313217',
    includeDescendants: true,
  });
  assert.equal(t1Full.details.charlsonComputable, true);
  assert.equal(t1Full.details.warnings.length, 0);
  assert.equal(t1Full.rows.find(r => r[0] === '1')[12], 1, 'Normal control computes CHF Charlson weight = 1');

  // 3. Cohort Diagnostics
  const diagNoAnc = runCohortDiagnostics(noAncBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '316139',
    comparatorConceptIds: '313217',
    includeDescendants: true,
  });
  assert.ok(diagNoAnc.details.warnings.some(w => /concept_ancestor table is missing/i.test(w)));
  assert.match(diagNoAnc.note, /concept_ancestor table is missing/i);
  const diagFull = runCohortDiagnostics(fullAncBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '316139',
    comparatorConceptIds: '313217',
    includeDescendants: true,
  });
  assert.equal(diagFull.details.warnings.length, 0);
  assert.equal(diagFull.details.targetN, '2');

  // 4. Phenotype Evaluation
  const peNoAnc = runPhenotypeEvaluation(noAncBundle, {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '316139',
    referenceDomain: 'condition_occurrence',
    referenceConceptIds: '313217',
    includeDescendants: true,
    minCellCount: 0,
  });
  assert.ok(peNoAnc.details.warnings.some(w => /concept_ancestor table is missing/i.test(w)));
  assert.match(peNoAnc.note, /concept_ancestor table is missing/i);

  // 5. Cohort Overlap
  const ovNoAnc = runCohortOverlap(noAncBundle, {
    cohortSpecs: 'HF=316139; AF=313217',
    includeDescendants: true,
    minCellCount: 0,
  });
  assert.ok(ovNoAnc.details.warnings.some(w => /concept_ancestor table is missing/i.test(w)));
  assert.match(ovNoAnc.note, /concept_ancestor table is missing/i);
});

test('Circe CensorWindow clips start/end dates, drops empty periods and updates SQL', async () => {
  const eraCsv = [
    'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date',
    '1,1,1118084,1996-01-01,1998-06-01', // ends before 2000-01-01 -> dropped!
    '2,2,1118084,1998-05-01,2005-05-01', // starts before 2000-01-01 -> clipped to 2000-01-01!
    '3,3,1118084,2002-03-01,2022-03-01', // ends after 2010-12-31 -> clipped to 2010-12-31!
  ].join('\n');
  const obsCsv = [
    'observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id',
    '1,1,1995-01-01,1999-01-01,44814724',
    '2,2,1995-01-01,2012-01-01,44814724',
    '3,3,1995-01-01,2022-12-31,44814724',
  ].join('\n');
  const circe = {
    ConceptSets: [{ id: 0, name: 'Celecoxib', expression: { items: [{ concept: { CONCEPT_ID: 1118084 } }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ DrugEra: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    ExpressionLimit: { Type: 'First' },
    CensorWindow: { StartDate: '2000-01-01', EndDate: '2010-12-31' },
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables({ includeObsPeriod: false }),
    makeFile('OBSERVATION_PERIOD.csv', obsCsv),
    makeFile('DRUG_ERA.csv', eraCsv),
    makeFile('censored.json', JSON.stringify(circe)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.equal(res.count, 2, 'Person 1 ended before CensorWindow StartDate and must be dropped');
  assert.deepEqual(res.rows.map(r => [r[1], r[2], r[3]]), [
    ['2', '2000-01-01', '2010-12-31'],
    ['3', '2002-03-01', '2010-12-31'],
  ]);
  assert.match(res.sql, /GREATEST\(cohort_start_date, DATE '2000-01-01'\)/);
  assert.match(res.sql, /LEAST\(cohort_end_date, DATE '2010-12-31'\)/);
  assert.match(res.sql, /WHERE cohort_start_date <= cohort_end_date/);
});

test('Circe PrimaryCriteriaLimit First runs before AdditionalCriteria age filter', async () => {
  // Person 1 (born 1995): bronchitis at age 10 (2005) and age 25 (2020) -> first-ever is age 10 (<18) -> excluded!
  // Person 2 (born 1980): first bronchitis at age 40 (2020) -> included!
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,260139,2005-03-01,2005-03-10',
    '2,1,260139,2020-03-01,2020-03-10',
    '3,2,260139,2020-04-01,2020-04-10',
  ].join('\n');
  const circe = {
    ConceptSets: [{ id: 0, name: 'Bronchitis', expression: { items: [{ concept: { CONCEPT_ID: 260139 } }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    AdditionalCriteria: {
      Type: 'ALL',
      CriteriaList: [],
      DemographicCriteriaList: [{ Age: { Value: 18, Op: 'gte' } }],
      Groups: [],
    },
    QualifiedLimit: { Type: 'First' },
    ExpressionLimit: { Type: 'First' },
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('bronchitis_first_age18.json', JSON.stringify(circe)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.deepEqual(res.rows.map(r => r[1]), ['2'], 'Adult repeat event for person 1 must not replace childhood first event');
  assert.match(res.sql, /WHERE e\.prim_rn = 1\s+AND \(EXTRACT\(YEAR FROM e\.index_date\) - p\.year_of_birth\) >= 18/);
});

test('Circe inclusion rule without CodesetId matches any record in rows and SQL', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,192671,2020-06-01,2020-06-05',
    '2,2,192671,2020-06-01,2020-06-05',
    '3,3,192671,2020-06-01,2020-06-05',
  ].join('\n');
  const visitCsv = [
    'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date',
    '1,1,9202,2020-05-01,2020-05-01', // prior visit -> matches
    '2,2,9201,2020-06-01,2020-06-02', // same-day visit -> matches
    '3,3,9202,2020-07-01,2020-07-01', // after index -> does not match
  ].join('\n');
  const circe = {
    ConceptSets: [{ id: 0, name: 'GI Bleed', expression: { items: [{ concept: { CONCEPT_ID: 192671 } }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    InclusionRules: [
      {
        name: 'any prior visit',
        expression: {
          Type: 'ALL',
          CriteriaList: [
            {
              Criteria: { VisitOccurrence: { VisitTypeExclude: false } },
              StartWindow: { Start: { Coeff: -1 }, End: { Days: 0, Coeff: -1 } },
              Occurrence: { Type: 2, Count: 1 },
            },
          ],
        },
      },
    ],
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('VISIT_OCCURRENCE.csv', visitCsv),
    makeFile('any_visit.json', JSON.stringify(circe)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.deepEqual(res.rows.map(r => r[1]), ['1', '2']);
  assert.match(res.sql, /SELECT COUNT\(\*\) FROM visit_occurrence inc/);
  assert.ok(!res.sql.includes('visit_concept_id IN'), 'SQL must not filter by concept_id when CodesetId is omitted');
});

test('Table 1 excludePriorOutcome removes any outcome on or before index beyond lookbackDays', async () => {
  const eraCsv = [
    'drug_era_id,person_id,drug_concept_id,drug_era_start_date,drug_era_end_date',
    '1,1,1118084,2020-06-01,2020-09-01',
    '2,2,1118084,2020-06-01,2020-09-01',
    '3,3,1124300,2020-06-01,2020-09-01',
    '4,4,1124300,2020-06-01,2020-09-01',
  ].join('\n');
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,40481087,2017-01-01,2017-01-05', // 1,247 days prior (>365d lookback!) -> must be excluded
    '2,3,40481087,2020-06-01,2020-06-02', // on index day -> must be excluded
    '3,2,40481087,2020-08-01,2020-08-05', // post-index incident outcome -> kept
  ].join('\n');
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('DRUG_ERA.csv', eraCsv),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  const res = buildCohortTable1(bundle, {
    cohortDomain: 'drug_era',
    targetConceptIds: '1118084',
    comparatorConceptIds: '1124300',
    outcomeConceptIds: '40481087',
    lookbackDays: 365,
    excludePriorOutcome: true,
    minCellCount: 0,
  });
  assert.deepEqual(res.rows.map(r => r[0]), ['2', '4']);
  assert.equal(res.details.priorOutcomeExcluded, '2');
});

test('procedure entry SQL omits procedure_end_date on CDM v5.3 and uses it on CDM v5.4', async () => {
  // CDM v5.3 procedure_occurrence (no procedure_end_date column)
  const procV53Csv = [
    'procedure_occurrence_id,person_id,procedure_concept_id,procedure_date,procedure_type_concept_id',
    '1,2,4163872,2020-05-10,38000275',
  ].join('\n');
  const bundleV53 = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('PROCEDURE_OCCURRENCE.csv', procV53Csv),
  ]);
  const resV53 = buildOmopCohort(bundleV53, {
    entryDomain: 'procedure_occurrence',
    entryConceptIds: '4163872',
    exitStrategy: 'event_end',
  });
  assert.equal(resV53.rows[0][2], '2020-05-10');
  assert.ok(!resV53.sql.includes('procedure_end_date'), 'CDM v5.3 SQL must not reference nonexistent procedure_end_date');

  // CDM v5.4 procedure_occurrence (with procedure_end_date column)
  const procV54Csv = [
    'procedure_occurrence_id,person_id,procedure_concept_id,procedure_date,procedure_end_date,procedure_type_concept_id',
    '1,2,4163872,2020-05-10,2020-05-14,38000275',
    '2,3,4163872,2020-05-10,,38000275',
  ].join('\n');
  const bundleV54 = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('PROCEDURE_OCCURRENCE.csv', procV54Csv),
  ]);
  const resV54 = buildOmopCohort(bundleV54, {
    entryDomain: 'procedure_occurrence',
    entryConceptIds: '4163872',
    exitStrategy: 'event_end',
  });
  assert.deepEqual(resV54.rows.map(r => [r[1], r[2], r[3]]), [
    ['2', '2020-05-10', '2020-05-14'],
    ['3', '2020-05-10', '2020-05-11'],
  ]);
  assert.match(resV54.sql, /COALESCE\(CAST\(t\.procedure_end_date AS DATE\)/);
});

test('event-end exit defaults null end dates to start + 1 day or drug days_supply in rows and SQL', async () => {
  const condNullCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,2,260139,2020-03-10,',
    '2,3,260139,2020-03-10,2020-03-10', // explicit same-day end stays same-day
  ].join('\n');
  const drugNullCsv = [
    'drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,days_supply',
    '1,2,1118084,2020-04-01,,30',
    '2,3,1118084,2020-04-01,,',
  ].join('\n');
  const bundleEnds = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condNullCsv),
    makeFile('DRUG_EXPOSURE.csv', drugNullCsv),
  ]);
  const condRes = buildOmopCohort(bundleEnds, { entryDomain: 'condition_occurrence', entryConceptIds: '260139', exitStrategy: 'event_end' });
  assert.deepEqual(condRes.rows.map(r => [r[1], r[3]]), [['2', '2020-03-11'], ['3', '2020-03-10']]);
  assert.match(condRes.sql, /INTERVAL '1 day'/);

  const drugRes = buildOmopCohort(bundleEnds, { entryDomain: 'drug_exposure', entryConceptIds: '1118084', exitStrategy: 'event_end' });
  assert.deepEqual(drugRes.rows.map(r => [r[1], r[3]]), [['2', '2020-05-01'], ['3', '2020-04-02']]);
  assert.match(drugRes.sql, /t\.days_supply/);
});

test('ATLAS WebAPI wrapper unwraps cleanly and any-visit primary criterion builds with unsupported-field warning', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,2,192671,2020-01-10,2020-01-15',
  ].join('\n');
  const visitCsv = [
    'visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date',
    '1,2,9201,2020-02-01,2020-02-05',
    '2,3,9202,2020-03-01,2020-03-01',
  ].join('\n');

  const webApiWrapper = {
    id: 17492,
    name: 'GI bleed',
    expressionType: 'SIMPLE_EXPRESSION',
    expression: {
      ConceptSets: [{ id: 0, name: 'GI bleed', expression: { items: [{ concept: { CONCEPT_ID: 192671 } }] } }],
      PrimaryCriteria: {
        CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
        ObservationWindow: { PriorDays: 0, PostDays: 0 },
        PrimaryCriteriaLimit: { Type: 'First' },
      },
    },
  };
  const bWrap = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('atlas_export.json', JSON.stringify(webApiWrapper)),
  ]);
  const resWrap = buildOmopCohort(bWrap, { entryConceptIds: '' });
  assert.deepEqual(resWrap.rows.map(r => r[1]), ['2']);

  // Stringified expression field in WebAPI export
  const bStrWrap = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('atlas_str.json', JSON.stringify({ ...webApiWrapper, expression: JSON.stringify(webApiWrapper.expression) })),
  ]);
  const resStrWrap = buildOmopCohort(bStrWrap, { entryConceptIds: '' });
  assert.deepEqual(resStrWrap.rows.map(r => r[1]), ['2']);

  // Any visit (no CodesetId) with an unsupported attribute (OccurrenceStartDate)
  const anyVisitCirce = {
    ConceptSets: [],
    PrimaryCriteria: {
      CriteriaList: [{ VisitOccurrence: { OccurrenceStartDate: { Value: '2020-01-01', Op: 'gte' } } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
  };
  const bVisit = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('VISIT_OCCURRENCE.csv', visitCsv),
    makeFile('any_visit_entry.json', JSON.stringify(anyVisitCirce)),
  ]);
  const resVisit = buildOmopCohort(bVisit, { entryConceptIds: '' });
  assert.deepEqual(resVisit.rows.map(r => r[1]), ['2', '3']);
  assert.equal(resVisit.stats['Expanded Entry Concepts'], 'Any');
  assert.ok(resVisit.details.warnings.some(w => /OccurrenceStartDate/i.test(w)));
  assert.ok(!resVisit.sql.includes('visit_concept_id IN'));
});

test('phenotype evaluation refuses missing tables and zero-match concept sets with actionable errors', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,313217,2020-01-10,2020-01-15',
    '2,2,313217,2020-01-10,2020-01-15',
    '3,2,316139,2020-02-01,2020-02-05',
  ].join('\n');
  const bundle = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);

  assert.throws(
    () => runPhenotypeEvaluation(bundle, {
      candidateDomain: 'measurement',
      candidateConceptIds: '3004249',
      referenceDomain: 'condition_occurrence',
      referenceConceptIds: '313217',
      minCellCount: 0,
    }),
    /Table measurement is not present/i,
  );

  assert.throws(
    () => runPhenotypeEvaluation(bundle, {
      candidateDomain: 'condition_occurrence',
      candidateConceptIds: '313217',
      referenceDomain: 'condition_occurrence',
      referenceConceptIds: '999999',
      minCellCount: 0,
    }),
    /No records matched reference concept ID\(s\) \(999999\)[\s\S]*concept_ancestor table is missing/i,
  );

  assert.throws(
    () => runPhenotypeEvaluation(bundle, {
      candidateDomain: 'condition_occurrence',
      candidateConceptIds: '888888',
      referenceDomain: 'condition_occurrence',
      referenceConceptIds: '313217',
      minCellCount: 0,
    }),
    /No records matched candidate concept ID\(s\) \(888888\)/i,
  );

  // Control: valid tables and matching concepts succeed
  const ok = runPhenotypeEvaluation(bundle, {
    candidateDomain: 'condition_occurrence',
    candidateConceptIds: '313217',
    referenceDomain: 'condition_occurrence',
    referenceConceptIds: '316139',
    includeDescendants: false,
    minCellCount: 0,
  });
  assert.equal(ok.details.tp, '1');
  assert.equal(ok.details.warnings.length, 0);
});

test('cohort diagnostics reports not-computable IR and warning when observation_period is absent', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,313217,2020-01-10,2020-01-15',
    '2,2,313217,2020-02-10,2020-02-15',
  ].join('\n');
  const noObsBundle = await loadOmopFiles([
    ...makeBaseTables({ includeObsPeriod: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  const resNoObs = runCohortDiagnostics(noObsBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '313217',
    minCellCount: 0,
  });
  assert.equal(resNoObs.stats['Overall IR / 1,000 PY'], '—');
  assert.equal(resNoObs.details.overallIncidence, null);
  assert.ok(resNoObs.details.warnings.some(w => /observation_period.*not computable/i.test(w)));
  assert.match(resNoObs.note, /observation_period.*not computable/i);

  // Control: with observation_period, exact Byar rate & CI are computed without warning
  const withObsBundle = await loadOmopFiles([
    ...makeBaseTables({ includeObsPeriod: true }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  const resWithObs = runCohortDiagnostics(withObsBundle, {
    cohortDomain: 'condition_occurrence',
    targetConceptIds: '313217',
    minCellCount: 0,
  });
  assert.ok(resWithObs.details.overallIncidence.rate > 0);
  assert.equal(resWithObs.details.warnings.length, 0);
});

test('Table 1 matches full comma-separated cohort_definition_id lists in cohort mode', async () => {
  const cohortCsv = [
    'cohort_definition_id,subject_id,cohort_start_date,cohort_end_date',
    '1,1,2020-01-10,2020-06-10',
    '1,2,2020-01-15,2020-06-15',
    '3,3,2020-02-01,2020-07-01',
    '3,4,2020-02-05,2020-07-05',
    '2,5,2020-03-01,2020-08-01',
    '2,6,2020-03-05,2020-08-05',
  ].join('\n');
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('COHORT.csv', cohortCsv),
  ]);
  const t1 = buildCohortTable1(bundle, {
    cohortDomain: 'cohort',
    targetConceptIds: '1,3',
    comparatorConceptIds: '2',
    minCellCount: 0,
  });
  const diag = runCohortDiagnostics(bundle, {
    cohortDomain: 'cohort',
    targetConceptIds: '1,3',
    comparatorConceptIds: '2',
    minCellCount: 0,
  });
  assert.equal(t1.stats['Target N'], '4');
  assert.equal(t1.stats['Comparator N'], '2');
  assert.equal(t1.stats['Target N'], diag.stats['Target Subjects']);
  assert.equal(t1.details.targetName, 'Cohorts 1, 3');
  assert.equal(t1.details.comparatorName, 'Cohort 2');
});

test('cohort overlap warns and names omitted cohorts beyond the 6-cohort limit', async () => {
  const condRows = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date'];
  const cids = [101, 102, 103, 104, 105, 106, 107, 108];
  let id = 1;
  for (let p = 1; p <= 6; p += 1) {
    for (const cid of cids) {
      condRows.push(`${id++},${p},${cid},2020-01-0${p},2020-01-0${p}`);
    }
  }
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condRows.join('\n')),
  ]);
  const res = runCohortOverlap(bundle, {
    cohortSpecs: 'A=101; B=102; C=103; D=104; E=105; F=106; Sinusitis=107; Bronchitis=108',
    includeDescendants: false,
    minCellCount: 0,
  });
  assert.equal(res.stats['Cohorts Compared'], 6);
  assert.deepEqual(res.details.omittedCohorts, ['Sinusitis', 'Bronchitis']);
  assert.ok(res.details.warnings.some(w => /2–6 cohorts.*Sinusitis, Bronchitis/i.test(w)));
  assert.match(res.note, /Sinusitis, Bronchitis/);
  const summary = JSON.parse(res.artifacts.find(a => a.name === 'cohort_overlap_summary.json').content);
  assert.deepEqual(summary.omittedCohorts, ['Sinusitis', 'Bronchitis']);

  // Also test cohort_table mode with 7 cohorts
  const cohortRows = ['cohort_definition_id,subject_id,cohort_start_date,cohort_end_date'];
  for (let c = 1; c <= 7; c += 1) {
    for (let p = 1; p <= (c === 7 ? 1 : 3); p += 1) {
      cohortRows.push(`${c},${p},2020-01-01,2020-06-01`);
    }
  }
  const tableBundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('COHORT.csv', cohortRows.join('\n')),
  ]);
  const resTable = runCohortOverlap(tableBundle, { sourceMode: 'cohort_table', minCellCount: 0 });
  assert.deepEqual(resTable.details.omittedCohorts, ['Cohort 7']);
  assert.match(resTable.note, /Cohort 7/);

  // Control: <= 6 cohorts emits no omission warning
  const okRes = runCohortOverlap(bundle, {
    cohortSpecs: 'A=101; B=102; C=103',
    includeDescendants: false,
    minCellCount: 0,
  });
  assert.deepEqual(okRes.details.omittedCohorts, []);
  assert.equal(okRes.details.warnings.length, 0);
});

test('skipped inclusion rules on missing tables are omitted from exported SQL with an explicit note', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,192671,2020-06-01,2020-06-05',
  ].join('\n');

  // 1) Any-concept inclusion rule (no CodesetId) when visit_occurrence is absent
  const anyVisitCirce = {
    ConceptSets: [{ id: 0, name: 'GI Bleed', expression: { items: [{ concept: { CONCEPT_ID: 192671 } }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    InclusionRules: [
      {
        name: 'any prior visit',
        expression: {
          Type: 'ALL',
          CriteriaList: [
            {
              Criteria: { VisitOccurrence: {} },
              StartWindow: { Start: { Coeff: -1 }, End: { Days: 0, Coeff: 1 } },
              Occurrence: { Type: 2, Count: 1 },
            },
          ],
        },
      },
    ],
  };
  const bAny = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('any_visit_missing.json', JSON.stringify(anyVisitCirce)),
  ]);
  const resAny = buildOmopCohort(bAny, { entryConceptIds: '' });
  assert.equal(resAny.count, 1);
  assert.ok(resAny.details.warnings.some(w => /visit_occurrence.*skipped/i.test(w)));
  assert.ok(!resAny.sql.includes('FROM visit_occurrence'), 'SQL must omit missing inclusion table for any-concept rules');
  assert.match(resAny.sql, /-- Note: inclusion rule on visit_occurrence was skipped because the table was not loaded/);

  // 2) Concept-set inclusion rule when drug_exposure is absent
  const drugIncCirce = {
    ConceptSets: [
      { id: 0, name: 'GI Bleed', expression: { items: [{ concept: { CONCEPT_ID: 192671 } }] } },
      { id: 1, name: 'Celecoxib', expression: { items: [{ concept: { CONCEPT_ID: 1118084 } }] } },
    ],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
    InclusionRules: [
      {
        name: 'prior celecoxib',
        expression: {
          Type: 'ALL',
          CriteriaList: [
            {
              Criteria: { DrugExposure: { CodesetId: 1 } },
              StartWindow: { Start: { Coeff: -1 }, End: { Days: 0, Coeff: 1 } },
              Occurrence: { Type: 2, Count: 1 },
            },
          ],
        },
      },
    ],
  };
  const bSet = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('drug_missing.json', JSON.stringify(drugIncCirce)),
  ]);
  const resSet = buildOmopCohort(bSet, { entryConceptIds: '' });
  assert.equal(resSet.count, 1);
  assert.ok(!resSet.sql.includes('FROM drug_exposure'), 'SQL must omit missing inclusion table for concept-set rules');
  assert.match(resSet.sql, /-- Note: inclusion rule on drug_exposure was skipped because the table was not loaded/);
});

test('all-events exported SQL collapses eras using running max end date and EraPad before CensorWindow', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,192671,2020-01-01,2020-01-05',
    '2,1,192671,2020-01-20,2020-01-25',
  ].join('\n');
  const circe = {
    ConceptSets: [{ id: 0, name: 'GI Bleed', expression: { items: [{ concept: { CONCEPT_ID: 192671 } }] } }],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'All' },
    },
    ExpressionLimit: { Type: 'All' },
    EndStrategy: { DateOffset: { DateField: 'EndDate', Offset: 0 } },
    CollapseSettings: { CollapseType: 'ERA', EraPad: 30 },
    CensorWindow: { StartDate: '2020-01-10', EndDate: '2020-01-15' },
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('erapad_censor.json', JSON.stringify(circe)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.deepEqual(res.rows, [[1, '1', '2020-01-10', '2020-01-15']]);
  assert.ok(!res.sql.includes('returns uncollapsed periods'), 'Obsolete uncollapsed-periods SQL note must be removed');
  assert.match(res.sql, /MAX\(cohort_end_date\) OVER \([\s\S]*ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING/);
  assert.match(res.sql, /INTERVAL '30 days'/);
  assert.match(res.sql, /collapsed_cohort AS \(/);
  assert.match(res.sql, /censored_cohort AS \([\s\S]*FROM collapsed_cohort/);
});

test('Circe concept set preserves unmapped CONCEPT_ID 0 without ancestor lookup while manual input still requires positive IDs', async () => {
  const condCsv = [
    'condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date',
    '1,1,0,2020-02-01,2020-02-05',
    '2,2,192671,2020-02-01,2020-02-05',
  ].join('\n');
  const zeroCirce = {
    ConceptSets: [
      { id: 0, name: 'Unmapped', expression: { items: [{ concept: { CONCEPT_ID: 0 }, includeDescendants: true }] } },
    ],
    PrimaryCriteria: {
      CriteriaList: [{ ConditionOccurrence: { CodesetId: 0 } }],
      ObservationWindow: { PriorDays: 0, PostDays: 0 },
      PrimaryCriteriaLimit: { Type: 'First' },
    },
  };
  const bundle = await loadOmopFiles([
    ...makeBaseTables({ includeConceptAncestor: false }),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
    makeFile('unmapped_zero.json', JSON.stringify(zeroCirce)),
  ]);
  const res = buildOmopCohort(bundle, { entryConceptIds: '' });
  assert.deepEqual(res.rows.map(r => r[1]), ['1']);
  assert.equal(res.details.warnings.length, 0, 'CONCEPT_ID 0 should not trigger missing concept_ancestor warning');
  assert.match(res.sql, /condition_concept_id IN \(0\)/);

  // Manual entryConceptIds still rejects 0
  const manualBundle = await loadOmopFiles([
    ...makeBaseTables(),
    makeFile('CONDITION_OCCURRENCE.csv', condCsv),
  ]);
  assert.throws(
    () => buildOmopCohort(manualBundle, { entryDomain: 'condition_occurrence', entryConceptIds: '0' }),
    /Specify at least one entry concept_id/i,
  );
});
