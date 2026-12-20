import assert from 'node:assert/strict';
import test from 'node:test';
import { missions } from '../src/missions.js';
import { hunts } from '../src/bugs.js';
import { nextStep, bookmark, validPlace, destination, predictionSource } from '../src/student-path.js';
import { today } from '../src/study-bank.js';

test('Home starts with a lesson, ignores empty rows and resumes real work across weeks', () => {
  const data = { 'week-1': {}, 'week-2': {} };
  assert.deepEqual(nextStep(data, 1), { mode: 'mission', w: 1 });
  assert.equal(nextStep(data, 8).w, 8);
  data['week-3'] = { code: '' };
  assert.deepEqual(nextStep(data, 1), { mode: 'mission', w: 3, resume: true });
  const place = { mode: 'mission', w: 8 };
  data['week-8'] = { misread: true };
  assert.equal(nextStep(data, 1, { place }).w, 8);
  data['week-8'].solved = true;
  assert.equal(nextStep(data, 1, { place }).w, 3);
  for (let i = 1; i <= 14; i++) data['week-' + i] = { solved: true };
  assert.deepEqual(nextStep(data, 1, { place }), { mode: 'mix', w: 14 });
  assert.deepEqual(nextStep(data, 1, { place: { mode: 'book', w: 14 } }), {
    mode: 'book',
    w: 14,
    resume: true,
  });
});

test('Home prioritises the active classroom, timed paper and one actionable follow-up', () => {
  const data = {
    'lens-9': { reviews: [[7, today() - 7, 0, []]] },
    'lens-5': { reviews: [[22, today(), 0, []]] },
    'week-1': { predicted: true },
  };
  assert.equal(nextStep(data, 1, { live: { week: 8 }, draft: {} }).mode, 'live');
  assert.equal(nextStep(data, 1, { draft: {} }).mode, 'mock');
  assert.equal(nextStep(data, 1).review.tag, 7);
  data['lens-9'].reviews[0][2] = 2;
  assert.deepEqual(nextStep(data, 1), { mode: 'after', recent: true, w: 5 });
  data['lens-5'].reviews[0][1]--;
  assert.equal(nextStep(data, 1).mode, 'mission');
  data['lens-5'].reviews[0][3] = [[1, 0]];
  assert.equal(nextStep(data, 1).review.rank, 1);
});

test('The device bookmark has no room identifiers or draft text and honours opt-out', () => {
  let value;
  const storage = {
    setItem: (k, x) => (value = x),
    getItem: () => value,
    removeItem: () => (value = undefined),
  };
  assert.deepEqual(
    bookmark(true, { mode: 'studio', index: 3, w: 7, code: 'private', room: 'abcd' }, storage),
    { mode: 'studio', index: 3, w: 7 },
  );
  assert.deepEqual(JSON.parse(value), { mode: 'studio', index: 3, w: 7 });
  assert.equal(bookmark(true, undefined, storage).w, 7);
  bookmark(false, undefined, storage);
  assert.equal(value, undefined);
  for (const bad of ['{', 'null', '{"mode":"tutor","w":9}', '{"mode":"book","w":15}']) {
    value = bad;
    assert.equal(bookmark(true, undefined, storage), undefined);
  }
  assert.equal(validPlace({ mode: 'live', w: 1 }), undefined);
  assert.equal(
    bookmark(true, undefined, {
      getItem() {
        throw Error('private mode');
      },
    }),
    undefined,
  );
});

test('Student navigation groups deep links without renaming course activities', () => {
  assert.equal(destination('home'), 'mission');
  for (const id of ['book', 'studio', 'course', 'fieldwork']) assert.equal(destination(id), 'mission');
  for (const id of ['campus', 'play', 'simulator', 'track']) assert.equal(destination(id), 'arcade');
  for (const id of ['after', 'mistakes', 'revise', 'journey', 'mock']) assert.equal(destination(id), 'paper');
});

test('Show the referenced program and number each original line for all fourteen repairs', () => {
  for (const w of [7, 8, 12]) assert.equal(predictionSource(missions[w - 1]), missions[w - 1].starter);
  for (const hunt of hunts) {
    const lines = predictionSource(hunt).split('\n');
    const correct = Number(hunt.predict[1][hunt.predict[2]].split(' ')[1]);
    const original = hunt.starter.split('\n');
    assert.deepEqual(
      lines,
      original.map((line, i) => i + 1 + ' | ' + line),
    );
    assert.notEqual(original[correct - 1], hunt.solution.split('\n')[correct - 1]);
  }
});
