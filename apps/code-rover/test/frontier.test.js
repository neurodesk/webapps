import test from 'node:test';
import assert from 'node:assert/strict';
import { campaignAction, campaignTerm, ownCampaign, campaignReport } from '../live/campaign.js';
import { newRoom, newSeat } from '../live/engine.js';
import {
  blankSeason,
  combineTables,
  rankings,
  lectureProblem,
  jobFor,
  spread,
  validTable,
  operate,
} from '../src/league.js';
import { saveCheck, dueForLater, sequence } from '../src/follow-up.js';
import { screenCampaign } from '../src/campaign.js';
import { captured, readLecture, readBank } from '../src/lesson-bank.js';
import { readiness, expeditionAction, voyageReport } from '../live/expedition.js';
import { consult } from '../live/tutors.js';
import { coachSteps } from '../src/lenses.js';
import { traceCard, versions, today } from '../src/study-bank.js';
import { recordLeague } from '../src/league-ui.js';
import { exportProgress, importProgress, merge, withRecall } from '../src/journal.js';

function setup(kind, week = 8, season, attendance = 4) {
  const r = newRoom('key', 0),
    seats = [1, 2, 3, 4].map(newSeat);
  const send = (s, payload) =>
    campaignAction(
      r,
      s,
      { step: r.segment?.id || 0, stage: r.campaign?.stage, round: 0, phase: 'lobby', ...payload },
      seats,
      new Set(Array.from({ length: attendance }, (_, i) => i + 1)),
      () => 1928,
    );
  const launch = (k) => send(null, { type: 'campaign', kind: k, week, earlier: 0, season });
  assert.equal(launch(kind), 'room');
  return {
    r,
    seats,
    send,
    launch,
    report: () => campaignReport(r, seats, new Set()),
    close: () => send(null, { type: 'sealCampaign' }),
    play: (s, data) => send(s, { type: 'contribute', ...data }),
  };
}
test('club identity is fixed per room. Industry takes a mean and a valid result can only count once per shift', () => {
  const {
    r,
    play,
    seats: [a, b],
    report,
    close,
    send,
  } = setup('industry');
  for (let k = 0; k < 3; k++) {
    const u = [4, 3, 3 + k],
      v = [6, 1, 3 + k];
    const e = r.campaign,
      x = operate(e, e.bases[2], u),
      y = operate(e, e.bases[2], v);
    assert(!play(a, { club: 2, values: [-1, 2, 9 + k] }));
    assert(!play(a, { club: 2, values: [0, 2, 2] }));
    if (k) assert(!play(a, { club: 0, values: u }));
    assert(play(a, { club: 2, values: u }));
    assert(!play(a, { club: 2, values: v }));
    assert(play(b, { club: 2, values: v }));
    assert(!send(a, { type: 'sealCampaign' }));
    assert(!send(b, { type: 'sealCampaign', stage: k - 1 }));
    const frame = screenCampaign(report().public);
    assert(!frame.points && !frame.totals);
    assert(close());
    assert.deepEqual(
      e.bases[2],
      x.map((n, i) => Math.floor((n + y[i]) / 2)),
    );
  }
  assert.equal(report().public.points[2], campaignTerm(r).league[7][2]);
  assert.equal(rankings(r.league)[0].i, 2);
  assert(!close());
});
test('unfixed bugs spread, accepted fixes clear them, championship bests survive a new room and duplicate imports', () => {
  const { r, close, play, seats } = setup('outbreak');
  const original = r.campaign.mask;
  close();
  assert.equal(r.campaign.mask, spread(original));
  for (let i = 1; i <= 2; i++) {
    for (const [id, p] of seats.entries()) {
      assert(!play(p, { club: id, values: [0] }));
      assert(play(p, { club: id, values: jobFor(r.campaign).target }));
    }
    close();
  }
  assert.equal(r.campaign.mask, 0);
  const table = r.league;
  assert(validTable(table));
  assert.deepEqual(table[7], [180, 180, 180, 180]);
  assert.deepEqual(combineTables(table, table, blankSeason()), table);
  const final = setup('finale', 14, table);
  for (let k = 0; k < 3; k++) {
    const t = jobFor(final.r.campaign);
    assert(final.play(final.seats[0], { club: 1, values: t.target }));
    final.close();
  }
  assert.equal(rankings(final.report().public.season)[0].points, 480);
  assert.deepEqual(final.r.league[7], [0, 0, 0, 0]);
});
test('blackout protects answers, original work and private matched results through every transition', () => {
  for (const n of [2, 3]) {
    const { r, report, seats, play, close, send } = setup('blackout');
    const sample = seats.slice(0, n);
    const answer = lectureProblem(8, 0).answer,
      second = lectureProblem(8, 1).answer;
    for (const p of sample) {
      assert(play(p, { answer: p.id === 1 ? 'wrong' : answer }));
      assert(!ownCampaign(r, p).cadet.first);
      assert(!play(p, { answer }));
    }
    assert.deepEqual(Object.keys(screenCampaign(report().public).question), ['code', 'prompt']);
    assert(!JSON.stringify(r).includes('wrong'));
    close();
    assert.equal(report().public.question.answer, answer);
    assert(!play(seats[3], { answer }));
    close();
    assert(!report().public.question.answer);
    for (const p of seats) assert(play(p, { answer: second }));
    assert(!report().desk.trend);
    assert(!ownCampaign(r, seats[0]).cadet.second);
    close();
    assert.equal(ownCampaign(r, seats[0]).cadet.second, 2);
    assert(!screenCampaign(report().public).trend);
    if (n === 2) assert(!report().desk.trend && !r.trends);
    else assert.deepEqual(report().desk.trend, [8, 3, 2, 3, -1]);
    for (const p of sample) {
      assert(send(p, { type: 'react', value: 2 }));
      assert(!send(p, { type: 'react', value: 1 }));
    }
    assert.equal(!!report().desk.reactions, n === 3);
    assert(!report().public.reactions);
  }
});
test('seven-day follow-up requires a complete pair and express permission to share two earlier outcomes', () => {
  const { r, report, seats, close, play } = setup('later');
  const answer = lectureProblem(8, 2).answer;
  assert(!play(seats[0], { answer, pair: [2, 1] }));
  assert(!play(seats[0], { answer, consent: true, pair: [2, 0] }));
  assert(play(seats[0], { answer }));
  for (const p of seats.slice(1)) assert(play(p, { answer, consent: true, pair: [1, 2] }));
  assert(!report().desk.trend);
  close();
  assert.deepEqual(campaignTerm(r).trends, [[8, 3, 0, 3, 3]]);
  assert(!report().public.trend);
});
test('first attempts, club, paint and delayed evidence survive backups. Today prioritises an overdue follow-up', () => {
  const player = { data: { 'trail-1': { location: 287, club: 2, cache: 7, crew: 2, finish: 3 } }, save() {} };
  assert(saveCheck(player, 4, 0, false, 21002));
  assert(!saveCheck(player, 4, 0, true, 21002));
  assert(!saveCheck(player, 4, 1, true, 21003));
  assert(saveCheck(player, 4, 1, true, 21002));
  assert(!dueForLater(player.data['trail-4'].recall, 21008));
  assert(!saveCheck(player, 4, 2, true, 21008));
  assert.equal(sequence(player.data, 5, 14, 21009)[0].w, 4);
  assert(saveCheck(player, 4, 2, true, 21009));
  assert.deepEqual(importProgress(exportProgress(player.data)), player.data);
  assert.throws(() => exportProgress({ 'trail-1': { club: 4 } }));
  assert.throws(() => exportProgress({ 'trail-1': { recall: [21002, 1, 2, 21003, 2] } }));
  const unfinished = { data: { 'trail-1': { recall: [21001, 2, 0, 0, 0] } }, save() {} };
  assert(saveCheck(unfinished, 1, 0, false, 21002));
  assert.deepEqual(unfinished.data['trail-1'].recall, [21002, 1, 0, 0, 0]);
  assert.throws(() => exportProgress({ 'trail-1': { recall: [1, 2, 3] } }));
});
test('tutor relay enforces the current assignment, consent, size, round, attempt and one failed check', () => {
  const room = { weeks: [1], phase: 'code', tutors: ['token', 'other'] };
  const seat = { id: 3, turns: [{ help: true, assigned: 1, assignment: 'a', runs: 1, mask: 1, totalChecks: 2 }] };
  const payload = {
    phase: 'code',
    round: 1,
    consent: true,
    tutor: 1,
    assignment: 'a',
    code: 'local_marker',
    check: 1,
    attempt: 1,
  };
  const before = JSON.stringify([room, seat]);
  assert.deepEqual(consult(room, seat, payload), { id: 3, round: 1, code: 'local_marker', check: 1 });
  for (const bad of [
    { consent: false },
    { round: 0 },
    { tutor: 2 },
    { assignment: 'old' },
    { code: 'ø'.repeat(601) },
    { attempt: 0 },
    { check: 0 },
    { check: 2 },
    { code: 'abc\u202e' },
  ])
    assert(!consult(room, seat, { ...payload, ...bad }));
  assert.deepEqual(consult(room, seat, { ...payload, withdraw: true }), { id: 3, round: 1 });
  assert.equal(before, JSON.stringify([room, seat]));
  assert(!consult({ ...room, hold: {} }, seat, payload));
  assert(!consult(room, null, payload));
});
test('lecture exports capture only published demonstrations, built-in revealed polls and checkpoints', () => {
  const s = {
    host: true,
    round: 1,
    choices: ['1', '2', '3'],
    question: '2+1',
    reason: 'Add',
    segment: { week: 1, id: 2, part: 'check' },
    campaign: { id: 5, kind: 'demo', version: 1, code: 'print(4)' },
    rows: ['PRIVATE'],
    puzzles: ['PRIVATE'],
    assignment: 'PRIVATE',
  };
  assert(!captured(s).some(([, f]) => f.kind === 'poll'));
  s.answer = 2;
  const frames = captured(s).map(([, f]) => f);
  assert.equal(frames.length, 3);
  assert(!JSON.stringify(frames).includes('PRIVATE'));
  assert.deepEqual(readLecture(JSON.stringify({ lecture: 1, frames })), frames);
  assert(!captured({ ...s, custom: true }).some(([, f]) => f.kind === 'poll'));
  assert.throws(() => readLecture('{"lecture":1,"frames":[{"kind":"checkpoint","week":99}]}'));
  assert.throws(() => readLecture(' '.repeat(200001)));
});
test('challenge reuse saves no seat data, validates imported keys and hides the solution until the vote ends', () => {
  const item = { title: 'What is 1+1?', options: ['1', '2', '3'], key: 1, explain: 'two', id: 'private' };
  const clean = readBank(JSON.stringify({ bank: 1, items: [item] }))[0];
  assert(!clean.id);
  const r = newRoom('k', 0);
  const launch = (library) =>
    expeditionAction(
      r,
      null,
      {
        type: 'expedition',
        kind: 'puzzle',
        library,
        round: 0,
        phase: 'lobby',
        step: 0,
        week: 1,
        routes: Array(14).fill(0),
      },
      [],
      () => 123,
    );
  assert(!launch({ ...item, key: 3 }));
  assert(!launch({ ...item, title: 'test\u200b' }));
  assert(launch(item));
  assert(!r.voyage.puzzle.id);
  const publicEvent = voyageReport(r, []).public;
  assert(!publicEvent.explain && publicEvent.key === undefined);
});
test('local coach draws on actual traceback or failed check and stays quiet on success. Pilot times need three seats', () => {
  const task = { week: 1, checks: [['Check velocity']] };
  assert.equal(coachSteps(task, { checks: [true] }, '').length, 0);
  assert.match(coachSteps(task, { checks: [false] }, '')[0], /velocity/);
  const hints = coachSteps(task, { error: 'NameError: power', traceback: 'line 2' }, 'reading=2\nprint(power)');
  assert.match(hints[0], /print\(power\)/);
  assert.match(hints[1], /spelling/);
  const people = [20, 10, 40].map((firstRun, i) => ({ id: i + 1, firstRun }));
  assert(!readiness(people.slice(1)).execution);
  assert.deepEqual(readiness(people).execution, { n: 3, median: 20, p90: 40 });
});
test('large club events reward distinct contributors and joint containment', () => {
  for (const kind of ['outbreak', 'finale']) {
    for (const n of [10, 800]) {
      const { r, play, close } = setup(kind, 4, undefined, n);
      for (let i = 1; i <= 10; i++)
        assert(play(newSeat(i), { club: i <= 7 ? 0 : i - 7, values: jobFor(r.campaign).target }));
      close();
      const [leader, other] = r.campaign.shifts[0];
      assert(leader > other);
      assert(other < 100);
      if (n === 800) assert(leader < 10);
      if (kind === 'outbreak' && n === 10) assert.equal(leader, 100);
    }
  }
});
test('reserved recall prompts, eligibility after an early reveal, and complete records through merges', () => {
  for (let w = 1; w <= 14; w++) {
    const seen = new Set(Array.from({ length: versions }, (_, i) => traceCard(w, i + 1).code));
    for (const part of [0, 1, 2]) {
      const { code } = lectureProblem(w, part);
      assert(!seen.has(code), 'week ' + w + ' prompt ' + part);
      seen.add(code);
    }
  }
  const now = today();
  const player = { data: { 'trail-1': { recall: [now - 5, 1, 2, 0, 0] } }, save() {} };
  recordLeague(player, { week: 1, kind: 'later', closed: true }, { later: 2 });
  assert.equal(player.data['trail-1'].previewed, true);
  assert.equal(player.data['trail-1'].recall[4], 0);
  const completed = [100, 1, 2, 107, 2],
    partial = [110, 2, 0, 0, 0];
  const work = { 'trail-1': { recall: completed, code: 'my old scout' } };
  const copy = { 'trail-1': { recall: partial, code: 'my new scout' } };
  merge(work, copy);
  assert.deepEqual(work['trail-1'].recall, completed);
  const chosen = withRecall(copy, work);
  assert.deepEqual(chosen['trail-1'], { recall: completed, code: 'my new scout' });
  assert.deepEqual(copy['trail-1'].recall, partial);
  merge(work, { 'trail-1': { recall: [110, 1, 1, 117, 1] } });
  assert.equal(work['trail-1'].recall[0], 110);
});
