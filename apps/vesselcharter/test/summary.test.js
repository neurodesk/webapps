import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSummary } from './summary.mjs';

test('summary parity allows floating-point noise but detects changed measurements and structure', () => {
  const expected = { count: 111, values: [1.65, 0.2], unit: 'mm', missing: null };
  assertSummary({ ...expected, values: [1.65 + Number.EPSILON, 0.2] }, expected);
  for (const change of [
    { count: 111.00000000001 }, { values: [1.650001, 0.2] }, { values: [0.2, 1.65] },
    { values: ['1.65', 0.2] }, { values: [null, 0.2] }, { values: [1.65] },
    { unit: 'cm' }, { missing: 0 }, { extra: true },
  ]) {
    assert.throws(() => assertSummary({ ...expected, ...change }, expected), /summary/);
  }
});
