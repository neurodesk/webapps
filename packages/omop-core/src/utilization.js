import { buildConceptLookup, tableAccessor } from './loader.js';
import { byarPoissonRateCi } from './diagnostics.js';
import {
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const DAY_MS = 86_400_000;

// Standard OMOP Visit Concept IDs (including common MIMIC-IV / CMS / Place-of-Service descendants)
const STANDARD_VISIT_LABELS = new Map([
  [9201, 'Inpatient Visit'],
  [9202, 'Outpatient Visit'],
  [9203, 'Emergency Room Visit'],
  [262, 'Emergency Room and Inpatient Visit'],
  [581477, 'Office Visit'],
  [581476, 'Home Visit'],
  [581385, 'Observation Room'],
  [8870, 'Emergency Room - Hospital'],
  [8883, 'Ambulatory Surgical Center'],
  [38004207, 'Ambulatory Clinic / Center'],
  [42898160, 'Long Term Care Visit'],
  [32036, 'Laboratory Visit'],
  [32037, 'Intensive Care'],
  [5083, 'Telehealth'],
]);

const INPATIENT_CONCEPT_IDS = new Set([9201, 262, 32037, 8717, 38004515]);

function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function suppressPartition(counts, minCellCount, forcedSupIdx = null) {
  const supIdx = new Set();
  if (minCellCount <= 0) return { supIdx, suppressTotal: false };
  if (forcedSupIdx) {
    for (const i of forcedSupIdx) if (i >= 0 && i < counts.length) supIdx.add(i);
  }
  counts.forEach((v, idx) => {
    if (isSuppressedCount(v, minCellCount)) supIdx.add(idx);
  });
  let supSum = 0;
  let posCount = 0;
  for (const idx of supIdx) {
    supSum += counts[idx];
    if (counts[idx] > 0) posCount += 1;
  }
  const needsMore = () => {
    if (supIdx.size === 0) return false;
    if (supIdx.size === 1) return true;
    if (posCount > 0 && supSum < minCellCount + posCount - 1) return true;
    return isSuppressedCount(supSum, minCellCount);
  };
  while (needsMore()) {
    let minVal = Infinity;
    let minIdx = -1;
    counts.forEach((v, idx) => {
      if (!supIdx.has(idx) && v > 0 && v < minVal) {
        minVal = v;
        minIdx = idx;
      }
    });
    if (minIdx < 0) break;
    supIdx.add(minIdx);
    supSum += counts[minIdx];
    posCount += 1;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  return { supIdx, suppressTotal: isSuppressedCount(total, minCellCount) || needsMore() };
}

/**
 * Merge overlapping or adjacent day intervals [startDay, endDay] (inclusive).
 */
function mergeDayIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    const last = merged[merged.length - 1];
    if (s <= last[1] + 1) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/**
 * Compute all-cause hospital readmission rate within `windowDays` of discharge across inpatient stays.
 * 1. Overlapping, nested, or same-day transfer stays (`next.startDay <= cur.endDay`) are collapsed into
 *    a single acute inpatient episode so nested stays are never counted as fake readmissions.
 * 2. Episodes ending in in-hospital death (`deathDay <= episode.endDay`) are excluded.
 * 3. When `obsIntervalsByPerson` is provided, non-readmitted discharges without at least `windowDays`
 *    of post-discharge observation follow-up (or cut short by post-discharge censoring) are excluded.
 */
export function computeReadmissions(
  inpatientVisitsByPerson,
  deathDayByPerson,
  windowDays = 30,
  obsIntervalsByPerson = null,
) {
  let eligibleDischarges = 0;
  let readmissions = 0;
  let inHospitalDeathsExcluded = 0;
  let sameDayTransfersExcluded = 0;
  let insufficientFollowUpExcluded = 0;

  for (const [pid, list] of inpatientVisitsByPerson.entries()) {
    const sorted = [...list].sort((a, b) => a.startDay - b.startDay || b.endDay - a.endDay);
    const deathDay = deathDayByPerson.get(pid);
    const obsSpans = obsIntervalsByPerson?.get(pid) ?? null;

    // Step 1: collapse overlapping, nested, and same-day transfer stays into contiguous acute episodes
    const episodes = [];
    for (const stay of sorted) {
      const prev = episodes[episodes.length - 1];
      if (prev && stay.startDay <= prev.endDay) {
        if (stay.endDay > prev.endDay) prev.endDay = stay.endDay;
        sameDayTransfersExcluded += 1;
      } else {
        episodes.push({ startDay: stay.startDay, endDay: stay.endDay });
      }
    }

    for (let i = 0; i < episodes.length; i += 1) {
      const cur = episodes[i];
      if (deathDay !== undefined && deathDay <= cur.endDay) {
        inHospitalDeathsExcluded += 1;
        continue;
      }

      // Check observation-period coverage FIRST when observation_period is loaded so out-of-observation
      // discharges (and patients missing from observation_period) are excluded symmetrically regardless
      // of whether a subsequent readmission occurs.
      let obsEnd = null;
      if (obsIntervalsByPerson !== null) {
        const covering = obsSpans ? obsSpans.find(([s, e]) => cur.endDay >= s && cur.endDay <= e) : null;
        if (!covering) {
          insufficientFollowUpExcluded += 1;
          continue;
        }
        obsEnd = covering[1];
      }

      const next = episodes[i + 1];
      const hasReadmission = Boolean(
        next
        && next.startDay - cur.endDay >= 1
        && next.startDay - cur.endDay <= windowDays
        && (deathDay === undefined || next.startDay <= deathDay),
      );

      if (hasReadmission) {
        eligibleDischarges += 1;
        readmissions += 1;
        continue;
      }

      // Verify full post-discharge observation window for non-readmitted discharges
      if (obsEnd !== null && obsEnd < cur.endDay + windowDays) {
        if (deathDay === undefined || deathDay > obsEnd) {
          insufficientFollowUpExcluded += 1;
          continue;
        }
      }

      eligibleDischarges += 1;
    }
  }
  return {
    eligibleDischarges,
    readmissions,
    inHospitalDeathsExcluded,
    sameDayTransfersExcluded,
    insufficientFollowUpExcluded,
    rate: eligibleDischarges > 0 ? readmissions / eligibleDischarges : 0,
  };
}

/**
 * Parse a strict numeric value from a table cell (returning null for empty/null/undefined/NaN).
 */
function parseStrictNumber(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const val = Number(raw);
  return Number.isFinite(val) ? val : null;
}

/**
 * OMOP Healthcare Utilization, Length-of-Stay (LOS), 30-Day Readmission & Cost Profiler.
 */
export function runUtilizationProfile(bundle, params = {}) {
  const { tables } = bundle;
  const readmissionWindowDays = Math.max(1, Math.min(365, Number(params.readmissionWindowDays ?? 30)));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const visitAcc = tableAccessor(tables.visit_occurrence);
  if (!visitAcc || !visitAcc.rows.length) {
    throw new Error('Load an OMOP CDM dataset with a populated visit_occurrence table.');
  }

  const concepts = buildConceptLookup(tables);
  // Expand inpatient descendants if concept_ancestor is present
  const inpatientSet = new Set(INPATIENT_CONCEPT_IDS);
  const ancAcc = tableAccessor(tables.concept_ancestor);
  if (ancAcc && ancAcc.rows.length) {
    const aCol = ancAcc.index('ancestor_concept_id');
    const dCol = ancAcc.index('descendant_concept_id');
    for (const r of ancAcc.rows) {
      if (INPATIENT_CONCEPT_IDS.has(Number(r[aCol]))) {
        inpatientSet.add(Number(r[dCol]));
      }
    }
  }

  // Optional death dates for person-time truncation and in-hospital death exclusion
  const deathDayByPerson = new Map();
  const deathAcc = tableAccessor(tables.death);
  if (deathAcc && deathAcc.rows.length) {
    const pCol = deathAcc.index('person_id');
    const dCol = deathAcc.index('death_date');
    for (const r of deathAcc.rows) {
      if (r[pCol] === null) continue;
      const ms = parseIsoDate(r[dCol]);
      if (ms !== null) {
        const day = Math.floor(ms / DAY_MS);
        const prev = deathDayByPerson.get(String(r[pCol]));
        if (prev === undefined || day < prev) deathDayByPerson.set(String(r[pCol]), day);
      }
    }
  }

  // Restrict observation_period to persons present in PERSON when that table is loaded
  const personAcc = tableAccessor(tables.person);
  let personIds = null;
  if (personAcc && personAcc.rows.length) {
    const ppCol = personAcc.index('person_id');
    if (ppCol >= 0) {
      personIds = new Set();
      for (const r of personAcc.rows) {
        if (r[ppCol] !== null) personIds.add(String(r[ppCol]));
      }
    }
  }

  // Exact person-time from unioned observation_period intervals per person, truncated at death_date
  let totalPersonDays = 0;
  let orphanObsPeriodsDropped = 0;
  const obsAcc = tableAccessor(tables.observation_period);
  const rawObsByPerson = new Map();
  const hasObsPeriods = Boolean(obsAcc && obsAcc.rows.length);
  if (hasObsPeriods) {
    const pCol = obsAcc.index('person_id');
    const sCol = obsAcc.index('observation_period_start_date');
    const eCol = obsAcc.index('observation_period_end_date');
    for (const r of obsAcc.rows) {
      if (r[pCol] === null) continue;
      const pid = String(r[pCol]);
      if (personIds && !personIds.has(pid)) {
        orphanObsPeriodsDropped += 1;
        continue;
      }
      const sMs = parseIsoDate(r[sCol]);
      const eMs = parseIsoDate(r[eCol]);
      if (sMs === null || eMs === null || eMs < sMs) continue;
      const sDay = Math.floor(sMs / DAY_MS);
      let eDay = Math.floor(eMs / DAY_MS);
      const dDay = deathDayByPerson.get(pid);
      if (dDay !== undefined) {
        if (sDay > dDay) continue;
        if (eDay > dDay) eDay = dDay;
      }
      let list = rawObsByPerson.get(pid);
      if (!list) {
        list = [];
        rawObsByPerson.set(pid, list);
      }
      list.push([sDay, eDay]);
    }
  }
  const mergedObsByPerson = new Map();
  for (const [pid, spans] of rawObsByPerson.entries()) {
    const merged = mergeDayIntervals(spans);
    mergedObsByPerson.set(pid, merged);
    for (const [s, e] of merged) {
      totalPersonDays += Math.max(1, e - s + 1);
    }
  }
  if (hasObsPeriods && rawObsByPerson.size === 0 && orphanObsPeriodsDropped > 0) {
    throw new Error(
      `None of the observation_period person_id values match the loaded person table (${suppressSmallCell(orphanObsPeriodsDropped, minCellCount)} observation period(s) excluded). Check that person and observation_period come from the same OMOP extract.`,
    );
  }

  // Optional OMOP cost linkage by visit_occurrence_id (selects the single highest-priority populated cost column)
  const costByVisit = new Map();
  const costAcc = tableAccessor(tables.cost);
  let hasCostData = false;
  let costColumnUsed = null;
  let negativeCostRows = 0;
  const currencyConcepts = new Set();
  if (costAcc && costAcc.rows.length) {
    const evCol = costAcc.index('cost_event_id');
    const domCol = costAcc.index('cost_domain_id');
    const currCol = costAcc.index('currency_concept_id');
    const candidateCols = ['total_paid', 'total_charge', 'paid_by_payer']
      .map(name => ({ name, idx: costAcc.index(name) }))
      .filter(c => c.idx >= 0);
    if (evCol >= 0 && candidateCols.length > 0) {
      // Pick the first candidate column that contains at least one non-null numeric visit-cost value so columns aren't mixed
      const chosen = candidateCols.find(c => costAcc.rows.some(r => {
        const dom = domCol >= 0 && r[domCol] !== null ? String(r[domCol]).trim().toLowerCase() : 'visit';
        if (dom && !dom.includes('visit')) return false;
        return parseStrictNumber(r[c.idx]) !== null;
      }));
      if (chosen) {
        costColumnUsed = chosen.name;
        for (const r of costAcc.rows) {
          if (r[evCol] === null || r[evCol] === undefined || String(r[evCol]).trim() === '') continue;
          const dom = domCol >= 0 && r[domCol] !== null ? String(r[domCol]).trim().toLowerCase() : 'visit';
          if (dom && !dom.includes('visit')) continue;
          const val = parseStrictNumber(r[chosen.idx]);
          if (val === null) continue;
          if (val < 0) negativeCostRows += 1;
          if (currCol >= 0) {
            const cc = parseStrictNumber(r[currCol]);
            if (cc !== null && cc > 0) currencyConcepts.add(cc);
          }
          hasCostData = true;
          const vid = String(r[evCol]);
          costByVisit.set(vid, (costByVisit.get(vid) ?? 0) + val);
        }
      }
    }
  }

  const vIdCol = visitAcc.index('visit_occurrence_id');
  const pCol = visitAcc.index('person_id');
  const cCol = visitAcc.index('visit_concept_id');
  const sCol = visitAcc.index('visit_start_date');
  const eCol = visitAcc.index('visit_end_date');

  const settingMap = new Map();
  const inpatientByPerson = new Map();
  const allVisitPersons = new Set();
  const personSpanFallback = new Map();
  let totalVisits = 0;
  let totalInpatientVisits = 0;
  let orphanVisitsDropped = 0;

  for (const r of visitAcc.rows) {
    if (r[pCol] === null) continue;
    const pid = String(r[pCol]);
    if (personIds && !personIds.has(pid)) {
      orphanVisitsDropped += 1;
      continue;
    }
    const cid = Number(r[cCol]) || 0;
    const sMs = parseIsoDate(r[sCol]);
    const eMs = parseIsoDate(r[eCol]) ?? sMs;
    if (sMs === null) continue;
    const startDay = Math.floor(sMs / DAY_MS);
    const endDay = Math.max(startDay, Math.floor((eMs ?? sMs) / DAY_MS));
    const losDays = Math.max(0, endDay - startDay);

    totalVisits += 1;
    allVisitPersons.add(pid);
    const prevSpan = personSpanFallback.get(pid);
    if (!prevSpan) personSpanFallback.set(pid, [startDay, endDay]);
    else {
      if (startDay < prevSpan[0]) prevSpan[0] = startDay;
      if (endDay > prevSpan[1]) prevSpan[1] = endDay;
    }

    const label = concepts.get(String(cid))?.concept_name
      ?? STANDARD_VISIT_LABELS.get(cid)
      ?? (cid === 0 ? 'Unmapped Visit (0)' : `Visit Concept ${cid}`);

    let g = settingMap.get(cid);
    if (!g) {
      g = {
        cid,
        label,
        visits: 0,
        persons: new Set(),
        los: [],
        costs: [],
        costPersons: new Set(),
        isInpatient: inpatientSet.has(cid),
      };
      settingMap.set(cid, g);
    }
    g.visits += 1;
    g.persons.add(pid);
    g.los.push(losDays);
    if (hasCostData && vIdCol >= 0 && r[vIdCol] !== null) {
      const cVal = costByVisit.get(String(r[vIdCol]));
      if (cVal !== undefined) {
        g.costs.push(cVal);
        g.costPersons.add(pid);
      }
    }

    if (inpatientSet.has(cid)) {
      totalInpatientVisits += 1;
      let list = inpatientByPerson.get(pid);
      if (!list) {
        list = [];
        inpatientByPerson.set(pid, list);
      }
      list.push({ startDay, endDay });
    }
  }

  if (!totalVisits) {
    if (orphanVisitsDropped > 0) {
      throw new Error(
        `None of the visit_occurrence person_id values match the loaded person table (${suppressSmallCell(orphanVisitsDropped, minCellCount)} visit(s) excluded). Check that person and visit_occurrence come from the same OMOP extract.`,
      );
    }
    throw new Error('No visit records with valid visit_start_date found in visit_occurrence.');
  }

  if (totalPersonDays <= 0) {
    for (const [pid, [lo, hi]] of personSpanFallback.entries()) {
      const dDay = deathDayByPerson.get(pid);
      const end = dDay !== undefined ? Math.min(hi, dDay) : hi;
      if (end >= lo) totalPersonDays += Math.max(1, end - lo + 1);
    }
  }
  const totalPersonYears = Math.max(1 / 365.25, totalPersonDays / 365.25);

  const groups = [...settingMap.values()].sort((a, b) => b.visits - a.visits || a.label.localeCompare(b.label));
  const personSmallIdx = new Set();
  groups.forEach((g, idx) => {
    if (isSuppressedCount(g.persons.size, minCellCount)) personSmallIdx.add(idx);
  });
  const visitPart = suppressPartition(groups.map(g => g.visits), minCellCount, personSmallIdx);

  const readm = computeReadmissions(
    inpatientByPerson,
    deathDayByPerson,
    readmissionWindowDays,
    hasObsPeriods ? mergedObsByPerson : null,
  );
  const anyInpatientSettingSuppressed = groups.some((g, idx) => g.isInpatient && visitPart.supIdx.has(idx));
  const excludedFromReadm = Math.max(0, totalInpatientVisits - readm.eligibleDischarges);
  const exclPart = suppressPartition(
    [readm.inHospitalDeathsExcluded, readm.sameDayTransfersExcluded, readm.insufficientFollowUpExcluded],
    minCellCount,
  );
  const readmSup = anyInpatientSettingSuppressed
    || isSuppressedCount(readm.eligibleDischarges, minCellCount)
    || isSuppressedCount(readm.readmissions, minCellCount)
    || isSuppressedCount(readm.eligibleDischarges - readm.readmissions, minCellCount)
    || isSuppressedCount(excludedFromReadm, minCellCount);

  const headers = [
    'visit_concept_id',
    'care_setting',
    'visits',
    'unique_patients',
    'share_of_visits_pct',
    'visits_per_1000_py',
    'ci_95_lower',
    'ci_95_upper',
    'mean_los_days',
    'median_iqr_los_days',
    'median_cost',
  ];

  const rows = groups.map((g, idx) => {
    const sup = visitPart.supIdx.has(idx);
    const rate = byarPoissonRateCi(g.visits, totalPersonYears);
    const sortedLos = [...g.los].sort((a, b) => a - b);
    const meanLos = g.los.reduce((a, b) => a + b, 0) / g.los.length;
    const medLos = quantile(sortedLos, 0.5);
    const q25 = quantile(sortedLos, 0.25);
    const q75 = quantile(sortedLos, 0.75);
    let medCost = '—';
    if (g.costs.length > 0) {
      const costSup = sup
        || isSuppressedCount(g.costs.length, minCellCount)
        || isSuppressedCount(g.costPersons.size, minCellCount);
      if (costSup) {
        medCost = '[suppressed]';
      } else {
        const sc = [...g.costs].sort((a, b) => a - b);
        medCost = quantile(sc, 0.5).toFixed(2);
      }
    }
    return [
      g.cid,
      g.label,
      sup ? '[suppressed]' : String(g.visits),
      sup ? '[suppressed]' : String(g.persons.size),
      sup || visitPart.suppressTotal ? '—' : formatSuppressedPercent(g.visits, totalVisits, minCellCount, 1),
      sup ? '[suppressed]' : rate.rate,
      sup ? '[suppressed]' : rate.lower,
      sup ? '[suppressed]' : rate.upper,
      sup ? '[suppressed]' : Number(meanLos.toFixed(2)),
      sup ? '[suppressed]' : `${medLos.toFixed(1)} (${q25.toFixed(1)}–${q75.toFixed(1)})`,
      medCost,
    ];
  });

  const displayTotalVisits = visitPart.suppressTotal ? '[suppressed]' : suppressSmallCell(totalVisits, minCellCount);
  const displayPatients = suppressSmallCell(allVisitPersons.size, minCellCount);
  const overallRate = byarPoissonRateCi(totalVisits, totalPersonYears);
  const overallRateStr = visitPart.suppressTotal || visitPart.supIdx.size > 0
    ? '[suppressed]'
    : `${overallRate.rate.toFixed(1)} (${overallRate.lower.toFixed(1)}–${overallRate.upper.toFixed(1)})`;

  const readmLabel = totalInpatientVisits === 0
    ? 'No inpatient discharges'
    : readmSup
      ? '[suppressed]'
      : readm.eligibleDischarges === 0
        ? 'No eligible discharges'
        : `${(readm.rate * 100).toFixed(1)}% (${readm.readmissions} / ${readm.eligibleDischarges})`;

  const hideExcl = readmSup || exclPart.suppressTotal;
  const fmtExcl = (val, idx) => (hideExcl || exclPart.supIdx.has(idx) ? '[suppressed]' : String(val));

  const chartItems = groups
    .map((g, idx) => ({ g, idx }))
    .filter(({ idx }) => !visitPart.supIdx.has(idx))
    .slice(0, 12)
    .map(({ g }) => ({ label: g.label, value: g.visits }));

  const costNotes = [];
  if (hasCostData) {
    if (currencyConcepts.size > 1) costNotes.push(`mixed currency_concept_id values (${[...currencyConcepts].join(', ')})`);
    if (negativeCostRows > 0) costNotes.push(`${suppressSmallCell(negativeCostRows, minCellCount)} negative cost adjustment row(s) included`);
  }

  const orphanParts = [];
  if (orphanObsPeriodsDropped > 0) {
    orphanParts.push(`${suppressSmallCell(orphanObsPeriodsDropped, minCellCount)} observation period(s)`);
  }
  if (orphanVisitsDropped > 0) {
    orphanParts.push(`${suppressSmallCell(orphanVisitsDropped, minCellCount)} visit(s)`);
  }
  const orphanNote = orphanParts.length
    ? ` Excluded ${orphanParts.join(' and ')} whose person_id is absent from person.`
    : '';

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats: {
      'Total Visits': displayTotalVisits,
      'Patients with Visits': displayPatients,
      'Care Settings': groups.length,
      'Visits / 1,000 PY': overallRateStr,
      [`${readmissionWindowDays}d Readmission`]: readmLabel,
      'Observation PY': totalPersonYears.toFixed(1),
    },
    details: {
      totalVisits: displayTotalVisits,
      uniquePatients: displayPatients,
      careSettings: groups.length,
      personYears: Number(totalPersonYears.toFixed(2)),
      overallRatePer1000: visitPart.suppressTotal || visitPart.supIdx.size > 0 ? null : overallRate.rate,
      readmissionWindowDays,
      eligibleDischarges: readmSup ? '[suppressed]' : String(readm.eligibleDischarges),
      readmissions: readmSup ? '[suppressed]' : String(readm.readmissions),
      readmissionRatePct: readm.eligibleDischarges > 0 && !readmSup ? Number((readm.rate * 100).toFixed(2)) : null,
      inHospitalDeathsExcluded: fmtExcl(readm.inHospitalDeathsExcluded, 0),
      sameDayTransfersExcluded: fmtExcl(readm.sameDayTransfersExcluded, 1),
      insufficientFollowUpExcluded: fmtExcl(readm.insufficientFollowUpExcluded, 2),
      hasObsPeriods,
      orphanObsPeriodsDropped: orphanObsPeriodsDropped > 0 ? suppressSmallCell(orphanObsPeriodsDropped, minCellCount) : '0',
      orphanVisitsDropped: orphanVisitsDropped > 0 ? suppressSmallCell(orphanVisitsDropped, minCellCount) : '0',
      hasCostData,
      costColumnUsed,
      currencyConceptIds: [...currencyConcepts],
      negativeCostRows: suppressSmallCell(negativeCostRows, minCellCount),
      minCellCount,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Visit volume by OMOP care setting',
          xLabel: 'Visits',
          items: chartItems,
        }
      : null,
    note: `Profiled ${displayTotalVisits} visits across ${groups.length} OMOP care setting(s) and ${totalPersonYears.toFixed(1)} death-truncated, unioned observation person-years (${readmissionWindowDays}-day episode-merged all-cause readmission: ${readmLabel}${hasObsPeriods ? '; full post-discharge observation window verified' : '; no observation_period table loaded to verify post-discharge follow-up'}).${orphanNote}${costNotes.length ? ` Cost notes: ${costNotes.join('; ')}.` : ''}${minCellCount > 0 ? ` Complementary small-cell suppression (<${minCellCount}) enforced across care settings, rates, LOS, costs, and readmission exclusions.` : ''}`,
  };
}
