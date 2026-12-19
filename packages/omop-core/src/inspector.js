import { GENDER_LABELS, OMOP_TABLES } from './schema.js';
import { tableAccessor } from './loader.js';
import {
  formatIsoDate,
  formatSuppressedPercent,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

/**
 * Inspect an OMOP CDM bundle: version detection, per-table row/person/date/missingness
 * inventory, unmapped concept_id = 0 rates, and demographics summary.
 * Routes every count, rate, chart bar, stat and detail through minCellCount suppression.
 */
export function inspectOmopDataset(bundle, { minCellCount = 0 } = {}) {
  const { tables, tableNames, cdmVersion, cdmVersionSource, warnings } = bundle;
  const headers = [
    'table_name',
    'group',
    'rows',
    'unique_persons',
    'columns',
    'missing_required_cols',
    'min_date',
    'max_date',
    'unmapped_concept_rows',
    'unmapped_rate',
  ];

  const rows = [];
  let totalPersons = 0;
  let totalClinicalRows = 0;
  let totalUnmapped = 0;
  let totalConceptChecked = 0;
  let populatedTables = 0;
  let schemaIssues = 0;
  const domainChart = [];

  const personTable = tableAccessor(tables.person);
  if (personTable) {
    const pIdx = personTable.index('person_id');
    if (pIdx >= 0) {
      const ids = new Set();
      for (const r of personTable.rows) {
        if (r[pIdx] !== null) ids.add(r[pIdx]);
      }
      totalPersons = ids.size;
    }
  }

  for (const name of tableNames) {
    const table = tables[name];
    const spec = OMOP_TABLES[name] ?? { group: 'custom', required: [] };
    const acc = tableAccessor(table);
    const rowCount = table.rows.length;
    if (rowCount > 0) populatedTables += 1;

    const missingRequired = (spec.required ?? []).filter(col => !acc.has(col));
    if (missingRequired.length > 0) schemaIssues += 1;

    let uniquePersons = '';
    const personIdx = acc.index('person_id');
    if (personIdx >= 0 && rowCount > 0) {
      const seen = new Set();
      for (const r of table.rows) {
        if (r[personIdx] !== null) seen.add(r[personIdx]);
      }
      uniquePersons = suppressSmallCell(seen.size, minCellCount);
    }

    let minDateMs = null;
    let maxDateMs = null;
    const startIdx = spec.startDate ? acc.index(spec.startDate) : -1;
    if (startIdx >= 0 && rowCount > 0) {
      for (const r of table.rows) {
        const ms = parseIsoDate(r[startIdx]);
        if (ms === null) continue;
        if (minDateMs === null || ms < minDateMs) minDateMs = ms;
        if (maxDateMs === null || ms > maxDateMs) maxDateMs = ms;
      }
    }

    let unmapped = null;
    let unmappedRate = '';
    const domainCol = spec.domainConceptCol ? acc.index(spec.domainConceptCol) : -1;
    if (domainCol >= 0 && rowCount > 0) {
      let zeroCount = 0;
      for (const r of table.rows) {
        const val = r[domainCol];
        if (val === null || val === '0') zeroCount += 1;
      }
      unmapped = zeroCount;
      unmappedRate = formatSuppressedPercent(zeroCount, rowCount, minCellCount, 2);
      totalUnmapped += zeroCount;
      totalConceptChecked += rowCount;
    }

    if (spec.group === 'clinical' || spec.group === 'derived') {
      totalClinicalRows += rowCount;
      if (rowCount > 0 && !isSuppressedCount(rowCount, minCellCount)) {
        domainChart.push({ label: name, value: rowCount });
      }
    }

    rows.push([
      name,
      spec.group,
      suppressSmallCell(rowCount, minCellCount),
      uniquePersons,
      table.columns.length,
      missingRequired.join('; '),
      formatIsoDate(minDateMs),
      formatIsoDate(maxDateMs),
      unmapped === null ? '' : suppressSmallCell(unmapped, minCellCount),
      unmappedRate,
    ]);
  }

  const demographics = [];
  if (personTable && personTable.rows.length) {
    const genderIdx = personTable.index('gender_concept_id');
    const yobIdx = personTable.index('year_of_birth');
    const genderCounts = new Map();
    let minYob = null;
    let maxYob = null;
    for (const r of personTable.rows) {
      if (genderIdx >= 0) {
        const g = Number(r[genderIdx] ?? 0);
        const label = GENDER_LABELS[g] ?? `Concept ${g}`;
        genderCounts.set(label, (genderCounts.get(label) ?? 0) + 1);
      }
      if (yobIdx >= 0 && r[yobIdx] !== null) {
        const y = Number(r[yobIdx]);
        if (Number.isFinite(y)) {
          if (minYob === null || y < minYob) minYob = y;
          if (maxYob === null || y > maxYob) maxYob = y;
        }
      }
    }
    for (const [label, count] of [...genderCounts.entries()].sort((a, b) => b[1] - a[1])) {
      demographics.push([
        label,
        suppressSmallCell(count, minCellCount),
        formatSuppressedPercent(count, personTable.rows.length, minCellCount),
      ]);
    }
    if (minYob !== null && !isSuppressedCount(personTable.rows.length, minCellCount)) {
      demographics.push(['Birth year range', `${minYob}–${maxYob}`, '']);
    }
  }

  let cdmSourceName = '—';
  let vocabVersion = '—';
  const cdmSource = tableAccessor(tables.cdm_source);
  if (cdmSource?.rows?.length) {
    const r = cdmSource.rows[0];
    cdmSourceName = cdmSource.get(r, 'cdm_source_name') ?? cdmSource.get(r, 'cdm_source_abbreviation') ?? '—';
    vocabVersion = cdmSource.get(r, 'vocabulary_version') ?? '—';
  }

  const topChart = domainChart.sort((a, b) => b.value - a.value).slice(0, 12);
  const suppressedPersons = suppressSmallCell(totalPersons, minCellCount);
  const suppressedClinical = suppressSmallCell(totalClinicalRows, minCellCount);

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stats: {
      'CDM Version': cdmVersion,
      'Persons': suppressedPersons,
      'Populated Tables': `${populatedTables} / ${tableNames.length}`,
      'Clinical Rows': suppressedClinical,
      'Unmapped Rate': totalConceptChecked ? formatSuppressedPercent(totalUnmapped, totalConceptChecked, minCellCount, 2) : '—',
      'Schema Gaps': schemaIssues,
    },
    details: {
      cdmVersion,
      cdmVersionSource,
      cdmSourceName,
      vocabularyVersion: vocabVersion,
      totalPersons: suppressedPersons,
      populatedTables,
      totalTables: tableNames.length,
      totalClinicalRows: suppressedClinical,
      schemaIssues,
      minCellCount,
      warnings,
      table: demographics.length
        ? { headers: ['Demographics', 'Count', 'Share'], rows: demographics, count: demographics.length }
        : null,
    },
    plot: topChart.length
      ? {
          kind: 'hbar',
          title: 'Clinical & derived table row counts',
          xLabel: 'Rows',
          items: topChart,
        }
      : null,
    note: `Source: ${cdmSourceName} (vocabulary ${vocabVersion}).${minCellCount > 0 ? ` Small counts <${minCellCount} and derived shares suppressed.` : ''} Inspect missing required columns and unmapped concept rates before cohorting.`,
  };
}
