import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { weekProblems } from '../src/lectures/validate.js';

// Every week file present must be teachable. check-lectures.mjs also runs the code.
const dir = new URL('../src/lectures/', import.meta.url);
const files = readdirSync(dir).filter(name => /^week\d\d\.js$/.test(name)).sort();

test('at least one week is ready to teach', () => assert.ok(files.length > 0));

for (const name of files) {
  test(name + ' follows the lecture format', async () => {
    const { default: week } = await import(new URL(name, dir));
    assert.deepEqual(weekProblems(week, Number(name.slice(4, 6))), []);
  });
}
