import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('a pivot aggregates duplicate cells and leaves unobserved combinations blank', () => {
  const table = parseTable('g,t,v\nA,1,2\nB,2,0\nA,1,4\nA,2,NA');
  const result = analyze(table, { group: 'g', across: 't', column: 'v', summary: 'Mean' });
  assert.deepEqual(result.headers, ['g', '1', '2']);
  assert.deepEqual(result.rows, [['A', 3, null], ['B', null, 0]]);
  assert.equal(result.stats.Excluded, 1);
});

test('pivot reports excluded NA category rows and includes them when literalCategories is enabled', () => {
  const table = parseTable('continent,type,elevation\nNA,small,500\nNA,large,700\nEU,small,200\n,small,100\nEU,large,NA');
  const standard = analyze(table, { group: 'continent', across: 'type', column: 'elevation', summary: 'Count' });
  assert.deepEqual(standard.rows, [['EU', 1]]);
  assert.equal(standard.stats.Excluded, 4);
  assert.match(standard.note, /2 had NA, N\/A, NaN, null or \? in continent or type/);

  const literal = analyze(table, {
    group: 'continent',
    across: 'type',
    column: 'elevation',
    summary: 'Count',
    literalCategories: true,
  });
  assert.deepEqual(literal.headers, ['continent', 'small', 'large']);
  assert.deepEqual(literal.rows, [['NA', 1, 1], ['EU', 1, null]]);
  assert.equal(literal.stats.Excluded, 2);

  const literalMean = analyze(table, {
    group: 'continent',
    across: 'type',
    column: 'elevation',
    summary: 'Mean',
    literalCategories: true,
  });
  assert.deepEqual(literalMean.rows, [['NA', 500, 700], ['EU', 200, null]]);
  assert.equal(literalMean.stats.Excluded, 2);

  const twoCol = parseTable('continent,type\nNA,small\nEU,small\nNA,large');
  const literalTwoCol = analyze(twoCol, {
    group: 'continent',
    across: 'type',
    column: 'continent',
    summary: 'Count',
    literalCategories: true,
  });
  assert.deepEqual(literalTwoCol.headers, ['continent', 'small', 'large']);
  assert.deepEqual(literalTwoCol.rows, [['NA', 1, 1], ['EU', 1, null]]);
  assert.equal(literalTwoCol.stats.Excluded, 0);
});
