import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { computeAuc, fitRidgeLogistic } from './propensity.js';
import { buildCohortTable1 } from './table1.js';

const Z_95 = 1.959963984540054;

function deterministicUint32(seed, index) {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function seededShuffle(arr, seed) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = deterministicUint32(seed, i) % (i + 1);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function logit(p) {
  const c = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(c / (1 - c));
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

/**
 * Exact DeLong (1988) structural-component variance & 95% CI for AUROC (handles ties via midranks).
 */
export function deLongAucCi(y, scores) {
  const pos = [];
  const neg = [];
  for (let i = 0; i < y.length; i += 1) {
    if (y[i] === 1) pos.push(scores[i]);
    else neg.push(scores[i]);
  }
  const m = pos.length;
  const n = neg.length;
  if (m < 2 || n < 2) {
    const auc = computeAuc(y, scores);
    return { auc, se: null, lower: null, upper: null };
  }

  const v10 = new Float64Array(m);
  const v01 = new Float64Array(n);
  for (let i = 0; i < m; i += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) {
      if (pos[i] > neg[j]) s += 1;
      else if (pos[i] === neg[j]) s += 0.5;
    }
    v10[i] = s / n;
  }
  for (let j = 0; j < n; j += 1) {
    let s = 0;
    for (let i = 0; i < m; i += 1) {
      if (pos[i] > neg[j]) s += 1;
      else if (pos[i] === neg[j]) s += 0.5;
    }
    v01[j] = s / m;
  }

  const auc = v10.reduce((a, b) => a + b, 0) / m;
  const s10 = v10.reduce((acc, v) => acc + (v - auc) ** 2, 0) / (m - 1);
  const s01 = v01.reduce((acc, v) => acc + (v - auc) ** 2, 0) / (n - 1);
  const se = Math.sqrt(s10 / m + s01 / n);
  return {
    auc: Number(auc.toFixed(4)),
    se: Number(se.toFixed(4)),
    lower: Number(Math.max(0, auc - Z_95 * se).toFixed(4)),
    upper: Number(Math.min(1, auc + Z_95 * se).toFixed(4)),
  };
}

/**
 * Exact tie-aware Average Precision (AUPRC).
 */
export function computeAuprc(y, scores) {
  const nPos = y.reduce((a, b) => a + (b === 1 ? 1 : 0), 0);
  if (!nPos) return null;
  const pairs = y.map((yi, i) => ({ y: yi, s: scores[i] })).sort((a, b) => b.s - a.s);
  let tp = 0;
  let fp = 0;
  let ap = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    let groupPos = 0;
    let groupNeg = 0;
    while (j < pairs.length && pairs[j].s === pairs[i].s) {
      if (pairs[j].y === 1) groupPos += 1;
      else groupNeg += 1;
      j += 1;
    }
    tp += groupPos;
    fp += groupNeg;
    if (groupPos > 0) {
      const precision = tp / (tp + fp);
      ap += (groupPos / nPos) * precision;
    }
    i = j;
  }
  return Number(ap.toFixed(4));
}

/**
 * True Calibration-in-the-Large (CITL): intercept alpha with slope fixed at 1.0
 * solving sum_i sigmoid(alpha + logit(p_i)) = sum_i y_i via exact 1D Newton-Raphson.
 */
function fitCalibrationInTheLarge(y, scores) {
  const n = y.length;
  const totalY = y.reduce((a, b) => a + b, 0);
  if (!n || totalY <= 0 || totalY >= n) return null;
  const logits = Array.from(scores, p => logit(p));
  let alpha = 0;
  for (let iter = 0; iter < 40; iter += 1) {
    let sumP = 0;
    let sumW = 0;
    for (let i = 0; i < n; i += 1) {
      const p = sigmoid(alpha + logits[i]);
      sumP += p;
      sumW += p * (1 - p);
    }
    const diff = totalY - sumP;
    if (Math.abs(diff) < 1e-8) return Number(alpha.toFixed(3));
    if (sumW < 1e-12) break;
    alpha += diff / sumW;
  }
  return Number(alpha.toFixed(3));
}

export function buildSafeRocPoints(binStats, binSup, { testSup, testEvents, totalN, minCellCount }) {
  const rocPoints = [];
  if (testSup || testEvents <= 0 || testEvents >= totalN || binStats.length < 2) {
    return rocPoints;
  }
  const nPos = testEvents;
  const nNeg = totalN - testEvents;
  const safeCell = c => !isSuppressedCount(c, minCellCount);
  const isSupGroupSafe = supBins => {
    if (minCellCount <= 0 || supBins.length === 0) return true;
    if (supBins.length < 2) return false;
    const posEv = supBins.filter(b => b.events > 0);
    const posNonEv = supBins.filter(b => (b.n - b.events) > 0);
    const evSum = posEv.reduce((s, b) => s + b.events, 0);
    const nonEvSum = posNonEv.reduce((s, b) => s + (b.n - b.events), 0);
    if (posEv.length > 0 && (posEv.length < 2 || evSum < minCellCount + posEv.length - 1)) return false;
    if (posNonEv.length > 0 && (posNonEv.length < 2 || nonEvSum < minCellCount + posNonEv.length - 1)) return false;
    return true;
  };
  let tp = 0;
  let fp = 0;
  let prevTp = 0;
  let prevFp = 0;
  let gapSupBins = [];
  rocPoints.push({ fpr: 0, tpr: 0 });
  for (let idx = binStats.length - 1; idx >= 1; idx -= 1) {
    const b = binStats[idx];
    const bPos = b.events;
    const bNeg = b.n - b.events;
    tp += bPos;
    fp += bNeg;
    if (binSup[idx]) {
      gapSupBins.push(b);
      continue;
    }
    const dTp = tp - prevTp;
    const dFp = fp - prevFp;
    const fn = nPos - tp;
    const tn = nNeg - fp;
    const remSupBins = [];
    for (let r = idx - 1; r >= 0; r -= 1) {
      if (binSup[r]) remSupBins.push(binStats[r]);
    }
    if (
      isSupGroupSafe(gapSupBins)
      && isSupGroupSafe(remSupBins)
      && safeCell(tp) && safeCell(fp) && safeCell(fn) && safeCell(tn)
      && safeCell(dTp) && safeCell(dFp)
      && (dTp + dFp) >= Math.max(1, minCellCount)
    ) {
      rocPoints.push({
        fpr: Number((fp / nNeg).toFixed(4)),
        tpr: Number((tp / nPos).toFixed(4)),
      });
      prevTp = tp;
      prevFp = fp;
      gapSupBins = [];
    }
  }
  if (rocPoints.length >= 2) {
    rocPoints.push({ fpr: 1, tpr: 1 });
  } else {
    rocPoints.length = 0;
  }
  return rocPoints;
}

/**
 * OHDSI PatientLevelPrediction (Reps et al. 2018):
 * Stratified train/test split, zero-leakage feature selection & standardization on train ONLY,
 * L2-regularized logistic regression, held-out DeLong AUROC, AUPRC, Brier score, calibration slope/CITL,
 * and decile/quintile calibration with complementary small-cell suppression.
 */
export function runPatientLevelPrediction(bundle, params = {}) {
  const { tables } = bundle;
  const targetDomain = String(params.targetDomain ?? 'condition_occurrence');
  const targetConceptIds = String(params.targetConceptIds ?? '').trim();
  const outcomeConceptIds = String(params.outcomeConceptIds ?? '').trim();
  const lookbackDays = Math.max(0, Number(params.lookbackDays ?? 365));
  const priorObsDays = Math.max(0, Number(params.priorObsDays ?? 0));
  const tarEndDays = Math.max(1, Number(params.tarEndDays ?? 365));
  const requireTimeAtRisk = params.requireTimeAtRisk !== false;
  const excludePriorOutcome = params.excludePriorOutcome !== false;
  const includeDescendants = params.includeDescendants !== false;
  const testFraction = Math.max(0.1, Math.min(0.5, Number(params.testFraction ?? 0.25)));
  const regularization = Math.max(0.01, Math.min(100, Number(params.regularization ?? 1.0)));
  const topCovariates = Math.max(0, Math.min(25, Number(params.topCovariates ?? 10)));
  const seed = Math.trunc(Number(params.seed ?? 42));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  if (!targetConceptIds) throw new Error('Specify at least one target population concept_id.');
  if (!outcomeConceptIds) throw new Error('Specify at least one outcome concept_id to predict.');

  // Extract typed at-risk population & baseline features directly via Table 1 engine
  const base = buildCohortTable1(bundle, {
    cohortDomain: targetDomain,
    targetConceptIds,
    comparatorConceptIds: '',
    outcomeConceptIds,
    priorObsDays,
    lookbackDays,
    followUpDays: tarEndDays,
    excludePriorOutcome,
    includeDescendants,
    includeRecords: true,
    minCellCount: 0,
  });

  // OHDSI PLP requireTimeAtRisk: exclude non-outcome subjects whose follow-up ended (obs_end or death)
  // before completing the minimum time-at-risk (tarEndDays - 1) so early censoring does not bias labels toward y = 0.
  const minTimeAtRisk = Math.max(0, tarEndDays - 1);
  let lostToFollowUpExcluded = 0;
  const subjects = [];
  for (const rec of base.records ?? []) {
    const y = Number(rec.outcomeEvent) === 1 ? 1 : 0;
    const fuDays = Number(rec.followupDays) || 0;
    if (requireTimeAtRisk && y === 0 && (rec.censorReason === 'obs_end' || rec.censorReason === 'death') && fuDays < minTimeAtRisk) {
      lostToFollowUpExcluded += 1;
      continue;
    }
    subjects.push({
      pid: String(rec.pid),
      indexDate: rec.indexDate,
      indexMs: rec.indexMs,
      age: rec.age === null ? NaN : Number(rec.age),
      female: rec.female === null ? 0.5 : Number(rec.female),
      priorObsDays: Number(rec.priorObs) || 0,
      baselineConditions: Number(rec.baselineConditions) || 0,
      baselineDrugs: Number(rec.baselineDrugs) || 0,
      baselineVisits: Number(rec.baselineVisits) || 0,
      charlson: Number(rec.charlson) || 0,
      y,
    });
  }

  const posIndices = [];
  const negIndices = [];
  subjects.forEach((s, idx) => {
    if (s.y === 1) posIndices.push(idx);
    else negIndices.push(idx);
  });
  if (posIndices.length < 4 || negIndices.length < 4) {
    throw new Error(`Patient-level prediction requires at least 4 outcome events and 4 non-events (found ${posIndices.length} events, ${negIndices.length} non-events).`);
  }

  // Deterministic stratified train/test split (strict separation BEFORE feature mining & scaling!)
  const shufPos = seededShuffle(posIndices, seed);
  const shufNeg = seededShuffle(negIndices, seed + 1337);
  const nTestPos = Math.max(2, Math.min(shufPos.length - 2, Math.round(shufPos.length * testFraction)));
  const nTestNeg = Math.max(2, Math.min(shufNeg.length - 2, Math.round(shufNeg.length * testFraction)));
  const testSet = new Set([...shufPos.slice(0, nTestPos), ...shufNeg.slice(0, nTestNeg)]);
  const trainIdx = [];
  const testIdx = [];
  for (let i = 0; i < subjects.length; i += 1) {
    if (testSet.has(i)) testIdx.push(i);
    else trainIdx.push(i);
  }

  // Impute rare missing age using TRAINING mean only (zero leakage)
  const trainAges = trainIdx.map(i => subjects[i].age).filter(Number.isFinite);
  const meanTrainAge = trainAges.length ? trainAges.reduce((a, b) => a + b, 0) / trainAges.length : 50;
  for (const s of subjects) {
    if (!Number.isFinite(s.age)) s.age = meanTrainAge;
  }

  // Mine top-K baseline binary conditions & drugs strictly by TRAINING prevalence (zero test leakage!)
  const subjectByPid = new Map(subjects.map((s, idx) => [s.pid, idx]));
  const extraCovs = [];
  if (topCovariates > 0) {
    const concepts = buildConceptLookup(tables);
    const featureSources = [
      { table: 'condition_occurrence', cCol: 'condition_concept_id', dCol: 'condition_start_date', prefix: 'Cond' },
      { table: 'drug_exposure', cCol: 'drug_concept_id', dCol: 'drug_exposure_start_date', prefix: 'Drug' },
    ];
    const allHitSets = new Map();
    const trainHitCounts = new Map();
    for (const src of featureSources) {
      const acc = tableAccessor(tables[src.table]);
      if (!acc) continue;
      const pCol = acc.index('person_id');
      const cCol = acc.index(src.cCol);
      const dCol = acc.index(src.dCol);
      if (pCol < 0 || cCol < 0 || dCol < 0) continue;
      for (const r of acc.rows) {
        if (r[pCol] === null) continue;
        const idx = subjectByPid.get(String(r[pCol]));
        if (idx === undefined) continue;
        const cid = Number(r[cCol]);
        const ms = parseIsoDate(r[dCol]);
        if (!Number.isFinite(cid) || cid === 0 || ms === null) continue;
        const delta = daysBetween(subjects[idx].indexMs, ms);
        if (delta < -lookbackDays || delta > 0) continue;
        const key = `${src.prefix}:${cid}`;
        let set = allHitSets.get(key);
        if (!set) {
          set = new Set();
          allHitSets.set(key, set);
        }
        if (!set.has(idx)) {
          set.add(idx);
          if (!testSet.has(idx)) trainHitCounts.set(key, (trainHitCounts.get(key) ?? 0) + 1);
        }
      }
    }
    const nTrain = trainIdx.length;
    const minPrev = Math.max(2, Math.floor(0.02 * nTrain));
    const maxPrev = Math.ceil(0.98 * nTrain);
    const selectedKeys = [...trainHitCounts.entries()]
      .filter(([, cnt]) => cnt >= minPrev && cnt <= maxPrev)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, topCovariates);

    for (const [key] of selectedKeys) {
      const [prefix, cidStr] = key.split(':');
      const set = allHitSets.get(key);
      const vals = new Float64Array(subjects.length);
      for (const idx of set) vals[idx] = 1;
      const cname = concepts.get(cidStr)?.concept_name ?? `Concept ${cidStr}`;
      extraCovs.push({ label: `${prefix}: ${cname}`, vals });
    }
  }

  const allCovs = [
    { label: 'Age at index (years)', vals: subjects.map(s => s.age) },
    { label: 'Female sex', vals: subjects.map(s => s.female) },
    { label: 'Prior observation (days)', vals: subjects.map(s => s.priorObsDays) },
    { label: 'Charlson Comorbidity Index', vals: subjects.map(s => s.charlson) },
    { label: 'Baseline conditions', vals: subjects.map(s => s.baselineConditions) },
    { label: 'Baseline drugs', vals: subjects.map(s => s.baselineDrugs) },
    { label: 'Baseline visits', vals: subjects.map(s => s.baselineVisits) },
    ...extraCovs,
  ];

  // Standardize predictors using TRAINING mean & SD ONLY
  const activeCovs = allCovs.filter(cov => {
    const trVals = trainIdx.map(i => cov.vals[i]);
    const mean = trVals.reduce((a, b) => a + b, 0) / trVals.length;
    const sd = Math.sqrt(trVals.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, trVals.length - 1));
    cov.mean = mean;
    cov.sd = sd;
    return sd > 1e-9;
  });

  const makeRow = idx => {
    const row = new Float64Array(1 + activeCovs.length);
    row[0] = 1;
    for (let j = 0; j < activeCovs.length; j += 1) {
      row[j + 1] = (activeCovs[j].vals[idx] - activeCovs[j].mean) / activeCovs[j].sd;
    }
    return row;
  };

  const XTrain = trainIdx.map(makeRow);
  const yTrain = trainIdx.map(i => subjects[i].y);
  const XTest = testIdx.map(makeRow);
  const yTest = testIdx.map(i => subjects[i].y);

  const fit = fitRidgeLogistic(XTrain, yTrain, { lambda: regularization });

  const testScores = new Float64Array(testIdx.length);
  for (let i = 0; i < testIdx.length; i += 1) {
    let eta = 0;
    for (let j = 0; j < fit.beta.length; j += 1) eta += XTest[i][j] * fit.beta[j];
    testScores[i] = sigmoid(eta);
  }

  const trainAuc = computeAuc(yTrain, fit.scores);
  const testAucCi = deLongAucCi(yTest, testScores);
  const testAuprc = computeAuprc(yTest, testScores);

  const testEvents = yTest.reduce((a, b) => a + b, 0);
  const testPrevalence = testEvents / yTest.length;
  const meanPred = testScores.reduce((a, b) => a + b, 0) / testScores.length;
  const eoRatio = testEvents > 0 ? Number((meanPred / testPrevalence).toFixed(3)) : null;

  let brierSum = 0;
  for (let i = 0; i < yTest.length; i += 1) brierSum += (testScores[i] - yTest[i]) ** 2;
  const brier = Number((brierSum / yTest.length).toFixed(4));
  const nullBrier = testPrevalence * (1 - testPrevalence);
  const brierSkill = nullBrier > 0 ? Number((1 - brier / nullBrier).toFixed(4)) : 0;

  // True Calibration-in-the-Large (fixed slope = 1) + joint logistic recalibration slope
  const calInTheLarge = fitCalibrationInTheLarge(yTest, testScores);
  const XCal = Array.from(testScores, p => [1, logit(p)]);
  const calFit = fitRidgeLogistic(XCal, yTest, { lambda: 1e-6, maxIter: 40 });
  const calSlope = calFit.converged ? Number(calFit.beta[1].toFixed(3)) : null;
  const recalIntercept = calFit.converged ? Number(calFit.beta[0].toFixed(3)) : null;

  // Risk-quantile calibration bins (quintiles or deciles depending on sample size)
  const nBins = testIdx.length >= 100 ? 10 : Math.min(5, Math.max(2, Math.floor(testIdx.length / 4)));
  const sortedTest = testIdx
    .map((subjIdx, pos) => ({ subjIdx, y: yTest[pos], p: testScores[pos] }))
    .sort((a, b) => a.p - b.p);

  const binStats = [];
  for (let b = 0; b < nBins; b += 1) {
    const start = Math.floor((b * sortedTest.length) / nBins);
    const end = Math.floor(((b + 1) * sortedTest.length) / nBins);
    const slice = sortedTest.slice(start, end);
    if (!slice.length) continue;
    const ev = slice.reduce((a, s) => a + s.y, 0);
    const predMean = slice.reduce((a, s) => a + s.p, 0) / slice.length;
    binStats.push({
      bin: b + 1,
      n: slice.length,
      events: ev,
      predPct: Number((predMean * 100).toFixed(2)),
      obsPct: Number(((ev / slice.length) * 100).toFixed(2)),
    });
  }

  // Complementary suppression on calibration bin counts
  const binSup = binStats.map(b => isSuppressedCount(b.events, minCellCount) || isSuppressedCount(b.n, minCellCount));
  if (minCellCount > 0 && binSup.filter(Boolean).length === 1) {
    let minEv = Infinity;
    let minIdx = -1;
    binStats.forEach((b, idx) => {
      if (!binSup[idx] && b.events > 0 && b.events < minEv) {
        minEv = b.events;
        minIdx = idx;
      }
    });
    if (minIdx >= 0) binSup[minIdx] = true;
  }

  const testSup = isSuppressedCount(testEvents, minCellCount)
    || isSuppressedCount(yTest.length - testEvents, minCellCount)
    || isSuppressedCount(yTrain.reduce((a, b) => a + b, 0), minCellCount);

  const calHeaders = ['risk_bin', 'test_n', 'observed_events', 'mean_predicted_risk_pct', 'observed_risk_pct'];
  const calRows = binStats.map((b, idx) => [
    `Bin ${b.bin} / ${binStats.length}`,
    binSup[idx] ? '[suppressed]' : String(b.n),
    binSup[idx] ? '[suppressed]' : String(b.events),
    binSup[idx] ? '—' : `${b.predPct}%`,
    binSup[idx] ? '—' : `${b.obsPct}%`,
  ]);

  // Predictor coefficients table
  const coefHeaders = ['predictor', 'std_log_or', 'std_odds_ratio', 'train_mean', 'train_sd'];
  const coefEntries = activeCovs.map((cov, j) => {
    const betaJ = fit.beta[j + 1];
    return {
      label: cov.label,
      beta: Number(betaJ.toFixed(4)),
      or: Number(Math.exp(betaJ).toFixed(3)),
      mean: Number(cov.mean.toFixed(3)),
      sd: Number(cov.sd.toFixed(3)),
    };
  }).sort((a, b) => Math.abs(b.beta) - Math.abs(a.beta));

  const coefRows = coefEntries.map(c => [c.label, c.beta, c.or, c.mean, c.sd]);

  // Held-out test predictions CSV
  const predHeaders = ['subject_id', 'index_date', 'observed_outcome', 'predicted_risk', 'risk_bin'];
  const predRows = sortedTest.map((item, pos) => {
    const binNum = Math.min(binStats.length, Math.floor((pos * binStats.length) / sortedTest.length) + 1);
    return [
      subjects[item.subjIdx].pid,
      subjects[item.subjIdx].indexDate,
      item.y,
      Number(item.p.toFixed(5)),
      binNum,
    ];
  });

  const chartItems = coefEntries.slice(0, 12).map(c => ({
    label: c.label,
    value: Number(Math.abs(c.beta).toFixed(3)),
  }));

  // Build privacy-safe held-out ROC curve aligned to calibration risk-bin boundaries
  // so no ROC point, gap, or remainder can expose or narrow counts below minCellCount.
  const rocPoints = buildSafeRocPoints(binStats, binSup, {
    testSup,
    testEvents,
    totalN: yTest.length,
    minCellCount,
  });
  const calibrationPoints = !testSup
    ? binStats
        .map((b, idx) => ({ b, idx }))
        .filter(({ idx }) => !binSup[idx])
        .map(({ b }) => ({ label: `Bin ${b.bin}/${binStats.length}`, predPct: b.predPct, obsPct: b.obsPct }))
    : [];

  const trainEvents = yTrain.reduce((a, b) => a + b, 0);

  return {
    headers: coefHeaders,
    rows: coefRows,
    count: coefRows.length,
    csv: toCsv(coefHeaders, coefRows, { spreadsheetSafe: true }),
    // Handoff carries the aggregate model coefficients CSV (never silently transfers patient-level predictions!)
    transferCsv: toCsv(coefHeaders, coefRows, { spreadsheetSafe: false }),
    calibrationCsv: toCsv(calHeaders, calRows, { spreadsheetSafe: true }),
    predictionsCsv: toCsv(predHeaders, predRows, { spreadsheetSafe: true }),
    stats: {
      'Test AUROC (95% CI)': testSup || testAucCi.auc === null
        ? '—'
        : `${testAucCi.auc} (${testAucCi.lower ?? '—'}–${testAucCi.upper ?? '—'})`,
      'Train AUROC': testSup || trainAuc === null ? '—' : trainAuc,
      'Test AUPRC': testSup || testAuprc === null ? '—' : testAuprc,
      'Brier Score (Skill)': testSup ? '—' : `${brier} (${brierSkill})`,
      'Calibration Slope / CITL': testSup ? '—' : `${calSlope ?? '—'} / ${calInTheLarge ?? '—'}`,
      'Train / Test N (Events)': `${suppressSmallCell(trainIdx.length, minCellCount)} (${suppressSmallCell(trainEvents, minCellCount)}) / ${suppressSmallCell(testIdx.length, minCellCount)} (${suppressSmallCell(testEvents, minCellCount)})`,
    },
    details: {
      targetDomain,
      tarEndDays,
      requireTimeAtRisk,
      lostToFollowUpExcluded: suppressSmallCell(lostToFollowUpExcluded, minCellCount),
      lookbackDays,
      testFraction,
      regularization,
      converged: fit.converged,
      trainN: suppressSmallCell(trainIdx.length, minCellCount),
      trainEvents: suppressSmallCell(trainEvents, minCellCount),
      testN: suppressSmallCell(testIdx.length, minCellCount),
      testEvents: suppressSmallCell(testEvents, minCellCount),
      trainAuc: testSup ? null : trainAuc,
      testAuc: testSup ? null : testAucCi.auc,
      testAucCi: testSup ? null : testAucCi,
      testAuprc: testSup ? null : testAuprc,
      brier: testSup ? null : brier,
      brierSkill: testSup ? null : brierSkill,
      calibrationSlope: testSup ? null : calSlope,
      calibrationInTheLarge: testSup ? null : calInTheLarge,
      recalibrationIntercept: testSup ? null : recalIntercept,
      eoRatio: testSup ? null : eoRatio,
      minCellCount,
      table: { headers: calHeaders, rows: calRows, count: calRows.length },
    },
    plot: rocPoints.length >= 2
      ? {
          kind: 'roc_cal',
          title: 'Held-out Discrimination (ROC) & Calibration',
          rocSubtitle: `ROC · AUROC ${testAucCi.auc} (${testAucCi.lower ?? '—'}–${testAucCi.upper ?? '—'})`,
          calSubtitle: `Calibration · Slope ${calSlope ?? '—'}, CITL ${calInTheLarge ?? '—'}`,
          rocPoints,
          calibrationPoints,
        }
      : (chartItems.length
        ? {
            kind: 'hbar',
            title: 'Top standardized L2 logistic predictors (|log-OR|)',
            xLabel: '|Standardized log-OR|',
            items: chartItems,
          }
        : null),
    note: `Trained L2 logistic prediction model (λ=${regularization}) on ${suppressSmallCell(trainIdx.length, minCellCount)} subjects and validated on ${suppressSmallCell(testIdx.length, minCellCount)} held-out subjects with zero-leakage train-only feature selection and scaling${requireTimeAtRisk ? ` (${suppressSmallCell(lostToFollowUpExcluded, minCellCount)} early loss-to-follow-up non-cases excluded)` : ''}.${testSup ? '' : ` Test AUROC ${testAucCi.auc} (DeLong 95% CI ${testAucCi.lower}–${testAucCi.upper}), Brier ${brier}, calibration slope ${calSlope ?? '—'}, CITL ${calInTheLarge ?? '—'}.`} Small-cell suppression applies to aggregate metrics and calibration bins only; the optional held-out predictions CSV is patient-level.`,
  };
}
