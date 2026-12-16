import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, ownCampaign, campaignTerm } from '../live/campaign.js';
import { manageAid } from '../live/studio.js';
import { screenCampaign } from '../src/campaign.js';
import { specimen, paperMap, nextDrill } from '../src/rescue-cases.js';
import { validTrack, courses, stock, decode, race, programs, unlocked } from '../src/circuit.js';
import { importProgress, exportProgress, merge } from '../src/journal.js';
import { readTerm } from '../src/semester.js';
import { waitingForAck } from '../src/room-client.js';
import { remoteFrame } from '../live/remote.js';

function session(n = 9) {
  let r = newRoom('host', 1800000000000);
  let seats = Array.from({ length: n }, (_, i) => newSeat(i + 1));
  const online = new Set(seats.map((s) => s.id));
  let seed = 72;
  const send = (i, m) =>
    campaignAction(
      r,
      i ? seats[i - 1] : null,
      { phase: 'lobby', round: 0, stage: r.campaign?.stage, step: r.segment?.id || 0, ...m },
      seats,
      online,
      () => (seed = (seed * 723) % 1277),
    );
  return {
    send,
    start: (kind, week = 1) => send(0, { kind, week, type: 'campaign', earlier: 0 }),
    next: () => send(0, { type: 'sealCampaign' }),
    enter: (i, msg) => send(i, { type: 'contribute', ...msg }),
    view: () => campaignReport(r, seats, online),
    seat: (i) => ownCampaign(r, seats[i - 1]).cadet,
    get room() {
      return r;
    },
    get seats() {
      return seats;
    },
    restore() {
      [r, seats] = JSON.parse(JSON.stringify([r, seats]));
    },
  };
}
function publicOnly(s) {
  const p = s.view().public;
  assert.deepEqual(screenCampaign(p), p);
  for (const x of [p, remoteFrame(s.room, true), campaignTerm(s.room)]) {
    assert.doesNotMatch(
      JSON.stringify(x),
      /"(lane|key|votes|hits|aid|leaders|offers|policies|reports|seed|zone|assigned)":/,
    );
  }
  return p;
}
test('Aster · all courses, decisions, private pathways, holds and retries converge at a fresh paper check', () => {
  for (let w = 1; w <= 14; w++)
    for (const route of [1, 2]) {
      const s = session();
      assert(s.start('lifeline', w));
      assert(!s.view().public.caseId);
      const first = publicOnly(s);
      assert(!('firstAnswer' in first));
      const send = {
        type: 'contribute',
        round: 0,
        phase: 'lobby',
        step: 1,
        stage: 0,
        part: 0,
        route,
        answer: s.room.campaign.question.key,
      };
      const state = () => ({ round: 0, phase: 'lobby', campaign: s.view().public, me: { cadet: s.seat(1) } });
      assert(waitingForAck(send, state()));
      for (let i = 1; i <= 3; i++) assert(s.send(i, send));
      assert(!s.send(1, send));
      assert(!s.seat(1).initial);
      assert(!waitingForAck(send, state()));
      assert.deepEqual(s.view().desk.stages, []);
      s.restore();
      assert(s.next());
      assert.equal(s.seat(1).initial, 2);
      const task = publicOnly(s);
      assert.equal(task.route, route);
      assert(!s.send(4, send));
      s.room.hold = {};
      assert(!s.enter(1, { lane: 0, part: 1, values: [] }));
      delete s.room.hold;
      for (let lane = 0; lane < 3; lane++) {
        const { inputs, answer } = specimen(w, task.caseId, lane, route);
        assert(!inputs.some((x) => JSON.stringify(x) === first.question.input));
        assert(s.enter(1 + lane, { lane, part: 1, values: answer }));
        assert.equal(s.seat(1 + lane).work, 2);
        assert(!s.enter(1 + lane, { lane, part: 1, values: answer }));
        assert.deepEqual(s.view().desk.stages, [[3, 3]]);
      }
      assert(s.next());
      s.restore();
      const paper = publicOnly(s);
      assert(!('lastAnswer' in paper));
      assert(
        !specimen(w, task.caseId, 2, route).inputs.some((x) => JSON.stringify(x) === paper.question.input),
      );
      assert(s.enter(1, { part: 2, answer: s.room.campaign.question.key }));
      assert(!s.seat(1).final);
      assert(!s.send(1, { type: 'sealCampaign' }));
      assert(s.next());
      assert.equal(s.seat(1).final, 2);
      assert.deepEqual(s.view().desk.stages, [[3, 3], [3, 3], null]);
      assert(publicOnly(s).closed);
      assert(!s.next());
    }
});
test('Aster · requests require a current stage, role and active tutor key', () => {
  const s = session();
  s.start('lifeline');
  s.next();
  const { room, seats } = s;
  room.tutors = ['first', 'second'];
  const request = { phase: 'lobby', round: 0, step: 1, stage: 1, type: 'raiseAid', zone: 0 };
  const act = (actor, msg) => manageAid(room, actor, seats[0], msg);
  assert(!act({ id: 2 }, request));
  assert(act({ id: 1 }, request));
  const route = { ...request, type: 'routeAid', tutor: 1 };
  assert(!act({ id: 1 }, route));
  assert(!act({ id: 0 }, route));
  assert(!act({ tutor: 2, key: 'second' }, route));
  assert(!act({ tutor: 1, key: 'lost' }, route));
  assert(act({ id: 0, dashboard: true }, route));
  assert.equal(s.seat(1).assigned, 1);
  assert.equal(s.seat(2).zone, undefined);
  publicOnly(s);
  assert(!act({ tutor: 2, key: 'second' }, { ...route, tutor: 0 }));
  assert(act({ tutor: 1, key: 'first' }, { ...route, tutor: 0 }));
  s.next();
  assert(!act({ id: 1 }, request));
  assert(!room.campaign.aid);
});
test('Gale · courses, steering, upgrades, malformed worlds and different module costs', () => {
  assert.equal(new Set(courses).size, 4);
  for (const t of courses) for (let m = 0; m < 4; m++) assert(validTrack(t, m));
  for (const t of ['', '*'.repeat(40), '.'.repeat(40), '.*' + '#'.repeat(37) + '.', stock(1) + 'x', null])
    assert(!validTrack(t));
  assert(!programs(Array(80).fill(14)));
  const policy = decode('00000001'.repeat(5));
  assert(!race(stock(1), [1]));
  assert(race(stock(1), policy, 1).score > race(stock(1), policy, 0).score);
  assert.equal(unlocked({ 'week-2': { solved: true }, 'drill-1': { solved: true } }), 2);
});
test('Gale · consent, private rendered moderation, rejection and withdrawal limits', () => {
  const s = session(16);
  s.start('grandprix');
  const offer = { consent: true, track: stock(3) };
  assert(!s.enter(1, { ...offer, consent: false }));
  assert(!s.enter(1, { ...offer, track: '.'.repeat(40) }));
  for (let i = 0; i < 5; i++) {
    assert(s.enter(1, offer));
    assert(!s.enter(1, offer));
    assert(s.enter(1, { move: 'withdraw' }));
  }
  assert(!s.enter(1, offer));
  for (let i = 2; i <= 13; i++) assert(s.enter(i, offer));
  assert(!s.enter(14, offer));
  assert(!publicOnly(s).space);
  assert(!s.next());
  s.restore();
  assert.equal(s.view().desk.tracks.length, 12);
  const publish = { type: 'curate', publish: true, n: 6 };
  assert(!s.send(3, publish));
  assert(s.send(0, publish));
  assert(!s.send(0, publish));
  assert.equal(publicOnly(s).tracks[0], stock(3));
  assert(!s.room.campaign.offers);
});
test('Gale · 0 to 9 entrants, score recomputation, reconnect, final and spectator frames', () => {
  const entry = { policies: Array(4).fill('00000001'.repeat(5)), mod: 0, version: 1, consent: true };
  for (let n = 0; n <= 9; n++) {
    const s = session();
    s.start('grandprix');
    assert(s.next());
    assert(!s.enter(1, { ...entry, consent: false }));
    assert(!s.enter(1, { ...entry, version: 2 }));
    assert(!s.enter(1, { ...entry, policies: [...entry.policies, '0'] }));
    for (let i = 1; i <= n; i++) {
      assert(s.enter(i, { ...entry, score: 9999999, mod: i % 4 }));
      assert(!s.enter(i, entry));
      assert(!s.seat(i).points);
      assert(!publicOnly(s).result);
    }
    assert(JSON.stringify(s.room.campaign).length < 3200);
    s.restore();
    assert(s.next());
    const p = publicOnly(s);
    assert.equal(p.entries, n);
    assert.equal(!!p.result.champion, n > 0);
    if (n > 1) assert.equal(p.result.cards.at(-1).round, 3);
    if (n) assert(s.seat(1).points > 0 && s.seat(1).points < 1000);
  }
});
test('Aster · strict archive validation and independent evidence', () => {
  const data = {
    'drill-1': { solved: true, practised: true },
    'sortie-2': { log: [180000001, 3, 47321, 2, 1, 2, 2, 0, 1] },
    'circuit-2': { module: 1, track: stock(2), code: 'draft' },
    'teaching-3': { notes: 'I think' },
  };
  assert.deepEqual(importProgress(exportProgress(data)), data);
  assert(!paperMap(data)[0].independent && !paperMap(data)[1].independent);
  assert.equal(nextDrill(data).week, 3);
  merge(data, { 'sortie-2': { log: [180000000, 5, 1, 1, 2, 2, 0, 1, 0] } });
  assert.equal(data['sortie-2'].log[2], 47321);
  assert.throws(() => exportProgress({ 'circuit-1': { track: 'invalid' } }));
  const plan = {
    steps: ['lifeline', 'fork', 'grandprix'],
    forks: [null, ['apply', 'paper'], null],
    when: '',
    discipline: 0,
  };
  const read = () => readTerm(JSON.stringify({ schema: 1, goal: 5, records: {}, plans: { 8: plan } }));
  assert.deepEqual(read().plans[8], plan);
  plan.forks[1][1] = 'fork';
  assert.throws(read);
});
