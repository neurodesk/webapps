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
        note: 'Standard OMOP concept_id for CDM v5.4 (756265; required NOT NULL in v5.4+)',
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
 * Official OHDSI CommonDataModel v5.4 -> v5.5 non-breaking optional additions.
 * Reference: OHDSI/CommonDataModel OMOP_CDMv5.5_Field_Level.csv
 */
const CDM_54_TO_55_RULES = {
  measurement: {
    additions: [
      { col: 'value_as_source_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.5 (source concept for measurement value)' },
    ],
  },
  observation: {
    additions: [
      { col: 'value_as_date', sqlType: 'DATE', defaultVal: '', note: 'Added in v5.5 (date-typed observation value)' },
      { col: 'unit_source_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.5 (source concept for observation unit)' },
      { col: 'value_as_source_concept_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.5 (source concept for observation value)' },
    ],
  },
  specimen: {
    additions: [
      { col: 'visit_occurrence_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.5 (FK to visit_occurrence)' },
      { col: 'visit_detail_id', sqlType: 'INTEGER', defaultVal: '', note: 'Added in v5.5 (FK to visit_detail)' },
    ],
  },
  cdm_source: {
    additions: [
      { col: 'cdm_release_identifier', sqlType: 'VARCHAR(255)', defaultVal: '', note: 'Added in v5.5 (data-owner CDM release identifier)' },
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

/**
 * Official OHDSI CDM v5.5 typed DDL definitions for newly introduced vocabulary metadata tables.
 */
const V55_NEW_TABLES = {
  pack_content: [
    { col: 'pack_concept_id', sqlType: 'INTEGER NOT NULL' },
    { col: 'drug_concept_id', sqlType: 'INTEGER NOT NULL' },
    { col: 'amount', sqlType: 'INTEGER' },
    { col: 'box_size', sqlType: 'INTEGER' },
  ],
  concept_metadata: [
    { col: 'concept_id', sqlType: 'INTEGER' },
    { col: 'concept_category', sqlType: 'VARCHAR(20)' },
    { col: 'reuse_status', sqlType: 'VARCHAR(20)' },
  ],
  concept_relationship_metadata: [
    { col: 'concept_id_1', sqlType: 'INTEGER NOT NULL' },
    { col: 'concept_id_2', sqlType: 'INTEGER NOT NULL' },
    { col: 'relationship_id', sqlType: 'VARCHAR(20) NOT NULL' },
    { col: 'relationship_predicate_id', sqlType: 'VARCHAR(20)' },
    { col: 'relationship_group', sqlType: 'INTEGER' },
    { col: 'mapping_source', sqlType: 'VARCHAR(50)' },
    { col: 'confidence', sqlType: 'FLOAT' },
    { col: 'mapping_tool', sqlType: 'VARCHAR(50)' },
    { col: 'mapper', sqlType: 'VARCHAR(50)' },
    { col: 'reviewer', sqlType: 'VARCHAR(50)' },
  ],
};

const DEPRECATED_IN_54 = new Set(['attribute_definition', 'cohort_attribute']);
const NON_PATIENT_CDM_TABLES = new Set([
  'cdm_source',
  'metadata',
  'concept',
  'vocabulary',
  'domain',
  'concept_class',
  'concept_relationship',
  'relationship',
  'concept_synonym',
  'concept_ancestor',
  'source_to_concept_map',
  'drug_strength',
  'pack_content',
  'concept_metadata',
  'concept_relationship_metadata',
  'attribute_definition',
]);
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

function parseTargetVersion(direction) {
  if (direction === '5.4_to_5.5' || direction === '5.3_to_5.5' || direction === 'to_5.5' || direction === '5.5') return '5.5';
  if (direction === '5.4_to_5.3' || direction === '5.5_to_5.3' || direction === 'to_5.3' || direction === '5.3') return '5.3';
  return '5.4';
}

/**
 * Compute per-table column transformations for migrating OMOP CDM v5.3.1 <-> v5.4 <-> v5.5.
 */
const V55_CONCEPT_SQL_SUBQUERY = "(SELECT MIN(concept_id) FROM @cdmDatabaseSchema.concept WHERE vocabulary_id = 'CDM' AND concept_class_id = 'CDM' AND concept_code LIKE '%5.5%')";

export function planTableMigration(tableName, headers, direction = '5.3_to_5.4', { v55ConceptId = null, sourceIsV55 = false } = {}) {
  const lowerHeaders = headers.map(h => String(h).toLowerCase());
  const headerSet = new Set(lowerHeaders);
  const actions = [];
  const nextHeaders = [...lowerHeaders];
  const addedDefaults = new Map();
  const droppedIndices = new Set();
  const coalescePairs = [];
  const valueUpdates = new Map();

  const target = parseTargetVersion(direction);
  const rules54 = CDM_53_TO_54_RULES[tableName];
  const rules55 = CDM_54_TO_55_RULES[tableName];

  if (target === '5.4' || target === '5.5') {
    if (DEPRECATED_IN_54.has(tableName)) {
      actions.push({
        action: 'DEPRECATE_TABLE',
        sourceCol: '*',
        targetCol: '—',
        status: 'CHANGED',
        note: `Table removed in OMOP CDM v5.4+ (omitted from migrated v${target} archive unless retained).`,
      });
      return { actions, nextHeaders: [], addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: true };
    }
    if (target === '5.4' && tableName in V55_NEW_TABLES) {
      actions.push({
        action: 'DROP_V55_TABLE',
        sourceCol: '*',
        targetCol: '—',
        status: 'CHANGED',
        note: 'Vocabulary metadata table introduced in v5.5; dropped for strict v5.4 compatibility.',
      });
      return { actions, nextHeaders: [], addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: true };
    }
    if (rules54) {
      for (const [oldCol, newCol] of rules54.renames) {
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
            note: `Both legacy ${oldCol} and v5.4+ ${newCol} exist; coalescing non-null values into ${newCol} and dropping ${oldCol}`,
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
            note: `Renamed ${oldCol} -> ${newCol} per CDM v${target} DDL`,
          });
        } else if (newIdx >= 0) {
          actions.push({
            action: 'ALREADY_COMPLIANT',
            sourceCol: newCol,
            targetCol: newCol,
            status: 'OK',
            note: `Already uses CDM v5.4+ column name`,
          });
        }
      }
      for (const add of rules54.additions) {
        const isV55VersionConcept = target === '5.5' && tableName === 'cdm_source' && add.col === 'cdm_version_concept_id';
        if (!headerSet.has(add.col)) {
          nextHeaders.push(add.col);
          headerSet.add(add.col);
          const defVal = isV55VersionConcept ? (v55ConceptId ? String(v55ConceptId) : '0') : add.defaultVal;
          const sqlDef = isV55VersionConcept
            ? (v55ConceptId ? String(v55ConceptId) : `COALESCE(${V55_CONCEPT_SQL_SUBQUERY}, 0)`)
            : (add.sqlDefaultExpr ?? null);
          addedDefaults.set(add.col, defVal);
          actions.push({
            action: 'ADD_COLUMN',
            sourceCol: '—',
            targetCol: add.col,
            sqlType: add.sqlType,
            sqlDefaultExpr: sqlDef,
            status: 'CHANGED',
            note: isV55VersionConcept
              ? 'Required in v5.4+; SQL resolves v5.5 concept_id from Athena CDM vocabulary (falls back to 0 if absent)'
              : add.note,
          });
        } else if (isV55VersionConcept && !sourceIsV55) {
          if (v55ConceptId) {
            valueUpdates.set(add.col, String(v55ConceptId));
          } else {
            // Preserve existing cdm_version_concept_id in CSV when vocabulary lacks a v5.5 concept (matches SQL COALESCE)
            valueUpdates.set(add.col, { preserveOrDefault: '0' });
          }
          actions.push({
            action: 'UPDATE_METADATA',
            sourceCol: add.col,
            targetCol: add.col,
            sqlExpr: v55ConceptId
              ? String(v55ConceptId)
              : `COALESCE(${V55_CONCEPT_SQL_SUBQUERY}, ${sqlIdent(add.col)}, 0)`,
            status: 'CHANGED',
            note: 'Update cdm_version_concept_id from legacy v5.4 (756265) to Athena CDM v5.5 concept_id (preserves existing value if v5.5 concept is absent)',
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
      for (const upd of rules54.updates ?? []) {
        if (headerSet.has(upd.col)) {
          const val = target === '5.5' && upd.col === 'cdm_version' ? 'v5.5' : upd.targetVal;
          valueUpdates.set(upd.col, val);
          actions.push({
            action: 'UPDATE_METADATA',
            sourceCol: upd.col,
            targetCol: upd.col,
            status: 'CHANGED',
            note: `Update ${upd.col} metadata string to ${val}`,
          });
        }
      }
    }
    if (target === '5.5') {
      if (rules55) {
        for (const add of rules55.additions) {
          if (!headerSet.has(add.col)) {
            nextHeaders.push(add.col);
            headerSet.add(add.col);
            addedDefaults.set(add.col, add.defaultVal);
            actions.push({
              action: 'ADD_COLUMN',
              sourceCol: '—',
              targetCol: add.col,
              sqlType: add.sqlType,
              sqlDefaultExpr: null,
              status: 'CHANGED',
              note: add.note,
            });
          } else {
            actions.push({
              action: 'ALREADY_COMPLIANT',
              sourceCol: add.col,
              targetCol: add.col,
              status: 'OK',
              note: 'v5.5 column already present',
            });
          }
        }
      }
      if (tableName === 'vocabulary' && headerSet.has('vocabulary_id')) {
        if (sourceIsV55) {
          actions.push({
            action: 'ALREADY_COMPLIANT',
            sourceCol: 'vocabulary_id',
            targetCol: 'vocabulary_id',
            status: 'OK',
            note: 'Source is already CDM v5.5 (unq_vocabulary UNIQUE constraint assumed present)',
          });
        } else {
          actions.push({
            action: 'ADD_CONSTRAINT',
            sourceCol: 'vocabulary_id',
            targetCol: 'vocabulary_id',
            status: 'CHANGED',
            note: 'CDM v5.5 adds UNIQUE constraint unq_vocabulary on vocabulary.vocabulary_id',
          });
        }
      }
    } else if (target === '5.4' && rules55) {
      // Downgrade v5.5 -> v5.4 drops v5.5-only columns
      for (const add of rules55.additions) {
        const idx = nextHeaders.indexOf(add.col);
        if (idx >= 0) {
          droppedIndices.add(idx);
          actions.push({
            action: 'DROP_COLUMN',
            sourceCol: add.col,
            targetCol: '—',
            status: 'CHANGED',
            note: `Removed v5.5-only column ${add.col} for strict CDM v5.4 compatibility`,
          });
        }
      }
    }
  } else {
    // Reverse migration: v5.4/v5.5 -> v5.3.1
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
    if (tableName in V55_NEW_TABLES) {
      actions.push({
        action: 'DROP_V55_TABLE',
        sourceCol: '*',
        targetCol: '—',
        status: 'CHANGED',
        note: 'Vocabulary metadata table introduced in v5.5; dropped for strict v5.3.1 compatibility.',
      });
      return { actions, nextHeaders: [], addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: true };
    }
    if (rules54) {
      for (const [oldCol, newCol] of rules54.renames) {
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
      for (const add of rules54.additions) {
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
    if (rules55) {
      for (const add of rules55.additions) {
        const idx = nextHeaders.indexOf(add.col);
        if (idx >= 0) {
          droppedIndices.add(idx);
          actions.push({
            action: 'DROP_COLUMN',
            sourceCol: add.col,
            targetCol: '—',
            status: 'CHANGED',
            note: `Removed v5.5-only column ${add.col} for CDM v5.3.1`,
          });
        }
      }
    }
  }

  return { actions, nextHeaders, addedDefaults, droppedIndices, coalescePairs, valueUpdates, dropTable: false };
}

function lookupV55ConceptId(tables) {
  const concept = tables?.concept;
  if (!concept?.rows?.length) return null;
  const cols = concept.columns ?? [];
  const idIdx = cols.indexOf('concept_id');
  const vocabIdx = cols.indexOf('vocabulary_id');
  const codeIdx = cols.indexOf('concept_code');
  if (idIdx < 0 || vocabIdx < 0 || codeIdx < 0) return null;
  for (const row of concept.rows) {
    if (String(row[vocabIdx] ?? '').toUpperCase() === 'CDM' && String(row[codeIdx] ?? '').includes('5.5')) {
      const id = Number(row[idIdx]);
      if (Number.isFinite(id) && id > 0) return id;
    }
  }
  return null;
}

/**
 * OMOP CDM v5.3.1 <-> v5.4 <-> v5.5 Schema Migrator & DDL Auditor.
 * Audits every loaded OMOP table against the official OHDSI CommonDataModel v5.3.1, v5.4, or v5.5
 * specification, emits a reproducible PostgreSQL/DuckDB migration SQL script, and optionally
 * packages a migrated ZIP archive in the browser.
 */
export function runCdmMigrator(bundle, params = {}) {
  const { tables, cdmVersion } = bundle;
  const safeSourceVersion = sqlCommentSafe(cdmVersion || 'detected') || 'detected';
  const rawTarget = String(params.targetVersion ?? '5.4');
  const targetVersion = rawTarget === '5.3' ? '5.3' : (rawTarget === '5.5' ? '5.5' : '5.4');
  const direction = targetVersion === '5.5'
    ? 'to_5.5'
    : (targetVersion === '5.3' ? '5.4_to_5.3' : '5.3_to_5.4');
  const includeEmptyV54Tables = params.includeEmptyV54Tables !== false;
  const exportMigratedZip = params.exportMigratedZip !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const tableNames = Object.keys(tables).sort((a, b) => a.localeCompare(b));
  if (!tableNames.length) {
    throw new Error('Load an OMOP CDM ZIP or CSV bundle to audit and migrate its schema.');
  }

  const v55ConceptId = targetVersion === '5.5' ? lookupV55ConceptId(tables) : null;
  const sourceIsV55 = /v?5\.5/i.test(safeSourceVersion);

  const auditRows = [];
  const sqlLines = [
    `-- OMOP CDM Migration Script (${safeSourceVersion} -> v${targetVersion})`,
    `-- Reference: OHDSI CommonDataModel v${targetVersion} specification (https://ohdsi.github.io/CommonDataModel/)`,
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
  let hasPatientTable = false;
  const truncatedTables = [];

  for (const name of tableNames) {
    const tbl = tables[name];
    const headers = tbl.columns ?? tbl.headers ?? [];
    const rows = tbl.rows ?? [];
    const isMetadataOrVocab = NON_PATIENT_CDM_TABLES.has(name);
    if (!isMetadataOrVocab) {
      hasPatientTable = true;
      if (isSuppressedCount(rows.length, minCellCount)) anyRowCountSuppressed = true;
    }
    const rowCountDisplay = isMetadataOrVocab ? String(rows.length) : suppressRowCount(rows.length, minCellCount);
    if (tbl.truncated || rows.length > MAX_ZIP_ROWS_PER_TABLE) {
      truncatedTables.push(name);
    }
    const plan = planTableMigration(name, headers, direction, { v55ConceptId, sourceIsV55 });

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
      } else if (act.action === 'DEPRECATE_TABLE' || act.action === 'DROP_V54_TABLE' || act.action === 'DROP_V55_TABLE') {
        sqlLines.push(`-- ${sqlCommentSafe(act.action)}: DROP TABLE IF EXISTS ${sqlIdent(name)};`);
      } else if (act.action === 'ADD_CONSTRAINT') {
        sqlLines.push(`ALTER TABLE ${sqlIdent(name)} ADD CONSTRAINT ${sqlIdent(`unq_${name}`)} UNIQUE (${sqlIdent(act.targetCol)});`);
      } else if (act.action === 'UPDATE_METADATA') {
        if (act.sqlExpr) {
          sqlLines.push(`UPDATE ${sqlIdent(name)} SET ${sqlIdent(act.targetCol)} = ${act.sqlExpr};`);
        } else {
          const val = plan.valueUpdates.get(act.targetCol) ?? '';
          sqlLines.push(`UPDATE ${sqlIdent(name)} SET ${sqlIdent(act.targetCol)} = '${String(val).replace(/'/g, "''")}';`);
        }
      } else if (act.action === 'ALREADY_COMPLIANT') {
        compliantChecks += 1;
      }

      auditRows.push([
        name,
        act.action,
        act.sourceCol,
        act.targetCol,
        rowCountDisplay,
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
        rowCountDisplay,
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
        rowCountDisplay,
        'OK',
        `Schema unchanged for target CDM v${targetVersion} (${headers.length} columns)`,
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
          if (plan.valueUpdates.has(colName)) {
            const upd = plan.valueUpdates.get(colName);
            if (upd && typeof upd === 'object' && 'preserveOrDefault' in upd) {
              const existing = srcRow[oldIdx];
              return (existing !== null && existing !== undefined && String(existing).trim() !== '')
                ? existing
                : upd.preserveOrDefault;
            }
            return upd;
          }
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

  if ((targetVersion === '5.4' || targetVersion === '5.5') && includeEmptyV54Tables) {
    const tablesToCreate = targetVersion === '5.5'
      ? { ...V54_NEW_TABLES, ...V55_NEW_TABLES }
      : V54_NEW_TABLES;
    for (const [newTbl, colSpecs] of Object.entries(tablesToCreate)) {
      if (!tables[newTbl]) {
        tablesModified += 1;
        const isV55Tbl = newTbl in V55_NEW_TABLES;
        auditRows.push([
          newTbl,
          'ADD_TABLE',
          '—',
          `${colSpecs.length} columns`,
          '0',
          'CHANGED',
          isV55Tbl
            ? 'Added empty OMOP CDM v5.5 vocabulary metadata table header'
            : 'Added empty OMOP CDM v5.4 oncology/episode table header',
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
      exportedRows: anyRowCountSuppressed
        ? '[suppressed]'
        : (hasPatientTable ? suppressSmallCell(exportedRows, minCellCount) : String(exportedRows)),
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
    note: `Audited ${tableNames.length} OMOP table(s) for migration to CDM v${targetVersion}: ${renamedCount} column rename(s), ${addedColCount} column addition(s), ${droppedColCount} drop(s), across ${tablesModified} modified table(s).${minCellCount > 0 ? ` Small-cell suppression (<${minCellCount}) applies to patient-table counts in the aggregate audit table only; the` : ' The'} optional migrated ZIP writes normalized CSV tables (trimmed strings, empty cells for NA/NULL tokens, canonical integer concept IDs) whereas the generated SQL modifies native database tables in place.${zipTruncated ? ` WARNING: ${truncatedTables.length} table(s) (${truncatedTables.join(', ')}) hit the ${MAX_ZIP_ROWS_PER_TABLE.toLocaleString('en-US')}-row browser cap — run the generated SQL against your database for full-table migration.` : ''}`,
  };
}
