import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '@neurodesk/datascience-core/table';
import { analyze } from '../src/analysis.js';

test('nodes named NA are preserved while blank endpoints and self-loops are counted as skipped', () => {
  const borders = parseTable('country_code,country_border_code\nNA,ZA\nNA,BW\nZA,BW\nIS,\nZA,ZA');
  const result = analyze(borders, { source: 'country_code', destination: 'country_border_code' });
  const degrees = Object.fromEntries(result.rows.map(([node, degree]) => [node, degree]));
  assert.equal(result.stats.Nodes, 3);
  assert.equal(result.stats.Edges, 3);
  assert.equal(result.stats['Skipped rows'], 2);
  assert.equal(degrees.NA, 2);
  assert.match(result.note, /NA are kept as node names/);
});

test('spaces around edge-list node names are trimmed before building the graph', () => {
  const spaced = parseTable('Source,Target\nNED, ROBERT\nROBERT, JON\nNED, JON');
  const result = analyze(spaced, { source: 'Source', destination: 'Target' });
  const degrees = Object.fromEntries(result.rows.map(([node, degree]) => [node, degree]));
  assert.equal(result.stats.Nodes, 3);
  assert.equal(result.stats.Edges, 3);
  assert.equal(degrees.ROBERT, 2);
  assert.equal(degrees.NED, 2);
  assert.match(result.note, /spaces were trimmed/);
});
