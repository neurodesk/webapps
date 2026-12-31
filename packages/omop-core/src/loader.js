import { unzipSync, gunzipSync } from 'fflate';
import { detectCdmVersion, isKnownOmopTable, normalizeTableName, OMOP_TABLES } from './schema.js';
import { normalizeId, parseIsoDate, toValidUtcDateMs } from './privacy.js';

const MAX_ZIP_ENTRIES = 512;
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ROWS_PER_TABLE = 500_000;
const DUCKDB_ESM_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/+esm';
const DUCKDB_WORKER_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-browser-eh.worker.js';
const DUCKDB_WASM_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-eh.wasm';

const ALWAYS_NULL_TOKENS = new Set(['', 'n/a', 'nan', 'null']);

const ID_COLUMN_PATTERN = /^(?:person_id|subject_id|cohort_definition_id|concept_id|concept_id_1|concept_id_2|ancestor_concept_id|descendant_concept_id|.*_concept_id)$/;

const TEXT_CODE_COLUMN_PATTERN = /^(?:.*_source_value|source_value|.*_code|code|loinc|.*_name|name|analyte|label|term|.*_description|description|.*_text|value_as_string|lexical_variant|unit|units|ucum|sig|stop_reason|route|lot_number|vocabulary_reference|vocabulary_version)$/;

const VOCAB_CODE_TABLES = new Set([
  'concept',
  'concept_synonym',
  'vocabulary',
  'source_to_concept_map',
]);

// Days 01-28 in months 01-12 are unconditionally valid in any 4-digit year.
const FAST_VALID_ISO_RE = /^[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|1\d|2[0-8])(?:$|[T\s])/;
const FAST_VALID_COMPACT_RE = /^[1-9]\d{3}(?:0[1-9]|1[0-2])(?:0[1-9]|1\d|2[0-8])$/;

const DELIMITER_CANDIDATES = ['\t', ',', ';', '|'];

const MONTH_MAP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:([T\s])(.+))?$/;
const ISO_SLASH_DATE_RE = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:([T\s])(.+))?$/;
const UNPADDED_ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:([T\s])(.+))?$/;
const DMY_NAMED_DATE_RE = /^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s](\d{4})(?:([T\s])(.+))?$/;
const MDY_NAMED_DATE_RE = /^([A-Za-z]{3,9})[-\s](\d{1,2}),?\s*(\d{4})(?:([T\s])(.+))?$/;

function normalizeParsedCell(raw, isIdCol, allowSodiumNa, allowUpperNa) {
  if (raw === null || raw === undefined) return null;
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  const len = trimmed.length;
  if (len === 0) return null;
  if (len <= 4) {
    const lower = trimmed.toLowerCase();
    if (ALWAYS_NULL_TOKENS.has(lower)) return null;
    if (lower === 'na') {
      if (allowSodiumNa && trimmed === 'Na') return trimmed;
      if (allowUpperNa) return trimmed;
      return null;
    }
  }
  return isIdCol ? normalizeId(trimmed) : trimmed;
}

export function normalizeCell(raw, isIdCol = false, { allowSodiumNa = false, allowUpperNa = false } = {}) {
  return normalizeParsedCell(raw, isIdCol, allowSodiumNa, allowUpperNa);
}

/**
 * Decode text bytes honouring UTF-8, UTF-16LE, and UTF-16BE BOMs as well as
 * BOM-less UTF-16 ASCII exports (e.g. Excel Unicode text).
 */
export function decodeTextBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.byteLength >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(buf.subarray(2));
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(buf.subarray(2));
    }
  }
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  if (buf.byteLength >= 4 && buf.byteLength % 2 === 0) {
    const sampleLen = Math.min(buf.byteLength, 256) & ~1;
    const pairs = sampleLen / 2;
    let evenNulls = 0;
    let oddNulls = 0;
    for (let i = 0; i < sampleLen; i += 2) {
      if (buf[i] === 0) evenNulls += 1;
      if (buf[i + 1] === 0) oddNulls += 1;
    }
    if (oddNulls / pairs >= 0.3 && evenNulls / pairs < 0.05) {
      return new TextDecoder('utf-16le').decode(buf);
    }
    if (evenNulls / pairs >= 0.3 && oddNulls / pairs < 0.05) {
      return new TextDecoder('utf-16be').decode(buf);
    }
  }
  return new TextDecoder('utf-8').decode(buf);
}

function countDelimiterUnquoted(line, sep) {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      count += 1;
    }
  }
  return count;
}

function countDelimiterRaw(line, sep) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === sep) count += 1;
  }
  return count;
}

/**
 * Sniff whether a delimited file is tab-, comma-, semicolon-, or pipe-separated.
 * OHDSI Athena CONCEPT.csv files use tab delimiters with literal unescaped double quotes,
 * whereas quoted TSVs (e.g. pandas sep='\t') keep RFC-4180 quote parsing.
 */
export function sniffDelimiter(text, fallback = ',') {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/, 25).filter(l => l.length > 0);
  const firstLine = lines[0] ?? '';
  const dataLines = lines.slice(1);
  const priority = [fallback, ...DELIMITER_CANDIDATES.filter(d => d !== fallback)];

  const scored = [];
  for (const sep of DELIMITER_CANDIDATES) {
    const headerCount = sep === '\t'
      ? Math.max(countDelimiterUnquoted(firstLine, sep), countDelimiterRaw(firstLine, sep))
      : countDelimiterUnquoted(firstLine, sep);
    if (headerCount <= 0) continue;

    let exactMatches = 0;
    let positiveMatches = 0;
    for (const line of dataLines) {
      const cnt = sep === '\t'
        ? countDelimiterRaw(line, sep)
        : countDelimiterUnquoted(line, sep);
      if (cnt === headerCount) exactMatches += 1;
      if (cnt > 0) positiveMatches += 1;
    }
    const exactRatio = dataLines.length ? exactMatches / dataLines.length : 1;
    const positiveRatio = dataLines.length ? positiveMatches / dataLines.length : 1;
    scored.push({
      sep,
      headerCount,
      exactRatio,
      positiveRatio,
      prio: priority.indexOf(sep),
    });
  }

  let delimiter = fallback;
  if (scored.length) {
    scored.sort((a, b) => (
      (b.exactRatio - a.exactRatio)
      || (b.positiveRatio - a.positiveRatio)
      || (b.headerCount - a.headerCount)
      || (a.prio - b.prio)
    ));
    delimiter = scored[0].sep;
  }

  if (delimiter !== '\t') return { delimiter, quoteNone: false };

  let hasBalancedQuotedField = false;
  let hasUnbalancedQuote = false;
  for (const line of lines) {
    for (const cell of line.split('\t')) {
      if (!cell.includes('"')) continue;
      if (cell.length >= 2 && cell.startsWith('"') && cell.endsWith('"')) {
        hasBalancedQuotedField = true;
      } else {
        hasUnbalancedQuote = true;
      }
    }
  }
  return { delimiter: '\t', quoteNone: hasUnbalancedQuote || !hasBalancedQuotedField };
}

/**
 * Fast delimited text parser supporting RFC-4180 CSV and OHDSI Athena unquoted tab-delimited files.
 * Normalizes column headers to lowercase, converts NA/NULL to null, and normalizes integer ID columns.
 */
export function parseDelimited(text, delimiter = null, { quoteNone = null, preserveUpperNa = false } = {}) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const sniffed = delimiter ? { delimiter, quoteNone: quoteNone ?? false } : sniffDelimiter(clean);
  const sep = sniffed.delimiter;
  const noQuotes = quoteNone !== null ? quoteNone : sniffed.quoteNone;

  const rows = [];
  let quotedNaByRow = null;
  const markQuotedNa = (rowIdx, colIdx, rawField) => {
    const t = rawField.trim();
    if (t.length === 2 && (t === 'NA' || t === 'na' || t === 'nA')) {
      if (!quotedNaByRow) quotedNaByRow = new Map();
      let cols = quotedNaByRow.get(rowIdx);
      if (!cols) {
        cols = new Set();
        quotedNaByRow.set(rowIdx, cols);
      }
      cols.add(colIdx);
    }
  };

  if (noQuotes) {
    const lines = clean.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      rows.push(line.split(sep));
    }
  } else {
    let row = [];
    let field = '';
    let inQuotes = false;
    let wasQuoted = false;
    const len = clean.length;
    for (let i = 0; i < len; i += 1) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
        continue;
      }
      if (ch === '"' && field.length === 0) {
        inQuotes = true;
        wasQuoted = true;
      } else if (ch === sep) {
        if (wasQuoted) markQuotedNa(rows.length, row.length, field);
        row.push(field);
        field = '';
        wasQuoted = false;
      } else if (ch === '\r') {
        if (clean[i + 1] === '\n') i += 1;
        if (wasQuoted) markQuotedNa(rows.length, row.length, field);
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        wasQuoted = false;
      } else if (ch === '\n') {
        if (wasQuoted) markQuotedNa(rows.length, row.length, field);
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        wasQuoted = false;
      } else {
        field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) {
      if (wasQuoted) markQuotedNa(rows.length, row.length, field);
      row.push(field);
      rows.push(row);
    }
  }

  if (!rows.length) return { columns: [], rows: [] };
  const headers = rows[0].map(col => col.trim().toLowerCase());
  const idFlags = headers.map(col => ID_COLUMN_PATTERN.test(col));
  const textCodeFlags = headers.map(col => TEXT_CODE_COLUMN_PATTERN.test(col));
  const data = [];
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.length === 1 && !r[0].trim()) continue;
    if (data.length >= MAX_ROWS_PER_TABLE) {
      throw new Error(`Table exceeds ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')} rows (browser limit). Pre-filter or export a study subset.`);
    }
    const qCols = quotedNaByRow?.get(i);
    const normalized = new Array(headers.length);
    for (let c = 0; c < headers.length; c += 1) {
      const isTextCode = textCodeFlags[c];
      const allowUpperNa = isTextCode && (preserveUpperNa || Boolean(qCols?.has(c)));
      normalized[c] = normalizeParsedCell(r[c], idFlags[c], isTextCode, allowUpperNa);
    }
    data.push(normalized);
  }
  return { columns: headers, rows: data };
}

function isIgnoredArchivePath(entryPath) {
  const parts = entryPath.replaceAll('\\', '/').split('/');
  if (parts.some(part => part === '__MACOSX' || part === '..' || part.startsWith('._'))) return true;
  if (entryPath.endsWith('/')) return true;
  return false;
}

function fileExtension(name) {
  const lower = String(name ?? '').toLowerCase();
  if (lower.endsWith('.csv.gz')) return 'csv.gz';
  if (lower.endsWith('.tsv.gz')) return 'tsv.gz';
  if (lower.endsWith('.ndjson.gz')) return 'ndjson.gz';
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot + 1) : '';
}

function normalizeAllowedTables(allowedTables) {
  if (allowedTables === null || allowedTables === undefined) return null;
  if (allowedTables instanceof Set) return allowedTables.size ? allowedTables : null;
  if (typeof allowedTables === 'string' || typeof allowedTables[Symbol.iterator] !== 'function') {
    throw new TypeError('allowedTables must be a Set or iterable of table names.');
  }
  const normalized = new Set(allowedTables);
  return normalized.size ? normalized : null;
}

function shouldKeepTable(tableName, allowedTables) {
  const allowedSet = normalizeAllowedTables(allowedTables);
  if (!allowedSet) return true;
  return allowedSet.has(tableName);
}

async function readParquetTablesWithDuckDb(entries, onProgress) {
  onProgress?.({ message: 'Loading DuckDB-WASM for Parquet tables…', fraction: 0.15 });
  const [duckdb, workerResponse] = await Promise.all([
    import(/* @vite-ignore */ DUCKDB_ESM_URL),
    fetch(DUCKDB_WORKER_URL),
  ]);
  if (!workerResponse.ok) {
    throw new Error(`Could not load DuckDB worker (${workerResponse.status}).`);
  }
  const blobUrl = URL.createObjectURL(new Blob([await workerResponse.text()], { type: 'text/javascript' }));
  const worker = new Worker(blobUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  const tables = [];
  try {
    await db.instantiate(DUCKDB_WASM_URL);
    const conn = await db.connect();
    await conn.query("SET memory_limit='384MB'");
    for (let idx = 0; idx < entries.length; idx += 1) {
      const { tableName, bytes, sourceName } = entries[idx];
      onProgress?.({
        message: `Reading ${tableName}.parquet (${idx + 1}/${entries.length})…`,
        fraction: 0.2 + 0.7 * ((idx + 1) / entries.length),
      });
      const virtualName = `t_${idx}.parquet`;
      const owned = new Uint8Array(bytes.byteLength);
      owned.set(bytes);
      await db.registerFileBuffer(virtualName, owned);
      try {
        const arrow = await conn.query(
          `SELECT COLUMNS(*)::VARCHAR FROM read_parquet('${virtualName}') LIMIT ${MAX_ROWS_PER_TABLE + 1}`,
        );
        if (arrow.numRows > MAX_ROWS_PER_TABLE) {
          throw new Error(`${tableName} exceeds ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')} rows (browser limit).`);
        }
        const fields = arrow.schema.fields;
        const columns = fields.map(f => f.name.trim().toLowerCase());
        const idFlags = columns.map(col => ID_COLUMN_PATTERN.test(col));
        const textCodeFlags = columns.map(col => TEXT_CODE_COLUMN_PATTERN.test(col));
        const preserveUpperNa = VOCAB_CODE_TABLES.has(tableName);
        const vectors = fields.map((_, c) => arrow.getChildAt(c));
        const rows = new Array(arrow.numRows);
        for (let r = 0; r < arrow.numRows; r += 1) {
          const rec = new Array(columns.length);
          for (let c = 0; c < columns.length; c += 1) {
            const isTextCode = textCodeFlags[c];
            rec[c] = normalizeParsedCell(
              vectors[c].get(r),
              idFlags[c],
              isTextCode,
              isTextCode && preserveUpperNa,
            );
          }
          rows[r] = rec;
        }
        tables.push({ name: tableName, columns, rows, sourceName, format: 'parquet' });
      } finally {
        await db.dropFile(virtualName);
      }
    }
    await conn.close();
  } finally {
    await db.terminate();
    URL.revokeObjectURL(blobUrl);
  }
  return tables;
}

/**
 * Unpack a ZIP archive with pre-inflation zip-bomb guards (entry count, declared originalSize,
 * and allowedTables filtering) via fflate's filter hook before decompressing bytes.
 */
function unpackZip(bytes, sourceName, allowedTables, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES, { onSkippedEntry = null } = {}) {
  let seenEntries = 0;
  let plannedBytes = 0;
  let limitError = null;

  const unpacked = unzipSync(bytes, {
    filter(file) {
      if (limitError) return false;
      seenEntries += 1;
      if (seenEntries > MAX_ZIP_ENTRIES) {
        limitError = new Error(`${sourceName} has more than ${MAX_ZIP_ENTRIES} archive entries.`);
        return false;
      }
      if (isIgnoredArchivePath(file.name)) return false;
      const baseName = file.name.split('/').pop();
      const ext = fileExtension(baseName);
      if (ext !== 'json' && ext !== 'ndjson' && ext !== 'ndjson.gz') {
        const tbl = normalizeTableName(baseName);
        if (!tbl) return false;
        if (!shouldKeepTable(tbl, allowedTables)) {
          onSkippedEntry?.(tbl, ext);
          return false;
        }
      }
      plannedBytes += Number(file.originalSize ?? 0);
      if (plannedBytes > maxDecompressedBytes) {
        limitError = new Error(`${sourceName} exceeds the decompressed workspace limit.`);
        return false;
      }
      return true;
    },
  });
  if (limitError) throw limitError;

  let actualBytes = 0;
  const items = [];
  for (const [key, data] of Object.entries(unpacked)) {
    actualBytes += data.byteLength;
    if (actualBytes > maxDecompressedBytes) {
      throw new Error(`${sourceName} exceeds the decompressed workspace limit.`);
    }
    items.push({ name: key.split('/').pop(), bytes: data, sourceName: `${sourceName}/${key}` });
  }
  return items;
}

function safeGunzip(bytes, name, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES) {
  // Check GZIP ISIZE trailer (mod 2^32) as a fast pre-check before inflating.
  if (bytes.byteLength >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const declared = view.getUint32(bytes.byteLength - 4, true);
    if (declared > maxDecompressedBytes) {
      throw new Error(`${name} exceeds the decompressed workspace limit.`);
    }
  }
  const inflated = gunzipSync(bytes);
  if (inflated.byteLength > maxDecompressedBytes) {
    throw new Error(`${name} exceeds the decompressed workspace limit.`);
  }
  return inflated;
}

function validateParsedTable(tableName, columns, sourceName) {
  if (columns.some(col => col.includes('\0') || col.includes('\uFFFD'))) {
    throw new Error(
      `Table "${tableName}" (${sourceName}) has unreadable headers. Re-export it as UTF-8 or UTF-16 delimited text.`,
    );
  }
  const spec = OMOP_TABLES[tableName];
  if (spec?.required?.length && columns.length === 1) {
    const colSet = new Set(columns);
    if (spec.required.every(col => !colSet.has(col))) {
      const sampleCols = spec.required.slice(0, 3).join(', ');
      throw new Error(
        `Table "${tableName}" (${sourceName}) parsed as a single column with none of its expected OMOP columns (${sampleCols}). Check the delimiter or text encoding.`,
      );
    }
  }
}

function getColumnRemap(targetCols, incomingCols) {
  if (targetCols.length !== incomingCols.length) return null;
  if (targetCols.every((c, i) => c === incomingCols[i])) return 'exact';
  const indexByName = new Map(incomingCols.map((c, i) => [c, i]));
  if (indexByName.size !== incomingCols.length) return null;
  const remap = [];
  for (const col of targetCols) {
    if (!indexByName.has(col)) return null;
    remap.push(indexByName.get(col));
  }
  return remap;
}

function rowSignature(row) {
  return JSON.stringify(row);
}

function tableContentSignature(rows) {
  const parts = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    parts[i] = rowSignature(rows[i]);
  }
  return `${rows.length}:${parts.join('\n')}`;
}

function mergeParsedTable(tables, incoming, duplicateMeta, warnings) {
  const { name: tableName, columns, rows, sourceName, format } = incoming;
  const existing = tables[tableName];
  if (!existing) {
    tables[tableName] = { name: tableName, columns, rows, sourceName, format };
    return;
  }

  const remap = getColumnRemap(existing.columns, columns);
  if (!remap) {
    const prevSource = existing.sourceName;
    tables[tableName] = { name: tableName, columns, rows, sourceName, format };
    duplicateMeta.delete(tableName);
    warnings.push(
      `Duplicate table "${tableName}" has different columns across files; later file (${sourceName}) replaced earlier copy (${prevSource}).`,
    );
    return;
  }

  let incomingRows = rows;
  if (remap !== 'exact') {
    incomingRows = new Array(rows.length);
    for (let r = 0; r < rows.length; r += 1) {
      const src = rows[r];
      const mapped = new Array(remap.length);
      for (let c = 0; c < remap.length; c += 1) mapped[c] = src[remap[c]];
      incomingRows[r] = mapped;
    }
  }

  let meta = duplicateMeta.get(tableName);
  if (!meta) {
    meta = { appendedParts: 1, pkIndex: null, partSignatures: null };
    duplicateMeta.set(tableName, meta);
  }

  const primaryKey = OMOP_TABLES[tableName]?.primaryKey ?? null;
  const pkIdx = primaryKey ? existing.columns.indexOf(primaryKey) : -1;

  if (pkIdx >= 0) {
    if (!meta.pkIndex) {
      meta.pkIndex = new Map();
      for (const r of existing.rows) {
        const key = r[pkIdx];
        if (key !== null && key !== '') {
          meta.pkIndex.set(String(key), rowSignature(r));
        }
      }
    }

    let sameKeySameRow = 0;
    let sameKeyDiffRow = 0;
    const newRows = [];
    for (const r of incomingRows) {
      const key = r[pkIdx];
      if (key !== null && key !== '') {
        const prevSig = meta.pkIndex.get(String(key));
        if (prevSig !== undefined) {
          if (prevSig === rowSignature(r)) sameKeySameRow += 1;
          else sameKeyDiffRow += 1;
          continue;
        }
      }
      newRows.push(r);
    }

    if (sameKeyDiffRow > 0) {
      const prevSource = existing.sourceName;
      tables[tableName] = { name: tableName, columns: existing.columns, rows: incomingRows, sourceName, format };
      duplicateMeta.delete(tableName);
      warnings.push(
        `Duplicate table "${tableName}" (${sourceName} vs ${prevSource}) has ${sameKeyDiffRow.toLocaleString('en-US')} conflicting "${primaryKey}" key(s) with different row values — these files appear to be from two different datasets; later file replaced earlier copy.`,
      );
      return;
    }

    if (sameKeySameRow > 0 && newRows.length === 0) {
      warnings.push(
        `Duplicate table "${tableName}" (${sourceName}): skipped ${sameKeySameRow.toLocaleString('en-US')} identical duplicate row(s) already loaded from ${existing.sourceName}.`,
      );
      return;
    }

    if (existing.rows.length + newRows.length > MAX_ROWS_PER_TABLE) {
      throw new Error(
        `Combined table "${tableName}" exceeds ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')} rows (browser limit). Pre-filter or export a study subset.`,
      );
    }

    for (const r of newRows) {
      existing.rows.push(r);
      const key = r[pkIdx];
      if (key !== null && key !== '') {
        meta.pkIndex.set(String(key), rowSignature(r));
      }
    }

    if (sameKeySameRow > 0) {
      warnings.push(
        `Duplicate table "${tableName}" (${sourceName}): appended ${newRows.length.toLocaleString('en-US')} new row(s) and skipped ${sameKeySameRow.toLocaleString('en-US')} identical duplicate row(s) (${existing.rows.length.toLocaleString('en-US')} total rows).`,
      );
    } else {
      meta.appendedParts += 1;
    }
    return;
  }

  // Unkeyed table: skip a file whose row content is identical to an earlier copy
  if (!meta.partSignatures) {
    meta.partSignatures = [{ sourceName: existing.sourceName, sig: tableContentSignature(existing.rows) }];
  }
  const incomingSig = tableContentSignature(incomingRows);
  const matched = meta.partSignatures.find(p => p.sig === incomingSig);
  if (matched) {
    warnings.push(
      `Duplicate table "${tableName}" (${sourceName}): skipped identical duplicate file (${incomingRows.length.toLocaleString('en-US')} rows) already loaded from ${matched.sourceName}.`,
    );
    return;
  }

  if (existing.rows.length + incomingRows.length > MAX_ROWS_PER_TABLE) {
    throw new Error(
      `Combined table "${tableName}" exceeds ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')} rows (browser limit). Pre-filter or export a study subset.`,
    );
  }
  for (const r of incomingRows) existing.rows.push(r);
  meta.partSignatures.push({ sourceName, sig: incomingSig });
  meta.appendedParts += 1;
}

function formatIsoYmd(year, month, day, sep = '', time = '') {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return time ? `${y}-${m}-${d}${sep}${time}` : `${y}-${m}-${d}`;
}

function tryConvertNonIsoDate(raw, slashOrder) {
  const text = String(raw).trim();
  let m = text.match(UNPADDED_ISO_DATE_RE);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (toValidUtcDateMs(y, mo, d) !== null) {
      return { iso: formatIsoYmd(y, mo, d, m[4] ?? '', m[5] ?? ''), format: 'YYYY-M-D' };
    }
    return null;
  }
  m = text.match(ISO_SLASH_DATE_RE);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (toValidUtcDateMs(y, mo, d) !== null) {
      return { iso: formatIsoYmd(y, mo, d, m[4] ?? '', m[5] ?? ''), format: 'YYYY/MM/DD' };
    }
    return null;
  }
  m = text.match(DMY_NAMED_DATE_RE);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2].toLowerCase()];
    const y = Number(m[3]);
    if (mo && toValidUtcDateMs(y, mo, d) !== null) {
      return { iso: formatIsoYmd(y, mo, d, m[4] ?? '', m[5] ?? ''), format: 'DD-MON-YYYY' };
    }
    return null;
  }
  m = text.match(MDY_NAMED_DATE_RE);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    const y = Number(m[3]);
    if (mo && toValidUtcDateMs(y, mo, d) !== null) {
      return { iso: formatIsoYmd(y, mo, d, m[4] ?? '', m[5] ?? ''), format: 'MON-DD-YYYY' };
    }
    return null;
  }
  m = text.match(SLASH_DATE_RE);
  if (m && slashOrder) {
    const p1 = Number(m[1]);
    const p2 = Number(m[2]);
    const y = Number(m[3]);
    const mo = slashOrder === 'MDY' ? p1 : p2;
    const d = slashOrder === 'MDY' ? p2 : p1;
    if (toValidUtcDateMs(y, mo, d) !== null) {
      return {
        iso: formatIsoYmd(y, mo, d, m[4] ?? '', m[5] ?? ''),
        format: slashOrder === 'MDY' ? 'M/D/YYYY' : 'D/M/YYYY',
      };
    }
  }
  return null;
}

function describeUnparseableDateShape(raw) {
  const text = String(raw).trim();
  if (/^\d{1,2}\/\d{1,2}\/\d{2}(?:[T\s].*)?$/.test(text)) return 'two-digit year (99/99/99)';
  if (/^\d{1,2}[-\s][A-Za-z]{3,9}[-\s]\d{2}(?:[T\s].*)?$/.test(text)) return 'two-digit year (DD-MON-YY)';
  if (/^\d{1,2}\/\d{1,2}\/\d{4}(?:[T\s].*)?$/.test(text)) return 'invalid slash date (99/99/9999)';
  if (/^\d{4}-\d{1,2}-\d{1,2}(?:[T\s].*)?$/.test(text)) return 'invalid calendar date (YYYY-MM-DD)';
  if (/^\d{1,2}[.-]\d{1,2}[.-]\d{2,4}(?:[T\s].*)?$/.test(text)) return 'non-ISO delimited date';
  if (/^\d+$/.test(text)) return 'numeric value';
  return 'unrecognized text';
}

function isValidIsoDateCached(val, validCache) {
  if (typeof val === 'string') {
    if (FAST_VALID_ISO_RE.test(val) || FAST_VALID_COMPACT_RE.test(val)) return true;
    if (validCache.has(val)) return true;
  }
  if (parseIsoDate(val) !== null) {
    if (typeof val === 'string' && validCache.size < 16_384) validCache.add(val);
    return true;
  }
  return false;
}

function collectTableSlashOrder(tableName, table, validIsoCache) {
  let firstGt12 = false;
  let secondGt12 = false;
  if (!isKnownOmopTable(tableName) || !table.rows.length) return { firstGt12, secondGt12 };
  const spec = OMOP_TABLES[tableName];
  const dateColNames = new Set();
  if (spec.startDate) dateColNames.add(spec.startDate);
  if (spec.endDate) dateColNames.add(spec.endDate);
  for (const col of table.columns) {
    if (/(?:^|_)(?:date|datetime)$/.test(col)) dateColNames.add(col);
  }
  for (const colName of dateColNames) {
    const colIdx = table.columns.indexOf(colName);
    if (colIdx < 0) continue;
    for (const row of table.rows) {
      const val = row[colIdx];
      if (val === null || val === '') continue;
      if (isValidIsoDateCached(val, validIsoCache)) continue;
      const sm = String(val).trim().match(SLASH_DATE_RE);
      if (sm) {
        const p1 = Number(sm[1]);
        const p2 = Number(sm[2]);
        if (p1 > 12 && p1 <= 31 && p2 >= 1 && p2 <= 12) firstGt12 = true;
        else if (p2 > 12 && p2 <= 31 && p1 >= 1 && p1 <= 12) secondGt12 = true;
        if (firstGt12 && secondGt12) return { firstGt12, secondGt12 };
      }
    }
  }
  return { firstGt12, secondGt12 };
}

function auditAndNormalizeOmopDates(tables, warnings, resolveSkippedSlashOrder = null) {
  const colTargets = [];
  const validIsoCache = new Set();
  let bundleFirstGt12 = false;
  let bundleSecondGt12 = false;

  for (const [tableName, table] of Object.entries(tables)) {
    if (!isKnownOmopTable(tableName) || !table.rows.length) continue;
    const spec = OMOP_TABLES[tableName];
    const dateColNames = new Set();
    if (spec.startDate) dateColNames.add(spec.startDate);
    if (spec.endDate) dateColNames.add(spec.endDate);
    for (const col of table.columns) {
      if (/(?:^|_)(?:date|datetime)$/.test(col)) dateColNames.add(col);
    }

    for (const colName of dateColNames) {
      const colIdx = table.columns.indexOf(colName);
      if (colIdx < 0) continue;
      let nonEmpty = 0;
      let nonIso = 0;
      let hasSlash = false;
      let firstGt12 = false;
      let secondGt12 = false;
      for (const row of table.rows) {
        const val = row[colIdx];
        if (val === null || val === '') continue;
        nonEmpty += 1;
        if (isValidIsoDateCached(val, validIsoCache)) continue;
        nonIso += 1;
        const sm = String(val).trim().match(SLASH_DATE_RE);
        if (sm) {
          hasSlash = true;
          const p1 = Number(sm[1]);
          const p2 = Number(sm[2]);
          if (p1 > 12 && p1 <= 31 && p2 >= 1 && p2 <= 12) {
            firstGt12 = true;
            bundleFirstGt12 = true;
          } else if (p2 > 12 && p2 <= 31 && p1 >= 1 && p1 <= 12) {
            secondGt12 = true;
            bundleSecondGt12 = true;
          }
        }
      }
      if (nonIso > 0) {
        colTargets.push({ tableName, table, colName, colIdx, nonEmpty, hasSlash, firstGt12, secondGt12 });
      }
    }
  }

  if (!colTargets.length) return;

  // When allowedTables skipped other known OMOP tables and a loaded column has
  // ambiguous slash dates, lazily scan skipped delimited tables for bundle-wide
  // MDY vs DMY evidence so filtering never changes date normalization results.
  const hasAmbiguousSlashCol = colTargets.some(
    target => target.hasSlash && !target.firstGt12 && !target.secondGt12,
  );
  if (hasAmbiguousSlashCol && resolveSkippedSlashOrder && !(bundleFirstGt12 && bundleSecondGt12)) {
    const extra = resolveSkippedSlashOrder(validIsoCache);
    if (extra?.firstGt12) bundleFirstGt12 = true;
    if (extra?.secondGt12) bundleSecondGt12 = true;
  }

  const bundleSlashOrder = bundleSecondGt12 && !bundleFirstGt12
    ? 'MDY'
    : (bundleFirstGt12 && !bundleSecondGt12 ? 'DMY' : null);

  const inferredCols = [];
  const convertedCols = [];
  const convertedFormats = new Set();
  let totalConverted = 0;
  const unparseableReports = [];

  for (const target of colTargets) {
    const { tableName, table, colName, colIdx, nonEmpty, firstGt12, secondGt12 } = target;
    let slashOrder = null;
    if (secondGt12 && !firstGt12) slashOrder = 'MDY';
    else if (firstGt12 && !secondGt12) slashOrder = 'DMY';
    else if (!firstGt12 && !secondGt12) slashOrder = bundleSlashOrder;

    let converted = 0;
    let bad = 0;
    let badShape = null;
    let sawAmbiguousSlash = false;
    let inferredOrder = false;

    for (const row of table.rows) {
      const val = row[colIdx];
      if (val === null || val === '') continue;
      if (isValidIsoDateCached(val, validIsoCache)) continue;
      const conv = tryConvertNonIsoDate(val, slashOrder);
      if (conv) {
        row[colIdx] = conv.iso;
        converted += 1;
        convertedFormats.add(conv.format);
        if (!firstGt12 && !secondGt12 && (conv.format === 'M/D/YYYY' || conv.format === 'D/M/YYYY')) {
          inferredOrder = true;
        }
      } else {
        bad += 1;
        if (badShape === null) badShape = describeUnparseableDateShape(val);
        if (SLASH_DATE_RE.test(String(val).trim()) && !slashOrder) {
          sawAmbiguousSlash = true;
        }
      }
    }

    if (inferredOrder) inferredCols.push(`${tableName}.${colName}`);
    if (converted > 0) {
      convertedCols.push(`${tableName}.${colName}`);
      totalConverted += converted;
    }
    if (bad > 0) {
      unparseableReports.push({
        tableName,
        colName,
        bad,
        nonEmpty,
        shape: badShape ?? 'unrecognized text',
        ambiguousSlash: sawAmbiguousSlash,
      });
    }
  }

  if (totalConverted > 0) {
    const fmts = [...convertedFormats].join(', ');
    const shown = convertedCols.slice(0, 4).join(', ');
    const more = convertedCols.length > 4 ? ` (+${convertedCols.length - 4} more)` : '';
    warnings.push(
      `Non-ISO dates (${fmts}) in ${shown}${more} were normalized to ISO YYYY-MM-DD (${totalConverted.toLocaleString('en-US')} values); verify month/day order and prefer ISO YYYY-MM-DD exports.`,
    );
  }

  if (inferredCols.length) {
    const order = bundleSlashOrder === 'MDY' ? 'M/D/YYYY' : 'D/M/YYYY';
    warnings.push(
      `Assumed ${order} for ambiguous dates in ${inferredCols.join(', ')} based on other columns. If tables use different date orders, convert to ISO YYYY-MM-DD and reload.`,
    );
  }

  const maxDetails = 6;
  for (const r of unparseableReports.slice(0, maxDetails)) {
    if (r.ambiguousSlash) {
      warnings.push(
        `Ambiguous non-ISO dates (M/D/YYYY vs D/M/YYYY) in ${r.tableName}.${r.colName} (${r.bad.toLocaleString('en-US')}/${r.nonEmpty.toLocaleString('en-US')} values); convert dates to ISO YYYY-MM-DD.`,
      );
    } else {
      warnings.push(
        `Unreadable dates (${r.shape}) in ${r.tableName}.${r.colName} (${r.bad.toLocaleString('en-US')}/${r.nonEmpty.toLocaleString('en-US')} values); expected ISO YYYY-MM-DD or YYYYMMDD.`,
      );
    }
  }
  if (unparseableReports.length > maxDetails) {
    warnings.push(
      `Unreadable dates found in ${unparseableReports.length - maxDetails} additional OMOP date column(s); convert dates to ISO YYYY-MM-DD.`,
    );
  }
}

/**
 * Load an OMOP CDM bundle from File objects (ZIP archive, multiple CSV/TSV/Parquet files,
 * and optional JSON artifacts such as DQD results, Concept Sets or Circe cohorts).
 */
export async function loadOmopFiles(files, { allowedTables = null, onProgress = null, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  const inputList = Array.from(files ?? []);
  if (!inputList.length) throw new Error('Select an OMOP ZIP archive, folder, CSV/Parquet tables or JSON file.');
  const allowedTableSet = normalizeAllowedTables(allowedTables);

  let combinedInputBytes = 0;
  for (const f of inputList) {
    combinedInputBytes += Number(f.size ?? f.byteLength ?? 0);
    if (combinedInputBytes > MAX_INPUT_BYTES) {
      throw new Error('Selected files exceed the 256 MiB browser workspace limit.');
    }
  }

  const tables = {};
  const jsonArtifacts = [];
  const parquetQueue = [];
  const warnings = [];
  const formats = new Set();

  const rawItems = [];
  const skippedZipSources = [];
  const skippedLooseItems = [];
  const delimitedExts = new Set(['csv', 'tsv', 'csv.gz', 'tsv.gz']);
  for (let fileIndex = 0; fileIndex < inputList.length; fileIndex += 1) {
    const file = inputList[fileIndex];
    const ext = fileExtension(file.name);
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_INPUT_BYTES) {
      throw new Error(`${file.name} exceeds the 256 MiB browser workspace limit.`);
    }
    if (ext === 'zip') {
      formats.add('zip');
      const archiveKey = `${fileIndex}:${file.name}`;
      let skippedKnownDelimited = false;
      const unpacked = unpackZip(bytes, file.name, allowedTableSet, maxDecompressedBytes, {
        onSkippedEntry(tbl, entryExt) {
          if (isKnownOmopTable(tbl) && delimitedExts.has(entryExt)) skippedKnownDelimited = true;
        },
      });
      if (skippedKnownDelimited) {
        skippedZipSources.push({ bytes, name: file.name });
      }
      for (const item of unpacked) {
        rawItems.push({ ...item, archiveKey, archiveLabel: file.name });
      }
    } else {
      rawItems.push({ name: file.name, bytes, sourceName: file.name, archiveKey: null, archiveLabel: null });
    }
  }

  // Refuse selecting multiple ZIP archives that contain overlapping tables
  const archiveByTable = new Map();
  const archiveConflicts = [];
  let conflictArchives = null;
  for (const item of rawItems) {
    if (!item.archiveKey) continue;
    const ext = fileExtension(item.name);
    if (ext === 'json' || ext === 'ndjson' || ext === 'ndjson.gz') continue;
    const tbl = normalizeTableName(item.name);
    if (!tbl || !shouldKeepTable(tbl, allowedTableSet)) continue;
    const prev = archiveByTable.get(tbl);
    if (!prev) {
      archiveByTable.set(tbl, { archiveKey: item.archiveKey, archiveLabel: item.archiveLabel });
    } else if (prev.archiveKey !== item.archiveKey) {
      if (!archiveConflicts.includes(tbl)) archiveConflicts.push(tbl);
      if (!conflictArchives) conflictArchives = [prev.archiveLabel, item.archiveLabel];
    }
  }
  if (archiveConflicts.length) {
    const previewList = archiveConflicts.slice(0, 5).join(', ');
    const more = archiveConflicts.length > 5 ? ` (+${archiveConflicts.length - 5} more)` : '';
    throw new Error(
      `Duplicate OMOP tables found across multiple archives (${conflictArchives[0]} and ${conflictArchives[1]}: ${previewList}${more}). Load one CDM archive at a time.`,
    );
  }

  const duplicateMeta = new Map();
  let cumulativeGzipBytes = 0;
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    const ext = fileExtension(item.name);
    if (ext === 'json') {
      formats.add('json');
      try {
        const parsed = JSON.parse(decodeTextBytes(item.bytes));
        jsonArtifacts.push({ name: item.name, data: parsed });
      } catch {
        throw new Error(`Could not parse JSON file ${item.name}.`);
      }
      continue;
    }
    if (ext === 'ndjson' || ext === 'ndjson.gz') {
      formats.add('ndjson');
      const remaining = Math.max(0, maxDecompressedBytes - cumulativeGzipBytes);
      const rawBytes = ext === 'ndjson.gz' ? safeGunzip(item.bytes, item.name, remaining) : item.bytes;
      if (ext === 'ndjson.gz') cumulativeGzipBytes += rawBytes.byteLength;
      const lines = decodeTextBytes(rawBytes).split(/\r?\n/);
      const records = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (records.length >= MAX_ROWS_PER_TABLE) {
          throw new Error(`${item.name} exceeds the ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')}-record browser limit.`);
        }
        try {
          records.push(JSON.parse(trimmed));
        } catch {
          throw new Error(`Could not parse NDJSON record in ${item.name}.`);
        }
      }
      jsonArtifacts.push({ name: item.name, format: 'ndjson', data: records });
      continue;
    }
    const tableName = normalizeTableName(item.name);
    if (!tableName) continue;
    if (!shouldKeepTable(tableName, allowedTableSet)) {
      if (isKnownOmopTable(tableName) && delimitedExts.has(ext)) {
        skippedLooseItems.push({ tableName, ext, bytes: item.bytes, name: item.name });
      }
      continue;
    }

    if (ext === 'csv' || ext === 'tsv' || ext === 'csv.gz' || ext === 'tsv.gz') {
      const remaining = Math.max(0, maxDecompressedBytes - cumulativeGzipBytes);
      const rawBytes = ext.endsWith('.gz') ? safeGunzip(item.bytes, item.name, remaining) : item.bytes;
      if (ext.endsWith('.gz')) cumulativeGzipBytes += rawBytes.byteLength;
      const text = decodeTextBytes(rawBytes);
      const sniffed = sniffDelimiter(text, ext.startsWith('tsv') ? '\t' : ',');
      formats.add(sniffed.delimiter === '\t' ? 'tsv' : 'csv');
      const preserveUpperNa = VOCAB_CODE_TABLES.has(tableName);
      const parsed = parseDelimited(text, sniffed.delimiter, {
        quoteNone: sniffed.quoteNone,
        preserveUpperNa,
      });
      if (parsed.columns.length) {
        validateParsedTable(tableName, parsed.columns, item.sourceName);
        mergeParsedTable(
          tables,
          {
            name: tableName,
            columns: parsed.columns,
            rows: parsed.rows,
            sourceName: item.sourceName,
            format: sniffed.delimiter === '\t' ? 'tsv' : 'csv',
          },
          duplicateMeta,
          warnings,
        );
      }
    } else if (ext === 'parquet') {
      formats.add('parquet');
      parquetQueue.push({ tableName, bytes: item.bytes, sourceName: item.sourceName });
    }
    if (i % 6 === 0) {
      onProgress?.({ message: `Loading OMOP tables (${i + 1}/${rawItems.length})…`, fraction: 0.1 + 0.5 * ((i + 1) / rawItems.length) });
    }
  }

  if (parquetQueue.length) {
    const pqTables = await readParquetTablesWithDuckDb(parquetQueue, onProgress);
    for (const tbl of pqTables) {
      validateParsedTable(tbl.name, tbl.columns, tbl.sourceName);
      mergeParsedTable(tables, tbl, duplicateMeta, warnings);
    }
  }

  for (const [tableName, meta] of duplicateMeta.entries()) {
    if (meta.appendedParts <= 1) continue;
    const total = tables[tableName]?.rows?.length ?? 0;
    warnings.push(
      `Duplicate table "${tableName}" found in ${meta.appendedParts} files; appended rows with identical columns (${total.toLocaleString('en-US')} total rows).`,
    );
  }

  const resolveSkippedSlashOrder = (skippedZipSources.length || skippedLooseItems.length)
    ? (validIsoCache) => {
      let firstGt12 = false;
      let secondGt12 = false;
      let scanGzipBytes = cumulativeGzipBytes;
      const scanDelimitedEntry = (tableName, ext, entryBytes, entryName) => {
        try {
          const remaining = Math.max(0, maxDecompressedBytes - scanGzipBytes);
          const rawBytes = ext.endsWith('.gz') ? safeGunzip(entryBytes, entryName, remaining) : entryBytes;
          if (ext.endsWith('.gz')) scanGzipBytes += rawBytes.byteLength;
          const text = decodeTextBytes(rawBytes);
          const sniffed = sniffDelimiter(text, ext.startsWith('tsv') ? '\t' : ',');
          const parsed = parseDelimited(text, sniffed.delimiter, {
            quoteNone: sniffed.quoteNone,
            preserveUpperNa: VOCAB_CODE_TABLES.has(tableName),
          });
          if (!parsed.columns.length) return;
          const flags = collectTableSlashOrder(tableName, parsed, validIsoCache);
          if (flags.firstGt12) firstGt12 = true;
          if (flags.secondGt12) secondGt12 = true;
        } catch {
          // Skipped tables are only consulted opportunistically for slash-date order.
        }
      };

      for (const skipped of skippedLooseItems) {
        scanDelimitedEntry(skipped.tableName, skipped.ext, skipped.bytes, skipped.name);
        if (firstGt12 && secondGt12) return { firstGt12, secondGt12 };
      }
      for (const source of skippedZipSources) {
        let plannedBytes = 0;
        let seenEntries = 0;
        let unpacked;
        try {
          unpacked = unzipSync(source.bytes, {
            filter(file) {
              seenEntries += 1;
              if (seenEntries > MAX_ZIP_ENTRIES || isIgnoredArchivePath(file.name)) return false;
              const baseName = file.name.split('/').pop();
              const entryExt = fileExtension(baseName);
              if (!delimitedExts.has(entryExt)) return false;
              const tbl = normalizeTableName(baseName);
              if (!tbl || !isKnownOmopTable(tbl) || allowedTableSet.has(tbl)) return false;
              plannedBytes += Number(file.originalSize ?? 0);
              return plannedBytes <= maxDecompressedBytes;
            },
          });
        } catch {
          continue;
        }
        for (const [key, data] of Object.entries(unpacked)) {
          const baseName = key.split('/').pop();
          scanDelimitedEntry(normalizeTableName(baseName), fileExtension(baseName), data, `${source.name}/${key}`);
          if (firstGt12 && secondGt12) return { firstGt12, secondGt12 };
        }
      }
      return { firstGt12, secondGt12 };
    }
    : null;

  auditAndNormalizeOmopDates(tables, warnings, resolveSkippedSlashOrder);

  const tableNames = Object.keys(tables).sort();
  if (!tableNames.length && !jsonArtifacts.length) {
    throw new Error('No OMOP CSV, TSV, Parquet or JSON files found in selection.');
  }
  const unknownTables = tableNames.filter(name => !isKnownOmopTable(name));
  if (unknownTables.length) {
    warnings.push(`Non-standard tables loaded: ${unknownTables.join(', ')}`);
  }
  const totalRows = tableNames.reduce((sum, name) => sum + tables[name].rows.length, 0);
  const cdm = detectCdmVersion(tables);

  return {
    tables,
    tableNames,
    jsonArtifacts,
    cdmVersion: cdm.version,
    cdmVersionSource: cdm.source,
    formats: [...formats].sort(),
    totalRows,
    warnings,
    fileNames: inputList.map(f => f.name ?? 'bundle'),
  };
}

export function tableAccessor(table) {
  if (!table) return null;
  const idx = new Map(table.columns.map((col, i) => [col, i]));
  return {
    columns: table.columns,
    rows: table.rows,
    has: col => idx.has(col),
    index: col => idx.get(col) ?? -1,
    get: (row, col) => {
      const i = idx.get(col);
      return i === undefined ? null : row[i];
    },
  };
}

export function buildConceptLookup(tables) {
  const map = new Map();
  const concept = tableAccessor(tables.concept);
  if (!concept) return map;
  const idIdx = concept.index('concept_id');
  const nameIdx = concept.index('concept_name');
  const domainIdx = concept.index('domain_id');
  const vocabIdx = concept.index('vocabulary_id');
  const stdIdx = concept.index('standard_concept');
  const codeIdx = concept.index('concept_code');
  if (idIdx < 0 || nameIdx < 0) return map;
  for (const row of concept.rows) {
    const id = row[idIdx];
    if (id === null) continue;
    map.set(String(id), {
      concept_id: Number(id),
      concept_name: row[nameIdx] ?? `Concept ${id}`,
      domain_id: domainIdx >= 0 ? (row[domainIdx] ?? '') : '',
      vocabulary_id: vocabIdx >= 0 ? (row[vocabIdx] ?? '') : '',
      standard_concept: stdIdx >= 0 ? (row[stdIdx] ?? '') : '',
      concept_code: codeIdx >= 0 ? (row[codeIdx] ?? '') : '',
    });
  }
  return map;
}
