import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationParametersSchema } from '@neurodesk/webapp-components/automation/parameters';
import { parseTable } from '../src/table.js';
import {
  availableColumns,
  resolveSettings,
  checkColumns,
  formatValidationIssue,
  mergeTableFiles,
  reconcileTargetExclusion,
} from '../src/columns.js';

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

test('network selectors prefer Source/Target and fall back by node overlap instead of fewest distinct values', () => {
  const schema = { source: column, destination: column };
  const selectors = {
    source: { kind: 'any', prefer: ['source', 'from', 'src', 'node1', 'node_1', 'origin', 'u'], preferOverlap: true },
    destination: { kind: 'any', prefer: ['destination', 'target', 'to', 'dest', 'dst', 'node2', 'node_2', 'v'], overlapWith: 'source' },
  };
  const got = parseTable('Source,Target,Type,Weight,Season\nNED,ROBERT,Undirected,10,1\nROBERT,JON,Undirected,5,1');
  assert.deepEqual(resolveSettings(got, schema, selectors), { source: 'Source', destination: 'Target' });

  const unnamed = parseTable('season,kind,actor_a,actor_b,weight\n1,Undirected,Alice,Bob,3\n1,Undirected,Bob,Carol,4\n1,Undirected,Carol,Alice,2');
  const picked = resolveSettings(unnamed, schema, selectors);
  assert.deepEqual(new Set([picked.source, picked.destination]), new Set(['actor_a', 'actor_b']));
});

test('join key resolution skips row-number/generated columns and ranks preferred key names before match counts', () => {
  const left = parseTable('ident,type,name,iso_country\nA1,small,Alpha Airport,US\nA2,small,Beta Airport,AU');
  const right = parseTable('id,iso_country,name,continent\n1,US,United States,NA\n2,AU,Australia,OC');
  const schema = { leftKey: column, rightKey: column };
  const selectors = {
    leftKey: { kind: 'any', prefer: ['id'] },
    rightKey: { kind: 'right', prefer: ['id'] },
  };
  const resolved = resolveSettings(
    { ...left, secondary: [right.columns], sharedKeyMatches: { iso_country: 2, name: 0 } },
    schema,
    selectors,
  );
  assert.deepEqual(resolved, { leftKey: 'iso_country', rightKey: 'iso_country' });

  const rLeft = parseTable('rownames,order,country\n1,o1,AU\n2,o2,DE\n3,o3,US');
  const rRight = parseTable('rownames,country,currency\n1,AU,AUD\n2,DE,EUR\n3,US,USD');
  const rResolved = resolveSettings(
    { ...rLeft, secondary: [rRight.columns], sharedKeyMatches: { rownames: 3, country: 3 } },
    schema,
    selectors,
  );
  assert.deepEqual(rResolved, { leftKey: 'country', rightKey: 'country' });

  const blankLeft = parseTable('"",order,country\n1,o1,AU\n2,o2,DE\n3,o3,US');
  const blankRight = parseTable('"",country,currency\n1,AU,AUD\n2,DE,EUR\n3,US,USD');
  const blankResolved = resolveSettings(
    { ...blankLeft, secondary: [blankRight.columns], sharedKeyMatches: { column_1: 3, country: 3 } },
    schema,
    selectors,
  );
  assert.deepEqual(blankResolved, { leftKey: 'country', rightKey: 'country' });

  const idVsScoreLeft = parseTable('id,score\np1,1\np2,2\np3,3');
  const idVsScoreRight = parseTable('id,score\np1,1\np9,2\np8,3');
  const idResolved = resolveSettings(
    { ...idVsScoreLeft, secondary: [idVsScoreRight.columns], sharedKeyMatches: { id: 1, score: 3 } },
    schema,
    selectors,
  );
  assert.deepEqual(idResolved, { leftKey: 'id', rightKey: 'id' });
});

test('method choices persist across loads when valid and filter/rename reset when the column changes', () => {
  const numericTable = parseTable('net,magType,mag,depth\nus,mb,4.5,10\nci,ml,2.1,5');
  const otherNumeric = parseTable('fixed acidity,volatile acidity,quality\n7.4,0.7,5\n7.8,0.88,6');
  const textOnly = parseTable('site,group,label\nA,X,one\nB,Y,two');

  const pivotSchema = { group: column, across: column, column, summary: { type: 'string', default: 'Mean', enum: ['Mean', 'Sum', 'Count', 'Median'] } };
  const pivotSelectors = {
    group: { kind: 'any', prefer: ['group'] },
    across: { kind: 'any', prefer: ['outcome'] },
    column: { kind: 'any', prefer: ['value'], preferNumeric: true },
  };
  assert.equal(resolveSettings(numericTable, pivotSchema, pivotSelectors, {}, { current: { summary: 'Median' } }).summary, 'Median');
  assert.equal(resolveSettings(textOnly, pivotSchema, pivotSelectors, {}, { current: { summary: 'Median' } }).summary, 'Count');

  const wranglerSchema = {
    column,
    operand: column,
    filter: { type: 'string', default: 'All', enum: ['All', 'Equals', 'Greater than', 'Less than', 'Present'] },
    value: { type: 'string', default: '' },
    rename: { type: 'string', default: '' },
    calculate: { type: 'string', default: 'Add', enum: ['Add', 'Subtract', 'Multiply', 'Divide', 'None'] },
  };
  const wranglerSelectors = {
    column: { kind: 'any', prefer: ['x'], preferNumeric: true },
    operand: { kind: 'any', prefer: ['y'], preferNumeric: true },
  };
  const next = resolveSettings(otherNumeric, wranglerSchema, wranglerSelectors, {}, {
    current: { column: 'magType', filter: 'Equals', value: 'mb', rename: 'scale', calculate: 'None' },
  });
  assert.equal(next.column, 'fixed acidity');
  assert.equal(next.calculate, 'None');
  assert.equal(next.filter, 'All');
  assert.equal(next.value, '');
  assert.equal(next.rename, '');
});

test('multi-table staging appends one file at a time until minimum and replaces on complete drops', () => {
  const first = mergeTableFiles([], ['airports.csv'], { minimum: 2, maximum: 2, replace: true });
  assert.deepEqual(first, ['airports.csv']);
  const second = mergeTableFiles(first, ['countries.csv'], { minimum: 2, maximum: 2, replace: true });
  assert.deepEqual(second, ['airports.csv', 'countries.csv']);
  const replaced = mergeTableFiles(second, ['left.csv', 'right.csv'], { minimum: 2, maximum: 2, replace: true });
  assert.deepEqual(replaced, ['left.csv', 'right.csv']);
  const stackThird = mergeTableFiles(['a.csv', 'b.csv'], ['c.csv'], { minimum: 2, maximum: 24, replace: false });
  assert.deepEqual(stackThird, ['a.csv', 'b.csv', 'c.csv']);
});

test('changing target re-ticks an auto-excluded predictor without re-ticking user-excluded or identifier columns', () => {
  const available = ['x-box', 'y-box', 'width', 'row_id'];
  const afterChange = reconcileTargetExclusion({
    checked: ['y-box', 'width'],
    available,
    autoExcluded: new Set(['x-box']),
    previous: 'x-box',
    next: 'lettr',
    activeExcluded: new Set(['lettr']),
    maximum: 32,
  });
  assert.deepEqual([...afterChange.checked].sort(), ['width', 'x-box', 'y-box']);
  assert.equal(afterChange.autoExcluded.size, 0);

  const keepsManualUncheck = reconcileTargetExclusion({
    checked: ['width'],
    available,
    autoExcluded: new Set(),
    previous: 'y-box',
    next: 'lettr',
    activeExcluded: new Set(['lettr']),
    maximum: 32,
  });
  assert.deepEqual([...keepsManualUncheck.checked], ['width']);
});

test('resolveSettings leaves mostly-missing numeric columns unchecked by default', () => {
  const owid = parseTable(
    'country,cases,deaths,icu\n' +
    'A,10,1,NA\n' +
    'B,20,2,NA\n' +
    'C,30,3,NA\n' +
    'D,40,4,5\n' +
    'E,50,5,NA',
  );
  const schema = { target: column, features: { type: 'array', minimum: 1, maximum: 32 } };
  const selectors = { target: { kind: 'any', prefer: ['country'] } };
  assert.deepEqual(resolveSettings(owid, schema, selectors).features, ['cases', 'deaths']);
});

test('empty columns stay selectable but are never chosen as defaults while populated columns exist', () => {
  const trailing = parseTable('species,value,\nA,1,\nB,2,');
  const distSchema = { group: column, column };
  const distSelectors = {
    group: { kind: 'any', prefer: ['group', 'visit', 'subject'] },
    column: { kind: 'number', prefer: ['value', 'x'] },
  };
  assert.deepEqual(
    availableColumns('group', distSchema.group, trailing.columns, [], distSelectors).map(c => c.name),
    ['species', 'value', 'column_3'],
  );
  assert.deepEqual(resolveSettings(trailing, distSchema, distSelectors), { group: 'species', column: 'value' });

  const pivotSchema = { group: column, across: column, column, summary: { type: 'string', default: 'Mean' } };
  const pivotSelectors = {
    group: { kind: 'any', prefer: ['group', 'subject'] },
    across: { kind: 'any', prefer: ['outcome', 'visit'] },
    column: { kind: 'any', prefer: ['value', 'x'], preferNumeric: true },
  };
  const pivotDefaults = resolveSettings(trailing, pivotSchema, pivotSelectors);
  assert.notEqual(pivotDefaults.group, 'column_3');
  assert.notEqual(pivotDefaults.across, 'column_3');
  assert.notEqual(pivotDefaults.column, 'column_3');

  const netSchema = { source: column, destination: column };
  const netSelectors = {
    source: { kind: 'any', prefer: ['source'], preferOverlap: true },
    destination: { kind: 'any', prefer: ['destination'], overlapWith: 'source' },
  };
  assert.deepEqual(resolveSettings(trailing, netSchema, netSelectors), { source: 'species', destination: 'value' });

  const joinLeft = parseTable('id,species,\n1,A,\n2,B,');
  const joinRight = parseTable('id,species,\n,A,\n,B,');
  const joinSchema = { leftKey: column, rightKey: column };
  const joinSelectors = {
    leftKey: { kind: 'any', prefer: ['id'] },
    rightKey: { kind: 'right', prefer: ['id'] },
  };
  assert.deepEqual(
    resolveSettings({ ...joinLeft, secondary: [joinRight.columns] }, joinSchema, joinSelectors),
    { leftKey: 'species', rightKey: 'species' },
  );

  const namedEmpty = parseTable('group,species,value\n,A,1\n,B,2');
  assert.deepEqual(resolveSettings(namedEmpty, distSchema, distSelectors), { group: 'species', column: 'value' });

  const allEmpty = parseTable('a,b\n,\n,');
  assert.deepEqual(resolveSettings(allEmpty, { group: column }, { group: { kind: 'any', prefer: [] } }), { group: 'a' });

  const allNaSource = parseTable('Source,Target,Weight\nNA,ZA,1\nNA,BW,2');
  assert.deepEqual(
    resolveSettings(allNaSource, netSchema, {
      source: { kind: 'any', prefer: ['source'], preferOverlap: true },
      destination: { kind: 'any', prefer: ['target'], overlapWith: 'source' },
    }),
    { source: 'Source', destination: 'Target' },
  );
});
