import {
  formatSuppressedPercent,
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { OMOP_TABLES } from './schema.js';

const INT_RE = /^-?\d+$/;
const FLOAT_RE = /^-?(?:\d+\.\d+|\.\d+|\d+[eE][+-]?\d+)$/;
const BOOL_RE = /^(?:true|false|yes|no|y|n|0|1)$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_RE = /^\d{8}$/;
const SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SSN_VALUE_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/;
const EMAIL_VALUE_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/;
const PHONE_VALUE_RE = /(?:\+?1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]\d{4}\b|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/;
const COMPACT_INTL_PHONE_RE = /(?<![\dA-Za-z])\+[1-9]\d{7,14}(?!\d)/;
const GROUPED_INTL_PHONE_RE = /(?<![\dA-Za-z])\+[1-9]\d{0,2}(?:(?:[ \t]+(?!(?:\d{4}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:19|20|21|22)\d{2}|(?:1[3-9]|2\d|3[01])[-/](?:0?[1-9]|1[0-2])[-/](?:19|20|21|22)\d{2}|\d{1,3}[ \t]*(?:[lcfgu]|bpm|mmhg|mg|mcg|ug|ml|kg|lb|cm|mm|units?|tabs?|tablets?|caps?|puffs?|drops?|doses?|meq|mmol|iu|cc|dl|hrs?|hours?|mins?|minutes?|secs?|seconds?|days?|wks?|weeks?|mos?|months?|yrs?|years?))\b|\d{1,3}[ \t]*[%°]|\d{1,3}\.\d{1,2}(?![.\d]))|[-.]+(?!(?:\d{4}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:19|20|21|22)\d{2}|(?:1[3-9]|2\d|3[01])[-/](?:0?[1-9]|1[0-2])[-/](?:19|20|21|22)\d{2})\b))(?:\(0\)\d{1,6}|\(?\d{1,8}\)?)(?!\d|\/\d)){2,6}(?!\d)/i;
const NON_US_PAREN_PHONE_RE = /(?<!\d)\(0\d{1,4}\)[-.\s]?\d{3,4}[-.\s]\d{3,4}(?!\d)/;
const LONG_INT_ID_RE = /^\d{6,}$/;
const DATE_NAME_COL_RE = /(?:^|[_-])(?:date|dt|dob|dod|time|datetime|day|ym|ymd)(?:$|[_-]|\d)/i;

function countTrimmedIntlPhoneDigits(match) {
  let end = match.length;
  let digits = 0;
  for (let i = 0; i < end; i += 1) {
    const ch = match.charCodeAt(i);
    if (ch >= 48 && ch <= 57) digits += 1;
  }
  let trimmedGroups = 0;
  while (digits > 15 && trimmedGroups < 6) {
    let pos = end;
    let groupDigits = 0;
    while (pos > 0) {
      const ch = match.charCodeAt(pos - 1);
      if (ch >= 48 && ch <= 57) {
        groupDigits += 1;
        pos -= 1;
      } else if (ch === 40 || ch === 41 || ch === 45 || ch === 46) {
        pos -= 1;
      } else {
        break;
      }
    }
    let sepStart = pos;
    while (sepStart > 0 && (match.charCodeAt(sepStart - 1) === 32 || match.charCodeAt(sepStart - 1) === 9)) {
      sepStart -= 1;
    }
    if (sepStart === pos || sepStart === 0 || groupDigits === 0) break;
    end = sepStart;
    digits -= groupDigits;
    trimmedGroups += 1;
  }
  const prefix = match.slice(0, end);
  return { digits, hasDot: prefix.includes('.'), hasMultiDigitGroup: /\d{2}/.test(prefix) };
}

function isPhoneValue(trimmed) {
  if (PHONE_VALUE_RE.test(trimmed)) return true;
  if (trimmed.includes('+')) {
    if (COMPACT_INTL_PHONE_RE.test(trimmed)) return true;
    const gm = trimmed.match(GROUPED_INTL_PHONE_RE);
    if (gm) {
      const { digits, hasDot, hasMultiDigitGroup } = countTrimmedIntlPhoneDigits(gm[0]);
      const minDigits = hasDot ? 8 : 7;
      if (digits >= minDigits && digits <= 15 && hasMultiDigitGroup) return true;
    }
  }
  if (trimmed.includes('(0')) {
    const pm = trimmed.match(NON_US_PAREN_PHONE_RE);
    if (pm) {
      const digits = pm[0].replace(/\D/g, '').length;
      if (digits >= 8 && digits <= 13) return true;
    }
  }
  return false;
}

// Identifier and direct person-name columns whose raw values should never be echoed in top-value frequency lists.
// Preserves unanchored matches for concatenated and numbered forms (e.g. address1, homephone, mrn2, patient_name_1).
const IDENTIFIER_COL_RE = /(?:^id$|[_-]id(?:[_-]?\d+)?$|^(?:patient|person|subject|member|encounter|visit|provider|clinician|physician|doctor|subscriber|owner|guardian|beneficiary|enrollee|client|user|account|acct|record|chart|case|claim|policy|mrn|pat|hadm|icustay|stay|epi|mpi|empi|fin|csn|har)(?:[_-]?(?:id|nbr|num|number|no|key|code|uuid|guid))?(?:[_-]?\d+)?$|(?:^|[_-])(?:patient|person|subject|member|encounter|visit|provider|clinician|physician|doctor|subscriber|owner|guardian|beneficiary|enrollee|client|user|account|acct|record|chart|case|claim|policy|mrn|pat)[_-]?code(?:[_-]?\d+)?$|[_-](?:nbr|uuid|guid)(?:[_-]?\d+)?$|person_source_value|provider_source_value|mrn|ssn|social_?security|e_?mail|phone|telephone|mobile|address|street|patient_?name|first_?name|last_?name|full_?name|middle_?name|given_?name|family_?name|maiden_?name|sur_?name|(?:^|[_-])(?:cell|fax|drivers?|passport|license|national_?id|tax_?id|ip_?address|dob|birth_?date|birthdate|birth_?datetime)(?:$|[_-]|\d)|(?:^|[_-])(?:person|subject|member|owner|subscriber|guardian|contact|spouse|parent|mother|father|provider|physician|doctor|clinician|nurse|attending)[_-]?name(?:$|[_-]|\d)|^(?:first|last|middle|maiden|fname|lname|mname)(?:[_-]?\d+)?$)/i;

// Standard OMOP vocabulary enumeration columns (e.g. SNOMED, Condition) that retain frequencies on vocabulary tables
const VOCAB_METADATA_ID_COLS = new Set([
  'domain_id',
  'vocabulary_id',
  'concept_class_id',
  'relationship_id',
]);

// Standard OHDSI vocabulary/metadata tables exempt from entity FK destination censoring
const OMOP_VOCAB_TABLES = new Set([
  'concept',
  'concept_ancestor',
  'concept_relationship',
  'concept_synonym',
  'concept_class',
  'domain',
  'relationship',
  'vocabulary',
  'drug_strength',
  'cdm_source',
  'metadata',
]);

// Reference vocabulary / organizational tables where bare `name` is non-person metadata
const NON_PHI_BARE_NAME_TABLES = new Set([
  ...OMOP_VOCAB_TABLES,
  'care_site',
  'organizations',
  'payers',
]);

// Numeric measure/quantity column names excluded from high-cardinality integer-ID heuristics
const NUMERIC_MEASURE_COL_RE = /(?:^|[_-])(?:cost|charge|amount|price|revenue|salary|income|payment|paid|total|count|cnt|sum|qty|quantity|dose|value|result|score|rate|ratio|days|duration|time|age|weight|height|bmi|bp|hr|rr|temp|glucose|hba1c|a1c|year|month|day|pct|percent|lat|lon|latitude|longitude)(?:$|[_-]|\d)/i;

// Dictionary, vocabulary, lookup and clinical-code columns/tables must not become FK identifier pools
// or be censored through foreign-key propagation (unless their values match a UUID or PHI pattern).
const REFERENCE_CODE_TABLE_RE = /(?:^|[_-])(?:concept|vocab|vocabulary|domain|relationship|code|dict|dictionary|lookup|ref|reference|terminology|mapping|catalog|catalogue|snomed|loinc|icd|rxnorm|ndc|atc|cpt|hcpcs|drug_strength|metadata|cdm_source)(?:$|[_-])/i;
const CLINICAL_CODE_PREFIX_RE = /^(?:icd|snomed|loinc|ndc|atc|rxnorm|cpt|hcpcs|drg)/i;
const CLINICAL_CODE_SUFFIX_RE = /(?:^|[_-])code$/i;
const ENTITY_CODE_COL_RE = /(?:^|[_-])(?:patient|person|subject|member|encounter|visit|provider|clinician|physician|doctor|subscriber|owner|guardian|beneficiary|enrollee|client|user|account|acct|record|chart|case|claim|policy|mrn|pat)[_-]?code(?:[_-]?\d+)?$/i;
const ENTITY_KEY_NAME_RE = /(?:^id$|[_-]id(?:[_-]?\d+)?$|patient|person|subject|member|encounter|visit|provider|clinician|physician|doctor|subscriber|owner|guardian|beneficiary|enrollee|client|user|account|acct|record|chart|case|claim|policy|mrn|pat|hadm|icustay|stay|epi|mpi|empi|fin|csn|har|nbr|uuid|guid)/i;
const EXPLICIT_PERSON_ID_COL_RE = /(?:patient|person|subject|member|encounter|visit|provider|clinician|physician|doctor|subscriber|owner|guardian|beneficiary|enrollee|client|user|account|acct|record|chart|case|claim|policy|mrn|pat|hadm|icustay|stay|epi|mpi|empi|fin|csn|har)/i;
const ENTITY_TABLE_RE = /(?:^|[_-])(?:id|crosswalk|linkage|patient|person|subject|member|encounter|visit|admit|admission|stay|icu|provider|clinician|account|claim|payer_transition|beneficiary|enrollee|user|client)(?:$|[_-]|\d)|(?:patient|person|subject|member|encounter|visit|admit|admission|stay|icu|provider|clinician|account|claim|beneficiary|enrollee)/i;

function isClinicalCodeColumn(colName) {
  const lower = String(colName).toLowerCase();
  if (lower === 'person_source_value' || lower === 'provider_source_value') return false;
  if (ENTITY_CODE_COL_RE.test(lower)) return false;
  return CLINICAL_CODE_SUFFIX_RE.test(lower)
    || CLINICAL_CODE_PREFIX_RE.test(lower)
    || lower.endsWith('_source_value');
}

const PLACEHOLDER_VALUES = new Set([
  'unknown', 'missing', 'other', 'none', 'null', 'pending', 'unspecified',
  'default', 'empty', 'blank', 'unassigned', 'invalid', 'error', 'false', 'true',
]);

function isStrongIdentifierValue(trimmed, colType, dateFormat = '') {
  if (colType === 'string') {
    if (UUID_RE.test(trimmed)) return true;
    if (trimmed.length < 5 || /^\d{1,4}$/.test(trimmed)) return false;
    return !PLACEHOLDER_VALUES.has(trimmed.toLowerCase());
  }
  if (colType === 'integer' || (colType === 'date' && dateFormat === 'YYYYMMDD')) {
    return /^\d{5,}$/.test(trimmed);
  }
  return false;
}

function isNumericKeyLikeCol(col) {
  return col.type === 'integer'
    || (col.type === 'date' && col.dateFormat === 'YYYYMMDD' && !DATE_NAME_COL_RE.test(col.colName));
}

function isRawPhiValue(trimmed, isRefTable) {
  if (!isRefTable && UUID_RE.test(trimmed)) return true;
  if (SSN_VALUE_RE.test(trimmed)) return true;
  if (trimmed.includes('@') && EMAIL_VALUE_RE.test(trimmed)) return true;
  if (isPhoneValue(trimmed)) return true;
  return false;
}

const KEY_CANDIDATE_COL_RE = /(?:^id$|[_-]id$|key|code|mrn|nbr|num|uuid|guid|patient|person|subject|encounter|visit|member|account)/i;

const OMOP_TABLE_HINTS = [
  { pattern: /(?:patient|person|demo|subject)/i, target: 'person' },
  { pattern: /(?:obs.*period|enroll|eligib|member)/i, target: 'observation_period' },
  { pattern: /(?:icustay|icu_stay|visit_detail|ward_stay)/i, target: 'visit_detail' },
  { pattern: /(?:visit|encounter|admit|admission|admiss|inpatient|outpatient)/i, target: 'visit_occurrence' },
  { pattern: /(?:cond|diag|icd|problem|disease)/i, target: 'condition_occurrence' },
  { pattern: /(?:drug|med|rx|prescrip|dispens|pharm)/i, target: 'drug_exposure' },
  { pattern: /(?:proc|cpt|surg|oper)/i, target: 'procedure_occurrence' },
  { pattern: /(?:meas|lab|vital|loinc|result|test)/i, target: 'measurement' },
  { pattern: /(?:observ|survey|social|allerg|immun)/i, target: 'observation' },
  { pattern: /(?:death|mortal|deceas)/i, target: 'death' },
  { pattern: /(?:device|implant)/i, target: 'device_exposure' },
  { pattern: /(?:note|clinical_text|report)/i, target: 'note' },
  { pattern: /(?:provider|clinician|physician|doctor)/i, target: 'provider' },
  { pattern: /(?:care_site|hospital|clinic|facility|org)/i, target: 'care_site' },
  { pattern: /(?:location|address|zip)/i, target: 'location' },
];

const OMOP_COLUMN_HINTS = [
  { pattern: /^(?:person_id|patient_id|subject_id|patid|mrn|patient|id)$/i, target: 'person_id' },
  { pattern: /(?:gender|sex)/i, target: 'gender_concept_id / gender_source_value' },
  { pattern: /(?:year_of_birth|birth_year|yob|dob|birth.?date)/i, target: 'year_of_birth / birth_datetime' },
  { pattern: /(?:race)/i, target: 'race_concept_id / race_source_value' },
  { pattern: /(?:ethnic)/i, target: 'ethnicity_concept_id / ethnicity_source_value' },
  { pattern: /(?:death.?date|dod|date_of_death)/i, target: 'death_date' },
  { pattern: /(?:start.?date|onset|admit.?date|visit.?date|service.?date)/i, target: '*_start_date' },
  { pattern: /(?:end.?date|stop.?date|discharge.?date)/i, target: '*_end_date' },
  { pattern: /(?:code|icd|snomed|rxnorm|ndc|loinc|cpt|concept_id)/i, target: '*_concept_id / *_source_value' },
  { pattern: /(?:days_supply|supply)/i, target: 'days_supply' },
  { pattern: /(?:quantity|qty|dose)/i, target: 'quantity' },
  { pattern: /(?:value|result|reading|numeric)/i, target: 'value_as_number / value_as_string' },
  { pattern: /(?:unit)/i, target: 'unit_source_value' },
  { pattern: /(?:visit|encounter)/i, target: 'visit_occurrence_id' },
  { pattern: /(?:zip|postal|state|city|county)/i, target: 'location.*' },
];

function inferColumnType(values) {
  let nInt = 0;
  let nFloat = 0;
  let nBool = 0;
  let nIsoDate = 0;
  let nCompactDate = 0;
  let nSlashDate = 0;
  let slashFirstGt12 = false;
  let slashSecondGt12 = false;
  let nDateTime = 0;
  let total = 0;

  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const s = String(v).trim();
    if (!s) continue;
    total += 1;
    if (ISO_DATETIME_RE.test(s)) {
      nDateTime += 1;
    } else if (ISO_DATE_RE.test(s)) {
      nIsoDate += 1;
    } else if (SLASH_DATE_RE.test(s)) {
      const m = s.match(SLASH_DATE_RE);
      const p1 = Number(m[1]);
      const p2 = Number(m[2]);
      if (p1 >= 1 && p2 >= 1 && p1 <= 31 && p2 <= 31 && !(p1 > 12 && p2 > 12)) {
        nSlashDate += 1;
        if (p1 > 12) slashFirstGt12 = true;
        if (p2 > 12) slashSecondGt12 = true;
      }
    } else if (COMPACT_DATE_RE.test(s)) {
      const yr = Number(s.slice(0, 4));
      const mo = Number(s.slice(4, 6));
      const dy = Number(s.slice(6, 8));
      if (yr >= 1850 && yr <= 2100 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
        nCompactDate += 1;
      } else {
        nInt += 1;
      }
    } else if (INT_RE.test(s)) {
      nInt += 1;
      if (s === '0' || s === '1') nBool += 1;
    } else if (FLOAT_RE.test(s)) {
      nFloat += 1;
    } else if (BOOL_RE.test(s)) {
      nBool += 1;
    }
  }
  if (!total) return { type: 'empty', dateFormat: '' };
  if (nDateTime / total >= 0.9) return { type: 'datetime', dateFormat: 'ISO-8601' };
  if (nIsoDate / total >= 0.9) return { type: 'date', dateFormat: 'YYYY-MM-DD' };
  if (nSlashDate / total >= 0.9) {
    const fmt = slashFirstGt12 && !slashSecondGt12
      ? 'DD/MM/YYYY'
      : (slashSecondGt12 && !slashFirstGt12 ? 'MM/DD/YYYY' : 'MM/DD or DD/MM/YYYY');
    return { type: 'date', dateFormat: fmt };
  }
  if (nCompactDate / total >= 0.9) return { type: 'date', dateFormat: 'YYYYMMDD' };
  if ((nIsoDate + nDateTime) / total >= 0.9) return { type: 'date/datetime', dateFormat: 'ISO-8601' };
  if (nBool / total >= 0.95 && nInt < total) return { type: 'boolean', dateFormat: '' };
  if (nInt / total >= 0.98) return { type: 'integer', dateFormat: '' };
  if ((nInt + nFloat) / total >= 0.98) return { type: 'float', dateFormat: '' };
  return { type: 'string', dateFormat: '' };
}

function suggestOmopTable(tableName) {
  if (OMOP_TABLES[tableName]) return tableName;
  for (const h of OMOP_TABLE_HINTS) {
    if (h.pattern.test(tableName)) return h.target;
  }
  return 'unmapped';
}

function suggestOmopColumn(colName, targetTable) {
  const spec = OMOP_TABLES[targetTable];
  if (spec && (spec.required?.includes(colName) || spec.recommended?.includes(colName))) {
    return `${targetTable}.${colName}`;
  }
  for (const h of OMOP_COLUMN_HINTS) {
    if (h.pattern.test(colName)) return h.target;
  }
  return '';
}

function sqlIdent(name) {
  return `"${String(name).replace(/[\r\n\0]/g, ' ').replaceAll('"', '""')}"`;
}

function sqlStringLiteral(value) {
  return `'${String(value).replace(/[\r\n\0]/g, '').replaceAll("'", "''")}'`;
}

function sqlCommentSafe(value) {
  return String(value).replace(/[\r\n\0]/g, ' ');
}

function isNonTrivialKeyPool(col) {
  if (col.freq.size < 1) return false;
  if (col.type === 'string') {
    let strongCount = 0;
    let nonPlaceholderCount = 0;
    for (const key of col.freq.keys()) {
      const trimmed = key.trim();
      if (PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) continue;
      nonPlaceholderCount += 1;
      if (isStrongIdentifierValue(trimmed, 'string')) strongCount += 1;
    }
    if (nonPlaceholderCount === 0) return false;
    if (nonPlaceholderCount === 1) {
      return (col.censorReason === 'identifier-name' || col.censorReason === 'uuid') && strongCount === 1;
    }
    return strongCount / nonPlaceholderCount >= 0.8;
  }
  if (col.type === 'integer' || (col.type === 'date' && col.dateFormat === 'YYYYMMDD' && col.censorReason === 'identifier-name')) {
    if (col.freq.size === 1) {
      if (col.censorReason !== 'identifier-name') return false;
      const [onlyKey] = col.freq.keys();
      return isStrongIdentifierValue(onlyKey.trim(), col.type, col.dateFormat);
    }
    if (col.freq.size < 5 && col.censorReason !== 'identifier-name') return false;
    let largeCount = 0;
    for (const key of col.freq.keys()) {
      if (isStrongIdentifierValue(key.trim(), col.type, col.dateFormat)) largeCount += 1;
    }
    return largeCount / col.freq.size >= 0.8;
  }
  return false;
}

/**
 * WhiteRabbit-style local schema & value-frequency profiler for raw clinical or OMOP extracts.
 * Censors rare values below minCellCount and omits raw values for identifier and direct-PHI columns.
 */
export function scanSourceSchema(bundle, params = {}) {
  const { tables, tableNames } = bundle;
  if (!tableNames.length) {
    throw new Error('Load at least one CSV, TSV, Parquet or ZIP table to scan.');
  }
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const maxValuesPerColumn = Math.max(1, Math.min(50, Number(params.maxValuesPerColumn ?? 10)));
  const maxSampleRows = Math.max(100, Number(params.maxSampleRows ?? 50000));

  const headers = [
    'table_name',
    'column_name',
    'inferred_type',
    'date_format',
    'rows_total',
    'rows_scanned',
    'non_null_scanned',
    'missing_pct',
    'distinct_values',
    'key_candidate',
    'suggested_omop',
    'top_values_censored',
  ];

  const rows = [];
  const tableSummaries = [];
  const mappingTables = [];
  const censoredColumns = [];
  const sqlBlocks = [
    '-- Starter DuckDB ETL Skeleton generated by Source Schema Scanner',
    '-- Review inferred column types, date formats, and OMOP concept lookups before running.',
  ];
  let totalColumns = 0;
  let dateColumns = 0;
  let keyCandidates = 0;
  let mappedTablesCount = 0;

  // Pass 1: profile every column and detect name-, key-, UUID-, PHI-pattern-, and high-cardinality-ID columns
  const profiledTables = [];
  for (const tableName of tableNames) {
    const tbl = tables[tableName];
    const rowCount = tbl.rows.length;
    const sampleLen = Math.min(rowCount, maxSampleRows);
    const targetTable = suggestOmopTable(tableName);
    if (targetTable !== 'unmapped') mappedTablesCount += 1;
    const lowerTable = tableName.toLowerCase();
    const cols = [];

    for (let c = 0; c < tbl.columns.length; c += 1) {
      totalColumns += 1;
      const colName = tbl.columns[c];
      const freq = new Map();
      const sampleVals = [];
      let nonNull = 0;
      let uuidCount = 0;
      let hasSsnOrEmail = false;
      let phoneCount = 0;
      let longIntCount = 0;

      for (let r = 0; r < sampleLen; r += 1) {
        const val = tbl.rows[r][c];
        if (val === null || val === undefined || val === '') continue;
        nonNull += 1;
        const s = String(val);
        const trimmed = s.trim();
        sampleVals.push(s);
        freq.set(s, (freq.get(s) ?? 0) + 1);
        if (UUID_RE.test(trimmed)) uuidCount += 1;
        if (!hasSsnOrEmail && (SSN_VALUE_RE.test(trimmed) || (trimmed.includes('@') && EMAIL_VALUE_RE.test(trimmed)))) {
          hasSsnOrEmail = true;
        }
        if (isPhoneValue(trimmed)) phoneCount += 1;
        if (LONG_INT_ID_RE.test(trimmed)) longIntCount += 1;
      }

      const missing = sampleLen - nonNull;
      const { type, dateFormat } = inferColumnType(sampleVals);
      if (dateFormat) dateColumns += 1;
      const distinct = freq.size;
      const isUuidCol = nonNull > 0 && uuidCount / nonNull >= 0.8;
      const isKey = nonNull > 0
        && missing === 0
        && distinct === nonNull
        && (type === 'integer' || type === 'string')
        && (KEY_CANDIDATE_COL_RE.test(colName) || (nonNull >= 5 && isUuidCol));
      if (isKey) keyCandidates += 1;

      const lowerCol = colName.toLowerCase();
      const isBarePersonName = lowerCol === 'name' && !NON_PHI_BARE_NAME_TABLES.has(lowerTable);
      const isRefTable = REFERENCE_CODE_TABLE_RE.test(lowerTable) && !ENTITY_TABLE_RE.test(lowerTable);
      const isVocabMetadataId = isRefTable && VOCAB_METADATA_ID_COLS.has(lowerCol);
      const isCodeCol = isClinicalCodeColumn(colName);
      let censorReason = null;
      if ((IDENTIFIER_COL_RE.test(colName) && !isVocabMetadataId) || isBarePersonName) {
        censorReason = 'identifier-name';
      } else if (isUuidCol && !isRefTable) {
        censorReason = 'uuid';
      } else if (hasSsnOrEmail) {
        censorReason = 'phi-pattern';
      } else if (type === 'string' && nonNull >= 5 && phoneCount / nonNull >= 0.5) {
        censorReason = 'phone-pattern';
      } else if (
        !isRefTable
        && !isCodeCol
        && type === 'integer'
        && !NUMERIC_MEASURE_COL_RE.test(colName)
        && nonNull >= 20
        && distinct >= 20
        && distinct / nonNull >= 0.4
        && longIntCount / nonNull >= 0.8
      ) {
        censorReason = 'high-cardinality-id';
      } else if (isKey && !isRefTable && !isCodeCol) {
        censorReason = 'key-candidate';
      }

      cols.push({
        tableName,
        colName,
        freq,
        nonNull,
        missing,
        type,
        dateFormat,
        distinct,
        isKey,
        isRefTable,
        isCodeCol,
        censorReason,
      });
    }

    profiledTables.push({ tableName, tbl, rowCount, sampleLen, targetTable, cols });
  }

  // Pass 2: propagate censoring to foreign-key columns referencing a person/encounter/record identifier pool
  const censoredKeyPools = [];
  const censoredIdValues = new Set();
  for (const pt of profiledTables) {
    for (const col of pt.cols) {
      if (col.isCodeCol) continue;
      const isExplicitPersonId = col.censorReason === 'identifier-name' && EXPLICIT_PERSON_ID_COL_RE.test(col.colName);
      if (col.isRefTable && !isExplicitPersonId) continue;
      const isEntityPool = col.censorReason === 'identifier-name'
        || col.censorReason === 'uuid'
        || (
          (col.censorReason === 'high-cardinality-id' || col.censorReason === 'key-candidate')
          && (ENTITY_KEY_NAME_RE.test(col.colName) || ENTITY_TABLE_RE.test(col.tableName))
        );
      if (isEntityPool) {
        // Collect individually strong identifiers independently of pool-level qualification
        for (const key of col.freq.keys()) {
          const trimmedKey = key.trim();
          if (isStrongIdentifierValue(trimmedKey, col.type, col.dateFormat)) {
            censoredIdValues.add(trimmedKey);
          }
        }
        if (isNonTrivialKeyPool(col)) {
          censoredKeyPools.push(col);
        }
      }
    }
  }
  if (censoredKeyPools.length) {
    for (const pt of profiledTables) {
      const isOmopVocab = OMOP_VOCAB_TABLES.has(pt.tableName.toLowerCase());
      for (const col of pt.cols) {
        if (col.censorReason || col.isCodeCol || isOmopVocab) continue;
        const colNumericLike = isNumericKeyLikeCol(col);
        if (col.nonNull === 0 || (col.type !== 'string' && !colNumericLike)) continue;
        if (colNumericLike && NUMERIC_MEASURE_COL_RE.test(col.colName)) continue;
        if (col.distinct < 1) continue;
        for (const pool of censoredKeyPools) {
          const poolNumericLike = isNumericKeyLikeCol(pool);
          const compatibleType = pool.type === col.type || (poolNumericLike && colNumericLike);
          if (!compatibleType) continue;
          if (col.distinct === 1) {
            const [onlyKey] = col.freq.keys();
            if (pool.freq.has(onlyKey) && isStrongIdentifierValue(onlyKey.trim(), col.type, col.dateFormat)) {
              col.censorReason = `foreign-key (${pool.tableName}.${pool.colName})`;
              break;
            }
            continue;
          }
          let matchedDistinct = 0;
          for (const key of col.freq.keys()) {
            if (pool.freq.has(key)) matchedDistinct += 1;
          }
          if (matchedDistinct / col.distinct >= 0.8) {
            col.censorReason = `foreign-key (${pool.tableName}.${pool.colName})`;
            break;
          }
        }
      }
    }
  }

  // Pass 3: emit shareable rows, mapping spec, starter SQL and explicit censored-column summary
  for (const { tableName, tbl, rowCount, sampleLen, targetTable, cols } of profiledTables) {
    const isOmopVocab = OMOP_VOCAB_TABLES.has(tableName.toLowerCase());
    const colSpecs = [];
    for (const col of cols) {
      const { colName, freq, nonNull, missing, type, dateFormat, distinct, isKey, isRefTable, isCodeCol, censorReason } = col;
      const isIdentifierColumn = Boolean(censorReason);
      const safeTop = [];
      if (isIdentifierColumn) {
        safeTop.push('[identifier values omitted]');
        censoredColumns.push({ table: tableName, column: colName, reason: censorReason });
      } else {
        const sortedFreq = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        let censoredCount = 0;
        let phiOmitted = false;
        for (const [val, cnt] of sortedFreq) {
          const trimmedVal = val.trim();
          if (
            isRawPhiValue(trimmedVal, isRefTable)
            || (!isOmopVocab && !isCodeCol && censoredIdValues.has(trimmedVal))
          ) {
            phiOmitted = true;
            continue;
          }
          if (isSuppressedCount(cnt, minCellCount)) {
            censoredCount += 1;
            continue;
          }
          if (safeTop.length < maxValuesPerColumn) {
            const safeVal = val.length > 36 ? `${val.slice(0, 35)}…` : val;
            safeTop.push(`${safeVal} (${cnt})`);
          }
        }
        if (phiOmitted && safeTop.length < maxValuesPerColumn) {
          safeTop.push('[PHI/UUID values omitted]');
        }
        if (!safeTop.length && distinct > 0) {
          safeTop.push(phiOmitted ? '[PHI/UUID values omitted]' : (minCellCount > 0 ? `[all ${distinct} distinct values <${minCellCount}]` : '—'));
        } else if (censoredCount > 0 && safeTop.length < maxValuesPerColumn) {
          safeTop.push(`+${censoredCount} rare (<${minCellCount})`);
        }
      }

      const suggested = suggestOmopColumn(colName, targetTable);
      rows.push([
        tableName,
        colName,
        type,
        dateFormat || '—',
        suppressSmallCell(rowCount, minCellCount),
        suppressSmallCell(sampleLen, minCellCount),
        suppressSmallCell(nonNull, minCellCount),
        sampleLen ? formatSuppressedPercent(missing, sampleLen, minCellCount, 1) : '—',
        suppressSmallCell(distinct, minCellCount),
        isKey ? 'Yes' : 'No',
        suggested || (targetTable !== 'unmapped' ? `${targetTable}.*` : '—'),
        safeTop.join('; '),
      ]);

      colSpecs.push({
        sourceColumn: colName,
        inferredType: type,
        dateFormat: dateFormat || null,
        distinctCount: suppressSmallCell(distinct, minCellCount),
        missingPct: sampleLen ? formatSuppressedPercent(missing, sampleLen, minCellCount, 1) : null,
        keyCandidate: isKey,
        identifierCensored: isIdentifierColumn,
        suggestedOmop: suggested || null,
      });
    }

    tableSummaries.push([
      tableName,
      suppressSmallCell(rowCount, minCellCount),
      tbl.columns.length,
      targetTable,
      tbl.format,
    ]);

    mappingTables.push({
      sourceTable: tableName,
      suggestedOmopTable: targetTable,
      rowCount: suppressSmallCell(rowCount, minCellCount),
      columns: colSpecs,
    });

    if (targetTable !== 'unmapped') {
      const mappedCols = colSpecs.filter(cs => cs.suggestedOmop).slice(0, 12);
      const selectLines = mappedCols.length
        ? mappedCols.map((cs, idx) => {
            const comma = idx < mappedCols.length - 1 ? ',' : '';
            return `  ${sqlIdent(cs.sourceColumn)}${comma} -- -> ${sqlCommentSafe(cs.suggestedOmop)}`;
          })
        : ['  *'];
      const safeViewName = `stg_${tableName.replace(/[^a-z0-9_]/gi, '_')}`;
      sqlBlocks.push(
        '',
        `-- Source: ${sqlCommentSafe(tableName)} -> Suggested OMOP target: ${sqlCommentSafe(targetTable)}`,
        `CREATE OR REPLACE VIEW ${sqlIdent(safeViewName)} AS`,
        'SELECT',
        selectLines.join('\n'),
        `FROM read_csv_auto(${sqlStringLiteral(`${tableName}.csv`)});`,
      );
    }
  }

  const chartItems = tableNames
    .map(name => ({ label: name, value: tables[name].columns.length }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 14);

  const censoredColLabels = censoredColumns.map(c => `${c.table}.${c.column}`);
  const censoredPreview = censoredColLabels.length > 12
    ? `${censoredColLabels.slice(0, 12).join(', ')} (+${censoredColLabels.length - 12} more; full list in mapping JSON)`
    : censoredColLabels.join(', ');
  const censorSummary = censoredColumns.length
    ? ` Censored ${censoredColumns.length} identifier column(s) (${censoredPreview}); review remaining columns before sharing.`
    : ' No identifier columns matched censoring heuristics; review all columns before sharing.';

  const mappingSpecJson = {
    schema: 'omop-source-scan-v1',
    minCellCount,
    scannedTables: tableNames.length,
    scannedColumns: totalColumns,
    censoredColumns,
    tables: mappingTables,
  };

  return {
    headers,
    rows: rows.slice(0, 500),
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    mappingSpecJson,
    sql: `${sqlBlocks.join('\n')}\n`,
    stats: {
      'Tables Scanned': tableNames.length,
      'Columns Profiled': totalColumns,
      'Date Columns': dateColumns,
      'Key Candidates': keyCandidates,
      'OMOP Table Matches': `${mappedTablesCount} / ${tableNames.length}`,
      'Min Cell Freq': minCellCount > 0 ? `>= ${minCellCount}` : 'None',
    },
    details: {
      tablesScanned: tableNames.length,
      columnsProfiled: totalColumns,
      dateColumns,
      keyCandidates,
      mappedTablesCount,
      minCellCount,
      censoredColumns,
      table: {
        headers: ['Source Table', 'Rows', 'Columns', 'Suggested OMOP Table', 'Format'],
        rows: tableSummaries,
        count: tableSummaries.length,
      },
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Columns profiled per source table',
          xLabel: 'Columns',
          items: chartItems,
        }
      : null,
    note: `Profiled ${totalColumns} columns across ${tableNames.length} table(s).${minCellCount > 0 ? ` Value frequencies <${minCellCount} are suppressed.` : ''}${censorSummary} Download scan CSV, mapping JSON or starter DuckDB ETL SQL.`,
  };
}
