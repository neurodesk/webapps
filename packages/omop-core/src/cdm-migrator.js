import { strToU8, zipSync } from 'fflate';
import {
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

/**
 * Official OHDSI CommonDataModel v5.3.1 <-> v5.4 column-level migration rules.
 * Reference: https://ohdsi.github.io/CommonDataModel/cdm54Changes.html
 */
const CDM_53_TO_54_RULES = {
  cdm_source: {
    renames: [],
    additions: [
      {
        col: 'cdm_version_concept_id',
        sqlType: 'INTEGER',
        defaultVal: '756265',
        sqlDefaultExpr: '756265',
        note: 'Standard OMOP concept_id for CDM v5.4 (756265; required NOT NULL in v5.4)',
      },
    ],
    updates: [
      { col: 'cdm_version', targetVal: 'v5.4', note: 'Update cdm_version metadata string to v5.4' },
    ],
  },
  visit_occurrence: {
    renames: [
      ['admitting_source_concept_id', 'admitted_from_concept_id'],
      ['admitting_source_value', 'admitted_from_source_value'],
      ['discharge_to_concept_id', 'discharged_to_concept_id'],
      ['discharge_to_source_value', 'discharged_to_source_value'],
    ],
    additions: [],
  },
  visit_detail: {
    renames: [
      ['admitting_source_concept_id', 'admitted_from_concept_id'],
      ['admitting_source_value', 'admitted_from_source_value'],
      ['discharge_to_concept_id', 'discharged_to_concept_id'],
      ['discharge_to_source_value', 'discharged_to_source_value'],
      ['visit_detail_parent_id', 'parent_visit_detail_id'],
    ],
    additions: [],
  },
  procedure_occurrence: {
    renames: [],
    additions: [
      { col: 'procedure_end_date', sqlType: 'DATE', defaultVal: '', note: 'Added in v5.4 (optional procedure end date)' },
      { col: 'procedure_end_datetime', sqlType: 'TIMESTAMP', defaultVal: '', note: 'Added in v5.4 (optional procedure end timestamp)' },
    ],
  },
  device_exposure: {
    renames: [],
    additions: [
      { col: 'production_id', sqlType: 'VARCHAR(255)', defaultVal: '', note: 'Added in v5.4 (UDI production identifier)' },
      { col: 'unit_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4' },
      { col: 'unit_source_value', sqlType: 'VARCHAR(50)', defaultVal: '', note: 'Added in v5.4' },
      { col: 'unit_source_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4' },
    ],
  },
  measurement: {
    renames: [],
    additions: [
      { col: 'unit_source_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4' },
      { col: 'measurement_event_id', sqlType: 'BIGINT', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
      { col: 'meas_event_field_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
    ],
  },
  observation: {
    renames: [],
    additions: [
      { col: 'value_source_value', sqlType: 'VARCHAR(50)', defaultVal: '', note: 'Added in v5.4' },
      { col: 'observation_event_id', sqlType: 'BIGINT', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
      { col: 'obs_event_field_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
    ],
  },
  note: {
    renames: [],
    additions: [
      { col: 'note_event_id', sqlType: 'BIGINT', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
      { col: 'note_event_field_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4 (event linkage)' },
    ],
  },
  location: {
    renames: [],
    additions: [
      { col: 'country_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.4' },
      { col: 'country_source_value', sqlType: 'VARCHAR(80)', defaultVal: '', note: 'Added in v5.4' },
      { col: 'latitude', sqlType: 'DOUBLE PRECISION', defaultVal: '', note: 'Added in v5.4' },
      { col: 'longitude', sqlType: 'DOUBLE PRECISION', defaultVal: '', note: 'Added in v5.4' },
    ],
  },
  metadata: {
    renames: [],
    additions: [
      { col: 'metadata_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added primary key in v5.4' },
      { col: 'value_as_number', sqlType: 'DOUBLE PRECISION', defaultVal: '', note: 'Added in v5.4' },
    ],
  },
};

/**
 * Official OHDSI CDM v5.4 typed DDL definitions for newly introduced oncology/episode tables.
 */
const V54_NEW_TABLES = {
  episode: [
    { col: 'episode_id', sqlType: 'BIGINT NOT NULL' },
    { col: 'person_id', sqlType: 'BIGINT NOT NULL' },
    { col: 'episode_concept_id', sqlType: 'INTEGER NOT NULL' },
    { col: 'episode_start_date', sqlType: 'DATE NOT NULL' },
    { col: 'episode_start_datetime', sqlType: 'TIMESTAMP' },
    { col: 'episode_end_date', sqlType: 'DATE' },
    { col: 'episode_end_datetime', sqlType: 'TIMESTAMP' },
    { col: 'episode_parent_id', sqlType: 'BIGINT' },
    { col: 'episode_number', sqlType: 'INTEGER' },
    { col: 'episode_object_concept_id', sqlType: 'INTEGER NOT NULL' },
    { col: 'episode_type_concept_id', sqlType: 'INTEGER NOT NULL' },
    { col: 'episode_source_value', sqlType: 'VARCHAR(50)' },
    { col: 'episode_source_concept_id', sqlType: 'INTEGER' },
  ],
  episode_event: [
    { col: 'episode_id', sqlType: 'BIGINT NOT NULL' },
    { col: 'event_id', sqlType: 'BIGINT NOT NULL' },
    { col: 'episode_event_field_concept_id', sqlType: 'INTEGER NOT NULL' },
  ],
};

const DEPRECATED_IN_54 = new Set(['attribute_definition']);
const MAX_ZIP_ROWS_PER_TABLE = 500_000;

function stripControlChars(text, replacement) {
  return Array.from(String(text ?? ''), ch => {
    const code = ch.charCodeAt(0);
    return (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) ? replacement : ch;
  }).join('');
}

function sqlIdent(name) {
  return `"${stripControlChars(name, '').replace(/"/g, '""')}"`;
}

function sqlCommentSafe(text) {
  return stripControlChars(text, ' ').replace(/\s+/g, ' ').trim();
}

function suppressRowCount(n, minCellCount) {
  if (minCellCount <= 0) return String(n);
  return isSuppressedCount(n, minCellCount) ? '[suppressed]' : String(n);
}

/**
 * Compute per-table column transformations for migrating OMOP CDM v5.3.1 <-> v5.4.
 */
export function planTableMigration(tableName, headers, direction = '5.3_to_5.4') {
  const lowerHeaders = headers.map(h => String(h).toLowerCase());
  const headerSet = new Set(lowerHeaders);
  const actions = [];
  const nextHeaders = [...lowerHeaders];
  const addedDefaults = new Map();
  const droppedIndices = new Set();
  const coalescePairs = []; // { keepIdx, dropIdx, keepCol, dropCol }
  const valueUpdates = new Map();

  const rules = CDM_53_TO_54_RULES[tableName];
  if (direction === '5.3_to_5.4') {
    if (DEPRECATED_IN_54.has(tableName)) {
      actions.push({
        action: 'DEPRECATE_TABLE',
        sourceCol: '*',
        targetCol: '—',
        status: 'CHANGED',
        note: 'Table removed in OMOP CDM v5.4 (omitted from migrated archive unless retained).',
      });
      return { actions, nextHeaders: [], addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: true };
    }
    if (rules) {
      for (const [oldCol, newCol] of rules.renames) {
        const oldIdx = nextHeaders.indexOf(oldCol);
        const newIdx = nextHeaders.indexOf(newCol);
        if (oldIdx >= 0 && newIdx >= 0) {
          droppedIndices.add(oldIdx);
          coalescePairs.push({ keepIdx: newIdx, dropIdx: oldIdx, keepCol: newCol, dropCol: oldCol });
          actions.push({
            action: 'COALESCE_DUPLICATE_COLUMN',
            sourceCol: oldCol,
            targetCol: newCol,
            status: 'WARNING',
            note: `Both legacy ${oldCol} and v5.4 ${newCol} exist; coalescing non-null values into ${newCol} and dropping ${oldCol}`,
          });
        } else if (oldIdx >= 0) {
          nextHeaders[oldIdx] = newCol;
          headerSet.delete(oldCol);
          headerSet.add(newCol);
          actions.push({
            action: 'RENAME_COLUMN',
            sourceCol: oldCol,
            targetCol: newCol,
            status: 'CHANGED',
            note: `Renamed ${oldCol} -> ${newCol} per CDM v5.4 DDL`,
          });
        } else if (newIdx >= 0) {
          actions.push({
            action: 'ALREADY_COMPLIANT',
            sourceCol: newCol,
            targetCol: newCol,
            status: 'OK',
            note: 'Already uses CDM v5.4 column name',
          });
        }
      }
      for (const add of rules.additions) {
        if (!headerSet.has(add.col)) {
          nextHeaders.push(add.col);
          headerSet.add(add.col);
          addedDefaults.set(add.col, add.defaultVal);
          actions.push({
            action: 'ADD_COLUMN',
            sourceCol: '—',
            targetCol: add.col,
            sqlType: add.sqlType,
            sqlDefaultExpr: add.sqlDefaultExpr ?? null,
            status: 'CHANGED',
            note: add.note,
          });
        } else {
          actions.push({
            action: 'ALREADY_COMPLIANT',
            sourceCol: add.col,
            targetCol: add.col,
            status: 'OK',
            note: 'Column already present',
          });
        }
      }
      for (const upd of rules.updates ?? []) {
        if (headerSet.has(upd.col)) {
          valueUpdates.set(upd.col, upd.targetVal);
          actions.push({
            action: 'UPDATE_METADATA',
            sourceCol: upd.col,
            targetCol: upd.col,
            status: 'CHANGED',
            note: upd.note,
          });
        }
      }
    }
  } else {
    // Reverse migration: v5.4 -> v5.3.1
    if (tableName in V54_NEW_TABLES) {
      actions.push({
        action: 'DROP_V54_TABLE',
        sourceCol: '*',
        targetCol: '—',
        status: 'CHANGED',
        note: 'Oncology/episode table introduced in v5.4; dropped for strict v5.3.1 compatibility.',
      });
      return { actions, nextHeaders: [], addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: true };
    }
    if (rules) {
      for (const [oldCol, newCol] of rules.renames) {
        const oldIdx = nextHeaders.indexOf(oldCol);
        const newIdx = nextHeaders.indexOf(newCol);
        if (oldIdx >= 0 && newIdx >= 0) {
          droppedIndices.add(newIdx);
          coalescePairs.push({ keepIdx: oldIdx, dropIdx: newIdx, keepCol: oldCol, dropCol: newCol });
          actions.push({
            action: 'COALESCE_DUPLICATE_COLUMN',
            sourceCol: newCol,
            targetCol: oldCol,
            status: 'WARNING',
            note: `Both v5.4 ${newCol} and v5.3 ${oldCol} exist; coalescing into ${oldCol} and dropping ${newCol}`,
          });
        } else if (newIdx >= 0) {
          nextHeaders[newIdx] = oldCol;
          headerSet.delete(newCol);
          headerSet.add(oldCol);
          actions.push({
            action: 'RENAME_COLUMN',
            sourceCol: newCol,
            targetCol: oldCol,
            status: 'CHANGED',
            note: `Reverted ${newCol} -> ${oldCol} for CDM v5.3.1`,
          });
        } else if (oldIdx >= 0) {
          actions.push({
            action: 'ALREADY_COMPLIANT',
            sourceCol: oldCol,
            targetCol: oldCol,
            status: 'OK',
            note: 'Already uses CDM v5.3.1 column name',
          });
        }
      }
      for (const add of rules.additions) {
        const idx = nextHeaders.indexOf(add.col);
        if (idx >= 0) {
          droppedIndices.add(idx);
          actions.push({
            action: 'DROP_COLUMN',
            sourceCol: add.col,
            targetCol: '—',
            status: 'CHANGED',
            note: `Removed v5.4-only column ${add.col} for CDM v5.3.1`,
          });
        }
      }
      if (tableName === 'cdm_source' && headerSet.has('cdm_version')) {
        valueUpdates.set('cdm_version', 'v5.3.1');
        actions.push({
          action: 'UPDATE_METADATA',
          sourceCol: 'cdm_version',
          targetCol: 'cdm_version',
          status: 'CHANGED',
          note: 'Update cdm_version metadata string to v5.3.1',
        });
      }
    }
  }

  return { actions, nextHeaders, addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: false };
}

/**
 * OMOP CDM v5.3.1 <-> v5.4 Schema Migrator & DDL Auditor.
 * Audits every loaded OMOP table against the official OHDSI CommonDataModel v5.4 specification,
 * emits a reproducible PostgreSQL/DuckDB migration SQL script, and optionally packages a migrated
 * ZIP archive (row-level export, excluded from cross-app handoff) in the browser.
 */
export function runCdmMigrator(bundle, params = {}) {
  const { tables, cdmVersion } = bundle;
  const safeSourceVersion = sqlCommentSafe(cdmVersion || 'detected') || 'detected';
  const targetVersion = String(params.targetVersion ?? '5.4') === '5.3' ? '5.3' : '5.4';
  const direction = targetVersion === '5.4' ? '5.3_to_5.4' : '5.4_to_5.3';
  const includeEmptyV54Tables = params.includeEmptyV54Tables !== false;
  const exportMigratedZip = params.exportMigratedZip !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const tableNames = Object.keys(tables).sort((a, b) => a.localeCompare(b));
  if (!tableNames.length) {
    throw new Error('Load an OMOP CDM ZIP or CSV bundle to audit and migrate its schema.');
  }

  const auditRows = [];
  const sqlLines = [
    `-- OMOP CDM Migration Script (${safeSourceVersion} -> v${targetVersion})`,
    '-- Reference: OHDSI CommonDataModel v5.4 specification (https://ohdsi.github.io/CommonDataModel/cdm54Changes.html)',
    '-- Generated locally in browser; review schema prefix (@cdmDatabaseSchema) before execution.',
    '',
  ];

  const zipEntries = {};
  let renamedCount = 0;
  let addedColCount = 0;
  let droppedColCount = 0;
  let tablesModified = 0;
  let compliantChecks = 0;
  let exportedRows = 0;
  let anyRowCountSuppressed = false;
  const truncatedTables = [];

  for (const name of tableNames) {
    const tbl = tables[name];
    const headers = tbl.columns ?? tbl.headers ?? [];
    const rows = tbl.rows ?? [];
    if (isSuppressedCount(rows.length, minCellCount)) anyRowCountSuppressed = true;
    if (tbl.truncated || rows.length > MAX_ZIP_ROWS_PER_TABLE) {
      truncatedTables.push(name);
    }
    const plan = planTableMigration(name, headers, direction);

    let tableChanged = false;
    for (const act of plan.actions) {
      if (act.status === 'CHANGED' || act.status === 'WARNING') tableChanged = true;
      if (act.action === 'RENAME_COLUMN') {
        renamedCount += 1;
        sqlLines.push(`ALTER TABLE ${sqlIdent(name)} RENAME COLUMN ${sqlIdent(act.sourceCol)} TO ${sqlIdent(act.targetCol)};`);
      } else if (act.action === 'COALESCE_DUPLICATE_COLUMN') {
        droppedColCount += 1;
        sqlLines.push(`UPDATE ${sqlIdent(name)} SET ${sqlIdent(act.targetCol)} = COALESCE(${sqlIdent(act.targetCol)}, ${sqlIdent(act.sourceCol)}) WHERE ${sqlIdent(act.targetCol)} IS NULL;`);
        sqlLines.push(`ALTER TABLE ${sqlIdent(name)} DROP COLUMN ${sqlIdent(act.sourceCol)};`);
      } else if (act.action === 'ADD_COLUMN') {
        addedColCount += 1;
        sqlLines.push(`ALTER TABLE ${sqlIdent(name)} ADD COLUMN ${sqlIdent(act.targetCol)} ${act.sqlType || 'VARCHAR(255)'};`);
        if (act.sqlDefaultExpr) {
          sqlLines.push(`UPDATE ${sqlIdent(name)} SET ${sqlIdent(act.targetCol)} = ${act.sqlDefaultExpr} WHERE ${sqlIdent(act.targetCol)} IS NULL;`);
        }
      } else if (act.action === 'DROP_COLUMN') {
        droppedColCount += 1;
        sqlLines.push(`ALTER TABLE ${sqlIdent(name)} DROP COLUMN ${sqlIdent(act.sourceCol)};`);
      } else if (act.action === 'DEPRECATE_TABLE' || act.action === 'DROP_V54_TABLE') {
        sqlLines.push(`-- ${sqlCommentSafe(act.action)}: DROP TABLE IF EXISTS ${sqlIdent(name)};`);
      } else if (act.action === 'UPDATE_METADATA') {
        const val = plan.valueUpdates.get(act.targetCol) ?? '';
        sqlLines.push(`UPDATE ${sqlIdent(name)} SET ${sqlIdent(act.targetCol)} = '${String(val).replace(/'/g, "''")}';`);
      } else if (act.action === 'ALREADY_COMPLIANT') {
        compliantChecks += 1;
      }

      auditRows.push([
        name,
        act.action,
        act.sourceCol,
        act.targetCol,
        suppressRowCount(rows.length, minCellCount),
        act.status,
        act.note,
      ]);
    }

    if (tbl.truncated || rows.length > MAX_ZIP_ROWS_PER_TABLE) {
      auditRows.push([
        name,
        'ROW_LIMIT_WARNING',
        '*',
        '*',
        suppressRowCount(rows.length, minCellCount),
        'WARNING',
        `Table exceeded browser memory row cap (${MAX_ZIP_ROWS_PER_TABLE.toLocaleString('en-US')}); run generated SQL against your database instead of relying on the browser ZIP.`,
      ]);
    }

    if (tableChanged) tablesModified += 1;
    else if (!plan.actions.length) {
      compliantChecks += 1;
      auditRows.push([
        name,
        'NO_CHANGE',
        '—',
        '—',
        suppressRowCount(rows.length, minCellCount),
        'OK',
        `Schema unchanged between v5.3.1 and v5.4 (${headers.length} columns)`,
      ]);
    }

    if (exportMigratedZip && !plan.dropTable) {
      const coalesceByKeep = new Map(plan.coalescePairs.map(p => [p.keepIdx, p.dropIdx]));
      const keptOldIndices = [];
      const finalHeaders = [];
      plan.nextHeaders.forEach((col, i) => {
        if (i < headers.length) {
          if (!plan.droppedIndices.has(i)) {
            keptOldIndices.push(i);
            finalHeaders.push(col);
          }
        } else {
          finalHeaders.push(col);
        }
      });

      const addedCols = plan.nextHeaders.slice(headers.length);
      const outRows = [];
      const limit = Math.min(rows.length, MAX_ZIP_ROWS_PER_TABLE);
      for (let rIdx = 0; rIdx < limit; rIdx += 1) {
        const srcRow = rows[rIdx];
        const nextRow = keptOldIndices.map((oldIdx, pos) => {
          const colName = finalHeaders[pos];
          if (plan.valueUpdates.has(colName)) return plan.valueUpdates.get(colName);
          let val = srcRow[oldIdx];
          if ((val === null || val === undefined || val === '') && coalesceByKeep.has(oldIdx)) {
            val = srcRow[coalesceByKeep.get(oldIdx)];
          }
          return val ?? '';
        });
        for (const col of addedCols) {
          if (col === 'metadata_id') nextRow.push(String(rIdx + 1));
          else nextRow.push(plan.addedDefaults.get(col) ?? '');
        }
        outRows.push(nextRow);
      }
      exportedRows += outRows.length;
      zipEntries[`omop_v${targetVersion}/${name}.csv`] = strToU8(toCsv(finalHeaders, outRows, { spreadsheetSafe: false }));
    }
  }

  if (direction === '5.3_to_5.4' && includeEmptyV54Tables) {
    for (const [newTbl, colSpecs] of Object.entries(V54_NEW_TABLES)) {
      if (!tables[newTbl]) {
        tablesModified += 1;
        auditRows.push([
          newTbl,
          'ADD_TABLE',
          '—',
          `${colSpecs.length} columns`,
          '0',
          'CHANGED',
          'Added empty OMOP CDM v5.4 oncology/episode table header',
        ]);
        sqlLines.push(`CREATE TABLE IF NOT EXISTS ${sqlIdent(newTbl)} (${colSpecs.map(c => `${sqlIdent(c.col)} ${c.sqlType}`).join(', ')});`);
        if (exportMigratedZip) {
          zipEntries[`omop_v${targetVersion}/${newTbl}.csv`] = strToU8(`${colSpecs.map(c => c.col).join(',')}\n`);
        }
      }
    }
  }

  const migratedZipBytes = exportMigratedZip && Object.keys(zipEntries).length
    ? zipSync(zipEntries, { level: 6 })
    : null;

  const zipTruncated = truncatedTables.length > 0;
  const headers = ['table_name', 'action', 'source_column', 'target_column', 'rows_affected', 'status', 'notes'];
  const chartItems = [
    { label: 'Columns Renamed', value: renamedCount },
    { label: 'Columns Added', value: addedColCount },
    { label: 'Columns Dropped', value: droppedColCount },
    { label: 'Tables Modified', value: tablesModified },
    { label: 'Already Compliant', value: compliantChecks },
  ].filter(item => item.value > 0);

  return {
    headers,
    rows: auditRows.slice(0, 500),
    count: auditRows.length,
    csv: toCsv(headers, auditRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, auditRows, { spreadsheetSafe: false }),
    migrationSql: `${sqlLines.join('\n')}\n`,
    migratedZipBytes,
    stats: {
      'Source → Target': `${safeSourceVersion} → v${targetVersion}`,
      'Tables Audited': tableNames.length,
      'Tables Modified': tablesModified,
      'Columns Renamed': renamedCount,
      'Columns Added / Dropped': `${addedColCount} / ${droppedColCount}`,
      'Compliant Checks': compliantChecks,
    },
    details: {
      sourceVersion: safeSourceVersion,
      targetVersion: `v${targetVersion}`,
      direction,
      tablesAudited: tableNames.length,
      tablesModified,
      renamedCount,
      addedColCount,
      droppedColCount,
      compliantChecks,
      exportedRows: anyRowCountSuppressed ? '[suppressed]' : suppressSmallCell(exportedRows, minCellCount),
      zipTruncated,
      truncatedTables,
      minCellCount,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: `OMOP CDM ${safeSourceVersion} → v${targetVersion} schema migration actions`,
          xLabel: 'Schema items',
          items: chartItems,
        }
      : null,
    note: `Audited ${tableNames.length} OMOP table(s) for migration to CDM v${targetVersion}: ${renamedCount} column rename(s), ${addedColCount} column addition(s), ${droppedColCount} drop(s), across ${tablesModified} modified table(s). Small-cell suppression (<${minCellCount}) applies to the aggregate audit table only; the optional migrated ZIP writes normalized CSV tables (trimmed strings, empty cells for NA/NULL tokens, canonical integer concept IDs) whereas the generated SQL modifies native database tables in place.${zipTruncated ? ` WARNING: ${truncatedTables.length} table(s) (${truncatedTables.join(', ')}) hit the ${MAX_ZIP_ROWS_PER_TABLE.toLocaleString('en-US')}-row browser cap — run the generated SQL against your database for full-table migration.` : ''}`,
  };
}
