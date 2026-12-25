import assert from 'node:assert/strict';
import test from 'node:test';
import { plotPoints, sample } from '../src/plot-data.js';

test('sample preserves both alternating groups at stride-2 lengths while keeping order and endpoints', () => {
  const alternating = Array.from({ length: 5999 }, (_, i) => [i, i * 0.5, i % 2]);
  const picked = sample(alternating, 3000);
  assert.equal(picked.length, 3000);
  assert.deepEqual(picked[0], alternating[0]);
  assert.deepEqual(picked.at(-1), alternating.at(-1));
  for (let i = 1; i < picked.length; i++) {
    assert.ok(picked[i][0] > picked[i - 1][0], 'indices must remain strictly increasing');
  }
  const groupA = picked.filter(p => p[2] === 0).length;
  const groupB = picked.filter(p => p[2] === 1).length;
  assert.ok(groupA > 1200 && groupB > 1200, `expected balanced groups, got A=${groupA} B=${groupB}`);
  assert.deepEqual(sample(alternating, 3000), picked, 'sampling must be deterministic');
});

test('plotPoints returns all points below the limit and avoids periodic aliasing above it', () => {
  const small = Array.from({ length: 50 }, (_, i) => [i, i, i % 2]);
  assert.equal(plotPoints(small, 'x', 'y').points.length, 50);

  const period3 = Array.from({ length: 8998 }, (_, i) => [i, i, i % 3]);
  const plot = plotPoints(period3, 'x', 'y');
  assert.equal(plot.points.length, 3000);
  const counts = [0, 1, 2].map(g => plot.points.filter(p => p[2] === g).length);
  for (const count of counts) {
    assert.ok(count > 800, `expected all three periodic groups represented, got ${counts.join('/')}`);
  }
});
