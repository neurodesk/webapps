import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('Spearman uses midranks and listwise deletion, Pearson handles constant inputs', () => {
  const table = parseTable('x,y,z\n1,3,7\n1,2,7\n2,1,7\n9,9,NA');
  const result = analyze(table, { features: table.headers, method: 'Spearman' });
  assert.ok(Math.abs(result.rows[0][2] + Math.sqrt(3) / 2) < 1e-12);
  assert.equal(result.stats['Complete rows'], 3);
  assert.deepEqual(analyze(table, { features: table.headers, method: 'Pearson' }).rows[2], ['z', null, null, null]);
});
