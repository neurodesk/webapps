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

test('multi-start k-means++ avoids outlier singleton traps and exposes inertia', () => {
  // Three clusters of 60 rows each plus two moderate outliers.
  // Farthest-first starts on the outliers and creates singleton clusters with higher inertia,
  // whereas multi-start k-means++ finds the true 3-cluster minimum.
  const rows = ['x,y'];
  const centres = [[0, 0], [10, 0], [5, 10]];
  for (const [cx, cy] of centres) {
    for (let i = 0; i < 60; i++) {
      const dx = ((i % 6) - 2.5) * 0.1;
      const dy = (Math.floor(i / 6) - 4.5) * 0.1;
      rows.push(`${cx + dx},${cy + dy}`);
    }
  }
  rows.push('16,12', '-6,12');
  const table = parseTable(rows.join('\n'));
  const result = analyze(table, { features: ['x', 'y'], k: 3, standardize: false });
  assert.equal(result.details.converged, true);
  assert.equal(result.stats.Inertia, result.details.inertia);
  const sizes = result.details.table.rows.map(r => r[1]).sort((a, b) => a - b);
  assert.ok(sizes[0] >= 55, `expected balanced clusters instead of singletons, got ${sizes.join('/')}`);
  assert.equal(result.details.singletonClusters, 0);
  assert.doesNotMatch(result.note, /single row/);
});

test('genuinely isolated singleton cluster is flagged in stats details and note', () => {
  // With k=3 on two tight clusters plus one very far point (1000, 1000), the optimal
  // 3-cluster partition assigns the outlier its own cluster.
  const rows = ['x,y'];
  for (let i = 0; i < 20; i++) {
    rows.push(`${i * 0.01},${(i % 4) * 0.01}`);
    rows.push(`${10 + i * 0.01},${(i % 4) * 0.01}`);
  }
  rows.push('1000,1000');
  const table = parseTable(rows.join('\n'));
  const result = analyze(table, { features: ['x', 'y'], k: 3, standardize: false });
  assert.equal(result.details.singletonClusters, 1);
  assert.match(result.note, /1 cluster contains a single row/);
});

test('reports per-restart progress and records restart count', () => {
  const table = parseTable('x,y\n0,0\n0,1\n10,10\n10,11');
  const updates = [];
  const result = analyze(table, { features: ['x', 'y'], k: 2, standardize: false }, [], (fraction, message) => {
    updates.push({ fraction, message });
  });
  assert.equal(result.details.restarts, 10);
  assert.equal(updates.length, 10);
  assert.match(updates[0].message, /Clustering start 1 of 10/);
  assert.match(updates[9].message, /Clustering start 10 of 10/);
});
