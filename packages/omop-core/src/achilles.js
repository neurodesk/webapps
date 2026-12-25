import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  daysBetween,
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { GENDER_LABELS } from './schema.js';

const ACHILLES_ANALYSIS_NAMES = {
  1: 'Number of persons',
  2: 'Number of persons by gender',
  3: 'Number of persons by year of birth',
  4: 'Number of persons by race',
  5: 'Number of persons by ethnicity',
  103: 'Age at first observation period',
  104: 'Age at first observation period by gender',
  105: 'Length of observation (days) of first observation period',
  106: 'Length of observation (days) of first observation period by gender',
  109: 'Number of persons with continuous observation in each year',
  113: 'Number of persons by number of observation periods',
  117: 'Number of persons with at least one day of observation in each month',
  200: 'Number of persons with at least one visit occurrence, by visit_concept_id',
  201: 'Number of visit occurrence records, by visit_concept_id',
  203: 'Number of distinct visit occurrence concepts per person',
  400: 'Number of persons with at least one condition occurrence, by condition_concept_id',
  401: 'Number of condition occurrence records, by condition_concept_id',
  600: 'Number of persons with at least one procedure occurrence, by procedure_concept_id',
  700: 'Number of persons with at least one drug exposure, by drug_concept_id',
  701: 'Number of drug exposure records, by drug_concept_id',
  1800: 'Number of persons with at least one measurement, by measurement_concept_id',
  1801: 'Number of measurement records, by measurement_concept_id',
};

function quantile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeDist(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((s, v) => s + v, 0) / n;
  const variance = n > 1 ? sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) : 0;
  return {
    count: n,
    min: sorted[0],
    p10: Math.round(quantile(sorted, 0.1)),
    p25: Math.round(quantile(sorted, 0.25)),
    median: Math.round(quantile(sorted, 0.5)),
    p75: Math.round(quantile(sorted, 0.75)),
    p90: Math.round(quantile(sorted, 0.9)),
    max: sorted[n - 1],
    mean: Number(mean.toFixed(1)),
    sd: Number(Math.sqrt(variance).toFixed(1)),
  };
}

const CONCEPT_STRATUM_1_ANALYSES = new Set([
  2, 4, 5, 200, 201, 400, 401, 600, 601, 700, 701, 1800, 1801, 2100, 2101,
]);

const PERSON_COUNT_ANALYSES = new Set([
  1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12,
  101, 102, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117,
  200, 202, 204, 212, 221,
  400, 402, 404,
  500, 502, 504,
  600, 602, 604,
  700, 702, 704,
  800, 802, 804,
  900, 902, 904,
  1000, 1002, 1004,
  1100, 1101, 1200,
  1300, 1302, 1304, 1312, 1321,
  1408, 1409, 1410, 1411, 1412, 1413, 1414, 1415,
  1800, 1802, 1804,
  2000, 2001, 2002, 2003, 2004,
  2100, 2102, 2104,
  2200,
]);

const RECORD_SHARE_ANALYSES = new Set([
  119, 201, 401, 501, 601, 701, 801, 901, 1001, 1301, 1801, 2101, 2201,
]);

function formatAchillesCount(raw, minCellCount) {
  if (!Number.isFinite(raw)) return '—';
  if (raw < 0) {
    const threshold = Math.max(Math.abs(raw), minCellCount);
    return `<${threshold}`;
  }
  return suppressSmallCell(raw, minCellCount);
}

function isAchillesSuppressed(raw, minCellCount) {
  if (!Number.isFinite(raw) || raw < 0) return true;
  return isSuppressedCount(raw, minCellCount);
}

/**
 * Complementary suppression on a complete partition summing to a published total
 * (e.g., Analysis 2 gender counts summing to Analysis 1 total persons).
 * Uses uniform '[suppressed]' whenever any cell in the partition is suppressed so
 * subtracting unsuppressed strata from the total cannot recover a small cell.
 */
function suppressPartition(entries, minCellCount) {
  const suppressedIdx = new Set();
  if (minCellCount > 0) {
    entries.forEach((e, idx) => {
      if (isSuppressedCount(e.count, minCellCount)) suppressedIdx.add(idx);
    });
    if (suppressedIdx.size === 1) {
      let bestIdx = -1;
      let bestCount = Infinity;
      entries.forEach((e, idx) => {
        if (!suppressedIdx.has(idx) && e.count > 0 && e.count < bestCount) {
          bestCount = e.count;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) suppressedIdx.add(bestIdx);
    }
  }
  return suppressedIdx;
}

function labelForConcept(concepts, rawId) {
  const s = String(rawId ?? '');
  if (!s || s === '0') return 'Unmapped (0)';
  const hit = concepts.get(s);
  if (hit?.concept_name) return hit.concept_name;
  const g = GENDER_LABELS[Number(s)];
  if (g) return g;
  return `Concept ${s}`;
}

function labelForStratum(analysisId, concepts, rawStratum) {
  const s = String(rawStratum ?? '');
  if (!s) return 'All';
  if (CONCEPT_STRATUM_1_ANALYSES.has(analysisId)) {
    return labelForConcept(concepts, s);
  }
  return s;
}

/**
 * Achilles Explorer: visualizes precomputed OHDSI `achilles_results` / `achilles_results_dist`
 * CSVs OR computes core Achilles characterization summaries locally on an OMOP CDM dataset.
 */
export function runAchillesExplorer(bundle, params = {}) {
  const { tables, cdmVersion } = bundle;
  const concepts = buildConceptLookup(tables);
  const focusDomain = String(params.focusDomain ?? 'Condition').trim();
  const topN = Math.max(3, Math.min(50, Number(params.topN ?? 12)));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));

  const precomputed = tableAccessor(tables.achilles_results);
  if (precomputed && precomputed.rows.length) {
    return summarizePrecomputedAchilles(precomputed, tableAccessor(tables.achilles_results_dist), concepts, { topN, minCellCount });
  }

  const person = tableAccessor(tables.person);
  if (!person || !person.rows.length) {
    throw new Error('Load either precomputed achilles_results.csv or an OMOP CDM dataset containing person.csv.');
  }

  // Analysis 2 (Gender), 3 (Year of birth), 4 (Race)
  // Deduplicate valid non-null person_id rows first so prevalence denominators match distinct valid persons.
  const pIdx = person.index('person_id');
  const gIdx = person.index('gender_concept_id');
  const yIdx = person.index('year_of_birth');
  const rIdx = person.index('race_concept_id');
  const validPersonIds = new Set();
  const genderCounts = new Map();
  const yobCounts = new Map();
  const raceCounts = new Map();
  const birthYears = [];
  let excludedBirthYears = 0;

  for (const r of person.rows) {
    if (pIdx >= 0) {
      const pidRaw = r[pIdx];
      if (pidRaw === null || pidRaw === undefined || String(pidRaw).trim() === '') continue;
      const pid = String(pidRaw);
      if (validPersonIds.has(pid)) continue;
      validPersonIds.add(pid);
    }
    const g = gIdx >= 0 && r[gIdx] !== null ? String(r[gIdx]) : '0';
    genderCounts.set(g, (genderCounts.get(g) ?? 0) + 1);
    const yRaw = yIdx >= 0 ? r[yIdx] : null;
    if (yRaw !== null && yRaw !== undefined && String(yRaw).trim() !== '') {
      const y = Number(yRaw);
      if (Number.isFinite(y) && y >= 1800 && y <= 3000) {
        birthYears.push(y);
        const yrKey = String(Math.trunc(y));
        yobCounts.set(yrKey, (yobCounts.get(yrKey) ?? 0) + 1);
      } else {
        excludedBirthYears += 1;
      }
    }
    const rc = rIdx >= 0 && r[rIdx] !== null ? String(r[rIdx]) : '0';
    raceCounts.set(rc, (raceCounts.get(rc) ?? 0) + 1);
  }

  const totalPersons = pIdx >= 0 ? validPersonIds.size : person.rows.length;
  const achillesRows = [];
  const pushRow = (analysisId, stratum1, stratumName, count, denom = totalPersons, forceSuppressed = false) => {
    achillesRows.push({
      analysis_id: analysisId,
      analysis_name: ACHILLES_ANALYSIS_NAMES[analysisId] ?? `Analysis ${analysisId}`,
      stratum_1: String(stratum1),
      stratum_name: stratumName,
      raw_count: count,
      count_value: forceSuppressed ? '[suppressed]' : suppressSmallCell(count, minCellCount),
      share_pct: forceSuppressed ? '—' : (denom ? formatSuppressedPercent(count, denom, minCellCount, 1) : '—'),
    });
  };

  pushRow(1, '', 'All persons', totalPersons, totalPersons);

  const genderEntries = [...genderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([g, count]) => ({ key: g, label: GENDER_LABELS[Number(g)] ?? labelForConcept(concepts, g), count }));
  const genderSup = suppressPartition(genderEntries, minCellCount);
  genderEntries.forEach((e, idx) => {
    pushRow(2, e.key, e.label, e.count, totalPersons, genderSup.has(idx));
  });

  const yobEntries = [...yobCounts.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([yr, count]) => ({ key: yr, label: yr, count }));
  const yobValidSum = yobEntries.reduce((s, e) => s + e.count, 0);
  const yobResidual = Math.max(0, totalPersons - yobValidSum);
  const yobPartition = yobResidual > 0
    ? [...yobEntries, { key: '__residual__', label: '__residual__', count: yobResidual }]
    : yobEntries;
  const yobSup = suppressPartition(yobPartition, minCellCount);
  const yobResidualSup = minCellCount > 0 && yobResidual > 0 && yobSup.has(yobEntries.length);
  yobEntries.forEach((e, idx) => {
    pushRow(3, e.key, e.label, e.count, totalPersons, yobSup.has(idx));
  });

  const raceEntries = [...raceCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([rc, count]) => ({ key: rc, label: labelForConcept(concepts, rc), count }));
  const raceSup = suppressPartition(raceEntries, minCellCount);
  raceEntries.forEach((e, idx) => {
    pushRow(4, e.key, e.label, e.count, totalPersons, raceSup.has(idx));
  });

  // Analysis 105 (Observation period duration distribution) & 109 (Continuous observation across entire calendar year)
  const distRows = [];
  const obsTable = tableAccessor(tables.observation_period);
  const obsDurations = [];
  const personsByYear = new Map();
  if (obsTable && obsTable.rows.length) {
    const pCol = obsTable.index('person_id');
    const sCol = obsTable.index('observation_period_start_date');
    const eCol = obsTable.index('observation_period_end_date');
    const firstObsByPerson = new Map();
    for (const r of obsTable.rows) {
      const pidRaw = pCol >= 0 ? r[pCol] : null;
      const pid = pidRaw !== null ? String(pidRaw) : null;
      const s = sCol >= 0 ? parseIsoDate(r[sCol]) : null;
      const e = eCol >= 0 ? parseIsoDate(r[eCol]) : null;
      if (pid === null || !validPersonIds.has(pid) || s === null || e === null || e < s) continue;
      const prev = firstObsByPerson.get(pid);
      if (!prev || s < prev[0]) firstObsByPerson.set(pid, [s, e]);
      const yStart = new Date(s).getUTCFullYear();
      const yEnd = new Date(e).getUTCFullYear();
      const loYear = Math.max(1800, yStart);
      const hiYear = Math.min(3000, yEnd, loYear + 200);
      for (let yr = loYear; yr <= hiYear; yr += 1) {
        // Standard OHDSI Achilles Analysis 109: continuous observation for the ENTIRE calendar year (Jan 1 – Dec 31)
        const jan1 = Date.UTC(yr, 0, 1);
        const dec31 = Date.UTC(yr, 11, 31);
        if (s <= jan1 && e >= dec31) {
          let set = personsByYear.get(yr);
          if (!set) {
            set = new Set();
            personsByYear.set(yr, set);
          }
          set.add(pid);
        }
      }
    }
    for (const [s, e] of firstObsByPerson.values()) {
      obsDurations.push(Math.max(0, daysBetween(s, e) ?? 0));
    }
    const obsDist = summarizeDist(obsDurations);
    if (obsDist && !isSuppressedCount(obsDist.count, minCellCount)) {
      distRows.push([
        105,
        ACHILLES_ANALYSIS_NAMES[105],
        suppressSmallCell(obsDist.count, minCellCount),
        minCellCount > 0 ? '—' : obsDist.min,
        obsDist.p25,
        obsDist.median,
        obsDist.p75,
        minCellCount > 0 ? '—' : obsDist.max,
        `${obsDist.mean} ± ${obsDist.sd}`,
      ]);
    }
    const coveredYears = [...personsByYear.entries()].sort((a, b) => a[0] - b[0]);
    for (const [yr, set] of coveredYears) {
      pushRow(109, yr, String(yr), set.size);
    }
  }

  const byDistSup = minCellCount > 0 && (
    isSuppressedCount(birthYears.length, minCellCount)
    || yobSup.size > 0
    || yobResidualSup
    || isSuppressedCount(yobResidual, minCellCount)
  );
  if (birthYears.length && !byDistSup) {
    const byDist = summarizeDist(birthYears);
    distRows.push([
      3,
      'Year of birth distribution',
      suppressSmallCell(byDist.count, minCellCount),
      minCellCount > 0 ? '—' : String(byDist.min),
      String(byDist.p25),
      String(byDist.median),
      String(byDist.p75),
      minCellCount > 0 ? '—' : String(byDist.max),
      `${byDist.mean} ± ${byDist.sd}`,
    ]);
  }

  // Domain prevalence (persons per concept) across Visit (200), Condition (400), Procedure (600), Drug (700), Measurement (1800)
  const domainSpecs = [
    { key: 'Visit', analysisId: 200, table: 'visit_occurrence', conceptCol: 'visit_concept_id' },
    { key: 'Condition', analysisId: 400, table: 'condition_occurrence', conceptCol: 'condition_concept_id' },
    { key: 'Procedure', analysisId: 600, table: 'procedure_occurrence', conceptCol: 'procedure_concept_id' },
    { key: 'Drug', analysisId: 700, table: 'drug_exposure', conceptCol: 'drug_concept_id' },
    { key: 'Measurement', analysisId: 1800, table: 'measurement', conceptCol: 'measurement_concept_id' },
  ];

  const domainTopItems = new Map();
  let domainsPopulated = 0;
  for (const ds of domainSpecs) {
    const acc = tableAccessor(tables[ds.table]);
    if (!acc || !acc.rows.length) continue;
    const pCol = acc.index('person_id');
    const cCol = acc.index(ds.conceptCol);
    if (pCol < 0 || cCol < 0) continue;
    domainsPopulated += 1;
    const personsByConcept = new Map();
    for (const r of acc.rows) {
      const pidRaw = r[pCol];
      const cid = r[cCol];
      if (pidRaw === null || cid === null) continue;
      const pid = String(pidRaw);
      if (!validPersonIds.has(pid)) continue;
      let set = personsByConcept.get(cid);
      if (!set) {
        set = new Set();
        personsByConcept.set(cid, set);
      }
      set.add(pid);
    }
    const topConcepts = [...personsByConcept.entries()]
      .map(([cid, set]) => ({ cid, count: set.size, name: labelForConcept(concepts, cid) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, topN);
    domainTopItems.set(ds.key, topConcepts);
    for (const item of topConcepts) {
      pushRow(ds.analysisId, item.cid, item.name, item.count);
    }
  }

  const headers = ['analysis_id', 'analysis_name', 'stratum_1', 'stratum_name', 'count_value', 'share_pct'];
  const rows = achillesRows.map(r => [r.analysis_id, r.analysis_name, r.stratum_1, r.stratum_name, r.count_value, r.share_pct]);

  const activeFocus = domainTopItems.has(focusDomain) ? focusDomain : ([...domainTopItems.keys()][0] ?? null);
  const chartSource = activeFocus
    ? (domainTopItems.get(activeFocus) ?? []).map(item => ({ label: item.name, value: item.count }))
    : yobEntries
      .filter((_, idx) => !yobSup.has(idx))
      .map(e => ({ label: e.label, value: e.count }));
  const chartItems = chartSource.filter(it => !isSuppressedCount(it.value, minCellCount)).slice(0, topN);

  const medianObs = obsDurations.length && !isSuppressedCount(obsDurations.length, minCellCount)
    ? `${Math.round(quantile([...obsDurations].sort((a, b) => a - b), 0.5)).toLocaleString('en-US')} d`
    : '—';

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats: {
      'Mode': 'Local Achilles',
      'Persons': suppressSmallCell(totalPersons, minCellCount),
      'Domains Populated': domainsPopulated,
      'Median Obs Duration': medianObs,
      'Analyses Emitted': rows.length,
      'CDM Version': cdmVersion,
    },
    details: {
      mode: 'local-achilles',
      totalPersons: suppressSmallCell(totalPersons, minCellCount),
      domainsPopulated,
      focusDomain: activeFocus,
      minCellCount,
      table: distRows.length
        ? {
            headers: ['Analysis ID', 'Distribution Metric', 'N', 'Min', 'P25', 'Median', 'P75', 'Max', 'Mean ± SD'],
            rows: distRows,
            count: distRows.length,
          }
        : null,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: activeFocus ? `Top ${activeFocus} concepts by unique persons` : 'Persons by year of birth',
          xLabel: 'Unique persons',
          items: chartItems,
        }
      : null,
    note: `Computed core Achilles characterization across ${suppressSmallCell(totalPersons, minCellCount)} persons and ${domainsPopulated} clinical domains.${excludedBirthYears > 0 ? ((minCellCount > 0 && (yobResidualSup || isSuppressedCount(excludedBirthYears, minCellCount) || isSuppressedCount(Math.max(0, totalPersons - excludedBirthYears), minCellCount) || isSuppressedCount(Math.max(0, yobResidual - excludedBirthYears), minCellCount))) ? ' Excluded row(s) with year_of_birth outside 1800–3000.' : ` Excluded ${excludedBirthYears} row(s) with year_of_birth outside 1800–3000.`) : ''}${minCellCount > 0 ? ` Counts <${minCellCount} suppressed (with partition complementary suppression & masked min/max).` : ''} Download standard achilles_results CSV.`,
  };
}

function summarizePrecomputedAchilles(resultsAcc, distAcc, concepts, { topN, minCellCount }) {
  const aIdx = resultsAcc.index('analysis_id');
  const s1Idx = resultsAcc.index('stratum_1');
  const cIdx = resultsAcc.index('count_value');
  if (aIdx < 0 || cIdx < 0) {
    throw new Error('achilles_results table requires analysis_id and count_value columns.');
  }

  let totalPersons = 0;
  const parsed = [];
  const analysisSet = new Set();
  for (const r of resultsAcc.rows) {
    const aid = Number(r[aIdx]);
    const rawCntStr = r[cIdx] !== null && r[cIdx] !== undefined ? String(r[cIdx]).trim() : '';
    const isTextSuppressed = /^<\s*\d+$/.test(rawCntStr) || /^\[suppressed\]$/i.test(rawCntStr);
    const cnt = isTextSuppressed ? Number.NaN : Number(rawCntStr.replace(/,/g, ''));
    if (!Number.isFinite(aid) || (!isTextSuppressed && !Number.isFinite(cnt))) continue;
    analysisSet.add(aid);
    const s1 = s1Idx >= 0 && r[s1Idx] !== null ? String(r[s1Idx]) : '';
    if (aid === 1 && Number.isFinite(cnt) && cnt > totalPersons) totalPersons = cnt;
    parsed.push({ aid, s1, cnt, rawSuppressed: isTextSuppressed ? rawCntStr : null });
  }

  // Complementary suppression across complete person partitions (Analysis 2 gender, 3 birth year, 4 race, 5 ethnicity)
  const PARTITION_ANALYSES = new Set([2, 3, 4, 5]);
  const sortedParsed = [...parsed].sort((a, b) => (
    a.aid - b.aid
    || (Number.isFinite(b.cnt) ? b.cnt : -Infinity) - (Number.isFinite(a.cnt) ? a.cnt : -Infinity)
  ));
  const suppressedRowIdx = new Set();
  if (minCellCount > 0) {
    const byAid = new Map();
    sortedParsed.forEach((p, idx) => {
      if (!PARTITION_ANALYSES.has(p.aid)) return;
      let list = byAid.get(p.aid);
      if (!list) {
        list = [];
        byAid.set(p.aid, list);
      }
      list.push({ idx, cnt: p.cnt, rawSuppressed: p.rawSuppressed });
    });
    for (const list of byAid.values()) {
      const supIndices = [];
      for (const item of list) {
        if (item.rawSuppressed !== null || isAchillesSuppressed(item.cnt, minCellCount)) supIndices.push(item.idx);
      }
      if (supIndices.length === 1) {
        let minVal = Infinity;
        let minIdx = -1;
        for (const item of list) {
          if (item.idx !== supIndices[0] && item.rawSuppressed === null && item.cnt > 0 && item.cnt < minVal) {
            minVal = item.cnt;
            minIdx = item.idx;
          }
        }
        if (minIdx >= 0) supIndices.push(minIdx);
      }
      for (const idx of supIndices) suppressedRowIdx.add(idx);
    }
  }

  // Precompute record-count totals for record-share analyses (only when no stratum is suppressed)
  const recordTotals = new Map();
  const recordHasSup = new Set();
  for (const p of sortedParsed) {
    if (!RECORD_SHARE_ANALYSES.has(p.aid)) continue;
    if (p.rawSuppressed !== null || isAchillesSuppressed(p.cnt, minCellCount)) {
      recordHasSup.add(p.aid);
    } else {
      recordTotals.set(p.aid, (recordTotals.get(p.aid) ?? 0) + p.cnt);
    }
  }

  const headers = ['analysis_id', 'analysis_name', 'stratum_1', 'stratum_name', 'count_value', 'share_pct'];
  const rows = sortedParsed.map((p, idx) => {
    const forceSup = suppressedRowIdx.has(idx);
    const sup = forceSup || p.rawSuppressed !== null || isAchillesSuppressed(p.cnt, minCellCount);
    let sharePct = '—';
    if (!sup) {
      if (PERSON_COUNT_ANALYSES.has(p.aid)) {
        if (totalPersons && p.cnt <= totalPersons) {
          sharePct = formatSuppressedPercent(p.cnt, totalPersons, minCellCount, 1);
        }
      } else if (RECORD_SHARE_ANALYSES.has(p.aid) && !recordHasSup.has(p.aid)) {
        const recTotal = recordTotals.get(p.aid) ?? 0;
        if (recTotal > 0 && p.cnt <= recTotal) {
          sharePct = formatSuppressedPercent(p.cnt, recTotal, minCellCount, 1);
        }
      }
    }
    return [
      p.aid,
      ACHILLES_ANALYSIS_NAMES[p.aid] ?? `Analysis ${p.aid}`,
      p.s1,
      labelForStratum(p.aid, concepts, p.s1),
      forceSup ? '[suppressed]' : (p.rawSuppressed ?? formatAchillesCount(p.cnt, minCellCount)),
      sharePct,
    ];
  });

  const distSummary = [];
  if (distAcc && distAcc.rows.length) {
    const da = distAcc.index('analysis_id');
    const ds1 = distAcc.index('stratum_1');
    const dc = distAcc.index('count_value');
    const dMed = distAcc.index('median_value');
    const dAvg = distAcc.index('avg_value');
    const dSd = distAcc.index('stdev_value');
    for (const r of distAcc.rows.slice(0, 20)) {
      const aid = Number(r[da]);
      const cnt = dc >= 0 ? Number(r[dc]) : 0;
      if (isAchillesSuppressed(cnt, minCellCount)) continue;
      const rawS1 = ds1 >= 0 && r[ds1] !== null ? String(r[ds1]).trim() : '';
      const s1Label = rawS1 ? (GENDER_LABELS[Number(rawS1)] ?? labelForConcept(concepts, rawS1)) : '';
      const baseName = ACHILLES_ANALYSIS_NAMES[aid] ?? `Analysis ${aid}`;
      distSummary.push([
        aid,
        s1Label ? `${baseName} (${s1Label})` : baseName,
        formatAchillesCount(cnt, minCellCount),
        dMed >= 0 ? (r[dMed] ?? '—') : '—',
        dAvg >= 0 ? `${r[dAvg] ?? '—'} ± ${dSd >= 0 ? (r[dSd] ?? '—') : '—'}` : '—',
      ]);
    }
  }

  const chartCandidates = sortedParsed
    .map((p, idx) => ({ p, idx }))
    .filter(({ p, idx }) => p.aid !== 1 && !suppressedRowIdx.has(idx) && !isAchillesSuppressed(p.cnt, minCellCount))
    .sort((a, b) => b.p.cnt - a.p.cnt)
    .slice(0, topN)
    .map(({ p }) => ({ label: p.s1 ? labelForStratum(p.aid, concepts, p.s1) : `Analysis ${p.aid}`, value: p.cnt }));

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats: {
      'Mode': 'Imported Achilles',
      'Persons': totalPersons ? suppressSmallCell(totalPersons, minCellCount) : '—',
      'Unique Analyses': analysisSet.size,
      'Result Rows': rows.length,
    },
    details: {
      mode: 'imported-achilles',
      totalPersons: totalPersons ? suppressSmallCell(totalPersons, minCellCount) : null,
      uniqueAnalyses: analysisSet.size,
      minCellCount,
      table: distSummary.length
        ? { headers: ['Analysis ID', 'Metric', 'Count', 'Median', 'Mean ± SD'], rows: distSummary, count: distSummary.length }
        : null,
    },
    plot: chartCandidates.length
      ? {
          kind: 'hbar',
          title: 'Top strata from imported achilles_results',
          xLabel: 'Count',
          items: chartCandidates,
        }
      : null,
    note: `Loaded ${rows.length} precomputed achilles_results rows spanning ${analysisSet.size} analysis IDs.`,
  };
}
