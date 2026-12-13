import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeDelimited } from '@neurodesk/genomics-core/tables';
import { defaultsFor, measurements, parseTable, readTable } from '../src/table.js';
import { describe } from '../src/statistics.js';

test('UTF-8 BOM, quoted commas, embedded CRLF, escaped quotes and identifiers survive import', async () => {
  const sample = '\ufeffid,comment,reading\r\n0001,"a,b\r\n""ok""",1.5e-2\r\n0002,=1+1,N/A\r\n';
  const table = await readTable(new File([sample], 'sample.CSV'));
  assert.deepEqual(table.rows[0], ['0001', 'a,b\r\n"ok"', '1.5e-2']);
  assert.equal(table.columns[2].missing, 1);
  assert.deepEqual(measurements(table, ['reading']), { positions: [0], data: [[0.015]] });
  assert.match(serializeDelimited(table.headers, table.rows), /0002,'=1\+1,N\/A/);
});

test('incomplete, ambiguous and oversized input is rejected without silent truncation', async () => {
  for (const value of ['', 'header\n', 'x,x\n1,2', ',x\n1,2', 'a,b\n1', 'a,b\n"abc,1', 'x\n1\0']) {
    assert.throws(() => parseTable(value));
  }
  assert.throws(() => parseTable('x\n' + '0\n'.repeat(100001)), /100,000/);
  await assert.rejects(readTable({ size: 17 * 1024 * 1024 }), /16 MiB/);
  await assert.rejects(readTable(new File([Uint8Array.of(255)], 'bad.tsv')), /UTF-8/);
  await assert.rejects(readTable(new File(['x,y\n5" wide,1'], 'bad.csv')), /quotes near line 2/);
});

test('numeric values keep their spelling and type after spreadsheet-safe CSV export', () => {
  const original = parseTable('id,delta\nA,-.5\nB,+2\nC,-1.\nD,+2e-3');
  const exported = parseTable(serializeDelimited(original.headers, original.rows));
  assert.deepEqual(exported.rows, original.rows);
  assert.equal(exported.columns[1].numeric, true);
});

test('blank observations retain their positions and TSV text may contain inches', () => {
  const series = parseTable('x\n1\n\n3\n');
  assert.equal(series.columns[0].missing, 1);
  assert.deepEqual(measurements(series, ['x']).positions, [0, 2]);
  assert.deepEqual(parseTable('x,y\n1,2\n\n3,4').rows, [['1', '2'], ['3', '4']]);
  assert.deepEqual(parseTable('x\ty\n5" wide\t"one\ttwo"', '\t').rows, [['5" wide', 'one\ttwo']]);
  assert.throws(() => parseTable('x,y\n1,2\n\n""'), /line 4/);
  assert.deepEqual(parseTable('x\r\n1\n2\r3').rows, [['1'], ['2'], ['3']]);
});

test('defaults skip identifiers and bound feature count while explicit choices remain available', () => {
  const table = parseTable('id,recordID,code,value,other\n1,10,007,3,4\n2,20,008,5,6');
  const schema = { features: { maximum: 1 } };
  assert.deepEqual(defaultsFor(table.columns, schema).features, ['value']);
  assert.deepEqual(defaultsFor(table.columns, schema, { features: ['code'] }).features, ['code']);
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }), { x: 'value', y: 'other' });
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }, { y: 'value' }), { x: 'other', y: 'value' });
  const columns = parseTable('patient.id,PATIENTID,index,group,score\n1,11,1,0,2\n2,12,2,0,3').columns;
  assert.deepEqual(defaultsFor(columns, { group: {}, column: {} }), { group: 'group', column: 'score' });
  assert.deepEqual(defaultsFor(columns, { group: {}, column: {} }, { column: 'group' }), { group: 'score', column: 'group' });
  const oneMeasure = parseTable('id,score\n1,0\n2,0').columns;
  assert.deepEqual(defaultsFor(oneMeasure, { group: {}, column: {} }), { group: 'id', column: 'score' });
});

test('text, missing and numeric data have different semantics', () => {
  assert.deepEqual(defaultsFor([], { group: {}, column: {} }), { group: undefined, column: undefined });
  const table = parseTable('name\tx\ty\tempty\nA\t0\t1\tNA\nB\t3\t-1.5\t\nB\tNaN\t4\tnull\n', '\t');
  assert.deepEqual(table.columns.map(column => column.numeric), [false, true, true, false]);
  assert.deepEqual(defaultsFor(table.columns, { group: {}, column: {} }), { group: 'name', column: 'x' });
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }, { x: 'y' }), { x: 'y', y: 'x' });
  assert.throws(() => measurements(table, ['name']), /numeric/);
  assert.throws(() => measurements(table, ['x', 'x']), /different/);
  assert.throws(() => measurements(table, ['no such column']), /numeric/);
});

test('sample deviation and interpolated quartiles agree with a hand-computed series', () => {
  assert.deepEqual(describe([4, 2, 3, 1]), {
    mean: 2.5, sd: Math.sqrt(5 / 3), min: 1, q1: 1.75, median: 2.5, q3: 3.25, max: 4,
  });
  assert.equal(describe([12]).sd, null);
  assert.equal(describe([]).median, null);
});
