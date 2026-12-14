import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('an extreme value on each side is flagged without removing missing rows', () => {
  const result = analyze(parseTable('x\n-10\n0\n1\nNA\n2\n3\n4\n20'), { column: 'x', factor: 1.5 });
  assert.equal(result.stats.Flagged, 2);
  assert.deepEqual(result.rows.map(row => row[0]), ['Low', 'Within', 'Within', null, 'Within', 'Within', 'Within', 'High']);
});
