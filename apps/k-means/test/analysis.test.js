import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';
import { iterationLimitTable } from './iteration-limit.js';

test('deterministic clusters give original-unit centres and reject excess k', () => {
  const table = parseTable('x,y\n0,0\n0,2\n10,10\n10,12\nNA,10');
  const params = { features: ['x', 'y'], standardize: true, k: 2 };
  const result = analyze(table, params);
  assert.equal(result.details.converged, true);
  assert.deepEqual(result.rows.map(row => row[0]), [1, 1, 2, 2, null]);
  assert.deepEqual(result.details.table.rows, [[1, 2, 0, 1], [2, 2, 10, 11]]);
  assert.throws(() => analyze(parseTable('x,y\n1,1\n1,1'), params), /distinct/);
});

test('the iteration limit returns a flagged partition with matching sizes, means and inertia', () => {
  const { features, values, csv } = iterationLimitTable();
  const table = parseTable(csv);
  const result = analyze(table, { features, k: 6, standardize: true });
  assert.equal(result.details.converged, false);
  assert.equal(result.stats.Iterations, 100);
  assert.match(result.note, /provisional/);
  let inertia = 0;
  for (const [id, size, ...centre] of result.details.table.rows) {
    const members = result.rows.filter(row => row[0] === id);
    assert.equal(size, members.length);
    for (let j = 0; j < features.length; j++) {
      const average = members.reduce((sum, row) => sum + Number(row[j + 1]), 0) / size;
      assert.ok(Math.abs(average - centre[j]) < 1e-12);
      const mean = values.reduce((sum, row) => sum + row[j], 0) / values.length;
      const variance = values.reduce((sum, row) => sum + (row[j] - mean) ** 2, 0) / (values.length - 1);
      inertia += members.reduce((sum, row) => sum + (Number(row[j + 1]) - average) ** 2, 0) / variance;
    }
  }
  assert.ok(Math.abs(result.details.inertia - inertia) < 1e-8);
});
