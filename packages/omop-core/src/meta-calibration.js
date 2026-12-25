import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  formatPValue,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  toCsv,
} from './privacy.js';
import { normalTwoSidedP } from './sccs.js';

const Z_95 = 1.959963984540054;
const DAY_MS = 86_400_000;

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
 * Inverse-variance fixed-effect and DerSimonian–Laird (1986) random-effects meta-analysis
 * on log-scale estimates `{ logRr, se }`.
 */
export function poolMetaAnalysis(estimates) {
  const valid = estimates.filter(e => Number.isFinite(e.logRr) && Number.isFinite(e.se) && e.se > 0);
  const k = valid.length;
  if (!k) return null;
  if (k === 1) {
    const { logRr, se } = valid[0];
    const p = normalTwoSidedP(logRr / se);
    return {
      k: 1,
      fixed: { logRr, se, rr: Math.exp(logRr), lower: Math.exp(logRr - Z_95 * se), upper: Math.exp(logRr + Z_95 * se), p },
      random: { logRr, se, rr: Math.exp(logRr), lower: Math.exp(logRr - Z_95 * se), upper: Math.exp(logRr + Z_95 * se), p },
      Q: 0,
      df: 0,
      I2: 0,
      tau2: 0,
      tau: 0,
    };
  }

  let sumW = 0;
  let sumW2 = 0;
  let sumWTheta = 0;
  for (const e of valid) {
    const w = 1 / (e.se * e.se);
    sumW += w;
    sumW2 += w * w;
    sumWTheta += w * e.logRr;
  }
  const thetaFe = sumWTheta / sumW;
  const seFe = Math.sqrt(1 / sumW);

  let Q = 0;
  for (const e of valid) {
    const w = 1 / (e.se * e.se);
    Q += w * (e.logRr - thetaFe) ** 2;
  }
  const df = k - 1;
  const C = sumW - sumW2 / sumW;
  const tau2 = C > 0 ? Math.max(0, (Q - df) / C) : 0;
  const I2 = Q > 0 ? Math.max(0, ((Q - df) / Q) * 100) : 0;

  let sumWRe = 0;
  let sumWReTheta = 0;
  for (const e of valid) {
    const wStar = 1 / (e.se * e.se + tau2);
    sumWRe += wStar;
    sumWReTheta += wStar * e.logRr;
  }
  const thetaRe = sumWReTheta / sumWRe;
  const seRe = Math.sqrt(1 / sumWRe);

  return {
    k,
    fixed: {
      logRr: thetaFe,
      se: seFe,
      rr: Math.exp(thetaFe),
      lower: Math.exp(thetaFe - Z_95 * seFe),
      upper: Math.exp(thetaFe + Z_95 * seFe),
      p: normalTwoSidedP(thetaFe / seFe),
    },
    random: {
      logRr: thetaRe,
      se: seRe,
      rr: Math.exp(thetaRe),
      lower: Math.exp(thetaRe - Z_95 * seRe),
      upper: Math.exp(thetaRe + Z_95 * seRe),
      p: normalTwoSidedP(thetaRe / seRe),
    },
    Q,
    df,
    I2,
    tau2,
    tau: Math.sqrt(tau2),
  };
}

/**
 * OHDSI EmpiricalCalibration (Schuemie et al. 2014 / 2018):
 * Fits the empirical systematic error distribution `N(mu, sigma^2)` over negative-control
 * log-RR estimates `(logRr_i, se_i)` via exact profile marginal likelihood maximization:
 *   log L(mu, sigma) = -0.5 * sum_i [ log(sigma^2 + se_i^2) + (logRr_i - mu)^2 / (sigma^2 + se_i^2) ]
 * For each sigma >= 0, mu_hat(sigma) has an exact closed-form inverse-variance solution.
 */
export function fitEmpiricalNull(negativeControls) {
  const valid = negativeControls.filter(e => Number.isFinite(e.logRr) && Number.isFinite(e.se) && e.se > 0);
  if (valid.length < 3) return null;

  const evalProfile = sigma => {
    const s2 = sigma * sigma;
    let sumW = 0;
    let sumWY = 0;
    for (const e of valid) {
      const v = s2 + e.se * e.se;
      sumW += 1 / v;
      sumWY += e.logRr / v;
    }
    const mu = sumWY / sumW;
    let ll = 0;
    for (const e of valid) {
      const v = s2 + e.se * e.se;
      ll += -0.5 * (Math.log(v) + ((e.logRr - mu) ** 2) / v);
    }
    return { mu, sigma, ll };
  };

  // Dynamic upper bound on sigma so heavy overdispersion is never clipped at 3.0
  const meanY = valid.reduce((a, e) => a + e.logRr, 0) / valid.length;
  const sdY = Math.sqrt(valid.reduce((a, e) => a + (e.logRr - meanY) ** 2, 0) / Math.max(1, valid.length - 1));
  const maxSigma = Math.max(3.0, Math.min(20.0, sdY * 2.5));
  const gridSteps = 150;
  let bestIdx = 0;
  let bestVal = evalProfile(0);
  for (let i = 1; i <= gridSteps; i += 1) {
    const s = (i / gridSteps) * maxSigma;
    const cand = evalProfile(s);
    if (cand.ll > bestVal.ll) {
      bestVal = cand;
      bestIdx = i;
    }
  }

  let lo = Math.max(0, ((bestIdx - 1) / gridSteps) * maxSigma);
  let hi = Math.min(maxSigma, ((bestIdx + 1) / gridSteps) * maxSigma);
  const phi = (Math.sqrt(5) - 1) / 2;
  let c = hi - phi * (hi - lo);
  let d = lo + phi * (hi - lo);
  let fc = evalProfile(c);
  let fd = evalProfile(d);
  for (let iter = 0; iter < 50 && (hi - lo) > 1e-7; iter += 1) {
    if (fc.ll > fd.ll) {
      hi = d;
      d = c;
      fd = fc;
      c = hi - phi * (hi - lo);
      fc = evalProfile(c);
    } else {
      lo = c;
      c = d;
      fc = fd;
      d = lo + phi * (hi - lo);
      fd = evalProfile(d);
    }
  }
  const mid = evalProfile((lo + hi) / 2);
  let best = bestVal;
  for (const cand of [evalProfile(0), fc, fd, mid]) {
    if (cand.ll > best.ll) best = cand;
  }

  // Empirical Type-I error before vs after calibration among negative controls
  let uncalFp = 0;
  let calFp = 0;
  for (const e of valid) {
    if (normalTwoSidedP(e.logRr / e.se) < 0.05) uncalFp += 1;
    const cal = calibrateEstimate(e.logRr, e.se, best);
    if (cal.p < 0.05) calFp += 1;
  }

  return {
    nControls: valid.length,
    mu: best.mu,
    sigma: best.sigma,
    logLik: best.ll,
    uncalType1Pct: Number(((uncalFp / valid.length) * 100).toFixed(1)),
    calType1Pct: Number(((calFp / valid.length) * 100).toFixed(1)),
  };
}

/**
 * Apply OHDSI empirical calibration (Schuemie 2018) to a target log-RR estimate & SE.
 */
export function calibrateEstimate(logRr, se, empiricalNull) {
  const calLogRr = logRr - empiricalNull.mu;
  const calSe = Math.sqrt(se * se + empiricalNull.sigma * empiricalNull.sigma);
  return {
    logRr: calLogRr,
    se: calSe,
    rr: Math.exp(calLogRr),
    lower: Math.exp(calLogRr - Z_95 * calSe),
    upper: Math.exp(calLogRr + Z_95 * calSe),
    p: normalTwoSidedP(calLogRr / calSe),
  };
}

function hasNonEmptyCell(cell) {
  return cell !== null && cell !== undefined && String(cell).trim() !== '';
}

function findColIdx(lowerCols, candidates) {
  for (const cand of candidates) {
    const idx = lowerCols.indexOf(cand);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Shared column resolver for multi-site effect-estimate tables (Strategus, CohortMethod,
 * EvidenceSynthesis, custom CSVs) used by both Meta-Calibration and Network Aggregator.
 */
export function resolveEstimateGroupColumns(columns) {
  const lower = columns.map(c => String(c ?? '').toLowerCase());
  const pick = candidates => {
    const idx = findColIdx(lower, candidates);
    return { idx, name: idx >= 0 ? lower[idx] : '' };
  };
  return {
    siteCol: pick(['site', 'database_id', 'database', 'source_name', 'partner', 'cdm_source', 'label', 'study']),
    outcome: pick(['outcome_name', 'outcome', 'outcome_id', 'stratum']),
    analysis: pick(['analysis_id', 'analysis_name', 'analysis']),
    tc: pick(['target_comparator_id', 'comparison', 'comparison_name']),
    target: pick(['target_name', 'target_id', 'target_cohort_name', 'target_cohort_id']),
    comparator: pick(['comparator_name', 'comparator_id', 'comparator_cohort_name', 'comparator_cohort_id']),
  };
}

/**
 * Extract normalized site, outcome, analysis and target-vs-comparator comparison fields from a row.
 */
export function extractEstimateGroupMeta(row, cols, fallbackSite) {
  const rawSite = cols.siteCol.idx >= 0 && hasNonEmptyCell(row[cols.siteCol.idx]) ? String(row[cols.siteCol.idx]).trim() : '';
  const siteName = rawSite
    ? (cols.siteCol.name === 'database_id' ? (normalizeId(rawSite) ?? rawSite) : rawSite)
    : fallbackSite;

  const rawOut = cols.outcome.idx >= 0 && hasNonEmptyCell(row[cols.outcome.idx]) ? String(row[cols.outcome.idx]).trim() : '';
  let outcome = rawOut
    ? (cols.outcome.name === 'outcome_id' ? `Outcome ${normalizeId(rawOut) ?? rawOut}` : rawOut)
    : '';

  const rawAnalysis = cols.analysis.idx >= 0 && hasNonEmptyCell(row[cols.analysis.idx]) ? String(row[cols.analysis.idx]).trim() : '';
  const analysis = rawAnalysis
    ? (cols.analysis.name === 'analysis_id' ? `Analysis ${normalizeId(rawAnalysis) ?? rawAnalysis}` : rawAnalysis)
    : '';

  let comparison = '';
  if (cols.tc.idx >= 0 && hasNonEmptyCell(row[cols.tc.idx])) {
    const rawTc = String(row[cols.tc.idx]).trim();
    comparison = cols.tc.name === 'target_comparator_id' ? `TC ${normalizeId(rawTc) ?? rawTc}` : rawTc;
  } else if (
    cols.target.idx >= 0 && cols.comparator.idx >= 0
    && hasNonEmptyCell(row[cols.target.idx]) && hasNonEmptyCell(row[cols.comparator.idx])
  ) {
    const rawT = String(row[cols.target.idx]).trim();
    const rawC = String(row[cols.comparator.idx]).trim();
    const tVal = cols.target.name.endsWith('_id') ? (normalizeId(rawT) ?? rawT) : rawT;
    const cVal = cols.comparator.name.endsWith('_id') ? (normalizeId(rawC) ?? rawC) : rawC;
    comparison = `${tVal} vs ${cVal}`;
  } else if (!outcome && !analysis && cols.target.idx >= 0 && hasNonEmptyCell(row[cols.target.idx])) {
    const rawT = String(row[cols.target.idx]).trim();
    outcome = cols.target.name.endsWith('_id') ? `Target ${normalizeId(rawT) ?? rawT}` : rawT;
  }

  return { siteName, outcome, analysis, comparison };
}

/**
 * Format a concise display label for an effect-estimate group from its comparison, outcome and analysis.
 */
export function formatEstimateGroupLabel({ comparison, outcome, analysis, showComparison, fallbackLabel = 'Primary outcome' }) {
  const parts = [];
  if ((showComparison || (!outcome && !analysis)) && comparison) parts.push(comparison);
  if (outcome) parts.push(outcome);
  if (analysis && analysis !== outcome) parts.push(analysis);
  return parts.length ? parts.join(' · ') : fallbackLabel;
}

function tryExtractEstimateCsv(tables) {
  for (const [name, tbl] of Object.entries(tables)) {
    const acc = tableAccessor(tbl);
    if (!acc || !acc.rows.length) continue;
    const logCol = ['log_rr', 'log_hr', 'log_or', 'logrr', 'estimate_log'].find(c => acc.has(c));
    const seCol = ['se_log_rr', 'se_log_hr', 'se_log_or', 'selogrr', 'se'].find(c => acc.has(c));
    const rrCol = ['rr', 'hr', 'or', 'irr', 'estimate'].find(c => acc.has(c));
    const loCol = ['ci_lower', 'ci_95_lower', 'ci_95_lb', 'ci95lb', 'lower'].find(c => acc.has(c));
    const hiCol = ['ci_upper', 'ci_95_upper', 'ci_95_ub', 'ci95ub', 'upper'].find(c => acc.has(c));
    const hasLogSe = Boolean(logCol && seCol);
    const hasRrCi = Boolean(rrCol && loCol && hiCol);
    if (!hasLogSe && !hasRrCi) continue;

    const groupCols = resolveEstimateGroupColumns(acc.columns);
    const typeCol = ['estimate_type', 'type', 'role', 'control_type'].find(c => acc.has(c));

    const targetEsts = [];
    const negEsts = [];
    const tIdx = typeCol ? acc.index(typeCol) : -1;
    const lIdx = logCol ? acc.index(logCol) : -1;
    const seIdx = seCol ? acc.index(seCol) : -1;
    const rIdx = rrCol ? acc.index(rrCol) : -1;
    const loIdx = loCol ? acc.index(loCol) : -1;
    const hiIdx = hiCol ? acc.index(hiCol) : -1;

    acc.rows.forEach((r, rowNum) => {
      let logRr = NaN;
      let se = NaN;
      if (hasLogSe && hasNonEmptyCell(r[lIdx]) && hasNonEmptyCell(r[seIdx])) {
        logRr = Number(r[lIdx]);
        se = Number(r[seIdx]);
      } else if (hasRrCi && hasNonEmptyCell(r[rIdx]) && hasNonEmptyCell(r[loIdx]) && hasNonEmptyCell(r[hiIdx])) {
        const rr = Number(r[rIdx]);
        const lo = Number(r[loIdx]);
        const hi = Number(r[hiIdx]);
        if (rr > 0 && lo > 0 && hi > lo) {
          logRr = Math.log(rr);
          se = (Math.log(hi) - Math.log(lo)) / (2 * Z_95);
        }
      }
      if (!Number.isFinite(logRr) || !Number.isFinite(se) || se <= 0) return;

      const meta = extractEstimateGroupMeta(r, groupCols, `Site ${rowNum + 1}`);
      const outcome = meta.outcome || 'Primary outcome';

      const rawType = tIdx >= 0 && hasNonEmptyCell(r[tIdx]) ? String(r[tIdx]).trim().toLowerCase() : 'target';
      // Explicitly exclude positive controls from BOTH the empirical null and primary target pooling
      // (anchored so words like "composite", "exposure" or "purpose" are NOT dropped!)
      if (/^(?:pos|positive|pc)(?:$|[_ -])|positive[_ -]?control|\bpc\b/.test(rawType)) return;
      const isNc = /^(?:neg|negative|null|nc)(?:$|[_ -])|negative[_ -]?control|\bnc\b/.test(rawType);
      const rec = {
        siteName: meta.siteName,
        outcome,
        analysis: meta.analysis,
        comparison: meta.comparison,
        logRr,
        se,
        isNegativeControl: isNc,
      };
      if (isNc) negEsts.push(rec);
      else targetEsts.push(rec);
    });

    if (targetEsts.length || negEsts.length) {
      const distinctComparisons = new Set(targetEsts.map(e => e.comparison).filter(Boolean));
      const showComparison = distinctComparisons.size > 1;
      for (const rec of targetEsts) {
        rec.groupKey = [rec.comparison, rec.outcome, rec.analysis].join('\u0000');
        rec.groupLabel = formatEstimateGroupLabel({
          comparison: rec.comparison,
          outcome: rec.outcome,
          analysis: rec.analysis,
          showComparison,
          fallbackLabel: 'Primary outcome',
        });
      }
      return { sourceTable: name, targetEsts, negEsts };
    }
  }
  return null;
}

/**
 * Compute comparative Target vs Comparator Poisson IRR on a local OMOP dataset for an outcome
 * across all subjects (or stratified into calendar-era pseudo-sites for single-database demos).
 */
function computeLocalOmopEstimates(bundle, params) {
  const { tables } = bundle;
  const personAcc = tableAccessor(tables.person);
  const obsAcc = tableAccessor(tables.observation_period);
  const drugAcc = tableAccessor(tables.drug_era) ?? tableAccessor(tables.drug_exposure);
  const condAcc = tableAccessor(tables.condition_occurrence);
  if (!personAcc || !obsAcc || !drugAcc || !condAcc) {
    throw new Error('Load either a multi-site estimates CSV (site, log_rr, se_log_rr) or an OMOP CDM dataset (person, observation_period, drug_era/drug_exposure, condition_occurrence).');
  }

  const targetSeeds = parseIdList(params.targetConceptIds);
  const compSeeds = parseIdList(params.comparatorConceptIds);
  const outSeeds = parseIdList(params.outcomeConceptIds);
  const ncSeeds = parseIdList(params.negativeControlIds);
  const followUpDays = Math.max(1, Number(params.followUpDays ?? 365));
  const includeDescendants = params.includeDescendants !== false;

  if (!targetSeeds.length || !compSeeds.length || !outSeeds.length) {
    throw new Error('Specify target, comparator and outcome concept IDs for local OMOP mode, or upload a multi-site estimates CSV.');
  }

  const concepts = buildConceptLookup(tables);
  const tSet = expandValidIds(tables, targetSeeds, includeDescendants);
  const cSet = expandValidIds(tables, compSeeds, includeDescendants);

  // Earliest entry per person
  const isEra = Boolean(tables.drug_era && tables.drug_era.rows.length);
  const dP = drugAcc.index('person_id');
  const dC = drugAcc.index('drug_concept_id');
  const dS = drugAcc.index(isEra ? 'drug_era_start_date' : 'drug_exposure_start_date');
  const tFirst = new Map();
  const cFirst = new Map();
  for (const r of drugAcc.rows) {
    if (r[dP] === null) continue;
    const pid = String(r[dP]);
    const cid = Number(r[dC]);
    const ms = parseIsoDate(r[dS]);
    if (ms === null) continue;
    if (tSet.has(cid)) {
      const prev = tFirst.get(pid);
      if (prev === undefined || ms < prev) tFirst.set(pid, ms);
    }
    if (cSet.has(cid)) {
      const prev = cFirst.get(pid);
      if (prev === undefined || ms < prev) cFirst.set(pid, ms);
    }
  }

  // Observation periods
  const obsByPerson = new Map();
  const opP = obsAcc.index('person_id');
  const opS = obsAcc.index('observation_period_start_date');
  const opE = obsAcc.index('observation_period_end_date');
  for (const r of obsAcc.rows) {
    if (r[opP] === null) continue;
    const s = parseIsoDate(r[opS]);
    const e = parseIsoDate(r[opE]);
    if (s === null || e === null || e < s) continue;
    const pid = String(r[opP]);
    let list = obsByPerson.get(pid);
    if (!list) {
      list = [];
      obsByPerson.set(pid, list);
    }
    list.push([s, e]);
  }

  // Disjoint target & comparator subjects within observation
  const subjects = [];
  const addArm = (map, other, arm) => {
    for (const [pid, indexMs] of map.entries()) {
      if (other.has(pid)) continue;
      const span = (obsByPerson.get(pid) ?? []).find(([lo, hi]) => indexMs >= lo && indexMs <= hi);
      if (!span) continue;
      const endMs = Math.min(span[1], indexMs + followUpDays * DAY_MS);
      const yr = new Date(indexMs).getUTCFullYear();
      subjects.push({ pid, arm, indexMs, endMs, year: yr });
    }
  };
  addArm(tFirst, cFirst, 1);
  addArm(cFirst, tFirst, 0);
  if (!subjects.length) throw new Error('No disjoint target/comparator subjects found within observation periods.');
  const subjMap = new Map(subjects.map(s => [s.pid, s]));

  // Index condition dates by concept_id -> Map<pid, earliestPostIndexMs>
  const outcomeGroups = [
    { id: 'primary', name: outSeeds.map(id => concepts.get(String(id))?.concept_name ?? `Concept ${id}`).join(', '), set: expandValidIds(tables, outSeeds, includeDescendants), isNc: false },
    ...ncSeeds.map(seed => ({
      id: String(seed),
      name: concepts.get(String(seed))?.concept_name ?? `Concept ${seed}`,
      set: expandValidIds(tables, [seed], includeDescendants),
      isNc: true,
    })),
  ];

  const firstEventByGroup = new Map(outcomeGroups.map(g => [g.id, new Map()]));
  const cP = condAcc.index('person_id');
  const cC = condAcc.index('condition_concept_id');
  const cS = condAcc.index('condition_start_date');
  for (const r of condAcc.rows) {
    if (r[cP] === null) continue;
    const pid = String(r[cP]);
    const subj = subjMap.get(pid);
    if (!subj) continue;
    const cid = Number(r[cC]);
    const ms = parseIsoDate(r[cS]);
    if (ms === null || ms <= subj.indexMs || ms > subj.endMs) continue;
    for (const g of outcomeGroups) {
      if (!g.set.has(cid)) continue;
      const m = firstEventByGroup.get(g.id);
      const prev = m.get(pid);
      if (prev === undefined || ms < prev) m.set(pid, ms);
    }
  }

  const calcIrr = (cohortList, eventMap) => {
    let eT = 0;
    let eC = 0;
    let pyT = 0;
    let pyC = 0;
    for (const s of cohortList) {
      const evMs = eventMap.get(s.pid);
      const end = evMs !== undefined ? evMs : s.endMs;
      const py = Math.max(1, (daysBetween(s.indexMs, end) ?? 0) + 1) / 365.25;
      if (s.arm === 1) {
        pyT += py;
        if (evMs !== undefined) eT += 1;
      } else {
        pyC += py;
        if (evMs !== undefined) eC += 1;
      }
    }
    if (eT <= 0 || eC <= 0 || pyT <= 0 || pyC <= 0) return null;
    const logRr = Math.log((eT / pyT) / (eC / pyC));
    const se = Math.sqrt(1 / eT + 1 / eC);
    return { logRr, se, eT, eC, pyT, pyC };
  };

  // Stratify primary outcome across 3 index-year eras (so a single CDM demonstrates multi-stratum meta-analysis)
  const years = subjects.map(s => s.year).sort((a, b) => a - b);
  const cut1 = years[Math.floor(years.length / 3)];
  const cut2 = years[Math.floor((2 * years.length) / 3)];
  const primaryEvents = firstEventByGroup.get('primary');
  const targetEsts = [];
  if (cut1 < cut2) {
    const bins = [
      { siteName: `Index <= ${cut1}`, list: subjects.filter(s => s.year <= cut1) },
      { siteName: `Index ${cut1 + 1}–${cut2}`, list: subjects.filter(s => s.year > cut1 && s.year <= cut2) },
      { siteName: `Index > ${cut2}`, list: subjects.filter(s => s.year > cut2) },
    ];
    for (const bin of bins) {
      const est = calcIrr(bin.list, primaryEvents);
      if (est) targetEsts.push({ siteName: bin.siteName, outcome: outcomeGroups[0].name, ...est, isNegativeControl: false });
    }
  }
  if (!targetEsts.length) {
    const overall = calcIrr(subjects, primaryEvents);
    if (overall) targetEsts.push({ siteName: 'Local CDM', outcome: outcomeGroups[0].name, ...overall, isNegativeControl: false });
  }

  const negEsts = [];
  for (const g of outcomeGroups.slice(1)) {
    const est = calcIrr(subjects, firstEventByGroup.get(g.id));
    if (est) negEsts.push({ siteName: 'Local CDM', outcome: g.name, ...est, isNegativeControl: true });
  }

  if (!targetEsts.length) {
    throw new Error('Insufficient target/comparator outcome events to estimate a rate ratio (need >= 1 event in both arms).');
  }
  return { sourceTable: 'local-omop-cdm', targetEsts, negEsts };
}

/**
 * OHDSI EvidenceSynthesis + EmpiricalCalibration engine:
 * Runs fixed-effect & DerSimonian–Laird random-effects meta-analysis across multi-site estimates
 * and fits the Schuemie (2014/2018) empirical null distribution over negative controls to calibrate
 * effect estimates, 95% confidence intervals, and two-sided p-values.
 */
export function runMetaCalibration(bundle, params = {}) {
  const { tables } = bundle;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const imported = tryExtractEstimateCsv(tables);
  const mode = imported ? 'imported-estimates' : 'local-omop-cdm';
  const { targetEsts, negEsts } = imported ?? computeLocalOmopEstimates(bundle, params);

  // Strict small-cell enforcement in local-omop-cdm mode: NEVER fall back to unsuppressed strata,
  // and filter negative controls by the same arm-event threshold so se = sqrt(1/eT + 1/eC) never leaks small counts!
  const armPassesThreshold = e => (
    e.eT === undefined
    || (!isSuppressedCount(e.eT, minCellCount) && !isSuppressedCount(e.eC, minCellCount))
  );
  const activeTargets = mode === 'local-omop-cdm' && minCellCount > 0
    ? targetEsts.filter(armPassesThreshold)
    : targetEsts;
  const activeNegs = mode === 'local-omop-cdm' && minCellCount > 0
    ? negEsts.filter(armPassesThreshold)
    : negEsts;
  const anyLocalSup = mode === 'local-omop-cdm' && (activeTargets.length < targetEsts.length || activeNegs.length < negEsts.length);

  if (!activeTargets.length) {
    throw new Error(`All local OMOP target/comparator strata have arm event counts below minCellCount (${minCellCount}); estimates withheld to prevent small-cell disclosure.`);
  }

  // Partition target estimates by (comparison, outcome, analysis) so distinct outcomes/analyses
  // are never pooled together into one risk ratio.
  const groupMap = new Map();
  for (const e of activeTargets) {
    const key = e.groupKey ?? e.outcome ?? 'Primary outcome';
    const label = e.groupLabel ?? e.outcome ?? 'Primary outcome';
    let grp = groupMap.get(key);
    if (!grp) {
      grp = {
        key,
        label,
        comparison: e.comparison ?? '',
        analysis: e.analysis ?? '',
        estimates: [],
      };
      groupMap.set(key, grp);
    }
    grp.estimates.push(e);
  }
  const targetGroups = [...groupMap.values()];

  const calibrateGroup = (grpEstimates, grpNegs) => {
    const meta = poolMetaAnalysis(grpEstimates);
    if (!meta) return null;
    const ncsBySite = new Map();
    for (const nc of grpNegs) {
      let list = ncsBySite.get(nc.siteName);
      if (!list) {
        list = [];
        ncsBySite.set(nc.siteName, list);
      }
      list.push(nc);
    }
    const canCalibratePerSite = grpEstimates.length >= 2 && grpEstimates.every(t => (ncsBySite.get(t.siteName)?.length ?? 0) >= 3);
    const empNull = fitEmpiricalNull(grpNegs);
    let calRandom = null;
    let calibrationScope = 'none';
    if (canCalibratePerSite) {
      const calibratedSites = [];
      for (const t of grpEstimates) {
        const siteNull = fitEmpiricalNull(ncsBySite.get(t.siteName));
        if (siteNull) calibratedSites.push(calibrateEstimate(t.logRr, t.se, siteNull));
      }
      if (calibratedSites.length === grpEstimates.length) {
        const calMeta = poolMetaAnalysis(calibratedSites);
        calRandom = calMeta?.random ?? null;
        calibrationScope = 'per-site-before-pooling';
      }
    }
    if (!calRandom && empNull) {
      calRandom = calibrateEstimate(meta.random.logRr, meta.random.se, empNull);
      calibrationScope = 'pooled-level';
    }
    return { meta, empNull, calRandom, calibrationScope, canCalibratePerSite, ncsBySite };
  };

  const fmtP = p => formatPValue(p);
  const fmtRow = (role, label, outcome, est, extra = '') => [
    role,
    label,
    outcome,
    Number(est.rr.toFixed(3)),
    Number(est.lower.toFixed(3)),
    Number(est.upper.toFixed(3)),
    Number(est.logRr.toFixed(4)),
    Number(est.se.toFixed(4)),
    fmtP(est.p),
    extra,
  ];
  const headers = ['role', 'site_or_summary', 'outcome', 'rr_or_hr', 'ci_95_lower', 'ci_95_upper', 'log_rr', 'se_log_rr', 'p_value', 'notes'];
  const ncHeaders = ['negative_control', 'site', 'rr', 'ci_95_lower', 'ci_95_upper', 'uncal_p', 'cal_p'];

  if (targetGroups.length > 1) {
    const rows = [];
    const forestItems = [];
    const groupSummaries = [];
    let duplicateSiteGroups = 0;

    for (const grp of targetGroups) {
      const matchedNegs = activeNegs.filter(nc => (
        (!grp.comparison || !nc.comparison || nc.comparison === grp.comparison)
        && (!grp.analysis || !nc.analysis || nc.analysis === grp.analysis)
      ));
      const grpNegs = matchedNegs.length >= 3 ? matchedNegs : activeNegs;
      const res = calibrateGroup(grp.estimates, grpNegs);
      if (!res) continue;

      const distinctGroupSites = new Set(grp.estimates.map(e => e.siteName));
      const hasDupSite = grp.estimates.length > distinctGroupSites.size;
      if (hasDupSite) duplicateSiteGroups += 1;
      const dupNote = hasDupSite ? `; ${distinctGroupSites.size} unique sites (${grp.estimates.length} rows)` : '';

      rows.push(fmtRow(
        'Pooled (Random)',
        `DerSimonian–Laird RE (k=${res.meta.k})`,
        grp.label,
        res.meta.random,
        `I²=${res.meta.I2.toFixed(1)}%, τ=${res.meta.tau.toFixed(3)}${dupNote}`,
      ));

      if (res.calRandom) {
        const scopeNote = res.calibrationScope === 'per-site-before-pooling'
          ? 'Per-site empirical null before RE pooling'
          : `Pooled-level null (μ=${res.empNull.mu.toFixed(3)}, σ=${res.empNull.sigma.toFixed(3)})`;
        rows.push(fmtRow('Calibrated (OHDSI)', 'Empirically calibrated RE', grp.label, res.calRandom, scopeNote));
      }

      if (forestItems.length < 20) {
        forestItems.push({
          label: `${grp.label} (k=${res.meta.k})`,
          estimate: res.meta.random.rr,
          lower: res.meta.random.lower,
          upper: res.meta.random.upper,
          summary: false,
        });
      }

      groupSummaries.push({
        label: grp.label,
        k: res.meta.k,
        distinctSites: distinctGroupSites.size,
        fixed: res.meta.fixed,
        random: res.meta.random,
        Q: Number(res.meta.Q.toFixed(3)),
        I2: Number(res.meta.I2.toFixed(1)),
        tau2: Number(res.meta.tau2.toFixed(5)),
        tau: Number(res.meta.tau.toFixed(4)),
        empiricalNull: res.empNull,
        calibratedRandom: res.calRandom,
        calibrationScope: res.calibrationScope,
      });
    }

    if (!groupSummaries.length) {
      throw new Error('No valid target estimates (finite log_rr and positive se_log_rr) found.');
    }

    const primary = groupSummaries[0];
    const allDistinctSites = new Set(activeTargets.map(e => e.siteName));
    const overallNull = fitEmpiricalNull(activeNegs);
    const ncRows = activeNegs.map(e => {
      const rr = Math.exp(e.logRr);
      const lo = Math.exp(e.logRr - Z_95 * e.se);
      const hi = Math.exp(e.logRr + Z_95 * e.se);
      const uP = normalTwoSidedP(e.logRr / e.se);
      const cP = overallNull ? calibrateEstimate(e.logRr, e.se, overallNull).p : null;
      return [
        e.outcome,
        e.siteName,
        Number(rr.toFixed(3)),
        Number(lo.toFixed(3)),
        Number(hi.toFixed(3)),
        fmtP(uP),
        cP !== null ? fmtP(cP) : '—',
      ];
    });

    const dupWarn = duplicateSiteGroups > 0
      ? ` Warning: ${duplicateSiteGroups} group(s) contain multiple rows from the same site.`
      : '';

    return {
      headers,
      rows,
      count: rows.length,
      csv: toCsv(headers, rows, { spreadsheetSafe: true }),
      transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
      negativeControlsCsv: ncRows.length ? toCsv(ncHeaders, ncRows, { spreadsheetSafe: true }) : '',
      stats: {
        'Groups Pooled': groupSummaries.length,
        'Contributing Sites': allDistinctSites.size,
        'Primary Group': `${primary.label} (k=${primary.k})`,
        'Random-Effects RR': `${primary.random.rr.toFixed(2)} (${primary.random.lower.toFixed(2)}–${primary.random.upper.toFixed(2)})`,
        'Negative Controls': String(activeNegs.length),
        'Calibrated RR (p)': primary.calibratedRandom
          ? `${primary.calibratedRandom.rr.toFixed(2)} (${primary.calibratedRandom.lower.toFixed(2)}–${primary.calibratedRandom.upper.toFixed(2)}; p=${fmtP(primary.calibratedRandom.p)})`
          : '—',
      },
      details: {
        mode,
        calibrationScope: primary.calibrationScope,
        groupCount: groupSummaries.length,
        distinctSites: allDistinctSites.size,
        k: primary.k,
        fixed: primary.fixed,
        random: primary.random,
        Q: primary.Q,
        I2: primary.I2,
        tau2: primary.tau2,
        tau: primary.tau,
        empiricalNull: primary.empiricalNull,
        calibratedRandom: primary.calibratedRandom,
        groups: groupSummaries,
        anyLocalSup,
        minCellCount,
        table: ncRows.length ? { headers: ncHeaders, rows: ncRows, count: ncRows.length } : null,
      },
      plot: {
        kind: 'forest',
        title: `Meta-analysis by outcome/analysis (${groupSummaries.length} groups, RE)`,
        xLabel: 'Rate / Risk Ratio (log scale, dashed line = 1.0)',
        items: forestItems,
      },
      note: `Detected ${groupSummaries.length} distinct outcome/analysis groups across ${allDistinctSites.size} unique sites (${activeTargets.length} site estimates); pooled each group separately via DerSimonian–Laird random-effects meta-analysis rather than combining across outcomes. Primary group "${primary.label}" (k=${primary.k}): RR ${primary.random.rr.toFixed(2)} (95% CI ${primary.random.lower.toFixed(2)}–${primary.random.upper.toFixed(2)}, I² = ${primary.I2.toFixed(1)}%).${dupWarn}${activeNegs.length < 3 ? ' Add >= 3 negative controls to enable OHDSI empirical calibration.' : ''}`,
    };
  }

  const singleRes = calibrateGroup(activeTargets, activeNegs);
  if (!singleRes) {
    throw new Error('No valid target estimates (finite log_rr and positive se_log_rr) found.');
  }
  const { meta, empNull, calRandom, calibrationScope, canCalibratePerSite, ncsBySite } = singleRes;
  const distinctSingleSites = new Set(activeTargets.map(e => e.siteName));
  const singleDupWarn = activeTargets.length > distinctSingleSites.size
    ? ` Warning: ${activeTargets.length} rows span only ${distinctSingleSites.size} unique site(s); duplicate site estimates are not independent.`
    : '';

  const rows = [];
  const forestItems = [];

  for (const e of activeTargets) {
    const rr = Math.exp(e.logRr);
    const lo = Math.exp(e.logRr - Z_95 * e.se);
    const hi = Math.exp(e.logRr + Z_95 * e.se);
    const p = normalTwoSidedP(e.logRr / e.se);
    rows.push(fmtRow('Site estimate', e.siteName, e.groupLabel ?? e.outcome, { logRr: e.logRr, se: e.se, rr, lower: lo, upper: hi, p }, 'Uncalibrated'));
    forestItems.push({ label: e.siteName, estimate: rr, lower: lo, upper: hi, summary: false });
  }

  const primaryOutcome = targetGroups[0]?.label ?? activeTargets[0]?.outcome ?? 'Primary outcome';
  rows.push(fmtRow('Pooled (Fixed)', 'Fixed-effect IVW', primaryOutcome, meta.fixed, `k=${meta.k}`));
  rows.push(fmtRow('Pooled (Random)', 'DerSimonian–Laird RE', primaryOutcome, meta.random, `I²=${meta.I2.toFixed(1)}%, τ=${meta.tau.toFixed(3)}`));
  forestItems.push({ label: 'Pooled (Random-effects)', estimate: meta.random.rr, lower: meta.random.lower, upper: meta.random.upper, summary: true });

  if (calRandom) {
    const scopeNote = calibrationScope === 'per-site-before-pooling'
      ? 'Per-site empirical null before RE pooling'
      : `Pooled-level null (μ=${empNull.mu.toFixed(3)}, σ=${empNull.sigma.toFixed(3)})`;
    rows.push(fmtRow('Calibrated (OHDSI)', 'Empirically calibrated RE', primaryOutcome, calRandom, scopeNote));
    forestItems.push({ label: 'Calibrated (Empirical Null)', estimate: calRandom.rr, lower: calRandom.lower, upper: calRandom.upper, summary: true });
  }

  const ncRows = activeNegs.map(e => {
    const rr = Math.exp(e.logRr);
    const lo = Math.exp(e.logRr - Z_95 * e.se);
    const hi = Math.exp(e.logRr + Z_95 * e.se);
    const uP = normalTwoSidedP(e.logRr / e.se);
    const nullToUse = canCalibratePerSite ? fitEmpiricalNull(ncsBySite.get(e.siteName)) : empNull;
    const cP = nullToUse ? calibrateEstimate(e.logRr, e.se, nullToUse).p : null;
    return [
      e.outcome,
      e.siteName,
      Number(rr.toFixed(3)),
      Number(lo.toFixed(3)),
      Number(hi.toFixed(3)),
      fmtP(uP),
      cP !== null ? fmtP(cP) : '—',
    ];
  });

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    negativeControlsCsv: ncRows.length ? toCsv(ncHeaders, ncRows, { spreadsheetSafe: true }) : '',
    stats: {
      'Sites Pooled (k)': meta.k,
      'Random-Effects RR': `${meta.random.rr.toFixed(2)} (${meta.random.lower.toFixed(2)}–${meta.random.upper.toFixed(2)})`,
      'Heterogeneity (I² / τ)': `${meta.I2.toFixed(1)}% / ${meta.tau.toFixed(3)}`,
      'Negative Controls': String(activeNegs.length),
      'Empirical Null (μ / σ)': empNull ? `${empNull.mu.toFixed(3)} / ${empNull.sigma.toFixed(3)}` : 'Need >= 3 NCs',
      'Calibrated RR (p)': calRandom ? `${calRandom.rr.toFixed(2)} (${calRandom.lower.toFixed(2)}–${calRandom.upper.toFixed(2)}; p=${fmtP(calRandom.p)})` : '—',
    },
    details: {
      mode,
      calibrationScope,
      groupCount: 1,
      distinctSites: distinctSingleSites.size,
      k: meta.k,
      fixed: meta.fixed,
      random: meta.random,
      Q: Number(meta.Q.toFixed(3)),
      I2: Number(meta.I2.toFixed(1)),
      tau2: Number(meta.tau2.toFixed(5)),
      tau: Number(meta.tau.toFixed(4)),
      empiricalNull: empNull,
      calibratedRandom: calRandom,
      anyLocalSup,
      minCellCount,
      table: ncRows.length ? { headers: ncHeaders, rows: ncRows, count: ncRows.length } : null,
    },
    plot: {
      kind: 'forest',
      title: `Meta-analysis & empirical calibration: ${primaryOutcome}`,
      xLabel: 'Rate / Risk Ratio (log scale, dashed line = 1.0)',
      items: forestItems,
    },
    note: `Pooled ${meta.k} estimate(s) via inverse-variance fixed & DerSimonian–Laird random-effects meta-analysis (I² = ${meta.I2.toFixed(1)}%).${singleDupWarn}${calRandom ? ` Applied OHDSI empirical calibration (${calibrationScope}; ${activeNegs.length} negative controls${empNull ? `, μ = ${empNull.mu.toFixed(3)}, σ = ${empNull.sigma.toFixed(3)}` : ''}).` : ' Add >= 3 negative controls to enable OHDSI empirical calibration.'}${mode === 'local-omop-cdm' ? ' Local CDM mode is an unadjusted single-database demonstration across calendar-era strata (disjoint ever-exposed arms without washout); upload per-database estimate CSVs for formal federated network synthesis.' : ''}`,
  };
}
