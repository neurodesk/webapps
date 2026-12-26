import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { buildCohortTable1 } from './table1.js';

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

function logit(p) {
  const clamped = Math.min(1 - 1e-7, Math.max(1e-7, p));
  return Math.log(clamped / (1 - clamped));
}

/**
 * Solve linear system A x = b via Gaussian elimination with partial pivoting.
 */
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let pivotAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const v = Math.abs(M[r][col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < n; r += 1) {
      const factor = M[r][col] / diag;
      if (factor === 0) continue;
      for (let c = col; c <= n; c += 1) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    let sum = M[i][n];
    for (let j = i + 1; j < n; j += 1) sum -= M[i][j] * x[j];
    x[i] = sum / M[i][i];
  }
  return x;
}

/**
 * L2-regularized (ridge) logistic regression via damped Newton-Raphson (IRLS).
 * Intercept (column 0) is unpenalized; standardized predictors receive penalty `lambda`.
 */
export function fitRidgeLogistic(X, y, { lambda = 1.0, maxIter = 30, tol = 1e-6 } = {}) {
  const n = X.length;
  const p = X[0].length;
  const beta = new Float64Array(p);
  const yBar = Math.min(1 - 1e-4, Math.max(1e-4, y.reduce((s, v) => s + v, 0) / n));
  beta[0] = logit(yBar);

  const penLogLik = b => {
    let ll = 0;
    for (let i = 0; i < n; i += 1) {
      let eta = 0;
      const row = X[i];
      for (let j = 0; j < p; j += 1) eta += row[j] * b[j];
      const maxEta = eta > 0 ? eta : 0;
      ll += y[i] * eta - (maxEta + Math.log(Math.exp(-maxEta) + Math.exp(eta - maxEta)));
    }
    let pen = 0;
    for (let j = 1; j < p; j += 1) pen += b[j] * b[j];
    return ll - 0.5 * lambda * pen;
  };

  let curObj = penLogLik(beta);
  let converged = false;

  for (let iter = 0; iter < maxIter; iter += 1) {
    const g = new Float64Array(p);
    const H = Array.from({ length: p }, () => new Float64Array(p));
    for (let i = 0; i < n; i += 1) {
      const row = X[i];
      let eta = 0;
      for (let j = 0; j < p; j += 1) eta += row[j] * beta[j];
      const pr = sigmoid(eta);
      const w = Math.max(1e-8, pr * (1 - pr));
      const diff = y[i] - pr;
      for (let j = 0; j < p; j += 1) {
        g[j] += row[j] * diff;
        const wrj = w * row[j];
        for (let k = j; k < p; k += 1) {
          H[j][k] += wrj * row[k];
        }
      }
    }
    for (let j = 0; j < p; j += 1) {
      for (let k = 0; k < j; k += 1) H[j][k] = H[k][j];
      if (j > 0) {
        g[j] -= lambda * beta[j];
        H[j][j] += lambda;
      } else {
        H[0][0] += 1e-8;
      }
    }

    let maxGrad = 0;
    for (let j = 0; j < p; j += 1) maxGrad = Math.max(maxGrad, Math.abs(g[j]));
    if (maxGrad < tol) {
      converged = true;
      break;
    }

    const step = solveLinear(H, g);
    if (!step) break;

    let maxStep = 0;
    for (let j = 0; j < p; j += 1) maxStep = Math.max(maxStep, Math.abs(step[j]));

    // Backtracking line search to guarantee monotone penalized log-likelihood ascent
    let alpha = 1.0;
    const candidate = new Float64Array(p);
    let nextObj = curObj;
    let accepted = false;
    while (alpha >= 1e-4) {
      for (let j = 0; j < p; j += 1) candidate[j] = beta[j] + alpha * step[j];
      nextObj = penLogLik(candidate);
      if (nextObj >= curObj - 1e-9) {
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
    for (let j = 0; j < p; j += 1) beta[j] = candidate[j];
    curObj = nextObj;
    if (maxStep < tol) {
      converged = true;
      break;
    }
  }

  const scores = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let eta = 0;
    const row = X[i];
    for (let j = 0; j < p; j += 1) eta += row[j] * beta[j];
    scores[i] = sigmoid(eta);
  }
  return { beta, scores, converged };
}

/**
 * Exact ROC AUC (c-statistic) via Mann-Whitney U rank-sum with midranks for ties.
 */
export function computeAuc(y, scores) {
  const pairs = [];
  let nPos = 0;
  let nNeg = 0;
  for (let i = 0; i < y.length; i += 1) {
    if (y[i] === 1) nPos += 1;
    else nNeg += 1;
    pairs.push({ s: scores[i], y: y[i] });
  }
  if (!nPos || !nNeg) return null;
  pairs.sort((a, b) => a.s - b.s);
  let rankSumPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].s === pairs[i].s) j += 1;
    const avgRank = (i + j + 2) / 2;
    for (let k = i; k <= j; k += 1) {
      if (pairs[k].y === 1) rankSumPos += avgRank;
    }
    i = j + 1;
  }
  const u = rankSumPos - (nPos * (nPos + 1)) / 2;
  return Number((u / (nPos * nNeg)).toFixed(4));
}

function weightedMeanVar(vals, weights) {
  let wSum = 0;
  let w2Sum = 0;
  let wxSum = 0;
  for (let i = 0; i < vals.length; i += 1) {
    const w = weights[i];
    if (w <= 0 || !Number.isFinite(vals[i])) continue;
    wSum += w;
    w2Sum += w * w;
    wxSum += w * vals[i];
  }
  if (wSum <= 0) return { mean: 0, variance: 0, ess: 0, wSum: 0 };
  const mean = wxSum / wSum;
  const ess = (wSum * wSum) / Math.max(1e-12, w2Sum);
  let num = 0;
  for (let i = 0; i < vals.length; i += 1) {
    const w = weights[i];
    if (w <= 0 || !Number.isFinite(vals[i])) continue;
    num += w * (vals[i] - mean) ** 2;
  }
  const denom = wSum - w2Sum / wSum;
  const variance = denom > 1e-9 ? num / denom : 0;
  return { mean, variance, ess, wSum };
}

/**
 * Weighted Austin (2009) Standardized Mean Difference for continuous or binary covariates.
 */
export function weightedSmd(tVals, tW, cVals, cW, isBinary = false) {
  const t = weightedMeanVar(tVals, tW);
  const c = weightedMeanVar(cVals, cW);
  if (t.wSum <= 0 || c.wSum <= 0) return null;
  const denom = isBinary
    ? Math.sqrt((t.mean * (1 - t.mean) + c.mean * (1 - c.mean)) / 2)
    : Math.sqrt((t.variance + c.variance) / 2);
  if (denom === 0) {
    const diff = t.mean - c.mean;
    return diff === 0 ? 0 : (diff > 0 ? Infinity : -Infinity);
  }
  return (t.mean - c.mean) / denom;
}

/**
 * Deterministic Fisher-Yates shuffle (Mulberry32) so caliper matching order never systematically
 * depletes one tail of the propensity-score distribution when arms differ in size.
 */
function deterministicShuffle(items, seed) {
  const arr = items.slice();
  let state = (seed >>> 0) || 1;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const rand = ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    const j = Math.floor(rand * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Nearest-neighbor 1:k caliper matching on logit(PS) without replacement (Austin 2011).
 * When controls are scarcer than targets, anchors on the smaller comparator arm in round-robin
 * passes (analogous to CohortMethod allowReverseMatch) so both 1:1 and 1:k matching achieve
 * minimal PS distance across the full common support without depleting one PS tail.
 */
function greedyCaliperMatch(y, logitPs, { ratio = 1, caliperSd = 0.2 } = {}) {
  const n = logitPs.length;
  const mean = logitPs.reduce((s, v) => s + v, 0) / Math.max(1, n);
  const sd = Math.sqrt(logitPs.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, n - 1));
  const caliper = caliperSd * (sd > 0 ? sd : 1);

  const targets = [];
  const controls = [];
  for (let i = 0; i < n; i += 1) {
    if (y[i] === 1) targets.push({ idx: i, lp: logitPs[i], used: false });
    else controls.push({ idx: i, lp: logitPs[i], used: false });
  }

  const seed = ((n * 2654435761) ^ (targets.length * 40503) ^ (controls.length * 12289)) >>> 0;
  const weights = new Float64Array(n);
  const stratum = new Int32Array(n);
  let matchedTargets = 0;
  let matchedControls = 0;
  let pairId = 1;

  const reverseMatched = controls.length < targets.length;
  const anchors = deterministicShuffle(reverseMatched ? controls : targets, seed);
  const pool = reverseMatched ? targets : controls;
  const chosenByAnchor = anchors.map(() => []);

  // Round-robin passes so every anchor gets its closest 1st match before any anchor claims 2nd..kth
  for (let pass = 0; pass < ratio; pass += 1) {
    for (let ai = 0; ai < anchors.length; ai += 1) {
      const a = anchors[ai];
      if (pass > 0 && chosenByAnchor[ai].length < pass) continue;
      let bestIdx = -1;
      let bestDist = caliper + 1e-12;
      for (let j = 0; j < pool.length; j += 1) {
        if (pool[j].used) continue;
        const dist = Math.abs(pool[j].lp - a.lp);
        if (dist <= caliper && dist < bestDist) {
          bestDist = dist;
          bestIdx = j;
        }
      }
      if (bestIdx < 0) continue;
      pool[bestIdx].used = true;
      chosenByAnchor[ai].push(pool[bestIdx].idx);
    }
  }

  for (let ai = 0; ai < anchors.length; ai += 1) {
    const chosen = chosenByAnchor[ai];
    if (!chosen.length) continue;
    const a = anchors[ai];
    if (reverseMatched) {
      matchedControls += 1;
      matchedTargets += chosen.length;
    } else {
      matchedTargets += 1;
      matchedControls += chosen.length;
    }
    weights[a.idx] = 1;
    stratum[a.idx] = pairId;
    const matchedW = 1 / chosen.length;
    for (const mIdx of chosen) {
      weights[mIdx] = matchedW;
      stratum[mIdx] = pairId;
    }
    pairId += 1;
  }
  return { weights, stratum, caliper, matchedTargets, matchedControls, reverseMatched };
}

/**
 * Propensity & Balance (CohortMethod-Lite): fits L2-regularized logistic propensity score model,
 * evaluates Walker (2013) preference-score equipoise, applies 1:k caliper matching or stabilized
 * ATE/ATT IPTW, and reports before/after Austin (2009) SMDs & handoff-ready weighted patient CSV.
 */
export function runPropensityBalance(bundle, params = {}) {
  const { tables } = bundle;
  const method = String(params.method ?? 'match_1_to_1');
  const caliperSd = Math.max(0.01, Math.min(2.0, Number(params.caliperSd ?? 0.2)));
  const trimPct = Math.max(0, Math.min(10, Number(params.trimPct ?? 1)));
  const regularization = Math.max(0.01, Math.min(100, Number(params.regularization ?? 1.0)));
  const topCovariates = Math.max(0, Math.min(15, Number(params.topCovariates ?? 8)));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));

  // Extract baseline cohort & typed patient-level records directly from Table 1 engine
  const base = buildCohortTable1(bundle, {
    cohortDomain: params.cohortDomain ?? 'drug_era',
    targetConceptIds: params.targetConceptIds ?? '',
    comparatorConceptIds: params.comparatorConceptIds ?? '',
    outcomeConceptIds: params.outcomeConceptIds ?? '',
    lookbackDays: params.lookbackDays ?? 365,
    priorObsDays: params.priorObsDays ?? 0,
    followUpDays: params.followUpDays ?? 365,
    excludePriorOutcome: Boolean(params.excludePriorOutcome),
    includeDescendants: params.includeDescendants !== false,
    includeRecords: true,
    minCellCount: 0,
  });

  const subjects = (base.records ?? []).map(rec => ({
    pid: String(rec.pid),
    arm: rec.arm,
    treatment: Number(rec.treatment),
    indexDate: rec.indexDate,
    indexMs: rec.indexMs,
    age: rec.age === null ? NaN : Number(rec.age),
    sex: rec.sex,
    female: rec.female === null ? 0.5 : Number(rec.female),
    priorObsDays: Number(rec.priorObs) || 0,
    baselineConditions: Number(rec.baselineConditions) || 0,
    baselineDrugs: Number(rec.baselineDrugs) || 0,
    baselineVisits: Number(rec.baselineVisits) || 0,
    baselineMeasurements: Number(rec.baselineMeasurements) || 0,
    charlson: Number(rec.charlson) || 0,
    followupDays: Number(rec.followupDays) || 0,
    outcomeEvent: Number(rec.outcomeEvent) || 0,
    diedInFollowup: Number(rec.diedInFollowup) || 0,
    censorReason: rec.censorReason ?? '',
  }));

  const targetCount = subjects.filter(s => s.treatment === 1).length;
  const compCount = subjects.filter(s => s.treatment === 0).length;
  if (!targetCount || !compCount) {
    throw new Error('Propensity score balancing requires both Target and Comparator cohorts with at least 1 subject each.');
  }

  // Impute rare missing age with cohort mean for PS model
  const validAges = subjects.map(s => s.age).filter(Number.isFinite);
  const meanAge = validAges.length ? validAges.reduce((a, b) => a + b, 0) / validAges.length : 50;
  for (const s of subjects) {
    if (!Number.isFinite(s.age)) s.age = meanAge;
  }

  // Optionally mine top-K prevalent baseline binary condition covariates in [-lookbackDays, 0]
  const lookbackDays = Math.max(0, Number(params.lookbackDays ?? 365));
  const subjectByPid = new Map(subjects.map((s, idx) => [s.pid, idx]));
  const extraCovs = [];
  if (topCovariates > 0 && tables.condition_occurrence) {
    const cond = tableAccessor(tables.condition_occurrence);
    const concepts = buildConceptLookup(tables);
    const cp = cond.index('person_id');
    const cc = cond.index('condition_concept_id');
    const cs = cond.index('condition_start_date');
    const personsByCid = new Map();
    for (const r of cond.rows) {
      if (r[cp] === null) continue;
      const idx = subjectByPid.get(String(r[cp]));
      if (idx === undefined) continue;
      const cid = Number(r[cc]);
      const ms = parseIsoDate(r[cs]);
      if (!Number.isFinite(cid) || cid === 0 || ms === null) continue;
      const delta = daysBetween(subjects[idx].indexMs, ms);
      if (delta < -lookbackDays || delta > 0) continue;
      let set = personsByCid.get(cid);
      if (!set) {
        set = new Set();
        personsByCid.set(cid, set);
      }
      set.add(idx);
    }
    const nTotal = subjects.length;
    const eligible = [...personsByCid.entries()]
      .filter(([, set]) => set.size >= Math.max(2, Math.floor(0.02 * nTotal)) && set.size <= Math.ceil(0.98 * nTotal))
      .sort((a, b) => b[1].size - a[1].size)
      .slice(0, topCovariates);
    for (const [cid, set] of eligible) {
      const vals = new Float64Array(nTotal);
      for (const idx of set) vals[idx] = 1;
      extraCovs.push({
        label: concepts.get(String(cid))?.concept_name ?? `Condition ${cid}`,
        isBinary: true,
        vals,
      });
    }
  }

  const covariates = [
    { label: 'Age at index (years)', isBinary: false, vals: subjects.map(s => s.age) },
    { label: 'Female sex', isBinary: true, vals: subjects.map(s => s.female) },
    { label: 'Prior observation (days)', isBinary: false, vals: subjects.map(s => s.priorObsDays) },
    { label: 'Charlson Comorbidity Index', isBinary: false, vals: subjects.map(s => s.charlson) },
    { label: 'Baseline condition records', isBinary: false, vals: subjects.map(s => s.baselineConditions) },
    { label: 'Baseline drug exposures', isBinary: false, vals: subjects.map(s => s.baselineDrugs) },
    { label: 'Baseline visits', isBinary: false, vals: subjects.map(s => s.baselineVisits) },
    ...extraCovs,
  ];

  // Standardize design matrix X = [1, z_1, ..., z_p]
  const n = subjects.length;
  const activeCovs = covariates.filter(cov => {
    const vals = cov.vals;
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
    cov.mean = mean;
    cov.sd = sd;
    return sd > 1e-9;
  });

  const X = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(1 + activeCovs.length);
    row[0] = 1;
    for (let j = 0; j < activeCovs.length; j += 1) {
      row[j + 1] = (activeCovs[j].vals[i] - activeCovs[j].mean) / activeCovs[j].sd;
    }
    return row;
  });
  const y = subjects.map(s => s.treatment);

  const { scores: ps, converged } = fitRidgeLogistic(X, y, { lambda: regularization });
  const auc = computeAuc(y, ps);

  // Walker (2013) preference score & clinical equipoise [0.3, 0.7]
  const prevalence = targetCount / n;
  const logitPrev = logit(prevalence);
  const logitPs = new Float64Array(n);
  const prefScores = new Float64Array(n);
  let equipoiseCount = 0;
  for (let i = 0; i < n; i += 1) {
    logitPs[i] = logit(ps[i]);
    prefScores[i] = sigmoid(logitPs[i] - logitPrev);
    if (prefScores[i] >= 0.3 && prefScores[i] <= 0.7) equipoiseCount += 1;
  }
  const equipoisePct = Number(((equipoiseCount / n) * 100).toFixed(1));

  // Compute adjustment weights
  let weights = new Float64Array(n);
  let matchStratum = new Int32Array(n);
  let caliperUsed = null;
  let reverseMatched = false;
  let methodLabel = '';

  if (method === 'match_1_to_1' || method === 'match_1_to_k') {
    const ratio = method === 'match_1_to_k' ? Math.max(2, Math.min(5, Number(params.matchRatio ?? 2))) : 1;
    const res = greedyCaliperMatch(y, logitPs, { ratio, caliperSd });
    weights = res.weights;
    matchStratum = res.stratum;
    caliperUsed = Number(res.caliper.toFixed(4));
    reverseMatched = Boolean(res.reverseMatched);
    methodLabel = reverseMatched
      ? (ratio > 1 ? `Reverse ${ratio}:1 Caliper Match (ATC)` : '1:1 Caliper Match (ATC)')
      : `1:${ratio} Caliper Match`;
  } else if (method === 'iptw_att') {
    methodLabel = 'IPTW (ATT)';
    for (let i = 0; i < n; i += 1) {
      weights[i] = y[i] === 1 ? 1.0 : ps[i] / Math.max(1e-4, 1 - ps[i]);
    }
  } else {
    methodLabel = 'Stabilized IPTW (ATE)';
    for (let i = 0; i < n; i += 1) {
      weights[i] = y[i] === 1 ? prevalence / Math.max(1e-4, ps[i]) : (1 - prevalence) / Math.max(1e-4, 1 - ps[i]);
    }
  }

  // Optional upper-tail weight capping (truncation at the (100 - trimPct)-th percentile).
  // Under ATT, only comparator weights are capped and percentiles are computed on comparators alone
  // (never pooling fixed treated weights of 1 or inflating small lower-tail weights).
  if ((method === 'iptw_ate' || method === 'iptw_att') && trimPct > 0) {
    const eligibleWeights = [];
    for (let i = 0; i < n; i += 1) {
      if (method === 'iptw_att' && y[i] === 1) continue;
      eligibleWeights.push(weights[i]);
    }
    if (eligibleWeights.length > 1) {
      eligibleWeights.sort((a, b) => a - b);
      const hiIdx = Math.min(
        eligibleWeights.length - 1,
        Math.floor(((100 - trimPct) / 100) * (eligibleWeights.length - 1)),
      );
      const hiW = eligibleWeights[hiIdx];
      for (let i = 0; i < n; i += 1) {
        if (method === 'iptw_att' && y[i] === 1) continue;
        if (weights[i] > hiW) weights[i] = hiW;
      }
    }
  }

  // Evaluate before/after balance and Kish ESS
  const tIdxList = [];
  const cIdxList = [];
  for (let i = 0; i < n; i += 1) {
    if (y[i] === 1) tIdxList.push(i);
    else cIdxList.push(i);
  }
  const onesT = tIdxList.map(() => 1);
  const onesC = cIdxList.map(() => 1);
  const wT = tIdxList.map(i => weights[i]);
  const wC = cIdxList.map(i => weights[i]);

  const retainedT = wT.filter(w => w > 0).length;
  const retainedC = wC.filter(w => w > 0).length;
  const essT = weightedMeanVar(onesT, wT).ess;
  const essC = weightedMeanVar(onesC, wC).ess;
  const armsSuppressed = isSuppressedCount(targetCount, minCellCount)
    || isSuppressedCount(compCount, minCellCount)
    || isSuppressedCount(retainedT, minCellCount)
    || isSuppressedCount(retainedC, minCellCount);

  const fmtSmd = v => (v === null ? '—' : (Number.isFinite(v) ? v.toFixed(3) : (v > 0 ? '∞' : '-∞')));
  const balanceHeaders = ['Covariate', 'Before SMD', 'After SMD', 'Before |SMD| > 0.1', 'After |SMD| > 0.1'];
  const balanceRows = [];
  const loveItems = [];
  let maxBefore = null;
  let maxAfter = null;
  let imbalancedBefore = 0;
  let imbalancedAfter = 0;

  for (const cov of covariates) {
    const tVals = tIdxList.map(i => cov.vals[i]);
    const cVals = cIdxList.map(i => cov.vals[i]);
    const bSmd = weightedSmd(tVals, onesT, cVals, onesC, cov.isBinary);
    const aSmd = weightedSmd(tVals, wT, cVals, wC, cov.isBinary);
    if (bSmd !== null) {
      const absB = Math.abs(bSmd);
      if (maxBefore === null || absB > maxBefore) maxBefore = absB;
      if (absB > 0.1) imbalancedBefore += 1;
    }
    if (aSmd !== null) {
      const absA = Math.abs(aSmd);
      if (maxAfter === null || absA > maxAfter) maxAfter = absA;
      if (absA > 0.1) imbalancedAfter += 1;
    }
    if (!armsSuppressed && bSmd !== null && aSmd !== null) {
      loveItems.push({ label: cov.label, smd: bSmd, afterSmd: aSmd });
    }
    balanceRows.push([
      cov.label,
      armsSuppressed ? '—' : fmtSmd(bSmd),
      armsSuppressed ? '—' : fmtSmd(aSmd),
      armsSuppressed || bSmd === null ? '—' : (Math.abs(bSmd) > 0.1 ? 'Yes' : 'No'),
      armsSuppressed || aSmd === null ? '—' : (Math.abs(aSmd) > 0.1 ? 'Yes' : 'No'),
    ]);
  }

  const isMatching = method === 'match_1_to_1' || method === 'match_1_to_k';
  const noMatchedPairs = isMatching && (retainedT === 0 || retainedC === 0);
  const hasAfterBalance = maxAfter !== null;
  const balanceWarning = noMatchedPairs
    ? `Warning: No matched pairs were found within the ${caliperSd} SD caliper (0 target / 0 comparator retained); post-matching balance is unavailable (—). Widen the caliper, increase regularization, or use IPTW.`
    : (!hasAfterBalance
      ? 'Warning: Post-adjustment covariate balance could not be computed for any covariate (—).'
      : null);

  // Build weighted/matched patient CSV ready for Survival Analysis / Logistic Regression
  const outHeaders = [
    'subject_id',
    'arm',
    'treatment',
    'index_date',
    'propensity_score',
    'preference_score',
    'weight',
    'match_stratum',
    'age',
    'sex',
    'female',
    'charlson_index',
    'followup_days',
    'outcome_event',
    'died_in_followup',
    'censor_reason',
  ];
  const outRows = [];
  for (let i = 0; i < n; i += 1) {
    if (weights[i] <= 0) continue;
    const s = subjects[i];
    outRows.push([
      s.pid,
      s.arm,
      s.treatment,
      s.indexDate,
      Number(ps[i].toFixed(5)),
      Number(prefScores[i].toFixed(5)),
      Number(weights[i].toFixed(5)),
      matchStratum[i],
      Number(s.age.toFixed(1)),
      s.sex,
      s.female,
      s.charlson,
      s.followupDays,
      s.outcomeEvent,
      s.diedInFollowup,
      s.censorReason,
    ]);
  }

  return {
    headers: outHeaders,
    rows: outRows.slice(0, 500),
    count: outRows.length,
    csv: toCsv(outHeaders, outRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(outHeaders, outRows, { spreadsheetSafe: false }),
    balanceCsv: toCsv(balanceHeaders, balanceRows, { spreadsheetSafe: true }),
    stats: {
      'Method': methodLabel,
      'PS AUC (c-stat)': armsSuppressed || auc === null ? '—' : auc,
      'Equipoise (0.3–0.7)': armsSuppressed ? '—' : `${equipoisePct}%`,
      'Retained (T / C)': `${suppressSmallCell(retainedT, minCellCount)} / ${suppressSmallCell(retainedC, minCellCount)}`,
      'Effective N (T / C)': armsSuppressed ? '—' : `${Math.round(essT)} / ${Math.round(essC)}`,
      'Max |SMD| (Pre → Post)': armsSuppressed ? '—' : `${fmtSmd(maxBefore)} → ${fmtSmd(maxAfter)}`,
      ...(balanceWarning ? { Warning: noMatchedPairs ? 'No matched pairs found (balance unavailable)' : 'Post-adjustment balance unavailable' } : {}),
    },
    details: {
      method,
      methodLabel,
      converged,
      auc: armsSuppressed ? null : auc,
      equipoisePct: armsSuppressed ? null : equipoisePct,
      caliperUsed,
      reverseMatched,
      retainedTarget: suppressSmallCell(retainedT, minCellCount),
      retainedComparator: suppressSmallCell(retainedC, minCellCount),
      essTarget: armsSuppressed ? null : Number(essT.toFixed(1)),
      essComparator: armsSuppressed ? null : Number(essC.toFixed(1)),
      imbalancedBefore: armsSuppressed || maxBefore === null ? null : imbalancedBefore,
      imbalancedAfter: armsSuppressed || !hasAfterBalance ? null : imbalancedAfter,
      minCellCount,
      warnings: balanceWarning ? [balanceWarning] : [],
      table: { headers: balanceHeaders, rows: balanceRows, count: balanceRows.length },
    },
    warnings: balanceWarning ? [balanceWarning] : [],
    plot: loveItems.length
      ? {
          kind: 'love',
          title: `Covariate balance before vs after ${methodLabel}`,
          afterLabel: methodLabel,
          items: loveItems,
        }
      : null,
    note: `${balanceWarning ? `${balanceWarning} ` : ''}Fitted L2 logistic PS model across ${activeCovs.length} covariates (${converged ? 'converged' : 'max iterations reached'}; AUC ${armsSuppressed ? '—' : auc}, equipoise ${armsSuppressed ? '—' : `${equipoisePct}%`}).${reverseMatched ? ` Because the comparator arm is smaller than the target arm, ${methodLabel} anchored on the smaller comparator arm (CohortMethod allowReverseMatch style; common-support ATC estimand).` : ''} Send the adjusted CSV to Survival Analysis or Logistic Regression via Open in another webapp.`,
  };
}
