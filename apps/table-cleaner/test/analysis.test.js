import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('trimming precedes missing and duplicate filtering and preserves quoted data', () => {
  const table = parseTable('RecordId,Name\n001," A,B "\n001,"A,B"\n002,NA\n003,C\n');
  const result = analyze(table, { trim: true, deduplicate: true, dropMissing: true, normalizeHeaders: true });
  assert.deepEqual(result.headers, ['record_id', 'name']);
  assert.deepEqual(result.rows, [['001', 'A,B'], ['003', 'C']]);
  assert.equal(table.rows[0][1], ' A,B ');
  assert.throws(() => analyze(parseTable('aB,a_b\n1,2'), { normalizeHeaders: true }), /duplicate/);
});
