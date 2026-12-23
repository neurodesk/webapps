import { unzipSync } from 'fflate';
import { loadOmopFiles, tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deterministicShuffle(arr, seed = 42) {
  const rng = mulberry32(seed);
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function deterministicSubsample(arr, maxN, seed = 42) {
  const shuffled = deterministicShuffle(arr, seed);
  return shuffled.length <= maxN ? shuffled : shuffled.slice(0, maxN);
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Exact 1D two-sample Kolmogorov-Smirnov statistic and 1-Wasserstein distance.
 */
function ksAndWasserstein1D(aRaw, bRaw) {
  const a = [...aRaw].filter(Number.isFinite).sort((x, y) => x - y);
  const b = [...bRaw].filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length || !b.length) return { ks: null, w1: null };
  const n = a.length;
  const m = b.length;
  let i = 0;
  let j = 0;
  let ks = 0;
  let w1 = 0;
  let prevX = Math.min(a[0], b[0]);

  while (i < n || j < m) {
    const nextX = (i < n && j < m)
      ? Math.min(a[i], b[j])
      : (i < n ? a[i] : b[j]);
    const cdfA = i / n;
    const cdfB = j / m;
    const diff = Math.abs(cdfA - cdfB);
    w1 += diff * (nextX - prevX);
    while (i < n && a[i] === nextX) i += 1;
    while (j < m && b[j] === nextX) j += 1;
    const postDiff = Math.abs(i / n - j / m);
    if (postDiff > ks) ks = postDiff;
    prevX = nextX;
  }
  return { ks, w1 };
}

/**
 * Total Variation Distance and Jensen-Shannon Divergence (base 2, in [0, 1]) for discrete probability vectors.
 */
function discreteTvdJsd(pVec, qVec) {
  const sumP = pVec.reduce((a, b) => a + b, 0);
  const sumQ = qVec.reduce((a, b) => a + b, 0);
  if (sumP <= 0 || sumQ <= 0) return { tvd: null, jsd: null };
  let tvd = 0;
  let jsd = 0;
  for (let i = 0; i < pVec.length; i += 1) {
    const p = pVec[i] / sumP;
    const q = qVec[i] / sumQ;
    const m = 0.5 * (p + q);
    tvd += 0.5 * Math.abs(p - q);
    if (p > 0 && m > 0) jsd += 0.5 * p * Math.log2(p / m);
    if (q > 0 && m > 0) jsd += 0.5 * q * Math.log2(q / m);
  }
  return { tvd, jsd: Math.max(0, Math.min(1, jsd)) };
}

function midranks(values) {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[indexed[k].i] = avg;
    i = j + 1;
  }
  return ranks;
}

function pearsonCorr(x, y) {
  const n = x.length;
  if (n < 3) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  if (dx2 <= 1e-12 || dy2 <= 1e-12) return null;
  return Math.max(-1, Math.min(1, num / Math.sqrt(dx2 * dy2)));
}

function spearmanCorr(x, y) {
  if (x.length < 3) return null;
  return pearsonCorr(midranks(x), midranks(y));
}

function computeAuc(labels, scores) {
  const n = labels.length;
  let nPos = 0;
  let nNeg = 0;
  for (let i = 0; i < n; i += 1) {
    if (labels[i] === 1) nPos += 1;
    else nNeg += 1;
  }
  if (!nPos || !nNeg) return null;
  const ranks = midranks(scores);
  let posRankSum = 0;
  for (let i = 0; i < n; i += 1) {
    if (labels[i] === 1) posRankSum += ranks[i];
  }
  return (posRankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/**
 * L2-regularized logistic regression via IRLS / Newton-Raphson with ridge penalty on non-intercept weights.
 */
function fitL2Logistic(X, y, lambda = 1.0, maxIter = 25) {
  const n = X.length;
  const p = X[0].length; // includes intercept at index 0
  const beta = new Float64Array(p);

  for (let iter = 0; iter < maxIter; iter += 1) {
    const grad = new Float64Array(p);
    const H = Array.from({ length: p }, () => new Float64Array(p));
    for (let i = 0; i < n; i += 1) {
      const xi = X[i];
      let eta = 0;
      for (let j = 0; j < p; j += 1) eta += xi[j] * beta[j];
      const clamped = Math.max(-25, Math.min(25, eta));
      const prob = 1 / (1 + Math.exp(-clamped));
      const diff = prob - y[i];
      const w = Math.max(1e-6, prob * (1 - prob));
      for (let j = 0; j < p; j += 1) {
        grad[j] += xi[j] * diff;
        for (let k = j; k < p; k += 1) {
          H[j][k] += w * xi[j] * xi[k];
        }
      }
    }
    for (let j = 0; j < p; j += 1) {
      for (let k = 0; k < j; k += 1) H[j][k] = H[k][j];
      if (j > 0) {
        grad[j] += lambda * beta[j];
        H[j][j] += lambda;
      } else {
        H[j][j] += 1e-6;
      }
    }
    // Solve H * step = grad via Gaussian elimination with partial pivoting
    const aug = H.map((row, r) => [...row, grad[r]]);
    let singular = false;
    for (let col = 0; col < p; col += 1) {
      let piv = col;
      for (let r = col + 1; r < p; r += 1) {
        if (Math.abs(aug[r][col]) > Math.abs(aug[piv][col])) piv = r;
      }
      if (Math.abs(aug[piv][col]) < 1e-12) {
        singular = true;
        break;
      }
      if (piv !== col) {
        const tmp = aug[col];
        aug[col] = aug[piv];
        aug[piv] = tmp;
      }
      const div = aug[col][col];
      for (let k = col; k <= p; k += 1) aug[col][k] /= div;
      for (let r = 0; r < p; r += 1) {
        if (r === col) continue;
        const f = aug[r][col];
        for (let k = col; k <= p; k += 1) aug[r][k] -= f * aug[col][k];
      }
    }
    if (singular) break;
    let maxStep = 0;
    for (let j = 0; j < p; j += 1) {
      const s = aug[j][p];
      beta[j] -= s;
      if (Math.abs(s) > maxStep) maxStep = Math.abs(s);
    }
    if (maxStep < 1e-6) break;
  }
  return beta;
}

function predictLogistic(X, beta) {
  return X.map(xi => {
    let eta = 0;
    for (let j = 0; j < beta.length; j += 1) eta += xi[j] * beta[j];
    const clamped = Math.max(-25, Math.min(25, eta));
    return 1 / (1 + Math.exp(-clamped));
  });
}

function extractPersonFeatures(bundle) {
  const { tables } = bundle;
  if (!tables.person?.rows?.length) {
    throw new Error('Both Reference and Synthetic OMOP datasets must contain a non-empty person table.');
  }
  const pAcc = tableAccessor(tables.person);
  const persons = new Map();
  for (const row of pAcc.rows) {
    const pidRaw = pAcc.get(row, 'person_id');
    if (pidRaw === null || pidRaw === undefined || pidRaw === '') continue;
    const pid = String(pidRaw);
    const yob = Number(pAcc.get(row, 'year_of_birth'));
    const gender = Number(pAcc.get(row, 'gender_concept_id') ?? 0);
    persons.set(pid, {
      pid,
      yob: Number.isFinite(yob) ? yob : null,
      gender: Number.isFinite(gender) ? gender : 0,
      firstObsYear: null,
      obsDays: 0,
      visits: 0,
      conds: 0,
      drugs: 0,
      procs: 0,
      condConcepts: new Set(),
      drugConcepts: new Set(),
    });
  }

  // Observation period unioned days & index year (handles MIMIC shifted years accurately!)
  if (tables.observation_period?.rows?.length) {
    const opAcc = tableAccessor(tables.observation_period);
    const byP = new Map();
    for (const row of opAcc.rows) {
      const pid = String(opAcc.get(row, 'person_id') ?? '');
      if (!persons.has(pid)) continue;
      const sMs = parseIsoDate(opAcc.get(row, 'observation_period_start_date'));
      const eMs = parseIsoDate(opAcc.get(row, 'observation_period_end_date'));
      if (sMs === null || eMs === null || eMs < sMs) continue;
      if (!byP.has(pid)) byP.set(pid, []);
      byP.get(pid).push({ start: sMs, end: eMs });
    }
    for (const [pid, periods] of byP.entries()) {
      periods.sort((a, b) => a.start - b.start || a.end - b.end);
      const rec = persons.get(pid);
      rec.firstObsYear = new Date(periods[0].start).getUTCFullYear();
      let days = 0;
      let curS = periods[0].start;
      let curE = periods[0].end;
      for (let j = 1; j < periods.length; j += 1) {
        if (periods[j].start <= curE) {
          if (periods[j].end > curE) curE = periods[j].end;
        } else {
          days += daysBetween(curS, curE) + 1;
          curS = periods[j].start;
          curE = periods[j].end;
        }
      }
      days += daysBetween(curS, curE) + 1;
      rec.obsDays = days;
    }
  }

  // Clinical event counts & concept sets
  const countTable = (tblName, countKey, conceptCol, conceptSetKey, dateCol) => {
    const tbl = tables[tblName];
    if (!tbl?.rows?.length) return;
    const acc = tableAccessor(tbl);
    for (const row of acc.rows) {
      const pid = String(acc.get(row, 'person_id') ?? '');
      const rec = persons.get(pid);
      if (!rec) continue;
      rec[countKey] += 1;
      if (conceptCol && conceptSetKey) {
        const cid = acc.get(row, conceptCol);
        if (cid !== null && cid !== undefined && String(cid) !== '0' && String(cid) !== '') {
          rec[conceptSetKey].add(String(cid));
        }
      }
      if (dateCol) {
        const dMs = parseIsoDate(acc.get(row, dateCol));
        if (dMs !== null) {
          const yr = new Date(dMs).getUTCFullYear();
          if (rec.earliestEventYear === null || yr < rec.earliestEventYear) rec.earliestEventYear = yr;
        }
      }
    }
  };

  for (const rec of persons.values()) rec.earliestEventYear = null;

  countTable('visit_occurrence', 'visits', null, null, 'visit_start_date');
  countTable('condition_occurrence', 'conds', 'condition_concept_id', 'condConcepts', 'condition_start_date');
  countTable('drug_exposure', 'drugs', 'drug_concept_id', 'drugConcepts', 'drug_exposure_start_date');
  countTable('procedure_occurrence', 'procs', null, null, 'procedure_date');

  // Compute biological age at index (earliest obs_period or earliest clinical event year - year_of_birth; null if undated)
  const records = [];
  const condFreq = new Map();
  const drugFreq = new Map();
  for (const rec of persons.values()) {
    const refYear = rec.firstObsYear ?? rec.earliestEventYear;
    const rawAge = (rec.yob !== null && refYear !== null) ? refYear - rec.yob : null;
    const age = (rawAge !== null && rawAge >= 0 && rawAge <= 120) ? rawAge : null;
    records.push({ ...rec, age });
    for (const c of rec.condConcepts) condFreq.set(c, (condFreq.get(c) ?? 0) + 1);
    for (const d of rec.drugConcepts) drugFreq.set(d, (drugFreq.get(d) ?? 0) + 1);
  }

  return { records, condFreq, drugFreq, n: records.length };
}

/**
 * Custom loader for omop-synthetic-eval: accepts two OMOP ZIP archives (Reference + Synthetic),
 * OR a single ZIP containing two top-level subfolders (each holding OMOP CSV/Parquet tables).
 */
export async function loadSyntheticPairBundle(files, { onProgress } = {}) {
  if (!Array.isArray(files) || !files.length) {
    throw new Error('Select two OMOP CDM archives (Reference and Synthetic) to evaluate fidelity, privacy, and utility.');
  }

  let refBundle = null;
  let synBundle = null;
  let refLabel = 'Reference';
  let synLabel = 'Synthetic';

  if (files.length >= 2 && files.filter(f => f.name.toLowerCase().endsWith('.zip')).length >= 2) {
    const zips = files.filter(f => f.name.toLowerCase().endsWith('.zip'));
    refLabel = zips[0].name.replace(/\.zip$/i, '');
    synLabel = zips[1].name.replace(/\.zip$/i, '');
    onProgress?.({ fraction: 0.15, message: `Loading Reference CDM (${refLabel})…` });
    refBundle = await loadOmopFiles([zips[0]]);
    onProgress?.({ fraction: 0.5, message: `Loading Synthetic CDM (${synLabel})…` });
    synBundle = await loadOmopFiles([zips[1]]);
  } else if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
    const ab = await files[0].arrayBuffer();
    const entries = unzipSync(new Uint8Array(ab));
    const groups = new Map();
    for (const [k, bytes] of Object.entries(entries)) {
      if (k.endsWith('/') || k.includes('__MACOSX') || k.split('/').pop().startsWith('._')) continue;
      const parts = k.replace(/\\/g, '/').replace(/^\/+/, '').split('/');
      if (parts.length < 2) continue;
      const grp = parts[0];
      const base = parts[parts.length - 1];
      if (!groups.has(grp)) groups.set(grp, []);
      groups.get(grp).push({
        name: base,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      });
    }
    const validGroups = [...groups.entries()].filter(([, arr]) => arr.some(f => /^person\./i.test(f.name)));
    if (validGroups.length < 2) {
      throw new Error('Upload two OMOP CDM ZIP archives (1st = Reference, 2nd = Synthetic), or one ZIP containing two subfolders each with person.csv.');
    }
    validGroups.sort((a, b) => {
      const aRef = /ref|real|orig/i.test(a[0]) ? 0 : 1;
      const bRef = /ref|real|orig/i.test(b[0]) ? 0 : 1;
      return aRef - bRef || a[0].localeCompare(b[0]);
    });
    [refLabel] = validGroups[0];
    [synLabel] = validGroups[1];
    onProgress?.({ fraction: 0.2, message: `Loading Reference (${refLabel})…` });
    refBundle = await loadOmopFiles(validGroups[0][1]);
    onProgress?.({ fraction: 0.55, message: `Loading Synthetic (${synLabel})…` });
    synBundle = await loadOmopFiles(validGroups[1][1]);
  } else {
    throw new Error('Upload two OMOP CDM ZIP archives (1st = Reference, 2nd = Synthetic) to run synthetic data evaluation.');
  }

  const combinedTables = {};
  const combinedTableNames = [];
  for (const name of refBundle.tableNames) {
    const key = `reference / ${name}`;
    combinedTables[key] = refBundle.tables[name];
    combinedTableNames.push(key);
  }
  for (const name of synBundle.tableNames) {
    const key = `synthetic / ${name}`;
    combinedTables[key] = synBundle.tables[name];
    combinedTableNames.push(key);
  }
  const refVer = refBundle.cdmVersion && refBundle.cdmVersion !== 'v5.x (unverified)' ? refBundle.cdmVersion : 'OMOP CDM';
  const synVer = synBundle.cdmVersion && synBundle.cdmVersion !== 'v5.x (unverified)' ? synBundle.cdmVersion : 'OMOP CDM';
  const bothUnverified = refBundle.cdmVersion === 'v5.x (unverified)' && synBundle.cdmVersion === 'v5.x (unverified)';
  const totalRows = refBundle.totalRows + synBundle.totalRows;

  return {
    syntheticPair: { refBundle, synBundle, refLabel, synLabel },
    tables: combinedTables,
    tableNames: combinedTableNames,
    totalRows,
    cdmVersion: `${refBundle.cdmVersion} vs ${synBundle.cdmVersion}`,
    jsonArtifacts: [],
    warnings: [...(refBundle.warnings ?? []), ...(synBundle.warnings ?? [])],
    previewCards: [
      { label: 'Reference CDM', value: `${refVer} (${refBundle.tableNames.length} tables)` },
      { label: 'Synthetic CDM', value: `${synVer} (${synBundle.tableNames.length} tables)` },
      { label: 'Total Rows', value: totalRows },
    ],
    ...(bothUnverified ? { captionSummary: `${combinedTableNames.length} table(s) · Reference vs Synthetic` } : {}),
  };
}

/**
 * Synthetic OMOP Fidelity, Privacy & Utility Evaluator.
 * Evaluates a synthetic OMOP CDM against a reference OMOP CDM across:
 *   1. Marginal Fidelity (KS, 1-Wasserstein, TVD, JSD, Jaccard & Spearman concept prevalence)
 *   2. Joint Structure (Pearson correlation matrix MACD & Frobenius fidelity)
 *   3. Privacy / Memorization Risk (Exact QI matches, standardized DCR & NNDR vs internal holdout baseline)
 *   4. Downstream Utility (L2 logistic propensity discriminability AUROC & Snoke pMSE ratio)
 */
export function runSyntheticEval(bundle, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const topConcepts = Math.max(5, Math.min(200, Number(params.topConcepts ?? 50)));
  const maxSample = Math.max(50, Math.min(1000, Number(params.maxPrivacySample ?? 500)));

  const pair = bundle.syntheticPair;
  if (!pair?.refBundle || !pair?.synBundle) {
    throw new Error('Load two OMOP CDM archives (Reference and Synthetic) to evaluate synthetic data.');
  }

  const ref = extractPersonFeatures(pair.refBundle);
  const syn = extractPersonFeatures(pair.synBundle);

  const refSup = isSuppressedCount(ref.n, minCellCount);
  const synSup = isSuppressedCount(syn.n, minCellCount);
  const pairTooSmall = refSup || synSup;

  // 1. Marginal Fidelity: Age, Gender, Observation Duration
  const refAges = ref.records.map(r => r.age).filter(a => a !== null);
  const synAges = syn.records.map(r => r.age).filter(a => a !== null);
  const ageStats = ksAndWasserstein1D(refAges, synAges);

  const ageBands = (ages) => {
    const bins = new Array(10).fill(0);
    for (const a of ages) {
      const idx = Math.min(9, Math.max(0, Math.floor(a / 10)));
      bins[idx] += 1;
    }
    return bins;
  };
  const ageJsd = discreteTvdJsd(ageBands(refAges), ageBands(synAges));

  const genderVec = (recs) => {
    let m = 0;
    let f = 0;
    let o = 0;
    for (const r of recs) {
      if (r.gender === 8507) m += 1;
      else if (r.gender === 8532) f += 1;
      else o += 1;
    }
    return [m, f, o];
  };
  const genderDist = discreteTvdJsd(genderVec(ref.records), genderVec(syn.records));

  const refObs = ref.records.map(r => r.obsDays);
  const synObs = syn.records.map(r => r.obsDays);
  const obsStats = ksAndWasserstein1D(refObs, synObs);

  // Concept prevalence fidelity (Conditions + Drugs) — only include concepts with >= minCellCount persons so rare concepts never enter aggregates
  const evalDomainConcepts = (refMap, synMap, nRef, nSyn) => {
    const safeRef = new Map([...refMap.entries()].filter(([, c]) => minCellCount <= 0 || c >= minCellCount));
    const safeSyn = new Map([...synMap.entries()].filter(([, c]) => minCellCount <= 0 || c >= minCellCount));
    const topRef = [...safeRef.entries()].sort((a, b) => b[1] - a[1]).slice(0, topConcepts).map(([c]) => c);
    const topSyn = [...safeSyn.entries()].sort((a, b) => b[1] - a[1]).slice(0, topConcepts).map(([c]) => c);
    const setRef = new Set(topRef);
    const setSyn = new Set(topSyn);
    const union = new Set([...setRef, ...setSyn]);
    const shared = [...setRef].filter(c => setSyn.has(c));
    const jaccard = union.size > 0 ? shared.length / union.size : null;

    const allShared = [...safeRef.keys()].filter(c => safeSyn.has(c));
    const refP = allShared.map(c => (safeRef.get(c) ?? 0) / Math.max(1, nRef));
    const synP = allShared.map(c => (safeSyn.get(c) ?? 0) / Math.max(1, nSyn));
    const spearman = allShared.length >= 3 ? spearmanCorr(refP, synP) : null;
    const mapePp = allShared.length > 0
      ? (allShared.reduce((acc, _, i) => acc + Math.abs(refP[i] - synP[i]) * 100, 0) / allShared.length)
      : null;
    return { jaccard, sharedCount: shared.length, allSharedCount: allShared.length, spearman, mapePp };
  };

  const condEval = evalDomainConcepts(ref.condFreq, syn.condFreq, ref.n, syn.n);
  const drugEval = evalDomainConcepts(ref.drugFreq, syn.drugFreq, ref.n, syn.n);

  // 2. Joint Correlation Matrix Preservation (exclude concepts with < minCellCount persons)
  const sharedConds = [...ref.condFreq.keys()]
    .filter(c => (minCellCount <= 0 || (ref.condFreq.get(c) >= minCellCount && (syn.condFreq.get(c) ?? 0) >= minCellCount)) && syn.condFreq.has(c))
    .sort((a, b) => (ref.condFreq.get(b) + syn.condFreq.get(b)) - (ref.condFreq.get(a) + syn.condFreq.get(a)))
    .slice(0, 6);

  const buildFeatureColumns = (recs) => {
    const cols = [
      recs.map(r => r.age ?? 0),
      recs.map(r => (r.gender === 8532 ? 1 : 0)),
      recs.map(r => Math.log1p(Math.max(0, r.obsDays))),
      recs.map(r => Math.log1p(r.visits)),
      recs.map(r => Math.log1p(r.conds)),
      recs.map(r => Math.log1p(r.drugs)),
      recs.map(r => Math.log1p(r.procs)),
    ];
    for (const c of sharedConds) {
      cols.push(recs.map(r => (r.condConcepts.has(c) ? 1 : 0)));
    }
    return cols;
  };

  const refCols = buildFeatureColumns(ref.records);
  const synCols = buildFeatureColumns(syn.records);
  let corrDiffSum = 0;
  let corrSqSum = 0;
  let corrPairs = 0;
  for (let a = 0; a < refCols.length; a += 1) {
    for (let b = a + 1; b < refCols.length; b += 1) {
      const r1 = pearsonCorr(refCols[a], refCols[b]);
      const r2 = pearsonCorr(synCols[a], synCols[b]);
      if (r1 !== null && r2 !== null) {
        const d = Math.abs(r1 - r2);
        corrDiffSum += d;
        corrSqSum += d * d;
        corrPairs += 1;
      }
    }
  }
  const macd = corrPairs > 0 ? corrDiffSum / corrPairs : null;
  const frobRmse = corrPairs > 0 ? Math.sqrt(corrSqSum / corrPairs) : null;

  // 3. Privacy / Memorization Risk: Exact QI matches + Standardized DCR / NNDR
  const privacyAllowed = ref.n >= Math.max(minCellCount, 10) && syn.n >= Math.max(minCellCount, 10);

  const qiSignature = (r) => {
    const ageBin = r.age !== null ? Math.floor(r.age / 5) * 5 : 'NA';
    const topC = [...r.condConcepts].sort().slice(0, 3).join('|');
    return `${ageBin}:${r.gender}:${topC}`;
  };
  const refQiSet = new Set(ref.records.map(qiSignature));
  let exactQiMatches = 0;
  for (const r of syn.records) {
    if (refQiSet.has(qiSignature(r))) exactQiMatches += 1;
  }
  const qiMatchSup = !privacyAllowed
    || isSuppressedCount(exactQiMatches, minCellCount)
    || isSuppressedCount(syn.n - exactQiMatches, minCellCount);
  const exactQiRatePct = (syn.n > 0 && !qiMatchSup) ? (exactQiMatches / syn.n) * 100 : null;

  // Standardized feature matrix for DCR / NNDR & Propensity Discriminator
  const rawVec = (r) => [
    r.age ?? 50,
    r.gender === 8532 ? 1 : 0,
    Math.log1p(Math.max(0, r.obsDays)),
    Math.log1p(r.visits),
    Math.log1p(r.conds),
    Math.log1p(r.drugs),
    Math.log1p(r.procs),
  ];
  const refRawMat = ref.records.map(rawVec);
  const synRawMat = syn.records.map(rawVec);
  const featDim = 7;
  // M6: Clinical minimum scale floors for [age(yr), female(0/1), log1p(obsDays), log1p(visits), log1p(conds), log1p(drugs), log1p(procs)].
  // Prevents near-degenerate reference features (e.g. GiBleed age sd=0.027 from a single outlier) from blowing up DCR
  // or letting a +1-year shifted copy of the reference cohort pass DCR as "far away".
  const MIN_DCR_FEATURE_SCALE = [10, 0.25, 0.5, 0.5, 0.5, 0.5, 0.5];
  const refMean = new Float64Array(featDim);
  const refScale = new Float64Array(featDim);
  const activeDims = [];
  for (let j = 0; j < featDim; j += 1) {
    let sum = 0;
    for (let i = 0; i < refRawMat.length; i += 1) sum += refRawMat[i][j];
    refMean[j] = sum / Math.max(1, refRawMat.length);
    let sq = 0;
    for (let i = 0; i < refRawMat.length; i += 1) {
      const d = refRawMat[i][j] - refMean[j];
      sq += d * d;
    }
    const sd = Math.sqrt(sq / Math.max(1, refRawMat.length - 1));
    refScale[j] = Math.max(sd, MIN_DCR_FEATURE_SCALE[j]);
    activeDims.push(j);
  }
  const standardizeActive = (mat) => mat.map(row => activeDims.map(j => (row[j] - refMean[j]) / refScale[j]));
  // For propensity discriminator, standardize using pooled SD across ref + syn so non-constant synthetic shifts remain detectable
  const pooledMat = [...refRawMat, ...synRawMat];
  const pooledDims = [];
  const pooledMean = new Float64Array(featDim);
  const pooledSd = new Float64Array(featDim);
  for (let j = 0; j < featDim; j += 1) {
    let sum = 0;
    for (let i = 0; i < pooledMat.length; i += 1) sum += pooledMat[i][j];
    pooledMean[j] = sum / Math.max(1, pooledMat.length);
    let sq = 0;
    for (let i = 0; i < pooledMat.length; i += 1) {
      const d = pooledMat[i][j] - pooledMean[j];
      sq += d * d;
    }
    const sd = Math.sqrt(sq / Math.max(1, pooledMat.length - 1));
    pooledSd[j] = sd;
    if (sd >= 1e-3) pooledDims.push(j);
  }
  const standardizePooled = (mat) => mat.map(row => pooledDims.map(j => (row[j] - pooledMean[j]) / pooledSd[j]));

  const refStd = standardizeActive(refRawMat);
  const synStd = standardizeActive(synRawMat);
  const refDiscAll = standardizePooled(refRawMat);
  const synDiscAll = standardizePooled(synRawMat);

  let medianDcrSyn = null;
  let p5DcrSyn = null;
  let medianDcrRefBase = null;
  let dcrRatio = null;
  let medianNndr = null;

  if (privacyAllowed && activeDims.length > 0) {
    // Search against the full reference pool (capped at 5,000 for browser latency) so memorized copies
    // are not missed by reference subsampling, while querying maxSample records from both syn and ref.
    const refPool = deterministicSubsample(refStd, Math.max(maxSample, 5000), 101);
    const refQueryCount = Math.min(refPool.length, maxSample);
    const synSub = deterministicSubsample(synStd, maxSample, 202);
    const euclid = (u, v) => {
      let s = 0;
      for (let k = 0; k < u.length; k += 1) {
        const d = u[k] - v[k];
        s += d * d;
      }
      return Math.sqrt(s);
    };

    const synDcr = [];
    const synNndr = [];
    for (let i = 0; i < synSub.length; i += 1) {
      let d1 = Infinity;
      let d2 = Infinity;
      for (let j = 0; j < refPool.length; j += 1) {
        const d = euclid(synSub[i], refPool[j]);
        if (d < d1) {
          d2 = d1;
          d1 = d;
        } else if (d < d2) {
          d2 = d;
        }
      }
      synDcr.push(d1);
      synNndr.push(d2 > 1e-9 ? d1 / d2 : 1);
    }
    const refBaseDcr = [];
    for (let i = 0; i < refQueryCount; i += 1) {
      let d1 = Infinity;
      for (let j = 0; j < refPool.length; j += 1) {
        if (i === j) continue;
        const d = euclid(refPool[i], refPool[j]);
        if (d < d1) d1 = d;
      }
      refBaseDcr.push(d1);
    }
    synDcr.sort((a, b) => a - b);
    synNndr.sort((a, b) => a - b);
    refBaseDcr.sort((a, b) => a - b);

    medianDcrSyn = quantileSorted(synDcr, 0.5);
    p5DcrSyn = quantileSorted(synDcr, 0.05);
    medianDcrRefBase = quantileSorted(refBaseDcr, 0.5);
    dcrRatio = medianDcrSyn / Math.max(medianDcrRefBase, 1e-6);
    medianNndr = quantileSorted(synNndr, 0.5);
  }

  // 4. Downstream Utility: Held-Out Propensity Discriminator AUROC (shuffled split) & Snoke et al. (2018) in-sample pMSE ratio
  let discAuroc = null;
  let pmse = null;
  let pmseRatio = null;

  // deterministicSubsample shuffles via Mulberry32 so sorted input files never bias the 70/30 split (H4)
  const refDisc = deterministicSubsample(refDiscAll, maxSample, 303);
  const synDisc = deterministicSubsample(synDiscAll, maxSample, 404);
  const minClassTest = Math.max(minCellCount, 5);
  const nRefTest = Math.floor(refDisc.length * 0.3);
  const nSynTest = Math.floor(synDisc.length * 0.3);

  if (nRefTest >= minClassTest && nSynTest >= minClassTest && pooledDims.length > 0) {
    const trainX = [];
    const trainY = [];
    const testX = [];
    const testY = [];
    const allX = [];
    const allY = [];
    const refTrainEnd = refDisc.length - nRefTest;
    const synTrainEnd = synDisc.length - nSynTest;

    for (let i = 0; i < refDisc.length; i += 1) {
      const row = [1, ...refDisc[i]];
      allX.push(row);
      allY.push(0);
      if (i < refTrainEnd) { trainX.push(row); trainY.push(0); }
      else { testX.push(row); testY.push(0); }
    }
    for (let i = 0; i < synDisc.length; i += 1) {
      const row = [1, ...synDisc[i]];
      allX.push(row);
      allY.push(1);
      if (i < synTrainEnd) { trainX.push(row); trainY.push(1); }
      else { testX.push(row); testY.push(1); }
    }

    const betaHeldOut = fitL2Logistic(trainX, trainY, 1.0);
    const testPreds = predictLogistic(testX, betaHeldOut);
    discAuroc = computeAuc(testY, testPreds);

    // Asymptotic in-sample pMSE ratio (near-unpenalized logistic fit on combined cohort; E[ratio] ≈ 1.0 under null)
    const betaFull = fitL2Logistic(allX, allY, 1e-4, 35);
    const fullPreds = predictLogistic(allX, betaFull);
    const cFull = synDisc.length / allX.length;
    let sqErr = 0;
    for (let i = 0; i < fullPreds.length; i += 1) {
      const d = fullPreds[i] - cFull;
      sqErr += d * d;
    }
    pmse = sqErr / allX.length;
    // Standard asymptotic in-sample null expectation for two independent samples: E[pMSE] = d * c * (1 - c) / N
    const nullPmse = (pooledDims.length * (1 - cFull) * cFull) / Math.max(1, allX.length);
    pmseRatio = nullPmse > 1e-12 ? pmse / nullPmse : null;
  }

  // Normalized 0–100% scorecard metrics
  const ageScore = ageStats.ks !== null ? Math.max(0, (1 - ageStats.ks) * 100) : null;
  const genderScore = genderDist.tvd !== null ? Math.max(0, (1 - genderDist.tvd) * 100) : null;
  const obsScore = obsStats.ks !== null ? Math.max(0, (1 - obsStats.ks) * 100) : null;
  const corrScore = macd !== null ? Math.max(0, (1 - macd) * 100) : null;
  const privacyScore = dcrRatio !== null ? Math.min(100, Math.max(0, dcrRatio * 100)) : null;
  const indistScore = discAuroc !== null ? Math.max(0, (1 - 2 * Math.abs(discAuroc - 0.5)) * 100) : null;

  const fmt = (v, digits = 3) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits));

  const metricRows = [
    ['Marginal Fidelity', 'Age at index — KS statistic (lower is better)', pairTooSmall ? '[suppressed]' : fmt(ageStats.ks, 3), '< 0.15', ageStats.ks !== null && ageStats.ks < 0.15 ? 'PASS' : 'REVIEW', `1-Wasserstein = ${pairTooSmall ? '[suppressed]' : fmt(ageStats.w1, 1)} yrs; JSD = ${pairTooSmall ? '[suppressed]' : fmt(ageJsd.jsd, 3)}`],
    ['Marginal Fidelity', 'Gender distribution — TVD (lower is better)', pairTooSmall ? '[suppressed]' : fmt(genderDist.tvd, 3), '< 0.10', genderDist.tvd !== null && genderDist.tvd < 0.10 ? 'PASS' : 'REVIEW', `JSD = ${pairTooSmall ? '[suppressed]' : fmt(genderDist.jsd, 3)}`],
    ['Marginal Fidelity', 'Observation duration — KS statistic', pairTooSmall ? '[suppressed]' : fmt(obsStats.ks, 3), '< 0.20', obsStats.ks !== null && obsStats.ks < 0.20 ? 'PASS' : 'REVIEW', `1-Wasserstein = ${pairTooSmall ? '[suppressed]' : fmt(obsStats.w1, 0)} days`],
    ['Domain Coverage', `Top-${topConcepts} Conditions — Jaccard overlap`, pairTooSmall ? '[suppressed]' : fmt(condEval.jaccard, 3), '> 0.30', condEval.jaccard !== null && condEval.jaccard >= 0.30 ? 'PASS' : 'REVIEW', `Shared concepts=${suppressSmallCell(condEval.allSharedCount, minCellCount)}; Spearman rho=${pairTooSmall ? '[suppressed]' : fmt(condEval.spearman, 3)}`],
    ['Domain Coverage', `Top-${topConcepts} Drugs — Jaccard overlap`, pairTooSmall ? '[suppressed]' : fmt(drugEval.jaccard, 3), '> 0.30', drugEval.jaccard !== null && drugEval.jaccard >= 0.30 ? 'PASS' : 'REVIEW', `Shared concepts=${suppressSmallCell(drugEval.allSharedCount, minCellCount)}; Spearman rho=${pairTooSmall ? '[suppressed]' : fmt(drugEval.spearman, 3)}`],
    ['Joint Structure', 'Correlation matrix — Mean Abs Diff (MACD)', pairTooSmall ? '[suppressed]' : fmt(macd, 3), '< 0.10', macd !== null && macd < 0.10 ? 'PASS' : 'REVIEW', `Pairs evaluated=${corrPairs}; RMSE=${pairTooSmall ? '[suppressed]' : fmt(frobRmse, 3)}`],
    ['Privacy Risk', 'Exact quasi-identifier match rate (%)', qiMatchSup ? '[suppressed]' : `${exactQiRatePct.toFixed(2)}%`, '< 1.0%', exactQiRatePct !== null && exactQiRatePct < 1.0 ? 'PASS' : (qiMatchSup ? 'SUPPRESSED' : 'WARNING'), '5-yr age band + sex + top-3 conditions signature'],
    ['Privacy Risk', 'DCR Privacy Ratio (Syn→Ref / Ref→Ref baseline)', privacyAllowed ? fmt(dcrRatio, 3) : '[suppressed]', '>= 0.90', dcrRatio !== null && dcrRatio >= 0.90 ? 'PASS' : (privacyAllowed ? 'WARNING' : 'SUPPRESSED'), privacyAllowed ? `Median DCR Syn=${fmt(medianDcrSyn, 3)} (P5=${fmt(p5DcrSyn, 3)}), Ref baseline=${fmt(medianDcrRefBase, 3)}; NNDR=${fmt(medianNndr, 3)}` : 'Cohort below minimum privacy sample size'],
    ['Analytic Utility', 'Held-out Propensity Discriminator AUROC (0.50 = ideal)', discAuroc !== null ? fmt(discAuroc, 3) : '[suppressed]', '0.45 – 0.65 (pMSE ratio ≤ 3.0)', discAuroc !== null && discAuroc >= 0.45 && discAuroc <= 0.65 && (pmseRatio === null || pmseRatio <= 3.0) ? 'PASS' : (discAuroc === null ? 'SUPPRESSED' : 'REVIEW'), discAuroc !== null ? `In-sample pMSE=${fmt(pmse, 4)}; pMSE ratio=${fmt(pmseRatio, 2)}` : 'Test split below minimum cell count'],
  ];

  const chartItems = [
    { label: 'Age Fidelity (1-KS)', value: !pairTooSmall && ageScore !== null ? Number(ageScore.toFixed(1)) : null },
    { label: 'Gender Fidelity (1-TVD)', value: !pairTooSmall && genderScore !== null ? Number(genderScore.toFixed(1)) : null },
    { label: 'Obs. Span Fidelity', value: !pairTooSmall && obsScore !== null ? Number(obsScore.toFixed(1)) : null },
    { label: 'Correlation Fidelity', value: !pairTooSmall && corrScore !== null ? Number(corrScore.toFixed(1)) : null },
    { label: 'Privacy DCR Safety', value: privacyAllowed && privacyScore !== null ? Number(privacyScore.toFixed(1)) : null },
    { label: 'Indistinguishability', value: indistScore !== null ? Number(indistScore.toFixed(1)) : null },
  ].filter(item => item.value !== null);

  const headers = ['dimension', 'metric', 'value', 'target_guideline', 'status', 'details'];
  const evalPacket = {
    referenceLabel: pair.refLabel,
    syntheticLabel: pair.synLabel,
    referencePersons: suppressSmallCell(ref.n, minCellCount),
    syntheticPersons: suppressSmallCell(syn.n, minCellCount),
    marginalFidelity: pairTooSmall ? '[suppressed]' : {
      ageKs: ageStats.ks,
      ageWassersteinYears: ageStats.w1,
      ageJsd: ageJsd.jsd,
      genderTvd: genderDist.tvd,
      genderJsd: genderDist.jsd,
      obsDaysKs: obsStats.ks,
      obsDaysWasserstein: obsStats.w1,
      conditionJaccard: condEval.jaccard,
      conditionSpearman: condEval.spearman,
      drugJaccard: drugEval.jaccard,
      drugSpearman: drugEval.spearman,
    },
    correlationFidelity: pairTooSmall ? '[suppressed]' : { macd, frobRmse, pairs: corrPairs },
    privacyRisk: privacyAllowed
      ? {
          exactQiMatchRatePct: qiMatchSup ? '[suppressed]' : Number(exactQiRatePct.toFixed(2)),
          medianDcrSynToRef: medianDcrSyn,
          p5DcrSynToRef: p5DcrSyn,
          medianDcrRefBaseline: medianDcrRefBase,
          dcrPrivacyRatio: dcrRatio,
          medianNndr,
        }
      : '[suppressed]',
    utility: discAuroc !== null
      ? { discriminatorAuroc: discAuroc, pmse, snokePmseRatio: pmseRatio }
      : '[suppressed]',
    minCellCount,
  };

  return {
    headers,
    rows: metricRows,
    count: metricRows.length,
    csv: toCsv(headers, metricRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, metricRows, { spreadsheetSafe: false }),
    evalJson: `${JSON.stringify(evalPacket, null, 2)}\n`,
    stats: {
      'Reference vs Synthetic': `${suppressSmallCell(ref.n, minCellCount)} vs ${suppressSmallCell(syn.n, minCellCount)} persons`,
      'Age KS / W1': pairTooSmall ? '[suppressed]' : `${fmt(ageStats.ks, 3)} / ${fmt(ageStats.w1, 1)} y`,
      'Gender TVD': pairTooSmall ? '[suppressed]' : fmt(genderDist.tvd, 3),
      'Corr. MACD': pairTooSmall ? '[suppressed]' : fmt(macd, 3),
      'Privacy DCR Ratio': privacyAllowed ? fmt(dcrRatio, 2) : '[suppressed]',
      'Discriminator AUROC': discAuroc !== null ? fmt(discAuroc, 3) : '[suppressed]',
    },
    details: evalPacket,
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Synthetic OMOP evaluation scorecard (${pair.refLabel} vs ${pair.synLabel})`,
          xLabel: 'Score (0–100%, higher is better)',
          items: chartItems,
        }
      : null,
    note: `Evaluated synthetic OMOP CDM (${pair.synLabel}) against reference CDM (${pair.refLabel}) across marginal fidelity (KS/Wasserstein/TVD/JSD), joint correlation MACD, standardized nearest-neighbor privacy (DCR/NNDR vs internal holdout baseline), and held-out propensity discriminability (AUROC/Snoke pMSE). Small-cell suppression (<${minCellCount}) enforced with zero patient identifiers emitted.`,
  };
}
