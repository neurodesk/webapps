import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('distribution plots report excluded NA/? group rows and keep them when literalCategories is enabled', () => {
  const table = parseTable('root,size\na,1\na,2\na,4\n?,3\n?,4\n?,9\nNA,5\n,6\nb,8');
  const standard = analyze(table, { group: 'root', column: 'size', style: 'Box' });
  assert.equal(standard.stats.Groups, 2);
  assert.equal(standard.stats.Observations, 4);
  assert.equal(standard.stats.Excluded, 5);
  assert.match(standard.note, /4 had NA, N\/A, NaN, null or \? in root/);

  const literal = analyze(table, { group: 'root', column: 'size', style: 'Box', literalCategories: true });
  assert.equal(literal.stats.Groups, 4);
  assert.equal(literal.stats.Observations, 8);
  assert.equal(literal.stats.Excluded, 1);
  assert.deepEqual(literal.rows.map(r => r[0]), ['a', '?', 'NA', 'b']);
});
