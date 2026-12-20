import assert from 'node:assert/strict';
import test from 'node:test';
import { gamePlan, isPresentation, isWeeklyLecture, lectureDurations, lecturePlan, stepTitle } from '../src/lecture-run.js';
import { choices, readTerm } from '../src/semester.js';
import { advise } from '../src/autopilot.js';
import { semesterKey } from '../src/save-keys.js';
import { classesFor } from '../src/teach.js';
import { findings } from '../src/teaching-desk.js';
import { rehearse } from '../src/teaching-simulator.js';

test('Teach · all weekly lectures keep their steps and timings through rehearsal and a semester backup', () => {
  const plans = {};
  for (let w = 1; w <= 14; w++) {
    const plan = lecturePlan(w);
    const copy = structuredClone(plan);
    assert.equal(isPresentation(plan), true);
    assert.equal(isWeeklyLecture(plan), true);
    assert.deepEqual(plan.steps, ['brief', 'check', 'demo', 'explain', 'exit']);
    assert.deepEqual(plan.steps.map((_, i) => stepTitle(plan, i)), [
      'Explain', 'Predict', 'Demonstrate', 'Practise', 'Check understanding',
    ]);
    assert.deepEqual(lectureDurations(plan), [8, 5, 12, 17, 8]);
    const games = gamePlan(w);
    assert.equal(isWeeklyLecture(games), false);
    assert.deepEqual(lectureDurations(games), [4, 4, 7, 4, 15, 5, 6, 5]);
    assert.deepEqual(rehearse(games, 30, 70, 20).map(s => s.id), games.steps);
    assert.ok(plan.steps.every((id) => choices.some(([name]) => name === id)));
    const run = rehearse(plan, 30, 70, 20);
    assert.deepEqual(run.map((s) => s.id), plan.steps);
    assert.deepEqual(run.map((s) => s.end - s.start), lectureDurations(plan));
    assert.equal(run.at(-1).end, 50);
    assert.deepEqual(plan, copy);
    const { week, ...saved } = plan;
    plans[week] = saved;
  }
  const schema = Number(semesterKey.split(':').at(-1));
  assert.deepEqual(readTerm(JSON.stringify({ schema, plans, records: {}, goal: 5 })).plans, plans);
});

test('Autopilot allows time for the actual next phase, including the longer practice and exit ticket', () => {
  const room = { phase: 'lobby' };
  for (let w = 1; w <= 14; w++) {
    const weekly = lecturePlan(w);
    for (const [i, minutes] of [8, 5, 12, 17, 8].entries()) {
      assert.ok(advise(room, weekly, i, 50).text.endsWith('Allow ' + minutes + ' min for ' + stepTitle(weekly, i) + '.'));
    }
    assert.equal(advise(room, weekly, 3, 8).jump, 4);
    assert.match(advise(room, gamePlan(w), 4, 50).text, /Allow 15 min/);
    assert.match(advise(room, gamePlan(w), 4, 11).text, /6 min for handwritten work and 5 min for the exit/);
  }
});

test('Teach · review separates classes and weeks, replaces repeated questions, and suppresses tiny groups', () => {
  const records = {
    1813000000000: { closedChecks: [[8, 2, 2, 1]] },
    1812000000000: { closedChecks: [[8, 0, 3, 0], [8, 0, 4, 3], [8, 1, 5, 1], [9, 0, 7, 6]] },
    1811000000000: { closedChecks: [[8, 0, 4, 2]] },
  };
  const sessions = classesFor(records, 8, findings);
  assert.deepEqual(sessions.map((s) => s.id), ['1812000000000', '1811000000000']);
  assert.deepEqual(sessions[0].rows.map((r) => [r.label, r.hits, r.n]), [
    ['Second prediction', 1, 5],
    ['First prediction', 3, 4],
  ]);
  assert.equal(sessions[1].rows[0].hits, 2);
  assert.deepEqual(classesFor(records, 1, findings), []);
});
