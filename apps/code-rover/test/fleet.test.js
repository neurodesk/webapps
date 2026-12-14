import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, ownCampaign, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { cityGoal, golf, golfResult, task, multiplier } from '../src/fleet.js';
import { remoteFrame, remotePress } from '../live/remote.js';
import { lane, recapTasks, transferState, saveTransfer } from '../src/pathways.js';
import { exportProgress, importProgress, merge } from '../src/journal.js';
import { waitingForAck } from '../src/room-client.js';
function roomFor(kind, week = 8) {
  const room = newRoom('lecturer', 2000);
  const seats = [1, 2, 3, 4].map((id) => newSeat(id)),
    online = new Set(seats.map((s) => s.id));
  const act = (id, type, data = {}) =>
    campaignAction(
      room,
      id ? seats[id - 1] : null,
      { round: 0, phase: 'lobby', step: room.segment?.id || 0, stage: room.campaign?.stage, type, ...data },
      seats,
      online,
      () => 17,
    );
  assert.ok(act(0, 'campaign', { week, kind, earlier: 0 }));
  const report = () => campaignReport(room, seats, online);
  const view = () => {
    const result = report().public;
    assert.deepEqual(screenCampaign(result), result);
    return result;
  };
  const own = (id) => ownCampaign(room, seats[id - 1]).cadet;
  const send = (id, values, data = {}) => act(id, 'contribute', { values, ...data });
  const next = () => act(0, 'sealCampaign');
  return { room, act, view, report, own, send, next };
}
test('gallery needs consent, two approvals, no self vote, no open counts or unreviewed source in public frames', () => {
  const { act, view, report, send, own, next } = roomFor('gallery');
  const offer = (id, code, consent = true) => send(id, null, { code, consent });
  assert(!offer(1, 'secret', false));
  assert(!offer(1, 'a'.repeat(1201)));
  assert(!offer(1, 'x\n'.repeat(21)));
  assert(!offer(1, '#\u202etest'));
  assert(!offer(1, 'print("x\u200by")'));
  assert(offer(1, 'print("one")'));
  assert(!offer(1, 'print("two")'));
  assert(offer(2, 'print("two")'));
  assert(offer(3, 'PRIVATE_MARKER'));
  assert(!act(2, 'curate', { n: 1, accept: false }));
  assert(!act(1, 'curate', { n: 1, accept: true }));
  assert(act(0, 'curate', { n: 1, accept: true }));
  assert(!next());
  assert(act(0, 'curate', { n: 2, accept: true }));
  assert(!JSON.stringify(view()).includes('print'));
  assert.equal(report().desk.gallery.length, 3);
  assert(act(2, 'curate', { n: 2, accept: false }));
  assert(!own(2).sent);
  assert(!next());
  assert(offer(2, 'print("two")'));
  assert(act(0, 'curate', { n: 4, accept: true }));
  assert(next());
  assert.equal(view().items.length, 2);
  assert(!JSON.stringify(report()).includes('PRIVATE_MARKER'));
  assert(!send(1, [1, 1]));
  assert(send(1, [4, 4]));
  assert(!send(1, [4, 4]));
  assert(send(2, [1, 1]));
  assert(send(3, [1, 4]));
  assert(!JSON.stringify(view()).includes('counts'));
  assert(next());
  assert.deepEqual(view().items[0].counts, [2, 1]);
  assert(!send(4, [4, 1]));
});
test('gallery limits follow each seat across withdrawals and reset for a new activity', () => {
  const { send, act, view, own, room } = roomFor('gallery');
  const submit = (id) => send(id, null, { consent: true, code: 'print(42)' });
  room.campaign.next = 2400;
  for (let i = 0; i < 5; i++) {
    assert(submit(1));
    assert(act(1, 'curate', { n: own(1).offered, accept: false }));
  }
  assert.equal(own(1).remaining, 0);
  assert(!submit(1));
  assert(view().space);
  assert(submit(2));
  assert(act(0, 'campaign', { week: 1, kind: 'gallery', earlier: 0 }));
  assert(submit(1));
});
test('small gallery and pulse totals withheld, weekly feedback retained for three respondents only', () => {
  const p = roomFor('pulse');
  assert(!p.send(1, [5, 0, 1]));
  assert(p.send(1, [4, 3, 1]));
  assert(p.send(2, [4, 3, 1]));
  assert(p.next());
  assert.deepEqual(campaignTerm(p.room), {});
  assert(!p.report().desk.pulse);
  const q = roomFor('pulse');
  for (const i of [1, 2, 3]) assert(q.send(i, [0, 2, 4]));
  assert(!q.report().desk.pulse);
  assert(q.next());
  assert.deepEqual(q.report().desk.pulse, [1, 3, 5]);
  assert.deepEqual(campaignTerm(q.room).pulses, [[8, 3, 3, 9, 15]]);
  assert(!q.view().totals);
  const g = roomFor('gallery');
  for (const n of [1, 2]) {
    assert(g.send(n, null, { code: 'print(' + n + ')', consent: true }));
    assert(g.act(0, 'curate', { n, accept: true }));
  }
  assert(g.next());
  assert(g.send(3, [1, 2]));
  assert(g.next());
  assert(!g.view().items[0].counts);
});
test('radio returns only to navigators or an explicitly assisted pilot, and swaps roles each stage', () => {
  const { view, own, send, act, next } = roomFor('signal');
  assert.equal(view().seed, undefined);
  assert(!own(2).radio);
  assert.notDeepEqual(own(1).radio, own(3).radio);
  assert(!send(1, [1, 2, 3, 4, 5]));
  assert(!send(2, [1, 2, 3, 4, 5]));
  assert(act(4, 'radio'));
  assert.deepEqual(own(4).radio, own(3).radio);
  assert(
    send(
      2,
      own(1).radio.map((v) => v * multiplier(view()) - 1),
    ),
  );
  assert(next());
  assert(!own(1).radio);
  assert(own(2).radio);
  assert(!send(1, [], { stage: 0 }));
  assert(
    send(
      1,
      own(2).radio.map((v) => v * multiplier(view()) - 1),
    ),
  );
  assert(next());
  assert.equal(view().links, 2);
  assert(!own(2).radio);
});
test('three waves retain every team, each valid run counts once per wave', () => {
  const { view, next, send } = roomFor('orbit');
  for (let i = 0; i < 3; i++) {
    const e = view();
    assert.equal(e.stage, i);
    assert(!e.scores);
    assert(!send(1, [0]));
    assert(send(1, task(e).target));
    assert(!send(1, task(e).target));
    assert(next());
  }
  assert.deepEqual(view().scores, [3, 0, 0, 0]);
});
test('no single seat blocks the final rescue and duplicate repairs are ignored', () => {
  const { send, view, room, next, own } = roomFor('rescue');
  for (let system = 0; system < 14; system++) {
    const a = task(view(), system + 1).target;
    assert(send(2, a, { system }));
    assert(!send(2, a, { system }));
    assert(
      !waitingForAck(
        { phase: 'lobby', type: 'contribute', step: 1, round: 0, stage: 0, system },
        { campaign: view(), me: { cadet: own(2) }, round: 0, phase: 'lobby' },
      ),
    );
  }
  assert.equal(room.campaign.systems, 16383);
  assert.equal(view().participants, 1);
  assert(next());
});
test('only integer city builds with valid budgets stack, and golf validates expressions without evaluating submitted code', () => {
  const a = roomFor('blocks'),
    cap = cityGoal(a.view()).cap;
  assert(!a.send(1, [1, 1, 1, 1]));
  assert(a.send(1, [2, 2, 4, cap - 8]));
  assert(!a.send(1, [2, 2, 4, cap - 8]));
  assert.deepEqual(a.view().blocks[0], [2, 2, 4, cap - 8]);
  const g = roomFor('shortest'),
    q = golf(g.view());
  // Python integers do not round away a unit after a large multiplication.
  const large = '999*999*999*999*999*999';
  assert.equal(golfResult(g.view(), q.solution + '+(' + large + '+1-' + large + ')'), null);
  for (const s of ['', '0', 'x++x', 'x**2', 'print(x)', '(x', '1 2', '012', '-x', q.solution + '+1', null])
    assert.equal(golfResult(g.view(), s), null);
  assert(g.send(1, [], { expr: q.solution + '+0' }));
  assert(g.send(2, [], { expr: q.solution }));
  assert(!g.view().leaders);
  assert(g.next());
  assert.equal(g.view().leaders[0].operators, 3);
});
test('detective hides the key, then reveals explanations without tiny counts', () => {
  const { view, send, next } = roomFor('detective');
  assert.equal(view().question.key, undefined);
  assert(!view().totals);
  assert(send(1, [], { pick: 1 }));
  assert(next());
  assert(view().question.why);
  assert(!view().totals);
});
test('remote sends only a matching safe click and rejects stale phases and paused commands', () => {
  const { room, next } = roomFor('gallery');
  const f = remoteFrame(room, true);
  assert(!JSON.stringify(f).includes('lecturer'));
  const msg = { type: 'press', tag: f.tag, button: 'seal' };
  assert(remotePress(room, msg));
  for (const button of ['end', 'staff', 'vote', 'round', 'next', 'download', '__proto__'])
    assert.equal(remotePress(room, { ...msg, button }), null);
  assert(!next());
  room.hold = {};
  room.pauseId = 1;
  assert(!remotePress(room, msg));
  assert(!remotePress(room, { ...msg, tag: remoteFrame(room, true).tag }));
});
test('local study routes, paired self-checks, later attempts and backups stay distinct', () => {
  const p = { data: {}, save() {} };
  assert.equal(lane({ runs: 0 }, false), 'core');
  assert.equal(lane({ runs: 3 }, false), 'guided');
  assert.equal(lane({ passed: true }, true), 'stretch');
  saveTransfer(p, 8, 3, 3, 100);
  assert(!transferState(p.data, 8).paired);
  saveTransfer(p, 8, null, 3, 110);
  assert(!transferState(p.data, 8).paired);
  saveTransfer(p, 8, 6, 13, 120);
  assert(transferState(p.data, 8).needsWork);
  p.data['flight-8'].lastClass = [130, 3];
  assert.deepEqual(
    recapTasks(p.data, 8).map((x) => x[0]),
    ['examples', 'mission', 'transfer'],
  );
  const old = importProgress(exportProgress(p.data));
  saveTransfer(p, 8, 7, 13, 150);
  merge(p.data, old);
  assert(!transferState(p.data, 8).needsWork);
  assert.throws(() => exportProgress({ 'flight-8': { transfer: [0, 2, 13, 42] } }));
  assert.deepEqual(importProgress('{"format":"engg1001-progress-6","work":{"week-8":{"solved":true}}}'), {
    'week-8': { solved: true },
  });
});
