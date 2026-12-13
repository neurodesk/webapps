import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('forward fill skips the initial gap and never changes another column or the input', () => {
  const table = parseTable('x,y\n,0\n1,1\nNA,\n3,4\n100,5');
  const fill = method => analyze(table, { method, features: ['x'] });
  assert.deepEqual(fill('Forward fill').rows, [['', '0'], ['1', '1'], ['1', ''], ['3', '4'], ['100', '5']]);
  assert.deepEqual(fill('Median').rows[2], [3, '']);
  assert.equal(fill('Median').stats.Remaining, 1);
  assert.deepEqual(table.rows[2], ['NA', '']);
});
