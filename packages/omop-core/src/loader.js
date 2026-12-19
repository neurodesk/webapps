import { unzipSync, gunzipSync } from 'fflate';
import { detectCdmVersion, isKnownOmopTable, normalizeTableName } from './schema.js';
import { normalizeId } from './privacy.js';

const MAX_ZIP_ENTRIES = 512;
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ROWS_PER_TABLE = 500_000;
const DUCKDB_ESM_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/+esm';
const DUCKDB_WORKER_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-browser-eh.worker.js';
const DUCKDB_WASM_URL = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-eh.wasm';

const NULL_TOKENS = new Set(['', 'na', 'n/a', 'nan', 'null']);

const ID_COLUMN_PATTERN = /^(?:person_id|subject_id|cohort_definition_id|concept_id|concept_id_1|concept_id_2|ancestor_concept_id|descendant_concept_id|.*_concept_id)$/;

export function normalizeCell(raw, isIdCol = false) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (NULL_TOKENS.has(trimmed.toLowerCase())) return null;
  return isIdCol ? normalizeId(trimmed) : trimmed;
}

/**
 * Sniff whether a delimited file is tab-separated (e.g. OHDSI Athena CONCEPT.csv files,
 * which use tab delimiters and literal unescaped double quotes) or comma-separated.
 * Quoted TSVs (e.g. pandas sep='\t' with balanced `"..."` fields) keep RFC-4180 quote parsing.
 */
export function sniffDelimiter(text, fallback = ',') {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/, 25).filter(l => l.length > 0);
  const firstLine = lines[0] ?? '';
  const tabs = (firstLine.match(/\t/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  const isTab = (tabs > 0 && tabs >= commas) || (tabs === 0 && commas === 0 && fallback === '\t');
  if (!isTab) return { delimiter: fallback, quoteNone: false };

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
export function parseDelimited(text, delimiter = null, { quoteNone = null } = {}) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const sniffed = delimiter ? { delimiter, quoteNone: quoteNone ?? false } : sniffDelimiter(clean);
  const sep = sniffed.delimiter;
  const noQuotes = quoteNone !== null ? quoteNone : sniffed.quoteNone;

  const rows = [];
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
      } else if (ch === sep) {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (clean[i + 1] === '\n') i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
  }

  if (!rows.length) return { columns: [], rows: [] };
  const headers = rows[0].map(col => col.trim().toLowerCase());
  const idFlags = headers.map(col => ID_COLUMN_PATTERN.test(col));
  const data = [];
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.length === 1 && !r[0].trim()) continue;
    if (data.length >= MAX_ROWS_PER_TABLE) {
      throw new Error(`Table exceeds ${MAX_ROWS_PER_TABLE.toLocaleString('en-US')} rows (browser limit). Pre-filter or export a study subset.`);
    }
    const normalized = new Array(headers.length);
    for (let c = 0; c < headers.length; c += 1) {
      normalized[c] = normalizeCell(r[c], idFlags[c]);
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

function shouldKeepTable(tableName, allowedTables) {
  if (!allowedTables || !allowedTables.size) return true;
  return allowedTables.has(tableName);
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
  const tables = {};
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
        const vectors = fields.map((_, c) => arrow.getChildAt(c));
        const rows = new Array(arrow.numRows);
        for (let r = 0; r < arrow.numRows; r += 1) {
          const rec = new Array(columns.length);
          for (let c = 0; c < columns.length; c += 1) {
            rec[c] = normalizeCell(vectors[c].get(r), idFlags[c]);
          }
          rows[r] = rec;
        }
        tables[tableName] = { name: tableName, columns, rows, sourceName, format: 'parquet' };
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
function unpackZip(bytes, sourceName, allowedTables, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES) {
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
        if (!tbl || !shouldKeepTable(tbl, allowedTables)) return false;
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

/**
 * Load an OMOP CDM bundle from File objects (ZIP archive, multiple CSV/TSV/Parquet files,
 * and optional JSON artifacts such as DQD results, Concept Sets or Circe cohorts).
 */
export async function loadOmopFiles(files, { allowedTables = null, onProgress = null, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES } = {}) {
  const inputList = Array.from(files ?? []);
  if (!inputList.length) throw new Error('Select an OMOP ZIP archive, folder, CSV/Parquet tables or JSON file.');

  let combinedInputBytes = 0;
  for (const f of inputList) {
    combinedInputBytes += Number(f.size ?? f.byteLength ?? 0);
    if (combinedInputBytes > MAX_INPUT_BYTES) {
      throw new Error('Selected files exceed the 256 MiB browser workspace limit.');
    }
  }

  const decoder = new TextDecoder('utf-8');
  const tables = {};
  const jsonArtifacts = [];
  const parquetQueue = [];
  const warnings = [];
  const formats = new Set();

  const rawItems = [];
  for (const file of inputList) {
    const ext = fileExtension(file.name);
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_INPUT_BYTES) {
      throw new Error(`${file.name} exceeds the 256 MiB browser workspace limit.`);
    }
    if (ext === 'zip') {
      formats.add('zip');
      rawItems.push(...unpackZip(bytes, file.name, allowedTables, maxDecompressedBytes));
    } else {
      rawItems.push({ name: file.name, bytes, sourceName: file.name });
    }
  }

  const seenTables = new Set();
  let cumulativeGzipBytes = 0;
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    const ext = fileExtension(item.name);
    if (ext === 'json') {
      formats.add('json');
      try {
        const parsed = JSON.parse(decoder.decode(item.bytes));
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
      const lines = decoder.decode(rawBytes).split(/\r?\n/);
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
    if (!shouldKeepTable(tableName, allowedTables)) continue;
    if (seenTables.has(tableName)) {
      warnings.push(`Duplicate table "${tableName}" found; later file replaced earlier copy.`);
    }
    seenTables.add(tableName);

    if (ext === 'csv' || ext === 'tsv' || ext === 'csv.gz' || ext === 'tsv.gz') {
      const remaining = Math.max(0, maxDecompressedBytes - cumulativeGzipBytes);
      const rawBytes = ext.endsWith('.gz') ? safeGunzip(item.bytes, item.name, remaining) : item.bytes;
      if (ext.endsWith('.gz')) cumulativeGzipBytes += rawBytes.byteLength;
      const text = decoder.decode(rawBytes);
      const sniffed = sniffDelimiter(text, ext.startsWith('tsv') ? '\t' : ',');
      formats.add(sniffed.delimiter === '\t' ? 'tsv' : 'csv');
      const parsed = parseDelimited(text, sniffed.delimiter, { quoteNone: sniffed.quoteNone });
      if (parsed.columns.length) {
        tables[tableName] = {
          name: tableName,
          columns: parsed.columns,
          rows: parsed.rows,
          sourceName: item.sourceName,
          format: sniffed.delimiter === '\t' ? 'tsv' : 'csv',
        };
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
    Object.assign(tables, pqTables);
  }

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
    });
  }
  return map;
}
