import { OMOP_TABLES } from './schema.js';
import { tableAccessor } from './loader.js';
import {
  formatPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const STRICT_ISO_DATE_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:\s*(?:Z|UTC|GMT|([+-])(\d{2})(?::?(\d{2}))?))?)?|\d{8})$/i;

function parseStrictIsoDate(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const m = text.match(STRICT_ISO_DATE_RE);
  if (!m) return null;
  if (m[1] !== undefined) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = m[3] !== undefined ? Number(m[3]) : 0;
    if (hh > 23 || mm > 59 || ss > 60) return null;
  }
  if (m[5] !== undefined) {
    const tzH = Number(m[5]);
    const tzM = m[6] !== undefined ? Number(m[6]) : 0;
    if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
  }
  return parseIsoDate(text);
}

function addCheck(list, {
  checkId,
  category,
  subcategory,
  table,
  description,
  violated,
  total,
  thresholdPct = 0,
  isMetadataCheck = false,
  parentTotals = null,
  suppressSmallComplement = false,
}) {
  if (!total) {
    list.push({
      checkId,
      category,
      subcategory,
      table,
      description,
      violated: 0,
      total: 0,
      pctViolated: null,
      thresholdPct,
      status: 'NOT_APPLICABLE',
      isMetadataCheck,
      parentTotals,
      suppressSmallComplement,
    });
    return;
  }
  const pct = (violated / total) * 100;
  const passed = pct <= thresholdPct;
  list.push({
    checkId,
    category,
    subcategory,
    table,
    description,
    violated,
    total,
    pctViolated: Number(pct.toFixed(2)),
    thresholdPct,
    status: passed ? 'PASS' : 'FAIL',
    isMetadataCheck,
    parentTotals,
    suppressSmallComplement,
  });
}

export function isDqdCheckFailed(item) {
  const rawFailed = item.FAILED ?? item.failed;
  if (
    rawFailed !== undefined
    && rawFailed !== null
    && String(rawFailed).trim() !== ''
    && String(rawFailed).trim().toUpperCase() !== 'NA'
  ) {
    return Number(rawFailed) === 1 || String(rawFailed).trim().toUpperCase() === 'TRUE';
  }
  const rawPassed = item.PASSED ?? item.passed;
  if (
    rawPassed !== undefined
    && rawPassed !== null
    && String(rawPassed).trim() !== ''
    && String(rawPassed).trim().toUpperCase() !== 'NA'
  ) {
    return Number(rawPassed) === 0 || String(rawPassed).trim().toUpperCase() === 'FALSE';
  }
  return false;
}

function summarizeImportedDqdJson(artifact) {
  const raw = artifact.data;
  const entries = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.CheckResults) ? raw.CheckResults : null);
  if (!entries || !entries.length) return null;

  const checks = entries.map((item, idx) => {
    const isError = Number(item.IS_ERROR ?? item.isError ?? 0) === 1;
    const isNa = Number(item.NOT_APPLICABLE ?? item.notApplicable ?? 0) === 1;
    const failed = isDqdCheckFailed(item);

    let status = 'PASS';
    if (isError) status = 'ERROR';
    else if (isNa) status = 'NOT_APPLICABLE';
    else if (failed) status = 'FAIL';

    const violatedRaw = item.NUM_VIOLATED_ROWS ?? item.numViolatedRows;
    const totalRaw = item.NUM_DENOMINATOR_ROWS ?? item.numDenominatorRows;
    const violated = Number.isFinite(Number(violatedRaw)) ? Number(violatedRaw) : 0;
    const total = Number.isFinite(Number(totalRaw)) ? Number(totalRaw) : 0;

    // OHDSI DQD exports PCT_VIOLATED_ROWS as a 0..1 fraction (e.g. 0.012 = 1.2%).
    const rawPct = item.PCT_VIOLATED_ROWS ?? item.pctViolatedRows;
    let pctDisplay = null;
    if (status !== 'ERROR' && status !== 'NOT_APPLICABLE') {
      if (rawPct !== undefined && rawPct !== null && String(rawPct).toUpperCase() !== 'NA' && Number.isFinite(Number(rawPct))) {
        pctDisplay = Number((Number(rawPct) * 100).toFixed(2));
      } else if (total > 0) {
        pctDisplay = Number(((violated / total) * 100).toFixed(2));
      }
    }

    const rawThreshold = item.THRESHOLD_VALUE ?? item.thresholdValue;
    const threshold = (rawThreshold !== undefined && rawThreshold !== null && String(rawThreshold).toUpperCase() !== 'NA' && Number.isFinite(Number(rawThreshold)))
      ? Number(rawThreshold)
      : null;

    return {
      checkId: String(item.CHECK_ID ?? item.checkId ?? `dqd_${idx + 1}`),
      category: String(item.CATEGORY ?? item.category ?? 'Unknown'),
      subcategory: String(item.SUBCATEGORY ?? item.subcategory ?? item.CONTEXT ?? 'Verification'),
      table: String(item.CDM_TABLE_NAME ?? item.cdmTableName ?? '—').toLowerCase(),
      description: String(item.CHECK_DESCRIPTION ?? item.checkDescription ?? item.CHECK_NAME ?? 'DQD check'),
      violated,
      total,
      pctViolated: pctDisplay,
      thresholdPct: threshold,
      status,
      isMetadataCheck: false,
    };
  });
  return { source: artifact.name, checks };
}

/**
 * Evaluate Kahn-framework OMOP CDM data quality checks (Conformance, Completeness, Plausibility)
 * directly on local OMOP tables, or render an imported OHDSI DataQualityDashboard JSON file.
 */
export function evaluateOmopDqd(bundle, { unmappedThresholdPct = 5, minCellCount = 0 } = {}) {
  const { tables, tableNames, jsonArtifacts, cdmVersion } = bundle;
  const checks = [];
  let mode = 'local-cdm';

  if (!tables.person && jsonArtifacts.length) {
    for (const artifact of jsonArtifacts) {
      const imported = summarizeImportedDqdJson(artifact);
      if (imported) {
        mode = 'imported-dqd-json';
        checks.push(...imported.checks);
        break;
      }
    }
  }

  if (mode === 'local-cdm') {
    const person = tableAccessor(tables.person);
    const obsPeriod = tableAccessor(tables.observation_period);
    const death = tableAccessor(tables.death);
    const concept = tableAccessor(tables.concept);

    addCheck(checks, {
      checkId: 'cdm_person_present',
      category: 'Conformance',
      subcategory: 'Relational',
      table: 'person',
      description: 'Required OMOP person table is present and non-empty.',
      violated: person && person.rows.length > 0 ? 0 : 1,
      total: 1,
      isMetadataCheck: true,
    });
    addCheck(checks, {
      checkId: 'cdm_observation_period_present',
      category: 'Conformance',
      subcategory: 'Relational',
      table: 'observation_period',
      description: 'Required OMOP observation_period table is present and non-empty.',
      violated: obsPeriod && obsPeriod.rows.length > 0 ? 0 : 1,
      total: 1,
      isMetadataCheck: true,
    });

    for (const name of tableNames) {
      const spec = OMOP_TABLES[name];
      if (!spec?.required?.length) continue;
      const acc = tableAccessor(tables[name]);
      const missing = spec.required.filter(col => !acc.has(col));
      addCheck(checks, {
        checkId: `cdm_required_cols_${name}`,
        category: 'Conformance',
        subcategory: 'Relational',
        table: name,
        description: missing.length
          ? `Missing required CDM columns: ${missing.join(', ')}`
          : 'All required OMOP CDM columns are present.',
        violated: missing.length,
        total: spec.required.length,
        isMetadataCheck: true,
      });
    }

    const personIds = new Set();
    const personBirthYear = new Map();
    let dupPersonIds = 0;
    let missingGender = 0;
    let missingYob = 0;
    let implausibleYob = 0;
    const maxAllowedYear = new Date().getUTCFullYear();

    if (person && person.rows.length) {
      const pIdx = person.index('person_id');
      const gIdx = person.index('gender_concept_id');
      const yIdx = person.index('year_of_birth');
      for (const r of person.rows) {
        const pid = pIdx >= 0 ? r[pIdx] : null;
        if (pid !== null) {
          if (personIds.has(pid)) dupPersonIds += 1;
          else personIds.add(pid);
        }
        const g = gIdx >= 0 ? r[gIdx] : null;
        if (g === null || g === '0') missingGender += 1;
        const yRaw = yIdx >= 0 ? r[yIdx] : null;
        if (yRaw === null) {
          missingYob += 1;
        } else {
          const y = Number(yRaw);
          // Match OHDSI DataQualityDashboard lower bound (1850).
          if (!Number.isFinite(y) || y < 1850 || y > maxAllowedYear) {
            implausibleYob += 1;
          } else if (pid !== null) {
            personBirthYear.set(pid, y);
          }
        }
      }

      addCheck(checks, {
        checkId: 'pk_person_unique',
        category: 'Conformance',
        subcategory: 'Relational',
        table: 'person',
        description: 'person_id is unique across the person table.',
        violated: dupPersonIds,
        total: person.rows.length,
      });
      addCheck(checks, {
        checkId: 'completeness_person_gender',
        category: 'Completeness',
        subcategory: 'Value',
        table: 'person',
        description: 'gender_concept_id is populated and non-zero.',
        violated: missingGender,
        total: person.rows.length,
        thresholdPct: unmappedThresholdPct,
      });
      addCheck(checks, {
        checkId: 'completeness_person_yob',
        category: 'Completeness',
        subcategory: 'Value',
        table: 'person',
        description: 'year_of_birth is populated.',
        violated: missingYob,
        total: person.rows.length,
      });
      addCheck(checks, {
        checkId: 'plausibility_person_yob',
        category: 'Plausibility',
        subcategory: 'Atemporal',
        table: 'person',
        description: `year_of_birth lies within 1850–${maxAllowedYear}.`,
        violated: implausibleYob,
        total: person.rows.length,
      });
    }

    const hasObsPeriodTable = Boolean(obsPeriod);
    const obsPeriodHasRows = Boolean(obsPeriod && obsPeriod.rows.length);
    const obsByPerson = new Map();
    if (obsPeriodHasRows) {
      const pIdx = obsPeriod.index('person_id');
      const sIdx = obsPeriod.index('observation_period_start_date');
      const eIdx = obsPeriod.index('observation_period_end_date');
      for (const r of obsPeriod.rows) {
        const pid = pIdx >= 0 ? r[pIdx] : null;
        const s = sIdx >= 0 ? parseStrictIsoDate(r[sIdx]) : null;
        const e = eIdx >= 0 ? parseStrictIsoDate(r[eIdx]) : null;
        if (pid !== null && s !== null && e !== null) {
          let list = obsByPerson.get(pid);
          if (!list) {
            list = [];
            obsByPerson.set(pid, list);
          }
          list.push([s, e]);
        }
      }
    }
    if (hasObsPeriodTable && personIds.size > 0) {
      let missingObsPerson = 0;
      for (const pid of personIds) {
        if (!obsByPerson.has(pid)) missingObsPerson += 1;
      }
      addCheck(checks, {
        checkId: 'completeness_obs_period_coverage',
        category: 'Completeness',
        subcategory: 'Relational',
        table: 'observation_period',
        description: 'Every person has at least one observation_period record.',
        violated: missingObsPerson,
        total: personIds.size,
      });
    }

    const deathByPerson = new Map();
    if (death && death.rows.length) {
      const pIdx = death.index('person_id');
      const dIdx = death.index('death_date');
      for (const r of death.rows) {
        const pid = pIdx >= 0 ? r[pIdx] : null;
        const ms = dIdx >= 0 ? parseStrictIsoDate(r[dIdx]) : null;
        if (pid !== null && ms !== null) deathByPerson.set(pid, ms);
      }
    }

    const conceptIds = new Set();
    if (concept && concept.rows.length) {
      const idIdx = concept.index('concept_id');
      if (idIdx >= 0) {
        for (const r of concept.rows) {
          if (r[idIdx] !== null) conceptIds.add(String(r[idIdx]));
        }
      }
    }

    for (const name of tableNames) {
      const spec = OMOP_TABLES[name];
      const table = tables[name];
      if (!spec || !table.rows.length || name === 'person') continue;
      const acc = tableAccessor(table);
      const total = table.rows.length;

      if (spec.hasPersonId && personIds.size > 0 && acc.has('person_id')) {
        const pIdx = acc.index('person_id');
        let orphanPersons = 0;
        for (const r of table.rows) {
          if (!personIds.has(r[pIdx])) orphanPersons += 1;
        }
        addCheck(checks, {
          checkId: `fk_person_${name}`,
          category: 'Conformance',
          subcategory: 'Relational',
          table: name,
          description: 'All person_id references exist in the person table.',
          violated: orphanPersons,
          total,
        });
      }

      const dateCols = [spec.startDate, spec.endDate].filter(
        (col, idx, arr) => col && arr.indexOf(col) === idx && acc.has(col),
      );
      const filledByDateCol = new Map();
      for (const dateCol of dateCols) {
        const dIdx = acc.index(dateCol);
        let filledDates = 0;
        let unreadableDates = 0;
        for (const r of table.rows) {
          const rawVal = r[dIdx];
          if (rawVal === null || rawVal === undefined || String(rawVal).trim() === '') continue;
          filledDates += 1;
          if (parseStrictIsoDate(rawVal) === null) unreadableDates += 1;
        }
        filledByDateCol.set(dateCol, filledDates);
        addCheck(checks, {
          checkId: `datatype_date_${name}_${dateCol}`,
          category: 'Conformance',
          subcategory: 'Value',
          table: name,
          description: `${dateCol} values are readable ISO dates (YYYY-MM-DD or YYYYMMDD).`,
          violated: unreadableDates,
          total: filledDates,
          parentTotals: [total],
          suppressSmallComplement: true,
        });
      }

      if (spec.startDate && spec.endDate && acc.has(spec.startDate) && acc.has(spec.endDate)) {
        const sIdx = acc.index(spec.startDate);
        const eIdx = acc.index(spec.endDate);
        let invertedDates = 0;
        let orderEvaluable = 0;
        for (const r of table.rows) {
          const s = parseStrictIsoDate(r[sIdx]);
          const e = parseStrictIsoDate(r[eIdx]);
          if (s !== null && e !== null) {
            orderEvaluable += 1;
            if (e < s) invertedDates += 1;
          }
        }
        addCheck(checks, {
          checkId: `temporal_order_${name}`,
          category: 'Plausibility',
          subcategory: 'Temporal',
          table: name,
          description: `${spec.endDate} is on or after ${spec.startDate}.`,
          violated: invertedDates,
          total: orderEvaluable,
          parentTotals: [total, filledByDateCol.get(spec.startDate), filledByDateCol.get(spec.endDate)],
        });
      }

      if (spec.hasPersonId && spec.startDate && acc.has('person_id') && acc.has(spec.startDate) && name !== 'observation_period') {
        const pIdx = acc.index('person_id');
        const sIdx = acc.index(spec.startDate);
        let beforeBirth = 0;
        let birthEvaluable = 0;
        let afterDeath = 0;
        let deathEvaluable = 0;
        let outsideObs = 0;
        let obsEvaluable = 0;
        const canEvaluateObs = hasObsPeriodTable && (obsByPerson.size > 0 || !obsPeriodHasRows) && name !== 'death';
        for (const r of table.rows) {
          const pid = r[pIdx];
          const s = parseStrictIsoDate(r[sIdx]);
          if (pid === null || s === null) continue;
          const yob = personBirthYear.get(pid);
          if (yob !== undefined) {
            birthEvaluable += 1;
            if (new Date(s).getUTCFullYear() < yob) beforeBirth += 1;
          }
          const dDate = deathByPerson.get(pid);
          if (dDate !== undefined) {
            deathEvaluable += 1;
            if (s > dDate + 60 * 86_400_000) afterDeath += 1;
          }
          if (canEvaluateObs) {
            obsEvaluable += 1;
            const spans = obsByPerson.get(pid);
            if (!spans || !spans.some(([lo, hi]) => s >= lo && s <= hi)) outsideObs += 1;
          }
        }
        const startParents = [total, filledByDateCol.get(spec.startDate)];
        if (personBirthYear.size > 0) {
          addCheck(checks, {
            checkId: `temporal_birth_${name}`,
            category: 'Plausibility',
            subcategory: 'Temporal',
            table: name,
            description: `${spec.startDate} occurs on or after year_of_birth.`,
            violated: beforeBirth,
            total: birthEvaluable,
            parentTotals: startParents,
          });
        }
        if (deathByPerson.size > 0 && name !== 'death') {
          addCheck(checks, {
            checkId: `temporal_death_${name}`,
            category: 'Plausibility',
            subcategory: 'Temporal',
            table: name,
            description: `${spec.startDate} does not occur more than 60 days after death_date.`,
            violated: afterDeath,
            total: deathEvaluable,
            parentTotals: startParents,
          });
        }
        if (hasObsPeriodTable && name !== 'death') {
          addCheck(checks, {
            checkId: `temporal_obs_period_${name}`,
            category: 'Plausibility',
            subcategory: 'Temporal',
            table: name,
            description: `${spec.startDate} falls inside an observation_period.`,
            violated: outsideObs,
            total: obsEvaluable,
            thresholdPct: 5,
            parentTotals: startParents,
          });
        }
      }

      if (spec.domainConceptCol && acc.has(spec.domainConceptCol)) {
        const cIdx = acc.index(spec.domainConceptCol);
        let unmapped = 0;
        let unknownConcept = 0;
        for (const r of table.rows) {
          const val = r[cIdx];
          if (val === null || val === '0') {
            unmapped += 1;
          } else if (conceptIds.size > 0 && !conceptIds.has(String(val))) {
            unknownConcept += 1;
          }
        }
        addCheck(checks, {
          checkId: `completeness_unmapped_${name}`,
          category: 'Completeness',
          subcategory: 'Value',
          table: name,
          description: `${spec.domainConceptCol} unmapped (0/null) rate <= ${unmappedThresholdPct}%.`,
          violated: unmapped,
          total,
          thresholdPct: unmappedThresholdPct,
        });
        if (conceptIds.size > 0) {
          addCheck(checks, {
            checkId: `fk_concept_${name}`,
            category: 'Conformance',
            subcategory: 'Vocabulary',
            table: name,
            description: `Non-zero ${spec.domainConceptCol} values resolve in loaded concept table.`,
            violated: unknownConcept,
            total,
          });
        }
      }

      if (name === 'drug_exposure' && acc.has('days_supply')) {
        const dIdx = acc.index('days_supply');
        let negDays = 0;
        for (const r of table.rows) {
          const v = r[dIdx];
          if (v !== null && Number(v) < 0) negDays += 1;
        }
        addCheck(checks, {
          checkId: 'plausibility_drug_days_supply',
          category: 'Plausibility',
          subcategory: 'Atemporal',
          table: 'drug_exposure',
          description: 'days_supply is non-negative.',
          violated: negDays,
          total,
        });
      }
    }
  }

  // Apply small-cell suppression uniformly to both CSV rows and exported DQD JSON,
  // including complementary suppression on evaluable subset denominators (and their
  // violation counts / percentages) whose difference from a published parent population
  // is a small cell.
  const exportedChecks = checks.map(c => {
    const mask = !c.isMetadataCheck && minCellCount > 0;
    const denomComplementarySup = mask && c.total > 0 && (c.parentTotals ?? []).some(
      p => Number.isFinite(p) && p > c.total && isSuppressedCount(p - c.total, minCellCount),
    );
    const complementSup = mask && c.suppressSmallComplement && c.total > 0
      && isSuppressedCount(c.total - c.violated, minCellCount);
    const violatedSuppressed = mask && (
      isSuppressedCount(c.violated, minCellCount) || denomComplementarySup || complementSup
    );
    const totalSuppressed = mask && (isSuppressedCount(c.total, minCellCount) || denomComplementarySup);
    const pct = (violatedSuppressed || totalSuppressed) ? null : c.pctViolated;
    return {
      checkId: c.checkId,
      category: c.category,
      subcategory: c.subcategory,
      table: c.table,
      status: c.status,
      violated: !mask
        ? String(c.violated)
        : ((denomComplementarySup || complementSup) ? '[suppressed]' : suppressSmallCell(c.violated, minCellCount)),
      total: !mask
        ? String(c.total)
        : (denomComplementarySup ? '[suppressed]' : suppressSmallCell(c.total, minCellCount)),
      pctViolated: pct,
      thresholdPct: c.thresholdPct,
      description: c.description,
    };
  });

  const passedCount = exportedChecks.filter(c => c.status === 'PASS').length;
  const failedCount = exportedChecks.filter(c => c.status === 'FAIL').length;
  const errorCount = exportedChecks.filter(c => c.status === 'ERROR').length;
  const naCount = exportedChecks.filter(c => c.status === 'NOT_APPLICABLE').length;
  const evaluatedCount = passedCount + failedCount;

  const categories = [...new Set(['Conformance', 'Completeness', 'Plausibility', ...exportedChecks.map(c => c.category)])];
  const summaryRows = categories.map(cat => {
    const subset = exportedChecks.filter(c => c.category === cat);
    if (!subset.length) return null;
    const pass = subset.filter(c => c.status === 'PASS').length;
    const fail = subset.filter(c => c.status === 'FAIL').length;
    const err = subset.filter(c => c.status === 'ERROR').length;
    const na = subset.filter(c => c.status === 'NOT_APPLICABLE').length;
    const evals = pass + fail;
    return [cat, subset.length, pass, fail, err, na, evals ? formatPercent(pass, evals) : '—'];
  }).filter(Boolean);

  const STATUS_PRIORITY = {
    ERROR: 0,
    FAIL: 1,
    WARN: 2,
    PASS: 3,
    NOT_APPLICABLE: 4,
  };
  const sortedChecks = [...exportedChecks].sort(
    (a, b) => (STATUS_PRIORITY[a.status] ?? 9) - (STATUS_PRIORITY[b.status] ?? 9),
  );

  const headers = [
    'check_id',
    'category',
    'subcategory',
    'table',
    'status',
    'violated_rows',
    'total_rows',
    'pct_violated',
    'threshold_pct',
    'description',
  ];
  const allRows = sortedChecks.map(c => [
    c.checkId,
    c.category,
    c.subcategory,
    c.table,
    c.status,
    c.violated,
    c.total,
    c.pctViolated === null ? '—' : c.pctViolated,
    c.thresholdPct === null ? '—' : c.thresholdPct,
    c.description,
  ]);

  const chartItems = summaryRows.map(([cat, , pass, fail]) => {
    const evals = pass + fail;
    return {
      label: `${cat} (${pass}/${evals})`,
      value: evals ? Number(((pass / evals) * 100).toFixed(1)) : 0,
    };
  });

  return {
    headers,
    rows: allRows.slice(0, 500),
    count: allRows.length,
    csv: toCsv(headers, allRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, allRows, { spreadsheetSafe: false }),
    dqdJson: {
      schema: 'omop-dqd-lite-v1',
      mode,
      cdmVersion,
      minCellCount,
      summary: { totalChecks: sortedChecks.length, passed: passedCount, failed: failedCount, errors: errorCount, notApplicable: naCount },
      CheckResults: sortedChecks,
    },
    stats: {
      'Checks Run': exportedChecks.length,
      'Passed': passedCount,
      'Failed': failedCount,
      ...(errorCount ? { 'Errors': errorCount } : {}),
      ...(naCount ? { 'N/A': naCount } : {}),
      'Pass Rate': evaluatedCount ? formatPercent(passedCount, evaluatedCount) : '—',
      'CDM Version': mode === 'imported-dqd-json' ? 'Imported DQD' : cdmVersion,
    },
    details: {
      mode,
      passedCount,
      failedCount,
      errorCount,
      notApplicableCount: naCount,
      totalChecks: exportedChecks.length,
      unmappedThresholdPct,
      minCellCount,
      table: summaryRows.length
        ? { headers: ['Kahn Category', 'Checks', 'Passed', 'Failed', 'Errors', 'N/A', 'Pass Rate'], rows: summaryRows, count: summaryRows.length }
        : null,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Pass rate (%) by Kahn quality category',
          xLabel: 'Pass rate (%)',
          maxValue: 100,
          items: chartItems,
        }
      : null,
    note: failedCount || errorCount
      ? `${failedCount} failed and ${errorCount} errored out of ${exportedChecks.length} checks.${minCellCount > 0 ? ` Counts <${minCellCount} and their violation rates suppressed.` : ''}`
      : `All ${evaluatedCount} evaluated checks passed under the ${unmappedThresholdPct}% unmapped threshold.`,
  };
}
