import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { tableToIPC } from 'apache-arrow';
import ExcelJS from 'exceljs';
import duckdb from '@duckdb/duckdb-wasm/blocking';
import { serializeDelimited } from '@neurodesk/genomics-core/tables';
import {
  createConverter,
  detectHeaderDelimiter,
  formatDuckDbError,
  formatSpreadsheetDate,
  parseJsonRecords,
} from '../src/converter.js';

const { readFormat, analyze } = createConverter({ workerUrl: '', wasmUrl: '' });

// Real DuckDB-Wasm blocking adapter for testing readColumnar and Parquet round trips in Node.
function createNodeDuckDbConverter() {
  const require = createRequire(import.meta.url);
  const bundles = {
    mvp: { mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'), mainWorker: null },
    eh: { mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'), mainWorker: null },
  };
  return createConverter({
    workerUrl: 'node-duckdb',
    wasmUrl: 'node-duckdb',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }),
    createWorker: () => ({
      addEventListener() {},
      removeEventListener() {},
      terminate() {},
    }),
    createDuckDB: () => {
      let db;
      let dir;
      let conn;
      return {
        async instantiate() {
          dir = await mkdtemp(join(tmpdir(), 'fc-duckdb-'));
          db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
          await db.instantiate(() => {});
        },
        async connect() {
          conn = db.connect();
          return {
            async query(sql) {
              const rewritten = sql
                .replaceAll("'input.dat'", "'" + join(dir, 'input.dat').replaceAll('\\', '/').replaceAll("'", "''") + "'")
                .replaceAll("'table.parquet'", "'" + join(dir, 'table.parquet').replaceAll('\\', '/').replaceAll("'", "''") + "'");
              return conn.query(rewritten);
            },
            async insertArrowTable(table, options) {
              return conn.insertArrowFromIPCStream(tableToIPC(table, 'stream'), options);
            },
          };
        },
        async registerFileBuffer(name, bytes) {
          await writeFile(join(dir, name), bytes);
        },
        async copyFileToBuffer(name) {
          return new Uint8Array(await readFile(join(dir, name)));
        },
        async terminate() {
          conn?.close();
          db?.reset();
          if (dir) await rm(dir, { recursive: true, force: true });
        },
      };
    },
  });
}

function makeFile(name, content) {
  return new File([content], name);
}

async function workbookFile(name, build) {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Data');
  build(sheet, wb);
  const buffer = await wb.xlsx.writeBuffer();
  return new File([buffer], name);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = encoder.encode(name);
    const dataBytes = typeof content === 'string' ? encoder.encode(content) : content;
    const sum = crc32(dataBytes);
    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length;
  }
  const cdSize = centralParts.reduce((total, part) => total + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function handBuiltXlsxFile(name, sheetXml, stylesXml = '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf xfId="0"/></cellXfs></styleSheet>') {
  const zipBytes = buildStoredZip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['xl/styles.xml', stylesXml],
    ['xl/worksheets/sheet1.xml', sheetXml],
  ]);
  return makeFile(name, zipBytes);
}

test('JSON input preserves integer identifiers above 2^53 without rounding', async () => {
  const json = '[' +
    '{"objid":1237651758284999323,"ra":180.25,"flag":true,"note":null},' +
    '{"objid":1237651758284999326,"ra":180.5,"flag":false,"note":"ok"},' +
    '{"objid":1237651758284999348,"ra":-9007199254740993,"flag":true,"note":"neg"}' +
    ']';
  const table = await readFormat(makeFile('sdss_rows.json', json));
  assert.deepEqual(table.headers, ['objid', 'ra', 'flag', 'note']);
  assert.deepEqual(table.rows, [
    ['1237651758284999323', '180.25', 'true', ''],
    ['1237651758284999326', '180.5', 'false', 'ok'],
    ['1237651758284999348', '-9007199254740993', 'true', 'neg'],
  ]);
});

test('JSON fallback without reviver context.source preserves unsafe integers and ignores digits inside strings', () => {
  const json = '[{"id":1237651758284999323,"label":"quoted \\"1237651758284999326\\"","small":42,"dec":1.5}]';
  const records = parseJsonRecords(json, { useSource: false });
  assert.deepEqual(records, [{
    id: '1237651758284999323',
    label: 'quoted "1237651758284999326"',
    small: 42,
    dec: 1.5,
  }]);
});

test('JSON Lines input and single-line flat JSON records parse as flat tables while nested objects are refused', async () => {
  const ndjson = [
    '{"Name":"chevrolet","objid":1237651758284999323,"MPG":18}',
    '',
    '{"Name":"buick","objid":1237651758284999326,"MPG":15,"Origin":"USA"}',
  ].join('\n');
  const table = await readFormat(makeFile('cars_ndjson.json', ndjson));
  assert.deepEqual(table.headers, ['Name', 'objid', 'MPG', 'Origin']);
  assert.deepEqual(table.rows, [
    ['chevrolet', '1237651758284999323', '18', ''],
    ['buick', '1237651758284999326', '15', 'USA'],
  ]);

  const singleRow = await readFormat(makeFile('one_row.json', '{"a":1,"b":"ok"}'));
  assert.deepEqual(singleRow.headers, ['a', 'b']);
  assert.deepEqual(singleRow.rows, [['1', 'ok']]);

  await assert.rejects(
    readFormat(makeFile('nested_object.json', '{"a":1,"meta":{"x":2}}')),
    /Choose a single flat table without nested values\./,
  );
  await assert.rejects(
    readFormat(makeFile('empty_object.json', '{}')),
    /Use a JSON array of records or JSON Lines\./,
  );
});

test('JSON with bare NaN or Infinity and malformed JSON report app messages instead of raw parser errors', async () => {
  await assert.rejects(
    readFormat(makeFile('cars_nan.json', '[{"Name":"car","Miles_per_Gallon": NaN}]')),
    error => {
      assert.match(error.message, /NaN and Infinity/);
      assert.doesNotMatch(error.message, /Unexpected token/);
      return true;
    },
  );
  await assert.rejects(
    readFormat(makeFile('broken.json', '[{"Name": "car",}]')),
    error => {
      assert.match(error.message, /Invalid JSON file/);
      assert.doesNotMatch(error.message, /Unexpected token/);
      return true;
    },
  );
  // A quoted "NaN" string is valid JSON and must still load normally.
  const ok = await readFormat(makeFile('valid_nan_string.json', '[{"Name":"NaN","Value":1}]'));
  assert.deepEqual(ok.rows, [['NaN', '1']]);
});

test('Excel trailing blank formatted columns and rows are trimmed, while internal blank headers name the cell', async () => {
  const trailing = await workbookFile('trailing_blanks.xlsx', sheet => {
    sheet.addRow(['X1', 'X2', 'Y1']);
    sheet.addRow([0.98, 514.5, 15.55]);
    sheet.addRow([0.90, 563.5, 20.84]);
    // Style two blank trailing columns and several blank trailing rows.
    for (let r = 1; r <= 6; r += 1) {
      for (let c = 4; c <= 5; c += 1) {
        sheet.getRow(r).getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
      }
    }
    sheet.getRow(5).getCell(1).numFmt = '0.00';
    sheet.getRow(6).getCell(2).value = '   ';
  });
  const table = await readFormat(trailing);
  assert.deepEqual(table.headers, ['X1', 'X2', 'Y1']);
  assert.deepEqual(table.rows, [
    ['0.98', '514.5', '15.55'],
    ['0.9', '563.5', '20.84'],
  ]);

  const titleRow = await workbookFile('title_row.xlsx', sheet => {
    sheet.addRow(['Quarterly report']);
    sheet.addRow(['id', 'value', 'note']);
    sheet.addRow(['1', '10', 'ok']);
  });
  await assert.rejects(
    readFormat(titleRow),
    error => {
      assert.match(error.message, /cell B1 is blank/);
      assert.match(error.message, /unique, single-line column names/);
      return true;
    },
  );
});

test('Excel formulas with cached empty string become empty cells even after styled blank cells, while uncalculated formulas are rejected', async () => {
  const cachedEmpty = await workbookFile('formula_blank.xlsx', sheet => {
    sheet.addRow(['zip', 'city', 'flag']);
    sheet.addRow(['00501', 'Holtsville', { formula: 'IF(B2="Holtsville","dup","")', result: 'dup' }]);
    sheet.addRow(['00544', 'Other', { formula: 'IF(B3="Holtsville","dup","")', result: '' }]);
  });
  const table = await readFormat(cachedEmpty);
  assert.deepEqual(table.headers, ['zip', 'city', 'flag']);
  assert.deepEqual(table.rows, [
    ['00501', 'Holtsville', 'dup'],
    ['00544', 'Other', ''],
  ]);

  // Self-closing styled blank cell (<c r="B2" s="0"/>) immediately before an empty-text formula.
  const styledBeforeFormula = handBuiltXlsxFile(
    'styled_blank_before_formula.xlsx',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="str"><v>a</v></c><c r="B1" t="str"><v>blank_col</v></c><c r="C1" t="str"><v>flag</v></c></row>' +
      '<row r="2"><c r="A2"><v>1</v></c><c r="B2" s="0"/><c r="C2" t="str"><f>IF(A2=1,"","x")</f><v></v></c></row>' +
      '</sheetData></worksheet>',
  );
  const styledTable = await readFormat(styledBeforeFormula);
  assert.deepEqual(styledTable.headers, ['a', 'blank_col', 'flag']);
  assert.deepEqual(styledTable.rows, [['1', '', '']]);

  // String-typed formula cell without any <v> element is uncalculated and must be rejected.
  const missingValueTag = handBuiltXlsxFile(
    'formula_missing_v.xlsx',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="str"><v>a</v></c><c r="B1" t="str"><v>flag</v></c></row>' +
      '<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="str"><f>IF(A2=1,"","x")</f></c></row>' +
      '</sheetData></worksheet>',
  );
  await assert.rejects(
    readFormat(missingValueTag),
    /Recalculate and save the workbook before converting formulas\./,
  );

  const uncalculated = await workbookFile('formula_uncalc.xlsx', sheet => {
    sheet.addRow(['a', 'b', 'sum']);
    sheet.addRow([1, 2, { formula: 'A2+B2' }]);
  });
  await assert.rejects(
    readFormat(uncalculated),
    /Recalculate and save the workbook before converting formulas\./,
  );
});

test('Excel dates, times, durations and invalid dates preserve values without silent truncation', async () => {
  const file = await workbookFile('airq_dates.xlsx', sheet => {
    sheet.addRow(['Date', 'Time', 'DateWithTime', 'TimeWithDate', 'Recorded', 'CO']);
    const row = sheet.addRow([
      new Date(Date.UTC(2004, 2, 10, 0, 0, 0)),
      new Date(Date.UTC(1899, 11, 30, 18, 0, 0)),
      new Date(Date.UTC(2024, 2, 10, 14, 35, 0)),
      new Date(Date.UTC(2024, 2, 10, 14, 35, 0)),
      new Date(Date.UTC(2004, 2, 10, 18, 30, 15)),
      2.6,
    ]);
    row.getCell(1).numFmt = 'dd/mm/yyyy';
    row.getCell(2).numFmt = '[$-410]hh\\.mm\\.ss;@';
    row.getCell(3).numFmt = 'dd/mm/yyyy';
    row.getCell(4).numFmt = 'h:mm';
    row.getCell(5).numFmt = 'yyyy-mm-dd hh:mm:ss';
  });
  const table = await readFormat(file);
  assert.deepEqual(table.rows, [[
    '2004-03-10',
    '18:00:00',
    '2024-03-10 14:35:00',
    '2024-03-10 14:35:00',
    '2004-03-10 18:30:15',
    '2.6',
  ]]);

  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 30, 17, 59, 59, 999)), 'h:mm:ss'), '18:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 31, 6, 0, 0)), '[h]:mm:ss'), '30:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 31, 6, 0, 0)), 'h:mm:ss'), '06:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 29, 22, 30, 0)), '[h]:mm'), '-01:30:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 31, 1, 0, 0)), '[mm]:ss'), '25:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1899, 11, 31, 1, 0, 0)), '[s]'), '25:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1904, 0, 1, 18, 0, 0)), 'h:mm', { date1904: true }), '18:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(1904, 0, 1, 18, 0, 0)), 'h:mm', { date1904: false }), '1904-01-01 18:00:00');
  assert.equal(formatSpreadsheetDate(new Date(Date.UTC(2024, 2, 10, 14, 35, 0)), 'mm-dd-yy'), '2024-03-10 14:35:00');

  const invalidDateBook = handBuiltXlsxFile(
    'invalid_date.xlsx',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="str"><v>id</v></c><c r="B1" t="str"><v>when</v></c></row>' +
      '<row r="2"><c r="A2"><v>1</v></c><c r="B2" s="1"><v>99999999</v></c></row>' +
      '</sheetData></worksheet>',
    '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>',
  );
  await assert.rejects(
    readFormat(invalidDateBook),
    /Invalid date value in cell B2\./,
  );
  assert.throws(
    () => formatSpreadsheetDate(new Date(NaN), 'yyyy-mm-dd', { address: 'B2' }),
    /Invalid date value in cell B2\./,
  );
});

test('Merged Excel cells containing formulas resolve through the master cell', async () => {
  const merged = await workbookFile('merged_formula.xlsx', sheet => {
    sheet.addRow(['a', 'b', 'c']);
    sheet.addRow([2, { formula: 'A2*10', result: 20 }, null]);
    sheet.mergeCells('B2:C2');
  });
  const table = await readFormat(merged);
  assert.deepEqual(table.headers, ['a', 'b', 'c']);
  assert.deepEqual(table.rows, [['2', '20', '20']]);
});

test('Excel loading scales linearly across workbook sizes instead of quadratically', async () => {
  async function loadDuration(rowCount) {
    const file = await workbookFile('rows_' + rowCount + '.xlsx', sheet => {
      sheet.addRow(['id', 'code', 'name', 'lat', 'lon']);
      for (let i = 1; i <= rowCount; i += 1) {
        sheet.addRow([i, 'A' + i, 'Station ' + i, 10.5, 20.25]);
      }
    });
    const started = performance.now();
    const table = await readFormat(file);
    const elapsedMs = performance.now() - started;
    assert.equal(table.rows.length, rowCount);
    assert.deepEqual(table.rows[0], ['1', 'A1', 'Station 1', '10.5', '20.25']);
    assert.deepEqual(table.rows[rowCount - 1], [String(rowCount), 'A' + rowCount, 'Station ' + rowCount, '10.5', '20.25']);
    return elapsedMs;
  }
  const smallMs = await loadDuration(4000);
  const largeMs = await loadDuration(16000);
  const ratio = largeMs / Math.max(smallMs, 50);
  assert.ok(ratio < 9, 'Expected 4x larger workbook to scale linearly (<9x), got ' + ratio.toFixed(2) + 'x (' + Math.round(smallMs) + ' ms vs ' + Math.round(largeMs) + ' ms)');
});

test('Legacy .xls OLE2 content and corrupt .xlsx files produce app messages instead of raw JSZip errors', async () => {
  const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  await assert.rejects(
    readFormat(makeFile('Concrete_Data.xlsx', ole2)),
    error => {
      assert.match(error.message, /older binary Excel \(\.xls\)/);
      assert.doesNotMatch(error.message, /jszip/i);
      return true;
    },
  );

  await assert.rejects(
    readFormat(makeFile('corrupt.xlsx', 'not a zip file')),
    error => {
      assert.match(error.message, /Cannot read this \.xlsx file/);
      assert.doesNotMatch(error.message, /end of central directory/i);
      return true;
    },
  );
});

test('Header delimiter detection handles comma, semicolon and tab while ignoring quoted text', () => {
  assert.equal(detectHeaderDelimiter('id;ident;type;name;iso_country\n1;KLAX;large;LAX;US\n', 'csv'), ';');
  assert.equal(detectHeaderDelimiter('"a;b;c","d;e;f"\n1,2\n', 'csv'), ',');
  assert.equal(detectHeaderDelimiter('"a,b";"c,d";"e,f"\n1;2;3\n', 'csv'), ';');
  assert.equal(detectHeaderDelimiter('\uFEFF"id"\t"name, full"\t"score;raw"\n1\tA\t2\n', 'csv'), '\t');
  assert.equal(detectHeaderDelimiter('id\ta, b, c\td, e\n1\tx\ty\n', 'tsv'), '\t');
  assert.equal(detectHeaderDelimiter('single_column\n1\n', 'csv'), ',');
});

test('Large semicolon CSV (>100,000 rows) is read through DuckDB with detected semicolon delimiter', async () => {
  const converter = createNodeDuckDbConverter();
  const payload = 'id;code;label\n' + '1;A;ok\n'.repeat(100001);
  const table = await converter.readFormat(makeFile('big_semi.csv', payload));
  assert.deepEqual(table.headers, ['id', 'code', 'label']);
  assert.equal(table.rows.length, 100001);
  assert.deepEqual(table.rows[0], ['1', 'A', 'ok']);
  assert.deepEqual(table.rows[100000], ['1', 'A', 'ok']);
});

test('Large CSV reads late quoted fields completely and rejects late ragged rows, short headers and comment headers', async () => {
  const converter = createNodeDuckDbConverter();

  // Valid CSV whose first quoted field appears at row 90,001 must return all 100,001 rows.
  const lateQuoted = 'a,b\n' + '1,2\n'.repeat(90000) + '5,"x, y"\n' + '3,4\n'.repeat(10000);
  const parsed = await converter.readFormat(makeFile('late_quoted.csv', lateQuoted));
  assert.deepEqual(parsed.headers, ['a', 'b']);
  assert.equal(parsed.rows.length, 100001);
  assert.deepEqual(parsed.rows[90000], ['5', 'x, y']);

  // Ragged row late in a >16 MiB CSV must error with the line number instead of truncating.
  const wideRow = '1,' + 'x'.repeat(150) + '\n';
  const lateRagged = 'a,b\n' + wideRow.repeat(89999) + '1,2,3\n' + wideRow.repeat(25000);
  assert.ok(lateRagged.length > 16 * 1024 * 1024);
  await assert.rejects(
    converter.readFormat(makeFile('late_ragged.csv', lateRagged)),
    error => {
      assert.match(error.message, /near line 90001/);
      return true;
    },
  );

  // >16 MiB CSV starting with a shorter header than its rows must error, never skip header.
  const shortHeader = 'a,b\n' + ('1,' + 'x'.repeat(150) + ',extra\n').repeat(110000);
  assert.ok(shortHeader.length > 16 * 1024 * 1024);
  await assert.rejects(
    converter.readFormat(makeFile('short_header.csv', shortHeader)),
    /Cannot parse this CSV file near line 2/,
  );

  // >16 MiB CSV starting with a # comment line must error, never promote a data row to header.
  const commentHeader = '# comment\na,b\n' + wideRow.repeat(110000);
  assert.ok(commentHeader.length > 16 * 1024 * 1024);
  await assert.rejects(
    converter.readFormat(makeFile('comment_header.csv', commentHeader)),
    /Cannot parse this CSV file near line 2/,
  );
});

test('DuckDB failures on truncated Parquet, Latin-1 CSV and internal engine errors surface readable messages', async () => {
  const converter = createNodeDuckDbConverter();
  await assert.rejects(
    converter.readFormat(makeFile('trunc.parquet', new Uint8Array(64).fill(0x50))),
    error => {
      assert.match(error.message, /Cannot read this Parquet file/);
      assert.doesNotMatch(error.message, /_setThrew/);
      return true;
    },
  );

  // Over 16 MiB Latin-1 CSV routed through readColumnar must report a UTF-8 encoding error.
  const latin1Header = new TextEncoder().encode('id,city\n');
  const latin1Row = new Uint8Array([0x31, 0x2c, 0x4d, 0xfc, 0x6e, 0x63, 0x68, 0x65, 0x6e, 0x0a]);
  const bigLatin1 = new Uint8Array(16 * 1024 * 1024 + 64);
  bigLatin1.set(latin1Header, 0);
  bigLatin1.set(latin1Row, latin1Header.length);
  bigLatin1.fill(0x61, latin1Header.length + latin1Row.length);
  await assert.rejects(
    converter.readFormat(makeFile('latin1_big.csv', bigLatin1)),
    /Cannot decode this table\. Save it as UTF-8 CSV or TSV and try again\./,
  );

  assert.match(formatDuckDbError(new Error('_setThrew is not defined'), 'csv').message, /Cannot read this CSV file/);
  assert.doesNotMatch(formatDuckDbError(new Error('_setThrew is not defined'), 'csv').message, /_setThrew/);
  assert.match(formatDuckDbError(new Error('CSV Error on Line: 42 expected 5 values'), 'csv').message, /near line 42/);
  assert.match(formatDuckDbError(new Error('Invalid unicode byte sequence'), 'csv').message, /UTF-8/);
  assert.match(formatDuckDbError(new Error('Out of Memory Error'), 'parquet').message, /memory limit/);
});

test('Failed DuckDB WASM download and nested worker errors reject immediately with a retry message', async () => {
  const offlineConverter = createConverter({
    workerUrl: 'duckdb.worker.js',
    wasmUrl: 'https://example.invalid/duckdb-eh.wasm',
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  const table = { headers: ['a', 'b'], rows: [['1', '2']], columns: [{ name: 'a' }, { name: 'b' }] };
  await assert.rejects(
    offlineConverter.analyze(table, { format: 'Parquet' }),
    /Could not download the DuckDB engine\. Check your connection and try again\./,
  );

  const workerErrorConverter = createConverter({
    workerUrl: 'duckdb.worker.js',
    wasmUrl: 'https://example.invalid/duckdb-eh.wasm',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([0, 97, 115, 109]).buffer }),
    createWorker: () => {
      const listeners = new Map();
      return {
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        terminate() {},
        triggerError() {
          listeners.get('error')?.({ preventDefault() {} });
        },
      };
    },
    createDuckDB: worker => ({
      instantiate() {
        queueMicrotask(() => worker.triggerError());
        return new Promise(() => {});
      },
      terminate: async () => {},
    }),
  });
  await assert.rejects(
    workerErrorConverter.analyze(table, { format: 'Parquet' }),
    /Could not start the DuckDB engine\. Check your connection and try again\./,
  );
});

test('Ordinary table with text, integers, decimals, dates, blanks and quotes round-trips cell-by-cell across CSV, TSV, JSON, XLSX and Parquet', async () => {
  const converter = createNodeDuckDbConverter();
  const headers = ['id', 'label', 'count', 'value', 'date', 'note'];
  const rows = [
    ['007', 'Alpha', '42', '-0.5', '2024-03-10', 'plain text'],
    ['008', 'Beta, Jr.', '0', '+2.25', '2024-03-11', 'said "hello"'],
    ['009', 'Gamma', '1000', '3.14159', '2024-03-12', ''],
  ];
  const sourceCsv = serializeDelimited(headers, rows, ',');
  const initial = await converter.readFormat(makeFile('ordinary.csv', sourceCsv));
  assert.deepEqual(initial.headers, headers);
  assert.deepEqual(initial.rows, rows);

  for (const [format, ext] of [['TSV', 'tsv'], ['JSON', 'json'], ['XLSX', 'xlsx'], ['Parquet', 'parquet']]) {
    const out = await converter.analyze(initial, { format });
    assert.ok(out.converted?.blob, format + ' produced converted blob');
    const convertedFile = new File([await out.converted.blob.arrayBuffer()], 'roundtrip.' + ext);
    const back = await converter.readFormat(convertedFile);
    assert.deepEqual(back.headers, headers, format + ' headers match');
    assert.deepEqual(back.rows, rows, format + ' rows match cell-by-cell');
  }

  // CSV output path keeps headers and rows intact without an extra converted blob.
  const csvOut = await analyze(initial, { format: 'CSV' });
  assert.equal(csvOut.converted, null);
  assert.deepEqual(csvOut.headers, headers);
  assert.deepEqual(csvOut.rows, rows);
});
