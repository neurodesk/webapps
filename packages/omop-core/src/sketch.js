import { OMOP_TABLES } from './schema.js';
import { tableAccessor } from './loader.js';
import {
  daysBetween,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const SKETCH_CLINICAL_TABLES = [
  'visit_occurrence',
  'condition_occurrence',
  'drug_exposure',
  'procedure_occurrence',
  'measurement',
  'observation',
  'device_exposure',
  'specimen',
  'death',
];

function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function suppressBinaryRate(part, total, minCellCount, digits = 1) {
  if (!total) return { count: '0', pct: '—', suppressed: false, numericPct: null };
  const comp = total - part;
  if (
    isSuppressedCount(total, minCellCount)
    || isSuppressedCount(part, minCellCount)
    || isSuppressedCount(comp, minCellCount)
  ) {
    return { count: '[suppressed]', pct: '[suppressed]', suppressed: true, numericPct: null };
  }
  const pctNum = (part / total) * 100;
  return { count: String(part), pct: `${pctNum.toFixed(digits)}%`, suppressed: false, numericPct: pctNum };
}

function suppressPartitionCounts(counts, minCellCount) {
  if (minCellCount <= 0) return counts.map(n => String(n));
  const sup = counts.map(n => isSuppressedCount(n, minCellCount));
  const supIdx = [];
  for (let i = 0; i < counts.length; i += 1) {
    if (sup[i]) supIdx.push(i);
  }
  if (!supIdx.length) return counts.map(n => String(n));

  // Ensure complementary suppression: at least 2 positive cells suppressed and sum >= minCellCount + k - 1
  const positiveIndices = counts.map((n, i) => ({ n, i })).filter(x => x.n > 0);
  if (positiveIndices.length <= 1) {
    return counts.map((n, i) => (sup[i] ? '[suppressed]' : String(n)));
  }
  let supSum = supIdx.reduce((a, i) => a + counts[i], 0);
  let supCount = supIdx.length;
  const unsupPositive = positiveIndices
    .filter(x => !sup[x.i])
    .sort((a, b) => a.n - b.n);

  while (
    unsupPositive.length > 0
    && (supCount < 2 || supSum < minCellCount + supCount - 1)
  ) {
    const pick = unsupPositive.shift();
    sup[pick.i] = true;
    supSum += pick.n;
    supCount += 1;
  }
  return counts.map((n, i) => (sup[i] ? '[suppressed]' : String(n)));
}

function dateInAnyPeriod(dateMs, periods) {
  if (dateMs === null || !periods || !periods.length) return false;
  for (let i = 0; i < periods.length; i += 1) {
    const p = periods[i];
    if (dateMs >= p.start && dateMs <= p.end) return true;
  }
  return false;
}

/**
 * DARWIN EU OmopSketch & CdmInspection Network-Readiness Profiler.
 * Computes CDM snapshot metadata, observation-period quality (gaps, overlaps, inverted dates),
 * and per-domain record completeness, vocabulary mapping, in-observation coverage, and post-death
 * plausibility with complementary small-cell suppression.
 */
export function runOmopSketch(bundle, params = {}) {
  const { tables, cdmVersion } = bundle;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const maxUnmappedPct = Math.max(0, Math.min(100, Number(params.maxUnmappedPct ?? 5)));
  const maxOutOfObsPct = Math.max(0, Math.min(100, Number(params.maxOutOfObsPct ?? 5)));

  if (!tables.person) {
    throw new Error('person table is required for OmopSketch network-readiness profiling.');
  }

  const personAcc = tableAccessor(tables.person);
  const personIds = new Set();
  for (const row of personAcc.rows) {
    const pid = personAcc.get(row, 'person_id');
    if (pid !== null && pid !== undefined && pid !== '') personIds.add(String(pid));
  }
  const totalPersons = personIds.size;

  // Read cdm_source metadata safely
  let cdmSourceName = 'Unspecified';
  let vocabVersion = 'Unspecified';
  let cdmReleaseId = '';
  if (tables.cdm_source?.rows?.length) {
    const srcAcc = tableAccessor(tables.cdm_source);
    const firstRow = srcAcc.rows[0];
    cdmSourceName = String(srcAcc.get(firstRow, 'cdm_source_name') ?? srcAcc.get(firstRow, 'cdm_source_abbreviation') ?? 'Unspecified');
    vocabVersion = String(srcAcc.get(firstRow, 'vocabulary_version') ?? 'Unspecified');
    cdmReleaseId = String(srcAcc.get(firstRow, 'cdm_release_identifier') ?? '');
  }

  // Load standard-concept lookup when concept table is present
  const standardConceptMap = new Map();
  const hasConceptTable = Boolean(tables.concept?.rows?.length);
  if (hasConceptTable) {
    const cAcc = tableAccessor(tables.concept);
    for (const row of cAcc.rows) {
      const cid = cAcc.get(row, 'concept_id');
      if (cid === null || cid === undefined || cid === '') continue;
      standardConceptMap.set(String(cid), String(cAcc.get(row, 'standard_concept') ?? '').toUpperCase());
    }
  }

  // Load death dates per person
  const deathByPerson = new Map();
  if (tables.death?.rows?.length) {
    const dAcc = tableAccessor(tables.death);
    for (const row of dAcc.rows) {
      const pid = dAcc.get(row, 'person_id');
      const dMs = parseIsoDate(dAcc.get(row, 'death_date'));
      if (pid !== null && dMs !== null) {
        const key = String(pid);
        const prev = deathByPerson.get(key);
        if (prev === undefined || dMs < prev) deathByPerson.set(key, dMs);
      }
    }
  }

  // Analyze observation_period
  const periodsByPerson = new Map();
  let obsPeriodRows = 0;
  let invertedPeriods = 0;
  let orphanObsPeriods = 0;
  const startYearPersons = new Map();
  const endYearPersons = new Map();

  if (tables.observation_period?.rows?.length) {
    const opAcc = tableAccessor(tables.observation_period);
    obsPeriodRows = opAcc.rows.length;
    for (const row of opAcc.rows) {
      const pidRaw = opAcc.get(row, 'person_id');
      if (pidRaw === null || pidRaw === undefined || pidRaw === '') continue;
      const pid = String(pidRaw);
      if (!personIds.has(pid)) {
        orphanObsPeriods += 1;
        continue;
      }
      const sMs = parseIsoDate(opAcc.get(row, 'observation_period_start_date'));
      const eMs = parseIsoDate(opAcc.get(row, 'observation_period_end_date'));
      if (sMs === null || eMs === null) continue;
      if (eMs < sMs) {
        invertedPeriods += 1;
        continue;
      }
      if (!periodsByPerson.has(pid)) periodsByPerson.set(pid, []);
      periodsByPerson.get(pid).push({ start: sMs, end: eMs });

      const sYr = new Date(sMs).getUTCFullYear();
      const eYr = new Date(eMs).getUTCFullYear();
      if (!startYearPersons.has(sYr)) startYearPersons.set(sYr, new Set());
      startYearPersons.get(sYr).add(pid);
      if (!endYearPersons.has(eYr)) endYearPersons.set(eYr, new Set());
      endYearPersons.get(eYr).add(pid);
    }
  }

  let zeroPeriodPersons = 0;
  let singlePeriodPersons = 0;
  let multiPeriodPersons = 0;
  let overlappingPeriodPairs = 0;
  let totalObsDays = 0;
  const followUpDaysPerPerson = [];
  const gapDaysList = [];

  for (const pid of personIds) {
    const periods = periodsByPerson.get(pid);
    if (!periods || !periods.length) {
      zeroPeriodPersons += 1;
      continue;
    }
    if (periods.length === 1) singlePeriodPersons += 1;
    else multiPeriodPersons += 1;

    periods.sort((a, b) => a.start - b.start || a.end - b.end);
    // Compute unioned person-days so overlapping periods don't double-count person-years
    let personDays = 0;
    let curStart = periods[0].start;
    let curEnd = periods[0].end;
    for (let j = 1; j < periods.length; j += 1) {
      const nxt = periods[j];
      if (nxt.start <= curEnd) {
        overlappingPeriodPairs += 1;
        if (nxt.end > curEnd) curEnd = nxt.end;
      } else {
        personDays += daysBetween(curStart, curEnd) + 1;
        gapDaysList.push(daysBetween(curEnd, nxt.start) - 1);
        curStart = nxt.start;
        curEnd = nxt.end;
      }
    }
    personDays += daysBetween(curStart, curEnd) + 1;
    totalObsDays += personDays;
    followUpDaysPerPerson.push(personDays);
  }

  followUpDaysPerPerson.sort((a, b) => a - b);
  gapDaysList.sort((a, b) => a - b);

  const obsPersonsCount = followUpDaysPerPerson.length;
  const totalPersonYears = totalObsDays / 365.25;
  const [zeroStr, oneStr, multiStr] = suppressPartitionCounts(
    [zeroPeriodPersons, singlePeriodPersons, multiPeriodPersons],
    minCellCount
  );
  // H2: When zero-period count is suppressed, hide obsPersonsCount (= totalPersons - zeroPeriodPersons)
  // and observation_period row count so Persons - unique_persons and Persons - records cannot reconstruct
  // hidden small counts. Likewise hide observation_period rows if any period-count partition cell is suppressed.
  const anyPeriodPartitionSuppressed = zeroStr === '[suppressed]' || oneStr === '[suppressed]' || multiStr === '[suppressed]';
  const obsPersonsSuppressed = isSuppressedCount(obsPersonsCount, minCellCount) || zeroStr === '[suppressed]';
  const obsRowsSuppressed = isSuppressedCount(obsPeriodRows, minCellCount) || obsPersonsSuppressed || anyPeriodPartitionSuppressed;

  const medianFollowUp = obsPersonsCount >= Math.max(minCellCount, 1) && !obsPersonsSuppressed
    ? quantileSorted(followUpDaysPerPerson, 0.5)
    : null;
  const iqrFollowUp = obsPersonsCount >= Math.max(minCellCount, 4) && !obsPersonsSuppressed
    ? [quantileSorted(followUpDaysPerPerson, 0.25), quantileSorted(followUpDaysPerPerson, 0.75)]
    : null;

  // Privacy-safe year span: only expose earliest/latest year when >= minCellCount persons share that boundary year
  const safeStartYears = [...startYearPersons.entries()]
    .filter(([, s]) => minCellCount <= 0 || s.size >= minCellCount)
    .map(([yr]) => yr)
    .sort((a, b) => a - b);
  const safeEndYears = [...endYearPersons.entries()]
    .filter(([, s]) => minCellCount <= 0 || s.size >= minCellCount)
    .map(([yr]) => yr)
    .sort((a, b) => a - b);
  const obsSpanDisplay = safeStartYears.length && safeEndYears.length
    ? `${safeStartYears[0]}–${safeEndYears[safeEndYears.length - 1]}`
    : (obsPeriodRows > 0 ? '[suppressed]' : 'None');

  // Per-domain clinical table profiling
  const reportRows = [];
  const chartItems = [];
  const domainSummaries = [];
  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;

  // Observation-period readiness row (L2: never branch PASS vs WARNING on a suppressed small count)
  const unsupInverted = invertedPeriods > 0 && !isSuppressedCount(invertedPeriods, minCellCount);
  const unsupOverlap = overlappingPeriodPairs > 0 && !isSuppressedCount(overlappingPeriodPairs, minCellCount);
  const unsupZero = zeroPeriodPersons > 0 && zeroStr !== '[suppressed]';
  const unsupOrphan = orphanObsPeriods > 0 && !isSuppressedCount(orphanObsPeriods, minCellCount);
  const opStatus = (obsPeriodRows === 0 || unsupInverted)
    ? 'FAIL'
    : ((unsupOverlap || unsupZero || unsupOrphan) ? 'WARNING' : 'PASS');
  if (opStatus === 'PASS') passCount += 1;
  else if (opStatus === 'WARNING') warnCount += 1;
  else failCount += 1;

  reportRows.push([
    'observation_period',
    'Observation Period',
    obsRowsSuppressed ? '[suppressed]' : String(obsPeriodRows),
    obsPersonsSuppressed ? '[suppressed]' : String(obsPersonsCount),
    obsPersonsCount > 0 && !obsPersonsSuppressed && !obsRowsSuppressed
      ? (obsPeriodRows / obsPersonsCount).toFixed(2)
      : (obsPeriodRows === 0 ? '0.00' : '[suppressed]'),
    '—',
    '—',
    '—',
    '—',
    opStatus,
    `Span ${obsSpanDisplay}; 0/1/2+ periods: ${zeroStr}/${oneStr}/${multiStr}; overlaps=${suppressSmallCell(overlappingPeriodPairs, minCellCount)}, inverted=${suppressSmallCell(invertedPeriods, minCellCount)}, orphan=${suppressSmallCell(orphanObsPeriods, minCellCount)}`,
  ]);

  for (const tblName of SKETCH_CLINICAL_TABLES) {
    const tbl = tables[tblName];
    if (!tbl) continue;
    const spec = OMOP_TABLES[tblName];
    const acc = tableAccessor(tbl);
    const totalRows = acc.rows.length;
    const colsSet = new Set(acc.columns);

    const uniquePersons = new Set();
    let unmappedCount = 0;
    let mappedCount = 0;
    let lookedUpCount = 0;
    let missingConceptCount = 0;
    let nonStandardCount = 0;
    let missingReqRows = 0;
    let datedRows = 0;
    let outOfObsCount = 0;
    let postDeathCount = 0;
    let rowsWithDeath = 0;

    const conceptCol = spec?.domainConceptCol ?? null;
    const startCol = spec?.startDate ?? null;
    const reqCols = (spec?.required ?? []).filter(c => colsSet.has(c));
    const missingSchemaCols = (spec?.required ?? []).filter(c => !colsSet.has(c));

    for (const row of acc.rows) {
      const pidRaw = acc.get(row, 'person_id');
      const pid = (pidRaw !== null && pidRaw !== undefined && pidRaw !== '') ? String(pidRaw) : null;
      if (pid) uniquePersons.add(pid);

      // Required field missingness check (row-level)
      let rowMissingReq = missingSchemaCols.length > 0;
      if (!rowMissingReq) {
        for (let r = 0; r < reqCols.length; r += 1) {
          const v = acc.get(row, reqCols[r]);
          if (v === null || v === undefined || v === '') {
            rowMissingReq = true;
            break;
          }
        }
      }
      if (rowMissingReq) missingReqRows += 1;

      // Vocabulary mapping & standard concept check
      if (conceptCol && colsSet.has(conceptCol)) {
        const cidRaw = acc.get(row, conceptCol);
        const cidStr = (cidRaw !== null && cidRaw !== undefined && cidRaw !== '') ? String(cidRaw) : '0';
        if (cidStr === '0') {
          unmappedCount += 1;
        } else {
          mappedCount += 1;
          if (hasConceptTable) {
            if (standardConceptMap.has(cidStr)) {
              lookedUpCount += 1;
              if (standardConceptMap.get(cidStr) !== 'S') {
                nonStandardCount += 1;
              }
            } else {
              missingConceptCount += 1;
            }
          }
        }
      }

      // In-observation & post-death checks
      if (startCol && colsSet.has(startCol)) {
        const dMs = parseIsoDate(acc.get(row, startCol));
        if (dMs !== null) {
          datedRows += 1;
          if (pid && tblName !== 'death') {
            const pPeriods = periodsByPerson.get(pid);
            if (!dateInAnyPeriod(dMs, pPeriods)) outOfObsCount += 1;
            const deathMs = deathByPerson.get(pid);
            if (deathMs !== undefined) {
              rowsWithDeath += 1;
              if (dMs > deathMs + 60 * 86400000) postDeathCount += 1; // OHDSI standard 60-day post-death tolerance
            }
          }
        }
      }
    }

    const nPersons = uniquePersons.size;
    const unmappedInfo = conceptCol && colsSet.has(conceptCol)
      ? suppressBinaryRate(unmappedCount, totalRows, minCellCount)
      : { pct: '—', suppressed: false, numericPct: null };
    const missingVocabInfo = conceptCol && colsSet.has(conceptCol) && hasConceptTable && mappedCount > 0
      ? (unmappedInfo.suppressed
        ? { count: '[suppressed]', pct: '[suppressed]', suppressed: true, numericPct: null }
        : suppressBinaryRate(missingConceptCount, mappedCount, minCellCount))
      : { pct: '—', suppressed: false, numericPct: null };
    // M2: non_standard_pct divides by lookedUpCount = mappedCount - missingConceptCount;
    // suppress if unmappedInfo or missingVocabInfo is suppressed, and mark "Not assessable" when no concept table is loaded or 0 concepts matched
    let nonStdInfo = { pct: '—', suppressed: false, numericPct: null };
    const noVocabForDomain = Boolean(conceptCol && colsSet.has(conceptCol) && !hasConceptTable && mappedCount > 0);
    if (conceptCol && colsSet.has(conceptCol) && mappedCount > 0) {
      if (!hasConceptTable) {
        nonStdInfo = { count: '0', pct: 'Not assessable', suppressed: false, numericPct: null };
      } else if (unmappedInfo.suppressed || missingVocabInfo.suppressed) {
        nonStdInfo = { count: '[suppressed]', pct: '[suppressed]', suppressed: true, numericPct: null };
      } else if (lookedUpCount === 0) {
        nonStdInfo = { count: '0', pct: 'Not assessable', suppressed: false, numericPct: null };
      } else {
        nonStdInfo = suppressBinaryRate(nonStandardCount, lookedUpCount, minCellCount);
      }
    }
    const missingInfo = suppressBinaryRate(missingReqRows, totalRows, minCellCount);
    // M2: outside_obs_period_pct divides by datedRows = totalRows - undatedRows; suppress if undatedRows or datedRows is suppressed
    const undatedRows = totalRows - datedRows;
    const undatedSuppressed = isSuppressedCount(undatedRows, minCellCount) || isSuppressedCount(datedRows, minCellCount);
    const outObsInfo = tblName !== 'death' && datedRows > 0
      ? (undatedSuppressed
        ? { count: '[suppressed]', pct: '[suppressed]', suppressed: true, numericPct: null }
        : suppressBinaryRate(outOfObsCount, datedRows, minCellCount))
      : { pct: '—', suppressed: false, numericPct: null };
    const postDeathInfo = tblName !== 'death' && rowsWithDeath > 0
      ? (undatedSuppressed
        ? { count: '[suppressed]', pct: '[suppressed]', suppressed: true, numericPct: null }
        : suppressBinaryRate(postDeathCount, rowsWithDeath, minCellCount))
      : { pct: '—', suppressed: false, numericPct: null };

    const recPerPerson = (nPersons > 0 && !isSuppressedCount(nPersons, minCellCount) && !isSuppressedCount(totalRows, minCellCount))
      ? (totalRows / nPersons).toFixed(2)
      : (totalRows === 0 ? '0.00' : '[suppressed]');

    // Determine domain readiness status (L2: never branch status/notes on suppressed small counts 1..minCellCount-1)
    const rawUnmappedPct = !unmappedInfo.suppressed && totalRows > 0 ? (unmappedCount / totalRows) * 100 : 0;
    const rawOutObsPct = !outObsInfo.suppressed && datedRows > 0 && tblName !== 'death' ? (outOfObsCount / datedRows) * 100 : 0;
    const rawMissingPct = !missingInfo.suppressed && totalRows > 0 ? (missingReqRows / totalRows) * 100 : 0;
    const unsupPostDeath = !postDeathInfo.suppressed && postDeathCount > 0;
    const unsupNonStd = !nonStdInfo.suppressed && nonStandardCount > 0;
    const unsupMissingVocab = !missingVocabInfo.suppressed && missingConceptCount > 0;

    let status = 'PASS';
    if (missingSchemaCols.length > 0 || rawMissingPct > 5 || rawOutObsPct > maxOutOfObsPct * 2) {
      status = 'FAIL';
      failCount += 1;
    } else if (rawUnmappedPct > maxUnmappedPct || rawOutObsPct > maxOutOfObsPct || unsupPostDeath || unsupNonStd || unsupMissingVocab) {
      status = 'WARNING';
      warnCount += 1;
    } else {
      passCount += 1;
    }

    // Privacy-safe chart bar: % mapped & in-observation (only published if neither rate is suppressed)
    if (totalRows > 0 && !unmappedInfo.suppressed && !outObsInfo.suppressed) {
      const mappedPctVal = unmappedInfo.numericPct !== null ? (100 - unmappedInfo.numericPct) : 100;
      const inObsPctVal = outObsInfo.numericPct !== null ? (100 - outObsInfo.numericPct) : 100;
      const readinessPct = Number((Math.min(mappedPctVal, inObsPctVal)).toFixed(1));
      chartItems.push({ label: tblName, value: readinessPct });
    }

    const notes = [];
    if (missingSchemaCols.length) notes.push(`Missing required columns: ${missingSchemaCols.join(', ')}`);
    if (unsupMissingVocab) notes.push(`${missingVocabInfo.pct} of mapped rows not found in loaded concept table`);
    if (noVocabForDomain) notes.push('Standard concept status not assessed (no concept table loaded)');
    if (unsupPostDeath) notes.push(`>60d post-death rows: ${postDeathInfo.pct}`);
    if (!notes.length) notes.push(status === 'PASS' ? 'Meets DARWIN EU network-readiness thresholds' : 'Review threshold warnings before network study');

    domainSummaries.push({
      table: tblName,
      records: suppressSmallCell(totalRows, minCellCount),
      persons: suppressSmallCell(nPersons, minCellCount),
      unmappedPct: unmappedInfo.pct,
      nonStandardPct: nonStdInfo.pct,
      notInVocabPct: missingVocabInfo.pct,
      missingReqPct: missingInfo.pct,
      outOfObsPct: outObsInfo.pct,
      postDeathPct: postDeathInfo.pct,
      status,
    });

    reportRows.push([
      tblName,
      spec?.domain ?? 'Clinical',
      suppressSmallCell(totalRows, minCellCount),
      suppressSmallCell(nPersons, minCellCount),
      recPerPerson,
      unmappedInfo.pct,
      nonStdInfo.pct,
      missingInfo.pct,
      outObsInfo.pct,
      status,
      notes.join('; '),
    ]);
  }

  const overallReadiness = failCount > 0 ? 'FAIL' : (warnCount > 0 ? 'WARNING' : 'PASS');
  const headers = [
    'table_name', 'domain', 'records', 'unique_persons', 'records_per_person',
    'unmapped_pct', 'non_standard_pct', 'missing_required_pct', 'outside_obs_period_pct',
    'readiness_status', 'notes',
  ];

  const followUpSummary = medianFollowUp !== null
    ? `${Math.round(medianFollowUp)} d${iqrFollowUp ? ` (IQR ${Math.round(iqrFollowUp[0])}–${Math.round(iqrFollowUp[1])})` : ''}`
    : (obsPersonsCount === 0 ? '—' : '[suppressed]');

  const readinessPacket = {
    snapshot: {
      cdmSourceName,
      cdmVersion: cdmVersion || 'detected',
      cdmReleaseIdentifier: cdmReleaseId || null,
      vocabularyVersion: vocabVersion,
      totalPersons: suppressSmallCell(totalPersons, minCellCount),
      personYears: obsPersonsSuppressed ? '[suppressed]' : Number(totalPersonYears.toFixed(1)),
      observationSpanYears: obsSpanDisplay,
      medianFollowUpDays: medianFollowUp !== null ? Number(medianFollowUp.toFixed(1)) : (obsPersonsCount === 0 ? null : '[suppressed]'),
    },
    observationPeriods: {
      totalRows: obsRowsSuppressed ? '[suppressed]' : String(obsPeriodRows),
      personsWithZeroPeriods: zeroStr,
      personsWithOnePeriod: oneStr,
      personsWithMultiPeriods: multiStr,
      overlappingPairs: suppressSmallCell(overlappingPeriodPairs, minCellCount),
      invertedPeriods: suppressSmallCell(invertedPeriods, minCellCount),
      orphanPeriods: suppressSmallCell(orphanObsPeriods, minCellCount),
      medianGapDays: gapDaysList.length >= Math.max(minCellCount, 1) && !isSuppressedCount(gapDaysList.length, minCellCount)
        ? Number(quantileSorted(gapDaysList, 0.5).toFixed(1))
        : (gapDaysList.length === 0 ? null : '[suppressed]'),
    },
    domains: domainSummaries,
    overallReadiness,
    thresholds: { maxUnmappedPct, maxOutOfObsPct, minCellCount },
  };

  return {
    headers,
    rows: reportRows,
    count: reportRows.length,
    csv: toCsv(headers, reportRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, reportRows, { spreadsheetSafe: false }),
    readinessJson: `${JSON.stringify(readinessPacket, null, 2)}\n`,
    stats: {
      'Network Readiness': overallReadiness,
      'CDM / Vocab': `${cdmVersion || 'detected'} · ${vocabVersion}`,
      'Persons': suppressSmallCell(totalPersons, minCellCount),
      'Person-Years': obsPersonsSuppressed ? '[suppressed]' : totalPersonYears.toFixed(1),
      'Median Follow-Up': followUpSummary,
      'Domains (Pass/Warn/Fail)': `${passCount} / ${warnCount} / ${failCount}`,
    },
    details: readinessPacket,
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Clinical domain readiness (min of % mapped and % in-observation)',
          xLabel: 'Readiness (%)',
          items: chartItems,
        }
      : null,
    note: `OmopSketch / CdmInspection profile for ${cdmSourceName} (${cdmVersion || 'detected'}): ${passCount} PASS, ${warnCount} WARNING, ${failCount} FAIL across ${reportRows.length} profiled tables.${!hasConceptTable ? ' No concept table was loaded, so standard-concept status was not assessed.' : ''}${minCellCount > 0 ? ` Small-cell suppression (<${minCellCount}) with complementary partition protection applied to all counts, rates, and boundary years.` : ' Small-cell suppression disabled (minCellCount = 0).'}`,
  };
}
