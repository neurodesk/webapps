import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoute } from '../src/route.js';

test('links into the practice app keep opening it', () => {
  for (const search of ['?today=home', '?week=3', '?week=5&hunt=1', '?room=ABCD2345', '?teach=present&week=0', '?display=1', '?assist=1', '?remote=1']) {
    assert.equal(parseRoute(search, true).view, 'legacy', search);
  }
});

test('the bare address is the lecture home on the course site only', () => {
  assert.equal(parseRoute('', true).view, 'home');
  assert.equal(parseRoute('', false).view, 'legacy');
});

test('a class code typed into a link is read the way it is shown', () => {
  assert.deepEqual(parseRoute('?join=abcd%202345', true), { view: 'join', code: 'ABCD2345' });
});
