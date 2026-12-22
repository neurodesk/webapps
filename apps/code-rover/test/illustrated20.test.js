import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lessons, exampleCode, boardPage } from '../src/illustrated-lessons.js';
import { gamePlan, boardAt, lecturePlan, lectureDurations, isPresentation } from '../src/lecture-run.js';
import { speakerNotes, practiceBook, promptsForWeek } from '../src/lesson-guide.js';
import { publicSlide, readyPage, validPage, lastFrame } from '../src/deck.js';
import { projection } from '../src/seminar.js';
import { topic, traceCard } from '../src/study-bank.js';
import { teaching, finishCheck, publicLesson, responseStats } from '../live/seminar.js';
import { readTerm } from '../src/semester.js';
import { semesterKey } from '../src/save-keys.js';
import { sessionPlan } from '../src/session-bank.js';
import { remoteFrame, remotePress } from '../live/remote.js';

test('Remote requests one frame at a time through the lecturer and cannot skip a paused or stale example', () => {
  const room = { phase: 'lobby', weeks: [], segment: { week: 8, id: 1, part: 'explain', board: 1, frame: -1 } };
  for (let from = -1; from < lastFrame; from++) {
    const { tag, next } = remoteFrame(room, true);
    assert.equal(next, 'illustrate');
    const msg = { type: 'press', tag, button: next };
    assert.equal(remotePress(room, { ...msg, button: 'next' }), null);
    room.hold = { mode: 'paper' };
    assert.equal(remotePress(room, msg), null);
    delete room.hold;
    assert.deepEqual(remotePress(room, msg), { tag, remotePress: next });
    assert.equal(room.segment.frame, from);
    room.segment.frame++;
    assert.equal(remotePress(room, msg), null);
  }
  assert.equal(remoteFrame(room, true).next, 'next');
  room.segment = { id: 2, week: 8, part: 'check' };
  const { tag } = remoteFrame(room, true);
  room.segment.results = { n: 1, correct: [1] };
  assert.equal(remotePress(room, { type: 'press', tag, button: 'next' }), null);
});

test('Timetable examples follow the taught material, including earlier weeks for applied classes and practicals', () => {
  let scheduled = 0;
  for (let w = 1; w <= 14; w++) {
    for (let slot = 0; slot < 4; slot++) {
      const session = sessionPlan(w, slot);
      if (!session) {
        assert.deepEqual([w, slot], [5, 1]);
        continue;
      }
      const { plan } = session;
      const opening = slot === 1 ? 1 : 0;
      assert.equal(boardAt({ ...plan, opening }, 0), opening);
      assert.equal(boardAt(plan, 0), undefined);
      assert.ok(lessons[plan.week - 1][opening].title);
      scheduled++;
    }
  }
  assert.equal(scheduled, 55);
});

test('Both investigations in every week have one explicit edit, two distinct outputs and an unexecuted student copy', () => {
  assert.equal(lessons.length, 14);
  assert.equal(promptsForWeek.length, 14);
  for (const [j, pair] of lessons.entries()) {
    const w = j + 1;
    assert.equal(pair.length, 2);
    const file = practiceBook(w);
    const { cells } = JSON.parse(file);
    const programs = cells.filter((cell) => cell.cell_type === 'code');
    assert.equal(programs.length, 4);
    for (const [i, item] of pair.entries()) {
      assert.equal(item.code.split(item.edit[0]).length, 2);
      assert.notEqual(item.output, item.other);
      assert.ok(readyPage('brief', boardPage(w, i)));
      for (const changed of [0, 1]) {
        const code = exampleCode(item, changed);
        assert.ok(validPage('demo', code));
        assert.deepEqual(programs[i * 2 + changed], { cell_type: 'code', metadata: {}, source: code, execution_count: null, outputs: [] });
      }
      for (const field of ['why', 'because', 'cue', 'work']) {
        assert.ok(item[field].length > 10);
        assert.ok(!file.includes(item[field]));
      }
    }
    for (let i = 0; i < 8; i++) assert.ok(speakerNotes(w, i).every((text) => text.trim()));
  }
});

test('Current and previous standard plans stay 50 minutes and custom wording never picks up an unrelated illustration', () => {
  for (let w = 1; w <= 14; w++) {
    const weekly = lecturePlan(w);
    assert.deepEqual(weekly.steps.map((_, i) => boardAt(weekly, i)), [0, undefined, undefined, 1, undefined]);
    const plan = gamePlan(w);
    for (const previous of [false, true]) {
      if (previous) plan.pages[0] = 'Week ' + w + ' · ' + topic(w) +
        '\nPredict what changes when we alter one input. Explain the rule, test it in Python and apply it to the class challenge.';
      const backup = JSON.stringify({ schema: Number(semesterKey.split(':').at(-1)), goal: 5, plans: { [w]: plan }, records: {} });
      const copy = { ...readTerm(backup).plans[w], week: w };
      assert.deepEqual(copy, plan);
      assert.ok(isPresentation(copy));
      assert.equal(lectureDurations(copy).reduce((a, b) => a + b), 50);
      assert.deepEqual(copy.steps.map((_, i) => boardAt(copy, i)), [0, undefined, undefined, 1, undefined, undefined, undefined, undefined]);
    }
    plan.pages[0] = 'My class';
    assert.equal(boardAt(plan, 0), undefined);
    assert.equal(boardAt(plan, 3), undefined);
    plan.pages[0] = boardPage(w, 1);
    assert.equal(boardAt(plan, 0), 1);
    plan.pages[0] += '!';
    assert.equal(boardAt(plan, 0), undefined);
  }
});

const base = { phase: 'lobby', round: 0, week: 8 };
const slide = (step, part, options = {}) => ({ ...base, type: 'slide', step, part, ...options });
const move = (step, from, to) => ({ ...base, type: 'illustrate', pauseId: 0, step, from, to });

test('An illustration belongs to the active host slide. A stale, skipped, paused or student move cannot advance it', () => {
  let room = { phase: 'lobby', weeks: [] };
  const start = slide(0, 'brief', { page: 'My example', board: 0 });
  for (const board of [-1, 2, null, false, '1', {}, 1.1]) assert.equal(teaching(room, null, { ...start, board }), false);
  for (const part of ['paper', 'off', 'check', 'exit', 'opinion', 'retry'])
    assert.equal(teaching(room, null, { ...start, part }), false);
  assert.equal(teaching(room, {}, start), false);
  assert.equal(teaching(room, null, start), 'room');
  const m = move(1, 0, 1);
  for (const patch of [{ step: 0 }, { phase: 'results' }, { round: 1 }, { pauseId: 1 }, { from: 1 }, { to: -1 }, { to: 2 }, { to: '1' }, { to: 0.1 }])
    assert.equal(teaching(room, null, { ...m, ...patch }), false);
  assert.equal(teaching(room, {}, m), false);
  assert.equal(teaching({ ...room, hold: { week: 8 } }, null, m), false);
  for (let from = 0; from < lastFrame; from++) {
    const action = move(1, from, from + 1);
    assert.equal(teaching(room, null, action), 'room');
    assert.equal(teaching(room, null, action), false);
    room = JSON.parse(JSON.stringify(room));
    assert.equal(room.segment.id, 1);
    const seg = { ...room.segment, cue: 'private', output: 'secret', target: 'hidden' };
    const visible = { id: 1, week: 8, part: 'brief', board: 0, frame: from + 1, page: start.page };
    assert.deepEqual(publicLesson({ ...room, segment: seg }, []).segment, visible);
    assert.deepEqual(projection({ segment: seg, term: 'private' }, 'ABC123').segment, visible);
    assert.deepEqual(publicSlide(visible), visible);
  }
  assert.equal(teaching(room, null, move(1, 4, 5)), false);
  assert.equal(teaching(room, null, move(1, 4, 3)), 'room');
  assert.equal(teaching(room, null, slide(1, 'brief', { page: 'Next' })), 'room');
  assert.equal(teaching(room, null, move(1, 3, 2)), false);
  assert.equal(teaching(room, null, move(2, 0, 1)), false);
});

test('Stepping through an explanation keeps the matched baseline, never reopens a check and never re-counts replies', () => {
  const room = { phase: 'lobby', weeks: [] };
  const seats = [{}, {}, {}];
  function launch(msg) {
    const previous = room.segment;
    assert.equal(teaching(room, null, msg), 'room');
    finishCheck(room, previous, seats);
  }
  launch(slide(0, 'check'));
  function answer(step, version) {
    for (const seat of seats)
      assert.ok(teaching(room, seat, { ...base, type: 'respond', step, values: [traceCard(8, version).answer] }));
  }
  answer(1, 5);
  launch(slide(1, 'explain', { board: 1 }));
  for (let from = -1; from < lastFrame; from++) {
    launch(move(2, from, from + 1));
    assert.equal(room.segment.baseline, 1);
    assert.deepEqual(publicLesson(room, seats).segment, { id: 2, week: 8, part: 'explain', board: 1, frame: from + 1 });
  }
  launch(slide(2, 'retry'));
  answer(3, 8);
  assert.deepEqual(responseStats(room, seats).comparison, { n: 3, before: 3, after: 3 });
  launch(slide(3, 'paper'));
  assert.deepEqual(room.closedChecks, [[8, 0, 3, 3], [8, 1, 3, 3]]);
});
