import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '../src/table.js';
import { csvFiles } from '../src/csv.js';

test('cross-app CSV preserves exact labels and the download remains spreadsheet safe', async () => {
  const headers = ['id', '-type', 'contact', 'note'];
  const rows = [
    ['S1', '-/-', '+61 7 3365', 'text, with comma'],
    ['S2', '+/-', '=SUM(A1)', 'a "quote"'],
    ['S3', '+/+', '@lab', 'line\nbreak'],
    ['S4', '-.5', "'+1", ''],
  ];
  const { csv, transferCsv } = csvFiles(headers, rows, true);
  const output = parseTable(await csv.text());
  assert.equal(output.headers[1], "'-type");
  assert.deepEqual(output.rows.map(row => row[2]), ["'+61 7 3365", "'=SUM(A1)", "'@lab", "'+1"]);
  const transferred = parseTable(await transferCsv.text());
  assert.deepEqual(transferred.headers, headers);
  assert.deepEqual(transferred.rows, rows);
  assert.equal(csvFiles(headers, rows, false).transferCsv, undefined);
  assert.equal(csvFiles(['delta'], [['-.5'], ['+1']], true).transferCsv, undefined);
});
