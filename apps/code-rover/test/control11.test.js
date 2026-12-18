import { test } from 'node:test';
import { Notebook, metered } from '../src/kernel.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';
import { revisionLevel, combineAttempts, unsolved, validAttempts } from '../src/field-revision.js';
import { compareLessons, libraryItems, schedule } from '../src/faculty.js';
import { instruments, scenarios, assess } from '../src/field-models.js';
import { findings } from '../src/teaching-desk.js';
import assert from 'node:assert/strict';
import { campaignAction, ownCampaign, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { dispatchGames } from '../src/dispatch.js';
import { prepareDispatch, dispatchPrompt, enterDispatch } from '../live/dispatch.js';
import { roleIndex } from '../src/systems-lab.js';
import { readTerm } from '../src/semester.js';
test('remember only independent success, preserve the first error and merge distinct attempts with a draft', () => {
  const miss = [3, 2, 1, 0, 0, 38];
  const data = { 'lens-4': { practice: [miss], fieldFlags: 1, fieldCode: 'mine' } };
  assert.equal(revisionLevel(data, 4), 2);
  assert(unsolved(data, 4));
  merge(data, {
    'lens-4': {
      practice: [
        [3, 2, 1, 1, 1, 38],
        [2, 4, 2, 1, 0, 5],
      ],
      fieldFlags: 2,
      fieldCode: 'other',
    },
  });
  const copy = importProgress(exportProgress(data));
  assert.deepEqual(copy, data);
  const row = copy['lens-4'];
  assert.equal(row.fieldCode, 'mine');
  assert.equal(row.fieldFlags, 3);
  assert.equal(row.practice[0][5], 38);
  assert(!unsolved(data, 4));
  assert.equal(revisionLevel(data, 4), 1);
  row.practice = combineAttempts(row.practice, [[4, 8, 2, 0, 0, 1]]);
  assert.equal(revisionLevel(copy, 4), 1);
  row.practice = combineAttempts(row.practice, [[5, 2, 2, 0, 0, 4]]);
  assert.equal(revisionLevel(copy, 4), 0);
  assert(!validAttempts([[6, 1, 2, 0, 1, 7]]));
  assert.throws(() => exportProgress({ 'lens-3': { fieldCode: 'x'.repeat(3201) } }));
  assert.throws(() => exportProgress({ 'lens-3': { practice: Array(11).fill(miss) } }));
});
test('seven simulated systems respect units, bounds and alternative policies', () => {
  assert.equal(instruments.length, 7);
  instruments.forEach((lab, id) => {
    for (let x = lab.range[0]; x <= lab.range[1]; x++) {
      const [t, other] = scenarios(id, x);
      assert.notEqual(t.setting, other.setting);
      assert.notDeepEqual(t.rows, other.rows);
      assert(t.ref.every(Number.isFinite));
      assert.equal(assess(id, t, t.ref), '');
      assert(assess(id, t, Array(24).fill(500)));
      assert(assess(id, t, [1, 2]));
      if (lab.score) {
        assert.equal(
          assess(
            id,
            t,
            t.ref.map((x) => x * 0.94),
          ),
          '',
        );
        assert(
          assess(
            id,
            t,
            t.ref.map((x) => x * 0.6),
          ),
        );
      }
    }
  });
  assert.equal(scenarios(1, 10)[0].ref[0], 100);
  assert.equal(scenarios(3, 6)[0].ref[6], 3);
  assert.equal(scenarios(4, 3)[0].ref[1], 44.5);
  assert.equal(scenarios(5, 12)[0].ref[0], 1);
  assert.equal(scenarios(6, 85)[0].ref[0], 100);
});
test('method comparisons use one eligible observation from the same task for each tagged session', () => {
  const sample = (method, signals) => ({ method, lessons: [], units: Array(14).fill(0), signals });
  const term = {
    schema: 19,
    plans: {},
    goal: 13,
    records: {
      1800000000000: sample(1, [
        [8, 0, 0, 8, 0],
        [8, 0, 0, 7, 6],
      ]),
      1800010000000: sample(2, [
        [8, 0, 0, 10, 6],
        [8, 0, 1, 4, 4],
      ]),
      1800020000000: sample(3, [[9, 0, 0, 4, 4]]),
    },
  };
  const r = readTerm(JSON.stringify(term)).records;
  const items = compareLessons(r, findings);
  assert.equal(items.length, 1);
  assert.match(items[0], /6\/7/);
  assert.match(items[0], /6\/10/);
  assert.doesNotMatch(items[0], /0\/8|4\/4/);
  assert.deepEqual(compareLessons({ a: sample(1, [[8, 0, 0, 2, 2]]), b: r[1800010000000] }, findings), []);
  assert.throws(() => readTerm(JSON.stringify({ ...term, records: { 1800000000000: sample(5, []) } })));
  for (let w = 1; w <= 14; w++) {
    const cards = libraryItems(w);
    assert(cards.length > 100);
    for (const q of cards) assert(q.title && q.code && q.answer != null && q.why, q.title);
  }
  for (let n = 1; n <= 4; n++) assert.match(schedule(Array(n).fill({ week: 3 }), false), /–45 min/);
});
test('a worker handle is not evidence of a successful boot on reconnect or a failed startup', async (t) => {
  const before = globalThis.Worker,
    doc = globalThis.document;
  t.after(() => {
    globalThis.Worker = before;
    globalThis.document = doc;
  });
  globalThis.document = { baseURI: 'http://localhost/' };
  const requests = [];
  globalThis.Worker = class {
    postMessage({ imports }) {
      requests.push({ imports, send: (type) => this.onmessage({ data: { type, message: 'unavailable' } }) });
    }
    terminate() {}
  };
  const k = new Notebook();
  const first = k.prepare([]),
    again = k.prepare([]);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert(!k.readyFor([]));
  assert(!k.readyFor(['numpy']));
  requests[0].send('startupError');
  assert.match(await first, /Start Python/);
  assert.match(await again, /Start Python/);
  assert(!k.readyFor([]));
  assert.equal(requests.length, 1);
  const newRoom = k.prepare([]);
  await Promise.resolve();
  assert(!k.readyFor([]));
  requests[1].send('result');
  assert.equal(await newRoom, 'Python ready');
  assert(k.readyFor([]));
  assert(!k.readyFor(['numpy']));
  const extra = k.prepare(['numpy']);
  await Promise.resolve();
  assert.deepEqual(requests[2].imports, ['numpy']);
  assert(!k.readyFor(['numpy']));
  requests[2].send('result');
  await extra;
  assert(k.readyFor(['numpy']));
  k.dispose();
  assert(!k.readyFor([]));
  const run = k.run({ checks: [] }, 'print(1)', new AbortController().signal, () => {});
  const joined = k.prepare([]);
  assert(!k.readyFor([]));
  requests[3].send('running');
  assert(!k.readyFor([]));
  requests[3].send('result');
  await run;
  assert.equal(await joined, 'Python ready');
  assert.equal(requests.length, 4);
  k.dispose();
});
test('semester spares and live repairs are counted once even when they overlap', () => {
  for (const [prior, total] of [
    [0, 0],
    [1023, 10],
    [16383, 14],
  ]) {
    const room = { phase: 'lobby', weeks: [] };
    const seats = Array.from({ length: 20 }, (_, i) => ({ id: i + 1 }));
    const online = new Set(seats.map((s) => s.id));
    const send = (s, m) =>
      campaignAction(
        room,
        s,
        { round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage ?? 0, phase: 'lobby', ...m },
        seats,
        online,
        () => 645,
      );
    assert(send(null, { type: 'campaign', kind: 'allSystems', week: 14, earlier: 0, heritage: prior }));
    for (let i = 0; i < 3; i++) {
      if (i === 0)
        for (const s of seats) {
          assert(send(s, { type: 'contribute', values: [room.campaign.solution[roleIndex(s.id, 0, 5)]] }));
        }
      assert(send(null, { type: 'sealCampaign' }));
    }
    const spares = Math.max(0, total - 5);
    assert(
      room.campaign.ending.includes(
        '5 live repairs · ' + spares + ' semester spares · ' + (9 - spares) + ' reserve systems.',
      ),
      room.campaign.ending,
    );
  }
});
test('bandwidth choices defer downloads and a prepared interpreter avoids redundant requests', async () => {
  assert(metered({ saveData: true }));
  assert(metered({ effectiveType: '2g' }));
  assert(!metered());
  const k = new Notebook();
  let calls = 0;
  k.request = async ({ imports }) => {
    calls++;
    k.worker = { terminate() {} };
    k.booted = true;
    imports.forEach((p) => k.prepared.add(p));
  };
  await Promise.all([k.prepare(['numpy']), k.prepare(['numpy'])]);
  await k.prepare([]);
  assert.equal(calls, 1);
  await k.prepare(['matplotlib']);
  assert.equal(calls, 2);
  k.dispose();
  assert(!k.readyFor(['numpy']));
});
for (const [kind] of dispatchGames)
  test(kind + ' meets role, reconnect, pause, disclosure and class size rules', () => {
    for (const n of [0, 1, 2, 3, 12, 23, 1200])
      for (const plant of [0, 1, 2]) {
        let room = { phase: 'lobby', weeks: [] };
        const seats = Array.from({ length: n }, (_, j) => ({ id: j + 1 }));
        const online = new Set(seats.map((s) => s.id));
        const send = (s, m) =>
          campaignAction(
            room,
            s,
            { round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage ?? 0, phase: 'lobby', ...m },
            seats,
            online,
            () => 0xffffffff - plant,
          );
        const open = {
          type: 'campaign',
          kind,
          week: 8,
          earlier: 0,
          ...(kind === 'operations' ? { plant } : kind === 'proveLab' ? { bug: plant } : {}),
        };
        assert(!send({ id: 2 }, open));
        assert(!send(null, { ...open, plant: 8 }));
        assert(send(null, open));
        for (let i = 0; i < 3; i++) {
          const e = room.campaign;
          assert.equal(e.stage, i);
          const pub = screenCampaign(e);
          assert.deepEqual(screenCampaign(pub), pub);
          assert.doesNotMatch(
            JSON.stringify(pub),
            /"(report|seed|roles|desks|solution|results|hits|bug|wins|nextFault|loads|reason|lanes)":/,
          );
          assert(JSON.stringify(pub).length < 2400);
          assert(!send({ id: 1 }, { type: 'sealCampaign', fault: 2 }));
          assert(!send(null, { type: 'sealCampaign', fault: 10 }));
          room.hold = {};
          assert(!send({ id: 1 }, { type: 'contribute', values: [0] }));
          delete room.hold;
          for (const s of seats) {
            for (const values of [[null], [0.5], [1, 1, 1], [-13, 0]])
              assert(!send(s, { type: 'contribute', values }));
            const v =
              kind === 'operations'
                ? [e.solution[roleIndex(s.id, i, 3)]]
                : kind === 'proveLab'
                  ? e.solution[0].slice(0, 2)
                  : [e.solution];
            const m = { type: 'contribute', values: v };
            assert(!send(s, { ...m, stage: i - 1 }));
            assert(send(s, m));
            assert(s.cadet.passed);
            assert(!ownCampaign(room, s).cadet.last);
            assert(!send(structuredClone(s), m));
          }
          room = JSON.parse(JSON.stringify(room));
          assert(
            send(null, {
              type: 'sealCampaign',
              ...(kind === 'operations' && i < 2 ? { fault: plant + 1 } : {}),
            }),
          );
          if (n) assert(ownCampaign(room, seats[0]).cadet.last.passed);
          if (kind === 'operations' && i < 2) assert.equal(room.campaign.fault, plant + 1);
        }
        assert(room.campaign.ending);
        assert.equal(room.signals?.length || 0, n >= 3 ? 3 : 0);
        if (kind === 'operations' && n >= 12)
          assert(room.campaign.dispatch.history.every(([, d, out]) => d === out));
        const data = {
          schema: 19,
          goal: 10,
          plans: { 8: { discipline: 0, steps: [kind], when: '' } },
          records: { 1800000000000: { units: Array(14).fill(0), lessons: [], ...campaignTerm(room) } },
        };
        assert.equal(readTerm(JSON.stringify(data)).plans[8].steps[0], kind);
      }
  });
test('generated claims have a counterexample, require the expected result and discriminate residuals', () => {
  for (let seed = 0; seed < 380; seed++)
    for (const stage of [0, 1, 2]) {
      const e = { seed, kind: 'proveLab', stage };
      prepareDispatch(e, {});
      dispatchPrompt(e, seed);
      assert(e.solution.length);
      for (const [x, y, z] of e.solution) {
        assert.notEqual(y, z);
        assert(enterDispatch(e, 1, [x, y]));
        assert.equal(enterDispatch(e, 1, [x, z]), false);
      }
      const t = { seed, kind: 'tribunal', stage };
      prepareDispatch(t, {});
      const p = dispatchPrompt(t, seed);
      if (stage === 2) assert(p.code.includes(t.solution + ' · Two channels agree'));
    }
});
