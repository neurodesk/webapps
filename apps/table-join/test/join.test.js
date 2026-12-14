import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('a full join expands repeated keys, distinguishes leading zeroes and keeps unpaired missing keys', () => {
  const left = parseTable('id,m\n01,a\n01,b\n1,c\n,d');
  const right = parseTable('sample,m\n01,x\n01,y\n2,z\n,w');
  const options = { leftKey: 'id', rightKey: 'sample', join: 'Full' };
  const result = analyze(left, options, [right]);
  assert.deepEqual(result.headers, ['id', 'm', 'm_2']);
  assert.deepEqual(result.rows, [
    ['01', 'a', 'x'], ['01', 'a', 'y'], ['01', 'b', 'x'], ['01', 'b', 'y'],
    ['1', 'c', ''], ['', 'd', ''], ['2', '', 'z'], ['', '', 'w'],
  ]);
  assert.equal(result.stats['Unmatched left'], 2);
  assert.equal(result.stats['Unmatched right'], 2);
  assert.deepEqual(analyze(left, { ...options, join: 'Inner' }, [right]).rows, result.rows.slice(0, 4));
});

test('literal keys distinguish country codes from blanks', () => {
  const table = parseTable('country,x\nNA,2\nZA,4\n,6');
  const keys = { leftKey: 'country', rightKey: 'country', join: 'Inner' };
  assert.equal(analyze(table, keys, [table]).rows.length, 1);
  const result = analyze(table, { ...keys, literalKeys: true }, [table]);
  assert.deepEqual(result.rows.map(row => row[0]), ['NA', 'ZA']);
});
