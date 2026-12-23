import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationParametersSchema } from '@neurodesk/webapp-components/automation/parameters';
import { parseTable } from '../src/table.js';
import { resolveSettings, checkColumns, formatValidationIssue } from '../src/columns.js';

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

test('checkColumns rejects features overlapping target or group and attaches field metadata', () => {
  const table = parseTable('g,x,y,z\n1,2,3,4\n2,5,6,7');
  const targetSchema = { target: { type: 'string', description: 'Response column.' }, features: featureSchema };
  const targetSelectors = { target: { kind: 'number', prefer: ['y'] } };
  assert.throws(
    () => checkColumns(table, targetSchema, targetSelectors, { target: 'y', features: ['x', 'y'] }),
    error => error.field === 'features' && /Choose distinct columns: features cannot include y\./.test(error.message),
  );
  assert.throws(
    () => checkColumns(table, targetSchema, targetSelectors, { target: 'missing', features: ['x'] }),
    error => error.field === 'target' && /available column/.test(error.message),
  );

  const groupSchema = { group: { type: 'string', description: 'Group column.' }, features: featureSchema };
  const groupSelectors = { group: { kind: 'any', prefer: ['g'] } };
  assert.throws(
    () => checkColumns(table, groupSchema, groupSelectors, { group: 'g', features: ['x', 'g'] }),
    error => error.field === 'features' && /Choose distinct columns: features cannot include g\./.test(error.message),
  );
});

test('formatValidationIssue builds human-friendly field errors without raw schema dumps', () => {
  const schema = {
    features: { type: 'array', items: { type: 'string' }, minimum: 2, maximum: 3, description: 'Numeric feature names.' },
    clusters: { type: 'integer', minimum: 2, maximum: 20, description: 'Cluster count.' },
    rate: { type: 'number', minimum: 0.01, maximum: 1, description: 'Shrinkage step.' },
    method: { type: 'string', enum: ['Ward', 'Complete'], description: 'Linkage rule.' },
  };
  const labels = { clusters: 'Clusters', rate: 'Learning rate', method: 'Linkage' };
  const validator = operationParametersSchema(schema);
  const parseFirst = input => formatValidationIssue(validator.safeParse(input).error.issues[0], schema, key => labels[key]);

  const tooFew = parseFirst({ features: ['x'], clusters: 3, rate: 0.1, method: 'Ward' });
  assert.equal(tooFew.field, 'features');
  assert.equal(tooFew.message, 'Select at least 2 numeric features.');

  const singleSchema = { features: { type: 'array', items: { type: 'string' }, minimum: 1, maximum: 32, description: 'Predictors.' } };
  const singleIssue = operationParametersSchema(singleSchema).safeParse({ features: [] }).error.issues[0];
  const singleError = formatValidationIssue(singleIssue, singleSchema);
  assert.equal(singleError.field, 'features');
  assert.equal(singleError.message, 'Select at least 1 numeric feature.');

  const tooMany = parseFirst({ features: ['a', 'b', 'c', 'd'], clusters: 3, rate: 0.1, method: 'Ward' });
  assert.equal(tooMany.field, 'features');
  assert.equal(tooMany.message, 'Select at most 3 numeric features.');

  const lowClusters = parseFirst({ features: ['a', 'b'], clusters: 1, rate: 0.1, method: 'Ward' });
  assert.equal(lowClusters.field, 'clusters');
  assert.equal(lowClusters.message, 'Enter a value between 2 and 20 for Clusters.');

  const nonIntClusters = parseFirst({ features: ['a', 'b'], clusters: 2.5, rate: 0.1, method: 'Ward' });
  assert.equal(nonIntClusters.field, 'clusters');
  assert.equal(nonIntClusters.message, 'Enter a whole number between 2 and 20 for Clusters.');

  const nanRate = parseFirst({ features: ['a', 'b'], clusters: 3, rate: Number.NaN, method: 'Ward' });
  assert.equal(nanRate.field, 'rate');
  assert.equal(nanRate.message, 'Enter a value between 0.01 and 1 for Learning rate.');

  const badMethod = parseFirst({ features: ['a', 'b'], clusters: 3, rate: 0.1, method: 'Invalid' });
  assert.equal(badMethod.field, 'method');
  assert.equal(badMethod.message, 'Choose a valid option for Linkage.');

  for (const error of [tooFew, singleError, tooMany, lowClusters, nonIntClusters, nanRate, badMethod]) {
    assert.doesNotMatch(error.message, /Too small|Too big|Invalid input|Invalid option|expected array/);
  }
});
