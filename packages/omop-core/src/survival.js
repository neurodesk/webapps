import { buildCohortTable1 } from './table1.js';
import { normalTwoSidedP } from './sccs.js';
import {
  formatPValue,
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const Z_95 = 1.959963984540054;

function chiSquare1DfP(stat) {
  if (!Number.isFinite(stat) || stat <= 0) return 1;
  return normalTwoSidedP(Math.sqrt(stat));
}

function invertMatrix(A) {
  const n = A.length;
  const aug = A.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let best = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(aug[r][col]) > best) {
        best = Math.abs(aug[r][col]);
        pivotRow = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivotRow !== col) [aug[col], aug[pivotRow]] = [aug[pivotRow], aug[col]];
    const div = aug[col][col];
    for (let j = 0; j < 2 * n; j += 1) aug[col][j] /= div;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = aug[r][col];
      for (let j = 0; j < 2 * n; j += 1) aug[r][j] -= factor * aug[col][j];
    }
  }
  return aug.map(row => row.slice(n));
}

/**
 * Aalen-Johansen Cumulative Incidence Function (CIF) for a single arm with event status:
 * 0 = censored, 1 = primary outcome, 2 = competing event (death).
 * Also computes cause-specific Kaplan-Meier survival S_1(t) (treating competing death as censored)
 * and Greenwood-variance Restricted Mean Survival Time (RMST) up to horizon tau.
 */
export function computeAalenJohansen(records, horizonDays) {
  const n = records.length;
  if (!n) return { points: [], cifAtHorizon: 0, competingCifAtHorizon: 0, kmSurvivalAtHorizon: 1, rmst: 0, rmstVar: 0 };

  const sorted = [...records].sort((a, b) => a.time - b.time);
  const byTime = new Map();
  for (const r of sorted) {
    const t = Math.max(0, Math.min(horizonDays, r.time));
    let bucket = byTime.get(t);
    if (!bucket) {
      bucket = { e1: 0, e2: 0, cens: 0 };
      byTime.set(t, bucket);
    }
    if (r.status === 1) bucket.e1 += 1;
    else if (r.status === 2) bucket.e2 += 1;
    else bucket.cens += 1;
  }

  const times = [...byTime.keys()].sort((a, b) => a - b);
  let atRisk = n;
  let survAll = 1.0; // S(t-) for any event (1 or 2)
  let surv1 = 1.0;   // Cause-specific KM for primary outcome only
  let cif1 = 0.0;
  let cif2 = 0.0;
  let cumE1 = 0;
  let cumE2 = 0;
  const points = [{ t: 0, cif1: 0, cif2: 0, km1: 1, atRisk: n, cumE1: 0, cumE2: 0 }];
  const kmSteps = []; // { t, d, n, sAfter }

  let atRiskAtHorizon = null;
  for (const t of times) {
    const { e1, e2, cens } = byTime.get(t);
    if (t === horizonDays) atRiskAtHorizon = atRisk;
    if (atRisk > 0 && (e1 > 0 || e2 > 0)) {
      const sPrev = survAll;
      cif1 += sPrev * (e1 / atRisk);
      cif2 += sPrev * (e2 / atRisk);
      cumE1 += e1;
      cumE2 += e2;
      survAll *= 1 - (e1 + e2) / atRisk;
      if (e1 > 0) {
        surv1 *= 1 - e1 / atRisk;
        kmSteps.push({ t, d: e1, n: atRisk, sAfter: surv1 });
      }
      points.push({ t, cif1, cif2, km1: surv1, atRisk, cumE1, cumE2 });
    }
    atRisk -= e1 + e2 + cens;
  }
  if (points[points.length - 1].t < horizonDays) {
    const endAtRisk = atRiskAtHorizon !== null ? atRiskAtHorizon : atRisk;
    points.push({ t: horizonDays, cif1, cif2, km1: surv1, atRisk: Math.max(0, endAtRisk), cumE1, cumE2 });
  }

  // Exact step-function cause-specific RMST = integral_0^tau S_1(t) dt and Greenwood variance:
  // Var(RMST) = sum_{t_i <= tau} (A_i)^2 * d_i / (n_i * (n_i - d_i)), where A_i = integral_{t_i}^tau S_1(u) du.
  let rmst = 0;
  let prevT = 0;
  let prevS = 1.0;
  const areaAfter = new Array(kmSteps.length).fill(0);
  for (const step of kmSteps) {
    rmst += prevS * (step.t - prevT);
    prevT = step.t;
    prevS = step.sAfter;
  }
  rmst += prevS * (horizonDays - prevT);

  let cumBefore = 0;
  prevT = 0;
  prevS = 1.0;
  let rmstVar = 0;
  for (let i = 0; i < kmSteps.length; i += 1) {
    const step = kmSteps[i];
    cumBefore += prevS * (step.t - prevT);
    areaAfter[i] = Math.max(0, rmst - cumBefore);
    if (step.n > step.d && step.n > 0) {
      rmstVar += (areaAfter[i] ** 2) * (step.d / (step.n * (step.n - step.d)));
    }
    prevT = step.t;
    prevS = step.sAfter;
  }

  return {
    points,
    cifAtHorizon: cif1,
    competingCifAtHorizon: cif2,
    kmSurvivalAtHorizon: surv1,
    rmst,
    rmstVar,
  };
}

/**
 * Build a coarsened step curve where every intermediate jump represents >= minCellCount events
 * AND leaves either 0 or >= minCellCount events remaining to the horizon.
 * Both the plotted step series AND the landmark CIF table sample this exact shared schedule so
 * cross-output subtraction between plot points and landmarks cannot recover small event counts.
 */
function buildCoarsenedStepSchedule(points, field, includeAtRisk, minCellCount, armN = null) {
  if (!points.length) return [];
  const cumField = field === 'cif2' ? 'cumE2' : 'cumE1';
  const totalCum = points[points.length - 1]?.[cumField] ?? 0;
  const out = [];
  let prevVal = null;
  let lastEmittedCum = 0;
  let prevPublishedRisk = armN;
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i];
    const val = pt[field];
    const cum = pt[cumField] ?? 0;
    const isEndpoint = i === 0 || i === points.length - 1;
    let shouldEmit = isEndpoint;
    if (!shouldEmit && val !== prevVal) {
      if (minCellCount > 0) {
        const delta = cum - lastEmittedCum;
        const remaining = totalCum - cum;
        shouldEmit = delta >= minCellCount && (remaining === 0 || remaining >= minCellCount);
      } else {
        shouldEmit = true;
      }
    }
    if (shouldEmit) {
      const entry = { t: pt.t, y: val, cum };
      if (includeAtRisk) {
        const dropFromStart = armN !== null ? Math.max(0, armN - pt.atRisk) : 0;
        const dropFromPrev = prevPublishedRisk !== null ? Math.max(0, prevPublishedRisk - pt.atRisk) : 0;
        const hideRisk = isSuppressedCount(pt.atRisk, minCellCount)
          || isSuppressedCount(dropFromStart, minCellCount)
          || isSuppressedCount(dropFromPrev, minCellCount);
        entry.atRisk = hideRisk ? '[suppressed]' : String(pt.atRisk);
        if (!hideRisk) prevPublishedRisk = pt.atRisk;
      }
      out.push(entry);
      prevVal = val;
      lastEmittedCum = cum;
    }
  }
  return out;
}

function toPlotPoints(schedule) {
  return schedule.map(({ t, y, atRisk }) => (atRisk !== undefined ? { t, y, atRisk } : { t, y }));
}

/**
 * Mantel-Haenszel two-sample Log-Rank test comparing arm === 1 vs arm === 0 for event status === targetStatus.
 */
export function computeLogRankTest(records, targetStatus = 1) {
  const byTime = new Map();
  for (const r of records) {
    let b = byTime.get(r.time);
    if (!b) {
      b = { d1: 0, d0: 0, c1: 0, c0: 0 };
      byTime.set(r.time, b);
    }
    const isEv = r.status === targetStatus;
    if (r.arm === 1) {
      if (isEv) b.d1 += 1;
      else b.c1 += 1;
    } else if (isEv) {
      b.d0 += 1;
    } else {
      b.c0 += 1;
    }
  }
  let n1 = records.filter(r => r.arm === 1).length;
  let n0 = records.length - n1;
  let obs1 = 0;
  let exp1 = 0;
  let varSum = 0;
  for (const t of [...byTime.keys()].sort((a, b) => a - b)) {
    const { d1, d0, c1, c0 } = byTime.get(t);
    const n = n1 + n0;
    const d = d1 + d0;
    if (d > 0 && n > 1) {
      const e1 = (n1 * d) / n;
      obs1 += d1;
      exp1 += e1;
      varSum += (n1 * n0 * d * (n - d)) / (n * n * (n - 1));
    }
    n1 -= d1 + c1;
    n0 -= d0 + c0;
  }
  if (varSum <= 0) return { chi2: 0, p: 1, z: 0 };
  const z = (obs1 - exp1) / Math.sqrt(varSum);
  const chi2 = z * z;
  return { chi2, z, p: chiSquare1DfP(chi2) };
}

/**
 * Cox Proportional Hazards model via Breslow partial-likelihood Newton-Raphson with weak L2 ridge guard.
 * Computes Harrell's concordance C-index and the exact multivariate Grambsch-Therneau (1994) scaled
 * Schoenfeld residual proportional-hazards test (rank transform with midranks for ties) on column 0.
 */
export function fitCoxPh(records, X, targetStatus = 1, { ridge = 1e-4, maxIter = 35, tol = 1e-7 } = {}) {
  const n = records.length;
  const p = X[0]?.length ?? 0;
  if (!n || !p) return null;

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => records[b].time - records[a].time);
  const beta = new Float64Array(p);
  let converged = false;

  const groups = [];
  for (let idx = 0; idx < n;) {
    const t = records[order[idx]].time;
    const members = [];
    while (idx < n && records[order[idx]].time === t) {
      members.push(order[idx]);
      idx += 1;
    }
    groups.push({ time: t, members });
  }

  const evalDerivs = bVec => {
    let logLik = 0;
    const grad = new Float64Array(p);
    const info = Array.from({ length: p }, () => new Float64Array(p));
    let s0 = 0;
    const s1 = new Float64Array(p);
    const s2 = Array.from({ length: p }, () => new Float64Array(p));

    for (const g of groups) {
      let dCount = 0;
      const sumXEv = new Float64Array(p);
      for (const i of g.members) {
        let eta = 0;
        const xi = X[i];
        for (let j = 0; j < p; j += 1) eta += xi[j] * bVec[j];
        const w = Math.exp(Math.max(-20, Math.min(20, eta)));
        s0 += w;
        for (let j = 0; j < p; j += 1) {
          const wxj = w * xi[j];
          s1[j] += wxj;
          for (let k = j; k < p; k += 1) s2[j][k] += wxj * xi[k];
        }
        if (records[i].status === targetStatus) {
          dCount += 1;
          logLik += eta;
          for (let j = 0; j < p; j += 1) sumXEv[j] += xi[j];
        }
      }
      if (dCount > 0 && s0 > 0) {
        logLik -= dCount * Math.log(s0);
        for (let j = 0; j < p; j += 1) {
          const meanJ = s1[j] / s0;
          grad[j] += sumXEv[j] - dCount * meanJ;
          for (let k = j; k < p; k += 1) {
            const covJK = s2[j][k] / s0 - meanJ * (s1[k] / s0);
            info[j][k] += dCount * covJK;
          }
        }
      }
    }
    for (let j = 0; j < p; j += 1) {
      for (let k = 0; k < j; k += 1) info[j][k] = info[k][j];
      info[j][j] += ridge;
      grad[j] -= ridge * bVec[j];
      logLik -= 0.5 * ridge * bVec[j] * bVec[j];
    }
    return { logLik, grad, info };
  };

  let cur = evalDerivs(beta);
  for (let iter = 0; iter < maxIter; iter += 1) {
    const inv = invertMatrix(cur.info);
    if (!inv) break;
    const step = new Float64Array(p);
    let maxStep = 0;
    for (let j = 0; j < p; j += 1) {
      let s = 0;
      for (let k = 0; k < p; k += 1) s += inv[j][k] * cur.grad[k];
      step[j] = s;
      if (Math.abs(s) > maxStep) maxStep = Math.abs(s);
    }
    let alpha = 1.0;
    let accepted = false;
    while (alpha >= 1 / 64) {
      const cand = new Float64Array(p);
      for (let j = 0; j < p; j += 1) cand[j] = Math.max(-12, Math.min(12, beta[j] + alpha * step[j]));
      const next = evalDerivs(cand);
      if (next.logLik >= cur.logLik - 1e-10) {
        for (let j = 0; j < p; j += 1) beta[j] = cand[j];
        cur = next;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
    if (maxStep * alpha < tol) {
      converged = true;
      break;
    }
  }

  const cov = invertMatrix(cur.info);
  if (!cov) return null;
  const se = Array.from({ length: p }, (_, j) => Math.sqrt(Math.max(0, cov[j][j])));

  // Harrell's C-index (concordance across comparable pairs)
  const riskScores = X.map(xi => {
    let eta = 0;
    for (let j = 0; j < p; j += 1) eta += xi[j] * beta[j];
    return eta;
  });
  let concordant = 0;
  let tied = 0;
  let comparable = 0;
  const idxPool = n <= 2500 ? Array.from({ length: n }, (_, i) => i) : Array.from({ length: 2500 }, (_, i) => Math.floor((i * n) / 2500));
  for (let a = 0; a < idxPool.length; a += 1) {
    const i = idxPool[a];
    if (records[i].status !== targetStatus) continue;
    for (let b = 0; b < idxPool.length; b += 1) {
      const j = idxPool[b];
      if (records[j].time > records[i].time || (records[j].time === records[i].time && records[j].status !== targetStatus)) {
        comparable += 1;
        if (riskScores[i] > riskScores[j]) concordant += 1;
        else if (riskScores[i] === riskScores[j]) tied += 1;
      }
    }
  }
  const cIndex = comparable > 0 ? (concordant + 0.5 * tied) / comparable : NaN;

  // Exact multivariate Grambsch-Therneau (1994) scaled Schoenfeld PH test for column 0:
  // Compute full p-vector Schoenfeld residuals r_i = X_i - E[X | t_i], transform event times using
  // midrank g(t_i), project via the full covariance matrix: u_0 = (Cov * sum((g_i - g_bar) * r_i))_0,
  // with exact null variance (sum((g_i - g_bar)^2) / d) * Cov_00.
  const schoenfeld = [];
  let s0 = 0;
  const s1 = new Float64Array(p);
  for (const g of groups) {
    for (const i of g.members) {
      const w = Math.exp(Math.max(-20, Math.min(20, riskScores[i])));
      s0 += w;
      const xi = X[i];
      for (let j = 0; j < p; j += 1) s1[j] += w * xi[j];
    }
    const meanX = s0 > 0 ? Array.from(s1, v => v / s0) : new Array(p).fill(0);
    for (const i of g.members) {
      if (records[i].status === targetStatus) {
        const xi = X[i];
        const rVec = new Float64Array(p);
        for (let j = 0; j < p; j += 1) rVec[j] = xi[j] - meanX[j];
        schoenfeld.push({ t: g.time, r: rVec });
      }
    }
  }
  let phChi2 = NaN;
  let phP = NaN;
  const dTotal = schoenfeld.length;
  if (dTotal >= 5 && cov[0][0] > 0) {
    const asc = schoenfeld.slice().sort((a, b) => a.t - b.t);
    // Midrank event-time transform matching lifelines rank / R cox.zph(transform='rank')
    const gVals = new Float64Array(dTotal);
    for (let i = 0; i < dTotal;) {
      let j = i;
      while (j + 1 < dTotal && asc[j + 1].t === asc[i].t) j += 1;
      const avgRank = (i + j) / 2 + 1;
      for (let k = i; k <= j; k += 1) gVals[k] = avgRank;
      i = j + 1;
    }
    let gBar = 0;
    for (let i = 0; i < dTotal; i += 1) gBar += gVals[i];
    gBar /= dTotal;

    const sumDgR = new Float64Array(p);
    let denG = 0;
    for (let i = 0; i < dTotal; i += 1) {
      const dg = gVals[i] - gBar;
      denG += dg * dg;
      const ri = asc[i].r;
      for (let j = 0; j < p; j += 1) sumDgR[j] += dg * ri[j];
    }
    // u_0 = (Cov * sumDgR)_0 includes all cross-covariate covariance terms!
    let u0 = 0;
    for (let k = 0; k < p; k += 1) u0 += cov[0][k] * sumDgR[k];
    const varU0 = (denG / dTotal) * cov[0][0];
    if (varU0 > 0) {
      phChi2 = (u0 * u0) / varU0;
      phP = chiSquare1DfP(phChi2);
    }
  }

  return {
    beta: Array.from(beta),
    se,
    converged,
    cIndex,
    phChi2,
    phP,
    events: dTotal,
  };
}

/**
 * OMOP Survival & Competing Risks Engine:
 * Fits unadjusted & covariate-adjusted Cox PH models, Log-Rank test, Cause-Specific Restricted Mean Survival
 * Time (RMST), Aalen-Johansen Competing-Risks CIF (primary outcome vs competing mortality), and exact
 * multivariate Grambsch-Therneau Schoenfeld PH test.
 */
export function runSurvivalAnalysis(bundle, params = {}) {
  const cohortDomain = String(params.cohortDomain ?? 'drug_era');
  const targetConceptIds = String(params.targetConceptIds ?? '').trim();
  const comparatorConceptIds = String(params.comparatorConceptIds ?? '').trim();
  const outcomeConceptIds = String(params.outcomeConceptIds ?? '').trim();
  const followUpDays = Math.max(7, Math.min(3650, Number(params.followUpDays ?? 365)));
  const priorObsDays = Math.max(0, Number(params.priorObsDays ?? 0));
  const lookbackDays = Math.max(30, Number(params.lookbackDays ?? 365));
  const excludePriorOutcome = params.excludePriorOutcome !== false;
  const includeDescendants = params.includeDescendants !== false;
  const adjustCovariates = params.adjustCovariates !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  if (!targetConceptIds || !comparatorConceptIds) {
    throw new Error('Specify both target and comparator concept_id values.');
  }
  if (!outcomeConceptIds) {
    throw new Error('Specify at least one outcome concept_id for time-to-event modeling.');
  }

  const base = buildCohortTable1(bundle, {
    cohortDomain,
    targetConceptIds,
    comparatorConceptIds,
    outcomeConceptIds,
    priorObsDays,
    lookbackDays,
    followUpDays,
    excludePriorOutcome,
    includeDescendants,
    includeRecords: true,
    minCellCount: 0,
  });

  const recs = (base.records ?? []).map(r => {
    let status = 0;
    if (Number(r.outcomeEvent) === 1) status = 1;
    else if (r.censorReason === 'death') status = 2;
    const rawDays = Number(r.followupDays);
    return {
      arm: r.arm === 'target' ? 1 : 0,
      time: Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 0,
      status,
      age: Number.isFinite(Number(r.age)) ? Number(r.age) : NaN,
      female: r.female === null ? 0.5 : Number(r.female),
      charlson: Number(r.charlson) || 0,
      priorConditions: Number(r.baselineConditions) || 0,
    };
  });

  const targetRecs = recs.filter(r => r.arm === 1);
  const compRecs = recs.filter(r => r.arm === 0);
  if (targetRecs.length < 2 || compRecs.length < 2) {
    throw new Error('Need at least 2 subjects in both target and comparator arms for survival analysis.');
  }

  const tEvents = targetRecs.filter(r => r.status === 1).length;
  const cEvents = compRecs.filter(r => r.status === 1).length;
  const tDeaths = targetRecs.filter(r => r.status === 2).length;
  const cDeaths = compRecs.filter(r => r.status === 2).length;
  const totalDeaths = tDeaths + cDeaths;

  const armSmall = isSuppressedCount(targetRecs.length, minCellCount) || isSuppressedCount(compRecs.length, minCellCount);
  let eventSmall = isSuppressedCount(tEvents, minCellCount)
    || isSuppressedCount(cEvents, minCellCount)
    || isSuppressedCount(targetRecs.length - tEvents, minCellCount)
    || isSuppressedCount(compRecs.length - cEvents, minCellCount);
  let deathSmall = isSuppressedCount(tDeaths, minCellCount)
    || isSuppressedCount(cDeaths, minCellCount)
    || isSuppressedCount(targetRecs.length - tDeaths, minCellCount)
    || isSuppressedCount(compRecs.length - cDeaths, minCellCount);
  // Joint complementary protection across arm totals, primary outcomes, competing deaths, and censored remainder:
  // prevents e.g. N=20/20, Events=19/20, Deaths=[suppressed] from proving cDeaths=0 and tDeaths=1!
  if (minCellCount > 0) {
    if (deathSmall && (targetRecs.length - tEvents < minCellCount || compRecs.length - cEvents < minCellCount)) {
      eventSmall = true;
    }
    if (eventSmall && (targetRecs.length - tDeaths < minCellCount || compRecs.length - cDeaths < minCellCount)) {
      deathSmall = true;
    }
    const tCensTotal = targetRecs.length - tEvents - tDeaths;
    const cCensTotal = compRecs.length - cEvents - cDeaths;
    if (!eventSmall && !deathSmall && (isSuppressedCount(tCensTotal, minCellCount) || isSuppressedCount(cCensTotal, minCellCount))) {
      if (totalDeaths > 0) deathSmall = true;
      else eventSmall = true;
    }
  }

  if (armSmall) {
    throw new Error(`Target or comparator cohort size is below minCellCount (${minCellCount}); survival curves and hazard ratios withheld.`);
  }

  const ajTarget = computeAalenJohansen(targetRecs, followUpDays);
  const ajComp = computeAalenJohansen(compRecs, followUpDays);
  const logRank = computeLogRankTest(recs, 1);

  const rmstDiff = ajTarget.rmst - ajComp.rmst;
  const rmstSe = Math.sqrt(Math.max(0, ajTarget.rmstVar + ajComp.rmstVar));
  const rmstLo = rmstDiff - Z_95 * rmstSe;
  const rmstHi = rmstDiff + Z_95 * rmstSe;
  const rmstP = rmstSe > 0 ? normalTwoSidedP(rmstDiff / rmstSe) : 1;

  const ages = recs.map(r => r.age).filter(Number.isFinite);
  const meanAge = ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : 50;
  const sdAge = ages.length > 1 ? Math.sqrt(ages.reduce((s, a) => s + (a - meanAge) ** 2, 0) / ages.length) : 0;
  const femaleVals = recs.map(r => r.female);
  const hasFemaleSpread = new Set(femaleVals).size > 1;

  const stdFeature = (vals, label) => {
    const nonZero = vals.filter(v => v !== 0).length;
    if (nonZero < Math.max(2, Math.ceil(vals.length * 0.01))) return null;
    const m = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((s, v) => s + (v - m) ** 2, 0) / vals.length);
    if (!Number.isFinite(sd) || sd < 1e-6) return null;
    return { label, values: vals.map(v => (v - m) / sd) };
  };

  const extraCovs = [];
  if (adjustCovariates) {
    if (sdAge >= 1e-6) {
      extraCovs.push({ label: 'Age (per SD)', values: recs.map(r => ((Number.isFinite(r.age) ? r.age : meanAge) - meanAge) / sdAge) });
    }
    if (hasFemaleSpread) {
      extraCovs.push({ label: 'Female sex', values: femaleVals });
    }
    const chFeat = stdFeature(recs.map(r => r.charlson), 'Charlson index (per SD)');
    if (chFeat) extraCovs.push(chFeat);
    const condFeat = stdFeature(recs.map(r => r.priorConditions), 'Prior conditions (per SD)');
    if (condFeat) extraCovs.push(condFeat);
  }

  const covNames = ['Target vs Comparator', ...extraCovs.map(c => c.label)];
  const X = recs.map((r, i) => [r.arm, ...extraCovs.map(c => c.values[i])]);
  const XUnadj = recs.map(r => [r.arm]);

  const coxAdj = (!eventSmall && tEvents > 0 && cEvents > 0) ? fitCoxPh(recs, X, 1) : null;
  const coxUnadj = (!eventSmall && tEvents > 0 && cEvents > 0) ? fitCoxPh(recs, XUnadj, 1) : null;
  const coxDeath = (!deathSmall && tDeaths > 0 && cDeaths > 0) ? fitCoxPh(recs, X, 2) : null;

  const fmtP = p => formatPValue(p);
  const fmtHrRow = (modelName, term, betaVal, seVal, note = '') => {
    const hr = Math.exp(betaVal);
    const lo = Math.exp(betaVal - Z_95 * seVal);
    const hi = Math.exp(betaVal + Z_95 * seVal);
    const p = seVal > 0 ? normalTwoSidedP(betaVal / seVal) : 1;
    return [
      modelName,
      term,
      Number(hr.toFixed(3)),
      Number(lo.toFixed(3)),
      Number(hi.toFixed(3)),
      Number(betaVal.toFixed(4)),
      Number(seVal.toFixed(4)),
      fmtP(p),
      note,
    ];
  };

  const headers = ['model', 'term', 'hazard_ratio', 'ci_95_lower', 'ci_95_upper', 'log_hr', 'se_log_hr', 'p_value', 'notes'];
  const rows = [];
  if (coxUnadj) {
    rows.push(fmtHrRow(
      'Unadjusted Cox PH',
      'Target vs Comparator',
      coxUnadj.beta[0],
      coxUnadj.se[0],
      `C-index=${Number.isFinite(coxUnadj.cIndex) ? coxUnadj.cIndex.toFixed(3) : '—'}${coxUnadj.converged ? '' : '; did not converge'}`,
    ));
  }
  if (coxAdj) {
    covNames.forEach((name, j) => {
      const convWarn = !coxAdj.converged && j === 0 ? '; did not converge' : '';
      rows.push(fmtHrRow(
        adjustCovariates && extraCovs.length > 0 ? 'Adjusted Cox PH (Primary)' : 'Cause-Specific Cox PH',
        name,
        coxAdj.beta[j],
        coxAdj.se[j],
        j === 0 ? `C-index=${Number.isFinite(coxAdj.cIndex) ? coxAdj.cIndex.toFixed(3) : '—'}; PH p=${fmtP(coxAdj.phP)}${convWarn}` : '',
      ));
    });
  }
  if (coxDeath) {
    rows.push(fmtHrRow(
      'Competing-Risk Cox PH (Death)',
      'Target vs Comparator',
      coxDeath.beta[0],
      coxDeath.se[0],
      `Cause-specific death HR (${totalDeaths} deaths)${coxDeath.converged ? '' : '; did not converge'}`,
    ));
  }
  if (!rows.length) {
    rows.push([
      'Cox PH',
      'Target vs Comparator',
      '—', '—', '—', '—', '—', '—',
      eventSmall ? `Withheld: arm outcome events < minCellCount (${minCellCount})` : 'Insufficient events in one or both arms',
    ]);
  }

  // Build ONE shared coarsened publication schedule per arm & cause so the step chart and the
  // landmark table publish identical coarsened CIF curves (preventing chart-vs-landmark subtraction).
  // Omit atRisk from plot hover points whenever minCellCount > 0 so landmark at-risk counts are
  // the sole risk-set output.
  const includeAtRiskOnPlot = minCellCount === 0 && !deathSmall && !eventSmall;
  const targetCif1Sched = eventSmall ? [] : buildCoarsenedStepSchedule(ajTarget.points, 'cif1', includeAtRiskOnPlot, minCellCount, targetRecs.length);
  const compCif1Sched = eventSmall ? [] : buildCoarsenedStepSchedule(ajComp.points, 'cif1', includeAtRiskOnPlot, minCellCount, compRecs.length);
  const targetCif2Sched = deathSmall ? [] : buildCoarsenedStepSchedule(ajTarget.points, 'cif2', false, minCellCount);
  const compCif2Sched = deathSmall ? [] : buildCoarsenedStepSchedule(ajComp.points, 'cif2', false, minCellCount);

  // Life-table / CIF summary at landmark time points (0%, 25%, 50%, 75%, 100% of horizon).
  const landmarks = [0, Math.round(followUpDays * 0.25), Math.round(followUpDays * 0.5), Math.round(followUpDays * 0.75), followUpDays];
  const sampleScheduleAt = (sched, day) => {
    let cur = sched[0] ?? { t: 0, y: 0, cum: 0 };
    for (const pt of sched) {
      if (pt.t <= day) cur = pt;
      else break;
    }
    return cur;
  };
  const landmarkExitStats = (armRecs, day) => {
    let atRisk = 0;
    let evBefore = 0;
    let deathBefore = 0;
    let censBefore = 0;
    let evOnDay = 0;
    let deathOnDay = 0;
    for (const r of armRecs) {
      const t = Math.max(0, Math.min(followUpDays, r.time));
      if (t >= day) {
        atRisk += 1;
        if (t === day && day < followUpDays) {
          if (r.status === 1) evOnDay += 1;
          else if (r.status === 2) deathOnDay += 1;
        }
      } else if (r.status === 1) {
        evBefore += 1;
      } else if (r.status === 2) {
        deathBefore += 1;
      } else {
        censBefore += 1;
      }
    }
    return { atRisk, evBefore, deathBefore, censBefore, evOnDay, deathOnDay };
  };
  const cifHeaders = ['day', 'target_at_risk', 'target_cif_pct', 'target_death_cif_pct', 'comp_at_risk', 'comp_cif_pct', 'comp_death_cif_pct'];
  const suppressAtRiskSteps = eventSmall || deathSmall;
  const targetHorizonStats = landmarkExitStats(targetRecs, followUpDays);
  const compHorizonStats = landmarkExitStats(compRecs, followUpDays);
  const makeArmState = (armN, totalEv, totalDeath, horizonStats) => ({
    armN,
    totalEv,
    totalDeath,
    horizonRisk: horizonStats.atRisk,
    prevRisk: armN,
    prevEvBefore: 0,
    prevDeathBefore: 0,
    prevCensBefore: 0,
    prevUnexplainedExits: 0,
  });
  const tState = makeArmState(targetRecs.length, tEvents, tDeaths, targetHorizonStats);
  const cState = makeArmState(compRecs.length, cEvents, cDeaths, compHorizonStats);

  const formatLandmarkRisk = (day, st, ex, pubCumEv, pubCumDeath) => {
    const rawRisk = ex.atRisk;
    if (isSuppressedCount(rawRisk, minCellCount)) return '[suppressed]';
    if (day > 0) {
      if (suppressAtRiskSteps) return '[suppressed]';
      const dropFromStart = Math.max(0, st.armN - rawRisk);
      const dropFromPrev = Math.max(0, st.prevRisk - rawRisk);
      const dropToHorizon = Math.max(0, rawRisk - st.horizonRisk);
      const deltaCens = Math.max(0, ex.censBefore - st.prevCensBefore);
      const deltaEv = Math.max(0, ex.evBefore - st.prevEvBefore);
      const deltaDeath = Math.max(0, ex.deathBefore - st.prevDeathBefore);
      const remEv = Math.max(0, st.totalEv - ex.evBefore);
      const remDeath = Math.max(0, st.totalDeath - ex.deathBefore);
      // Guard BOTH directions of the discrepancy between (N - atRisk) and published coarsened CIF counts:
      // positive gap catches held-back events/censorings (< day), negative gap catches events occurring ON the landmark day (t === day)!
      const exitCifGap = Math.abs(dropFromStart - (pubCumEv + pubCumDeath));
      const deltaExitCifGap = Math.abs(exitCifGap - st.prevUnexplainedExits);
      const evCifGap = Math.abs(ex.evBefore - pubCumEv);
      const deathCifGap = Math.abs(ex.deathBefore - pubCumDeath);
      if (
        isSuppressedCount(dropFromStart, minCellCount)
        || isSuppressedCount(dropFromPrev, minCellCount)
        || isSuppressedCount(dropToHorizon, minCellCount)
        || isSuppressedCount(ex.censBefore, minCellCount)
        || isSuppressedCount(deltaCens, minCellCount)
        || isSuppressedCount(exitCifGap, minCellCount)
        || isSuppressedCount(deltaExitCifGap, minCellCount)
        || isSuppressedCount(evCifGap, minCellCount)
        || isSuppressedCount(deathCifGap, minCellCount)
        || isSuppressedCount(ex.evOnDay, minCellCount)
        || isSuppressedCount(ex.deathOnDay, minCellCount)
        || isSuppressedCount(ex.evBefore, minCellCount)
        || isSuppressedCount(deltaEv, minCellCount)
        || isSuppressedCount(remEv, minCellCount)
        || isSuppressedCount(ex.deathBefore, minCellCount)
        || isSuppressedCount(deltaDeath, minCellCount)
        || isSuppressedCount(remDeath, minCellCount)
      ) {
        return '[suppressed]';
      }
      st.prevRisk = rawRisk;
      st.prevEvBefore = ex.evBefore;
      st.prevDeathBefore = ex.deathBefore;
      st.prevCensBefore = ex.censBefore;
      st.prevUnexplainedExits = exitCifGap;
    }
    return String(rawRisk);
  };
  const cifRows = landmarks.map(day => {
    const tC1 = sampleScheduleAt(targetCif1Sched, day);
    const tC2 = sampleScheduleAt(targetCif2Sched, day);
    const cC1 = sampleScheduleAt(compCif1Sched, day);
    const cC2 = sampleScheduleAt(compCif2Sched, day);
    const tEx = landmarkExitStats(targetRecs, day);
    const cEx = landmarkExitStats(compRecs, day);
    return [
      day,
      formatLandmarkRisk(day, tState, tEx, tC1.cum, tC2.cum),
      eventSmall ? '[suppressed]' : Number((tC1.y * 100).toFixed(2)),
      deathSmall ? '[suppressed]' : Number((tC2.y * 100).toFixed(2)),
      formatLandmarkRisk(day, cState, cEx, cC1.cum, cC2.cum),
      eventSmall ? '[suppressed]' : Number((cC1.y * 100).toFixed(2)),
      deathSmall ? '[suppressed]' : Number((cC2.y * 100).toFixed(2)),
    ];
  });

  const primaryHr = coxAdj ?? coxUnadj;
  const isAdjustedPrimary = Boolean(adjustCovariates && extraCovs.length > 0 && coxAdj);
  const hrStatLabel = isAdjustedPrimary ? 'Adjusted HR (95% CI)' : 'Unadjusted HR (95% CI)';
  const primaryHrStr = primaryHr
    ? `${Math.exp(primaryHr.beta[0]).toFixed(2)} (${Math.exp(primaryHr.beta[0] - Z_95 * primaryHr.se[0]).toFixed(2)}–${Math.exp(primaryHr.beta[0] + Z_95 * primaryHr.se[0]).toFixed(2)}; p=${fmtP(normalTwoSidedP(primaryHr.beta[0] / primaryHr.se[0]))})${primaryHr.converged ? '' : ' [non-converged]'}`
    : 'Withheld / Non-estimable';

  const plotSeries = eventSmall
    ? []
    : [
        {
          label: `Target CIF (N=${targetRecs.length})`,
          points: toPlotPoints(targetCif1Sched),
        },
        {
          label: `Comparator CIF (N=${compRecs.length})`,
          points: toPlotPoints(compCif1Sched),
        },
      ];
  if (!deathSmall && totalDeaths > 0) {
    plotSeries.push({
      label: 'Target Competing Death',
      dashed: true,
      points: toPlotPoints(targetCif2Sched),
    });
    plotSeries.push({
      label: 'Comparator Competing Death',
      dashed: true,
      points: toPlotPoints(compCif2Sched),
    });
  }

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    cifCsv: toCsv(cifHeaders, cifRows, { spreadsheetSafe: true }),
    stats: {
      'Cohort (T / C)': `${targetRecs.length} / ${compRecs.length}`,
      'Events (T / C)': eventSmall ? '[suppressed]' : `${tEvents} / ${cEvents}`,
      'Competing Deaths (T / C)': deathSmall ? '[suppressed]' : `${tDeaths} / ${cDeaths}`,
      [hrStatLabel]: primaryHrStr,
      'Log-Rank p / PH Test p': eventSmall ? '[suppressed]' : `${fmtP(logRank.p)} / ${fmtP(primaryHr?.phP)}`,
      [`Cause-Specific RMST Δ @ ${followUpDays}d`]: eventSmall ? '[suppressed]' : `${rmstDiff >= 0 ? '+' : ''}${rmstDiff.toFixed(1)} d (p=${fmtP(rmstP)})`,
    },
    details: {
      targetN: String(targetRecs.length),
      comparatorN: String(compRecs.length),
      targetEvents: eventSmall ? '[suppressed]' : String(tEvents),
      comparatorEvents: eventSmall ? '[suppressed]' : String(cEvents),
      targetDeaths: deathSmall ? '[suppressed]' : String(tDeaths),
      comparatorDeaths: deathSmall ? '[suppressed]' : String(cDeaths),
      followUpDays,
      adjusted: isAdjustedPrimary,
      converged: primaryHr ? primaryHr.converged : null,
      adjustedHr: primaryHr ? Number(Math.exp(primaryHr.beta[0]).toFixed(4)) : null,
      cIndex: primaryHr && Number.isFinite(primaryHr.cIndex) ? Number(primaryHr.cIndex.toFixed(4)) : null,
      logRankChi2: eventSmall ? null : Number(logRank.chi2.toFixed(4)),
      logRankP: eventSmall ? null : Number(logRank.p.toFixed(6)),
      phTestChi2: primaryHr && Number.isFinite(primaryHr.phChi2) ? Number(primaryHr.phChi2.toFixed(4)) : null,
      phTestP: primaryHr && Number.isFinite(primaryHr.phP) ? Number(primaryHr.phP.toFixed(6)) : null,
      causeSpecificRmstTarget: eventSmall ? null : Number(ajTarget.rmst.toFixed(2)),
      causeSpecificRmstComparator: eventSmall ? null : Number(ajComp.rmst.toFixed(2)),
      rmstTarget: eventSmall ? null : Number(ajTarget.rmst.toFixed(2)),
      rmstComparator: eventSmall ? null : Number(ajComp.rmst.toFixed(2)),
      rmstDiff: eventSmall ? null : Number(rmstDiff.toFixed(2)),
      rmstCi95: eventSmall ? null : [Number(rmstLo.toFixed(2)), Number(rmstHi.toFixed(2))],
      targetCifAtHorizon: eventSmall ? null : Number(ajTarget.cifAtHorizon.toFixed(5)),
      compCifAtHorizon: eventSmall ? null : Number(ajComp.cifAtHorizon.toFixed(5)),
      minCellCount,
      table: { headers: cifHeaders, rows: cifRows, count: cifRows.length },
    },
    plot: plotSeries.length
      ? {
          kind: 'step',
          title: `Aalen–Johansen Cumulative Incidence (${followUpDays}d horizon)`,
          xLabel: 'Days since cohort entry',
          maxX: followUpDays,
          series: plotSeries,
        }
      : null,
    note: `Compared ${targetRecs.length} target vs ${compRecs.length} comparator subjects over ${followUpDays}d using Aalen–Johansen competing-risks CIF, Mantel–Haenszel log-rank test, cause-specific Greenwood RMST (integrating Kaplan–Meier survival treating competing death as censored), and ${isAdjustedPrimary ? 'covariate-adjusted' : 'unadjusted'} Breslow Cox PH with multivariate Grambsch–Therneau Schoenfeld residual PH test.${minCellCount > 0 ? ` Small-cell suppression (<${minCellCount}) enforced across arm event counts, competing deaths, chart step points, and at-risk counts.` : ''}`,
  };
}
