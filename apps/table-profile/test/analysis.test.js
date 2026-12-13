import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('profiles raw identities, duplicate rows and missing cells', () => {
  const result = analyze(parseTable('label,value\nA,1\nA,1\nB,\n'));
  assert.equal(result.stats['Duplicate rows'], 1);
  assert.equal(result.stats['Missing cells'], 1);
  assert.deepEqual(result.rows[0].slice(0, 4), ['label', 'Text', 0, 2]);
  assert.deepEqual(result.rows[1].slice(0, 6), ['value', 'Numeric', 1, 1, 1, 0]);
});
