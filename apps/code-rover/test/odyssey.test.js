import { comparisonQuestion } from '../live/explanations.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, campaignTerm, ownCampaign } from '../live/campaign.js';
import { remoteFrame } from '../live/remote.js';
import { screenCampaign } from '../src/campaign.js';
import { waitingForAck } from '../src/room-client.js';
import { football, rivals, activeTactic, forage } from '../src/football.js';
import { emergency, ending, growth } from '../src/odyssey.js';
import { exportProgress, importProgress, journal, merge } from '../src/journal.js';
import { previousProgress, progressKey } from '../src/save-keys.js';
import { readTerm } from '../src/semester.js';
import { crossingTask, knowledge } from '../src/crossing.js';
import { compareRun } from '../src/lenses.js';
import { assessmentDay, revisionPlan, calendarFile } from '../src/teaching.js';
import { chronology, timeline, lecturerReport } from '../src/director.js';
import { combineFixtures, validTrials, table, resultsFor } from '../src/odyssey-live.js';

const a = [1, 2, 3, 3, 3, 3, 1, 2, 1, 2, 1, 2];
function lobby(n = 16) {
  let room = newRoom('teacher', 1800000000000),
    seats = Array.from({ length: n }, (_, i) => newSeat(i + 1));
  const online = new Set(seats.map((s) => s.id));
  let seed = 17;
  const random = () => (seed = (seed * 161 + 71) % 7993);
  const send = (i, m) =>
    campaignAction(
      room,
      i ? seats[i - 1] : null,
      { phase: 'lobby', round: 0, stage: room.campaign?.stage, step: room.segment?.id || 0, ...m },
      seats,
      online,
      random,
    );
  return {
    start: (kind, extra = {}) => send(0, { kind, type: 'campaign', week: 9, earlier: 0, ...extra }),
    close: (confirmGroup = 3) => send(0, { type: 'sealCampaign', confirmGroup }),
    play: (i, m) => send(i, { type: 'contribute', ...m }),
    resume: () => {
      [room, seats] = JSON.parse(JSON.stringify([room, seats]));
    },
    view: () => campaignReport(room, seats, online),
    term: () => campaignTerm(room),
    remote: () => remoteFrame(room, true),
    seat: (i) => ownCampaign(room, seats[i - 1]).cadet,
  };
}
test('Football mirrors kickoffs, checks bounded policies, and makes no idle tactic eligible', () => {
  assert(!activeTactic(Array(12).fill(4)));
  for (const policy of [null, [], [...a, 2], a.map((x) => x - 0.5), a.map(() => 8)])
    assert.equal(football(policy), null);
  for (let i = 0; i < 20; i++)
    for (const b of rivals) {
      const match = football(a, b, i, true);
      assert.equal(match.frames.length, 440);
      assert.deepEqual(match.goals, football(b, a, i).goals.reverse());
      const same = football(b, b, i);
      assert.equal(same.goals[0], same.goals[1]);
      assert(match.points >= 0 && match.points <= 100);
    }
});
test('Football entries survive a reconnect and no policy leaves the classroom', () => {
  const l = lobby();
  assert(!l.start('football'));
  assert(!l.start('football', { group: -1 }));
  assert(l.start('football', { group: 3 }));
  assert(!l.play(1, { values: Array(12).fill(0) }));
  for (let i = 1; i <= 7; i++) assert(l.play(i, { values: a, score: 500 }));
  l.resume();
  assert(!l.play(1, { values: a }));
  assert(!l.play(8, { values: a, stage: 1 }));
  const s = l.view().public;
  assert(
    !waitingForAck(
      { round: 0, phase: 'lobby', type: 'contribute', step: s.id, stage: 0 },
      { round: 0, phase: 'lobby', campaign: s, me: { cadet: l.seat(2) } },
    ),
  );
  assert(!s.final && !s.average && !s.best && !s.group && !l.seat(1).matchPoints);
  assert.equal(l.view().desk.tutorial, 3);
  assert(!l.close(0));
  assert(!l.close(null));
  assert(l.close());
  const final = l.view().public;
  assert.equal(final.final.length, 6);
  assert.equal(final.average, football(a, rivals[0], 16).points);
  assert.equal(l.seat(1).matchPoints, final.average);
  assert.deepEqual(screenCampaign(final), final);
  assert(!JSON.stringify(final).includes('policy'));
  assert.deepEqual(l.term().fixtures, [[9, 3, 7, final.average * 7]]);
  assert(!l.play(8, { values: a }));
});
test('Comparison requires opt-in and hides assignment, keys and both arms until enough matched responses', () => {
  for (const n of [4, 16]) {
    const l = lobby(n + 1);
    assert(!l.start('compare'));
    assert(l.start('compare', { optIn: true }));
    const reply = { pick: 0, optIn: true };
    assert(!l.play(1, { pick: 0 }));
    assert(!l.play(1, { pick: 7, optIn: true }));
    for (let i = 1; i <= n; i++) assert(l.play(i, reply));
    assert.equal(l.remote().label, 'Next stage');
    const safe = () => {
      const s = l.view().public;
      assert.deepEqual(screenCampaign(s), s);
      assert(!s.seed && !s.question.key && !s.arms && !('entries' in s) && !s.participants && !s.trial);
      if (!s.closed) assert(!s.reveal && !l.view().desk.trial && !l.term().trials);
    };
    safe();
    assert(l.close());
    l.resume();
    safe();
    assert(!l.play(n + 1, reply));
    assert(!l.seat(n + 1).explanation);
    const variants = new Set();
    for (let i = 1; i <= n; i++) {
      const me = l.seat(i);
      variants.add(me.explanation);
      assert(!('arm' in me) && !('hit' in me));
      if (i < n) {
        assert(l.play(i, reply));
        assert(!l.play(i, reply));
      }
    }
    assert.equal(variants.size, 2);
    safe();
    assert(l.close());
    safe();
    assert.equal(l.view().public.reveal.length, 2);
    if (n === 4) assert(!l.term().trials && !l.view().desk.trial);
    else {
      const r = l.view().desk.trial;
      assert(validTrials([r]));
      assert.deepEqual([r[1], r[5]], [8, 8]);
      assert.equal(r[2] + r[6], 15);
      assert.deepEqual(l.term().trials, [r]);
    }
  }
  assert(!validTrials([[1, 20, 20, 3, 9, 2, 2, 2, 2]]));
});
test('Tutorial totals combine entries by week and room once, including exported mid-class results', () => {
  const x = { 1800000000000: [[2, 1, 10, 700]] },
    y = {
      1800000000000: [
        [2, 1, 10, 700],
        [3, 1, 3, 120],
      ],
    },
    z = { 1800000000001: [[2, 1, 30, 2700]] };
  assert.deepEqual(combineFixtures(y, x, z), combineFixtures(x, y, z));
  assert.deepEqual(table(combineFixtures(z, x, x, y)), [{ id: 1, weeks: 2, points: 125 }]);
  assert.throws(() => combineFixtures(x, { 1800000000000: [[2, 1, 10, 800]] }));
  for (const bad of [
    [2, 1, 2, 100],
    [3, 1, 50, 5001],
    [2, '=5', 10, 10],
  ])
    assert.throws(() => combineFixtures({ 1800000000000: [bad] }));
});
test('Lecturer backups protect plans, trajectories and grouped results', () => {
  const r = {
    units: Array(14).fill(0),
    lessons: [{ week: 3, votes: 10, correct: 4 }],
    surveys: [[3, 10, 8, 4, 9]],
    branches: [[3, 1, 6, 5]],
    trials: [[3, 6, 5, 3, 4, 6, 6, 3, 5]],
    fixtures: [[3, 1, 4, 100]],
  };
  r.sequence = chronology(r, 'VS');
  assert.deepEqual(
    timeline(r).map((a) => a[2]),
    [4, 4, 5],
  );
  const data = {
    schema: 1,
    goal: 6,
    plans: { 3: { when: '', steps: ['football', 'compare'], discipline: 0 } },
    records: { 1800000000000: r },
  };
  const d = readTerm(JSON.stringify(data));
  assert.deepEqual(d, data);
  assert.equal(table(resultsFor(d))[0].points, 25);
  assert.match(lecturerReport(d), /Review W2/);
  r.trials[0][2] = 2;
  assert.throws(() => readTerm(JSON.stringify(data)));
});
test('Three endings, all weeks open, creature growth and strict progress backups', () => {
  const outcomes = new Set();
  for (const n of [2, 7, 11]) {
    const data = {};
    for (let i = 1; i <= 14; i++) {
      const route = i <= n ? 1 : 2;
      data['odyssey-' + i] = { route, code: emergency(i, route).solution, solved: true };
      data['fauna-' + i] = { solved: true };
    }
    data['peer-1'] = { parts: [1, 4, 2, 3, 8], code: 'draft' };
    data['crossing-3'] = { best: 3, notes: 'text', needsReview: false, solved: true };
    const read = importProgress(exportProgress(data));
    assert.deepEqual(read, data);
    assert.equal(growth(read, 14), 3);
    outcomes.add(ending(read).final);
  }
  assert.equal(outcomes.size, 3);
  assert(!ending({}).final);
  assert(!forage(Array(12).fill(0), 3).won);
  assert.throws(() => exportProgress({ 'peer-3': { parts: [1, 3, 8, 4, 2] } }));
});
test('A near-full device can export the upgraded journal without damaging the prior record', (t) => {
  const old = JSON.stringify({ 'week-6': { code: 'x'.repeat(120000) } });
  const saved = new Map([[previousProgress, old]]);
  globalThis.localStorage = {
    getItem: (k) => saved.get(k) ?? null,
    setItem: () => {
      throw Error('quota');
    },
    removeItem: (k) => saved.delete(k),
  };
  globalThis.window = { addEventListener() {} };
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  const label = {};
  const j = journal({}, label);
  j.data['odyssey-3'] = { route: 1, solved: true };
  j.save();
  assert(!saved.has(progressKey));
  assert.equal(saved.get(previousProgress), old);
  assert(importProgress(exportProgress(j.data))['odyssey-3'].solved);
  assert(!label.textContent.includes('Saved on this device'));
});
test('Coach compares runs without conflating tasks, and graph evidence drives a local calendar', () => {
  const task = { week: 3 },
    error = { error: 'NameError: n' };
  assert(!compareRun(task, error, 'n'));
  assert.match(compareRun(task, error, 'm'), /same obstacle/);
  assert(!compareRun(task, { checks: [true] }, 'n'));
  assert(!compareRun(task, error, 'm'));
  const d = {
    'flight-5': { date: 991 },
    'week-3': { solved: true },
    'cadet-3': { evidence: [980, 2, 1, 1, 2, 0, 3] },
  };
  assert.equal(knowledge(d)[2].stateLabel, 'Mastered');
  d['crossing-3'] = { needsReview: true };
  assert.equal(knowledge(d)[2].stateLabel, 'Review');
  const rows = revisionPlan(d, 1, 5, 985);
  assert.equal(rows[0].w, 3);
  assert(rows.every((r) => r.date < 991));
  const file = calendarFile(rows, 5);
  assert.equal(file.match(/BEGIN:VEVENT/g).length, 5);
  assert(!file.includes('needsReview'));
});

test('Assessment dates survive text-only controls and reject rollover and malformed dates', () => {
  assert.equal(assessmentDay('2030-02-22'), Date.UTC(2030, 1, 22) / 86400000);
  assert.equal(assessmentDay(''), 0);
  assert.equal(assessmentDay('9999-12-31'), 2932896);
  for (const value of ['2027-02-29', '1970-01-01', '12/10/2027', '20300-02-22'])
    assert.equal(assessmentDay(value), null);
});

test('The two explanations teach the printed problem, and a repeated answer cannot pass both items', () => {
  const concepts = [
    [/precedence/, /trays/],
    [/concatenates/, /labels/],
    [/parameter/, /copy/],
    [/range/, /barrier/],
    [/list/, /clipboard/],
    [/strip/, /blank margins/],
    [/dict.get/, /price list/],
    [/second column/, /left column/],
    [/greater-than/, /height marker/],
    [/percentage/, /ruler/],
    [/velocity/, /time axis/],
    [/instance/, /fuel tanks/],
    [/loop/, /counters/],
    [/break/, /shopping/],
  ];
  for (let week = 1; week <= 14; week++)
    for (let seed = 0; seed < 54; seed++) {
      const pair = [0, 1].map((stage) => comparisonQuestion({ week, seed }, stage));
      for (const q of pair) {
        assert.equal(new Set(q.options).size, 3);
        assert.ok(q.options[q.key]);
        for (const [i, re] of concepts[week - 1].entries()) assert.match(q.explanations[i], re);
      }
      assert.notEqual(...pair.map((q) => q.options[q.key]), 'Week ' + week);
      assert.notEqual(pair[0].code, pair[1].code);
    }
});
test('Fresh versions of the final three written cases vary the data and the answer', () => {
  for (const week of [12, 13, 14]) {
    const series = [0, 1, 2, 3].map((i) => crossingTask(week, i));
    for (const field of ['input', 'answer']) assert.equal(new Set(series.map((x) => x[field])).size, 4);
  }
});
test('A challenge replacement in another tab cannot keep stale code or overwrite an edited design', () => {
  const draft = { 'peer-2': { parts: [0, 1, 2], code: 'original' } },
    active = structuredClone(draft),
    incoming = { 'peer-2': { parts: [1, 4, 3] } };
  merge(active, incoming, draft);
  assert.deepEqual(active, incoming);
  active['peer-2'].code = 'own changes';
  merge(active, draft, incoming);
  assert.deepEqual(active, { 'peer-2': { parts: [1, 4, 3], code: 'own changes' } });
});
