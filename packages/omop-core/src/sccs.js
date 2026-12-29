import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  formatPValue,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DAY_MS = 86_400_000;
const Z_95 = 1.959963984540054;

const EXPOSURE_DOMAINS = {
  drug_era: { table: 'drug_era', conceptCol: 'drug_concept_id', startCol: 'drug_era_start_date', endCol: 'drug_era_end_date' },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date', endCol: 'drug_exposure_end_date', daysSupplyCol: 'days_supply' },
};

const OUTCOME_DOMAINS = {
  condition_occurrence: { table: 'condition_occurrence', conceptCol: 'condition_concept_id', startCol: 'condition_start_date' },
  procedure_occurrence: { table: 'procedure_occurrence', conceptCol: 'procedure_concept_id', startCol: 'procedure_date' },
  drug_exposure: { table: 'drug_exposure', conceptCol: 'drug_concept_id', startCol: 'drug_exposure_start_date' },
};

function parseIdList(text) {
  if (Array.isArray(text)) return [...new Set(text.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!text) return [];
  return [...new Set(String(text).split(/[\s,;]+/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0))];
}

function expandValidIds(tables, seedIds, includeDescendants = true) {
  const out = new Set(seedIds);
  if (!includeDescendants || !seedIds.length) return out;
  const anc = tableAccessor(tables.concept_ancestor);
  if (!anc) return out;
  const concept = tableAccessor(tables.concept);
  const invalidIds = new Set();
  if (concept) {
    const idIdx = concept.index('concept_id');
    const invIdx = concept.index('invalid_reason');
    if (idIdx >= 0 && invIdx >= 0) {
      for (const r of concept.rows) {
        if (r[invIdx]) invalidIds.add(Number(r[idIdx]));
      }
    }
  }
  const aIdx = anc.index('ancestor_concept_id');
  const dIdx = anc.index('descendant_concept_id');
  if (aIdx < 0 || dIdx < 0) return out;
  for (const r of anc.rows) {
    if (out.has(Number(r[aIdx]))) {
      const d = Number(r[dIdx]);
      if (Number.isFinite(d) && !invalidIds.has(d)) out.add(d);
    }
  }
  return out;
}

/**
 * Complementary error function erfc(x) via Abramowitz & Stegun 7.1.26 (max error < 1.5e-7).
 */
export function normalTwoSidedP(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return Math.min(1, Math.max(0, poly * Math.exp(-x * x)));
}

/**
 * Union of inclusive integer day intervals `[s, e]`.
 */
function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    const last = out[out.length - 1];
    if (s <= last[1] + 1) {
      if (e > last[1]) last[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

/**
 * Clip merged intervals `A` to merged intervals `B` (exact intersection).
 */
function intersectIntervals(A, B) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    const lo = Math.max(A[i][0], B[j][0]);
    const hi = Math.min(A[i][1], B[j][1]);
    if (lo <= hi) out.push([lo, hi]);
    if (A[i][1] < B[j][1]) i += 1;
    else j += 1;
  }
  return out;
}

/**
 * Subtract merged intervals `B` from merged intervals `A` (exact set difference A \ B).
 */
function subtractIntervals(A, B) {
  if (!B.length) return A.map(([s, e]) => [s, e]);
  const out = [];
  let j = 0;
  for (const [aS, aE] of A) {
    let cur = aS;
    while (j < B.length && B[j][1] < cur) j += 1;
    let k = j;
    while (k < B.length && B[k][0] <= aE) {
      if (B[k][0] > cur) out.push([cur, B[k][0] - 1]);
      cur = Math.max(cur, B[k][1] + 1);
      if (cur > aE) break;
      k += 1;
    }
    if (cur <= aE) out.push([cur, aE]);
  }
  return out;
}

function totalIntervalDays(intervals) {
  let sum = 0;
  for (const [s, e] of intervals) sum += e - s + 1;
  return sum;
}

function dayInIntervals(day, intervals) {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (day < intervals[mid][0]) hi = mid - 1;
    else if (day > intervals[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function invertSmallMatrix(M) {
  const n = M.length;
  const aug = M.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let best = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(aug[r][col]) > best) {
        best = Math.abs(aug[r][col]);
        pivot = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }
    const diag = aug[col][col];
    for (let j = 0; j < 2 * n; j += 1) aug[col][j] /= diag;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const f = aug[r][col];
      for (let j = 0; j < 2 * n; j += 1) aug[r][j] -= f * aug[col][j];
    }
  }
  return aug.map(row => row.slice(n));
}

/**
 * Exact Farrington (1995) conditional Poisson / multinomial MLE for Self-Controlled Case Series.
 * `cases`: array of `{ times: [t0, t1, ..., tK], events: [y0, y1, ..., yK] }` where state 0 is baseline (beta_0 = 0).
 * Solves for `beta = [beta_1, ..., beta_K]` via damped Newton-Raphson with backtracking line search.
 */
export function fitSccsConditionalPoisson(cases, { maxIter = 50, tol = 1e-8 } = {}) {
  const K = cases.length ? cases[0].times.length - 1 : 0;
  if (K <= 0 || !cases.length) {
    return { beta: [], se: [], converged: false, informativeCases: 0, logLik: 0 };
  }

  // Keep only informative cases (at least 1 event and positive time in >= 2 states)
  const informative = cases.filter(c => {
    const nEv = c.events.reduce((a, b) => a + b, 0);
    const activeStates = c.times.filter(t => t > 0).length;
    return nEv > 0 && activeStates >= 2;
  });
  if (!informative.length) {
    return { beta: new Array(K).fill(NaN), se: new Array(K).fill(NaN), converged: false, informativeCases: 0, logLik: 0 };
  }

  // Check for complete separation (0 events in baseline or per-arm zero events)
  const totalsByState = new Array(K + 1).fill(0);
  for (const c of informative) {
    for (let k = 0; k <= K; k += 1) totalsByState[k] += c.events[k];
  }
  if (totalsByState[0] === 0) {
    return {
      beta: new Array(K).fill(NaN),
      se: new Array(K).fill(NaN),
      converged: false,
      separated: true,
      partiallySeparated: false,
      separatedArms: Array.from({ length: K }, (_, i) => i + 1),
      informativeCases: informative.length,
      logLik: NaN,
    };
  }

  const activeStates = [];
  const separatedArms = [];
  for (let k = 1; k <= K; k += 1) {
    if (totalsByState[k] > 0) activeStates.push(k);
    else separatedArms.push(k);
  }
  if (!activeStates.length) {
    return {
      beta: new Array(K).fill(NaN),
      se: new Array(K).fill(NaN),
      converged: false,
      separated: true,
      partiallySeparated: false,
      separatedArms,
      informativeCases: informative.length,
      logLik: NaN,
    };
  }
  // When a non-baseline arm (e.g. pre-exposure) has 0 events, its MLE beta -> -Inf and its
  // person-time term t_ik * exp(beta_k) -> 0 identically. Project onto [0, ...activeStates]
  // to obtain the exact profile conditional Poisson MLE for every estimable arm.
  if (separatedArms.length > 0) {
    const projected = informative.map(c => ({
      times: [c.times[0], ...activeStates.map(k => c.times[k])],
      events: [c.events[0], ...activeStates.map(k => c.events[k])],
    }));
    const subFit = fitSccsConditionalPoisson(projected, { maxIter, tol });
    const fullBeta = new Array(K).fill(NaN);
    const fullSe = new Array(K).fill(NaN);
    activeStates.forEach((origState, idx) => {
      fullBeta[origState - 1] = subFit.beta[idx];
      fullSe[origState - 1] = subFit.se[idx];
    });
    return {
      beta: fullBeta,
      se: fullSe,
      converged: subFit.converged,
      separated: subFit.separated,
      partiallySeparated: !subFit.separated,
      separatedArms,
      informativeCases: subFit.informativeCases,
      logLik: subFit.logLik,
    };
  }

  const logLikFn = b => {
    let ll = 0;
    for (const c of informative) {
      let denom = c.times[0];
      let nEv = c.events[0];
      let lin = 0;
      for (let k = 1; k <= K; k += 1) {
        nEv += c.events[k];
        if (c.events[k] > 0) lin += c.events[k] * b[k - 1];
        if (c.times[k] > 0) denom += c.times[k] * Math.exp(b[k - 1]);
      }
      if (denom <= 0) return -Infinity;
      ll += lin - nEv * Math.log(denom);
    }
    return ll;
  };

  const beta = new Array(K).fill(0);
  let curLL = logLikFn(beta);
  let converged = false;
  let lastInfo = null;

  for (let iter = 0; iter < maxIter; iter += 1) {
    const grad = new Array(K).fill(0);
    const info = Array.from({ length: K }, () => new Array(K).fill(0));

    for (const c of informative) {
      const weights = new Array(K + 1).fill(0);
      weights[0] = c.times[0];
      let sumW = weights[0];
      let nEv = c.events[0];
      for (let k = 1; k <= K; k += 1) {
        nEv += c.events[k];
        weights[k] = c.times[k] > 0 ? c.times[k] * Math.exp(beta[k - 1]) : 0;
        sumW += weights[k];
      }
      if (sumW <= 0) continue;
      for (let k = 1; k <= K; k += 1) {
        const pk = weights[k] / sumW;
        grad[k - 1] += c.events[k] - nEv * pk;
        for (let l = 1; l <= K; l += 1) {
          const pl = weights[l] / sumW;
          info[k - 1][l - 1] += nEv * (k === l ? pk * (1 - pk) : -pk * pl);
        }
      }
    }
    lastInfo = info;

    const maxGrad = Math.max(...grad.map(Math.abs));
    if (maxGrad < tol) {
      converged = true;
      break;
    }

    const invInfo = invertSmallMatrix(info);
    if (!invInfo) break;

    const step = new Array(K).fill(0);
    for (let k = 0; k < K; k += 1) {
      let s = 0;
      for (let l = 0; l < K; l += 1) s += invInfo[k][l] * grad[l];
      step[k] = s;
    }
    const maxStep = Math.max(...step.map(Math.abs));

    // Backtracking line search ensuring monotone conditional log-likelihood ascent
    let alpha = 1.0;
    let accepted = false;
    let cand = beta;
    let nextLL = curLL;
    while (alpha >= 1e-4) {
      cand = beta.map((b, k) => b + alpha * step[k]);
      nextLL = logLikFn(cand);
      if (Number.isFinite(nextLL) && nextLL >= curLL - 1e-10) {
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
    for (let k = 0; k < K; k += 1) beta[k] = cand[k];
    curLL = nextLL;
    if (maxStep < tol) {
      converged = true;
      break;
    }
  }

  // Final Fisher information at converged beta
  const finalInfo = Array.from({ length: K }, () => new Array(K).fill(0));
  for (const c of informative) {
    const weights = new Array(K + 1).fill(0);
    weights[0] = c.times[0];
    let sumW = weights[0];
    let nEv = c.events[0];
    for (let k = 1; k <= K; k += 1) {
      nEv += c.events[k];
      weights[k] = c.times[k] > 0 ? c.times[k] * Math.exp(beta[k - 1]) : 0;
      sumW += weights[k];
    }
    if (sumW <= 0) continue;
    for (let k = 1; k <= K; k += 1) {
      const pk = weights[k] / sumW;
      for (let l = 1; l <= K; l += 1) {
        const pl = weights[l] / sumW;
        finalInfo[k - 1][l - 1] += nEv * (k === l ? pk * (1 - pk) : -pk * pl);
      }
    }
  }
  const cov = invertSmallMatrix(finalInfo) ?? (lastInfo ? invertSmallMatrix(lastInfo) : null);
  const se = cov
    ? cov.map((row, k) => (row[k] >= 0 ? Math.sqrt(row[k]) : NaN))
    : new Array(K).fill(NaN);

  return { beta, se, converged, separated: false, informativeCases: informative.length, logLik: curLL };
}

/**
 * Self-Controlled Case Series (Farrington 1995) engine for OMOP CDM datasets.
 */
export function runSccsAnalysis(bundle, params = {}) {
  const { tables } = bundle;
  const exposureDomain = String(params.exposureDomain ?? 'drug_era');
  const outcomeDomain = String(params.outcomeDomain ?? 'condition_occurrence');
  const riskWindowStartOffset = Math.trunc(Number(params.riskWindowStartOffset ?? 0));
  const riskWindowEndOffset = Math.trunc(Number(params.riskWindowEndOffset ?? 0));
  if (riskWindowEndOffset < 0) {
    throw new Error(`Risk window end offset (${riskWindowEndOffset}d) must not be negative.`);
  }
  const preExposureDays = Math.max(0, Math.trunc(Number(params.preExposureDays ?? 0)));
  const naivePeriodDays = Math.max(0, Math.trunc(Number(params.naivePeriodDays ?? 0)));
  const firstOutcomeOnly = params.firstOutcomeOnly !== false;
  const includeDescendants = params.includeDescendants !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const expCfg = EXPOSURE_DOMAINS[exposureDomain];
  if (!expCfg) throw new Error(`Unsupported exposure domain: ${exposureDomain}`);
  const outCfg = OUTCOME_DOMAINS[outcomeDomain];
  if (!outCfg) throw new Error(`Unsupported outcome domain: ${outcomeDomain}`);

  const obsAcc = tableAccessor(tables.observation_period);
  if (!obsAcc || !obsAcc.rows.length) {
    throw new Error('OMOP observation_period table is required for Self-Controlled Case Series analysis.');
  }
  const expAcc = tableAccessor(tables[expCfg.table]);
  if (!expAcc || !expAcc.rows.length) {
    throw new Error(`OMOP ${expCfg.table} table is required.`);
  }
  const outAcc = tableAccessor(tables[outCfg.table]);
  if (!outAcc || !outAcc.rows.length) {
    throw new Error(`OMOP ${outCfg.table} table is required.`);
  }

  const expSeeds = parseIdList(params.exposureConceptIds);
  const outSeeds = parseIdList(params.outcomeConceptIds);
  if (!expSeeds.length) throw new Error('Specify at least one exposure concept_id.');
  if (!outSeeds.length) throw new Error('Specify at least one outcome concept_id.');

  const expSet = expandValidIds(tables, expSeeds, includeDescendants);
  const outSet = expandValidIds(tables, outSeeds, includeDescendants);
  const concepts = buildConceptLookup(tables);
  const expLabel = expSeeds.map(id => concepts.get(String(id))?.concept_name ?? `Concept ${id}`).join(', ');
  const outLabel = outSeeds.map(id => concepts.get(String(id))?.concept_name ?? `Concept ${id}`).join(', ');

  // Death date lookup to truncate observation periods
  const deathByPerson = new Map();
  const deathAcc = tableAccessor(tables.death);
  if (deathAcc && deathAcc.rows.length) {
    const dp = deathAcc.index('person_id');
    const dd = deathAcc.index('death_date');
    for (const r of deathAcc.rows) {
      if (r[dp] === null) continue;
      const ms = parseIsoDate(r[dd]);
      if (ms !== null) deathByPerson.set(String(r[dp]), Math.floor(ms / DAY_MS));
    }
  }

  // Chronological, death-truncated, naive-period-trimmed observation windows per person
  const obsByPerson = new Map();
  const opP = obsAcc.index('person_id');
  const opS = obsAcc.index('observation_period_start_date');
  const opE = obsAcc.index('observation_period_end_date');
  for (const r of obsAcc.rows) {
    if (r[opP] === null) continue;
    const pid = String(r[opP]);
    const sMs = parseIsoDate(r[opS]);
    const eMs = parseIsoDate(r[opE]);
    if (sMs === null || eMs === null || eMs < sMs) continue;
    const sDay = Math.floor(sMs / DAY_MS) + naivePeriodDays;
    let eDay = Math.floor(eMs / DAY_MS);
    const dDay = deathByPerson.get(pid);
    if (dDay !== undefined && dDay < eDay) eDay = dDay;
    if (sDay > eDay) continue;
    let list = obsByPerson.get(pid);
    if (!list) {
      list = [];
      obsByPerson.set(pid, list);
    }
    list.push([sDay, eDay]);
  }
  for (const [pid, list] of obsByPerson.entries()) {
    obsByPerson.set(pid, mergeIntervals(list));
  }

  // Collect ALL outcome event days per person (including naive-period & prior history) so
  // `firstOutcomeOnly` honors OHDSI SCCS semantics: an outcome during the naive period or prior to
  // the eligible observation window prevents a later recurrence from being miscounted as a first event!
  const earliestAnyOutcomeByPerson = new Map();
  const outcomesByPerson = new Map();
  const oP = outAcc.index('person_id');
  const oC = outAcc.index(outCfg.conceptCol);
  const oS = outAcc.index(outCfg.startCol);
  for (const r of outAcc.rows) {
    if (r[oP] === null) continue;
    const cid = Number(r[oC]);
    if (!outSet.has(cid)) continue;
    const ms = parseIsoDate(r[oS]);
    if (ms === null) continue;
    const pid = String(r[oP]);
    const day = Math.floor(ms / DAY_MS);
    const prevEarliest = earliestAnyOutcomeByPerson.get(pid);
    if (prevEarliest === undefined || day < prevEarliest) {
      earliestAnyOutcomeByPerson.set(pid, day);
    }
    const spans = obsByPerson.get(pid);
    if (!spans || !spans.length) continue;
    if (!dayInIntervals(day, spans)) continue;
    let set = outcomesByPerson.get(pid);
    if (!set) {
      set = new Set();
      outcomesByPerson.set(pid, set);
    }
    set.add(day);
  }

  let priorOrNaiveExcluded = 0;
  if (firstOutcomeOnly) {
    for (const [pid, daySet] of [...outcomesByPerson.entries()]) {
      const earliestEver = earliestAnyOutcomeByPerson.get(pid);
      if (earliestEver === undefined || !daySet.has(earliestEver)) {
        outcomesByPerson.delete(pid);
        priorOrNaiveExcluded += 1;
      }
    }
  }

  if (!outcomesByPerson.size) {
    throw new Error('No qualifying outcome events occurred inside observation periods for the specified outcome concept IDs.');
  }

  // Collect exposure intervals ONLY for cases
  const expByCase = new Map();
  const eP = expAcc.index('person_id');
  const eC = expAcc.index(expCfg.conceptCol);
  const eS = expAcc.index(expCfg.startCol);
  const eE = expAcc.index(expCfg.endCol);
  const eDs = expCfg.daysSupplyCol ? expAcc.index(expCfg.daysSupplyCol) : -1;
  for (const r of expAcc.rows) {
    if (r[eP] === null) continue;
    const pid = String(r[eP]);
    if (!outcomesByPerson.has(pid)) continue;
    const cid = Number(r[eC]);
    if (!expSet.has(cid)) continue;
    const sMs = parseIsoDate(r[eS]);
    if (sMs === null) continue;
    const sDay = Math.floor(sMs / DAY_MS);
    let eMs = eE >= 0 ? parseIsoDate(r[eE]) : null;
    if (eMs === null && eDs >= 0 && r[eDs] !== null) {
      const ds = Number(r[eDs]);
      if (Number.isFinite(ds) && ds > 0) eMs = sMs + (Math.round(ds) - 1) * DAY_MS;
    }
    const eDay = eMs !== null ? Math.max(sDay, Math.floor(eMs / DAY_MS)) : sDay;
    let list = expByCase.get(pid);
    if (!list) {
      list = [];
      expByCase.set(pid, list);
    }
    list.push([sDay, eDay]);
  }

  // Validate risk window offsets against actual case exposure lengths so inverted windows fail clearly
  let totalCaseExposures = 0;
  let invalidWindowExposures = 0;
  let maxExposureSpan = 0;
  for (const rawExps of expByCase.values()) {
    for (const [s, e] of rawExps) {
      totalCaseExposures += 1;
      const span = e - s;
      if (span > maxExposureSpan) maxExposureSpan = span;
      if (s + riskWindowStartOffset > e + riskWindowEndOffset) {
        invalidWindowExposures += 1;
      }
    }
  }
  if (totalCaseExposures > 0 && invalidWindowExposures === totalCaseExposures) {
    const casesSup = isSuppressedCount(outcomesByPerson.size, minCellCount);
    const expSmall = isSuppressedCount(totalCaseExposures, minCellCount);
    const expSup = casesSup || expSmall;
    const displayCount = expSmall ? `<${minCellCount}` : (casesSup ? '[suppressed]' : String(totalCaseExposures));
    const spanNote = expSup ? '' : ` (max exposure span ${maxExposureSpan}d)`;
    throw new Error(
      `Risk window end (exposure end + ${riskWindowEndOffset}d) is before risk window start (exposure start + ${riskWindowStartOffset}d) for all ${displayCount} case exposure(s)${spanNote}. Lower riskWindowStartOffset or raise riskWindowEndOffset so the window end is not before its start.`,
    );
  }

  // Build exact mutually-exclusive person-time & event counts for every case
  const hasPre = preExposureDays > 0;
  const stateNames = hasPre ? ['Unexposed baseline', `Pre-exposure (-${preExposureDays}..-1d)`, 'Exposed risk window'] : ['Unexposed baseline', 'Exposed risk window'];
  const nStates = stateNames.length;
  const caseData = [];
  const personRows = [];
  const totalDaysByState = new Array(nStates).fill(0);
  const totalEventsByState = new Array(nStates).fill(0);

  for (const [pid, daySet] of outcomesByPerson.entries()) {
    const spans = obsByPerson.get(pid);
    const evDaysSorted = [...daySet].sort((a, b) => a - b);
    const evDays = firstOutcomeOnly ? [evDaysSorted[0]] : evDaysSorted;
    const rawExps = expByCase.get(pid) ?? [];

    const exposedRaw = mergeIntervals(rawExps.map(([s, e]) => [s + riskWindowStartOffset, e + riskWindowEndOffset]).filter(([s, e]) => s <= e));
    const exposedInObs = intersectIntervals(exposedRaw, spans);

    let preInObs = [];
    if (hasPre && rawExps.length) {
      const preRaw = mergeIntervals(rawExps.map(([s]) => [s - preExposureDays, s - 1]));
      preInObs = subtractIntervals(intersectIntervals(preRaw, spans), exposedInObs);
    }

    const nonBase = mergeIntervals([...exposedInObs, ...preInObs]);
    const baseInObs = subtractIntervals(spans, nonBase);

    const stateIntervals = hasPre ? [baseInObs, preInObs, exposedInObs] : [baseInObs, exposedInObs];
    const times = stateIntervals.map(totalIntervalDays);
    const events = new Array(nStates).fill(0);
    for (const d of evDays) {
      for (let k = 0; k < nStates; k += 1) {
        if (dayInIntervals(d, stateIntervals[k])) {
          events[k] += 1;
          break;
        }
      }
    }

    const activeStates = times.filter(t => t > 0).length;
    if (activeStates >= 2) {
      for (let k = 0; k < nStates; k += 1) {
        totalDaysByState[k] += times[k];
        totalEventsByState[k] += events[k];
      }
      caseData.push({ pid, times, events });
      personRows.push(
        hasPre
          ? [pid, times[0], events[0], times[1], events[1], times[2], events[2]]
          : [pid, times[0], events[0], times[1], events[1]],
      );
    }
  }

  if (invalidWindowExposures > 0 && caseData.length === 0) {
    const casesSup = isSuppressedCount(outcomesByPerson.size, minCellCount);
    const invSmall = isSuppressedCount(invalidWindowExposures, minCellCount);
    const totSmall = isSuppressedCount(totalCaseExposures, minCellCount);
    const invDisplay = invSmall ? `<${minCellCount}` : (casesSup || totSmall ? '[suppressed]' : String(invalidWindowExposures));
    const totDisplay = totSmall ? `<${minCellCount}` : (casesSup || invSmall ? '[suppressed]' : String(totalCaseExposures));
    throw new Error(
      `Risk window end (exposure end + ${riskWindowEndOffset}d) is before risk window start (exposure start + ${riskWindowStartOffset}d) for ${invDisplay} of ${totDisplay} case exposure(s), leaving no informative cases. Lower riskWindowStartOffset or raise riskWindowEndOffset.`,
    );
  }

  const fit = fitSccsConditionalPoisson(caseData);

  // Complementary suppression across window event counts so totalEvents - visible cannot solve a small cell
  const eventSup = totalEventsByState.map(e => isSuppressedCount(e, minCellCount));
  if (minCellCount > 0 && eventSup.filter(Boolean).length === 1) {
    let minVal = Infinity;
    let minIdx = -1;
    totalEventsByState.forEach((e, idx) => {
      if (!eventSup[idx] && e > 0 && e < minVal) {
        minVal = e;
        minIdx = idx;
      }
    });
    if (minIdx >= 0) eventSup[minIdx] = true;
  }
  const anyEventSup = eventSup.some(Boolean) || isSuppressedCount(fit.informativeCases, minCellCount);

  const headers = ['risk_window', 'events', 'person_years', 'irr', 'ci_95_lower', 'ci_95_upper', 'p_value'];
  const rows = [];
  const forestItems = [];

  for (let k = 0; k < nStates; k += 1) {
    const py = totalDaysByState[k] / 365.25;
    const evDisplay = eventSup[k] ? '[suppressed]' : String(totalEventsByState[k]);
    const pyDisplay = eventSup[k] ? '—' : Number(py.toFixed(1));
    if (k === 0) {
      rows.push([stateNames[k], evDisplay, pyDisplay, '1.00 (Ref)', '—', '—', '—']);
    } else {
      const b = fit.beta[k - 1];
      const se = fit.se[k - 1];
      const estimable = fit.converged && Number.isFinite(b) && Number.isFinite(se) && se > 0;
      if (anyEventSup || !estimable) {
        const irrLabel = anyEventSup
          ? '—'
          : (totalEventsByState[k] === 0 ? 'Non-estimable (0 events)' : 'Non-estimable');
        rows.push([stateNames[k], evDisplay, pyDisplay, irrLabel, '—', '—', '—']);
      } else {
        const irr = Math.exp(b);
        const lo = Math.exp(b - Z_95 * se);
        const hi = Math.exp(b + Z_95 * se);
        const pVal = normalTwoSidedP(b / se);
        rows.push([
          stateNames[k],
          evDisplay,
          pyDisplay,
          Number(irr.toFixed(3)),
          Number(lo.toFixed(3)),
          Number(hi.toFixed(3)),
          formatPValue(pVal),
        ]);
        forestItems.push({ label: stateNames[k], estimate: irr, lower: lo, upper: hi, summary: k === nStates - 1 });
      }
    }
  }

  const expIdx = nStates - 1;
  const expRow = rows[expIdx];
  const expIrrText = typeof expRow[3] === 'number' ? `${expRow[3]} (${expRow[4]}–${expRow[5]})` : String(expRow[3]);

  const personHeaders = hasPre
    ? ['person_id', 'baseline_days', 'baseline_events', 'pre_exposure_days', 'pre_exposure_events', 'exposed_days', 'exposed_events']
    : ['person_id', 'baseline_days', 'baseline_events', 'exposed_days', 'exposed_events'];

  const exposedSeparated = Array.isArray(fit.separatedArms) && fit.separatedArms.includes(nStates - 1);
  const modelStatus = fit.separated
    ? 'Separated (0 events in arm)'
    : (exposedSeparated
      ? 'Separated (exposed arm has 0 events)'
      : (fit.partiallySeparated
        ? 'Converged (0-event arm omitted)'
        : (fit.converged ? 'Converged (Farrington MLE)' : 'Did not converge')));

  const casesSup = isSuppressedCount(outcomesByPerson.size, minCellCount);
  const invSmall = isSuppressedCount(invalidWindowExposures, minCellCount);
  const totSmall = isSuppressedCount(totalCaseExposures, minCellCount);
  const invWarnDisplay = invSmall ? `<${minCellCount}` : (casesSup ? '[suppressed]' : String(invalidWindowExposures));
  const totWarnDisplay = totSmall ? `<${minCellCount}` : (casesSup ? '[suppressed]' : String(totalCaseExposures));
  const windowWarning = invalidWindowExposures > 0
    ? `Warning: ${invWarnDisplay} of ${totWarnDisplay} case exposure(s) were omitted because the risk window ended before it started (start +${riskWindowStartOffset}d, end +${riskWindowEndOffset}d).`
    : null;

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    personWindowsCsv: toCsv(personHeaders, personRows, { spreadsheetSafe: true }),
    stats: {
      'Total Cases': suppressSmallCell(outcomesByPerson.size, minCellCount),
      'Informative Cases': suppressSmallCell(fit.informativeCases, minCellCount),
      'Exposed IRR (95% CI)': expIrrText,
      'Exposed p-value': String(expRow[6]),
      'Model Status': modelStatus,
      'Event Mode': firstOutcomeOnly ? 'First outcome only' : 'All distinct-day events',
      ...(windowWarning ? { Warning: `${invWarnDisplay} short exposure(s) had inverted risk windows` } : {}),
    },
    details: {
      exposureLabel: expLabel,
      outcomeLabel: outLabel,
      totalCases: suppressSmallCell(outcomesByPerson.size, minCellCount),
      informativeCases: suppressSmallCell(fit.informativeCases, minCellCount),
      converged: fit.converged,
      separated: Boolean(fit.separated),
      riskWindowStartOffset,
      riskWindowEndOffset,
      invalidWindowExposures: invalidWindowExposures > 0 ? invWarnDisplay : '0',
      preExposureDays,
      naivePeriodDays,
      priorOrNaiveExcluded: suppressSmallCell(priorOrNaiveExcluded, minCellCount),
      firstOutcomeOnly,
      minCellCount,
      warnings: windowWarning ? [windowWarning] : [],
    },
    warnings: windowWarning ? [windowWarning] : [],
    plot: forestItems.length
      ? {
          kind: 'forest',
          title: `SCCS Incidence Rate Ratio: ${expLabel} → ${outLabel}`,
          xLabel: 'Incidence Rate Ratio (log scale, dashed line = 1.0)',
          items: forestItems,
        }
      : null,
    note: `${windowWarning ? `${windowWarning} ` : ''}Fitted Farrington conditional Poisson SCCS across ${suppressSmallCell(fit.informativeCases, minCellCount)} informative exposed cases (${suppressSmallCell(outcomesByPerson.size, minCellCount)} qualifying cases; ${suppressSmallCell(priorOrNaiveExcluded, minCellCount)} excluded for prior/naive-period outcome) for ${expLabel} → ${outLabel}. Small-cell suppression applies to the aggregate IRR report only; the optional case-windows CSV is patient-level.`,
  };
}
