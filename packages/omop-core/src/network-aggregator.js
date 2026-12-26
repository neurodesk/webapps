/**
 * OMOP Network Results Aggregator
 *
 * Combines privacy-safe aggregate results from multiple OHDSI data partner sites
 * in the browser without sharing patient-level records. Supports:
 *   1. Multi-site effect estimates (Fixed-Effect IVW, DerSimonian-Laird Random-Effects,
 *      Cochran's Q, I^2, tau^2, Higgins-Thompson-Spiegelhalter 95% prediction interval,
 *      and leave-one-site-out influence diagnostics).
 *   2. Multi-site incidence rates (OHDSI negative-count censoring aware, exact case/rate
 *      bounds when sites are censored, Byar Poisson 95% CI when uncensored).
 *   3. Multi-site Table 1 baseline characteristic summaries (exact pooled mean,
 *      Chan-Golub-LeVeque pooled total SD, and pooled SMD).
 *   4. Multi-node federated split of a local OMOP CDM archive by care_site_id or
 *      observation calendar era with per-node small-cell censoring before pooling.
 */

import { tableAccessor } from './loader.js';
import {
  collectIdNameCandidates,
  extractEstimateGroupMeta,
  finalizeUniqueIdNameMap,
  formatEstimateGroupLabel,
  resolveEstimateGroupColumnsForTables,
} from './meta-calibration.js';
import {
  daysBetween,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  toCsv,
} from './privacy.js';

const Z_95 = 1.959963984540054;

// Exact two-sided 95% Student-t critical values (alpha = 0.05, two-tailed, p = 0.975) for df = 1..30
const T_CRIT_95_TABLE = [
  null,
  12.706204736432095, 4.302652729911275, 3.182446305284263, 2.7764451051977987, 2.5705818366147395,
  2.4469118487916806, 2.3646242510102993, 2.3060041350333704, 2.2621571627409915, 2.2281388519649385,
  2.200985160082949, 2.1788128296634177, 2.1603686564610127, 2.1447866879169273, 2.131449545559323,
  2.1199052992210112, 2.1098155778331806, 2.10092204024096, 2.093024054408263, 2.0859634472658364,
  2.079613844727662, 2.0738730679040147, 2.0686576104190406, 2.0638985616280205, 2.059538552753294,
  2.055529438642871, 2.0518305164802833, 2.048407141795244, 2.045229642132703, 2.0422724563012373,
];

function tCrit95(df) {
  if (!Number.isFinite(df) || df < 1) return NaN;
  const d = Math.floor(df);
  if (d <= 30) return T_CRIT_95_TABLE[d];
  // Cornish-Fisher expansion for t_{d, 0.975}
  const z = Z_95;
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return z
    + (z3 + z) / (4 * d)
    + (5 * z5 + 16 * z3 + 3 * z) / (96 * d * d)
    + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * d * d * d);
}

function erfApprox(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

function twoSidedNormalP(z) {
  if (!Number.isFinite(z)) return NaN;
  return Math.max(0, Math.min(1, 1 - erfApprox(Math.abs(z) / Math.SQRT2)));
}

function logGamma(z) {
  // Lanczos approximation (g = 7, n = 9)
  const p = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = p[0];
  for (let i = 1; i < p.length; i += 1) x += p[i] / (zm + i);
  const t = zm + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function regularizedGammaQ(a, x) {
  if (x <= 0) return 1;
  if (a <= 0) return NaN;
  if (x < a + 1) {
    // Series for P(a, x), return 1 - P
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 1; n <= 200; n += 1) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-12) break;
    }
    const pVal = sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
    return Math.max(0, Math.min(1, 1 - pVal));
  }
  // Continued fraction (Modified Lentz) for Q(a, x)
  const fpMin = 1e-30;
  let b = x + 1 - a;
  let c = 1 / fpMin;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 200; i += 1) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = b + an / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  const qVal = Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
  return Math.max(0, Math.min(1, qVal));
}

function chiSqPValue(q, df) {
  if (!Number.isFinite(q) || !Number.isFinite(df) || df <= 0) return NaN;
  if (q <= 0) return 1;
  return regularizedGammaQ(df / 2, q / 2);
}

function byarPoissonCi(cases, personYears) {
  if (!Number.isFinite(personYears) || personYears <= 0) {
    return { rate: NaN, lower: NaN, upper: NaN };
  }
  const scale = 1000 / personYears;
  const o = Math.max(0, cases);
  if (o === 0) {
    return {
      rate: 0,
      lower: 0,
      upper: Number((3.6888794541139363 * scale).toFixed(2)),
    };
  }
  const lowerCnt = o * (1 - 1 / (9 * o) - Z_95 / (3 * Math.sqrt(o))) ** 3;
  const upperCnt = (o + 1) * (1 - 1 / (9 * (o + 1)) + Z_95 / (3 * Math.sqrt(o + 1))) ** 3;
  return {
    rate: Number((o * scale).toFixed(2)),
    lower: Number((Math.max(0, lowerCnt) * scale).toFixed(2)),
    upper: Number((upperCnt * scale).toFixed(2)),
  };
}

/**
 * Pool a set of independent site log-effect estimates using Fixed-Effect IVW and
 * DerSimonian-Laird Random-Effects meta-analysis.
 */
export function poolEffectEstimates(entries) {
  const valid = entries.filter(e => Number.isFinite(e.logEst) && Number.isFinite(e.se) && e.se > 0);
  const k = valid.length;
  if (k === 0) return null;

  const wFe = valid.map(e => 1 / (e.se * e.se));
  const sumWFe = wFe.reduce((a, b) => a + b, 0);
  const thetaFe = valid.reduce((s, e, i) => s + wFe[i] * e.logEst, 0) / sumWFe;
  const seFe = Math.sqrt(1 / sumWFe);
  const zFe = thetaFe / seFe;
  const pFe = twoSidedNormalP(zFe);

  let qStat = 0;
  let tau2 = 0;
  let i2 = 0;
  let pQ = NaN;
  if (k >= 2) {
    qStat = valid.reduce((s, e, i) => s + wFe[i] * ((e.logEst - thetaFe) ** 2), 0);
    const df = k - 1;
    const sumW2 = wFe.reduce((s, w) => s + w * w, 0);
    const cDenom = sumWFe - sumW2 / sumWFe;
    tau2 = cDenom > 0 ? Math.max(0, (qStat - df) / cDenom) : 0;
    i2 = qStat > df ? ((qStat - df) / qStat) * 100 : 0;
    pQ = chiSqPValue(qStat, df);
  }

  const wRe = valid.map(e => 1 / (e.se * e.se + tau2));
  const sumWRe = wRe.reduce((a, b) => a + b, 0);
  const thetaRe = valid.reduce((s, e, i) => s + wRe[i] * e.logEst, 0) / sumWRe;
  const seRe = Math.sqrt(1 / sumWRe);
  const zRe = thetaRe / seRe;
  const pRe = twoSidedNormalP(zRe);

  // Higgins-Thompson-Spiegelhalter 95% prediction interval (defined for k >= 3)
  let piLower = NaN;
  let piUpper = NaN;
  if (k >= 3) {
    const tCrit = tCrit95(k - 2);
    const halfWidth = tCrit * Math.sqrt(tau2 + seRe * seRe);
    piLower = Math.exp(thetaRe - halfWidth);
    piUpper = Math.exp(thetaRe + halfWidth);
  }

  const weightsFe = wFe.map(w => (w / sumWFe) * 100);
  const weightsRe = wRe.map(w => (w / sumWRe) * 100);

  return {
    k,
    fe: {
      logEst: thetaFe,
      se: seFe,
      rr: Math.exp(thetaFe),
      lower: Math.exp(thetaFe - Z_95 * seFe),
      upper: Math.exp(thetaFe + Z_95 * seFe),
      z: zFe,
      p: pFe,
    },
    re: {
      logEst: thetaRe,
      se: seRe,
      rr: Math.exp(thetaRe),
      lower: Math.exp(thetaRe - Z_95 * seRe),
      upper: Math.exp(thetaRe + Z_95 * seRe),
      z: zRe,
      p: pRe,
    },
    qStat,
    df: Math.max(0, k - 1),
    pQ,
    tau2,
    i2,
    piLower,
    piUpper,
    weightsFe,
    weightsRe,
  };
}

function findColumnIndex(columns, candidates) {
  const lower = columns.map(c => c.toLowerCase());
  for (const cand of candidates) {
    const idx = lower.indexOf(cand.toLowerCase());
    if (idx >= 0) return idx;
  }
  return -1;
}

function collectCandidateTables(dataset) {
  const tables = dataset.tables ?? {};
  const list = [];
  for (const [name, tbl] of Object.entries(tables)) {
    if (!tbl || !Array.isArray(tbl.columns) || !Array.isArray(tbl.rows) || tbl.rows.length === 0) continue;
    list.push({ name, columns: tbl.columns, rows: tbl.rows });
  }
  return list;
}

function detectAggregateTables(tableList) {
  // Check for effect estimates tables
  const effectTables = [];
  const irTables = [];
  const t1Tables = [];

  for (const t of tableList) {
    const cols = t.columns;
    const hasLogRr = findColumnIndex(cols, ['log_rr', 'log_hr', 'log_or', 'log_irr', 'estimate', 'beta']) >= 0
      && findColumnIndex(cols, ['se_log_rr', 'se_log_hr', 'se_log_or', 'se_log_irr', 'se', 'std_error']) >= 0;
    const hasRrCi = findColumnIndex(cols, ['rr', 'hr', 'or', 'irr', 'effect_estimate', 'calibrated_rr']) >= 0
      && findColumnIndex(cols, ['ci_lower', 'ci_95_lb', 'lower_ci', 'lower']) >= 0
      && findColumnIndex(cols, ['ci_upper', 'ci_95_ub', 'upper_ci', 'upper']) >= 0;

    if (hasLogRr || hasRrCi) {
      effectTables.push(t);
      continue;
    }

    const hasIr = findColumnIndex(cols, ['person_years', 'py', 'time_at_risk_years']) >= 0
      && findColumnIndex(cols, ['cases', 'outcomes', 'events', 'cohort_count', 'outcome_count']) >= 0;
    if (hasIr) {
      irTables.push(t);
      continue;
    }

    const hasT1 = findColumnIndex(cols, ['covariate', 'covariate_name', 'characteristic', 'variable', 'feature']) >= 0
      && (findColumnIndex(cols, ['mean', 'mean_target', 'target_mean', 'pct', 'proportion']) >= 0)
      && (findColumnIndex(cols, ['n', 'n_target', 'target_n', 'subjects', 'count']) >= 0);
    if (hasT1) {
      t1Tables.push(t);
    }
  }

  return { effectTables, irTables, t1Tables };
}

function normalizeOutcomeQuery(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/['’`´"“”]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function hasCellVal(cell) {
  return cell !== null && cell !== undefined && String(cell).trim() !== '';
}

function runEffectAggregation(effectTables, params) {
  const modelPref = String(params.model ?? 'random').trim().toLowerCase() === 'fixed' ? 'fixed' : 'random';
  const focusOutcome = String(params.focusOutcome ?? '').trim().toLowerCase();

  const rawEntries = [];
  const resolvedGroupCols = resolveEstimateGroupColumnsForTables(effectTables);
  for (let ti = 0; ti < effectTables.length; ti += 1) {
    const t = effectTables[ti];
    const cols = t.columns;
    const groupCols = resolvedGroupCols[ti];
    const iType = findColumnIndex(cols, ['estimate_type', 'analysis_type', 'role']);
    const iTrue = findColumnIndex(cols, ['true_log_rr', 'true_effect_size', 'injected_log_rr']);
    const iLog = findColumnIndex(cols, ['log_rr', 'log_hr', 'log_or', 'log_irr', 'estimate', 'beta']);
    const iSe = findColumnIndex(cols, ['se_log_rr', 'se_log_hr', 'se_log_or', 'se_log_irr', 'se', 'std_error']);
    const iRr = findColumnIndex(cols, ['rr', 'hr', 'or', 'irr', 'effect_estimate', 'calibrated_rr']);
    const iLo = findColumnIndex(cols, ['ci_lower', 'ci_95_lb', 'lower_ci', 'lower']);
    const iHi = findColumnIndex(cols, ['ci_upper', 'ci_95_ub', 'upper_ci', 'upper']);

    for (const r of t.rows) {
      let logEst = NaN;
      let se = NaN;
      if (iLog >= 0 && iSe >= 0 && hasCellVal(r[iLog]) && hasCellVal(r[iSe])) {
        logEst = Number(r[iLog]);
        se = Number(r[iSe]);
      } else if (iRr >= 0 && iLo >= 0 && iHi >= 0 && hasCellVal(r[iRr]) && hasCellVal(r[iLo]) && hasCellVal(r[iHi])) {
        const rr = Number(r[iRr]);
        const lo = Number(r[iLo]);
        const hi = Number(r[iHi]);
        if (rr > 0 && lo > 0 && hi > lo) {
          logEst = Math.log(rr);
          se = (Math.log(hi) - Math.log(lo)) / (2 * Z_95);
        }
      }
      if (!Number.isFinite(logEst) || !Number.isFinite(se) || se <= 0) continue;

      const meta = extractEstimateGroupMeta(r, groupCols, t.name);
      const estType = iType >= 0 && hasCellVal(r[iType]) ? String(r[iType]).trim() : 'target';
      const trueRaw = iTrue >= 0 && hasCellVal(r[iTrue]) ? Number(r[iTrue]) : NaN;
      const trueSuffix = Number.isFinite(trueRaw) && estType === 'positive_control'
        ? ` (true RR=${Math.exp(trueRaw).toFixed(1)})`
        : '';
      rawEntries.push({
        siteName: meta.siteName,
        estType,
        comparison: meta.comparison,
        outcome: meta.outcome,
        stratum: meta.stratum,
        analysis: meta.analysis,
        trueSuffix,
        logEst,
        se,
      });
    }
  }

  if (rawEntries.length === 0) {
    throw new Error('No valid effect estimates (log_rr/se_log_rr or rr/ci_lower/ci_upper) were found.');
  }

  const distinctComparisons = new Set(rawEntries.map(e => e.comparison).filter(Boolean));
  const showComparison = distinctComparisons.size > 1;
  const allEntries = rawEntries.map(e => {
    const body = formatEstimateGroupLabel({
      comparison: e.comparison,
      outcome: e.outcome,
      analysis: e.analysis,
      stratum: e.stratum,
      showComparison,
      fallbackLabel: 'Primary analysis',
    });
    const label = `${e.estType === 'target' ? '' : `[${e.estType}] `}${body}${e.trueSuffix}`;
    const groupKey = [e.estType, e.comparison, e.outcome, e.analysis, e.stratum, e.trueSuffix].join('\u0000');
    return { ...e, key: label, groupKey };
  });

  // Group by (estimate_type, comparison, outcome, analysis)
  const groups = new Map();
  for (const e of allEntries) {
    let grp = groups.get(e.groupKey);
    if (!grp) {
      grp = { label: e.key, list: [] };
      groups.set(e.groupKey, grp);
    }
    grp.list.push(e);
  }

  const pooledRows = [];
  const siteContributionRows = [];
  const pooledObjects = [];
  let duplicateSiteGroups = 0;

  for (const { label: key, list } of groups.values()) {
    const pooled = poolEffectEstimates(list);
    if (!pooled) continue;
    const distinctGroupSites = new Set(list.map(e => e.siteName));
    const hasDuplicateSites = list.length > distinctGroupSites.size;
    if (hasDuplicateSites) duplicateSiteGroups += 1;
    const active = modelPref === 'fixed' ? pooled.fe : pooled.re;
    const weights = modelPref === 'fixed' ? pooled.weightsFe : pooled.weightsRe;

    // Leave-one-site-out influence diagnostics when k >= 3
    let losoRange = '—';
    let maxInfluenceSite = '—';
    const losoPerSite = [];
    if (list.length >= 3) {
      let minRr = Infinity;
      let maxRr = -Infinity;
      let maxDelta = -1;
      for (let i = 0; i < list.length; i += 1) {
        const sub = list.filter((_, idx) => idx !== i);
        const subPool = poolEffectEstimates(sub);
        const subEst = modelPref === 'fixed' ? subPool.fe.rr : subPool.re.rr;
        const delta = Math.abs(Math.log(subEst) - active.logEst);
        losoPerSite.push(subEst);
        if (subEst < minRr) minRr = subEst;
        if (subEst > maxRr) maxRr = subEst;
        if (delta > maxDelta) {
          maxDelta = delta;
          maxInfluenceSite = list[i].siteName;
        }
      }
      losoRange = `${minRr.toFixed(2)}–${maxRr.toFixed(2)}`;
    }

    const piStr = Number.isFinite(pooled.piLower) && Number.isFinite(pooled.piUpper)
      ? `${pooled.piLower.toFixed(2)}–${pooled.piUpper.toFixed(2)}`
      : '— (k<3)';

    pooledObjects.push({
      key,
      list,
      distinctSiteCount: distinctGroupSites.size,
      hasDuplicateSites,
      pooled,
      active,
      weights,
      losoPerSite,
      losoRange,
      maxInfluenceSite,
      piStr,
    });

    pooledRows.push([
      key,
      hasDuplicateSites ? `${distinctGroupSites.size} (${list.length} rows)` : distinctGroupSites.size,
      modelPref === 'fixed' ? 'Fixed (IVW)' : 'Random (DL)',
      active.rr.toFixed(3),
      `${active.lower.toFixed(3)}–${active.upper.toFixed(3)}`,
      active.p < 0.0001 ? '<0.0001' : active.p.toFixed(4),
      pooled.k >= 2 ? `${pooled.i2.toFixed(1)}%` : '—',
      pooled.k >= 2 ? pooled.tau2.toFixed(4) : '—',
      pooled.k >= 2 && Number.isFinite(pooled.pQ) ? (pooled.pQ < 0.0001 ? '<0.0001' : pooled.pQ.toFixed(4)) : '—',
      piStr,
      losoRange,
    ]);

    list.forEach((entry, idx) => {
      const rr = Math.exp(entry.logEst);
      const lo = Math.exp(entry.logEst - Z_95 * entry.se);
      const hi = Math.exp(entry.logEst + Z_95 * entry.se);
      siteContributionRows.push([
        key,
        entry.siteName,
        rr.toFixed(3),
        lo.toFixed(3),
        hi.toFixed(3),
        entry.se.toFixed(4),
        `${weights[idx].toFixed(1)}%`,
        losoPerSite[idx] !== undefined ? losoPerSite[idx].toFixed(3) : '—',
      ]);
    });
  }

  // Sort: target estimates first, then highest distinct site count, then key
  pooledObjects.sort((a, b) => {
    const aTarget = a.list[0].estType === 'target' ? 0 : 1;
    const bTarget = b.list[0].estType === 'target' ? 0 : 1;
    if (aTarget !== bTarget) return aTarget - bTarget;
    if (b.distinctSiteCount !== a.distinctSiteCount) return b.distinctSiteCount - a.distinctSiteCount;
    return a.key.localeCompare(b.key);
  });

  // Select primary analysis for the forest plot
  let primary = pooledObjects[0];
  if (focusOutcome) {
    const normFocus = normalizeOutcomeQuery(focusOutcome);
    const matched = pooledObjects.find(o => o.key.toLowerCase().includes(focusOutcome))
      ?? (normFocus ? pooledObjects.find(o => normalizeOutcomeQuery(o.key).includes(normFocus)) : null);
    if (matched) primary = matched;
  }

  const forestItems = [];
  if (primary) {
    for (const entry of primary.list.slice(0, 20)) {
      forestItems.push({
        label: entry.siteName,
        estimate: Math.exp(entry.logEst),
        lower: Math.exp(entry.logEst - Z_95 * entry.se),
        upper: Math.exp(entry.logEst + Z_95 * entry.se),
        summary: false,
      });
    }
    forestItems.push({
      label: `Fixed-Effect IVW (k=${primary.pooled.k})`,
      estimate: primary.pooled.fe.rr,
      lower: primary.pooled.fe.lower,
      upper: primary.pooled.fe.upper,
      summary: true,
    });
    if (primary.pooled.k >= 2) {
      forestItems.push({
        label: `Random-Effects DL (I²=${primary.pooled.i2.toFixed(0)}%)`,
        estimate: primary.pooled.re.rr,
        lower: primary.pooled.re.lower,
        upper: primary.pooled.re.upper,
        summary: true,
      });
    }
  }

  const headers = [
    'analysis',
    'sites_k',
    'model',
    'pooled_rr',
    'ci_95',
    'p_value',
    'i2_pct',
    'tau2',
    'q_p_value',
    'pred_interval_95',
    'loso_rr_range',
  ];

  const siteHeaders = [
    'analysis',
    'site',
    'site_rr',
    'ci_lower',
    'ci_upper',
    'se_log_rr',
    'weight_pct',
    'loso_pooled_rr',
  ];

  const distinctSites = new Set(allEntries.map(e => e.siteName));
  const pooledCsv = toCsv(headers, pooledRows, { spreadsheetSafe: true });
  const siteCsv = toCsv(siteHeaders, siteContributionRows, { spreadsheetSafe: true });

  const stats = {
    'Mode': 'Effect Meta-Analysis',
    'Contributing Sites': distinctSites.size,
    'Analyses Pooled': pooledObjects.length,
    'Primary Pooled RR': primary ? `${primary.active.rr.toFixed(2)} (${primary.active.lower.toFixed(2)}–${primary.active.upper.toFixed(2)})` : '—',
    'Primary I²': primary && primary.pooled.k >= 2 ? `${primary.pooled.i2.toFixed(1)}%` : '—',
    'Primary 95% PI': primary ? primary.piStr : '—',
  };

  const summaryJson = JSON.stringify({
    mode: 'effect_estimates',
    model: modelPref,
    sites: [...distinctSites],
    analysesCount: pooledObjects.length,
    primaryAnalysis: primary ? {
      key: primary.key,
      k: primary.pooled.k,
      fe: primary.pooled.fe,
      re: primary.pooled.re,
      qStat: primary.pooled.qStat,
      pQ: primary.pooled.pQ,
      tau2: primary.pooled.tau2,
      i2: primary.pooled.i2,
      piLower: primary.pooled.piLower,
      piUpper: primary.pooled.piUpper,
      losoRange: primary.losoRange,
      maxInfluenceSite: primary.maxInfluenceSite,
    } : null,
  }, null, 2);

  const dupSiteNote = duplicateSiteGroups > 0
    ? ` Warning: ${duplicateSiteGroups} group(s) contain multiple estimates from the same site; pooling non-independent rows narrows confidence intervals.`
    : '';
  const note = `Pooled ${pooledObjects.length} analyses across ${distinctSites.size} sites using ${modelPref === 'fixed' ? 'Fixed-Effect IVW' : 'DerSimonian-Laird Random-Effects'}. Primary outcome "${primary?.key ?? '—'}": RR ${primary?.active.rr.toFixed(3) ?? '—'} (95% CI ${primary?.active.lower.toFixed(3) ?? '—'}–${primary?.active.upper.toFixed(3) ?? '—'}, I²=${primary && primary.pooled.k >= 2 ? `${primary.pooled.i2.toFixed(1)}%` : '—'}).${dupSiteNote}`;

  return {
    headers,
    rows: pooledRows.slice(0, 500),
    count: pooledRows.length,
    csv: pooledCsv,
    transferCsv: toCsv(headers, pooledRows, { spreadsheetSafe: false }),
    stats,
    plot: forestItems.length > 0
      ? {
        kind: 'forest',
        title: `Network Forest Plot: ${primary.key}`,
        items: forestItems,
      }
      : null,
    note,
    artifacts: [
      { name: 'network_pooled_results.csv', mime: 'text/csv', content: pooledCsv, label: 'Pooled network results CSV' },
      { name: 'network_site_contributions.csv', mime: 'text/csv', content: siteCsv, label: 'Site weights & LOSO sensitivity CSV' },
      { name: 'network_study_summary.json', mime: 'application/json', content: summaryJson, label: 'Network summary JSON' },
    ],
    details: {
      mode: 'effect_estimates',
      sitesCount: distinctSites.size,
      analysesCount: pooledObjects.length,
      duplicateSiteGroups,
      primaryKey: primary?.key ?? null,
      primaryRr: primary?.active.rr ?? null,
      primaryI2: primary?.pooled.i2 ?? null,
      primaryTau2: primary?.pooled.tau2 ?? null,
      primaryPiLower: primary?.pooled.piLower ?? null,
      primaryPiUpper: primary?.pooled.piUpper ?? null,
    },
  };
}

function parseIncidenceCountCell(raw) {
  if (raw === null || raw === undefined) return { censored: false, count: NaN, threshold: 0 };
  const text = String(raw).trim();
  if (!text) return { censored: false, count: NaN, threshold: 0 };
  const ltMatch = text.match(/^<\s*(\d+)$/);
  if (ltMatch) {
    const threshold = Number(ltMatch[1]);
    if (threshold <= 1) return { censored: false, count: 0, threshold: 0 };
    return { censored: true, count: 0, threshold };
  }
  const num = Number(text);
  if (!Number.isFinite(num)) return { censored: false, count: NaN, threshold: 0 };
  if (num < 0) {
    const threshold = Math.abs(num);
    if (threshold <= 1) return { censored: false, count: 0, threshold: 0 };
    return { censored: true, count: 0, threshold };
  }
  return { censored: false, count: num, threshold: 0 };
}

function isBlankOrAll(cell) {
  if (!hasCellVal(cell)) return true;
  return /^all$/i.test(String(cell).trim());
}

function findAllColSpecs(columns, candidates, isId) {
  const lower = columns.map(c => c.toLowerCase());
  const out = [];
  for (const cand of candidates) {
    const idx = lower.indexOf(cand.toLowerCase());
    if (idx >= 0) out.push({ idx, name: lower[idx], isId });
  }
  return out;
}

function firstNonEmptyFromSpecs(row, specs) {
  for (const s of specs) {
    if (hasCellVal(row[s.idx])) return { raw: String(row[s.idx]).trim(), name: s.name, isId: s.isId };
  }
  return null;
}

function resolveIrEntity(row, nameSpecs, idSpecs, nameById, idPrefix) {
  const nameHit = firstNonEmptyFromSpecs(row, nameSpecs);
  if (nameHit) return nameHit.raw;
  const idHit = firstNonEmptyFromSpecs(row, idSpecs);
  if (idHit) {
    const normId = normalizeId(idHit.raw) ?? idHit.raw;
    const mappedName = nameById.get(normId);
    if (mappedName) return mappedName;
    return idPrefix ? `${idPrefix} ${normId}` : normId;
  }
  return '';
}

function runIncidenceAggregation(irTables, params) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const groups = new Map();
  const distinctSites = new Set();
  const siteRows = [];

  const irSpecs = irTables.map(t => {
    const cols = t.columns;
    return {
      siteNameSpecs: findAllColSpecs(cols, ['site', 'database', 'source_name', 'partner'], false),
      siteIdSpecs: findAllColSpecs(cols, ['database_id'], true),
      cohortNameSpecs: findAllColSpecs(cols, ['cohort_name', 'target_cohort_name'], false),
      cohortIdSpecs: findAllColSpecs(cols, ['cohort_id', 'target_cohort_id'], true),
      outcomeNameSpecs: findAllColSpecs(cols, ['outcome_name', 'outcome_cohort_name'], false),
      outcomeIdSpecs: findAllColSpecs(cols, ['outcome_id', 'outcome_cohort_id'], true),
      iStratum: findColumnIndex(cols, ['stratum', 'strata_name']),
      iAge: findColumnIndex(cols, ['age_group', 'age_decile', 'age_stratum']),
      iGen: findColumnIndex(cols, ['gender', 'sex']),
      iYear: findColumnIndex(cols, ['calendar_year', 'year', 'index_year']),
      iCases: findColumnIndex(cols, ['cases', 'outcomes', 'events', 'cohort_count', 'outcome_count']),
      iPy: findColumnIndex(cols, ['person_years', 'py', 'time_at_risk_years']),
    };
  });
  const candSite = new Map();
  const candCohort = new Map();
  const candOutcome = new Map();
  for (let ti = 0; ti < irTables.length; ti += 1) {
    const s = irSpecs[ti];
    collectIdNameCandidates(candSite, irTables[ti].rows, s.siteIdSpecs, s.siteNameSpecs);
    collectIdNameCandidates(candCohort, irTables[ti].rows, s.cohortIdSpecs, s.cohortNameSpecs);
    collectIdNameCandidates(candOutcome, irTables[ti].rows, s.outcomeIdSpecs, s.outcomeNameSpecs);
  }
  const siteNameById = finalizeUniqueIdNameMap(candSite);
  const cohortNameById = finalizeUniqueIdNameMap(candCohort);
  const outcomeNameById = finalizeUniqueIdNameMap(candOutcome);

  for (let ti = 0; ti < irTables.length; ti += 1) {
    const t = irTables[ti];
    const {
      siteNameSpecs,
      siteIdSpecs,
      cohortNameSpecs,
      cohortIdSpecs,
      outcomeNameSpecs,
      outcomeIdSpecs,
      iStratum,
      iAge,
      iGen,
      iYear,
      iCases,
      iPy,
    } = irSpecs[ti];
    const hasStratCols = iAge >= 0 || iGen >= 0 || iYear >= 0;

    for (const r of t.rows) {
      const py = iPy >= 0 && hasCellVal(r[iPy]) ? Number(r[iPy]) : NaN;
      const parsed = parseIncidenceCountCell(iCases >= 0 ? r[iCases] : null);
      if (!Number.isFinite(py) || py <= 0 || (!parsed.censored && !Number.isFinite(parsed.count))) continue;

      const site = resolveIrEntity(r, siteNameSpecs, siteIdSpecs, siteNameById, '') || t.name;
      const cohortPart = resolveIrEntity(r, cohortNameSpecs, cohortIdSpecs, cohortNameById, 'Cohort');
      const outcomePart = resolveIrEntity(r, outcomeNameSpecs, outcomeIdSpecs, outcomeNameById, 'Outcome');
      const stratumPart = iStratum >= 0 && hasCellVal(r[iStratum]) ? String(r[iStratum]).trim() : '';
      const agePart = iAge >= 0 && !isBlankOrAll(r[iAge]) ? String(r[iAge]).trim() : '';
      const genPart = iGen >= 0 && !isBlankOrAll(r[iGen]) ? String(r[iGen]).trim() : '';
      const yearPart = iYear >= 0 && !isBlankOrAll(r[iYear])
        ? String(normalizeId(r[iYear]) ?? String(r[iYear]).trim())
        : '';

      const baseParts = [];
      if (cohortPart) baseParts.push(cohortPart);
      if (outcomePart && outcomePart !== cohortPart) baseParts.push(outcomePart);
      if (stratumPart && stratumPart !== cohortPart && stratumPart !== outcomePart) baseParts.push(stratumPart);
      const subParts = [agePart, genPart, yearPart].filter(Boolean);

      let label;
      if (baseParts.length && subParts.length) {
        label = `${baseParts.join(' · ')} · ${subParts.join(' · ')}`;
      } else if (baseParts.length) {
        label = hasStratCols ? `${baseParts.join(' · ')} · Overall` : baseParts.join(' · ');
      } else if (subParts.length) {
        label = subParts.join(' · ');
      } else {
        label = 'Overall';
      }
      const groupKey = [cohortPart, outcomePart, stratumPart, agePart, genPart, yearPart].join('\u0000');

      distinctSites.add(site);
      let g = groups.get(groupKey);
      if (!g) {
        g = {
          key: label,
          stratDimCount: subParts.length,
          distinctSites: new Set(),
          rows: 0,
          censoredSiteSet: new Set(),
          censoredRows: 0,
          obsCases: 0,
          minCensoredCases: 0,
          maxCensoredCases: 0,
          obsPy: 0,
          totalPy: 0,
          siteEntries: [],
        };
        groups.set(groupKey, g);
      }
      g.distinctSites.add(site);
      g.rows += 1;
      g.totalPy += py;
      if (parsed.censored) {
        g.censoredSiteSet.add(site);
        g.censoredRows += 1;
        g.minCensoredCases += 1;
        g.maxCensoredCases += Math.max(1, parsed.threshold - 1);
      } else {
        g.obsCases += parsed.count;
        g.obsPy += py;
      }
      g.siteEntries.push({ site, parsed, py });
      siteRows.push([
        label,
        site,
        parsed.censored ? `<${parsed.threshold}` : parsed.count,
        py.toFixed(1),
        parsed.censored ? '[censored]' : ((parsed.count / py) * 1000).toFixed(2),
      ]);
    }
  }

  if (groups.size === 0) {
    throw new Error('No valid incidence-rate rows (cases + person_years) found.');
  }

  const headers = [
    'stratum',
    'sites_k',
    'censored_sites',
    'pooled_cases',
    'total_person_years',
    'pooled_ir_per_1000_py',
    'ci_or_bounds_95',
    'poisson_disp_p',
  ];

  // Present unstratified/overall cohort rows ahead of finer age/gender/year slices (stable order within each level)
  const orderedGroups = [...groups.values()].sort((a, b) => a.stratDimCount - b.stratDimCount);

  const rows = [];
  const plotItems = [];
  let totalCensored = 0;
  let duplicateSiteGroups = 0;

  for (const g of orderedGroups) {
    totalCensored += g.censoredRows;
    const siteCount = g.distinctSites.size;
    const censoredSiteCount = g.censoredSiteSet.size;
    const hasDupSite = g.rows > siteCount;
    if (hasDupSite) duplicateSiteGroups += 1;
    let casesStr = '';
    let rateStr = '';
    let ciStr = '';
    let dispPStr = '—';

    if (g.censoredRows === 0) {
      if (isSuppressedCount(g.obsCases, minCellCount)) {
        casesStr = `<${minCellCount}`;
        rateStr = '[suppressed]';
        ciStr = '[suppressed]';
      } else {
        const ci = byarPoissonCi(g.obsCases, g.totalPy);
        casesStr = String(g.obsCases);
        rateStr = ci.rate.toFixed(2);
        ciStr = `${ci.lower.toFixed(2)}–${ci.upper.toFixed(2)}`;
        plotItems.push({
          label: g.key,
          value: ci.rate,
          displayValue: `${ci.rate.toFixed(2)} / 1k PY`,
        });
        // Poisson dispersion chi-square across independent uncensored sites
        if (siteCount >= 2 && !hasDupSite && g.obsCases > 0) {
          const lambda = g.obsCases / g.totalPy;
          let x2 = 0;
          for (const se of g.siteEntries) {
            const expected = lambda * se.py;
            if (expected > 0) x2 += ((se.parsed.count - expected) ** 2) / expected;
          }
          const pDisp = chiSqPValue(x2, siteCount - 1);
          dispPStr = pDisp < 0.0001 ? '<0.0001' : pDisp.toFixed(4);
        }
      }
    } else {
      const loCases = g.obsCases + g.minCensoredCases;
      const hiCases = g.obsCases + g.maxCensoredCases;
      const loRate = (loCases / g.totalPy) * 1000;
      const hiRate = (hiCases / g.totalPy) * 1000;
      if (hiCases < minCellCount) {
        casesStr = `<${minCellCount}`;
        rateStr = '[suppressed]';
        ciStr = '[suppressed]';
      } else {
        casesStr = `${loCases}–${hiCases} (bounded)`;
        rateStr = `${loRate.toFixed(2)}–${hiRate.toFixed(2)}`;
        ciStr = `Censoring bounds (${g.censoredRows} censored)`;
        plotItems.push({
          label: `${g.key} (midpoint)`,
          value: Number(((loRate + hiRate) / 2).toFixed(2)),
          displayValue: `${loRate.toFixed(2)}–${hiRate.toFixed(2)}`,
        });
      }
    }

    rows.push([
      g.key,
      hasDupSite ? `${siteCount} (${g.rows} rows)` : siteCount,
      g.censoredRows > censoredSiteCount ? `${censoredSiteCount} (${g.censoredRows} rows)` : censoredSiteCount,
      casesStr,
      g.totalPy.toFixed(1),
      rateStr,
      ciStr,
      dispPStr,
    ]);
  }

  const pooledCsv = toCsv(headers, rows, { spreadsheetSafe: true });
  const siteCsv = toCsv(['stratum', 'site', 'cases', 'person_years', 'site_ir_per_1000_py'], siteRows, { spreadsheetSafe: true });
  const summaryJson = JSON.stringify({
    mode: 'incidence_rates',
    sites: [...distinctSites],
    strataCount: groups.size,
    censoredSiteEntries: totalCensored,
    duplicateSiteGroups,
  }, null, 2);

  const stats = {
    'Mode': 'Pooled Incidence Rates',
    'Contributing Sites': distinctSites.size,
    'Strata Pooled': groups.size,
    'Censored Site Cells': totalCensored,
  };

  const dupNote = duplicateSiteGroups > 0
    ? ` Warning: ${duplicateSiteGroups} stratum/strata contain multiple rows from the same site.`
    : '';
  const note = `Pooled incidence rates across ${distinctSites.size} sites and ${groups.size} strata.${totalCensored > 0 ? ` Preserved ${totalCensored} OHDSI-censored (<k) site cells as exact lower/upper case & rate bounds rather than dropping them.` : ' Uncensored rates include Byar Poisson 95% CIs and site dispersion tests.'}${dupNote}`;

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: pooledCsv,
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats,
    plot: plotItems.length > 0
      ? {
        kind: 'hbar',
        title: 'Network Pooled Incidence Rates (per 1,000 PY)',
        xLabel: 'Incidence rate per 1,000 PY',
        items: plotItems.slice(0, 20),
      }
      : null,
    note,
    artifacts: [
      { name: 'network_pooled_results.csv', mime: 'text/csv', content: pooledCsv, label: 'Pooled incidence rates CSV' },
      { name: 'network_site_contributions.csv', mime: 'text/csv', content: siteCsv, label: 'Site incidence contributions CSV' },
      { name: 'network_study_summary.json', mime: 'application/json', content: summaryJson, label: 'Network summary JSON' },
    ],
    details: {
      mode: 'incidence_rates',
      sitesCount: distinctSites.size,
      strataCount: groups.size,
      censoredSiteEntries: totalCensored,
      duplicateSiteGroups,
    },
  };
}

function poolMeanSd(items) {
  // Exact parallel-variance (Chan-Golub-LeVeque) pooling across independent sites
  const valid = items.filter(x => Number.isFinite(x.n) && x.n > 0 && Number.isFinite(x.mean));
  if (valid.length === 0) return { n: 0, mean: NaN, sd: NaN };
  const totalN = valid.reduce((s, x) => s + x.n, 0);
  const pooledMean = valid.reduce((s, x) => s + x.n * x.mean, 0) / totalN;
  const hasAllSd = valid.every(x => Number.isFinite(x.sd) && x.sd >= 0);
  let pooledSd = NaN;
  if (hasAllSd && totalN > 1) {
    let ssWithin = 0;
    let ssBetween = 0;
    for (const x of valid) {
      ssWithin += Math.max(0, x.n - 1) * (x.sd * x.sd);
      ssBetween += x.n * ((x.mean - pooledMean) ** 2);
    }
    pooledSd = Math.sqrt((ssWithin + ssBetween) / (totalN - 1));
  }
  return { n: totalN, mean: pooledMean, sd: pooledSd };
}

function runTable1Aggregation(t1Tables) {
  const groups = new Map();
  const distinctSites = new Set();
  const siteRows = [];
  let hasComp = false;

  for (const t of t1Tables) {
    const cols = t.columns;
    const iSite = findColumnIndex(cols, ['site', 'database_id', 'database', 'source_name', 'partner']);
    const iCov = findColumnIndex(cols, ['covariate', 'covariate_name', 'characteristic', 'variable', 'feature']);
    const iNt = findColumnIndex(cols, ['n_target', 'target_n', 'n', 'subjects', 'count']);
    const iMt = findColumnIndex(cols, ['mean_target', 'target_mean', 'mean', 'pct', 'proportion']);
    const iSt = findColumnIndex(cols, ['sd_target', 'target_sd', 'sd']);
    const iNc = findColumnIndex(cols, ['n_comp', 'comp_n', 'n_comparator', 'comparator_n']);
    const iMc = findColumnIndex(cols, ['mean_comp', 'comp_mean', 'mean_comparator', 'comparator_mean']);
    const iSc = findColumnIndex(cols, ['sd_comp', 'comp_sd', 'sd_comparator', 'comparator_sd']);

    for (const r of t.rows) {
      const site = iSite >= 0 && r[iSite] ? String(r[iSite]).trim() : t.name;
      const cov = iCov >= 0 && r[iCov] ? String(r[iCov]).trim() : null;
      if (!cov) continue;
      const nt = iNt >= 0 ? Number(r[iNt]) : NaN;
      const mt = iMt >= 0 ? Number(r[iMt]) : NaN;
      const st = iSt >= 0 && r[iSt] !== null && r[iSt] !== '' ? Number(r[iSt]) : NaN;
      const nc = iNc >= 0 ? Number(r[iNc]) : NaN;
      const mc = iMc >= 0 ? Number(r[iMc]) : NaN;
      const sc = iSc >= 0 && r[iSc] !== null && r[iSc] !== '' ? Number(r[iSc]) : NaN;
      if (!Number.isFinite(nt) || nt <= 0 || !Number.isFinite(mt)) continue;

      distinctSites.add(site);
      if (Number.isFinite(nc) && nc > 0 && Number.isFinite(mc)) hasComp = true;
      let g = groups.get(cov);
      if (!g) {
        g = { cov, target: [], comp: [] };
        groups.set(cov, g);
      }
      g.target.push({ site, n: nt, mean: mt, sd: st });
      if (Number.isFinite(nc) && nc > 0 && Number.isFinite(mc)) {
        g.comp.push({ site, n: nc, mean: mc, sd: sc });
      }
      siteRows.push([
        cov,
        site,
        nt,
        mt.toFixed(3),
        Number.isFinite(st) ? st.toFixed(3) : '—',
        Number.isFinite(nc) ? nc : '—',
        Number.isFinite(mc) ? mc.toFixed(3) : '—',
        Number.isFinite(sc) ? sc.toFixed(3) : '—',
      ]);
    }
  }

  if (groups.size === 0) {
    throw new Error('No valid Table 1 summary rows (covariate, n, mean) found.');
  }

  const headers = hasComp
    ? ['covariate', 'sites_k', 'target_n', 'target_mean', 'target_sd', 'comp_n', 'comp_mean', 'comp_sd', 'pooled_smd']
    : ['covariate', 'sites_k', 'total_n', 'pooled_mean', 'pooled_sd'];

  const rows = [];
  const plotItems = [];

  for (const g of groups.values()) {
    const pt = poolMeanSd(g.target);
    if (hasComp) {
      const pc = poolMeanSd(g.comp);
      let smd = NaN;
      if (Number.isFinite(pt.sd) && Number.isFinite(pc.sd)) {
        const denom = Math.sqrt((pt.sd * pt.sd + pc.sd * pc.sd) / 2);
        if (denom > 0) smd = (pt.mean - pc.mean) / denom;
      }
      rows.push([
        g.cov,
        g.target.length,
        pt.n,
        pt.mean.toFixed(3),
        Number.isFinite(pt.sd) ? pt.sd.toFixed(3) : '—',
        pc.n || '—',
        Number.isFinite(pc.mean) ? pc.mean.toFixed(3) : '—',
        Number.isFinite(pc.sd) ? pc.sd.toFixed(3) : '—',
        Number.isFinite(smd) ? smd.toFixed(3) : '—',
      ]);
      if (Number.isFinite(smd)) {
        plotItems.push({ label: g.cov, value: Math.abs(smd), displayValue: smd.toFixed(3) });
      }
    } else {
      rows.push([
        g.cov,
        g.target.length,
        pt.n,
        pt.mean.toFixed(3),
        Number.isFinite(pt.sd) ? pt.sd.toFixed(3) : '—',
      ]);
      plotItems.push({ label: g.cov, value: Math.abs(pt.mean), displayValue: pt.mean.toFixed(2) });
    }
  }

  const pooledCsv = toCsv(headers, rows, { spreadsheetSafe: true });
  const siteCsv = toCsv(['covariate', 'site', 'n_target', 'mean_target', 'sd_target', 'n_comp', 'mean_comp', 'sd_comp'], siteRows, { spreadsheetSafe: true });
  const summaryJson = JSON.stringify({
    mode: 'table1_summary',
    sites: [...distinctSites],
    covariatesCount: groups.size,
    hasComparator: hasComp,
  }, null, 2);

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: pooledCsv,
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats: {
      'Mode': 'Pooled Table 1 Summary',
      'Contributing Sites': distinctSites.size,
      'Covariates Pooled': groups.size,
      'Comparator Arm': hasComp ? 'Yes (pooled SMD)' : 'Single-arm',
    },
    plot: plotItems.length > 0
      ? {
        kind: 'hbar',
        title: hasComp ? 'Network Pooled |SMD| by Covariate' : 'Network Pooled Covariate Means',
        xLabel: hasComp ? '|Pooled SMD|' : 'Pooled mean',
        items: plotItems.slice(0, 20),
      }
      : null,
    note: `Aggregated ${groups.size} baseline characteristics across ${distinctSites.size} sites using exact Chan-Golub-LeVeque within+between-site variance decomposition.`,
    artifacts: [
      { name: 'network_pooled_results.csv', mime: 'text/csv', content: pooledCsv, label: 'Pooled Table 1 CSV' },
      { name: 'network_site_contributions.csv', mime: 'text/csv', content: siteCsv, label: 'Site Table 1 contributions CSV' },
      { name: 'network_study_summary.json', mime: 'application/json', content: summaryJson, label: 'Network summary JSON' },
    ],
    details: {
      mode: 'table1_summary',
      sitesCount: distinctSites.size,
      covariatesCount: groups.size,
      hasComparator: hasComp,
    },
  };
}

function runFederatedCdmSplit(dataset, params) {
  const tables = dataset.tables ?? {};
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const washoutDays = 365;
  const washoutMs = washoutDays * 86_400_000;
  const pAcc = tableAccessor(tables.person);
  const oAcc = tableAccessor(tables.observation_period);
  const cAcc = tableAccessor(tables.condition_occurrence);
  const dAcc = tableAccessor(tables.drug_exposure);
  const deathAcc = tableAccessor(tables.death);
  if (!pAcc || pAcc.rows.length === 0) {
    throw new Error('Provide multi-site aggregate CSVs (effect estimates, incidence rates, or Table 1 summaries) or an OMOP CDM archive with `person`.');
  }

  // Partition persons by care_site_id (>= 2 sites with >= 10 persons), else into 4 deterministic balanced virtual nodes
  const iPid = pAcc.index('person_id');
  const iCare = pAcc.index('care_site_id');

  const careCounts = new Map();
  if (iCare >= 0) {
    for (const r of pAcc.rows) {
      const cs = normalizeId(r[iCare]);
      if (cs && cs !== '0') careCounts.set(cs, (careCounts.get(cs) ?? 0) + 1);
    }
  }
  const viableCareSites = [...careCounts.entries()].filter(([, n]) => n >= 10);
  const useCareSite = viableCareSites.length >= 2;

  const personNode = new Map();
  let seqIdx = 0;
  for (const r of pAcc.rows) {
    const pid = iPid >= 0 ? normalizeId(r[iPid]) : null;
    if (!pid) continue;
    if (useCareSite) {
      const cs = normalizeId(r[iCare]);
      if (cs && careCounts.get(cs) >= 10) personNode.set(pid, `CareSite_${cs}`);
    } else {
      const numId = Number(pid);
      const bucket = Number.isFinite(numId) ? (Math.abs(Math.trunc(numId)) % 4) : (seqIdx % 4);
      personNode.set(pid, `VirtualNode_${bucket + 1}`);
      seqIdx += 1;
    }
  }

  // Load observation periods and death dates for true incident-case time-at-risk calculation
  const obsByPerson = new Map();
  if (oAcc) {
    const oPid = oAcc.index('person_id');
    const oStart = oAcc.index('observation_period_start_date');
    const oEnd = oAcc.index('observation_period_end_date');
    for (const r of oAcc.rows) {
      const pid = oPid >= 0 ? normalizeId(r[oPid]) : null;
      const s = oStart >= 0 ? parseIsoDate(r[oStart]) : null;
      const e = oEnd >= 0 ? parseIsoDate(r[oEnd]) : null;
      if (!pid || s === null || e === null || e < s) continue;
      let spans = obsByPerson.get(pid);
      if (!spans) {
        spans = [];
        obsByPerson.set(pid, spans);
      }
      spans.push([s, e]);
    }
    for (const spans of obsByPerson.values()) spans.sort((a, b) => a[0] - b[0]);
  }

  const deathByPerson = new Map();
  if (deathAcc) {
    const dPid = deathAcc.index('person_id');
    const dDt = deathAcc.index('death_date');
    for (const r of deathAcc.rows) {
      const pid = dPid >= 0 ? normalizeId(r[dPid]) : null;
      const ms = dDt >= 0 ? parseIsoDate(r[dDt]) : null;
      if (pid && ms !== null) deathByPerson.set(pid, ms);
    }
  }

  const condAcc = cAcc && cAcc.rows.length > 0 ? cAcc : dAcc;
  if (!condAcc || condAcc.rows.length === 0) {
    throw new Error('OMOP CDM archive has no condition_occurrence or drug_exposure records to aggregate across nodes.');
  }
  const colName = condAcc === cAcc ? 'condition_concept_id' : 'drug_concept_id';
  const dateColName = condAcc === cAcc ? 'condition_start_date' : 'drug_exposure_start_date';
  const iCid = condAcc.index(colName);
  const iEvPid = condAcc.index('person_id');
  const iEvDate = condAcc.index(dateColName);

  const conceptNames = new Map();
  const vAcc = tableAccessor(tables.concept);
  if (vAcc) {
    const vi = vAcc.index('concept_id');
    const vn = vAcc.index('concept_name');
    for (const r of vAcc.rows) {
      const id = vi >= 0 ? normalizeId(r[vi]) : null;
      if (id && vn >= 0 && r[vn]) conceptNames.set(id, String(r[vn]));
    }
  }

  // Record earliest event date per (concept_id, person_id)
  const firstEventByConcept = new Map();
  for (const r of condAcc.rows) {
    const cid = iCid >= 0 ? normalizeId(r[iCid]) : null;
    const pid = iEvPid >= 0 ? normalizeId(r[iEvPid]) : null;
    const ms = iEvDate >= 0 ? parseIsoDate(r[iEvDate]) : null;
    if (!cid || cid === '0' || !pid || !personNode.has(pid) || ms === null) continue;
    let map = firstEventByConcept.get(cid);
    if (!map) {
      map = new Map();
      firstEventByConcept.set(cid, map);
    }
    const prev = map.get(pid);
    if (prev === undefined || ms < prev) map.set(pid, ms);
  }

  // Compute true incident cases & truncated person-time at risk per (concept, node),
  // excluding prevalent cases occurring on or before first observation_period start + 365-day washout.
  const conceptStats = [];
  const eligiblePersons = [...personNode.entries()].filter(([pid]) => (obsByPerson.get(pid)?.length ?? 0) > 0);
  const totalEligible = eligiblePersons.length;
  if (totalEligible === 0) {
    throw new Error('OMOP CDM archive has no valid observation_period spans for incident rate federation.');
  }

  for (const [cid, evMap] of firstEventByConcept.entries()) {
    const nodeData = new Map();
    let totalIncident = 0;
    let totalAtRisk = 0;
    for (const [pid, node] of eligiblePersons) {
      const spans = obsByPerson.get(pid);
      const firstEv = evMap.get(pid);
      const deathMs = deathByPerson.get(pid) ?? null;
      // Exclude prevalent cases prior to or within the washout period of first observation
      if (firstEv !== undefined && firstEv < spans[0][0] + washoutMs) continue;

      let tarDays = 0;
      let isIncident = false;
      for (const [lo, hi] of spans) {
        const tarStart = lo + washoutMs;
        if (tarStart > hi) continue;
        if (deathMs !== null && deathMs < tarStart) break;
        if (firstEv !== undefined && firstEv < tarStart) break;
        let end = hi;
        if (deathMs !== null && deathMs < end) end = deathMs;
        if (firstEv !== undefined && firstEv >= tarStart && firstEv <= end) {
          end = firstEv;
          isIncident = true;
        }
        if (end >= tarStart) {
          tarDays += daysBetween(tarStart, end) + 1;
        }
        if (isIncident || (deathMs !== null && deathMs <= end)) break;
      }
      if (tarDays <= 0) continue;
      totalAtRisk += 1;
      if (isIncident) totalIncident += 1;
      let nd = nodeData.get(node);
      if (!nd) {
        nd = { cases: 0, py: 0 };
        nodeData.set(node, nd);
      }
      if (isIncident) nd.cases += 1;
      nd.py += tarDays / 365.25;
    }
    if (totalIncident > 0 && totalAtRisk > 0) {
      conceptStats.push({ cid, totalIncident, totalAtRisk, nodeData });
    }
  }

  if (conceptStats.length === 0) {
    throw new Error('No incident events occurred after the 365-day washout window in the loaded OMOP CDM.');
  }

  // Prefer clinically realistic non-universal outcomes (<90% cumulative incidence), else top incident outcomes
  const nonUniversal = conceptStats.filter(c => c.totalIncident < c.totalAtRisk * 0.90);
  const pool = nonUniversal.length >= 3 ? nonUniversal : conceptStats;
  const picked = pool
    .sort((a, b) => b.totalIncident - a.totalIncident || a.cid.localeCompare(b.cid))
    .slice(0, 6);

  const syntheticIrRows = [];
  const allNodes = new Set();
  for (const item of picked) {
    const label = conceptNames.get(item.cid) ?? `Concept ${item.cid}`;
    for (const [node, nd] of item.nodeData.entries()) {
      allNodes.add(node);
      // Apply per-node OHDSI censoring before federation!
      const reported = isSuppressedCount(nd.cases, minCellCount) ? -minCellCount : nd.cases;
      syntheticIrRows.push([node, label, reported, nd.py.toFixed(2)]);
    }
  }

  const res = runIncidenceAggregation([
    {
      name: 'federated_cdm',
      columns: ['site', 'stratum', 'cases', 'person_years'],
      rows: syntheticIrRows,
    },
  ], params);

  const partDesc = useCareSite ? 'care_site_id' : '4 balanced virtual nodes (single-CDM emulation)';
  res.stats['CDM Partition'] = useCareSite ? 'care_site_id' : '4 virtual nodes (single-CDM emulation)';
  res.note = `Computed post-${washoutDays}d-washout incident cases and truncated time-at-risk across ${allNodes.size} nodes (${partDesc}) with per-node small-cell censoring (<${minCellCount}) applied prior to pooling. ${res.note}`;
  return res;
}

export function runNetworkAggregator(dataset, params = {}) {
  const modePref = String(params.analysisMode ?? 'auto').trim().toLowerCase();
  const tableList = collectCandidateTables(dataset);
  const { effectTables, irTables, t1Tables } = detectAggregateTables(tableList);

  if (modePref === 'effect_estimates' || (modePref === 'auto' && effectTables.length > 0)) {
    if (effectTables.length === 0) {
      throw new Error('Effect Meta-Analysis mode selected, but no table with (log_rr, se_log_rr) or (rr, ci_lower, ci_upper) columns was found.');
    }
    return runEffectAggregation(effectTables, params);
  }
  if (modePref === 'incidence_rates' || (modePref === 'auto' && irTables.length > 0)) {
    if (irTables.length === 0) {
      throw new Error('Incidence Rate mode selected, but no table with (cases/cohort_count, person_years) columns was found.');
    }
    return runIncidenceAggregation(irTables, params);
  }
  if (modePref === 'table1_summary' || (modePref === 'auto' && t1Tables.length > 0)) {
    if (t1Tables.length === 0) {
      throw new Error('Table 1 Summary mode selected, but no table with (covariate, n, mean) columns was found.');
    }
    return runTable1Aggregation(t1Tables);
  }

  return runFederatedCdmSplit(dataset, params);
}
