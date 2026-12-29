import ExcelJS from 'exceljs';
import { Table, Utf8, vectorFromArray } from 'apache-arrow';
import { AsyncDuckDB, VoidLogger } from '@duckdb/duckdb-wasm';
import { readTable } from '@neurodesk/datascience-core/table';
import { serializeDelimited } from '@neurodesk/genomics-core/tables';

const MAX_CELLS = 3_000_000;
const SQL_DELIMITERS = {
  ',': "','",
  ';': "';'",
  '\t': "'\t'",
};

function appError(message) {
  const error = new Error(message);
  error.isAppError = true;
  return error;
}

function firstNonEmptyHeaderSlice(input) {
  const text = typeof input === 'string'
    ? input
    : new TextDecoder('utf-8', { fatal: false }).decode(input.subarray(0, 262_144));
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let start = 0;
  while (start < clean.length) {
    const end = clean.indexOf('\n', start);
    const lineEnd = end < 0 ? clean.length : end;
    if (clean.slice(start, lineEnd).trim().length > 0) return clean.slice(start);
    if (end < 0) return '';
    start = end + 1;
  }
  return '';
}

export function detectHeaderDelimiter(input, extension = 'csv') {
  const clean = firstNonEmptyHeaderSlice(input);
  if (!clean) return extension === 'tsv' ? '\t' : ',';

  let inQuotes = false;
  let commas = 0;
  let semis = 0;
  let tabs = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') break;
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      commas += 1;
    } else if (ch === ';') {
      semis += 1;
    } else if (ch === '\t') {
      tabs += 1;
    }
  }

  if (extension === 'tsv') {
    if (tabs > 0) return '\t';
    if (semis > commas && semis > 0) return ';';
    if (commas > 0) return ',';
    return '\t';
  }
  if (commas === 0 && semis === 0 && tabs === 0) return ',';
  if (commas >= semis && commas >= tabs) return ',';
  if (semis >= tabs) return ';';
  return '\t';
}

function parseHeaderColumnCount(bytes, delimiter) {
  const clean = firstNonEmptyHeaderSlice(bytes);
  if (!clean) return 0;
  let inQuotes = false;
  let fields = 1;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') break;
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields += 1;
    }
  }
  return fields;
}

function stripUtf8Bom(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3);
  }
  return bytes;
}

function assertUtf8Bytes(bytes) {
  if (bytes.includes(0)) {
    throw appError('Use UTF-8 text without binary characters.');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunkSize = 1024 * 1024;
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength });
    }
    decoder.decode();
  } catch {
    throw appError('Cannot decode this table. Save it as UTF-8 CSV or TSV and try again.');
  }
}

export function formatDuckDbError(error, extension) {
  if (error?.isAppError) return error;
  const message = String(error?.message ?? error ?? '');
  if (/invalid unicode|utf-?8|byte sequence/i.test(message)) {
    return appError('Cannot decode this table. Save it as UTF-8 CSV or TSV and try again.');
  }
  if (/out of memory|memory limit/i.test(message)) {
    return appError('Table exceeds browser memory limit. Try a smaller file.');
  }
  if (extension === 'parquet') {
    return appError('Cannot read this Parquet file. Check that it is a complete, valid Parquet file.');
  }
  const label = (extension || 'csv').toUpperCase();
  const summary = message.split(/\bPossible fixes:/i)[0];
  const lineMatch = /\bline\s*:?\s*(\d+)\b/i.exec(summary);
  const near = lineMatch ? ' near line ' + lineMatch[1] : '';
  if (/expected number of columns|expected \d+|column|ragged/i.test(summary)) {
    return appError('Cannot parse this ' + label + ' file' + near + '. Check that every row uses the same delimiter and number of columns.');
  }
  if (/unterminated quote|quote/i.test(summary)) {
    return appError('Check quotes' + near + '. Double any quotes inside a quoted field.');
  }
  if (/delimiter|sniff|csv|newline|value/i.test(summary)) {
    return appError('Cannot parse this ' + label + ' file' + near + '. Check that every row uses the same delimiter and number of columns.');
  }
  return appError('Cannot read this ' + label + ' file. Check the delimiter, quotes, and UTF-8 encoding.');
}

const SUPPORTS_JSON_SOURCE = (() => {
  let supported = false;
  JSON.parse('1', (_, __, context) => {
    supported = context?.source === '1';
  });
  return supported;
})();

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const JSON_NON_FINITE_RE = /^-?(?:NaN|Infinity)\b/;

export function quoteUnsafeJsonIntegers(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += text.slice(start, i);
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const match = JSON_NUMBER_RE.exec(text.slice(i));
      if (match) {
        const token = match[0];
        if (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))) {
          out += '"' + token + '"';
        } else {
          out += token;
        }
        i += token.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasBareNonFiniteJsonToken(text) {
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if ((ch === 'N' || ch === 'I' || ch === '-') && JSON_NON_FINITE_RE.test(text.slice(i))) {
      const prev = i > 0 ? text[i - 1] : '';
      if (!/[A-Za-z0-9_$]/.test(prev)) return true;
    }
    i += 1;
  }
  return false;
}

function parseJsonPreservingNumbers(text, { useSource = SUPPORTS_JSON_SOURCE } = {}) {
  if (useSource) {
    return JSON.parse(text, (_, value, context) => {
      if (typeof value === 'number' && typeof context?.source === 'string') {
        return context.source;
      }
      return value;
    });
  }
  // Validate strict JSON first so invalid tokens still fail before quoting unsafe integers.
  JSON.parse(text);
  return JSON.parse(quoteUnsafeJsonIntegers(text));
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseJsonRecords(rawText, options) {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  if (!text.trim()) {
    throw new Error('Use a JSON array of records or JSON Lines.');
  }
  try {
    const parsed = parseJsonPreservingNumbers(text, options);
    if (isPlainRecord(parsed)) {
      if (!Object.keys(parsed).length) {
        throw new Error('Use a JSON array of records or JSON Lines.');
      }
      return [parsed];
    }
    if (!Array.isArray(parsed) || !parsed.length || parsed.some(record => !isPlainRecord(record))) {
      throw new Error('Use a JSON array of records or JSON Lines.');
    }
    return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length >= 2) {
    try {
      const records = lines.map(line => parseJsonPreservingNumbers(line, options));
      if (records.every(isPlainRecord)) return records;
    } catch {
      // Fall through to structured JSON error message below.
    }
  }

  if (hasBareNonFiniteJsonToken(text)) {
    throw new Error('Invalid JSON: NaN and Infinity are not valid JSON values. Replace them with null and try again.');
  }
  throw new Error('Invalid JSON file. Check the syntax and use a JSON array of records or JSON Lines.');
}

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const EXCEL_EPOCH_1900_MS = Date.UTC(1899, 11, 30);
const EXCEL_EPOCH_1904_MS = Date.UTC(1904, 0, 1);

export function excelColumnName(index) {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function firstFormatSection(numFmt) {
  let inQuotes = false;
  for (let i = 0; i < numFmt.length; i += 1) {
    const ch = numFmt[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      return numFmt.slice(0, i);
    }
  }
  return numFmt;
}

function classifyExcelDateFormat(numFmt) {
  if (!numFmt || typeof numFmt !== 'string') {
    return { kind: 'auto', elapsed: false };
  }
  const section = firstFormatSection(numFmt);
  const elapsed = /\[(h+|m+|s+)\]/i.test(section);
  const cleaned = section
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[(h+|m+|s+)\]/gi, '$1')
    .replace(/\[[^\]]*\]/g, '');
  let hasDate = /[yd]/i.test(cleaned);
  const hasTime = /[hs]/i.test(cleaned) || /am\/pm|a\/p/i.test(cleaned);
  if (!hasDate && !hasTime && /m/i.test(cleaned)) {
    hasDate = true;
  }
  if (hasDate && hasTime) return { kind: 'datetime', elapsed };
  if (hasDate) return { kind: 'date', elapsed };
  if (hasTime) return { kind: 'time', elapsed };
  return { kind: 'auto', elapsed: false };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatSpreadsheetDate(date, numFmt, { date1904 = false, address } = {}) {
  const rawTime = date.getTime();
  if (Number.isNaN(rawTime)) {
    throw appError(address ? 'Invalid date value in cell ' + address + '.' : 'Invalid date value.');
  }

  const { kind, elapsed } = classifyExcelDateFormat(numFmt);
  const epochMs = date1904 ? EXCEL_EPOCH_1904_MS : EXCEL_EPOCH_1900_MS;
  if (kind === 'time' && elapsed) {
    const diffMs = rawTime - epochMs;
    if (Math.abs(diffMs) < 10_000 * 86_400_000) {
      const sign = diffMs < 0 ? '-' : '';
      let absMs = Math.abs(diffMs);
      const remRaw = absMs % 1000;
      if (remRaw !== 0 && (remRaw <= 2 || remRaw >= 998)) {
        absMs = Math.round(absMs / 1000) * 1000;
      }
      const totalSeconds = Math.floor(absMs / 1000);
      const ms = absMs % 1000;
      const frac = ms > 0 ? '.' + String(ms).padStart(3, '0').replace(/0+$/, '') : '';
      const totalHours = Math.floor(totalSeconds / 3600);
      const remMinutes = Math.floor((totalSeconds % 3600) / 60);
      const remSeconds = totalSeconds % 60;
      return sign + pad2(totalHours) + ':' + pad2(remMinutes) + ':' + pad2(remSeconds) + frac;
    }
  }

  let value = date;
  const rawMs = value.getUTCMilliseconds();
  if (rawMs !== 0 && (rawMs <= 2 || rawMs >= 998)) {
    value = new Date(Math.round(rawTime / 1000) * 1000);
  }
  const year = value.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw appError(address ? 'Invalid date value in cell ' + address + '.' : 'Invalid date value.');
  }
  const month = value.getUTCMonth() + 1;
  const day = value.getUTCDate();
  const hours = value.getUTCHours();
  const minutes = value.getUTCMinutes();
  const seconds = value.getUTCSeconds();
  const ms = value.getUTCMilliseconds();
  const datePart = String(year).padStart(4, '0') + '-' + pad2(month) + '-' + pad2(day);
  const frac = ms > 0 ? '.' + String(ms).padStart(3, '0').replace(/0+$/, '') : '';
  const timePart = pad2(hours) + ':' + pad2(minutes) + ':' + pad2(seconds) + frac;
  const isMidnight = hours === 0 && minutes === 0 && seconds === 0 && ms === 0;
  const isEpochDay = date1904
    ? year === 1904 && month === 1 && day === 1
    : year === 1899 && month === 12 && (day === 30 || day === 31);

  if (kind === 'date') return isMidnight ? datePart : datePart + ' ' + timePart;
  if (kind === 'time') return isEpochDay ? timePart : datePart + ' ' + timePart;
  if (kind === 'datetime') return datePart + ' ' + timePart;
  if (isEpochDay) return timePart;
  if (isMidnight) return datePart;
  return datePart + ' ' + timePart;
}

function isOle2File(bytes) {
  if (bytes.length < OLE2_MAGIC.length) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i += 1) {
    if (bytes[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

function readZipDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minPos = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let pos = bytes.length - 22; pos >= minPos; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const rawName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    const name = rawName.replace(/^\/+/, '');
    entries.set(name.toLowerCase(), { method, compressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipEntryText(bytes, entries, path) {
  const entry = entries.get(path.replace(/^\/+/, '').toLowerCase());
  if (!entry) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pos = entry.localOffset;
  if (pos + 30 > bytes.length || view.getUint32(pos, true) !== 0x04034b50) return null;
  const nameLen = view.getUint16(pos + 26, true);
  const extraLen = view.getUint16(pos + 28, true);
  const dataStart = pos + 30 + nameLen + extraLen;
  const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) {
    return new TextDecoder('utf-8').decode(compressed);
  }
  if (entry.method === 8) {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).text();
  }
  return null;
}

function xmlAttr(attrs, name) {
  const match = new RegExp('(?:^|\\s)' + name + '=["\']([^"\']*)["\']').exec(attrs);
  return match ? match[1] : null;
}

async function readEmptyStringFormulaCells(buffer) {
  const emptyCells = new Set();
  const bytes = new Uint8Array(buffer);
  const entries = readZipDirectory(bytes);
  if (!entries) return emptyCells;

  let sheetPath = 'xl/worksheets/sheet1.xml';
  const workbookXml = await readZipEntryText(bytes, entries, 'xl/workbook.xml');
  const relsXml = await readZipEntryText(bytes, entries, 'xl/_rels/workbook.xml.rels');
  if (workbookXml && relsXml) {
    const sheetMatch = /<sheet\b([^>]+)>/.exec(workbookXml);
    const relId = sheetMatch ? (xmlAttr(sheetMatch[1], 'r:id') ?? xmlAttr(sheetMatch[1], 'id')) : null;
    if (relId) {
      for (const relMatch of relsXml.matchAll(/<Relationship\b([^>]+)>/g)) {
        if (xmlAttr(relMatch[1], 'Id') === relId) {
          const target = xmlAttr(relMatch[1], 'Target');
          if (target) {
            sheetPath = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
          }
          break;
        }
      }
    }
  }

  const sheetXml = await readZipEntryText(bytes, entries, sheetPath);
  if (!sheetXml) return emptyCells;

  for (const cellMatch of sheetXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const body = cellMatch[2];
    if (body === undefined) continue;
    const attrs = cellMatch[1];
    if (xmlAttr(attrs, 't') !== 'str') continue;
    if (!/<f\b/.test(body)) continue;
    const valueMatch = /<v(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/v>)/.exec(body);
    if (valueMatch && !valueMatch[1]) {
      const address = xmlAttr(attrs, 'r');
      if (address) emptyCells.add(address.toUpperCase());
    }
  }
  return emptyCells;
}

function flat(value) {
  if (value == null) return '';
  if (value instanceof Date) return formatSpreadsheetDate(value);
  if (typeof value === 'object') throw new Error('Choose a single flat table without nested values.');
  return String(value);
}

function validate(headers, rows, { spreadsheet: isSpreadsheet = false } = {}) {
  if (!headers.length || !rows.length || headers.length > 256 || rows.length > 500000 || headers.length * rows.length > MAX_CELLS) {
    throw appError('Use a nonempty table of up to 256 columns, 500,000 rows and 3 million cells.');
  }
  const blankIndex = headers.findIndex(name => !name.trim());
  if (blankIndex >= 0) {
    if (isSpreadsheet) {
      throw appError('Column header in cell ' + excelColumnName(blankIndex) + '1 is blank. Use unique, single-line column names of 1–128 characters.');
    }
    throw appError('Use unique, single-line column names of 1–128 characters.');
  }
  if (headers.some(name => name.length > 128 || /[\n\r\t]/.test(name)) ||
      new Set(headers.map(name => name.trim())).size !== headers.length) {
    throw appError('Use unique, single-line column names of 1–128 characters.');
  }
  return { headers, rows, columns: headers.map(name => ({ name })) };
}

function spreadsheetCell(cell, emptyFormulaCells, { date1904 = false } = {}) {
  const target = cell.isMerged && cell.master ? cell.master : cell;
  if (target.formula && target.result == null) {
    if (emptyFormulaCells?.has(target.address.toUpperCase())) return '';
    throw new Error('Recalculate and save the workbook before converting formulas.');
  }
  const value = target.formula ? target.result : target.value;
  if (value?.error) return value.error;
  const display = value?.hyperlink ? value.text ?? value.hyperlink : value;
  if (display?.richText) return display.richText.map(run => run.text).join('');
  if (display instanceof Date) return formatSpreadsheetDate(display, target.numFmt, { date1904, address: target.address });
  return flat(display);
}

async function spreadsheet(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (isOle2File(bytes)) {
    throw new Error('This file is an older binary Excel (.xls) or encrypted workbook. Save it as an unencrypted .xlsx file and try again.');
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new Error('Cannot read this .xlsx file. Check that it is a valid, unencrypted Excel (.xlsx) workbook.');
  }
  const sheet = workbook.worksheets[0];
  const rawRowCount = sheet?.rowCount ?? 0;
  if (!sheet || !rawRowCount) {
    throw new Error('Choose a smaller, nonempty first worksheet.');
  }
  const date1904 = Boolean(workbook.properties?.date1904);

  let emptyFormulaCells = null;
  let maxRow = 0;
  let maxCol = 0;
  const sparseRows = new Map();

  for (let r = 1; r <= rawRowCount; r += 1) {
    const row = sheet.findRow(r);
    if (!row) continue;
    const rawCells = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      rawCells.push([col, cell]);
    });
    if (!rawCells.length) continue;

    const extracted = [];
    for (const [col, cell] of rawCells) {
      const target = cell.isMerged && cell.master ? cell.master : cell;
      if (target.formula && target.result == null && emptyFormulaCells === null) {
        emptyFormulaCells = await readEmptyStringFormulaCells(buffer);
      }
      const text = spreadsheetCell(cell, emptyFormulaCells, { date1904 });
      if (text !== '') {
        extracted.push([col, text]);
      }
      if (text.trim() !== '') {
        if (col > 256) {
          throw new Error('Choose a smaller, nonempty first worksheet.');
        }
        if (col > maxCol) maxCol = col;
        if (r > maxRow) maxRow = r;
        if (maxRow > 500001 || (maxRow - 1) * maxCol > MAX_CELLS) {
          throw new Error('Choose a smaller, nonempty first worksheet.');
        }
      }
    }
    if (extracted.length) {
      sparseRows.set(r, extracted);
    }
  }

  if (!maxRow || !maxCol) {
    throw new Error('Choose a smaller, nonempty first worksheet.');
  }

  const materialize = r => {
    const values = new Array(maxCol).fill('');
    const entries = sparseRows.get(r);
    if (entries) {
      for (const [col, text] of entries) {
        if (col <= maxCol) values[col - 1] = text;
      }
    }
    return values;
  };

  const headers = materialize(1);
  const rows = Array.from({ length: maxRow - 1 }, (_, i) => materialize(i + 2));
  return validate(headers, rows, { spreadsheet: true });
}

export function createConverter({
  workerUrl,
  wasmUrl,
  fetchImpl = (...args) => fetch(...args),
  createWorker = url => new Worker(url),
  createDuckDB = worker => new AsyncDuckDB(new VoidLogger(), worker),
}) {
  async function database(work) {
    let wasmBytes;
    try {
      const response = await fetchImpl(wasmUrl);
      if (!response || !response.ok) {
        throw new Error('HTTP ' + (response?.status ?? 'error'));
      }
      wasmBytes = await response.arrayBuffer();
    } catch {
      throw appError('Could not download the DuckDB engine. Check your connection and try again.');
    }

    const moduleUrl = URL.createObjectURL(new Blob([wasmBytes], { type: 'application/wasm' }));
    let worker;
    try {
      worker = createWorker(workerUrl);
    } catch {
      URL.revokeObjectURL(moduleUrl);
      throw appError('Could not start the DuckDB engine. Check your connection and try again.');
    }

    let workerFailed = false;
    let rejectWorkerError;
    const workerError = new Promise((_, reject) => {
      rejectWorkerError = reject;
    });
    workerError.catch(() => {});
    const onWorkerError = event => {
      workerFailed = true;
      event?.preventDefault?.();
      rejectWorkerError(appError('Could not start the DuckDB engine. Check your connection and try again.'));
    };
    worker.addEventListener?.('error', onWorkerError);
    worker.addEventListener?.('messageerror', onWorkerError);

    const db = createDuckDB(worker);
    try {
      await Promise.race([db.instantiate(moduleUrl), workerError]);
      const connection = await Promise.race([db.connect(), workerError]);
      await Promise.race([connection.query("SET memory_limit='384MB'"), workerError]);
      return await Promise.race([work(db, connection), workerError]);
    } finally {
      worker.removeEventListener?.('error', onWorkerError);
      worker.removeEventListener?.('messageerror', onWorkerError);
      if (!workerFailed) {
        try {
          await db.terminate();
        } catch {
          // Ensure termination errors never mask the real error.
        }
      }
      worker.terminate?.();
      URL.revokeObjectURL(moduleUrl);
    }
  }

  async function readColumnar(file, extension) {
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const delimited = extension !== 'parquet';
    let bytes = rawBytes;
    let delimiter = ',';
    let headerColCount = 0;
    if (delimited) {
      assertUtf8Bytes(rawBytes);
      bytes = stripUtf8Bom(rawBytes);
      delimiter = detectHeaderDelimiter(bytes, extension);
      headerColCount = parseHeaderColumnCount(bytes, delimiter);
      if (!headerColCount) {
        throw appError('Use a nonempty table of up to 256 columns, 500,000 rows and 3 million cells.');
      }
      if (headerColCount > 256) {
        throw appError('Use at most 256 columns.');
      }
    }
    try {
      return await database(async (db, connection) => {
        // Only fixed local filenames, generated column names and allowlisted delimiters enter SQL.
        await db.registerFileBuffer('input.dat', bytes);
        const start = delimited ? 1 : 0;
        let fields;
        let limit;
        if (delimited) {
          const sqlDelim = SQL_DELIMITERS[delimiter] ?? "','";
          const colSpec = '{' + Array.from({ length: headerColCount }, (_, i) => "'c" + i + "':'VARCHAR'").join(',') + '}';
          limit = Math.min(500000, Math.floor(MAX_CELLS / headerColCount)) + start;
          // Materialize into a temp table so late CSV errors fail instead of returning partial chunks.
          await connection.query(
            "CREATE TEMP TABLE raw_input AS SELECT * FROM read_csv('input.dat', auto_detect=false, header=false, columns=" +
            colSpec + ', delim=' + sqlDelim + ', quote=\'"\', escape=\'"\', strict_mode=true) LIMIT ' + (limit + 1),
          );
          const schema = await connection.query('SELECT * FROM raw_input LIMIT 0');
          fields = schema.schema.fields;
        } else {
          // Format typed cells before Arrow can expose time units, epoch counts or
          // decimal buffers in place of the values the user sees in the table.
          const schema = await connection.query("SELECT COLUMNS(*)::VARCHAR FROM read_parquet('input.dat') LIMIT 0");
          fields = schema.schema.fields;
          if (!fields.length) {
            throw appError('Use a nonempty table of up to 256 columns, 500,000 rows and 3 million cells.');
          }
          if (fields.length > 256) throw appError('Use at most 256 columns.');
          limit = Math.min(500000, Math.floor(MAX_CELLS / fields.length));
          await connection.query(
            "CREATE TEMP TABLE raw_input AS SELECT COLUMNS(*)::VARCHAR FROM read_parquet('input.dat') LIMIT " + (limit + 1),
          );
        }
        const countArrow = await connection.query('SELECT COUNT(*)::BIGINT AS row_count FROM raw_input');
        const expectedRows = Number(countArrow.getChildAt(0).get(0));
        if (expectedRows > limit) throw appError('Use at most 500,000 rows and 3 million cells.');
        const arrow = await connection.query('SELECT * FROM raw_input');
        if (arrow.numRows !== expectedRows) {
          throw appError('Could not read all rows from this table.');
        }
        const columns = fields.map((_, i) => arrow.getChildAt(i));
        const row = i => columns.map(col => flat(col.get(i)));
        const headers = delimited ? (arrow.numRows ? row(0).map(name => name.trim()) : []) : fields.map(field => field.name);
        const rows = arrow.numRows > start
          ? Array.from({ length: arrow.numRows - start }, (_, i) => row(i + start))
          : [];
        return validate(headers, rows);
      });
    } catch (error) {
      throw formatDuckDbError(error, extension);
    }
  }

  async function readFormat(file) {
    const extension = file.name.split('.').at(-1).toLowerCase();
    const large = ['csv', 'tsv', 'parquet'].includes(extension);
    if (file.size > (large ? 64 : 16) * 1024 ** 2) throw new Error('File exceeds the selected format limit.');
    if (extension === 'json') {
      const records = parseJsonRecords(await file.text());
      const headers = [...new Set(records.flatMap(row => Object.keys(row)))];
      if (headers.length * records.length > MAX_CELLS) throw new Error('Use at most 3 million cells.');
      return validate(headers, records.map(row => headers.map(name => Object.hasOwn(row, name) ? flat(row[name]) : '')));
    }
    if (extension === 'xlsx') return spreadsheet(file);
    if (!large) throw new Error('Choose CSV, TSV, XLSX, JSON or Parquet.');
    if (extension === 'parquet' || file.size > 16 * 1024 ** 2) return readColumnar(file, extension);
    try {
      return await readTable(file);
    } catch (error) {
      if (error.message.includes('100,000 rows')) return readColumnar(file, extension);
      throw error;
    }
  }

  async function encode(table, extension) {
    const { headers, rows } = table;
    switch (extension) {
      case 'xlsx': {
        if (headers.length * rows.length > 300000) throw new Error('Choose at most 300,000 cells for Excel output.');
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Data');
        sheet.addRow(headers);
        sheet.addRows(rows);
        return new Blob([await workbook.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      }
      case 'tsv':
        return new Blob([serializeDelimited(headers, rows, '\t')], { type: 'text/tab-separated-values' });
      case 'json': {
        const records = rows.map(row => Object.fromEntries(headers.map((name, i) => [name, row[i]])));
        return new Blob([JSON.stringify(records)], { type: 'application/json' });
      }
      case 'parquet':
        try {
          return await database(async (db, connection) => {
            const vectors = headers.map((_, j) => vectorFromArray(rows.map(row => row[j]), new Utf8()));
            // Use generated Arrow names to avoid object-key reordering (e.g. a header called "1").
            const arrow = new Table(Object.fromEntries(vectors.map((vector, i) => ['field' + i, vector])));
            await connection.insertArrowTable(arrow, { name: 'measurements' });
            const fields = headers.map((name, i) => 'field' + i + ' AS "' + name.replaceAll('"', '""') + '"');
            await connection.query("COPY (SELECT " + fields.join(', ') + " FROM measurements) TO 'table.parquet' (FORMAT parquet)");
            return new Blob([await db.copyFileToBuffer('table.parquet')], { type: 'application/vnd.apache.parquet' });
          });
        } catch (error) {
          if (error?.isAppError) throw error;
          if (/out of memory|memory limit/i.test(String(error?.message ?? ''))) {
            throw appError('Table exceeds browser memory limit. Try a smaller file.');
          }
          throw appError('Could not create the Parquet file. Try again or choose another format.');
        }
      default:
        throw new Error('Unsupported format.');
    }
  }

  async function analyze(table, { format }) {
    const { headers, rows } = table;
    const extension = format.toLowerCase();
    const converted = extension === 'csv' ? null : { extension, blob: await encode(table, extension) };
    return {
      headers,
      rows,
      converted,
      stats: { Rows: rows.length, Columns: headers.length, Format: format },
      note: 'Values are converted to text to preserve identifiers. Null values become empty fields. Spreadsheet styles and formulas are not transferred.',
    };
  }

  return { readFormat, analyze };
}
