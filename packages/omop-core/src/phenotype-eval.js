import { tableAccessor } from './loader.js';
import { expandConceptSetWithStatus } from './cohort.js';
import {
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const Z_95 = 1.959963984540054;

/**
 * Wilson (1927) binomial score 95% confidence interval for proportion k / n.
 */
export function wilsonScoreCi(k, n, z = Z_95) {
  if (!Number.isFinite(n) || n <= 0) return { p: NaN, lower: NaN, upper: NaN };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    p,
    lower: Math.max(0, center - half),
    upper: Math.min(1, center + half),
  };
}

/**
 * Exact 2x2 phenotype diagnostic performance metrics:
 * Sensitivity, Specificity, PPV, NPV (all with Wilson 95% CIs), F1, Cohen's kappa,
 * Matthews Correlation Coefficient (MCC), and Rogan-Gladen (1978) misclassification-adjusted
 * true prevalence with delta-method standard error.
 */
export function computePhenotypeMetrics(tp, fp, fn, tn) {
  const n = tp + fp + fn + tn;
  const sens = wilsonScoreCi(tp, tp + fn);
  const spec = wilsonScoreCi(tn, tn + fp);
  const ppv = wilsonScoreCi(tp, tp + fp);
  const npv = wilsonScoreCi(tn, tn + fn);
  const apparentPrev = wilsonScoreCi(tp + fp, n);
  const refPrev = wilsonScoreCi(tp + fn, n);

  const f1 = (2 * tp + fp + fn) > 0 ? (2 * tp) / (2 * tp + fp + fn) : NaN;

  // Cohen's kappa (1960)
  let kappa = NaN;
  if (n > 0) {
    const po = (tp + tn) / n;
    const pe = (((tp + fp) * (tp + fn)) + ((fn + tn) * (fp + tn))) / (n * n);
    kappa = Math.abs(1 - pe) > 1e-12 ? (po - pe) / (1 - pe) : NaN;
  }

  // Matthews Correlation Coefficient (MCC, Matthews 1975)
  const mccDen = Math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn));
  const mcc = mccDen > 0 ? (tp * tn - fp * fn) / mccDen : NaN;

  // Rogan-Gladen (1978) adjusted prevalence: pi_hat = (p_app + Sp - 1) / (Se + Sp - 1)
  let roganGladen = NaN;
  let roganGladenSe = NaN;
  const denom = sens.p + spec.p - 1;
  if (Number.isFinite(denom) && Math.abs(denom) > 1e-6 && n > 0) {
    const rawRg = (apparentPrev.p + spec.p - 1) / denom;
    roganGladen = Math.max(0, Math.min(1, rawRg));
    const varP = (apparentPrev.p * (1 - apparentPrev.p)) / n;
    const varSe = (tp + fn) > 0 ? (sens.p * (1 - sens.p)) / (tp + fn) : 0;
    const varSp = (tn + fp) > 0 ? (spec.p * (1 - spec.p)) / (tn + fp) : 0;
    const seTerm = varP + (roganGladen ** 2) * varSe + ((1 - roganGladen) ** 2) * varSp;
    roganGladenSe = Math.sqrt(Math.max(0, seTerm)) / Math.abs(denom);
  }

  return {
    tp,
    fp,
    fn,
    tn,
    n,
    sens,
    spec,
    ppv,
    npv,
    apparentPrev,
    refPrev,
    f1,
    kappa,
    mcc,
    roganGladen,
    roganGladenSe,
  };
}

function parseConceptSet(raw) {
  return new Set(
    String(raw ?? '')
      .split(/[\s,;]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isFinite(n) && n > 0),
  );
}

function expandConceptIds(tables, seedSet, includeDescendants, warnings = null) {
  const exp = expandConceptSetWithStatus(tables, seedSet, { includeDescendants, includeMapped: false });
  if (exp.warning && warnings && !warnings.includes(exp.warning)) {
    warnings.push(exp.warning);
  }
  return exp.ids;
}

const DOMAIN_SPEC = {
  condition_occurrence: { table: 'condition_occurrence', cid: 'condition_concept_id', date: 'condition_start_date', shortLabel: 'condition' },
  drug_exposure: { table: 'drug_exposure', cid: 'drug_concept_id', date: 'drug_exposure_start_date', shortLabel: 'drug' },
  drug_era: { table: 'drug_era', cid: 'drug_concept_id', date: 'drug_era_start_date', shortLabel: 'drug era' },
  procedure_occurrence: { table: 'procedure_occurrence', cid: 'procedure_concept_id', date: 'procedure_date', shortLabel: 'procedure' },
  measurement: { table: 'measurement', cid: 'measurement_concept_id', date: 'measurement_date', shortLabel: 'measurement' },
};

function countDistinctDaysPerPerson(tables, domainKey, conceptIds) {
  const spec = DOMAIN_SPEC[domainKey] ?? DOMAIN_SPEC.condition_occurrence;
  const acc = tableAccessor(tables[spec.table]);
  const counts = new Map();
  if (!acc || !acc.rows.length || !conceptIds.size) return counts;
  const pCol = acc.index('person_id');
  const cCol = acc.index(spec.cid);
  const dCol = acc.index(spec.date);
  if (pCol < 0 || cCol < 0) return counts;

  const daysByPerson = new Map();
  for (const r of acc.rows) {
    if (r[pCol] === null) continue;
    const cid = Number(r[cCol]);
    if (!conceptIds.has(cid)) continue;
    const pid = String(r[pCol]);
    let set = daysByPerson.get(pid);
    if (!set) {
      set = new Set();
      daysByPerson.set(pid, set);
    }
    const ms = dCol >= 0 ? parseIsoDate(r[dCol]) : null;
    set.add(ms !== null ? String(Math.floor(ms / 86_400_000)) : `row_${set.size}`);
  }
  for (const [pid, set] of daysByPerson.entries()) counts.set(pid, set.size);
  return counts;
}

/**
 * OMOP Phenotype Validation & Evaluation Engine:
 * Evaluates a candidate OMOP phenotype (concept set + min distinct occurrence days) against an
 * independent reference cohort (explicit reference domain & concept IDs), or optionally against
 * a PheValuator-style xSpec/xSens proxy cohort (xSpec >= N days as positive, xSens = 0 days as
 * negative, excluding 1..(N-1)-day indeterminate subjects — explicitly flagged as self-referential
 * when derived from the candidate concept itself).
 * Computes Wilson 95% CIs, F1, Cohen's kappa, MCC, Rogan-Gladen prevalence, and differencing-safe
 * occurrence-threshold sweep curves with strict 2x2 small-cell suppression.
 */
export function runPhenotypeEvaluation(bundle, params = {}) {
  const { tables } = bundle;
  const candidateDomain = String(params.candidateDomain ?? 'drug_era');
  const referenceDomain = String(params.referenceDomain ?? 'condition_occurrence');
  const candidateSeeds = parseConceptSet(params.candidateConceptIds);
  const referenceSeeds = parseConceptSet(params.referenceConceptIds);
  const minOccurrences = Math.max(1, Math.min(20, Number(params.minOccurrences ?? 1)));
  const xSpecMinOccurrences = Math.max(2, Math.min(20, Number(params.xSpecMinOccurrences ?? 5)));
  const includeDescendants = params.includeDescendants !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  if (!candidateSeeds.size) {
    throw new Error('Specify at least one candidate phenotype concept_id.');
  }

  const personAcc = tableAccessor(tables.person);
  if (!personAcc || !personAcc.rows.length) {
    throw new Error('Load an OMOP CDM dataset with a populated person table.');
  }
  const pCol = personAcc.index('person_id');
  const fullPopulation = new Set();
  for (const r of personAcc.rows) {
    if (r[pCol] !== null) fullPopulation.add(String(r[pCol]));
  }
  if (fullPopulation.size < 2) {
    throw new Error('Need at least 2 persons in the person table for phenotype evaluation.');
  }

  const warnings = [];
  const candSpec = DOMAIN_SPEC[candidateDomain];
  if (!candSpec) {
    throw new Error(`Unsupported candidate domain: ${candidateDomain}.`);
  }
  const candAcc = tableAccessor(tables[candSpec.table]);
  if (!candAcc || !candAcc.rows.length) {
    throw new Error(`Table ${candSpec.table} is not present (or empty) in the loaded OMOP dataset for candidate domain "${candidateDomain}".`);
  }

  const useSilverXSpec = !referenceSeeds.size;
  let refSpec = null;
  if (!useSilverXSpec) {
    refSpec = DOMAIN_SPEC[referenceDomain];
    if (!refSpec) {
      throw new Error(`Unsupported reference domain: ${referenceDomain}.`);
    }
    const refAcc = tableAccessor(tables[refSpec.table]);
    if (!refAcc || !refAcc.rows.length) {
      throw new Error(`Table ${refSpec.table} is not present (or empty) in the loaded OMOP dataset for reference domain "${referenceDomain}".`);
    }
  }

  const warnSuffix = () => (warnings.length ? ` ${warnings.join(' ')}` : '');
  const candConceptIds = expandConceptIds(tables, candidateSeeds, includeDescendants, warnings);
  const candCounts = countDistinctDaysPerPerson(tables, candidateDomain, candConceptIds);
  let candMatchedPersons = 0;
  for (const pid of fullPopulation) {
    if ((candCounts.get(pid) ?? 0) >= 1) candMatchedPersons += 1;
  }
  if (candMatchedPersons === 0) {
    throw new Error(`No records matched candidate concept ID(s) (${[...candidateSeeds].join(', ')}) in ${candSpec.table}. Check the concept IDs or candidate domain.${warnSuffix()}`);
  }

  // Reference cohort: independent explicit concepts, OR PheValuator xSpec/xSens proxy
  // (xSpec >= xSpecMinOccurrences positive, xSens == 0 negative, 1..(xSpec-1) excluded as indeterminate).
  const evalPopulation = new Set();
  const refPositiveSet = new Set();
  let excludedIndeterminate = 0;

  if (useSilverXSpec) {
    for (const pid of fullPopulation) {
      const cnt = candCounts.get(pid) ?? 0;
      if (cnt >= xSpecMinOccurrences) {
        evalPopulation.add(pid);
        refPositiveSet.add(pid);
      } else if (cnt === 0) {
        evalPopulation.add(pid);
      } else {
        excludedIndeterminate += 1;
      }
    }
    if (refPositiveSet.size === 0) {
      throw new Error(`No subjects had >= ${xSpecMinOccurrences} distinct ${candSpec.table} day(s) for the xSpec proxy reference. Lower xSpecMinOccurrences or provide explicit reference concept IDs.${warnSuffix()}`);
    }
  } else {
    const refConceptIds = expandConceptIds(tables, referenceSeeds, includeDescendants, warnings);
    const refCounts = countDistinctDaysPerPerson(tables, referenceDomain, refConceptIds);
    for (const pid of fullPopulation) {
      evalPopulation.add(pid);
      if ((refCounts.get(pid) ?? 0) >= 1) refPositiveSet.add(pid);
    }
    if (refPositiveSet.size === 0) {
      throw new Error(`No records matched reference concept ID(s) (${[...referenceSeeds].join(', ')}) in ${refSpec.table}. Check the concept IDs or reference domain.${warnSuffix()}`);
    }
  }

  // Flag circularity if xSpec proxy is active or if explicit reference overlaps candidate in the same domain
  const explicitOverlap = !useSilverXSpec
    && candidateDomain === referenceDomain
    && [...candidateSeeds].some(id => referenceSeeds.has(id));
  const isCircularReference = useSilverXSpec || explicitOverlap;

  const evaluateThreshold = thresh => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const pid of evalPopulation) {
      const predPos = (candCounts.get(pid) ?? 0) >= thresh;
      const refPos = refPositiveSet.has(pid);
      if (predPos && refPos) tp += 1;
      else if (predPos && !refPos) fp += 1;
      else if (!predPos && refPos) fn += 1;
      else tn += 1;
    }
    return computePhenotypeMetrics(tp, fp, fn, tn);
  };

  const primary = evaluateThreshold(minOccurrences);

  // Exact 2x2 suppression: suppress ALL 4 cells & derived proportions whenever ANY non-zero cell
  // in {tp, fp, fn, tn} is in [1, minCellCount - 1] (or when total evaluated N < minCellCount).
  const is2x2Suppressed = m => isSuppressedCount(m.n, minCellCount)
    || isSuppressedCount(m.tp, minCellCount)
    || isSuppressedCount(m.fp, minCellCount)
    || isSuppressedCount(m.fn, minCellCount)
    || isSuppressedCount(m.tn, minCellCount);

  const primarySup = is2x2Suppressed(primary);
  const fmtPct = (v, sup) => (sup ? '[suppressed]' : !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`);
  const fmtCi = (ci, sup) => (sup ? '[suppressed]' : !Number.isFinite(ci.p) ? '—' : `${(ci.lower * 100).toFixed(1)}%–${(ci.upper * 100).toFixed(1)}%`);
  const fmtNum = (v, sup, digits = 3) => (sup ? '[suppressed]' : !Number.isFinite(v) ? '—' : v.toFixed(digits));

  const headers = ['metric', 'estimate', 'ci_95', 'numerator', 'denominator', 'notes'];
  const rows = [
    [
      'Sensitivity (Recall)',
      fmtPct(primary.sens.p, primarySup),
      fmtCi(primary.sens, primarySup),
      primarySup ? '[suppressed]' : String(primary.tp),
      primarySup ? '[suppressed]' : String(primary.tp + primary.fn),
      'TP / (TP + FN); Wilson score 95% CI',
    ],
    [
      'Specificity',
      fmtPct(primary.spec.p, primarySup),
      fmtCi(primary.spec, primarySup),
      primarySup ? '[suppressed]' : String(primary.tn),
      primarySup ? '[suppressed]' : String(primary.tn + primary.fp),
      'TN / (TN + FP); Wilson score 95% CI',
    ],
    [
      'Positive Predictive Value (PPV)',
      fmtPct(primary.ppv.p, primarySup),
      fmtCi(primary.ppv, primarySup),
      primarySup ? '[suppressed]' : String(primary.tp),
      primarySup ? '[suppressed]' : String(primary.tp + primary.fp),
      'TP / (TP + FP); precision',
    ],
    [
      'Negative Predictive Value (NPV)',
      fmtPct(primary.npv.p, primarySup),
      fmtCi(primary.npv, primarySup),
      primarySup ? '[suppressed]' : String(primary.tn),
      primarySup ? '[suppressed]' : String(primary.tn + primary.fn),
      'TN / (TN + FN)',
    ],
    [
      'F1 Score',
      fmtNum(primary.f1, primarySup),
      '—',
      '—',
      '—',
      'Harmonic mean of PPV and Sensitivity',
    ],
    [
      "Cohen's Kappa (κ)",
      fmtNum(primary.kappa, primarySup),
      '—',
      '—',
      '—',
      'Chance-corrected agreement vs reference standard',
    ],
    [
      'Matthews Correlation (MCC)',
      fmtNum(primary.mcc, primarySup),
      '—',
      '—',
      '—',
      'Balanced 2x2 correlation coefficient (Matthews 1975)',
    ],
    [
      'Apparent Phenotype Prevalence',
      fmtPct(primary.apparentPrev.p, primarySup),
      fmtCi(primary.apparentPrev, primarySup),
      primarySup ? '[suppressed]' : String(primary.tp + primary.fp),
      suppressSmallCell(primary.n, minCellCount),
      'Uncorrected candidate cohort proportion',
    ],
    [
      'Rogan–Gladen Adjusted Prevalence',
      fmtPct(primary.roganGladen, primarySup),
      primarySup
        ? '[suppressed]'
        : (!Number.isFinite(primary.roganGladen) || !Number.isFinite(primary.roganGladenSe))
          ? '—'
          : `${(Math.max(0, primary.roganGladen - Z_95 * primary.roganGladenSe) * 100).toFixed(1)}%–${(Math.min(1, primary.roganGladen + Z_95 * primary.roganGladenSe) * 100).toFixed(1)}%`,
      '—',
      suppressSmallCell(primary.n, minCellCount),
      'Rogan & Gladen (1978); equals reference prevalence in-sample (adjusts when Se/Sp are external)',
    ],
  ];

  // Threshold sweep across min distinct occurrence days (1, 2, 3, 5, minOccurrences).
  // Pairwise differencing protection: never publish two sweep rows whose |tp_a - tp_b|, |fp_a - fp_b|,
  // |fn_a - fn_b|, or |tn_a - tn_b| falls in [1, minCellCount - 1], preventing exact recovery of
  // single-threshold count strata via subtraction.
  const thresholds = [...new Set([1, 2, 3, 5, minOccurrences])].sort((a, b) => a - b);
  const sweepMetrics = thresholds.map(th => ({ th, m: evaluateThreshold(th) }));

  const diffSafeAgainst = (a, b) => {
    if (minCellCount <= 0) return true;
    const deltas = [
      Math.abs(a.tp - b.tp),
      Math.abs(a.fp - b.fp),
      Math.abs(a.fn - b.fn),
      Math.abs(a.tn - b.tn),
    ];
    return deltas.every(d => !isSuppressedCount(d, minCellCount));
  };

  const acceptedMetrics = [];
  const allowedSweepThresholds = new Set();
  if (!primarySup) {
    acceptedMetrics.push(primary);
    allowedSweepThresholds.add(minOccurrences);
  }
  for (const { th, m } of sweepMetrics) {
    if (allowedSweepThresholds.has(th)) continue;
    if (is2x2Suppressed(m)) continue;
    if (acceptedMetrics.every(prev => diffSafeAgainst(m, prev))) {
      acceptedMetrics.push(m);
      allowedSweepThresholds.add(th);
    }
  }

  const sweepHeaders = ['min_days', 'tp', 'fp', 'fn', 'tn', 'sensitivity_pct', 'specificity_pct', 'ppv_pct', 'f1'];
  const sweepRows = sweepMetrics.map(({ th, m }) => {
    const sup = !allowedSweepThresholds.has(th);
    return [
      `>= ${th}`,
      sup ? '[suppressed]' : String(m.tp),
      sup ? '[suppressed]' : String(m.fp),
      sup ? '[suppressed]' : String(m.fn),
      sup ? '[suppressed]' : String(m.tn),
      sup ? '[suppressed]' : !Number.isFinite(m.sens.p) ? '—' : Number((m.sens.p * 100).toFixed(1)),
      sup ? '[suppressed]' : !Number.isFinite(m.spec.p) ? '—' : Number((m.spec.p * 100).toFixed(1)),
      sup ? '[suppressed]' : !Number.isFinite(m.ppv.p) ? '—' : Number((m.ppv.p * 100).toFixed(1)),
      sup ? '[suppressed]' : !Number.isFinite(m.f1) ? '—' : Number(m.f1.toFixed(3)),
    ];
  });

  const chartItems = primarySup
    ? []
    : [
        { label: 'Sensitivity (%)', value: Number((primary.sens.p * 100).toFixed(1)) },
        { label: 'Specificity (%)', value: Number((primary.spec.p * 100).toFixed(1)) },
        { label: 'PPV / Precision (%)', value: Number((primary.ppv.p * 100).toFixed(1)) },
        { label: 'NPV (%)', value: Number((primary.npv.p * 100).toFixed(1)) },
        { label: 'F1 × 100', value: Number.isFinite(primary.f1) ? Number((primary.f1 * 100).toFixed(1)) : 0 },
      ].filter(item => Number.isFinite(item.value));

  const circularNote = isCircularReference
    ? ` Warning: self-referential ${useSilverXSpec ? `xSpec/xSens proxy (excluded ${suppressSmallCell(excludedIndeterminate, minCellCount)} indeterminate 1..${xSpecMinOccurrences - 1}d person(s) per PheValuator xSens)` : 'overlapping concept set'} — provide an independent reference concept set for unbiased validation.`
    : '';

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    sweepCsv: toCsv(sweepHeaders, sweepRows, { spreadsheetSafe: true }),
    stats: {
      'Evaluated N': suppressSmallCell(primary.n, minCellCount),
      'Reference Mode': useSilverXSpec
        ? `xSpec/xSens (>=${xSpecMinOccurrences}d vs 0d)`
        : `Independent (${DOMAIN_SPEC[referenceDomain]?.shortLabel ?? referenceDomain})`,
      'Sensitivity': fmtPct(primary.sens.p, primarySup),
      'Specificity': fmtPct(primary.spec.p, primarySup),
      'PPV / F1': primarySup ? '[suppressed]' : `${fmtPct(primary.ppv.p, false)} / ${fmtNum(primary.f1, false)}`,
      "Cohen's κ / MCC": primarySup ? '[suppressed]' : `${fmtNum(primary.kappa, false)} / ${fmtNum(primary.mcc, false)}`,
    },
    details: {
      populationN: suppressSmallCell(primary.n, minCellCount),
      referenceMode: useSilverXSpec ? 'self_referential_xspec_xsens' : 'explicit_reference',
      isCircularReference,
      excludedIndeterminate: useSilverXSpec ? suppressSmallCell(excludedIndeterminate, minCellCount) : 0,
      minOccurrences,
      tp: primarySup ? '[suppressed]' : String(primary.tp),
      fp: primarySup ? '[suppressed]' : String(primary.fp),
      fn: primarySup ? '[suppressed]' : String(primary.fn),
      tn: primarySup ? '[suppressed]' : String(primary.tn),
      sensitivity: primarySup || !Number.isFinite(primary.sens.p) ? null : Number(primary.sens.p.toFixed(4)),
      specificity: primarySup || !Number.isFinite(primary.spec.p) ? null : Number(primary.spec.p.toFixed(4)),
      ppv: primarySup || !Number.isFinite(primary.ppv.p) ? null : Number(primary.ppv.p.toFixed(4)),
      npv: primarySup || !Number.isFinite(primary.npv.p) ? null : Number(primary.npv.p.toFixed(4)),
      f1: primarySup || !Number.isFinite(primary.f1) ? null : Number(primary.f1.toFixed(4)),
      kappa: primarySup || !Number.isFinite(primary.kappa) ? null : Number(primary.kappa.toFixed(4)),
      mcc: primarySup || !Number.isFinite(primary.mcc) ? null : Number(primary.mcc.toFixed(4)),
      roganGladenPrevalence: primarySup || !Number.isFinite(primary.roganGladen) ? null : Number(primary.roganGladen.toFixed(4)),
      minCellCount,
      warnings,
      table: { headers: sweepHeaders, rows: sweepRows, count: sweepRows.length },
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `Phenotype diagnostic metrics (>=${minOccurrences} distinct day(s))`,
          xLabel: 'Percentage / Score (0–100)',
          items: chartItems,
        }
      : null,
    note: `Evaluated candidate phenotype (>=${minOccurrences} distinct ${candidateDomain} day(s)) across ${suppressSmallCell(primary.n, minCellCount)} persons against ${useSilverXSpec ? `xSpec/xSens proxy (>=${xSpecMinOccurrences}d vs 0d)` : `independent ${referenceDomain} reference concepts`}.${circularNote}${warnings.length ? ` ${warnings.join(' ')}` : ''}${minCellCount > 0 ? ` Strict 2x2 and pairwise sweep differencing suppression (<${minCellCount}) enforced.` : ''}`,
  };
}
