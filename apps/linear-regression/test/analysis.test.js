import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('least squares retains row alignment and rejects singular predictors', () => {
  const fit = text => analyze(parseTable(text), { x: 'x', y: 'y' });
  const result = fit('x,y\n1,3\n2,\n3,7\n4,9');
  assert.equal(result.stats.Slope, 2);
  assert.ok(Math.abs(result.stats.Intercept - 1) < 1e-12);
  assert.equal(result.stats['R²'], 1);
  assert.deepEqual(result.rows[1], [null, null, '2', '']);
  assert.equal(fit('x,y\n1,3\n2,3').stats['R²'], null);
  assert.throws(() => fit('x,y\n1,3\n1,4'), /predictor/);
});
