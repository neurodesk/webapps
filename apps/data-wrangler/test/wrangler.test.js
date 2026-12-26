import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('Equals compares numbers on numeric columns and trimmed text on text columns without matching blanks', () => {
  const weather = parseTable('station,PRCP,mag\nA,   0,2\nB,  12,2.0\nC,    ,2.5\nD,NA,2\nE, 0.0,3');
  const zeroPrcp = analyze(weather, {
    column: 'PRCP',
    filter: 'Equals',
    value: '0',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'mag',
    newName: 'derived',
  });
  assert.equal(zeroPrcp.stats.Kept, 2);
  assert.equal(zeroPrcp.stats.Filtered, 3);
  assert.deepEqual(zeroPrcp.rows.map(row => row[0]), ['A', 'E']);

  const magTwo = analyze(weather, {
    column: 'mag',
    filter: 'Equals',
    value: '2.0',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'PRCP',
    newName: 'derived',
  });
  assert.equal(magTwo.stats.Kept, 3);
  assert.deepEqual(magTwo.rows.map(row => row[0]), ['A', 'B', 'D']);

  const spacedText = parseTable('code,x\n mb ,1\nml,2\nmb,3');
  const textEq = analyze(spacedText, {
    column: 'code',
    filter: 'Equals',
    value: 'mb',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'x',
    newName: 'derived',
  });
  assert.equal(textEq.stats.Kept, 2);
  assert.deepEqual(textEq.rows.map(row => row[1]), ['1', '3']);

  const bigIds = parseTable('tweet_id,x\n100000000000000001,1\n100000000000000002,2\n100000000000000003,3');
  const bigEq = analyze(bigIds, {
    column: 'tweet_id',
    filter: 'Equals',
    value: '100000000000000001',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'x',
    newName: 'derived',
  });
  assert.equal(bigEq.stats.Kept, 1);
  assert.deepEqual(bigEq.rows[0], ['100000000000000001', '1']);

  const zips = parseTable('zip,x\n02139,1\n2139,2\n10001,3');
  const zipEq = analyze(zips, {
    column: 'zip',
    filter: 'Equals',
    value: '02139',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'x',
    newName: 'derived',
  });
  assert.equal(zipEq.stats.Kept, 1);
  assert.deepEqual(zipEq.rows[0], ['02139', '1']);

  const wideFloats = parseTable('value\n9007199254740992.0\n9007199254740993.0\n9.007199254740993e15');
  const wideEq = analyze(wideFloats, {
    column: 'value',
    filter: 'Equals',
    value: '9007199254740992.0',
    sort: 'Original',
    rename: '',
    calculate: 'None',
    operand: 'value',
    newName: 'derived',
  });
  assert.equal(wideEq.stats.Kept, 1);
  assert.deepEqual(wideEq.rows, [['9007199254740992.0']]);
});
