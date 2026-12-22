import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicLesson, teaching, responseStats } from '../live/seminar.js';
import { scenario, mistakeIndex } from '../live/incident.js';
import { readTerm } from '../src/semester.js';
import { championship, trophyBook } from '../src/trophy.js';
import { series } from '../src/teaching-trends.js';
import { readyPage, starterPage, lecturePaper, pilotPresentation } from '../src/deck.js';
import { allGames } from '../src/constellation.js';
import { teachingChoice } from '../src/feedback-path.js';
import { stageExercise } from '../src/crew-practice.js';
import { checkpoints } from '../src/trace-motion.js';
import { flashDeck, markCard, forecast, cardFor } from '../src/revision-room.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';

test('one question per slide, one response per seat, no choice on a seat or running tally on screen', () => {
  const page = starterPage('opinion');
  for (let size = 0; size <= 5; size++) {
    const room = { phase: 'lobby', weeks: [] };
    const seats = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
    const act = (seat, x) => teaching(room, seat, { phase: 'lobby', round: 0, week: 1, ...x });
    const launch = { type: 'slide', step: 0, part: 'opinion', page };
    assert.equal(act({}, launch), false);
    assert.equal(act(null, { ...launch, page: [...page.slice(0, 3), page[1]] }), false);
    assert(act(null, launch));
    for (const s of seats) {
      const ballot = { type: 'respond', step: 1, pick: 2 };
      assert(!act(s, { ...ballot, pick: 2.4 }));
      assert(act(s, ballot));
      assert(!act(s, ballot));
      assert(act(s, { ...ballot, pick: 0 }));
      assert(act(s, ballot));
      assert.deepEqual(s, { id: s.id, reply: { step: 1, correct: [] } });
      assert.deepEqual(publicLesson(room, seats).segment, { part: 'opinion', id: 1, week: 1, page });
    }
    assert.deepEqual(responseStats(room, seats), { poll: true, n: size });
    assert(act(null, { type: 'slide', step: 1, part: 'showTotals' }));
    assert.deepEqual(publicLesson(room, seats).segment.tally, [0, 0, size]);
    assert(!('picks' in publicLesson(room, seats).segment));
    assert(!act({}, { type: 'respond', step: 1, pick: 0 }));
  }
});

test('semester 14 keeps edited slides, separated championships and released observations, rejects malformed decks', () => {
  const pilot = pilotPresentation();
  assert.deepEqual(
    readTerm(JSON.stringify({ schema: 14, goal: 6, records: {}, plans: { 8: pilot } })).plans[8].pages,
    pilot.pages
  );
  const game = allGames.findIndex(([id]) => id === 'cascade');
  const row = {
    units: Array(14).fill(0),
    lessons: [],
    signals: [[8, game, 2, 10, 3]],
    fixtures: [[8, 1, 10, 990]],
    championship: [
      [8, 1, 10, 920],
      [8, 1, 4, 0],
    ],
  };
  const plan = {
    steps: ['brief', 'opinion', 'demo', 'cascade'],
    pages: ['Welcome', starterPage('opinion'), 'print("test")', null],
    when: '',
    discipline: 0,
  };
  const data = { schema: 14, goal: 6, records: { 1800000000000: row }, plans: { 8: plan } };
  const load = () => readTerm(JSON.stringify(data));
  const loaded = load();
  assert.deepEqual(loaded.plans[8], plan);
  assert.deepEqual(loaded.records, data.records);
  assert.equal(championship(trophyBook(loaded))[0].points, 92);
  assert.deepEqual(series(loaded.records)[0].points, [{ room: '1800000000000', n: 10, hits: 3 }]);
  assert(!readyPage('opinion', ['prompt', 'yes', 'no', ' ']));
  for (const bad of ['x'.repeat(601), 'bad\u200bname', []]) {
    plan.pages[2] = bad;
    assert.throws(load);
  }
  plan.pages[2] = null;
  plan.pages[3] = 'code';
  assert.throws(load);
  plan.pages[3] = null;
  row.signals[0][3] = 2;
  assert.throws(load);
  assert.deepEqual(series(data.records), []);
});

test('suggestions follow the latest released stage, suppress small samples, and distinguish missed faults', () => {
  const g = allGames.findIndex(([id]) => id === 'sabotage');
  const state = {
    campaign: { id: 4, kind: 'sabotage', stage: 2, week: 1 },
    campaignDesk: { released: [[1, g, 1, 6, 0]], cause: 1 },
  };
  assert.equal(teachingChoice(state).extra, 'demo');
  const e = { kind: 'sabotage', targets: [9 + 2], prompt: { factor: 3, bias: 1 } };
  assert.equal(mistakeIndex(e, { x: 4 }, 0), 1);
  assert.equal(mistakeIndex(e, { x: 1 }, 0), 0);
  state.campaignDesk.released[0][3] = 2;
  assert.equal(teachingChoice(state), undefined);
  state.campaignDesk.released[0] = [1, g, 1, 10, 9];
  assert.equal(teachingChoice(state).extra, 'apply');
  state.campaign.closed = true;
  assert.equal(teachingChoice(state), undefined);
});

test('the forecast separates assisted work, independent practice and paper evidence', () => {
  const data = { 'log-1': { issue3: 2 }, 'week-1': { solved: true } };
  const [q] = flashDeck(data, 1, 100);
  assert.equal(forecast(data, 100)[0].label, 'Not enough evidence');
  markCard(data, q, false, 100);
  markCard(data, q, true, 100);
  assert.equal(flashDeck(data, 1, 100)[0].due, 101);
  assert.deepEqual(importProgress(exportProgress(data)), data);
  merge(data, { 'log-1': { card3: [2, 99, 5, 5] } });
  assert.equal(flashDeck(data, 1, 100)[0].due, 101);
  data['log-1'].issue3++;
  assert.equal(flashDeck(data, 1, 100)[0].ready, true);
  data['cadet-1'] = { evidence: [100, 2, 1, 2, 2, 0, 2] };
  assert.equal(forecast(data, 101)[0].label, 'Delayed example pending');
  data['flight-1'] = { application: [80, 1, 100, 2] };
  assert.equal(forecast(data, 101)[0].label, 'Try a paper question');
  data['cadet-1'].guide = 1;
  data['cadet-1'].handScore = 1;
  assert.equal(forecast(data, 101)[0].label, 'Practise a written solution');
});

test('all first-week crew practice, engineering cells and paper prompts avoid advanced Python', () => {
  const simple = (code) =>
    assert.doesNotMatch(code, /\b(?:import|def|for|zip|range|return|class|if|while|sum)\b|\[/);
  for (const [id] of allGames) for (let i = 0; i < 3; i++) simple(stageExercise(id, i, 1).code);
  for (const kind of ['cascade', 'exchange', 'bots'])
    simple(scenario({ kind, week: 1, stage: 0, impact: [0, 0, 0] }, 0xffffffff).starter);
  for (let index = 0; index < 10; index++) simple(cardFor({ week: 1, index, count: 1, serial: 2 }).code);
  for (const w of [1, 2]) simple(lecturePaper(w, 12).code);
  assert(stageExercise('unknown', 0, 1).code);
});

test('Human Python practices the odd/even rule as soon as it is introduced', () => {
  for (const w of [4, 5]) {
    const q = stageExercise('human', 1, w);
    assert.match(q.code, /x % 2/);
    assert.match(q.code, /x \/\/ 2/);
  }
});

test('step predictions keep local variables separate from globals with the same name', () => {
  const frame = (x) => ({
    stack: ['<module>', 'f'],
    event: 'line',
    line: 3,
    names: [['x', '4']],
    local: [['x', x]],
  });
  const changes = checkpoints([frame('9'), frame('9'), frame('10')]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].old, '9');
  assert.equal(changes[0].value, '10');
});
