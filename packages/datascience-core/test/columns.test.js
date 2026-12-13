import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTable } from '../src/table.js';
import { resolveSettings, checkColumns } from '../src/columns.js';

const featureSchema = { type: 'array', maximum: 32 };
const column = { type: 'string' };

test('the resolved response and likely IDs are excluded from default predictors', () => {
  const table = parseTable('subject_id,x,y,z\n007,3,1,0\n008,2,2,1');
  const schema = { target: column, features: featureSchema };
  const selectors = { target: { kind: 'number', prefer: ['y'] } };
  assert.deepEqual(resolveSettings(table, schema, selectors), { target: 'y', features: ['x', 'z'] });
  const options = resolveSettings(table, schema, selectors, { target: 'z' });
  assert.deepEqual(options.features, ['x', 'y']);
  assert.throws(() => checkColumns(table, schema, selectors, { ...options, features: ['x', 'x'] }), /distinct/);
});

test('rating columns are eligible for internal consistency and text ratings need no numeric features', () => {
  const schema = { first: column, second: column, features: featureSchema };
  const selectors = { first: { kind: 'any', prefer: ['x'] }, second: { kind: 'any', prefer: ['y'] } };
  for (const [values, features] of [['1,2\n2,3', ['x', 'y']], ['yes,no\nno,no', []]]) {
    const table = parseTable('x,y\n' + values);
    const settings = resolveSettings(table, schema, selectors);
    assert.deepEqual(settings, { first: 'x', second: 'y', features });
    checkColumns(table, schema, selectors, settings);
  }
});

test('defaults choose numeric operands, count text-only pivots and bound scatter groups', () => {
  const mixed = parseTable('participant,sex,age,weight\nP1,F,45,62\nP2,M,40,70');
  const text = parseTable('site,group\nHere,A\nThere,B');
  const operand = { kind: 'any', prefer: [], preferNumeric: true };
  const schema = { column, operand: column, calculate: { default: 'Add' } };
  const selectors = { column: operand, operand };
  assert.deepEqual(resolveSettings(mixed, schema, selectors), { column: 'age', operand: 'weight', calculate: 'Add' });
  assert.equal(resolveSettings(text, schema, selectors).calculate, 'None');
  const pivot = { column, summary: { default: 'Mean' } };
  assert.equal(resolveSettings(text, pivot, { column: operand }).summary, 'Count');
  const scatter = parseTable('height,weight\n' + Array.from({ length: 30 }, (_, i) => [150 + i, 55 + i].join(',')).join('\n'));
  const chart = { group: column, colour: { default: true } };
  const group = { kind: 'any', prefer: [], allowReuse: true };
  assert.equal(resolveSettings(scatter, chart, { group }).colour, false);
  assert.equal(resolveSettings(scatter, chart, { group }, { colour: true }).colour, true);
});

test('numeric feature counts are enforced before starting a worker', () => {
  const table = parseTable('x,y\n1,2\n3,4');
  const schema = { features: { type: 'array', minimum: 2, maximum: 32 } };
  assert.throws(() => checkColumns(table, schema, {}, { features: [] }), /between 2 and 32/);
});
