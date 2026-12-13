import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('stack aligns headers in file order and distinguishes absent columns', () => {
  const first = { ...parseTable('id,x\n01,a'), filename: 'first.csv' };
  const second = { ...parseTable('x,id,y\nb,02,9'), filename: 'second.csv' };
  assert.throws(() => analyze(first, { mode: 'Strict' }, [second]), /Column sets differ/);
  const result = analyze(first, { mode: 'Union', track: true }, [second]);
  assert.deepEqual(result.headers, ['id', 'x', 'y', 'source_file']);
  assert.deepEqual(result.rows, [['01', 'a', '', 'first.csv'], ['02', 'b', '9', 'second.csv']]);
});
