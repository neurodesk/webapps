import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('half-open bins include the maximum exactly once', () => {
  const histogram = text => analyze(parseTable(text), { column: 'x', bins: 2 });
  assert.deepEqual(histogram('x\n0\n1\n2\nNA').rows, [[0, 1, 1, 1 / 3], [1, 2, 2, 2 / 3]]);
  assert.deepEqual(histogram('x\n-1\n-1').rows, [[-1, -1, 2, 1]]);
  assert.throws(() => analyze(parseTable('x\n1'), { column: 'x', bins: 1.2 }), /bins/);
});
