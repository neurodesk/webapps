import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('empty groups, missing keys and the distinction between zero and missing', () => {
  const result = analyze(parseTable('g,x\nA,0\nA,4\nB,NA\n,6\n'), { group: 'g', column: 'x' });
  assert.deepEqual(result.rows[0].slice(0, 5), ['A', 2, 0, 2, Math.sqrt(8)]);
  assert.deepEqual(result.rows[1].slice(0, 5), ['B', 0, 1, null, null]);
  assert.equal(result.stats['No group'], 1);
});
