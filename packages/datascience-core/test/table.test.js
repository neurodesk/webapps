import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeDelimited } from '@neurodesk/webapp-components/table';
import { defaultsFor, measurements, missing, parseTable, readTable } from '../src/table.js';
import { byGroup } from '../src/transform.js';
import { describe } from '../src/statistics.js';

test('UTF-8 BOM, quoted commas, embedded CRLF, escaped quotes and identifiers survive import', async () => {
  const sample = '\ufeffid,comment,reading\r\n0001,"a,b\r\n""ok""",1.5e-2\r\n0002,=1+1,N/A\r\n';
  const table = await readTable(new File([sample], 'sample.CSV'));
  assert.deepEqual(table.rows[0], ['0001', 'a,b\r\n"ok"', '1.5e-2']);
  assert.equal(table.columns[2].missing, 1);
  assert.deepEqual(measurements(table, ['reading']), { positions: [0], data: [[0.015]] });
  assert.match(serializeDelimited(table.headers, table.rows), /0002,'=1\+1,N\/A/);
});

test('incomplete, ambiguous and oversized input is rejected without silent truncation', async () => {
  for (const value of ['', 'header\n', 'x,x\n1,2', ',\n1,2', 'a,b\n1', 'a,b\n"abc,1', 'x\n1\0']) {
    assert.throws(() => parseTable(value));
  }
  assert.throws(() => parseTable('x\n' + '0\n'.repeat(100001)), /100,000/);
  await assert.rejects(readTable({ size: 17 * 1024 * 1024 }), /16 MiB/);
  await assert.rejects(readTable(new File([Uint8Array.of(255)], 'bad.tsv')), /UTF-8/);
  await assert.rejects(readTable(new File(['x,y\n5" wide,1'], 'bad.csv')), /quotes near line 2/);
});

test('numeric values keep their spelling and type after spreadsheet-safe CSV export', () => {
  const original = parseTable('id,delta\nA,-.5\nB,+2\nC,-1.\nD,+2e-3');
  const exported = parseTable(serializeDelimited(original.headers, original.rows));
  assert.deepEqual(exported.rows, original.rows);
  assert.equal(exported.columns[1].numeric, true);
});

test('blank observations retain their positions and TSV text may contain inches', () => {
  const series = parseTable('x\n1\n\n3\n');
  assert.equal(series.columns[0].missing, 1);
  assert.deepEqual(measurements(series, ['x']).positions, [0, 2]);
  assert.deepEqual(parseTable('x,y\n1,2\n\n3,4').rows, [['1', '2'], ['3', '4']]);
  assert.deepEqual(parseTable('x\ty\n5" wide\t"one\ttwo"', '\t').rows, [['5" wide', 'one\ttwo']]);
  assert.throws(() => parseTable('x,y\n1,2\n\n""'), /line 4/);
  assert.deepEqual(parseTable('x\r\n1\n2\r3').rows, [['1'], ['2'], ['3']]);
});

test('defaults skip identifiers and bound feature count while explicit choices remain available', () => {
  const table = parseTable('id,recordID,code,value,other\n1,10,007,3,4\n2,20,008,5,6');
  const schema = { features: { maximum: 1 } };
  assert.deepEqual(defaultsFor(table.columns, schema).features, ['value']);
  assert.deepEqual(defaultsFor(table.columns, schema, { features: ['code'] }).features, ['code']);
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }), { x: 'value', y: 'other' });
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }, { y: 'value' }), { x: 'other', y: 'value' });
  const columns = parseTable('patient.id,PATIENTID,index,group,score\n1,11,1,0,2\n2,12,2,0,3').columns;
  assert.deepEqual(defaultsFor(columns, { group: {}, column: {} }), { group: 'group', column: 'score' });
  assert.deepEqual(defaultsFor(columns, { group: {}, column: {} }, { column: 'group' }), { group: 'score', column: 'group' });
  const oneMeasure = parseTable('id,score\n1,0\n2,0').columns;
  assert.deepEqual(defaultsFor(oneMeasure, { group: {}, column: {} }), { group: 'id', column: 'score' });
});

test('text, missing and numeric data have different semantics', () => {
  assert.deepEqual(defaultsFor([], { group: {}, column: {} }), { group: undefined, column: undefined });
  const table = parseTable('name\tx\ty\tempty\nA\t0\t1\tNA\nB\t3\t-1.5\t\nB\tNaN\t4\tnull\n', '\t');
  assert.deepEqual(table.columns.map(column => column.numeric), [false, true, true, false]);
  assert.deepEqual(defaultsFor(table.columns, { group: {}, column: {} }), { group: 'name', column: 'x' });
  assert.deepEqual(defaultsFor(table.columns, { x: {}, y: {} }, { x: 'y' }), { x: 'y', y: 'x' });
  assert.throws(() => measurements(table, ['name']), /numeric/);
  assert.throws(() => measurements(table, ['x', 'x']), /different/);
  assert.throws(() => measurements(table, ['no such column']), /numeric/);
});

test('sample deviation and interpolated quartiles agree with a hand-computed series', () => {
  assert.deepEqual(describe([4, 2, 3, 1]), {
    mean: 2.5, sd: Math.sqrt(5 / 3), min: 1, q1: 1.75, median: 2.5, q3: 3.25, max: 4,
  });
  assert.equal(describe([12]).sd, null);
  assert.equal(describe([]).median, null);
});

test('semicolon-separated CSVs including quoted headers and decimal commas parse cleanly', async () => {
  const quoted = await readTable(new File(['"fixed acidity";"pH";"quality"\n7.4;3.51;5\n7.8;3.2;6\n'], 'wine.csv'));
  assert.deepEqual(quoted.headers, ['fixed acidity', 'pH', 'quality']);
  assert.equal(quoted.delimiter, ';');
  assert.deepEqual(quoted.columns.map(c => c.numeric), [true, true, true]);

  const unquoted = await readTable(new File(['pH;alcohol;quality\n3.51;9.4;5\n3.20;9.8;6\n'], 'white3.csv'));
  assert.deepEqual(unquoted.headers, ['pH', 'alcohol', 'quality']);
  assert.equal(unquoted.rows.length, 2);

  const decimalComma = await readTable(new File(['species;bill_mm;mass_g;note\nAdelie;39,1;3750;a,b\nGentoo;46,1;4500;c,d\n'], 'penguins_eu.csv'));
  assert.equal(decimalComma.delimiter, ';');
  assert.deepEqual(decimalComma.columns.map(c => c.numeric), [false, true, true, false]);
  assert.equal(decimalComma.rows[0][1], '39.1');
  assert.equal(decimalComma.rows[0][3], 'a,b');
  assert.deepEqual(measurements(decimalComma, ['bill_mm']).data, [[39.1], [46.1]]);

  const singleWithSemi = parseTable('note;tag\nalpha\nbeta');
  assert.deepEqual(singleWithSemi.headers, ['note;tag']);
  assert.equal(singleWithSemi.delimiter, ',');
});

test('blank headers from R write.csv, pandas to_csv and trailing delimiters receive unique names', () => {
  const rCsv = parseTable('"",mpg,cyl\n"Mazda RX4",21,6\n"Datsun 710",22.8,4');
  assert.deepEqual(rCsv.headers, ['column_1', 'mpg', 'cyl']);
  assert.equal(rCsv.columns[1].numeric, true);

  const collision = parseTable(',column_1,val\n0,a,1.5\n1,b,2.5');
  assert.deepEqual(collision.headers, ['column_1_2', 'column_1', 'val']);

  const trailing = parseTable('a,b,\n1,2,\n3,4,');
  assert.deepEqual(trailing.headers, ['a', 'b', 'column_3']);
  assert.equal(trailing.rows[0][2], '');
});

test('rownames, Unnamed: 0, unique rank and blank-header 1..n/0..n-1 sequences are identifiers without flagging named predictors', () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    `${i},${i + 1},${i},${i + 1},${i + 1},${(5 + i * 0.1).toFixed(1)},${1 + (i % 4)}`,
  ).join('\n');
  const table = parseTable(',rownames,Unnamed: 0,rank,dose,sepal_length,tier\n' + rows);
  assert.deepEqual(
    table.columns.map(c => [c.name, c.identifier]),
    [
      ['column_1', true],
      ['rownames', true],
      ['Unnamed: 0', true],
      ['rank', true],
      ['dose', false],
      ['sepal_length', false],
      ['tier', false],
    ],
  );
  assert.deepEqual(defaultsFor(table.columns, { features: { maximum: 32 } }).features, ['dose', 'sepal_length', 'tier']);

  const admissions = parseTable(
    'admit,gre,gpa,rank\n' +
    Array.from({ length: 12 }, (_, i) => `${i % 2},${500 + i * 7},${(3 + (i % 5) / 10).toFixed(1)},${1 + (i % 4)}`).join('\n'),
  );
  assert.equal(admissions.columns[3].identifier, false);
  assert.deepEqual(defaultsFor(admissions.columns, { features: { maximum: 32 } }).features, ['admit', 'gre', 'gpa', 'rank']);

  const doseResp = parseTable('dose,response\n' + Array.from({ length: 12 }, (_, i) => `${i + 1},${(i + 1) * 2}`).join('\n'));
  assert.equal(doseResp.columns[0].identifier, false);
  assert.deepEqual(defaultsFor(doseResp.columns, { x: {}, y: {} }), { x: 'dose', y: 'response' });
});

test('semicolon files handle European thousands dots, ambiguous dots with visible notices, and Excel sep=; headers', () => {
  const german = parseTable('Stadt;Einwohner;Flaeche\nA;1.234;12,5\nB;5.678;3,2\nC;9.012;7,5');
  assert.deepEqual(german.columns.map(c => c.numeric), [false, true, true]);
  assert.deepEqual(german.rows[0], ['A', '1234', '12.5']);
  assert.ok(german.visibleNotices.some(n => n.includes('Flaeche')));
  assert.ok(german.visibleNotices.some(n => n.includes('Einwohner')));

  const mixedThousands = parseTable('Stadt;Umsatz\nA;1.234,5\nB;999,5\nC;12.000,75');
  assert.equal(mixedThousands.columns[1].numeric, true);
  assert.deepEqual(mixedThousands.rows.map(r => r[1]), ['1234.5', '999.5', '12000.75']);

  const multiThousands = parseTable('Land;Einwohner\nDE;83.155.031\nAT;8.917.205');
  assert.equal(multiThousands.columns[1].numeric, true);
  assert.deepEqual(multiThousands.rows.map(r => r[1]), ['83155031', '8917205']);

  const ambiguous = parseTable('Stadt;Einwohner\nA;1.234\nB;5.678');
  assert.equal(ambiguous.columns[1].numeric, false);
  assert.ok(ambiguous.visibleNotices.some(n => n.includes('Einwohner')));

  const mixedConventions = parseTable('a;b;c;d;e\n12,5;.5;1.234;1.234,5;1.234.567\n3,2;1.5E+2;5.678;2.345,75;8.917.205');
  assert.deepEqual(mixedConventions.columns.map(col => col.numeric), [true, true, false, true, true]);
  assert.deepEqual(mixedConventions.rows[0], ['12.5', '.5', '1.234', '1234.5', '1234567']);
  assert.deepEqual(mixedConventions.rows[1], ['3.2', '1.5E+2', '5.678', '2345.75', '8917205']);
  assert.ok(mixedConventions.visibleNotices.some(n => /Kept as text.*c/.test(n)));
  assert.ok(mixedConventions.visibleNotices.some(n => /Removed thousands dots.*d.*e/.test(n)));

  const dotOnly = parseTable('a;b\n.5;1.234\n1.5E+2;5.678');
  assert.deepEqual(dotOnly.columns.map(col => col.numeric), [true, true]);
  assert.deepEqual(dotOnly.rows[0], ['.5', '1.234']);
  assert.deepEqual(dotOnly.visibleNotices, []);

  const idPrice = parseTable('id;price\n"1.234";12,5\n"1234";15,5');
  assert.deepEqual(idPrice.rows, [['1.234', '12.5'], ['1234', '15.5']]);
  assert.equal(idPrice.columns[1].numeric, true);
  assert.ok(idPrice.visibleNotices.some(n => n.includes('price')));
  assert.ok(!idPrice.visibleNotices.some(n => n.includes('id')));

  const excelSep = parseTable('sep=;\na;b\n1;2\n3;4');
  assert.deepEqual(excelSep.headers, ['a', 'b']);
  assert.deepEqual(excelSep.rows, [['1', '2'], ['3', '4']]);
});

test('UCI question-mark missing cells stay numeric and almost-numeric columns record non-numeric counts', () => {
  assert.equal(missing('?'), true);
  assert.equal(missing('What?'), false);

  const bcw = parseTable('bare_nuclei,clump,noisy\n1,5,10\n?,3,12\n10,8,14\n2,4,16\n3,6,unknown');
  assert.equal(bcw.columns[0].numeric, true);
  assert.equal(bcw.columns[0].missing, 1);
  assert.deepEqual(measurements(bcw, ['bare_nuclei']).positions, [0, 2, 3, 4]);
  assert.equal(bcw.columns[2].numeric, false);
  assert.equal(bcw.columns[2].mostlyNumeric, true);
  assert.equal(bcw.columns[2].nonNumeric, 1);
});

test('mostly-missing numeric columns are left out of default features and empty measurements name the worst column', () => {
  const sparse = parseTable(
    'dense_a,dense_b,icu_patients\n' +
    '12,10,NA\n' +
    '18,20,NA\n' +
    '15,30,NA\n' +
    '22,40,5\n' +
    '19,50,NA',
  );
  assert.deepEqual(defaultsFor(sparse.columns, { features: { maximum: 32 } }).features, ['dense_a', 'dense_b']);

  const disjoint = parseTable('a,b\n1,NA\nNA,2\nNA,3');
  assert.throws(
    () => measurements(disjoint, ['a', 'b'], 2),
    /0 of 3 rows.*Most missing: a \(2 missing\)/,
  );
});

test('byGroup counts excluded rows and supports literal group codes such as NA', () => {
  const airports = parseTable('continent,elevation\nNA,500\nEU,200\n,100\nEU,NA');
  const standard = byGroup(airports, 'continent', 'elevation');
  assert.deepEqual([...standard.keys()], ['EU']);
  assert.equal(standard.excluded, 3);
  assert.equal(standard.literalExcluded, 1);

  const literal = byGroup(airports, 'continent', 'elevation', { literalGroups: true });
  assert.deepEqual([...literal.keys()], ['NA', 'EU']);
  assert.equal(literal.excluded, 2);
  assert.equal(literal.literalExcluded, 0);
});
