import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('sample z-scores, zero ranges and untouched columns', () => {
  const input = parseTable('id,x,z\n001,1,4\n002,2,4\n003,3,NA');
  const result = analyze(input, { features: ['x', 'z'], method: 'z-score' });
  assert.deepEqual(result.details.scales[0], { column: 'x', offset: 2, scale: 1, observations: 3 });
  assert.deepEqual(result.rows, [['001', -1, 0], ['002', 0, 0], ['003', 1, 'NA']]);
  assert.deepEqual(analyze(input, { features: ['x'], method: 'min-max' }).rows[1], ['002', 0.5, '4']);
});
