import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { loadOmopFiles } from '../src/loader.js';
import { runSyntheticGen } from '../src/synthetic-gen.js';
import { runSyntheticEval } from '../src/synthetic-eval.js';
import { runOmopSketch } from '../src/sketch.js';
import { loadAresBundle, runAresExplorer } from '../src/ares-explorer.js';
import { runEtlDesigner } from '../src/etl-designer.js';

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

function buildRichReferenceOmopZip({ n = 80, includeRare = true, zeroPeriodCount = 0, deathCount = 12 } = {}) {
  const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const visits = ['visit_occurrence_id,person_id,visit_concept_id,visit_start_date,visit_end_date,visit_type_concept_id'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const drugs = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id'];
  const procs = ['procedure_occurrence_id,person_id,procedure_concept_id,procedure_date,procedure_type_concept_id'];
  const meas = ['measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number,unit_concept_id'];
  const deaths = ['person_id,death_date,death_type_concept_id'];

  let vid = 1;
  let cid = 1;
  let did = 1;
  let pid = 1;
  let mid = 1;

  for (let i = 1; i <= n; i += 1) {
    // Person 1 is 95 years old (age > 89 must be top-coded <= 89 in synthetic output)
    const yob = i === 1 ? 1925 : (1945 + (i % 50));
    const gender = i % 2 === 0 ? 8532 : 8507;
    persons.push(`${i},${gender},${yob},8527,38003564`);
    if (i > zeroPeriodCount) {
      const startYr = 2018 + (i % 3);
      const endYr = startYr + 1 + (i % 3);
      ops.push(`${i},${i},${startYr}-01-15,${endYr}-11-20,32817`);
      for (let v = 0; v < 1 + (i % 4); v += 1) {
        visits.push(`${vid++},${i},9202,${startYr}-03-10,${startYr}-03-10,32817`);
      }
      for (let c = 0; c < 1 + (i % 5); c += 1) {
        conds.push(`${cid++},${i},${(i + c) % 3 === 0 ? 320128 : 201826},${startYr}-03-10,${startYr}-03-10,32817`);
      }
      for (let d = 0; d < 1 + (i % 3); d += 1) {
        drugs.push(`${did++},${i},${(i + d) % 2 === 0 ? 1118084 : 1125315},${startYr}-04-01,${startYr}-04-30,32817`);
      }
      if (i % 2 === 0) {
        procs.push(`${pid++},${i},4214956,${startYr}-05-12,32817`);
      }
      // Common lab (HbA1c 3004410) with common unit (8554 %)
      meas.push(`${mid++},${i},3004410,${startYr}-06-01,32817,${(5.5 + (i % 30) * 0.1).toFixed(1)},8554`);
      if (i <= zeroPeriodCount + deathCount) {
        deaths.push(`${i},${endYr}-11-20,32817`);
      }
    }
  }

  // Inject rare concepts (< 5 patients), rare race/ethnicity (< 5 patients), and rare unit with high row count (4 patients x 25 rows = 100 rows > 80 rows of common unit)
  if (includeRare) {
    persons[1] = '1,8507,1925,998877,998866';
    persons[2] = '2,8532,1947,998877,998866';
    for (let r = 1; r <= 2; r += 1) {
      conds.push(`${cid++},${r},999888,2019-05-01,2019-05-01,32817`);
    }
    // Single patient with 12 rows of rare lab concept 999777
    for (let k = 0; k < 12; k += 1) {
      meas.push(`${mid++},2,999777,2019-07-01,32817,${(100 + k).toFixed(1)},999991`);
    }
    // 4 distinct patients (< k=5) with 25 rows each (100 rows) of rare unit 999991 on common lab 3004410
    for (let rp = 1; rp <= 4; rp += 1) {
      for (let k = 0; k < 25; k += 1) {
        meas.push(`${mid++},${rp},3004410,2019-07-02,32817,6.5,999991`);
      }
    }
  }

  const concepts = [
    'concept_id,concept_name,domain_id,vocabulary_id,concept_class_id,standard_concept,concept_code,valid_start_date,valid_end_date,invalid_reason',
    '8507,MALE,Gender,Gender,Gender,S,M,1970-01-01,2099-12-31,',
    '8532,FEMALE,Gender,Gender,Gender,S,F,1970-01-01,2099-12-31,',
    '8527,White,Race,Race,Race,S,5,1970-01-01,2099-12-31,',
    '38003564,Not Hispanic or Latino,Ethnicity,Ethnicity,Ethnicity,S,Not Hispanic,1970-01-01,2099-12-31,',
    '32817,EHR,Type Concept,Type Concept,Type Concept,S,OMOP4976890,1970-01-01,2099-12-31,',
    '9202,Outpatient Visit,Visit,Visit,Visit,S,OP,1970-01-01,2099-12-31,',
    '320128,Essential hypertension,Condition,SNOMED,Clinical Finding,S,59621000,1970-01-01,2099-12-31,',
    '201826,Type 2 diabetes mellitus,Condition,SNOMED,Clinical Finding,S,44054006,1970-01-01,2099-12-31,',
    '1118084,celecoxib,Drug,RxNorm,Ingredient,S,140587,1970-01-01,2099-12-31,',
    '1125315,acetaminophen,Drug,RxNorm,Ingredient,S,161,1970-01-01,2099-12-31,',
    '4214956,History taking,Procedure,SNOMED,Procedure,S,84100007,1970-01-01,2099-12-31,',
    '3004410,Hemoglobin A1c,Measurement,LOINC,Lab Test,S,4548-4,1970-01-01,2099-12-31,',
    '8554,percent,Unit,UCUM,Unit,S,%,1970-01-01,2099-12-31,',
    '999888,Ultra rare secret diagnosis,Condition,SNOMED,Clinical Finding,S,RARE1,1970-01-01,2099-12-31,',
    '999777,Ultra rare secret biomarker,Measurement,LOINC,Lab Test,S,RARE2,1970-01-01,2099-12-31,',
    '999991,Rare secret unit,Unit,UCUM,Unit,S,RAREU,1970-01-01,2099-12-31,',
  ];

  return makeZipFile('ref_omop.zip', {
    'cdm_source.csv': 'cdm_source_name,cdm_version,vocabulary_version\nRefDB,v5.4,v5.0\n',
    'person.csv': `${persons.join('\n')}\n`,
    'observation_period.csv': `${ops.join('\n')}\n`,
    'visit_occurrence.csv': `${visits.join('\n')}\n`,
    'condition_occurrence.csv': `${conds.join('\n')}\n`,
    'drug_exposure.csv': `${drugs.join('\n')}\n`,
    'procedure_occurrence.csv': `${procs.join('\n')}\n`,
    'measurement.csv': `${meas.join('\n')}\n`,
    'death.csv': `${deaths.join('\n')}\n`,
    'concept.csv': `${concepts.join('\n')}\n`,
  });
}

test('synthetic OMOP generator produces v5.5 CDM + MEDS tokens, drops rare concepts/units, top-codes ages <= 89 and passes Sketch & Eval', async () => {
  const refZip = buildRichReferenceOmopZip({ n: 80, includeRare: true, zeroPeriodCount: 0, deathCount: 16 });
  const refBundle = await loadOmopFiles([refZip]);
  const res = runSyntheticGen(refBundle, {
    targetPersons: 120,
    targetCdmVersion: '5.5',
    privacyNoise: 'medium',
    maxTokensPerPatient: 48,
    minCellCount: 5,
    seed: 2026,
  });

  assert.equal(res.details.syntheticPersons, 120);
  assert.equal(res.details.targetCdmVersion, 'v5.5');
  assert.ok(res.syntheticZipBytes instanceof Uint8Array && res.syntheticZipBytes.length > 500);

  // Verify ZIP structure, CDM v5.5 metadata tables, and zero rare-concept/unit leaks
  const entries = unzipSync(res.syntheticZipBytes);
  assert.ok(entries['synthetic_omop_v5.5/pack_content.csv']);
  assert.ok(entries['synthetic_omop_v5.5/concept_metadata.csv']);
  assert.ok(entries['synthetic_omop_v5.5/concept_relationship_metadata.csv']);
  const dec = new TextDecoder();
  for (const [fname, bytes] of Object.entries(entries)) {
    const txt = dec.decode(bytes);
    assert.ok(!txt.includes('999888'), `Rare condition concept 999888 must not appear in ${fname}`);
    assert.ok(!txt.includes('999777'), `Single-patient 12-row lab concept 999777 must not appear in ${fname}`);
    assert.ok(!txt.includes('999991'), `Rare unit 999991 (< k patients despite 100 rows) must not appear in ${fname}`);
    assert.ok(!txt.includes('998877'), `Rare race 998877 (< k patients) must not appear in ${fname}`);
    assert.ok(!txt.includes('998866'), `Rare ethnicity 998866 (< k patients) must not appear in ${fname}`);
  }
  assert.ok(!res.medsJsonl.includes('999888') && !res.medsJsonl.includes('999777'));
  assert.ok(!res.tokenVocabJson.includes('999888') && !res.tokenVocabJson.includes('999777'));

  // Verify MEDS/ETHOS JSONL structure, vocabulary ID consistency, and max token cap
  const vocab = JSON.parse(res.tokenVocabJson);
  const idByTok = new Map(vocab.tokens.map(t => [t.token, t.token_id]));
  const seqLines = res.medsJsonl.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(seqLines.length, 120);
  for (const seq of seqLines) {
    assert.equal(seq.tokens[0], 'BOS');
    assert.equal(seq.tokens[seq.tokens.length - 1], 'EOS');
    assert.ok(seq.length <= 48, `Sequence length ${seq.length} exceeded maxTokensPerPatient=48`);
    assert.deepEqual(seq.token_ids, seq.tokens.map(t => idByTok.get(t)));
  }

  // Round-trip generated ZIP into loadOmopFiles -> OmopSketch & SyntheticEval
  const synFile = {
    name: 'synthetic_omop_v5.5.zip',
    arrayBuffer: async () => res.syntheticZipBytes.buffer.slice(res.syntheticZipBytes.byteOffset, res.syntheticZipBytes.byteOffset + res.syntheticZipBytes.byteLength),
  };
  const synBundle = await loadOmopFiles([synFile]);
  assert.equal(synBundle.cdmVersion, 'v5.5');

  // Safe Harbor age <= 89 check on every generated person
  const pCols = synBundle.tables.person.columns;
  const opCols = synBundle.tables.observation_period.columns;
  const obsStartByPid = new Map(synBundle.tables.observation_period.rows.map(r => [String(r[opCols.indexOf('person_id')]), Number(String(r[opCols.indexOf('observation_period_start_date')]).slice(0, 4))]));
  for (const r of synBundle.tables.person.rows) {
    const pid = String(r[pCols.indexOf('person_id')]);
    const yob = Number(r[pCols.indexOf('year_of_birth')]);
    const age = obsStartByPid.get(pid) - yob;
    assert.ok(age >= 0 && age <= 89, `Generated age must be in [0, 89], got ${age}`);
  }

  const sketch = runOmopSketch(synBundle, { minCellCount: 5 });
  assert.equal(sketch.details.overallReadiness, 'PASS', 'Generated CDM v5.5 must pass all OmopSketch readiness checks');

  const ev = runSyntheticEval({ syntheticPair: { refBundle, synBundle, refLabel: 'Ref', synLabel: 'Syn' } }, { minCellCount: 5 });
  assert.ok(ev.details.privacyRisk.dcrPrivacyRatio >= 0.85, `Expected safe DCR ratio >= 0.85, got ${ev.details.privacyRisk.dcrPrivacyRatio}`);

  // Deterministic seed check
  const res2 = runSyntheticGen(refBundle, {
    targetPersons: 120,
    targetCdmVersion: '5.5',
    privacyNoise: 'medium',
    maxTokensPerPatient: 48,
    minCellCount: 5,
    seed: 2026,
  });
  assert.equal(res.medsJsonl, res2.medsJsonl, 'Identical seed must produce bit-identical MEDS token output');
});

test('synthetic generator enforces small-cohort gate and complementary suppression on small zero-period and death counts', async () => {
  // Refuse tiny cohort (< 10 persons)
  const tinyZip = buildRichReferenceOmopZip({ n: 6, includeRare: false, zeroPeriodCount: 0, deathCount: 0 });
  const tinyBundle = await loadOmopFiles([tinyZip]);
  assert.throws(() => runSyntheticGen(tinyBundle, { minCellCount: 5 }), /too few persons/i);

  // Small zero-period count (3) and small death count (2) must be suppressed cleanly
  const supZip = buildRichReferenceOmopZip({ n: 60, includeRare: false, zeroPeriodCount: 3, deathCount: 2 });
  const supBundle = await loadOmopFiles([supZip]);
  const res = runSyntheticGen(supBundle, { targetPersons: 40, minCellCount: 5 });
  const obsRow = res.rows.find(r => r[0] === 'observation_period');
  const deathRow = res.rows.find(r => r[0] === 'death');
  assert.equal(obsRow[2], '[suppressed]', 'Must suppress reference obs-period count when zero-period complement (3) < minCellCount');
  assert.equal(deathRow[1], '0', 'Must omit synthetic deaths when reference deaths (2) < minCellCount');
  assert.equal(deathRow[2], '[suppressed]', 'Must suppress small reference death count (2)');
});

test('Wave 7 polish: Ares skips real AresIndexer root/per-source index & network files, and ETL sanitizes DROP_PHI/UNMAPPED target table', async () => {
  // Real AresIndexer exports include root index.json, export_query_index.json, network-*, and per-source data-quality-index.json / data-source-history-index.json
  const aresZip = makeZipFile('ares_full_export.zip', {
    'data/index.json': JSON.stringify({ sources: ['SYNPUF'] }),
    'data/export_query_index.json': JSON.stringify({ queries: [] }),
    'data/network-data-quality-summary.csv': 'source,pass_rate\nSYNPUF,99.0\n',
    'data/SYNPUF/data-quality-index.json': JSON.stringify({ releases: ['20230101', '20240101'] }),
    'data/SYNPUF/data-source-history-index.json': JSON.stringify({ releases: ['20230101', '20240101'] }),
    'data/SYNPUF/20230101/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['1500'] } }),
    'data/SYNPUF/20240101/person.json': JSON.stringify({ SUMMARY: { ATTRIBUTE_NAME: ['Number of persons'], ATTRIBUTE_VALUE: ['2500'] } }),
  });
  const aresRes = runAresExplorer(await loadAresBundle([aresZip]), { minCellCount: 5 });
  assert.equal(aresRes.count, 2, 'AresIndexer index files must not create phantom data or SYNPUF releases');
  assert.deepEqual(aresRes.rows.map(r => r[0]), ['SYNPUF/20230101', 'SYNPUF/20240101']);
  assert.equal(aresRes.details.networkTotalPersons, '4000');

  // ETL custom overrides with DROP_PHI / UNMAPPED must sanitize raw Jinja in omop_target_table
  const etlZip = makeZipFile('etl_phi.zip', {
    'patients.csv': 'Id,BIRTHDATE,GENDER,EXTRA\np1,1980-05-01,F,a\np2,1981-06-02,M,b\np3,1982-07-03,F,c\np4,1983-08-04,M,d\np5,1984-09-05,F,e\n',
  });
  const etlRes = runEtlDesigner(await loadOmopFiles([etlZip]), {
    targetCdmVersion: '5.5',
    customMappingJson: JSON.stringify([
      { source_table: 'patients', source_column: 'extra', omop_target_table: '{% run_query("x") %}', omop_target_column: 'UNMAPPED' },
      { source_table: 'patients', source_column: 'gender', omop_target_table: '{{ bad() }}', omop_target_column: 'DROP_PHI' },
    ]),
  });
  assert.ok(!etlRes.csv.includes('{%') && !etlRes.csv.includes('{{'), 'Mapping report CSV must not contain raw Jinja from DROP_PHI/UNMAPPED target tables');
});

test('synthetic generator guards per-patient lab k-anonymity, birth <= obs_start, Safe Harbor age <= 89 at obs_end, obs_end cap, sex correlation sign, clipped drug days_supply, and MEDS order/truncation', async () => {
  // 1. Per-patient lab outlier & concept-weight guard (H1):
  //    Concept 3000001 has 5 patients (1 patient with 600 rows at 777.0..777.6; 4 patients with 1 row at 10..40).
  //    Concept 3000002 has 15 patients (1 patient with 600 rows at 777.0..777.6; 14 patients with 1 row at 50..63).
  //    Concept 3004410 has 80 patients (1 row each at 5.0..12.9).
  const persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  const drugs = ['drug_exposure_id,person_id,drug_concept_id,drug_exposure_start_date,drug_exposure_end_date,drug_type_concept_id'];
  const meas = ['measurement_id,person_id,measurement_concept_id,measurement_date,measurement_type_concept_id,value_as_number,unit_concept_id'];
  let cid = 1;
  let did = 1;
  let mid = 1;
  let opid = 1;
  for (let i = 1; i <= 80; i += 1) {
    // Strong positive sex-age and sex-condition correlation: females (8532) older & higher condition count; males (8507) younger & lower count
    const isFemale = i <= 40;
    const gender = isFemale ? 8532 : 8507;
    // Include age-0 infants (born 2018 with obs_start 2018-01-15) AND 96-year-olds (born 1922) to test H2 + M4
    let yob;
    if (i <= 20) yob = 1922; // age 96 at 2018 start (tests age <= 89 cap at start & end!)
    else if (i <= 40) yob = 1945; // age 73
    else if (i <= 60) yob = 2018; // age 0 infant (tests birth_date <= obs_start_date!)
    else yob = 1995; // age 23
    persons.push(`${i},${gender},${yob},8527,38003564`);
    // Two observation periods per person (tests L4 reference_rows = 160, not 80) + long span up to 2020-12-31
    ops.push(`${opid++},${i},2018-01-15,2019-06-30,32817`);
    ops.push(`${opid++},${i},2019-07-01,2020-12-31,32817`);
    const nCond = isFemale ? 14 : 1;
    for (let c = 0; c < nCond; c += 1) {
      conds.push(`${cid++},${i},${c % 2 === 0 ? 320128 : 201826},2018-06-01,2018-06-01,32817`);
    }
    drugs.push(`${did++},${i},1118084,2018-06-01,2018-06-20,32817`);
    meas.push(`${mid++},${i},3004410,2018-06-01,32817,${(5.0 + (i % 20) * 0.2).toFixed(1)},8554`);
  }
  // H1 outlier concept 3000001 (5 patients: 1 with 600 rows at 777, 4 with 1 row at 10..40)
  for (let k = 0; k < 600; k += 1) {
    meas.push(`${mid++},1,3000001,2018-07-01,32817,${(777 + k * 0.001).toFixed(3)},8554`);
  }
  for (let p = 2; p <= 5; p += 1) {
    meas.push(`${mid++},${p},3000001,2018-07-01,32817,${(p * 10).toFixed(1)},8554`);
  }
  // H1 outlier concept 3000002 (15 patients: 1 with 600 rows at 777, 14 with 1 row at 50..63)
  for (let k = 0; k < 600; k += 1) {
    meas.push(`${mid++},1,3000002,2018-07-02,32817,${(777 + k * 0.001).toFixed(3)},8554`);
  }
  for (let p = 2; p <= 15; p += 1) {
    meas.push(`${mid++},${p},3000002,2018-07-02,32817,${(48 + p).toFixed(1)},8554`);
  }
  // Unit-k test concept 3000003: 20 patients spread across 5 rare units (4 patients each < k=5) -> must emit unit_concept_id=0
  for (let p = 1; p <= 20; p += 1) {
    const rareUnit = 990001 + Math.floor((p - 1) / 4);
    meas.push(`${mid++},${p},3000003,2018-07-03,32817,${(10 + p).toFixed(1)},${rareUnit}`);
  }

  const zip = makeZipFile('h1_h2_m1_m4.zip', {
    'person.csv': `${persons.join('\n')}\n`,
    'observation_period.csv': `${ops.join('\n')}\n`,
    'condition_occurrence.csv': `${conds.join('\n')}\n`,
    'drug_exposure.csv': `${drugs.join('\n')}\n`,
    'measurement.csv': `${meas.join('\n')}\n`,
  });
  const bundle = await loadOmopFiles([zip]);

  // Run with k=5, N=300, maxTokensPerPatient=12 to test truncation + all privacy/temporal invariants
  const res = runSyntheticGen(bundle, {
    targetPersons: 300,
    targetCdmVersion: '5.5',
    privacyNoise: 'medium',
    maxTokensPerPatient: 12,
    minCellCount: 5,
    seed: 2026,
  });

  // L4: observation_period reference_rows must report 160 rows (2 periods x 80 persons), not 80 persons
  const obsSummaryRow = res.rows.find(r => r[0] === 'observation_period');
  assert.equal(obsSummaryRow[2], '160', 'observation_period reference_rows must equal actual row count (160)');

  const synFile = {
    name: 'syn.zip',
    arrayBuffer: async () => res.syntheticZipBytes.buffer.slice(res.syntheticZipBytes.byteOffset, res.syntheticZipBytes.byteOffset + res.syntheticZipBytes.byteLength),
  };
  const syn = await loadOmopFiles([synFile]);
  const pCols = syn.tables.person.columns;
  const opCols = syn.tables.observation_period.columns;
  const mCols = syn.tables.measurement.columns;
  const dCols = syn.tables.drug_exposure.columns;
  const cCols = syn.tables.condition_occurrence.columns;

  const obsByPid = new Map(syn.tables.observation_period.rows.map(r => [
    String(r[opCols.indexOf('person_id')]),
    {
      start: String(r[opCols.indexOf('observation_period_start_date')]),
      end: String(r[opCols.indexOf('observation_period_end_date')]),
    },
  ]));

  // Check H2 (birth <= obs_start), M2 (obs_end <= 2020-12-31), M4 (age <= 89 at obs_end)
  const synSex = [];
  const synAge = [];
  const condCountByPid = new Map();
  for (const r of syn.tables.condition_occurrence.rows) {
    const pid = String(r[cCols.indexOf('person_id')]);
    condCountByPid.set(pid, (condCountByPid.get(pid) ?? 0) + 1);
  }
  const synCondCounts = [];
  for (const r of syn.tables.person.rows) {
    const pid = String(r[pCols.indexOf('person_id')]);
    const yob = Number(r[pCols.indexOf('year_of_birth')]);
    const mob = Number(r[pCols.indexOf('month_of_birth')]);
    const dob = Number(r[pCols.indexOf('day_of_birth')]);
    const gender = Number(r[pCols.indexOf('gender_concept_id')]);
    const obs = obsByPid.get(pid);
    const birthMs = Date.UTC(yob, mob - 1, dob);
    const startMs = Date.parse(`${obs.start}T00:00:00Z`);
    const endYr = Number(obs.end.slice(0, 4));
    assert.ok(birthMs <= startMs, `H2: birth ${yob}-${mob}-${dob} must be <= obs_start ${obs.start}`);
    assert.ok(obs.end <= '2020-12-31', `M2: obs_end ${obs.end} must not exceed latest safe reference end year 2020-12-31`);
    assert.ok(endYr - yob <= 89, `M4: Safe Harbor age at obs_end (${endYr - yob}) must be <= 89`);
    synSex.push(gender === 8532 ? 1 : 0);
    synAge.push(Number(obs.start.slice(0, 4)) - yob);
    synCondCounts.push(condCountByPid.get(pid) ?? 0);
  }

  // Check M1: sex-age and sex-condition correlations preserve positive sign (females older & more conditions)
  const pearson = (xs, ys) => {
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0; let dx = 0; let dy = 0;
    for (let i = 0; i < xs.length; i += 1) {
      num += (xs[i] - mx) * (ys[i] - my);
      dx += (xs[i] - mx) ** 2;
      dy += (ys[i] - my) ** 2;
    }
    return num / Math.sqrt(dx * dy);
  };
  const rSexAge = pearson(synSex, synAge);
  const rSexCond = pearson(synSex, synCondCounts);
  assert.ok(rSexAge > 0.25, `M1: expected positive sex-age correlation > 0.25, got ${rSexAge.toFixed(3)}`);
  assert.ok(rSexCond > 0.25, `M1: expected positive sex-condition correlation > 0.25, got ${rSexCond.toFixed(3)}`);

  // Check H1 (raw CSV so NaN cannot be hidden by loader) + Unit-k (all-rare-units concept 3000003 must emit unit 0)
  const rawEntries = unzipSync(res.syntheticZipBytes);
  const rawMeasLines = new TextDecoder().decode(rawEntries['synthetic_omop_v5.5/measurement.csv']).trim().split('\n');
  const rawMeasHeader = rawMeasLines[0].split(',');
  const rawCidIdx = rawMeasHeader.indexOf('measurement_concept_id');
  const rawValIdx = rawMeasHeader.indexOf('value_as_number');
  const rawUnitIdx = rawMeasHeader.indexOf('unit_concept_id');
  let cnt3000001 = 0;
  let cnt3000002 = 0;
  let cnt3000003 = 0;
  const totalMeas = rawMeasLines.length - 1;
  for (let li = 1; li < rawMeasLines.length; li += 1) {
    const cols = rawMeasLines[li].split(',');
    const cidVal = Number(cols[rawCidIdx]);
    const valStr = cols[rawValIdx].trim();
    const unitStr = cols[rawUnitIdx].trim();
    if (cidVal === 3000001) {
      cnt3000001 += 1;
      assert.equal(valStr, '', 'H1: 5-patient concept (< 2k+1=11) must write empty value_as_number in raw CSV (never NaN)');
      assert.equal(unitStr, '0', 'H1: suppressed numeric concept 3000001 must emit unit_concept_id=0');
    }
    if (cidVal === 3000002) {
      cnt3000002 += 1;
      assert.ok(valStr !== '' && !Number.isNaN(Number(valStr)), 'H1: 15-patient concept (>= 2k+1=11) should emit trimmed numeric values');
      const v = Number(valStr);
      assert.ok(v >= 55 && v <= 59, `H1: 3000002 value ${v} must lie inside 5-patient-trimmed [55, 59], never near 777`);
    }
    if (cidVal === 3000003) {
      cnt3000003 += 1;
      assert.equal(unitStr, '0', 'Unit-k: concept whose units all have < k=5 patients must emit unit_concept_id=0');
    }
  }
  assert.ok(cnt3000001 / Math.max(1, totalMeas) < 0.2, `H1: 5-patient concept must be patient-weighted (~5%), got ${(100 * cnt3000001 / totalMeas).toFixed(1)}%`);
  assert.ok(cnt3000002 > 0, 'H1: 15-patient concept 3000002 should be sampled');
  assert.ok(cnt3000003 > 0, 'Unit-k: 20-patient concept 3000003 should be sampled');
  const rawConceptTxt = new TextDecoder().decode(rawEntries['synthetic_omop_v5.5/concept.csv']);
  assert.ok(!/99000[1-5]/.test(rawConceptTxt), 'Unit-k: rare units 990001..990005 must not appear in concept.csv');

  // Check L3: drug_exposure quantity is blank, end_date <= obs_end, and days_supply matches clipped end - start + 1
  for (const r of syn.tables.drug_exposure.rows) {
    const pid = String(r[dCols.indexOf('person_id')]);
    const obs = obsByPid.get(pid);
    const startStr = String(r[dCols.indexOf('drug_exposure_start_date')]);
    const endStr = String(r[dCols.indexOf('drug_exposure_end_date')]);
    assert.ok(endStr <= obs.end, `L3: drug_exposure_end_date ${endStr} must be <= obs_end ${obs.end}`);
    const startMs = Date.parse(`${startStr}T00:00:00Z`);
    const endMs = Date.parse(`${endStr}T00:00:00Z`);
    const expectedDays = Math.round((endMs - startMs) / 86400000) + 1;
    assert.equal(String(r[dCols.indexOf('quantity')] ?? ''), '', 'L3: quantity should be empty');
    assert.equal(Number(r[dCols.indexOf('days_supply')]), expectedDays, 'L3: days_supply must match clipped duration');
  }

  // Check token truncation at maxTokensPerPatient=12 AND chronological event ordering on an untruncated run
  const truncSeqs = res.medsJsonl.trim().split('\n').map(l => JSON.parse(l));
  assert.ok(truncSeqs.some(s => s.length === 12), 'At least one high-event patient should hit maxTokensPerPatient=12');
  for (const s of truncSeqs) {
    assert.ok(s.length <= 12 && s.tokens[0] === 'BOS' && s.tokens[s.tokens.length - 1] === 'EOS');
  }

  // Check M4 with minCellCount=0 (disables quantile trimming, proving explicit age <= 89 cap holds independently)
  // and check MEDS chronological order against actual synthetic event dates
  const resFull = runSyntheticGen(bundle, {
    targetPersons: 80,
    targetCdmVersion: '5.5',
    privacyNoise: 'low',
    maxTokensPerPatient: 128,
    minCellCount: 0,
    seed: 99,
  });
  const synFullFile = {
    name: 'syn_full.zip',
    arrayBuffer: async () => resFull.syntheticZipBytes.buffer.slice(resFull.syntheticZipBytes.byteOffset, resFull.syntheticZipBytes.byteOffset + resFull.syntheticZipBytes.byteLength),
  };
  const synFull = await loadOmopFiles([synFullFile]);
  const fpCols = synFull.tables.person.columns;
  const fopCols = synFull.tables.observation_period.columns;
  const fOpByPid = new Map(synFull.tables.observation_period.rows.map(r => [
    String(r[fopCols.indexOf('person_id')]),
    { start: String(r[fopCols.indexOf('observation_period_start_date')]), end: String(r[fopCols.indexOf('observation_period_end_date')]) },
  ]));
  for (const r of synFull.tables.person.rows) {
    const pid = String(r[fpCols.indexOf('person_id')]);
    const yob = Number(r[fpCols.indexOf('year_of_birth')]);
    const endYr = Number(fOpByPid.get(pid).end.slice(0, 4));
    assert.ok(endYr - yob <= 89, `Age cap must hold even when minCellCount=0, got ${endYr - yob}`);
  }
  // Verify MEDS token sequences are chronologically ordered with respect to each patient's generated clinical event dates
  const fcCols = synFull.tables.condition_occurrence.columns;
  const fdCols = synFull.tables.drug_exposure.columns;
  const fmCols = synFull.tables.measurement.columns;
  const eventsByPid = new Map();
  const pushEv = (pid, dateStr, tok) => {
    if (!eventsByPid.has(pid)) eventsByPid.set(pid, []);
    eventsByPid.get(pid).push({ date: dateStr, tok });
  };
  for (const r of synFull.tables.condition_occurrence.rows) {
    pushEv(String(r[fcCols.indexOf('person_id')]), String(r[fcCols.indexOf('condition_start_date')]), `CONDITION//${r[fcCols.indexOf('condition_concept_id')]}`);
  }
  for (const r of synFull.tables.drug_exposure.rows) {
    pushEv(String(r[fdCols.indexOf('person_id')]), String(r[fdCols.indexOf('drug_exposure_start_date')]), `DRUG//${r[fdCols.indexOf('drug_concept_id')]}`);
  }
  for (const r of synFull.tables.measurement.rows) {
    pushEv(String(r[fmCols.indexOf('person_id')]), String(r[fmCols.indexOf('measurement_date')]), `MEASUREMENT//${r[fmCols.indexOf('measurement_concept_id')]}`);
  }
  const fullSeqs = resFull.medsJsonl.trim().split('\n').map(l => JSON.parse(l));
  let checkedPatients = 0;
  for (const seq of fullSeqs) {
    const evs = eventsByPid.get(String(seq.subject_id)) ?? [];
    if (evs.length < 4) continue;
    checkedPatients += 1;
    // Match each event token in sequence order against sorted dates of that token prefix
    const datesByPrefix = new Map();
    for (const ev of evs) {
      if (!datesByPrefix.has(ev.tok)) datesByPrefix.set(ev.tok, []);
      datesByPrefix.get(ev.tok).push(ev.date);
    }
    for (const arr of datesByPrefix.values()) arr.sort();
    const clinicalToks = seq.tokens.filter(t => t.startsWith('CONDITION//') || t.startsWith('DRUG//') || t.startsWith('MEASUREMENT//'));
    let prevDate = '0000-00-00';
    for (const tok of clinicalToks) {
      const baseTok = tok.replace(/\/\/Q[1-4]$/, '');
      const nextDate = datesByPrefix.get(baseTok)?.shift();
      assert.ok(nextDate, `Token ${tok} must correspond to a generated clinical event`);
      assert.ok(nextDate >= prevDate, `MEDS sequence out of chronological order: ${nextDate} < ${prevDate}`);
      prevDate = nextDate;
    }
  }
  assert.ok(checkedPatients >= 20, `Expected >= 20 multi-event patients to verify MEDS chronology, got ${checkedPatients}`);

  // Check M2 mid-year & k-th latest end cutoff: 4 patients end 2026-12-15 (< k=5), 56 end 2026-06-30 with spread 2024 starts
  const m2Persons = ['person_id,gender_concept_id,year_of_birth,race_concept_id,ethnicity_concept_id'];
  const m2Ops = ['observation_period_id,person_id,observation_period_start_date,observation_period_end_date,period_type_concept_id'];
  const m2Conds = ['condition_occurrence_id,person_id,condition_concept_id,condition_start_date,condition_end_date,condition_type_concept_id'];
  for (let i = 1; i <= 60; i += 1) {
    m2Persons.push(`${i},${i % 2 === 0 ? 8532 : 8507},${1950 + (i % 40)},8527,38003564`);
    m2Ops.push(`${i},${i},2024-0${1 + (i % 9)}-15,${i <= 4 ? '2026-12-15' : '2026-06-30'},32817`);
    m2Conds.push(`${i},${i},320128,2025-03-15,2025-03-15,32817`);
  }
  const m2Bundle = await loadOmopFiles([makeZipFile('midyear.zip', {
    'person.csv': `${m2Persons.join('\n')}\n`,
    'observation_period.csv': `${m2Ops.join('\n')}\n`,
    'condition_occurrence.csv': `${m2Conds.join('\n')}\n`,
  })]);
  const m2Res = runSyntheticGen(m2Bundle, { targetPersons: 200, minCellCount: 5, seed: 2026 });
  const m2Syn = await loadOmopFiles([{
    name: 'm2_syn.zip',
    arrayBuffer: async () => m2Res.syntheticZipBytes.buffer.slice(m2Res.syntheticZipBytes.byteOffset, m2Res.syntheticZipBytes.byteOffset + m2Res.syntheticZipBytes.byteLength),
  }]);
  const m2OpCols = m2Syn.tables.observation_period.columns;
  const m2CCols = m2Syn.tables.condition_occurrence.columns;
  for (const r of m2Syn.tables.observation_period.rows) {
    const endDate = String(r[m2OpCols.indexOf('observation_period_end_date')]);
    assert.ok(endDate <= '2026-06-30', `M2: synthetic obs_end ${endDate} exceeded k-th latest reference cutoff 2026-06-30`);
  }
  for (const r of m2Syn.tables.condition_occurrence.rows) {
    const condDate = String(r[m2CCols.indexOf('condition_start_date')]);
    assert.ok(condDate <= '2026-06-30', `M2: synthetic condition date ${condDate} exceeded cutoff 2026-06-30`);
  }
});
