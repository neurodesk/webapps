import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishCheck } from '../live/seminar.js';
import { Classroom } from '../live/worker.js';
import { change, newRoom, newSeat } from '../live/engine.js';
import { readiness } from '../live/expedition.js';
import { retryDelay } from '../src/room-client.js';
import { weekSignals, recovery, pacing, debrief } from '../src/adaptive-desk.js';
import { personalPaper, workbook } from '../src/adaptive-paper.js';
import { stepExplanation } from '../src/trace-motion.js';
import { bridges, shock, mergeHeats, rankings, validHeats } from '../src/city-season.js';
import { portfolio, validPortfolio } from '../src/orbit-reports.js';
import { readTerm } from '../src/semester.js';
import { semesterKey, previousSemester } from '../src/save-keys.js';
import { screenCampaign } from '../src/campaign.js';
import { limit } from '../src/connected-games.js';
import { campaignAction, campaignTerm } from '../live/campaign.js';
import { telemeter } from '../src/race-review.js';

test('Private map uses completed checks, suppresses small groups and replaces a repeated task only', () => {
  const check = { id: 12, part: 'check', week: 8 };
  const room = { segment: check };
  const seats = [true, true, false, false].map((ok) => ({ reply: { step: 12, correct: [ok] } }));
  finishCheck(room, check, seats);
  room.segment = { id: 13 };
  finishCheck(room, check, seats.slice(0, 2));
  finishCheck(room, { ...check, part: 'opinion' }, seats);
  assert.equal(room.closedChecks, undefined);
  finishCheck(room, check, seats);
  assert.deepEqual(room.closedChecks, [[8, 0, 4, 2]]);
  assert.deepEqual(campaignTerm(room).closedChecks, room.closedChecks);
  const row = (label, hits, n = 4) => ({ label, hits, n, week: 8, advice: 'Revisit axes.' });
  const groups = weekSignals(
    [[row('old', 0)], [row('tiny', 0, 2), row('new', 0), row('new', 4), row('another', 2)]],
    (r) => r,
  );
  assert.equal(groups.filter(Boolean).length, 1);
  assert.equal(groups[7].label, 'another');
  assert.match(debrief(groups).join(' '), /Revisit axes/);
  assert.equal(debrief([]).length, 1);
  assert.match(recovery({ game: 'roverConvoy', stage: 1 }, 8).code, /speed/);
  assert.match(pacing({ campaign: { entries: 3 }, online: 12 }), /another minute/);
  assert.match(pacing({ hold: true }), /Paused/);
  assert.match(pacing({ campaign: { kind: 'compare' } }), /Optional/);
  assert.match(pacing({ slowLinks: 3 }), /paper/);
});
function classroom(frames = []) {
  const host = {
    readyState: 1,
    deserializeAttachment: () => ({ id: 0 }),
    send: (raw) => frames.push(JSON.parse(raw)),
    close() {},
  };
  const c = new Classroom({
    getWebSockets: (label) => (label ? [] : [host]),
    storage: {
      sql: { exec: () => ({ toArray: () => [] }) },
      deleteAll: async () => {},
      deleteAlarm: async () => {},
    },
  });
  c.room = newRoom('host', Date.now());
  return c;
}
test('Ending and expiring a room deliver the last eligible slide once, even before a scheduled broadcast', async () => {
  for (const part of ['check', 'retry', 'exit']) {
    for (const expiry of [false, true]) {
      for (const n of [2, 3]) {
        const frames = [],
          c = classroom(frames);
        c.room.segment = { id: 2, week: 8, part };
        for (let id = 1; id <= n; id++) {
          const seat = newSeat(id);
          seat.reply = { step: 2, correct: part === 'exit' ? [true, true, id !== 1] : [id !== 1] };
          c.add('key' + id, seat);
        }
        c.queue();
        assert.ok(c.pending);
        if (expiry) {
          c.room.expires = Date.now() - 1;
          await c.alarm();
        } else await c.end();
        assert.equal(frames.length, 1);
        assert.equal(frames[0].segment.part, 'off');
        const kind = ['check', 'retry', 'exit'].indexOf(part);
        assert.deepEqual(frames[0].term.closedChecks ?? [], n < 3 ? [] : [[8, kind, 3, 2]]);
      }
    }
  }
});
test('Disconnect after a classic vote records time away without making the returning seat reclaimable', () => {
  const c = classroom(),
    seat = newSeat(1);
  c.add('key', seat);
  const now = Date.now();
  assert.ok(change(c.room, null, { type: 'start', week: 1, minutes: 2, round: 0, phase: 'lobby' }, now));
  assert.ok(change(c.room, seat, { type: 'vote', choice: 0, round: 1, phase: 'vote' }, now));
  const socket = { close() {}, deserializeAttachment: () => ({ id: 1 }) };
  try {
    c.webSocketClose(socket);
    assert.ok(seat.offline >= now);
    const away = seat.offline;
    c.webSocketError(socket);
    assert.equal(seat.offline, away);
    c.reclaim(away + 61000);
    assert.equal(c.seats.get(1), seat);
    assert.equal(c.keys.get('key'), 1);
  } finally {
    clearTimeout(c.pending);
  }
});
test('Pacing distinguishes a demonstration from slides that take responses', () => {
  assert.match(pacing({ online: 12, campaign: { kind: 'demo', entries: 0 } }), /one line/);
  for (const part of ['check', 'retry', 'exit', 'opinion']) {
    const state = { online: 12, segment: { part } };
    assert.match(pacing({ ...state, responses: { n: 12 } }), /80%/);
    assert.match(pacing({ ...state, responses: { n: 3 } }), /another minute/);
  }
});
test('Readiness statistics omit staff and small samples. Returning idle devices spread out.', () => {
  const samples = [0, 1, 2, 3].map((id) => ({ id, startup: id * 5, rejoined: id * 10 }));
  samples[0].startup = 60;
  assert.equal(readiness(samples.slice(0, 3)).startup, undefined);
  assert.deepEqual(readiness(samples).startup, { n: 3, median: 10, p90: 15 });
  assert.deepEqual(readiness(samples).rejoined, { n: 3, median: 20, p90: 30 });
  const max = () => 0.999;
  assert(retryDelay(1, true, false, max) < retryDelay(1, false, false, max));
  assert(retryDelay(60, false, true, max) < 22000);
});
test('Personal workbook targets unresolved errors within the taught weeks and keeps private history out', () => {
  const data = {
    'week-2': { code: 'PRIVATE' },
    'log-2': { issue2: 4 },
    'log-9': { issue3: 6 },
    'lens-4': { returns: [[100, 1, 0, 1, 0, 0, 0]] },
  };
  const before = structuredClone(data);
  const items = personalPaper(data, 8, 4, 100, 111);
  assert.deepEqual(
    items.slice(0, 2).map((q) => q.week),
    [2, 4],
  );
  assert(items.every((q) => q.week <= 8 && q.written.marks.length === 3));
  assert.match(items[0].prediction.code, /int/);
  assert.match(items[1].prediction.question, /Slope/);
  const paper = workbook(items, 100),
    key = workbook(items, 100, true);
  assert.doesNotMatch(paper.text, /PRIVATE|Answer ·|unresolved|to retry|One possible solution/);
  for (const { prediction: q, written: b } of items) {
    assert(paper.text.includes(q.question) && paper.text.includes(b.prompt));
    assert(key.text.includes('Answer · ' + q.answer) && key.text.includes(b.code));
  }
  assert.deepEqual(data, before);
  data['log-2'].retry2 = 4;
  assert.equal(personalPaper(data, 8, 1, 12)[0].week, 4);
  for (const [marks, prior, expected] of [
    [4, 2, 1],
    [4, 1, 0],
    [2, 0, 2],
  ]) {
    data['lens-4'].papers = [[123, marks, prior]];
    assert.equal(personalPaper(data, 8, 1, 50)[0].support, expected);
  }
  for (let week = 1; week <= 14; week++) {
    const q = personalPaper({}, week, 14, 65535);
    assert.equal(q.length, week);
    assert.doesNotMatch(workbook(q, 65535, true).text, /NaN|undefined/);
  }
});
test('Run guide ties an observed change to the previous line, and distinguishes exceptions and calls', () => {
  const row = { names: [['x', '2']], local: [], stack: ['<module>'], event: 'line', line: 1 };
  const rows = [
    row,
    { ...row, names: [['x', '3']], line: 2 },
    { ...row, event: 'exception', detail: 'IndexError', line: 2 },
  ];
  assert.match(stepExplanation(rows, 1), /After line 1 · x 2 → 3.*Line 2 runs next/);
  assert.match(stepExplanation(rows, 2), /Line 2 raised IndexError/);
  assert.match(
    stepExplanation([row, { ...row, event: 'call', stack: ['<module>', 'drive'] }], 1),
    /Enter drive/,
  );
});
test('Earlier weeks can protect each shock. Current or future weeks cannot.', () => {
  const e = { week: 8, carry: [4, 0, 0, 0], works: '3'.repeat(14), grid: [4, 4, 4, 4] };
  assert.equal(bridges(e.grid).filter(Boolean).length, 1);
  for (const [stage, slot] of [
    [0, 0],
    [1, 1],
    [2, 3],
  ]) {
    const value = (patch) => Math.abs(shock({ ...e, stage, ...patch }).carry[slot] - e.carry[slot]);
    assert.equal(value({}), 1);
    assert.equal(value({ works: '0'.repeat(7) + '3'.repeat(7), grid: Array(4).fill(128) }), 3);
  }
  assert.deepEqual(e.carry, [4, 0, 0, 0]);
});
test('Building projects and qualifying heats combine once across tutorials. Prior exports remain readable.', () => {
  const heats = [
    [1, 300, 30, 40, 0],
    [2, 300, 0, 40, 0],
    [3, 150, 30, 110, 0],
    [4, 120, 0, 40, 0],
    [14, 250, 0, 110, 0],
  ];
  const a = portfolio([{ heats, grid: [1, 1, 0, 0] }]);
  const b = portfolio([{ heats: [[2, 155, 300, 20, 20]], grid: [1, 0, 1, 1], works: '3'.repeat(14) }]);
  const both = portfolio([a, b, a]);
  assert(validPortfolio(both));
  assert.deepEqual(both, portfolio([b, a]));
  assert(bridges(both.grid)[0]);
  assert.deepEqual(both.heats, mergeHeats(heats, b.heats));
  assert.equal(rankings(both.heats)[0].points, 750);
  assert(!validHeats([...heats, heats[0]]));
  assert(!validPortfolio({ ...both, heats: [[1, 301, 2, 3, 4]] }));
  const record = { lessons: [], units: Array(14).fill(0) };
  const parse = (k, row, coop) =>
    readTerm(
      JSON.stringify({
        goal: 5,
        schema: Number(k.split(':').at(-1)),
        plans: {},
        records: { 1800000000000: { ...record, ...row } },
        coop,
      }),
    );
  const legacy = portfolio([{ grid: [0, 1, 0, 1] }]);
  assert.deepEqual(parse(previousSemester, {}, legacy).coop, legacy);
  assert.deepEqual(parse(semesterKey, { heats, closedChecks: [[8, 1, 3, 3]] }, both).coop, both);
  assert.throws(() => parse(semesterKey, { closedChecks: [[8, 1, 2, 2]] }));
});
test('Weekly qualifiers and double-point final publish only after all crews meet the floor in every heat', () => {
  for (const small of [-1, 0, 1, 2]) {
    const room = { phase: 'lobby', weeks: [] };
    const seats = Array.from({ length: 12 }, (_, i) => ({ id: i + 1 }));
    const online = new Set(seats.map((s) => s.id));
    const send = (seat, m) =>
      campaignAction(
        room,
        seat,
        { round: 0, phase: 'lobby', stage: room.campaign?.stage ?? 0, step: room.segment?.id ?? 0, ...m },
        seats,
        online,
        () => 77,
      );
    const start = {
      type: 'campaign',
      kind: 'roverConvoy',
      week: 14,
      earlier: 0,
      atlas: '0'.repeat(35),
      works: '0'.repeat(14),
      seasonBook: [[1, 300, 0, 0, 0]],
    };
    assert(!send(null, { ...start, seasonBook: [[2, 301, 0, 0, 0]] }));
    assert(send(null, start));
    for (let i = 0; i < 3; i++) {
      const view = screenCampaign(room.campaign);
      assert.equal(view.podium, undefined);
      assert.doesNotMatch(JSON.stringify(view), /"(seasonBook|lanes|roll|seed|solution|policies)":/);
      for (const seat of seats.slice(0, small === i ? 11 : 12))
        assert(send(seat, { type: 'contribute', values: Array.from({ length: 12 }, (_, j) => limit(j, i)) }));
      assert(send(null, { type: 'sealCampaign' }));
    }
    const view = screenCampaign(room.campaign);
    assert.deepEqual(screenCampaign(view), view);
    if (small === -1) {
      assert.equal(view.podium[0].points, 700);
      assert.match(telemeter(view, 2, 15, 1, 2), /Level/);
      assert.deepEqual(room.heats, [[14, 300, 300, 300, 300]]);
    } else {
      assert.equal(room.heats, undefined);
      assert.equal(view.podium, undefined);
      assert.deepEqual(view.history, []);
    }
  }
});
