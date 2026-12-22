import test from 'node:test';
import assert from 'node:assert/strict';
import { teaching, publicLesson, privateLesson, ownLesson, finishCheck } from '../live/seminar.js';
import { boardAt, lectureDurations, stepTitle } from '../src/lecture-run.js';
import { readyPage } from '../src/deck.js';
import { recordLesson } from '../src/after-class.js';
import { slideActions } from '../src/presenter.js';
import { rehearse } from '../src/teaching-simulator.js';
import { welcome, welcomeIndex, welcomePlan } from '../src/welcome.js';
import { missions } from '../src/missions.js';

const plan = welcomePlan();
const room = () => ({ weeks: [], phase: 'lobby', host: true });
const post = (r, seat, msg) => teaching(r, seat, { round: 0, phase: r.phase, step: r.segment?.id || 0, ...msg });
const slide = i => ({ type: 'slide', part: plan.steps[i], page: plan.pages[i], week: 0 });
const close = { type: 'slide', part: 'showTotals', week: 0 };

test('Lecture 0 fits 50 minutes and hands off to the actual Week 1 mission', () => {
  assert.ok(welcome.slice(0, 6).every(s => !s.practice));
  assert.equal(welcome[6].practice.code, welcome[5].code);
  assert.equal(welcome[7].practice.code, welcome[7].code);
  const simulation = rehearse(plan, 30, 70, 20);
  assert.equal(simulation.at(-1).end, 50);
  assert.equal(lectureDurations(plan).reduce((a,b) => a+b, 0), 50);
  assert.deepEqual(plan.steps.flatMap((p, i) => p === 'opinion' ? [i] : []), [1, 2, 5, 8]);
  assert.ok(missions[0].starter.endsWith(welcome.at(-1).code));
  for (const [i, s] of welcome.entries()) {
    assert.ok(readyPage(plan.steps[i], plan.pages[i]));
    assert.equal(stepTitle(plan, i), s.title);
    assert.equal(boardAt(plan, i), undefined);
    assert.equal(welcomeIndex(slide(i)), i);
    assert.ok(simulation[i].rows.every(r => r.hits == null));
    assert.ok(!JSON.stringify(slide(i)).includes(s.cue));
  }
});

test('Lecture 0 allows only built-in slides and keeps polls optional, aggregate and ungraded', () => {
  const r = room();
  const people = [1, 2, 3].map(id => ({ id }));
  for (const bad of [{ ...slide(0), page: 'custom' }, { ...slide(0), board: 0 },
    { ...slide(1), page: ['New?', 'A', 'B', 'C'] }, { ...slide(0), part: 'check' }, close]) {
    assert.equal(post(r, null, bad), false);
  }
  assert.equal(post(r, people[0], slide(0)), false);
  for (const [i, s] of welcome.entries()) {
    assert.equal(post(r, null, slide(i)), 'room');
    const state = { ...r, segment: publicLesson(r, people).segment };
    assert.equal(slideActions(state, plan, i + 1, false).next, s.poll ? 'poll' : i === welcome.length-1 ? 'last' : 'welcome');
    assert.equal(slideActions(state, plan, i + 1, false).back, !s.poll && plan.steps[i - 1] === 'brief');
    assert.equal(slideActions({ ...state, host: false }, plan, i+1, false), null);
    assert.equal(slideActions({ ...state, hold: {} }, plan, i+1, false), null);
    assert.equal(slideActions(state, plan, i, false), null);
    const student = { data: {} };
    recordLesson(student, { me: {}, segment: r.segment, expires: 999, phase: 'lobby' });
    assert.deepEqual(student.data, {});
    if (!s.poll) continue;
    const ballot = { type: 'respond', pick: 1 };
    assert.equal(post(r, people[0], { ...ballot, pick: 3 }), false);
    const size = i === 1 ? 2 : i === 8 ? 0 : 3;
    for (const learner of people.slice(0, size)) {
      assert.equal(post(r, learner, ballot), 'both');
      assert.deepEqual(learner.reply, { step: r.segment.id, correct: [] });
      assert.equal(ownLesson(r, learner).answered, true);
      assert.equal(post(r, learner, ballot), false);
      assert.equal(post(r, learner, { ...ballot, pick: 0 }), 'both');
      assert.equal(ownLesson(r, learner).pollChoice, 0);
      assert.equal(post(r, learner, ballot), 'both');
    }
    assert.deepEqual(privateLesson(r, people).responses, { poll: true, n: size });
    assert.deepEqual(publicLesson(r, people).segment, state.segment);
    assert.equal(state.segment.counts, undefined);
    assert.equal(post(r, people[0], close), false);
    const prev = r.segment;
    assert.equal(post(r, null, close), 'room');
    finishCheck(r, prev, people);
    assert.equal(r.closedChecks, undefined);
    assert.equal(post(r, null, close), false);
    assert.equal(post(r, people[2], { ...ballot, step: prev.id }), false);
    const shown = publicLesson(r, people).segment;
    assert.deepEqual(shown.tally, [0, size, 0]);
    assert(!('picks' in shown));
    if (size) assert.equal(ownLesson(r, people[0]).pollChoice, 1);
    const actions = slideActions({ ...r, segment: shown }, plan, i+1, false);
    assert.equal(actions.next, 'welcome');
    assert.equal(actions.back, false);
  }
  assert.deepEqual(r.weeks, []);
  // A classic round can retain an inactive segment from the previous lecture.
  const learner = { data: {}, save() {} };
  recordLesson(learner, { me: {}, segment: { week: 0, part: 'off' }, expires: 999, round: 1, week: 3 });
  assert.equal(learner.data['lens-3'].reviews.length, 1);
});
