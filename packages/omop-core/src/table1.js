import { GENDER_LABELS } from './schema.js';
import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  expandConceptSetWithStatus,
  formatMissingConceptAncestorWarning,
  getConceptAncestorStatus,
} from './cohort.js';
import {
  daysBetween,
  formatIsoDate,
  formatNumber,
  formatSuppressedPercent,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

/**
 * Full 17-group Charlson Comorbidity Index (Charlson et al. 1987 weights) aligned with
 * OHDSI FeatureExtraction SNOMED ancestor concepts and standard hierarchy rules
 * (severe/complicated tiers supersede mild/uncomplicated tiers to prevent double-counting).
 */
export const CHARLSON_GROUPS = [
  { key: 'mi', label: 'Myocardial infarction', weight: 1, ancestors: [4329847] },
  { key: 'chf', label: 'Congestive heart failure', weight: 1, ancestors: [316139] },
  { key: 'pvd', label: 'Peripheral vascular disease', weight: 1, ancestors: [321052] },
  { key: 'cvd', label: 'Cerebrovascular disease', weight: 1, ancestors: [381591, 434056] },
  { key: 'dementia', label: 'Dementia', weight: 1, ancestors: [4182210] },
  { key: 'cpd', label: 'Chronic pulmonary disease', weight: 1, ancestors: [4063381, 255573, 317009] },
  { key: 'rheum', label: 'Rheumatologic disease', weight: 1, ancestors: [257628, 134442, 80800, 80809, 256197, 255348] },
  { key: 'pud', label: 'Peptic ulcer disease', weight: 1, ancestors: [4247120] },
  { key: 'liver_mild', label: 'Mild liver disease', weight: 1, ancestors: [4064161, 4212540], supersededBy: 'liver_severe' },
  { key: 'diabetes_uncomp', label: 'Diabetes without complications', weight: 1, ancestors: [201820], supersededBy: 'diabetes_comp' },
  { key: 'diabetes_comp', label: 'Diabetes with chronic complications', weight: 2, ancestors: [443767, 442793] },
  { key: 'hemiplegia', label: 'Hemiplegia or paraplegia', weight: 2, ancestors: [192606, 374022] },
  { key: 'renal', label: 'Renal disease', weight: 2, ancestors: [4030518] },
  { key: 'malignancy', label: 'Any malignancy', weight: 2, ancestors: [443392], supersededBy: 'metastatic' },
  { key: 'liver_severe', label: 'Moderate or severe liver disease', weight: 3, ancestors: [4245975, 4029488, 192680, 24966] },
  { key: 'metastatic', label: 'Metastatic solid tumor', weight: 6, ancestors: [432851] },
  { key: 'aids', label: 'AIDS / HIV', weight: 6, ancestors: [439727] },
];

const OUTCOME_TABLES = [
  { table: 'condition_occurrence', c: 'condition_concept_id', s: 'condition_start_date' },
  { table: 'procedure_occurrence', c: 'procedure_concept_id', s: 'procedure_date' },
  { table: 'measurement', c: 'measurement_concept_id', s: 'measurement_date' },
  { table: 'observation', c: 'observation_concept_id', s: 'observation_date' },
];

function parseIdList(text) {
  if (Array.isArray(text)) return [...new Set(text.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!text) return [];
  return [...new Set(
    String(text)
      .split(/[\s,;]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n > 0),
  )];
}

function expandIds(tables, seedIds, includeDescendants = true, warnings = null) {
  const exp = expandConceptSetWithStatus(tables, seedIds, { includeDescendants, includeMapped: false });
  if (exp.warning && warnings && !warnings.includes(exp.warning)) {
    warnings.push(exp.warning);
  }
  return exp.ids;
}

function meanStd(values) {
  const n = values.length;
  if (!n) return { mean: 0, sd: 0 };
  const mean = values.reduce((s, v) => s + v, 0) / n;
  if (n < 2) return { mean, sd: 0 };
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
  return { mean, sd: Math.sqrt(variance) };
}

/**
 * Austin (2009) Standardized Mean Difference for continuous covariates.
 * Returns ±Infinity on perfect separation (pooled SD = 0 with unequal means).
 */
export function continuousSmd(targetVals, compVals) {
  if (!targetVals.length || !compVals.length) return null;
  const t = meanStd(targetVals);
  const c = meanStd(compVals);
  const pooled = Math.sqrt((t.sd ** 2 + c.sd ** 2) / 2);
  if (pooled === 0) {
    if (t.mean === c.mean) return 0;
    return t.mean > c.mean ? Infinity : -Infinity;
  }
  return (t.mean - c.mean) / pooled;
}

/**
 * Austin (2009) Standardized Mean Difference for binary covariates.
 * Returns ±Infinity on perfect separation (e.g. p1 = 1, p2 = 0).
 */
export function binarySmd(p1, p2) {
  const denom = Math.sqrt((p1 * (1 - p1) + p2 * (1 - p2)) / 2);
  if (denom === 0) {
    if (p1 === p2) return 0;
    return p1 > p2 ? Infinity : -Infinity;
  }
  return (p1 - p2) / denom;
}

function formatSmd(smd) {
  if (smd === null || smd === undefined) return '—';
  if (!Number.isFinite(smd)) return smd > 0 ? '∞' : '-∞';
  return Number(smd.toFixed(3));
}

function collectFirstCohortEntries(tables, domain, conceptSet) {
  const domainMap = {
    drug_era: { table: 'drug_era', c: 'drug_concept_id', s: 'drug_era_start_date' },
    drug_exposure: { table: 'drug_exposure', c: 'drug_concept_id', s: 'drug_exposure_start_date' },
    condition_occurrence: { table: 'condition_occurrence', c: 'condition_concept_id', s: 'condition_start_date' },
    procedure_occurrence: { table: 'procedure_occurrence', c: 'procedure_concept_id', s: 'procedure_date' },
  };
  const cfg = domainMap[domain] ?? domainMap.drug_era;
  const acc = tableAccessor(tables[cfg.table]);
  if (!acc) throw new Error(`Table ${cfg.table} is required for cohort extraction.`);
  const pIdx = acc.index('person_id');
  const cIdx = acc.index(cfg.c);
  const sIdx = acc.index(cfg.s);
  const earliest = new Map();
  for (const r of acc.rows) {
    if (r[pIdx] === null || !conceptSet.has(Number(r[cIdx]))) continue;
    const pid = String(r[pIdx]);
    const ms = parseIsoDate(r[sIdx]);
    if (ms === null) continue;
    const prev = earliest.get(pid);
    if (prev === undefined || ms < prev) earliest.set(pid, ms);
  }
  return earliest;
}

function collectUploadedCohortEntries(cohortTable, targetCohortIds, comparatorCohortIds) {
  const acc = tableAccessor(cohortTable);
  const dIdx = acc.index('cohort_definition_id');
  const sIdx = acc.index('subject_id');
  const stIdx = acc.index('cohort_start_date');
  if (dIdx < 0 || sIdx < 0 || stIdx < 0) {
    throw new Error('Uploaded cohort table must contain cohort_definition_id, subject_id and cohort_start_date.');
  }
  const toIdSet = raw => {
    const list = Array.isArray(raw) ? raw : (raw !== null && raw !== undefined ? [raw] : []);
    return new Set(list.map(normalizeId).filter(Boolean));
  };
  const targetEntries = new Map();
  const compEntries = new Map();
  const targetIdSet = toIdSet(targetCohortIds);
  const compIdSet = toIdSet(comparatorCohortIds);
  for (const r of acc.rows) {
    const defId = normalizeId(r[dIdx]);
    const pid = r[sIdx] === null ? null : String(r[sIdx]);
    const ms = parseIsoDate(r[stIdx]);
    if (!defId || !pid || ms === null) continue;
    if (targetIdSet.has(defId)) {
      const prev = targetEntries.get(pid);
      if (prev === undefined || ms < prev) targetEntries.set(pid, ms);
    }
    if (compIdSet.has(defId)) {
      const prev = compEntries.get(pid);
      if (prev === undefined || ms < prev) compEntries.set(pid, ms);
    }
  }
  return { targetEntries, compEntries };
}

/**
 * Extract epidemiologically sound patient-level baseline features, 17-group Charlson
 * Comorbidity Index, censored time-to-event outcome (min of observation end, death, horizon),
 * and a baseline-only comparative Target vs Comparator Table 1 with Austin SMDs.
 */
export function buildCohortTable1(bundle, {
  cohortDomain = 'drug_era',
  targetConceptIds = '',
  comparatorConceptIds = '',
  outcomeConceptIds = '',
  priorObsDays = 0,
  lookbackDays = 365,
  followUpDays = 365,
  excludePriorOutcome = false,
  includeDescendants = true,
  includeRecords = false,
  minCellCount = 0,
} = {}) {
  const { tables } = bundle;
  const person = tableAccessor(tables.person);
  if (!person || !person.rows.length) {
    throw new Error('OMOP person table is required to build Table 1 and patient features.');
  }
  const concepts = buildConceptLookup(tables);
  const warnings = [];
  const targetSeeds = parseIdList(targetConceptIds);
  const compSeeds = parseIdList(comparatorConceptIds);
  const outcomeSeeds = parseIdList(outcomeConceptIds);

  const priorObs = Math.max(0, Number(priorObsDays ?? 0));
  const lb = lookbackDays !== undefined && lookbackDays !== null && lookbackDays !== ''
    ? Math.max(0, Number(lookbackDays))
    : 365;
  const fu = followUpDays !== undefined && followUpDays !== null && followUpDays !== ''
    ? Math.max(1, Number(followUpDays))
    : 365;

  let targetEntries;
  let compEntries;
  let targetName;
  let compName;

  if (cohortDomain === 'cohort') {
    if (!tables.cohort?.rows?.length) {
      throw new Error('Select a bundle containing a populated cohort.csv when cohortDomain is "cohort".');
    }
    if (!targetSeeds.length) throw new Error('Specify a target cohort_definition_id.');
    const extracted = collectUploadedCohortEntries(tables.cohort, targetSeeds, compSeeds);
    targetEntries = extracted.targetEntries;
    compEntries = extracted.compEntries;
    targetName = targetSeeds.length === 1 ? `Cohort ${targetSeeds[0]}` : `Cohorts ${targetSeeds.join(', ')}`;
    compName = compSeeds.length === 0
      ? 'None'
      : (compSeeds.length === 1 ? `Cohort ${compSeeds[0]}` : `Cohorts ${compSeeds.join(', ')}`);
  } else {
    if (!targetSeeds.length) {
      throw new Error('Provide at least one target concept_id (e.g. 1118084 for celecoxib).');
    }
    const targetSet = expandIds(tables, targetSeeds, includeDescendants, warnings);
    const compSet = expandIds(tables, compSeeds, includeDescendants, warnings);
    targetEntries = collectFirstCohortEntries(tables, cohortDomain, targetSet);
    compEntries = compSet.size ? collectFirstCohortEntries(tables, cohortDomain, compSet) : new Map();
    targetName = concepts.get(String(targetSeeds[0]))?.concept_name ?? `Target (${targetSeeds[0]})`;
    compName = compSeeds.length
      ? (concepts.get(String(compSeeds[0]))?.concept_name ?? `Comparator (${compSeeds[0]})`)
      : 'None';
  }
  const outcomeSet = expandIds(tables, outcomeSeeds, includeDescendants, warnings);

  // Build observation period lookup per person
  const obsTable = tableAccessor(tables.observation_period);
  const hasObsPeriod = Boolean(obsTable && obsTable.rows.length);
  const obsByPerson = new Map();
  if (hasObsPeriod) {
    const opP = obsTable.index('person_id');
    const opS = obsTable.index('observation_period_start_date');
    const opE = obsTable.index('observation_period_end_date');
    for (const r of obsTable.rows) {
      if (r[opP] === null) continue;
      const pid = String(r[opP]);
      const s = parseIsoDate(r[opS]);
      const e = parseIsoDate(r[opE]);
      if (s === null || e === null) continue;
      let list = obsByPerson.get(pid);
      if (!list) {
        list = [];
        obsByPerson.set(pid, list);
      }
      list.push([s, e]);
    }
  } else if (priorObs > 0) {
    throw new Error('observation_period table is required when priorObsDays > 0.');
  } else {
    warnings.push('observation_period table absent; follow-up censoring uses only death_date and horizon.');
  }

  // Death date lookup for competing-risk / censoring
  const deathByPerson = new Map();
  const deathTable = tableAccessor(tables.death);
  if (deathTable && deathTable.rows.length) {
    const dP = deathTable.index('person_id');
    const dD = deathTable.index('death_date');
    if (dP >= 0 && dD >= 0) {
      for (const r of deathTable.rows) {
        if (r[dP] === null) continue;
        const ms = parseIsoDate(r[dD]);
        if (ms !== null) deathByPerson.set(String(r[dP]), ms);
      }
    }
  }

  // Filter subjects to disjoint arms, within observation_period (when present) and >= priorObsDays washout
  const rawSubjects = [];
  let overlapExcluded = 0;
  let unobservedExcluded = 0;
  let deathBeforeIndexExcluded = 0;

  const tryAdd = (pid, arm, treatment, indexMs) => {
    const deathMs = deathByPerson.get(pid);
    if (deathMs !== undefined && deathMs < indexMs) {
      deathBeforeIndexExcluded += 1;
      return;
    }
    let span = null;
    if (hasObsPeriod) {
      const spans = obsByPerson.get(pid) ?? [];
      span = spans.find(([lo, hi]) => indexMs >= lo && indexMs <= hi && daysBetween(lo, indexMs) >= priorObs) ?? null;
      if (!span) {
        unobservedExcluded += 1;
        return;
      }
    }
    rawSubjects.push({ pid, arm, treatment, indexMs, obsSpan: span, deathMs });
  };

  for (const [pid, indexMs] of targetEntries.entries()) {
    if (compEntries.has(pid)) {
      overlapExcluded += 1;
      continue;
    }
    tryAdd(pid, 'target', 1, indexMs);
  }
  for (const [pid, indexMs] of compEntries.entries()) {
    if (targetEntries.has(pid)) continue;
    tryAdd(pid, 'comparator', 0, indexMs);
  }

  if (!rawSubjects.length) {
    throw new Error('No subjects matched the specified target/comparator criteria within observation_period bounds.');
  }
  rawSubjects.sort((a, b) => Number(a.pid) - Number(b.pid) || a.pid.localeCompare(b.pid));
  const rawMap = new Map(rawSubjects.map(s => [s.pid, s]));

  // Scan outcomes across clinical domains (prior outcome detection + post-index censored outcome detection)
  const priorOutcomeSubjects = new Set();
  const outcomeFirstMs = new Map();
  if (outcomeSet.size) {
    for (const src of OUTCOME_TABLES) {
      const acc = tableAccessor(tables[src.table]);
      if (!acc) continue;
      const pCol = acc.index('person_id');
      const cCol = acc.index(src.c);
      const sCol = acc.index(src.s);
      if (pCol < 0 || cCol < 0 || sCol < 0) continue;
      for (const r of acc.rows) {
        if (r[pCol] === null || !outcomeSet.has(Number(r[cCol]))) continue;
        const pid = String(r[pCol]);
        const subj = rawMap.get(pid);
        if (!subj) continue;
        const ms = parseIsoDate(r[sCol]);
        if (ms === null) continue;
        const delta = daysBetween(subj.indexMs, ms);
        if (delta <= 0) {
          priorOutcomeSubjects.add(pid);
        }
        // Only count post-index outcomes occurring on or before censoring date (obs end, death, horizon).
        const horizonMs = subj.indexMs + fu * 86_400_000;
        let censorMs = horizonMs;
        if (subj.obsSpan) censorMs = Math.min(censorMs, subj.obsSpan[1]);
        if (subj.deathMs !== undefined) censorMs = Math.min(censorMs, subj.deathMs);
        if (ms > subj.indexMs && ms <= censorMs) {
          const prev = outcomeFirstMs.get(pid);
          if (prev === undefined || ms < prev) outcomeFirstMs.set(pid, ms);
        }
      }
    }
  }

  let priorOutcomeExcluded = 0;
  const subjects = excludePriorOutcome && outcomeSet.size
    ? rawSubjects.filter(s => {
        if (priorOutcomeSubjects.has(s.pid)) {
          priorOutcomeExcluded += 1;
          return false;
        }
        return true;
      })
    : rawSubjects;

  if (!subjects.length) {
    throw new Error('All matched subjects were excluded by the prior-outcome exclusion filter.');
  }
  const subjectMap = new Map(subjects.map(s => [s.pid, s]));

  // Demographics
  const pIdx = person.index('person_id');
  const gIdx = person.index('gender_concept_id');
  const yIdx = person.index('year_of_birth');
  const demo = new Map();
  for (const r of person.rows) {
    if (r[pIdx] === null) continue;
    const pid = String(r[pIdx]);
    if (!subjectMap.has(pid)) continue;
    demo.set(pid, {
      genderConceptId: gIdx >= 0 ? Number(r[gIdx] ?? 0) : 0,
      yearOfBirth: yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : null,
    });
  }

  // Expand all 17 Charlson comorbidity ancestor sets once (requires populated concept_ancestor)
  const ancStatus = getConceptAncestorStatus(tables);
  const charlsonComputable = ancStatus.available;
  if (!charlsonComputable) {
    const charlsonWarn = formatMissingConceptAncestorWarning(
      ancStatus,
      'Charlson Comorbidity Index is not computable without concept_ancestor',
    );
    if (charlsonWarn && !warnings.includes(charlsonWarn)) warnings.push(charlsonWarn);
  }
  const charlsonExpanded = charlsonComputable
    ? CHARLSON_GROUPS.map(g => ({
        ...g,
        ids: expandIds(tables, g.ancestors, true),
      }))
    : [];

  const condCounts = new Map();
  const drugCounts = new Map();
  const visitCounts = new Map();
  const measCounts = new Map();
  const charlsonFlags = new Map();

  const condTable = tableAccessor(tables.condition_occurrence);
  if (condTable) {
    const cP = condTable.index('person_id');
    const cC = condTable.index('condition_concept_id');
    const cS = condTable.index('condition_start_date');
    for (const r of condTable.rows) {
      if (r[cP] === null) continue;
      const pid = String(r[cP]);
      const subj = subjectMap.get(pid);
      if (!subj) continue;
      const ms = parseIsoDate(r[cS]);
      if (ms === null) continue;
      const delta = daysBetween(subj.indexMs, ms);
      if (delta >= -lb && delta <= 0) {
        condCounts.set(pid, (condCounts.get(pid) ?? 0) + 1);
        const cid = Number(r[cC]);
        for (const cg of charlsonExpanded) {
          if (cg.ids.has(cid)) {
            let set = charlsonFlags.get(pid);
            if (!set) {
              set = new Set();
              charlsonFlags.set(pid, set);
            }
            set.add(cg.key);
          }
        }
      }
    }
  }

  const scanBaselineCount = (tableName, dateCol, map) => {
    const acc = tableAccessor(tables[tableName]);
    if (!acc) return;
    const pCol = acc.index('person_id');
    const dCol = acc.index(dateCol);
    if (pCol < 0 || dCol < 0) return;
    for (const r of acc.rows) {
      if (r[pCol] === null) continue;
      const pid = String(r[pCol]);
      const subj = subjectMap.get(pid);
      if (!subj) continue;
      const ms = parseIsoDate(r[dCol]);
      if (ms === null) continue;
      const delta = daysBetween(subj.indexMs, ms);
      if (delta >= -lb && delta <= 0) map.set(pid, (map.get(pid) ?? 0) + 1);
    }
  };
  scanBaselineCount('drug_exposure', 'drug_exposure_start_date', drugCounts);
  scanBaselineCount('visit_occurrence', 'visit_start_date', visitCounts);
  scanBaselineCount('measurement', 'measurement_date', measCounts);

  const featureHeaders = [
    'subject_id',
    'arm',
    'treatment',
    'index_date',
    'age',
    'sex',
    'female',
    'prior_obs_days',
    'baseline_conditions',
    'baseline_drugs',
    'baseline_visits',
    'baseline_measurements',
    'charlson_index',
    'followup_days',
    'outcome_event',
    'died_in_followup',
    'censor_reason',
  ];

  const featureRecords = subjects.map(subj => {
    const d = demo.get(subj.pid) ?? { genderConceptId: 0, yearOfBirth: null };
    const age = d.yearOfBirth !== null ? new Date(subj.indexMs).getUTCFullYear() - d.yearOfBirth : '';
    const sexLabel = GENDER_LABELS[d.genderConceptId] ?? 'Unknown';
    const female = d.genderConceptId === 8532 ? 1 : (d.genderConceptId === 8507 ? 0 : null);
    const priorObsVal = subj.obsSpan ? Math.max(0, daysBetween(subj.obsSpan[0], subj.indexMs) ?? 0) : 0;

    // 17-group Charlson Comorbidity Index with standard hierarchy rules
    let charlson = null;
    if (charlsonComputable) {
      const flags = charlsonFlags.get(subj.pid);
      charlson = 0;
      if (flags) {
        for (const cg of CHARLSON_GROUPS) {
          if (!flags.has(cg.key)) continue;
          if (cg.supersededBy && flags.has(cg.supersededBy)) continue;
          charlson += cg.weight;
        }
      }
    }

    // Proper right-censoring at min(observation_period_end_date, death_date, horizon)
    const horizonMs = subj.indexMs + fu * 86_400_000;
    let censorMs = horizonMs;
    let censorReason = 'horizon';
    if (subj.obsSpan && subj.obsSpan[1] < censorMs) {
      censorMs = subj.obsSpan[1];
      censorReason = 'obs_end';
    }
    if (subj.deathMs !== undefined && subj.deathMs <= censorMs) {
      censorMs = subj.deathMs;
      censorReason = 'death';
    }
    const outMs = outcomeFirstMs.get(subj.pid);
    const outcomeEvent = outMs !== undefined ? 1 : 0;
    let endMs = censorMs;
    if (outMs !== undefined) {
      endMs = outMs;
      censorReason = 'outcome';
    }
    const diedInFollowup = (subj.deathMs !== undefined && subj.deathMs <= endMs) ? 1 : 0;
    const followupDaysVal = Math.max(0, daysBetween(subj.indexMs, endMs) ?? 0);

    return {
      pid: subj.pid,
      arm: subj.arm,
      treatment: subj.treatment,
      indexDate: formatIsoDate(subj.indexMs),
      indexMs: subj.indexMs,
      age: age === '' ? null : age,
      sex: sexLabel,
      female,
      priorObs: priorObsVal,
      baselineConditions: condCounts.get(subj.pid) ?? 0,
      baselineDrugs: drugCounts.get(subj.pid) ?? 0,
      baselineVisits: visitCounts.get(subj.pid) ?? 0,
      baselineMeasurements: measCounts.get(subj.pid) ?? 0,
      charlson,
      followupDays: followupDaysVal,
      outcomeEvent,
      diedInFollowup,
      censorReason,
      row: [
        subj.pid,
        subj.arm,
        subj.treatment,
        formatIsoDate(subj.indexMs),
        age,
        sexLabel,
        female === null ? '' : female,
        priorObsVal,
        condCounts.get(subj.pid) ?? 0,
        drugCounts.get(subj.pid) ?? 0,
        visitCounts.get(subj.pid) ?? 0,
        measCounts.get(subj.pid) ?? 0,
        charlson === null ? '' : charlson,
        followupDaysVal,
        outcomeEvent,
        diedInFollowup,
        censorReason,
      ],
    };
  });

  const targetRecs = featureRecords.filter(r => r.arm === 'target');
  const compRecs = featureRecords.filter(r => r.arm === 'comparator');
  const hasComp = compRecs.length > 0;
  const targetSuppressed = isSuppressedCount(targetRecs.length, minCellCount);
  const compSuppressed = hasComp && isSuppressedCount(compRecs.length, minCellCount);
  const armsSuppressed = targetSuppressed || compSuppressed;

  const table1Headers = ['section', 'characteristic', 'target', 'comparator', 'smd', 'imbalanced'];
  const table1Rows = [];
  const baselineSmdPlotItems = [];

  const addContinuous = (section, label, getter, includeInBalance = true) => {
    const tv = targetRecs.map(getter).filter(v => v !== null && Number.isFinite(v));
    const cv = compRecs.map(getter).filter(v => v !== null && Number.isFinite(v));
    const ts = meanStd(tv);
    const cs = meanStd(cv);
    const smd = (hasComp && includeInBalance && !armsSuppressed) ? continuousSmd(tv, cv) : null;
    const targetCell = (targetSuppressed || isSuppressedCount(tv.length, minCellCount))
      ? '—'
      : `${formatNumber(ts.mean)} (${formatNumber(ts.sd)})`;
    const compCell = !hasComp
      ? '—'
      : ((compSuppressed || isSuppressedCount(cv.length, minCellCount)) ? '—' : `${formatNumber(cs.mean)} (${formatNumber(cs.sd)})`);
    table1Rows.push([
      section,
      label,
      targetCell,
      compCell,
      smd !== null ? formatSmd(smd) : '—',
      smd !== null ? (Math.abs(smd) > 0.1 ? 'Yes (|SMD|>0.1)' : 'No') : '—',
    ]);
    if (smd !== null) baselineSmdPlotItems.push({ label, smd });
  };

  const addBinary = (section, label, getter, includeInBalance = true) => {
    const tKnown = targetRecs.filter(r => getter(r) !== null);
    const cKnown = compRecs.filter(r => getter(r) !== null);
    const tCount = tKnown.filter(r => getter(r) === 1).length;
    const cCount = cKnown.filter(r => getter(r) === 1).length;
    const p1 = tKnown.length ? tCount / tKnown.length : 0;
    const p2 = cKnown.length ? cCount / cKnown.length : 0;
    const cellSuppressed = armsSuppressed
      || isSuppressedCount(tCount, minCellCount)
      || (hasComp && isSuppressedCount(cCount, minCellCount));
    const smd = (hasComp && includeInBalance && !cellSuppressed && tKnown.length && cKnown.length)
      ? binarySmd(p1, p2)
      : null;

    const tPct = formatSuppressedPercent(tCount, tKnown.length, minCellCount);
    const cPct = hasComp ? formatSuppressedPercent(cCount, cKnown.length, minCellCount) : '—';
    table1Rows.push([
      section,
      label,
      `${suppressSmallCell(tCount, minCellCount)}${tPct !== '—' ? ` (${tPct})` : ''}`,
      hasComp ? `${suppressSmallCell(cCount, minCellCount)}${cPct !== '—' ? ` (${cPct})` : ''}` : '—',
      smd !== null ? formatSmd(smd) : '—',
      smd !== null ? (Math.abs(smd) > 0.1 ? 'Yes (|SMD|>0.1)' : 'No') : '—',
    ]);
    if (smd !== null) baselineSmdPlotItems.push({ label, smd });
  };

  table1Rows.push([
    'Cohort',
    'Subjects (N)',
    suppressSmallCell(targetRecs.length, minCellCount),
    hasComp ? suppressSmallCell(compRecs.length, minCellCount) : '—',
    '—',
    '—',
  ]);
  // Baseline covariates ONLY participate in Austin SMD balance diagnostics and Love plot.
  addContinuous('Baseline', 'Age at index (years), mean (SD)', r => r.age, true);
  addBinary('Baseline', 'Female sex (among known), n (%)', r => r.female, true);
  addContinuous('Baseline', 'Prior observation (days), mean (SD)', r => r.priorObs, true);
  addContinuous('Baseline', `Baseline conditions (${lb}d), mean (SD)`, r => r.baselineConditions, true);
  addContinuous('Baseline', `Baseline drug exposures (${lb}d), mean (SD)`, r => r.baselineDrugs, true);
  addContinuous('Baseline', `Baseline visits (${lb}d), mean (SD)`, r => r.baselineVisits, true);
  addContinuous('Baseline', `Baseline measurements (${lb}d), mean (SD)`, r => r.baselineMeasurements, true);
  if (charlsonComputable) {
    addContinuous('Baseline', 'Charlson Comorbidity Index (17-group), mean (SD)', r => r.charlson, true);
  } else {
    table1Rows.push([
      'Baseline',
      'Charlson Comorbidity Index (17-group), mean (SD)',
      'Not computable (requires concept_ancestor)',
      hasComp ? 'Not computable (requires concept_ancestor)' : '—',
      '—',
      '—',
    ]);
  }

  // Post-index follow-up & outcomes are reported separately and excluded from baseline SMD balance.
  addContinuous('Follow-up', `Follow-up time (days, max ${fu}d), mean (SD)`, r => r.followupDays, false);
  if (outcomeSet.size) {
    addBinary('Follow-up', `Outcome event within ${fu}d, n (%)`, r => r.outcomeEvent, false);
  }
  if (deathByPerson.size) {
    addBinary('Follow-up', `Death during follow-up, n (%)`, r => r.diedInFollowup, false);
  }

  const maxAbsSmd = baselineSmdPlotItems.length
    ? Math.max(...baselineSmdPlotItems.map(i => Math.abs(i.smd)))
    : null;
  const imbalancedCount = baselineSmdPlotItems.filter(i => Math.abs(i.smd) > 0.1).length;
  const featureRows = featureRecords.map(r => r.row);
  const totalOutcomeEvents = featureRecords.filter(r => r.outcomeEvent === 1).length;

  const suppressedTargetN = suppressSmallCell(targetRecs.length, minCellCount);
  const suppressedCompN = hasComp ? suppressSmallCell(compRecs.length, minCellCount) : '—';
  const suppressedTotalN = suppressSmallCell(featureRows.length, minCellCount);
  const suppressedOutcomes = outcomeSet.size ? suppressSmallCell(totalOutcomeEvents, minCellCount) : '—';

  return {
    headers: featureHeaders,
    rows: featureRows.slice(0, 500),
    count: featureRows.length,
    csv: toCsv(featureHeaders, featureRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(featureHeaders, featureRows, { spreadsheetSafe: false }),
    table1Csv: toCsv(table1Headers, table1Rows, { spreadsheetSafe: true }),
    ...(includeRecords ? { records: featureRecords } : {}),
    stats: {
      'Target N': suppressedTargetN,
      'Comparator N': suppressedCompN,
      'Excluded (Overlap/Obs)': suppressSmallCell(overlapExcluded + unobservedExcluded + priorOutcomeExcluded + deathBeforeIndexExcluded, minCellCount),
      'Outcome Events': suppressedOutcomes,
      'Max Baseline |SMD|': maxAbsSmd !== null ? formatSmd(maxAbsSmd) : '—',
      'Baseline Imbalanced (>0.1)': hasComp && !armsSuppressed ? imbalancedCount : '—',
    },
    details: {
      targetName,
      comparatorName: compName,
      targetN: suppressedTargetN,
      comparatorN: suppressedCompN,
      overlapExcluded: suppressSmallCell(overlapExcluded, minCellCount),
      unobservedExcluded: suppressSmallCell(unobservedExcluded, minCellCount),
      priorOutcomeExcluded: suppressSmallCell(priorOutcomeExcluded, minCellCount),
      maxBaselineAbsSmd: maxAbsSmd !== null ? formatSmd(maxAbsSmd) : null,
      baselineImbalancedCount: hasComp && !armsSuppressed ? imbalancedCount : null,
      charlsonComputable,
      minCellCount,
      warnings,
      table: { headers: table1Headers, rows: table1Rows, count: table1Rows.length },
    },
    plot: baselineSmdPlotItems.length
      ? {
          kind: 'love',
          title: `Baseline covariate balance: ${targetName} vs ${compName}`,
          items: baselineSmdPlotItems,
        }
      : null,
    note: hasComp
      ? `Built baseline Table 1 and ${suppressedTotalN}-row patient feature matrix (${targetName} vs ${compName}). Send the feature CSV to Survival Analysis or Logistic Regression via Open in another webapp.${warnings.length ? ` ${warnings.join(' ')}` : ''}`
      : `Extracted ${suppressedTotalN}-row patient feature matrix for ${targetName}. Add comparator concept IDs to compute baseline SMDs.${warnings.length ? ` ${warnings.join(' ')}` : ''}`,
  };
}
