import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('a rank-one centred dataset projects onto its first axis', () => {
  const project = text => analyze(parseTable(text), { features: ['x', 'y'], standardize: true });
  const result = project('x,y\n1,2\n2,4\n3,6');
  assert.ok(Math.abs(result.details.varianceFractions[0] - 1) < 1e-12);
  assert.ok(Math.abs(Math.abs(result.rows[0][0]) - Math.SQRT2) < 1e-12);
  assert.ok(result.rows.every(row => Math.abs(row[1]) < 1e-12));
  assert.throws(() => project('x,y\n1,1\n1,1\n1,1'), /variance/);
});
