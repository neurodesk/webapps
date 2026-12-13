import ExcelJS from 'exceljs';
import { Table, Utf8, vectorFromArray } from 'apache-arrow';
import { AsyncDuckDB, VoidLogger } from '@duckdb/duckdb-wasm';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url';
import { readTable } from '@neurodesk/datascience-core/table';
import { serializeDelimited } from '@neurodesk/genomics-core/tables';

const wasm = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.30.0/dist/duckdb-mvp.wasm';
const maxCells = 3_000_000;

async function database(work) {
  const worker = new Worker(workerUrl);
  const db = new AsyncDuckDB(new VoidLogger(), worker);
  try {
    await db.instantiate(wasm);
    const connection = await db.connect();
    await connection.query("SET memory_limit='384MB'");
    return await work(db, connection);
  } finally {
    await db.terminate();
  }
}

function flat(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') throw new Error('Choose a single flat table without nested values.');
  return String(value);
}

function validate(headers, rows) {
  if (!headers.length || !rows.length || headers.length > 256 || rows.length > 500000 || headers.length * rows.length > maxCells) {
    throw new Error('Use a nonempty table of up to 256 columns, 500,000 rows and 3 million cells.');
  }
  if (headers.some(name => !name.trim() || name.length > 128 || /[\n\r\t]/.test(name)) ||
      new Set(headers.map(name => name.trim())).size !== headers.length) {
    throw new Error('Use unique, single-line column names of 1–128 characters.');
  }
  return { headers, rows, columns: headers.map(name => ({ name })) };
}

function spreadsheetCell(cell) {
  if (cell.formula && cell.result == null) throw new Error('Recalculate and save the workbook before converting formulas.');
  const value = cell.formula ? cell.result : cell.value;
  if (value?.error) return value.error;
  const display = value?.hyperlink ? value.text ?? value.hyperlink : value;
  if (display?.richText) return display.richText.map(run => run.text).join('');
  return flat(display);
}

async function spreadsheet(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());
  const sheet = workbook.worksheets[0];
  if (!sheet || !sheet.rowCount || sheet.columnCount > 256 || sheet.rowCount * sheet.columnCount > maxCells) {
    throw new Error('Choose a smaller, nonempty first worksheet.');
  }
  const read = i => Array.from({ length: sheet.columnCount }, (_, j) => spreadsheetCell(sheet.getRow(i).getCell(j+1)));
  return validate(read(1), Array.from({ length: sheet.rowCount - 1 }, (_, i) => read(i + 2)));
}

async function readColumnar(file, extension) {
  return database(async (db, connection) => {
    // Only fixed local filenames enter SQL. User filenames and values are never SQL expressions.
    await db.registerFileBuffer('input.dat', new Uint8Array(await file.arrayBuffer()));
    // Read the header as data so DuckDB cannot invent or de-duplicate names.
    const delimited = extension !== 'parquet';
    const source = delimited
      ? "read_csv('input.dat', header=false, all_varchar=true, delim=" + (extension === 'csv' ? "','" : "'\t'") + ')'
      : "read_parquet('input.dat')";
    // Format typed cells before Arrow can expose time units, epoch counts or
    // decimal buffers in place of the values the user sees in the table.
    const query = 'SELECT COLUMNS(*)::VARCHAR FROM ' + source + ' LIMIT ';
    const schema = await connection.query(query + '0');
    const fields = schema.schema.fields;
    if (fields.length > 256) throw new Error('Use at most 256 columns.');
    const start = delimited ? 1 : 0;
    const limit = Math.min(500000, Math.floor(maxCells / fields.length)) + start;
    const arrow = await connection.query(query + (limit + 1));
    if (arrow.numRows > limit) throw new Error('Use at most 500,000 rows and 3 million cells.');
    const columns = fields.map((_, i) => arrow.getChildAt(i));
    const row = i => columns.map(col => flat(col.get(i)));
    const headers = delimited ? row(0).map(name => name.trim()) : fields.map(field => field.name);
    const rows = Array.from({ length: arrow.numRows - start }, (_, i) => row(i + start));
    return validate(headers, rows);
  });
}

export async function readFormat(file) {
  const extension = file.name.split('.').at(-1).toLowerCase();
  const large = ['csv', 'tsv', 'parquet'].includes(extension);
  if (file.size > (large ? 64 : 16) * 1024 ** 2) throw new Error('File exceeds the selected format limit.');
  if (extension === 'json') {
    const records = JSON.parse(await file.text());
    if (!Array.isArray(records) || !records.length || records.some(r => !r || Array.isArray(r) || typeof r !== 'object')) {
      throw new Error('Use a JSON array of records.');
    }
    const headers = [...new Set(records.flatMap(row => Object.keys(row)))];
    if (headers.length * records.length > maxCells) throw new Error('Use at most 3 million cells.');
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
      return database(async (db, connection) => {
        const vectors = headers.map((_, j) => vectorFromArray(rows.map(row => row[j]), new Utf8()));
        // Use generated Arrow names to avoid object-key reordering (e.g. a header called "1").
        const arrow = new Table(Object.fromEntries(vectors.map((vector, i) => ['field' + i, vector])));
        await connection.insertArrowTable(arrow, { name: 'measurements' });
        const fields = headers.map((name, i) => 'field' + i + ' AS "' + name.replaceAll('"', '""') + '"');
        await connection.query("COPY (SELECT " + fields.join(', ') + " FROM measurements) TO 'table.parquet' (FORMAT parquet)");
        return new Blob([await db.copyFileToBuffer('table.parquet')], { type: 'application/vnd.apache.parquet' });
      });
    default:
      throw new Error('Unsupported format.');
  }
}

export async function analyze(table, { format }) {
  const { headers, rows } = table;
  const extension = format.toLowerCase();
  const converted = extension === 'csv' ? null : { extension, blob: await encode(table, extension) };
  return { headers, rows, converted, stats: { Rows: rows.length, Columns: headers.length, Format: format },
    note: 'Values are converted to text to preserve identifiers. Null values become empty fields. Spreadsheet styles and formulas are not transferred.' };
}
