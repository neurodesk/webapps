import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignReport } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { baseline, drive, limit } from '../src/connected-games.js';
import { branchShift, rewind } from '../src/shift-replay.js';
import { raceCourse, validGates, weatherAt } from '../src/terrain-course.js';
import { gamePlan, isPresentation, lecturePlan, slotMinutes, teachingNotes } from '../src/lecture-run.js';
import { teaching, finishCheck, publicLesson, privateLesson, ownLesson } from '../live/seminar.js';
import { predictionModel } from '../src/prediction-model.js';
import { traceCard } from '../src/study-bank.js';
import {
  firstRecall,
  followTopic,
  pendingWindow,
  joinFollow,
  retentionCard,
  validFollow,
} from '../src/retention.js';
import { withRecall, importProgress, exportProgress } from '../src/journal.js';
import { handwrittenSet, saveHandwriting } from '../src/handwritten.js';
import { comparison, checkpoints } from '../src/pip-checkpoints.js';
import { returnDelay } from '../src/room-client.js';

test('Closing a check records eligible evidence immediately and advancing does not double count it', () => {
  const segment = { part: 'retry', week: 1, id: 7 };
  const room = { phase: 'lobby', weeks: [], segment };
  const roster = [true, false, true].map((correct, id) => ({ id: id + 1, reply: { step: 7, correct: [correct] } }));
  const reveal = { step: 7, phase: 'lobby', round: 0, pauseId: 0, type: 'revealCheck' };
  assert(teaching(room, null, reveal, roster));
  assert.deepEqual(room.closedChecks, [[1, 1, 3, 2]]);
  room.segment = { part: 'off', id: 8, week: 1 };
  finishCheck(room, segment, roster);
  assert.deepEqual(room.closedChecks, [[1, 1, 3, 2]]);
});

test('One revised check counts once. Only the current lecturer can freeze and reveal it', () => {
  const segment = { part: 'check', week: 1, id: 7 };
  const room = { phase: 'lobby', weeks: [], segment, pauseId: 2 };
  const seat = { id: 42 }, roster = [seat];
  const request = { step: 7, phase: 'lobby', round: 0, pauseId: 2 };
  const respond = (value, revision) => teaching(room, seat, {
    ...request, type: 'respond', values: [String(value)], revision,
  }, roster);
  const close = (sender, extra) => teaching(room, sender, { ...request, type: 'revealCheck', ...extra }, roster);
  const match = predictionModel(1, 5).value;
  assert(respond(match, 0));
  assert.equal(room.traceMatches.count, 1);
  assert(!respond(25, 0));
  assert(!respond(25, 2));
  assert(respond(25, 1));
  assert.equal(room.traceMatches.count, 0);
  assert.equal(ownLesson(room, seat).answerRevision, 1);
  assert.deepEqual(seat.reply.correct, [true]);
  assert(!close(seat));
  assert(!close(null, { step: 5 }));
  assert(!close(null, { pauseId: 1 }));
  assert.deepEqual(publicLesson(room, roster).segment, { part: 'check', week: 1, id: 7 });
  assert(close(null));
  assert(!segment.traceHits);
  assert(!respond(2, 2));
  assert(!close(null));
  assert.deepEqual(publicLesson(room, roster).segment.results, { n: 1, correct: [1] });
  room.segment = { part: 'off', id: 8, week: 1 };
  finishCheck(room, segment, roster);
  assert(!room.closedChecks);
});

test('Weekly lectures finish on the exit check and extended plans retain paper practice', () => {
  assert.equal(
    slotMinutes.reduce((a, b) => a + b),
    50,
  );
  for (let w = 1; w <= 14; w++) {
    const plan = lecturePlan(w);
    assert(isPresentation(JSON.parse(JSON.stringify(plan))));
    assert.deepEqual(plan.steps, ['brief', 'check', 'demo', 'explain', 'exit']);
    assert.deepEqual(gamePlan(w).steps.slice(-2), ['paper', 'exit']);
    plan.pages[2] += ' ';
    assert(!isPresentation(plan));
  }
});
test('A named misconception needs three matching incorrect answers and a closed slide. It stays private', () => {
  for (let w = 1; w <= 14; w++)
    for (const [part, v] of [
      ['check', 5],
      ['retry', 8],
    ])
      for (const n of [2, 3]) {
        const model = predictionModel(w, v);
        const right = traceCard(w, v).answer;
        assert.notEqual(model.value, Number(right), 'W' + w + ' ' + v);
        const slide = { id: 1, week: w, part },
          room = { phase: 'lobby', weeks: [], segment: slide };
        const seats = Array.from({ length: 5 }, (_, i) => ({ id: i + 1 }));
        for (const seat of seats) {
          const message = {
            type: 'respond',
            round: 0,
            phase: 'lobby',
            step: 1,
            values: [String(seat.id <= n ? model.value : right)],
          };
          assert(teaching(room, seat, message));
          assert(!teaching(room, seat, message));
          assert.deepEqual(Object.keys(seat.reply).sort(), ['correct', 'step']);
        }
        assert(!privateLesson(room, seats).patterns);
        finishCheck(room, slide, seats);
        assert(!room.patterns);
        room.segment = { id: 2, part: 'off' };
        finishCheck(room, slide, seats);
        const p = privateLesson(room, seats);
        assert.deepEqual(p.patterns, n === 3 ? [[w, v, 3, 5]] : undefined);
        assert.doesNotMatch(JSON.stringify(publicLesson(room, seats)), /patterns|traceMatches/);
        assert.equal(teachingNotes(p, []).includes(model.label), n === 3);
      }
});
function setup(kind, size = 12, week = 14) {
  const room = { phase: 'lobby', weeks: [] };
  const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
  const online = new Set(seats.map((s) => s.id));
  const send = (seat, m) =>
    campaignAction(
      room,
      seat,
      { round: 0, phase: 'lobby', step: room.segment?.id ?? 0, stage: room.campaign?.stage ?? 0, ...m },
      seats,
      online,
      () => 0xfedcba98,
    );
  assert(send(null, { type: 'campaign', kind, week, earlier: 0 }));
  return { room, seats, send, report: () => campaignReport(room, seats, online) };
}
test('Only the lecturer can select one of twelve distinct consented gate sets, carried across a restore', () => {
  for (const bad of [
    null,
    [0, 0, 2, 3],
    [0, 1, 2, 12],
    [0, 1, 2, NaN],
    [-0, 1, 2, 3],
    [0, 1, 2, 3, 4],
    [0, 1, 2, 3.5],
  ])
    assert(!validGates(bad));
  const { room, seats, send, report } = setup('roverConvoy', 16);
  const gates = [0, 4, 8, 2];
  const message = { type: 'contribute', values: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], gates };
  assert(!send(seats[0], message));
  assert(!send(seats[0], { ...message, gates: [3, 4, 5, 3], consent: true }));
  for (const [i, seat] of seats.entries()) {
    const offer = i === 0 ? gates : [0, 1, 2 + Math.floor(i / 8), 4 + (i % 8)];
    assert(send(seat, { ...message, consent: true, gates: offer }));
    assert(!send(seat, { ...message, consent: true, gates: offer }));
  }
  assert.equal(report().desk.circuits.length, 12);
  assert.doesNotMatch(JSON.stringify(report().public), /"(circuits|offers|gates|path|policies|lanes)":/);
  room.campaign = JSON.parse(JSON.stringify(room.campaign));
  const close = { type: 'sealCampaign', course: 0 };
  assert(!send(seats[0], close));
  assert(!send(null, { ...close, course: 12 }));
  assert(send(null, close));
  assert(!room.campaign.offers);
  assert.deepEqual(
    room.campaign.prompt.demand.filter((_, i) => i % 4 === 3),
    gates,
  );
  assert(!send(null, close));
  assert(!send(seats[0], { ...message, consent: true }));
  assert(!send(seats[0], { type: 'contribute', stage: 0, values: message.values }));
  assert(!report().desk.circuits);
});
test('The final covers all decisions three times, overspeed costs a recovery second and only full crews produce standings', () => {
  for (let stage = 0; stage < 3; stage++)
    for (const seed of [0, 1, 0x80000000, 0xffffffff]) {
      const demand = raceCourse(seed, stage, [3, 5, 7, 9]);
      assert.equal(demand.length, stage === 2 ? 48 : 16);
      for (let i = 0; i < demand.length; i += 16) assert.equal(new Set(demand.slice(i, i + 16)).size, 12);
      const e = { stage, prompt: { demand } };
      const ideal = Array.from({ length: 12 }, (_, i) => limit(i, stage));
      assert.equal(drive(e, ideal).points, 100);
      const run = drive(e, Array(12).fill(5));
      assert.equal(run.rows[1][5], stage === 2);
    }
  for (const size of [11, 12]) {
    const { room, seats, send } = setup('roverConvoy', size);
    for (let h = 0; h < 3; h++) {
      const values = Array.from({ length: 12 }, (_, i) => limit(i, h));
      for (const seat of seats) assert(send(seat, { type: 'contribute', values }));
      assert(send(null, { type: 'sealCampaign' }));
    }
    const board = screenCampaign(room.campaign);
    assert.deepEqual(
      board.history.map((rows) => rows[0].length),
      size === 12 ? [16, 16, 48] : [],
    );
    assert.equal(!!room.heats, size === 12);
  }
});
test('Every hourly fork reproduces a reference rescue from the exact weather and starting conditions without altering the outcome', () => {
  for (let week = 1; week <= 14; week++) {
    const { room, seats, send } = setup('relayRescue', 12, week);
    for (let h = 0; h < 3; h++) {
      assert(!screenCampaign(room.campaign).starts);
      for (const seat of seats)
        assert(send(seat, { type: 'contribute', values: baseline(room.campaign, (seat.id - 1) % 4) }));
      assert(send(null, { type: 'sealCampaign' }));
    }
    const e = screenCampaign(room.campaign),
      saved = JSON.stringify(e);
    assert.deepEqual(e, screenCampaign(e));
    assert.equal(e.starts.length, 3);
    for (let stage = 0; stage < 3; stage++) {
      assert.equal(new Set([1, 2, 3, 4].map((h) => weatherAt(week, stage, h))).size, 4);
      for (let h = 0; h < 6; h++)
        for (let desk = 0; desk < 4; desk++) {
          const initial = rewind(e, stage, h);
          const result = branchShift(e, stage, h, desk, baseline(initial, desk));
          assert.deepEqual(result.after, result.before);
          assert.equal(result.delta, 0);
          assert.equal(result.first, -1);
        }
      const alt = branchShift(e, stage, 2, 1, Array(6).fill(0));
      assert.deepEqual(alt.after.slice(0, 2), alt.before.slice(0, 2));
      assert.equal(alt.first, 2);
    }
    assert.equal(JSON.stringify(e), saved);
  }
});
test('A 56-mark exam schedules only fully marked topics and fresh, non-repeatable 7 and 28 day checks', () => {
  const data = {};
  const exam = handwrittenSet(data, 14, 150, 42);
  assert.equal(new Set(exam.items.map((r) => r.w)).size, 14);
  exam.items[0].written = true;
  exam.items[0].paper = 'incorrect';
  exam.items[0].mark = 3;
  saveHandwriting(data, exam);
  assert.equal(Object.values(data).filter((r) => r.follow).length, 1);
  for (let w = 1; w <= 14; w++)
    for (let v = 1; v <= 20; v++) {
      const log = {};
      followTopic(log, w, v, 1000);
      const row = log['lens-' + w].follow[0];
      const a = retentionCard(w, row, 7),
        b = retentionCard(w, row, 28);
      assert.equal(new Set([a.answer, b.answer, traceCard(w, v).answer]).size, 3);
      assert.equal(pendingWindow(row, 1006), 0);
      assert.equal(pendingWindow(row, 1027), 7);
      assert.equal(pendingWindow(row, 1028), 28);
      assert(!firstRecall(log, w, 1000, v, 7, Number(a.answer) + 1, 1007).hit);
      assert(!firstRecall(log, w, 1000, v, 7, Number(a.answer), 1007));
      assert(firstRecall(log, w, 1000, v, 28, Number(b.answer), 1028).hit);
      assert.equal(pendingWindow(row, 1029), 0);
      assert(validFollow([row]));
      assert.deepEqual(importProgress(exportProgress(log)), log);
      assert.deepEqual(withRecall({}, log), log);
    }
  assert(!validFollow([[1000, 1, 1028, 0]]));
  assert(!validFollow([[1000, 1, 0, -1027]]));
  assert.deepEqual(joinFollow([[1000, 1, -1008, 0]], [[1000, 1, 1009, 1028]]), [[1000, 1, -1008, 1028]]);
});
test('Pip compares checkpoint values in order, handles unavailable values and accepts numeric tolerance', () => {
  const rows = checkpoints(3);
  const values = comparison(rows, [1, 6, 0, 0, 1, 4.00000001]);
  assert.deepEqual(
    values.map((r) => r.correct),
    [true, false, true],
  );
  assert.equal(values[1].value, null);
  assert.equal(comparison(rows, [1, 6]), null);
});
test('A network return gives staff priority, then queued student answers, with idle handshakes staggered', () => {
  assert.equal(
    returnDelay(true, false, () => 0.9),
    0,
  );
  assert.equal(
    returnDelay(false, true, () => 0.9),
    2880,
  );
  assert.equal(
    returnDelay(false, false, () => 0.9),
    4500,
  );
});

test('A same-week demo and game preserve the check cohort for a retry without exposing individual results', () => {
  const room = { phase: 'lobby', weeks: [] };
  const seats = [1, 2, 3, 4].map((id) => ({ id }));
  const online = new Set(seats.map((s) => s.id));
  const meta = () => ({ round: 0, phase: 'lobby', step: room.segment?.id ?? 0 });
  const slide = (part) => assert(teaching(room, null, { type: 'slide', part, week: 8, ...meta() }));
  const launch = (kind, week = 8) =>
    assert(
      campaignAction(
        room,
        null,
        { type: 'campaign', kind, week, earlier: 0, ...meta() },
        seats,
        online,
        () => 99,
      ),
    );
  const answer = (seat, n) =>
    assert(teaching(room, seat, { type: 'respond', values: [String(n)], ...meta() }));
  slide('check');
  for (const seat of seats.slice(0, 3)) answer(seat, seat.id === 1 ? traceCard(8, 5).answer : -1);
  launch('demo');
  slide('explain');
  launch('floodWatch');
  slide('retry');
  for (const seat of seats.slice(1)) answer(seat, traceCard(8, 8).answer);
  assert(!privateLesson(room, seats).responses.comparison);
  answer(seats[0], traceCard(8, 8).answer);
  assert.deepEqual(privateLesson(room, seats).responses.comparison, { n: 3, before: 1, after: 3 });
  assert(!publicLesson(room, seats).comparison);
  launch('demo', 7);
  assert.equal(room.segment.baseline, undefined);
});
test('No fabricated numeric checkpoint for blank or non-integral battery input', () => {
  for (const s of ['', '  ', '14.2', '5e2'])
    assert(!checkpoints(2, s).some(([expr]) => expr === 'remaining'));
  assert.deepEqual(checkpoints(2, ' 42 ')[1], ['remaining', 34]);
});
