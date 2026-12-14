import assert from 'node:assert/strict';

// Node and Chromium can differ in the last digits of unrounded measurements.
// Preserve exact counts, metadata, array order and object structure.
export function assertSummary(actual, expected, path = 'summary') {
  if (typeof expected === 'number' && Number.isFinite(expected) && !Number.isInteger(expected)) {
    const tolerance = 1e-12 * Math.max(1, Math.abs(expected));
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
      `${path}: expected ${expected} ± ${tolerance}, got ${actual}`);
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    assert.ok(actual !== null && typeof actual === 'object', path);
    assert.equal(Array.isArray(actual), Array.isArray(expected), path);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), path);
    for (const key of Object.keys(expected)) {
      assertSummary(actual[key], expected[key], `${path}.${key}`);
    }
    return;
  }
  assert.equal(actual, expected, path);
}
