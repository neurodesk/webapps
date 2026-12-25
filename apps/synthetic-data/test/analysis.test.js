import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('plot includes both groups when row count hits the display sample stride', () => {
  const empty = { headers: [], rows: [], columns: [] };
  const result = analyze(empty, { rows: 5999, rho: 0.6, shift: 1, seed: 42 });
  assert.equal(result.rows.length, 5999);
  assert.equal(result.plot.points.length, 3000);
  const groupA = result.plot.points.filter(p => p[2] === 0).length;
  const groupB = result.plot.points.filter(p => p[2] === 1).length;
  assert.ok(groupA > 1200 && groupB > 1200, `expected both groups plotted, got A=${groupA} B=${groupB}`);
});

test('loading a reference table adds a numeric distribution comparison without altering generated rows', () => {
  const empty = { headers: [], rows: [], columns: [] };
  const ref = parseTable('name,age,fare\nAlice,22,7.25\nBob,38,71.28\nCara,26,7.92\nDan,35,53.1');
  const withoutRef = analyze(empty, { rows: 20, rho: 0.5, shift: 1, seed: 7 });
  const withRef = analyze(ref, { rows: 20, rho: 0.5, shift: 1, seed: 7 });

  assert.deepEqual(withRef.rows, withoutRef.rows);
  assert.equal(withoutRef.details, undefined);
  assert.equal(withRef.stats['Reference rows'], 4);
  assert.ok(withRef.details?.table, 'expected comparison summary table');
  assert.equal(withRef.details.table.headers[0], 'Source');
  const columns = withRef.details.table.rows.map(([source, column]) => `${source}:${column}`);
  assert.deepEqual(columns, ['Generated:x', 'Generated:y', 'Reference:age', 'Reference:fare']);
  const ageRow = withRef.details.table.rows.find(([, col]) => col === 'age');
  assert.equal(ageRow[2], 4);
  assert.ok(Math.abs(ageRow[3] - 30.25) < 1e-12);
});
