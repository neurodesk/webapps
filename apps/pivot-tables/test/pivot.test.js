import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('a pivot aggregates duplicate cells and leaves unobserved combinations blank', () => {
  const table = parseTable('g,t,v\nA,1,2\nB,2,0\nA,1,4\nA,2,NA');
  const result = analyze(table, { group: 'g', across: 't', column: 'v', summary: 'Mean' });
  assert.deepEqual(result.headers, ['g', '1', '2']);
  assert.deepEqual(result.rows, [['A', 3, null], ['B', null, 0]]);
});
