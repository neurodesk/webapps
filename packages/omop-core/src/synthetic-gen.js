import { strToU8, zipSync } from 'fflate';
import { tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { OMOP_TABLES } from './schema.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormalRng(rng) {
  let spare = null;
  return () => {
    if (spare !== null) {
      const out = spare;
      spare = null;
      return out;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rng();
    while (v <= 1e-12) v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    const theta = 2 * Math.PI * v;
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
}

// Standard normal CDF (Abramowitz & Stegun 7.1.26, max error < 1.5e-7)
function normalCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

// Inverse standard normal CDF (Acklam rational approximation, max error < 1.15e-9)
function normalInvCdf(pRaw) {
  const p = Math.min(1 - 1e-12, Math.max(1e-12, pRaw));
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

function midranks(values) {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Float64Array(values.length);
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

function choleskyDecompose(mat) {
  const d = mat.length;
  const L = Array.from({ length: d }, () => new Float64Array(d));
  for (let i = 0; i < d; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = mat[i][j];
      for (let k = 0; k < j; k += 1) sum -= L[i][k] * L[j][k];
      if (i === j) {
        L[i][j] = Math.sqrt(Math.max(1e-9, sum));
      } else {
        L[i][j] = sum / L[j][j];
      }
    }
  }
  return L;
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const clamped = Math.min(1, Math.max(0, q));
  const pos = (sorted.length - 1) * clamped;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Build a privacy-smoothed empirical quantile table (bins of >= binSize observations,
 * trimmed at safe outer quantiles so extreme single-person outliers cannot be reproduced).
 */
function buildSmoothedQuantileTable(values, minCellCount) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { knots: [0, 0] };
  const n = sorted.length;
  const safeTail = minCellCount > 0 ? Math.min(0.45, Math.max(1, minCellCount) / n) : 0;
  const numKnots = Math.max(2, Math.min(25, Math.floor(n / Math.max(minCellCount, 4)) + 1));
  const knots = [];
  for (let k = 0; k < numKnots; k += 1) {
    const frac = k / (numKnots - 1);
    const q = safeTail + frac * (1 - 2 * safeTail);
    knots.push(quantileSorted(sorted, q));
  }
  return { knots };
}

function sampleFromQuantileTable(table, u) {
  const { knots } = table;
  if (!knots.length) return 0;
  if (knots.length === 1) return knots[0];
  const clamped = Math.min(1, Math.max(0, u));
  const pos = clamped * (knots.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(knots.length - 1, lo + 1);
  return knots[lo] + (knots[hi] - knots[lo]) * (pos - lo);
}

function formatUtcDate(epochMs) {
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return '2020-01-01';
  return d.toISOString().slice(0, 10);
}

function dateMsFromYear(yr, month = 6, day = 15) {
  return Date.UTC(yr, month - 1, day);
}

function floorUtcDayMs(epochMs) {
  return Math.floor(epochMs / 86400000) * 86400000;
}

function ageBandLabel(age) {
  if (!Number.isFinite(age)) return 'AGE_BAND//UNKNOWN';
  const clamped = Math.max(0, Math.min(89, Math.floor(age)));
  if (clamped >= 80) return 'AGE_BAND//80_89';
  const dec = Math.floor(clamped / 10) * 10;
  return `AGE_BAND//${dec}_${dec + 9}`;
}

function ageStratumKey(age) {
  if (!Number.isFinite(age)) return 'all';
  if (age < 40) return 'young';
  if (age < 65) return 'mid';
  return 'older';
}

function timeGapToken(gapDays) {
  if (gapDays <= 0) return null;
  if (gapDays <= 1) return 'TIME_GAP//1D';
  if (gapDays <= 7) return 'TIME_GAP//1W';
  if (gapDays <= 30) return 'TIME_GAP//1M';
  if (gapDays <= 90) return 'TIME_GAP//3M';
  if (gapDays <= 180) return 'TIME_GAP//6M';
  if (gapDays <= 365) return 'TIME_GAP//1Y';
  return 'TIME_GAP//2Y+';
}

function pickWeighted(items, rng) {
  if (!items?.length) return null;
  const r = rng() * items[items.length - 1].cumWeight;
  let lo = 0;
  let hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].cumWeight < r) lo = mid + 1;
    else hi = mid;
  }
  return items[lo];
}

function buildWeightedTable(countsMap, minCellCount, maxItems = 250) {
  const filtered = [...countsMap.entries()]
    .filter(([cid, cnt]) => cid > 0 && (minCellCount <= 0 || cnt >= minCellCount))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, maxItems);
  let cum = 0;
  return filtered.map(([conceptId, weight]) => {
    cum += weight;
    return { conceptId, weight, cumWeight: cum };
  });
}

function pickWeightedDiscrete(countsMap, minCellCount, fallbackVal, rng) {
  const entries = [...countsMap.entries()]
    .filter(([, cnt]) => minCellCount <= 0 || cnt >= minCellCount)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  if (!entries.length) return fallbackVal;
  const total = entries.reduce((acc, [, c]) => acc + c, 0);
  let r = rng() * total;
  for (const [val, cnt] of entries) {
    r -= cnt;
    if (r <= 0) return val;
  }
  return entries[entries.length - 1][0];
}

const NOISE_SIGMAS = {
  low: 0.15,
  medium: 0.35,
  high: 0.7,
};

/**
 * Privacy-Preserving Synthetic OMOP CDM Generator & MEDS/ETHOS Clinical Event Tokenizer.
 *
 * Fits a 7-dimensional regularized Gaussian copula over reference demographics and clinical
 * utilization counts (using smoothed, tail-trimmed empirical marginals and configurable Gaussian
 * noise), samples age-stratified clinical concepts filtered to >= minCellCount reference patients,
 * enforces strict temporal validity (birth <= obs_start <= events <= obs_end <= death), samples
 * solely from aggregate k-filtered distributions (zero individual-row rejection oracles), and exports:
 *   1. A schema-valid OMOP CDM v5.4 or v5.5 ZIP archive (ready for omop-synthetic-eval / omop-sketch)
 *   2. MEDS v0.3 / ETHOS-style clinical event token sequences (JSONL) + token vocabulary (JSON)
 */
export function runSyntheticGen(bundle, params = {}) {
  const { tables } = bundle;
  if (!tables?.person?.rows?.length) {
    throw new Error('Load an OMOP CDM ZIP or CSV bundle containing a non-empty person table.');
  }

  const rawMinCell = Number(params.minCellCount ?? 5);
  const minCellCount = Number.isFinite(rawMinCell) ? Math.max(0, Math.min(500, Math.floor(rawMinCell))) : 5;
  const targetCdmVersion = String(params.targetCdmVersion ?? '5.5') === '5.4' ? '5.4' : '5.5';
  const rawNoiseKey = String(params.privacyNoise ?? 'medium');
  const privacyNoiseKey = Object.hasOwn(NOISE_SIGMAS, rawNoiseKey) ? rawNoiseKey : 'medium';
  const noiseSigma = NOISE_SIGMAS[privacyNoiseKey];
  const rawMaxTokens = Number(params.maxTokensPerPatient ?? 64);
  const maxTokensPerPatient = Number.isFinite(rawMaxTokens) ? Math.max(8, Math.min(256, Math.floor(rawMaxTokens))) : 64;
  const rawSeed = Number(params.seed ?? 2026);
  const seed = Number.isFinite(rawSeed) ? (Math.floor(rawSeed) >>> 0) : 2026;

  // 1. Profile reference person demographics & observation periods (in-memory only; zero identifiers emitted)
  const pAcc = tableAccessor(tables.person);
  const persons = new Map();
  const genderCounts = new Map();
  const raceCounts = new Map();
  const ethnicityCounts = new Map();

  for (const row of pAcc.rows) {
    const pidRaw = pAcc.get(row, 'person_id');
    if (pidRaw === null || pidRaw === undefined || pidRaw === '') continue;
    const pid = String(pidRaw);
    const yob = Number(pAcc.get(row, 'year_of_birth'));
    const gender = Number(pAcc.get(row, 'gender_concept_id') ?? 0);
    const race = Number(pAcc.get(row, 'race_concept_id') ?? 0);
    const eth = Number(pAcc.get(row, 'ethnicity_concept_id') ?? 0);
    const safeGender = Number.isFinite(gender) ? Math.trunc(gender) : 0;
    const safeRace = Number.isFinite(race) ? Math.trunc(race) : 0;
    const safeEth = Number.isFinite(eth) ? Math.trunc(eth) : 0;
    persons.set(pid, {
      yob: Number.isFinite(yob) && yob >= 1850 && yob <= 2300 ? Math.trunc(yob) : null,
      gender: safeGender,
      race: safeRace,
      eth: safeEth,
      obsStartMs: null,
      obsDays: 0,
      visits: 0,
      conds: 0,
      drugs: 0,
      procs: 0,
      meas: 0,
      died: false,
    });
    genderCounts.set(safeGender, (genderCounts.get(safeGender) ?? 0) + 1);
    raceCounts.set(safeRace, (raceCounts.get(safeRace) ?? 0) + 1);
    ethnicityCounts.set(safeEth, (ethnicityCounts.get(safeEth) ?? 0) + 1);
  }

  const refN = persons.size;
  const minSafeCohort = Math.max(minCellCount, 10);
  if (refN < minSafeCohort) {
    throw new Error(`Reference cohort has too few persons (${refN}; minimum ${minSafeCohort} required for privacy-safe synthesis).`);
  }

  const rawTargetN = Number(params.targetPersons ?? 0);
  const targetN = (Number.isFinite(rawTargetN) && rawTargetN > 0)
    ? Math.max(20, Math.min(5000, Math.floor(rawTargetN)))
    : Math.max(20, Math.min(5000, refN));

  // Observation periods (unioned days + earliest obs start)
  const obsPeriodsByPerson = new Map();
  if (tables.observation_period?.rows?.length) {
    const opAcc = tableAccessor(tables.observation_period);
    for (const row of opAcc.rows) {
      const pid = String(opAcc.get(row, 'person_id') ?? '');
      if (!persons.has(pid)) continue;
      const s = parseIsoDate(opAcc.get(row, 'observation_period_start_date'));
      const e = parseIsoDate(opAcc.get(row, 'observation_period_end_date'));
      if (s === null || e === null || e < s) continue;
      if (!obsPeriodsByPerson.has(pid)) obsPeriodsByPerson.set(pid, []);
      obsPeriodsByPerson.get(pid).push({ start: s, end: e });
    }
  }
  const obsStartDates = [];
  const obsEndDates = [];
  for (const [pid, intervals] of obsPeriodsByPerson.entries()) {
    intervals.sort((a, b) => a.start - b.start || a.end - b.end);
    const p = persons.get(pid);
    p.obsStartMs = intervals[0].start;
    obsStartDates.push(floorUtcDayMs(intervals[0].start));
    let totalDays = 0;
    let cs = intervals[0].start;
    let ce = intervals[0].end;
    let maxEnd = intervals[0].end;
    for (let i = 1; i < intervals.length; i += 1) {
      if (intervals[i].end > maxEnd) maxEnd = intervals[i].end;
      if (intervals[i].start <= ce) {
        if (intervals[i].end > ce) ce = intervals[i].end;
      } else {
        totalDays += daysBetween(cs, ce) + 1;
        cs = intervals[i].start;
        ce = intervals[i].end;
      }
    }
    totalDays += daysBetween(cs, ce) + 1;
    p.obsDays = Math.max(1, totalDays);
    obsEndDates.push(floorUtcDayMs(maxEnd));
  }

  // Mortality count (only synthesize deaths when both deaths and survivors >= minCellCount)
  let refDeathCount = 0;
  if (tables.death?.rows?.length) {
    const dAcc = tableAccessor(tables.death);
    for (const row of dAcc.rows) {
      const pid = String(dAcc.get(row, 'person_id') ?? '');
      const p = persons.get(pid);
      if (p && !p.died) {
        p.died = true;
        refDeathCount += 1;
      }
    }
  }
  const canSynthesizeDeaths = refDeathCount > 0
    && (minCellCount <= 0 || (refDeathCount >= minCellCount && (refN - refDeathCount) >= minCellCount));
  const deathRate = canSynthesizeDeaths ? refDeathCount / refN : 0;

  // Safe observation start & end date bounds using k-th order statistics (>= minCellCount distinct patients
  // at/beyond each bound). Always require >= 2*kBound distinct patients so both tail bounds remain k-anonymous;
  // smaller cohorts use the safe fixed fallback window instead of collapsing to a narrow empirical bound.
  obsStartDates.sort((a, b) => a - b);
  obsEndDates.sort((a, b) => a - b);
  const kBound = minCellCount > 0 ? minCellCount : 1;
  const hasSafeObsBounds = obsStartDates.length >= 2 * kBound && obsEndDates.length >= 2 * kBound;
  const startLowIdx = hasSafeObsBounds ? kBound - 1 : 0;
  const startHighIdx = hasSafeObsBounds ? obsStartDates.length - kBound : 0;
  const endHighIdx = hasSafeObsBounds ? obsEndDates.length - kBound : 0;

  const defaultStartMs = hasSafeObsBounds
    ? obsStartDates[Math.floor(obsStartDates.length / 2)]
    : dateMsFromYear(2015);
  const minSafeStartMs = hasSafeObsBounds ? obsStartDates[startLowIdx] : dateMsFromYear(2005, 1, 1);
  const maxSafeEndMs = hasSafeObsBounds
    ? Math.max(minSafeStartMs, obsEndDates[endHighIdx])
    : dateMsFromYear(2024, 12, 31);
  const maxSafeStartMs = hasSafeObsBounds
    ? Math.min(maxSafeEndMs, Math.max(minSafeStartMs, obsStartDates[startHighIdx]))
    : dateMsFromYear(2021, 12, 31);

  // Compute person-level age at index (Safe Harbor top-coded at 89)
  const personList = [];
  for (const [pid, p] of persons.entries()) {
    const refYear = p.obsStartMs !== null ? new Date(p.obsStartMs).getUTCFullYear() : new Date(defaultStartMs).getUTCFullYear();
    const rawAge = p.yob !== null ? refYear - p.yob : null;
    const age = (rawAge !== null && rawAge >= 0 && rawAge <= 120) ? Math.min(89, rawAge) : null;
    p.age = age;
    p.stratum = ageStratumKey(age);
    personList.push({ pid, p });
  }

  // Count domain events & learn privacy-filtered concept distributions (global + age-stratified)
  const domainSpecs = [
    { key: 'visits', table: 'visit_occurrence', conceptCol: 'visit_concept_id' },
    { key: 'conds', table: 'condition_occurrence', conceptCol: 'condition_concept_id' },
    { key: 'drugs', table: 'drug_exposure', conceptCol: 'drug_concept_id' },
    { key: 'procs', table: 'procedure_occurrence', conceptCol: 'procedure_concept_id' },
    { key: 'meas', table: 'measurement', conceptCol: 'measurement_concept_id' },
  ];

  // Track per-domain distinct patients per concept (patient-weighted, never raw row-weighted)
  const domainModels = {};
  const measValueStats = new Map(); // conceptId -> { byPerson: Map<pid, number[]>, unitPersons: Map<unitCid, Set> }
  const retainedDistinctConcepts = {};

  for (const dom of domainSpecs) {
    const tbl = tables[dom.table];
    const conceptPersons = new Map(); // cid -> Set(pid)
    const strataPersons = { young: new Map(), mid: new Map(), older: new Map() };

    if (tbl?.rows?.length) {
      const acc = tableAccessor(tbl);
      for (const row of acc.rows) {
        const pid = String(acc.get(row, 'person_id') ?? '');
        const p = persons.get(pid);
        if (!p) continue;
        p[dom.key] += 1;
        const cid = Number(acc.get(row, dom.conceptCol) ?? 0);
        if (!Number.isInteger(cid) || cid <= 0) continue;
        if (!conceptPersons.has(cid)) conceptPersons.set(cid, new Set());
        conceptPersons.get(cid).add(pid);
        if (p.stratum !== 'all') {
          const sp = strataPersons[p.stratum];
          if (!sp.has(cid)) sp.set(cid, new Set());
          sp.get(cid).add(pid);
        }
        if (dom.key === 'meas') {
          const val = Number(acc.get(row, 'value_as_number'));
          const unitCid = Number(acc.get(row, 'unit_concept_id') ?? 0);
          if (Number.isFinite(val)) {
            if (!measValueStats.has(cid)) {
              measValueStats.set(cid, { byPerson: new Map(), unitPersons: new Map() });
            }
            const st = measValueStats.get(cid);
            if (!st.byPerson.has(pid)) st.byPerson.set(pid, []);
            const pVals = st.byPerson.get(pid);
            if (pVals.length < 200) pVals.push(val);
            if (Number.isInteger(unitCid) && unitCid > 0) {
              if (!st.unitPersons.has(unitCid)) st.unitPersons.set(unitCid, new Set());
              st.unitPersons.get(unitCid).add(pid);
            }
          }
        }
      }
    }

    // Strict k-anonymity filter & per-patient weighting: keep only concepts in >= minCellCount distinct patients
    const safeGlobalCounts = new Map();
    for (const [cid, pSet] of conceptPersons.entries()) {
      if (minCellCount <= 0 || pSet.size >= minCellCount) {
        safeGlobalCounts.set(cid, pSet.size);
      }
    }
    const globalWeighted = buildWeightedTable(safeGlobalCounts, 0, 250);
    const strataWeighted = {};
    for (const stName of ['young', 'mid', 'older']) {
      const safeSt = new Map();
      for (const [cid, pSet] of strataPersons[stName].entries()) {
        if (safeGlobalCounts.has(cid) && (minCellCount <= 0 || pSet.size >= minCellCount)) {
          safeSt.set(cid, pSet.size);
        }
      }
      const w = buildWeightedTable(safeSt, 0, 200);
      strataWeighted[stName] = w.length >= 2 ? w : globalWeighted;
    }

    retainedDistinctConcepts[dom.table] = globalWeighted.length;
    domainModels[dom.key] = { globalWeighted, strataWeighted };
  }

  // Build privacy-smoothed per-patient numeric distributions for safe measurement concepts:
  // collapse to one median per distinct patient and require >= minCellCount distinct patients beyond each tail knot.
  const safeMeasDist = new Map();
  const minValPatients = minCellCount > 0 ? Math.max(5, 2 * minCellCount + 1) : 5;
  for (const [cid, st] of measValueStats.entries()) {
    const patientMedians = [];
    for (const vals of st.byPerson.values()) {
      if (!vals.length) continue;
      vals.sort((a, b) => a - b);
      patientMedians.push(quantileSorted(vals, 0.5));
    }
    if (patientMedians.length < minValPatients) continue;
    patientMedians.sort((a, b) => a - b);
    const lowIdx = minCellCount > 0 ? minCellCount : 0;
    const highIdx = minCellCount > 0 ? (patientMedians.length - 1 - minCellCount) : (patientMedians.length - 1);
    const trimmed = patientMedians.slice(lowIdx, highIdx + 1);
    const minSafe = trimmed[0];
    const maxSafe = trimmed[trimmed.length - 1];
    const q25 = quantileSorted(trimmed, 0.25);
    const q50 = quantileSorted(trimmed, 0.5);
    const q75 = quantileSorted(trimmed, 0.75);
    const iqr = Math.max(1e-6, q75 - q25);
    const sdRobust = iqr / 1.349;
    const unitPersonCounts = new Map([...st.unitPersons.entries()].map(([u, pSet]) => [u, pSet.size]));
    const unitCid = pickWeightedDiscrete(unitPersonCounts, minCellCount, 0, () => 0);
    safeMeasDist.set(cid, {
      q25,
      q50,
      q75,
      sdRobust,
      minSafe,
      maxSafe,
      unitCid,
    });
  }

  // Build reference concept name lookup (only safe retained concepts will be exported!)
  const conceptLookup = new Map();
  if (tables.concept?.rows?.length) {
    const cAcc = tableAccessor(tables.concept);
    for (const row of cAcc.rows) {
      const cid = Number(cAcc.get(row, 'concept_id'));
      if (!Number.isInteger(cid) || cid <= 0) continue;
      conceptLookup.set(cid, {
        concept_id: cid,
        concept_name: String(cAcc.get(row, 'concept_name') ?? `Concept ${cid}`),
        domain_id: String(cAcc.get(row, 'domain_id') ?? 'Unknown'),
        vocabulary_id: String(cAcc.get(row, 'vocabulary_id') ?? 'None'),
        concept_class_id: String(cAcc.get(row, 'concept_class_id') ?? 'Clinical Finding'),
        standard_concept: String(cAcc.get(row, 'standard_concept') ?? 'S'),
        concept_code: String(cAcc.get(row, 'concept_code') ?? String(cid)),
      });
    }
  }

  // 2. Fit 7D Regularized Gaussian Copula on [age, isFemale, log1p(obsDays), log1p(visits), log1p(conds), log1p(drugs), log1p(procs)]
  const validAges = personList.map(x => x.p.age).filter(Number.isFinite);
  const medianAge = validAges.length ? quantileSorted([...validAges].sort((a, b) => a - b), 0.5) : 50;
  const featDim = 7;
  const featCols = Array.from({ length: featDim }, () => new Float64Array(refN));
  const obsStartEpochs = [];
  const logMeasVals = [];

  for (let i = 0; i < refN; i += 1) {
    const { p } = personList[i];
    featCols[0][i] = p.age ?? medianAge;
    featCols[1][i] = p.gender === 8532 ? 1 : 0;
    featCols[2][i] = Math.log1p(Math.max(1, p.obsDays || 365));
    featCols[3][i] = Math.log1p(p.visits);
    featCols[4][i] = Math.log1p(p.conds);
    featCols[5][i] = Math.log1p(p.drugs);
    featCols[6][i] = Math.log1p(p.procs);
    if (p.obsStartMs !== null) obsStartEpochs.push(p.obsStartMs);
    logMeasVals.push(Math.log1p(p.meas));
  }

  // Normal-score transform per column (Blom's formula)
  const zCols = [];
  for (let j = 0; j < featDim; j += 1) {
    const ranks = midranks(Array.from(featCols[j]));
    const z = new Float64Array(refN);
    let mean = 0;
    for (let i = 0; i < refN; i += 1) {
      z[i] = normalInvCdf((ranks[i] - 0.375) / (refN + 0.25));
      mean += z[i];
    }
    mean /= refN;
    let sq = 0;
    for (let i = 0; i < refN; i += 1) {
      z[i] -= mean;
      sq += z[i] * z[i];
    }
    const sd = Math.sqrt(sq / Math.max(1, refN - 1));
    if (sd > 1e-8) {
      for (let i = 0; i < refN; i += 1) z[i] /= sd;
    } else {
      z.fill(0);
    }
    zCols.push(z);
  }

  // Shrinkage correlation matrix R_reg = (1 - shrink) * R + shrink * I
  const shrink = Math.min(0.45, 0.05 + 0.15 * noiseSigma);
  const corrMat = Array.from({ length: featDim }, () => new Float64Array(featDim));
  for (let a = 0; a < featDim; a += 1) {
    corrMat[a][a] = 1;
    for (let b = a + 1; b < featDim; b += 1) {
      let dot = 0;
      for (let i = 0; i < refN; i += 1) dot += zCols[a][i] * zCols[b][i];
      const r = Math.max(-0.98, Math.min(0.98, dot / Math.max(1, refN - 1)));
      const regR = r * (1 - shrink);
      corrMat[a][b] = regR;
      corrMat[b][a] = regR;
    }
  }
  const cholL = choleskyDecompose(corrMat);

  // Privacy-smoothed marginal quantile tables
  const ageTable = buildSmoothedQuantileTable(validAges.length ? validAges : [medianAge], minCellCount);
  const obsDaysTable = buildSmoothedQuantileTable(Array.from(featCols[2]), minCellCount);
  const visitsTable = buildSmoothedQuantileTable(Array.from(featCols[3]), minCellCount);
  const condsTable = buildSmoothedQuantileTable(Array.from(featCols[4]), minCellCount);
  const drugsTable = buildSmoothedQuantileTable(Array.from(featCols[5]), minCellCount);
  const procsTable = buildSmoothedQuantileTable(Array.from(featCols[6]), minCellCount);
  const measTable = buildSmoothedQuantileTable(logMeasVals, minCellCount);
  const obsStartTable = hasSafeObsBounds && obsStartEpochs.length
    ? buildSmoothedQuantileTable(obsStartEpochs, minCellCount)
    : { knots: [minSafeStartMs, maxSafeStartMs] };

  // Safe gender probability (respecting minCellCount on both sexes)
  const femCnt = genderCounts.get(8532) ?? 0;
  const maleCnt = genderCounts.get(8507) ?? 0;
  const femSafe = minCellCount <= 0 || femCnt >= minCellCount;
  const maleSafe = minCellCount <= 0 || maleCnt >= minCellCount;
  let pFemale = 0.5;
  let genderFallback = 0;
  if (femSafe && maleSafe && (femCnt + maleCnt) > 0) {
    pFemale = femCnt / (femCnt + maleCnt);
  } else if (femSafe && femCnt > 0) {
    pFemale = 1;
  } else if (maleSafe && maleCnt > 0) {
    pFemale = 0;
  } else {
    pFemale = -1; // emit 0
  }

  // 3. Synthesize N_syn OMOP CDM records + MEDS/ETHOS token sequences
  const rng = mulberry32(seed);
  const randNorm = makeNormalRng(rng);
  const normScale = 1 / Math.sqrt(1 + noiseSigma * noiseSigma);

  const personRows = [];
  const obsRows = [];
  const visitRows = [];
  const condRows = [];
  const drugRows = [];
  const procRows = [];
  const measRows = [];
  const deathRows = [];

  const usedConceptIds = new Set([8507, 8532, 32817, 9202]);
  const tokenCounts = new Map();
  const tokenMeta = new Map(); // token -> { domain, conceptId, name }
  const patientTokenSeqs = [];

  let nextVisitId = 1;
  let nextCondId = 1;
  let nextDrugId = 1;
  let nextProcId = 1;
  let nextMeasId = 1;

  const registerToken = (tok, domain, conceptId = null) => {
    tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
    if (!tokenMeta.has(tok)) {
      const cInfo = conceptId ? conceptLookup.get(conceptId) : null;
      tokenMeta.set(tok, {
        domain,
        conceptId,
        name: cInfo?.concept_name ?? tok,
      });
    }
  };

  const maxDomEvents = Math.max(40, Math.min(250, Math.floor(60000 / Math.max(1, targetN))));
  const maxAuxEvents = Math.max(30, Math.min(200, Math.floor(45000 / Math.max(1, targetN))));
  const capStats = {
    visit_occurrence: { cap: maxDomEvents, cappedPatients: 0, droppedEvents: 0 },
    condition_occurrence: { cap: maxDomEvents, cappedPatients: 0, droppedEvents: 0 },
    drug_exposure: { cap: maxDomEvents, cappedPatients: 0, droppedEvents: 0 },
    procedure_occurrence: { cap: maxAuxEvents, cappedPatients: 0, droppedEvents: 0 },
    measurement: { cap: maxAuxEvents, cappedPatients: 0, droppedEvents: 0 },
  };
  let anyCappedPatients = 0;

  for (let s = 1; s <= targetN; s += 1) {
    // Draw correlated Gaussian vector + independent privacy perturbation
    const g = new Float64Array(featDim);
    for (let j = 0; j < featDim; j += 1) g[j] = randNorm();
    const u = new Float64Array(featDim);
    for (let i = 0; i < featDim; i += 1) {
      let z = 0;
      for (let k = 0; k <= i; k += 1) z += cholL[i][k] * g[k];
      z = (z + noiseSigma * randNorm()) * normScale;
      u[i] = normalCdf(z);
    }

    // Demographics & observation window
    let synAge = Math.round(sampleFromQuantileTable(ageTable, u[0]) + randNorm() * noiseSigma * 2.0);
    synAge = Math.max(0, Math.min(89, synAge));
    // Reference encodes isFemale = 1 (upper tail of z/u[1]), so assign female on u[1] >= 1 - pFemale
    const synGender = pFemale < 0
      ? genderFallback
      : (pFemale <= 0 ? 8507 : (pFemale >= 1 ? 8532 : (u[1] >= 1 - pFemale ? 8532 : 8507)));
    const synRace = pickWeightedDiscrete(raceCounts, minCellCount, 0, rng);
    const synEth = pickWeightedDiscrete(ethnicityCounts, minCellCount, 0, rng);
    if (synGender > 0) usedConceptIds.add(synGender);
    if (synRace > 0) usedConceptIds.add(synRace);
    if (synEth > 0) usedConceptIds.add(synEth);

    const obsDays = Math.max(1, Math.min(89 * 365, Math.round(Math.expm1(sampleFromQuantileTable(obsDaysTable, u[2])))));
    const desiredSpanMs = (obsDays - 1) * 86400000;
    const rawStartMs = sampleFromQuantileTable(obsStartTable, rng());
    const jitterDaysMs = Math.round(randNorm() * noiseSigma * 90) * 86400000;
    let obsStartMs = floorUtcDayMs(Math.max(minSafeStartMs, Math.min(maxSafeStartMs, rawStartMs + jitterDaysMs)));
    // Preserve realistic observation durations without exceeding maxSafeEndMs by pulling start earlier within [minSafeStartMs, maxSafeStartMs]
    if (obsStartMs + desiredSpanMs > maxSafeEndMs) {
      obsStartMs = floorUtcDayMs(Math.max(minSafeStartMs, Math.min(maxSafeStartMs, maxSafeEndMs - desiredSpanMs)));
    }
    const obsStartDate = new Date(obsStartMs);
    const obsStartYear = obsStartDate.getUTCFullYear();
    const obsStartMonth = obsStartDate.getUTCMonth() + 1;
    const obsStartDay = obsStartDate.getUTCDate();

    const obsEndMs = floorUtcDayMs(Math.max(obsStartMs, Math.min(obsStartMs + desiredSpanMs, maxSafeEndMs)));
    const obsEndYear = new Date(obsEndMs).getUTCFullYear();

    // Enforce Safe Harbor age <= 89 at EVERY date through obs_end_date (and death_date) plus birth_date <= obs_start_date
    const finalBirthYear = Math.min(obsStartYear, Math.max(1900, obsEndYear - 89, obsStartYear - synAge));
    const effectiveStartAge = Math.max(0, Math.min(89, obsStartYear - finalBirthYear));
    let birthMonth;
    let birthDay;
    if (finalBirthYear === obsStartYear) {
      birthMonth = 1 + Math.floor(rng() * obsStartMonth);
      const maxBirthDay = birthMonth === obsStartMonth ? Math.min(28, obsStartDay) : 28;
      birthDay = 1 + Math.floor(rng() * Math.max(1, maxBirthDay));
    } else {
      birthMonth = 1 + Math.floor(rng() * 12);
      birthDay = 1 + Math.floor(rng() * 28);
    }

    const stratum = ageStratumKey(effectiveStartAge);
    let patientCapped = false;
    const applyDomainCap = (tableKey, rawCount) => {
      const info = capStats[tableKey];
      if (rawCount > info.cap) {
        info.cappedPatients += 1;
        info.droppedEvents += rawCount - info.cap;
        patientCapped = true;
        return info.cap;
      }
      return rawCount;
    };
    const nVisits = domainModels.visits.globalWeighted.length
      ? applyDomainCap('visit_occurrence', Math.max(0, Math.round(Math.expm1(sampleFromQuantileTable(visitsTable, u[3])))))
      : 0;
    const nConds = domainModels.conds.globalWeighted.length
      ? applyDomainCap('condition_occurrence', Math.max(0, Math.round(Math.expm1(sampleFromQuantileTable(condsTable, u[4])))))
      : 0;
    const nDrugs = domainModels.drugs.globalWeighted.length
      ? applyDomainCap('drug_exposure', Math.max(0, Math.round(Math.expm1(sampleFromQuantileTable(drugsTable, u[5])))))
      : 0;
    const nProcs = domainModels.procs.globalWeighted.length
      ? applyDomainCap('procedure_occurrence', Math.max(0, Math.round(Math.expm1(sampleFromQuantileTable(procsTable, u[6])))))
      : 0;
    const nMeas = domainModels.meas.globalWeighted.length
      ? applyDomainCap('measurement', Math.max(0, Math.round(Math.expm1(sampleFromQuantileTable(measTable, rng())))))
      : 0;
    if (patientCapped) anyCappedPatients += 1;

    // Sample condition concepts solely from the k-filtered stratum distribution (never querying individual reference rows)
    const condWeights = domainModels.conds.strataWeighted[stratum];
    const sampledCondCids = [];
    for (let k = 0; k < nConds; k += 1) {
      const picked = pickWeighted(condWeights, rng);
      if (picked) sampledCondCids.push(picked.conceptId);
    }

    personRows.push([
      String(s),
      String(synGender),
      String(finalBirthYear),
      String(birthMonth),
      String(birthDay),
      '',
      String(synRace),
      String(synEth),
      '',
      '',
      '',
      `SYN_${s}`,
      '',
      '0',
      '',
      '0',
      '',
      '0',
    ]);

    obsRows.push([
      String(s),
      String(s),
      formatUtcDate(obsStartMs),
      formatUtcDate(obsEndMs),
      '32817',
    ]);

    // Chronological clinical event list for MEDS/ETHOS tokenization
    const timelineEvents = [];
    const spanDays = Math.max(0, Math.round((obsEndMs - obsStartMs) / 86400000));
    const sampleDateMs = () => obsStartMs + Math.floor(rng() * (spanDays + 1)) * 86400000;

    // Visits
    const visitWeights = domainModels.visits.strataWeighted[stratum];
    const patientVisitSlots = [];
    for (let k = 0; k < nVisits; k += 1) {
      const picked = pickWeighted(visitWeights, rng);
      if (!picked) continue;
      const vMs = sampleDateMs();
      const vDate = formatUtcDate(vMs);
      const vid = nextVisitId;
      nextVisitId += 1;
      usedConceptIds.add(picked.conceptId);
      patientVisitSlots.push({ vid, ms: vMs });
      visitRows.push([
        String(vid),
        String(s),
        String(picked.conceptId),
        vDate,
        '',
        vDate,
        '',
        '32817',
        '',
        '',
        '',
        '0',
        '0',
        '',
        '0',
        '',
        '',
      ]);
      timelineEvents.push({ ms: vMs, domain: 'VISIT', conceptId: picked.conceptId, token: `VISIT//${picked.conceptId}` });
    }

    const pickNearestVisitId = (ms) => {
      if (!patientVisitSlots.length) return '';
      let best = patientVisitSlots[0];
      let bestDiff = Math.abs(best.ms - ms);
      for (let j = 1; j < patientVisitSlots.length; j += 1) {
        const diff = Math.abs(patientVisitSlots[j].ms - ms);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = patientVisitSlots[j];
        }
      }
      return bestDiff <= 30 * 86400000 ? String(best.vid) : '';
    };

    // Conditions
    for (const cid of sampledCondCids) {
      const eMs = sampleDateMs();
      const eDate = formatUtcDate(eMs);
      const id = nextCondId;
      nextCondId += 1;
      usedConceptIds.add(cid);
      condRows.push([
        String(id),
        String(s),
        String(cid),
        eDate,
        '',
        eDate,
        '',
        '32817',
        '0',
        '',
        '',
        pickNearestVisitId(eMs),
        '',
        '',
        '0',
        '',
      ]);
      timelineEvents.push({ ms: eMs, domain: 'CONDITION', conceptId: cid, token: `CONDITION//${cid}` });
    }

    // Drugs
    const drugWeights = domainModels.drugs.strataWeighted[stratum];
    for (let k = 0; k < nDrugs; k += 1) {
      const picked = pickWeighted(drugWeights, rng);
      if (!picked) continue;
      const eMs = sampleDateMs();
      const durDays = Math.min(90, Math.max(1, Math.round(7 + rng() * 23)));
      const endMs = Math.min(obsEndMs, eMs + (durDays - 1) * 86400000);
      const clippedDays = Math.max(1, Math.round((endMs - eMs) / 86400000) + 1);
      const id = nextDrugId;
      nextDrugId += 1;
      usedConceptIds.add(picked.conceptId);
      drugRows.push([
        String(id),
        String(s),
        String(picked.conceptId),
        formatUtcDate(eMs),
        '',
        formatUtcDate(endMs),
        '',
        '',
        '32817',
        '',
        '',
        '',
        String(clippedDays),
        '',
        '0',
        '',
        '',
        pickNearestVisitId(eMs),
        '',
        '',
        '0',
        '',
        '',
      ]);
      timelineEvents.push({ ms: eMs, domain: 'DRUG', conceptId: picked.conceptId, token: `DRUG//${picked.conceptId}` });
    }

    // Procedures
    const procWeights = domainModels.procs.strataWeighted[stratum];
    for (let k = 0; k < nProcs; k += 1) {
      const picked = pickWeighted(procWeights, rng);
      if (!picked) continue;
      const eMs = sampleDateMs();
      const eDate = formatUtcDate(eMs);
      const id = nextProcId;
      nextProcId += 1;
      usedConceptIds.add(picked.conceptId);
      procRows.push([
        String(id),
        String(s),
        String(picked.conceptId),
        eDate,
        '',
        eDate,
        '',
        '32817',
        '0',
        '1',
        '',
        pickNearestVisitId(eMs),
        '',
        '',
        '0',
        '',
      ]);
      timelineEvents.push({ ms: eMs, domain: 'PROCEDURE', conceptId: picked.conceptId, token: `PROCEDURE//${picked.conceptId}` });
    }

    // Measurements
    const measWeights = domainModels.meas.strataWeighted[stratum];
    for (let k = 0; k < nMeas; k += 1) {
      const picked = pickWeighted(measWeights, rng);
      if (!picked) continue;
      const eMs = sampleDateMs();
      const eDate = formatUtcDate(eMs);
      const id = nextMeasId;
      nextMeasId += 1;
      usedConceptIds.add(picked.conceptId);
      const dist = safeMeasDist.get(picked.conceptId);
      let valStr = '';
      let unitStr = '0';
      let qBin = '';
      if (dist) {
        const rawVal = dist.q50 + randNorm() * dist.sdRobust * (1 + noiseSigma);
        const val = Math.max(dist.minSafe, Math.min(dist.maxSafe, rawVal));
        valStr = val.toFixed(2);
        unitStr = String(dist.unitCid || 0);
        if (dist.unitCid > 0) usedConceptIds.add(dist.unitCid);
        qBin = val < dist.q25 ? '//Q1' : (val < dist.q50 ? '//Q2' : (val < dist.q75 ? '//Q3' : '//Q4'));
      }
      const mRow = [
        String(id),
        String(s),
        String(picked.conceptId),
        eDate,
        '',
        '',
        '32817',
        '0',
        valStr,
        '0',
        unitStr,
        '',
        '',
        '',
        pickNearestVisitId(eMs),
        '',
        '',
        '0',
        '',
        '',
        '',
        '',
        '',
      ];
      if (targetCdmVersion === '5.5') mRow.push('0'); // value_as_source_concept_id
      measRows.push(mRow);
      timelineEvents.push({
        ms: eMs,
        domain: 'MEASUREMENT',
        conceptId: picked.conceptId,
        token: `MEASUREMENT//${picked.conceptId}${qBin}`,
      });
    }

    // Optional death at obs_end_date (guarantees zero post-death events!)
    if (canSynthesizeDeaths && rng() < deathRate) {
      deathRows.push([
        String(s),
        formatUtcDate(obsEndMs),
        '',
        '32817',
        '0',
        '',
        '0',
      ]);
      timelineEvents.push({ ms: obsEndMs, domain: 'DEATH', conceptId: null, token: 'DEATH' });
    }

    // Build chronological MEDS / ETHOS token sequence for this synthetic patient
    timelineEvents.sort((a, b) => a.ms - b.ms || a.domain.localeCompare(b.domain));
    const seqTokens = ['BOS'];
    registerToken('BOS', 'SPECIAL');
    const sexTok = synGender === 8532 ? 'SEX//FEMALE' : (synGender === 8507 ? 'SEX//MALE' : 'SEX//OTHER');
    seqTokens.push(sexTok);
    registerToken(sexTok, 'DEMOGRAPHIC', synGender > 0 ? synGender : null);
    const ageTok = ageBandLabel(effectiveStartAge);
    seqTokens.push(ageTok);
    registerToken(ageTok, 'DEMOGRAPHIC');

    let prevMs = obsStartMs;
    for (const ev of timelineEvents) {
      if (seqTokens.length >= maxTokensPerPatient - 1) break;
      const gapDays = Math.max(0, Math.round((ev.ms - prevMs) / 86400000));
      const gTok = timeGapToken(gapDays);
      if (gTok && seqTokens.length < maxTokensPerPatient - 2) {
        seqTokens.push(gTok);
        registerToken(gTok, 'TIME_GAP');
      }
      seqTokens.push(ev.token);
      registerToken(ev.token, ev.domain, ev.conceptId);
      prevMs = ev.ms;
    }
    seqTokens.push('EOS');
    registerToken('EOS', 'SPECIAL');
    patientTokenSeqs.push({ subject_id: s, tokens: seqTokens });
  }

  // Assign deterministic vocabulary token IDs ordered by synthetic frequency
  const vocabEntries = [...tokenCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([token, count], idx) => {
      const meta = tokenMeta.get(token) ?? { domain: 'OTHER', conceptId: null, name: token };
      return {
        token_id: idx + 1,
        token,
        domain: meta.domain,
        concept_id: meta.conceptId,
        name: meta.name,
        synthetic_count: count,
      };
    });
  const tokenToId = new Map(vocabEntries.map(v => [v.token, v.token_id]));

  const medsJsonlLines = patientTokenSeqs.map(seq => JSON.stringify({
    subject_id: seq.subject_id,
    length: seq.tokens.length,
    token_ids: seq.tokens.map(t => tokenToId.get(t)),
    tokens: seq.tokens,
  }));
  const seqLengths = patientTokenSeqs.map(s => s.tokens.length).sort((a, b) => a - b);
  const medianSeqLen = quantileSorted(seqLengths, 0.5);
  const p90SeqLen = quantileSorted(seqLengths, 0.9);
  const totalTokensEmitted = seqLengths.reduce((acc, n) => acc + n, 0);

  // Build privacy-safe concept.csv (ONLY concepts retained >= minCellCount and actually referenced)
  const conceptRows = [];
  for (const cid of [...usedConceptIds].sort((a, b) => a - b)) {
    const info = conceptLookup.get(cid);
    conceptRows.push([
      String(cid),
      info?.concept_name ?? (cid === 8532 ? 'FEMALE' : (cid === 8507 ? 'MALE' : (cid === 32817 ? 'EHR' : `Concept ${cid}`))),
      info?.domain_id ?? (cid === 8532 || cid === 8507 ? 'Gender' : 'Observation'),
      info?.vocabulary_id ?? (cid === 8532 || cid === 8507 ? 'Gender' : 'OMOP'),
      info?.concept_class_id ?? 'Clinical Finding',
      info?.standard_concept ?? 'S',
      info?.concept_code ?? String(cid),
      '1970-01-01',
      '2099-12-31',
      '',
    ]);
  }

  const cappedEntries = Object.entries(capStats).filter(([, info]) => info.cappedPatients > 0);
  const capSummaryParts = cappedEntries.map(
    ([tbl, info]) => `${tbl} <=${info.cap}/person (${info.cappedPatients}/${targetN} persons, ${info.droppedEvents.toLocaleString('en-US')} events truncated)`,
  );
  const capWarning = cappedEntries.length
    ? `Warning: Browser row-budget caps (${maxDomEvents} visits/conditions/drugs and ${maxAuxEvents} procedures/measurements per person at Target persons = ${targetN}) truncated events for ${anyCappedPatients} of ${targetN} synthetic persons (${capSummaryParts.join('; ')}). Lower "Target persons" to raise per-person limits.`
    : null;
  const formatCapNote = (tbl, baseNote) => {
    const info = capStats[tbl];
    if (!info || info.cappedPatients === 0) return baseNote;
    return `${baseNote}; Warning: capped at ${info.cap}/person (${info.cappedPatients}/${targetN} persons, ${info.droppedEvents.toLocaleString('en-US')} events truncated)`;
  };

  // Build synthetic OMOP CDM v5.4 / v5.5 ZIP archive
  const todayIso = new Date().toISOString().slice(0, 10);
  const cdmSrcCols = [
    'cdm_source_name', 'cdm_source_abbreviation', 'cdm_holder', 'source_description',
    'source_documentation_reference', 'cdm_etl_reference', 'source_release_date',
    'cdm_release_date', 'cdm_version', 'cdm_version_concept_id', 'vocabulary_version',
  ];
  // Resolve CDM v5.5 concept_id only if present in reference vocabulary (0 otherwise; never hardcode an unverified ID)
  let v55ConceptIdStr = '0';
  for (const [cid, info] of conceptLookup.entries()) {
    if (info.vocabulary_id === 'CDM' && info.concept_class_id === 'CDM' && /5\.5/.test(info.concept_code)) {
      v55ConceptIdStr = String(cid);
      break;
    }
  }
  const cdmSrcRow = [
    `Synthetic OMOP CDM v${targetCdmVersion} (Copula, noise=${privacyNoiseKey})`,
    'SYN_OMOP',
    'SciGet Browser Synthetic Generator',
    `Browser-synthesized cohort (N=${targetN}, seed=${seed}, minCellCount=${minCellCount})${cappedEntries.length ? `; Warning: per-person event caps applied (${capSummaryParts.join('; ')})` : ''}`,
    '',
    'https://omopapps.sciget.org/omop-synthetic-gen/',
    todayIso,
    todayIso,
    `v${targetCdmVersion}`,
    targetCdmVersion === '5.5' ? v55ConceptIdStr : '756265',
    'Synthetic Subset',
  ];
  if (targetCdmVersion === '5.5') {
    cdmSrcCols.push('cdm_release_identifier');
    cdmSrcRow.push(`syn-${todayIso}-s${seed}`);
  }

  const measHeaders = [
    'measurement_id', 'person_id', 'measurement_concept_id', 'measurement_date', 'measurement_datetime',
    'measurement_time', 'measurement_type_concept_id', 'operator_concept_id', 'value_as_number',
    'value_as_concept_id', 'unit_concept_id', 'range_low', 'range_high', 'provider_id',
    'visit_occurrence_id', 'visit_detail_id', 'measurement_source_value', 'measurement_source_concept_id',
    'unit_source_value', 'unit_source_concept_id', 'value_source_value', 'measurement_event_id',
    'meas_event_field_concept_id',
  ];
  if (targetCdmVersion === '5.5') measHeaders.push('value_as_source_concept_id');

  const zipPrefix = `synthetic_omop_v${targetCdmVersion}`;
  const zipEntries = {
    [`${zipPrefix}/cdm_source.csv`]: strToU8(toCsv(cdmSrcCols, [cdmSrcRow], { spreadsheetSafe: false })),
    [`${zipPrefix}/person.csv`]: strToU8(toCsv([
      'person_id', 'gender_concept_id', 'year_of_birth', 'month_of_birth', 'day_of_birth', 'birth_datetime',
      'race_concept_id', 'ethnicity_concept_id', 'location_id', 'provider_id', 'care_site_id',
      'person_source_value', 'gender_source_value', 'gender_source_concept_id', 'race_source_value',
      'race_source_concept_id', 'ethnicity_source_value', 'ethnicity_source_concept_id',
    ], personRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/observation_period.csv`]: strToU8(toCsv([
      'observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id',
    ], obsRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/visit_occurrence.csv`]: strToU8(toCsv([
      'visit_occurrence_id', 'person_id', 'visit_concept_id', 'visit_start_date', 'visit_start_datetime',
      'visit_end_date', 'visit_end_datetime', 'visit_type_concept_id', 'provider_id', 'care_site_id',
      'visit_source_value', 'visit_source_concept_id', 'admitted_from_concept_id', 'admitted_from_source_value',
      'discharged_to_concept_id', 'discharged_to_source_value', 'preceding_visit_occurrence_id',
    ], visitRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/condition_occurrence.csv`]: strToU8(toCsv([
      'condition_occurrence_id', 'person_id', 'condition_concept_id', 'condition_start_date', 'condition_start_datetime',
      'condition_end_date', 'condition_end_datetime', 'condition_type_concept_id', 'condition_status_concept_id',
      'stop_reason', 'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'condition_source_value',
      'condition_source_concept_id', 'condition_status_source_value',
    ], condRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/drug_exposure.csv`]: strToU8(toCsv([
      'drug_exposure_id', 'person_id', 'drug_concept_id', 'drug_exposure_start_date', 'drug_exposure_start_datetime',
      'drug_exposure_end_date', 'drug_exposure_end_datetime', 'verbatim_end_date', 'drug_type_concept_id',
      'stop_reason', 'refills', 'quantity', 'days_supply', 'sig', 'route_concept_id', 'lot_number',
      'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'drug_source_value', 'drug_source_concept_id',
      'route_source_value', 'dose_unit_source_value',
    ], drugRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/procedure_occurrence.csv`]: strToU8(toCsv([
      'procedure_occurrence_id', 'person_id', 'procedure_concept_id', 'procedure_date', 'procedure_datetime',
      'procedure_end_date', 'procedure_end_datetime', 'procedure_type_concept_id', 'modifier_concept_id',
      'quantity', 'provider_id', 'visit_occurrence_id', 'visit_detail_id', 'procedure_source_value',
      'procedure_source_concept_id', 'modifier_source_value',
    ], procRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/measurement.csv`]: strToU8(toCsv(measHeaders, measRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/death.csv`]: strToU8(toCsv([
      'person_id', 'death_date', 'death_datetime', 'death_type_concept_id',
      'cause_concept_id', 'cause_source_value', 'cause_source_concept_id',
    ], deathRows, { spreadsheetSafe: false })),
    [`${zipPrefix}/concept.csv`]: strToU8(toCsv([
      'concept_id', 'concept_name', 'domain_id', 'vocabulary_id', 'concept_class_id',
      'standard_concept', 'concept_code', 'valid_start_date', 'valid_end_date', 'invalid_reason',
    ], conceptRows, { spreadsheetSafe: false })),
  };

  if (targetCdmVersion === '5.5') {
    for (const v55Tbl of ['pack_content', 'concept_metadata', 'concept_relationship_metadata']) {
      const cols = OMOP_TABLES[v55Tbl]?.required ?? [];
      const extra = v55Tbl === 'pack_content'
        ? ['pack_concept_id', 'drug_concept_id', 'amount', 'box_size']
        : (v55Tbl === 'concept_metadata'
          ? ['concept_id', 'metadata_concept_id', 'value_as_string', 'value_as_concept_id', 'value_as_number']
          : ['concept_id_1', 'concept_id_2', 'relationship_id', 'metadata_concept_id', 'value_as_string', 'value_as_concept_id', 'value_as_number', 'confidence']);
      zipEntries[`${zipPrefix}/${v55Tbl}.csv`] = strToU8(`${(extra.length ? extra : cols).join(',')}\n`);
    }
  }

  const syntheticZipBytes = zipSync(zipEntries, { level: 6 });

  // Build privacy-safe summary report table (protect obsPeriodsByPerson complement so refN - obsPersons never leaks small zero-period counts)
  const obsRefRows = tables.observation_period?.rows?.length ?? 0;
  const obsRefZeroCount = refN - obsPeriodsByPerson.size;
  const obsRefDisplay = (isSuppressedCount(obsPeriodsByPerson.size, minCellCount)
    || isSuppressedCount(obsRefZeroCount, minCellCount)
    || isSuppressedCount(obsRefRows, minCellCount))
    ? '[suppressed]'
    : String(obsRefRows);
  const tableSummaries = [
    ['person', targetN, String(refN), 'Safe Harbor age ≤ 89 through obs end; Gaussian copula joint marginals'],
    ['observation_period', obsRows.length, obsRefDisplay, 'Unioned duration quantiles; safe boundary years'],
    ['visit_occurrence', visitRows.length, suppressSmallCell(tables.visit_occurrence?.rows?.length ?? 0, minCellCount), formatCapNote('visit_occurrence', `Retained ${retainedDistinctConcepts.visit_occurrence} safe concept(s) (>= ${minCellCount} ref persons)`)],
    ['condition_occurrence', condRows.length, suppressSmallCell(tables.condition_occurrence?.rows?.length ?? 0, minCellCount), formatCapNote('condition_occurrence', `Retained ${retainedDistinctConcepts.condition_occurrence} safe concept(s); k≥${minCellCount} filtered`)],
    ['drug_exposure', drugRows.length, suppressSmallCell(tables.drug_exposure?.rows?.length ?? 0, minCellCount), formatCapNote('drug_exposure', `Retained ${retainedDistinctConcepts.drug_exposure} safe concept(s)`)],
    ['procedure_occurrence', procRows.length, suppressSmallCell(tables.procedure_occurrence?.rows?.length ?? 0, minCellCount), formatCapNote('procedure_occurrence', `Retained ${retainedDistinctConcepts.procedure_occurrence} safe concept(s)`)],
    ['measurement', measRows.length, suppressSmallCell(tables.measurement?.rows?.length ?? 0, minCellCount), formatCapNote('measurement', `Retained ${retainedDistinctConcepts.measurement} safe concept(s); IQR-bounded numeric values`)],
    ['death', deathRows.length, canSynthesizeDeaths ? String(refDeathCount) : (refDeathCount === 0 ? '0' : '[suppressed]'), canSynthesizeDeaths ? 'Synthesized at obs_end_date (0 post-death events)' : 'Omitted (0 or < minCellCount reference deaths)'],
    ['concept', conceptRows.length, suppressSmallCell(tables.concept?.rows?.length ?? 0, minCellCount), 'Strictly limited to retained safe synthetic concepts'],
  ];

  const reportRows = tableSummaries.map(([tbl, synCnt, refCnt, notes]) => [
    tbl,
    String(synCnt),
    refCnt,
    synCnt > 0 ? (synCnt / targetN).toFixed(2) : '0.00',
    notes,
  ]);
  const headers = ['omop_table', 'synthetic_rows', 'reference_rows', 'rows_per_syn_person', 'synthesis_notes'];

  const totalSynRows = personRows.length + obsRows.length + visitRows.length + condRows.length + drugRows.length + procRows.length + measRows.length + deathRows.length;
  const chartItems = [
    { label: 'Persons', value: personRows.length },
    { label: 'Visits', value: visitRows.length },
    { label: 'Conditions', value: condRows.length },
    { label: 'Drugs', value: drugRows.length },
    { label: 'Procedures', value: procRows.length },
    { label: 'Measurements', value: measRows.length },
  ].filter(item => item.value > 0);

  const vocabPayload = {
    schema: 'MEDS-v0.3 / ETHOS Clinical Event Token Vocabulary',
    targetCdmVersion: `v${targetCdmVersion}`,
    syntheticPersons: targetN,
    vocabularySize: vocabEntries.length,
    totalTokens: totalTokensEmitted,
    medianTokensPerPatient: Number(medianSeqLen.toFixed(1)),
    p90TokensPerPatient: Number(p90SeqLen.toFixed(1)),
    privacyNoise: privacyNoiseKey,
    minCellCount,
    seed,
    ...(capWarning ? { eventCaps: { maxDomEvents, maxAuxEvents, anyCappedPatients, byTable: capStats }, warnings: [capWarning] } : {}),
    tokens: vocabEntries,
  };

  return {
    headers,
    rows: reportRows,
    count: reportRows.length,
    csv: toCsv(headers, reportRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, reportRows, { spreadsheetSafe: false }),
    syntheticZipBytes,
    medsJsonl: `${medsJsonlLines.join('\n')}\n`,
    tokenVocabJson: `${JSON.stringify(vocabPayload, null, 2)}\n`,
    stats: {
      'Synthetic Persons': `${targetN} (v${targetCdmVersion})`,
      ...(capWarning ? { 'Event Cap Warning': `${cappedEntries.length} table(s) capped (${anyCappedPatients}/${targetN} persons; max ${maxDomEvents}/${maxAuxEvents}/person)` } : {}),
      'Synthetic Clinical Rows': totalSynRows.toLocaleString('en-US'),
      'Privacy Noise / Floor': `${privacyNoiseKey} (σ=${noiseSigma}) · k≥${minCellCount}`,
      'MEDS Token Vocab': vocabEntries.length,
      'Median / P90 Seq Len': `${Math.round(medianSeqLen)} / ${Math.round(p90SeqLen)} tok`,
      'Safe Concepts Exported': conceptRows.length,
    },
    details: {
      targetCdmVersion: `v${targetCdmVersion}`,
      referencePersons: refN,
      syntheticPersons: targetN,
      totalSyntheticRows: totalSynRows,
      privacyNoise: privacyNoiseKey,
      noiseSigma,
      minCellCount,
      seed,
      vocabularySize: vocabEntries.length,
      totalTokens: totalTokensEmitted,
      medianTokensPerPatient: Number(medianSeqLen.toFixed(1)),
      p90TokensPerPatient: Number(p90SeqLen.toFixed(1)),
      retainedConcepts: retainedDistinctConcepts,
      omopArchiveFiles: Object.keys(zipEntries).length,
      eventCaps: { maxDomEvents, maxAuxEvents, anyCappedPatients, byTable: capStats },
      warnings: capWarning ? [capWarning] : [],
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Synthesized OMOP CDM v${targetCdmVersion} rows by domain (N=${targetN})`,
          xLabel: 'Synthetic rows',
          items: chartItems,
        }
      : null,
    note: `${capWarning ? `${capWarning} ` : ''}Synthesized ${targetN} OMOP CDM v${targetCdmVersion} patients (${totalSynRows.toLocaleString('en-US')} total rows) via 7D regularized Gaussian copula (noise=${privacyNoiseKey}, σ=${noiseSigma}, seed=${seed}) and tokenized into ${totalTokensEmitted.toLocaleString('en-US')} MEDS/ETHOS clinical event tokens (${vocabEntries.length} unique tokens, median ${Math.round(medianSeqLen)} tokens/patient). Rare reference concepts (<${minCellCount} patients) and raw identifiers were strictly excluded; open the exported ZIP in Synthetic OMOP Evaluator to verify fidelity and privacy.`,
  };
}
