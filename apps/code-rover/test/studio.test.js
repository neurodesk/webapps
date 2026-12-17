import { recordRescue } from '../src/studio-ui.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, ownCampaign, campaignTerm } from '../live/campaign.js';
import { manageAid } from '../live/studio.js';
import { screenCampaign } from '../src/campaign.js';
import { checkpoint, specimen, paperMap, nextDrill } from '../src/rescue-cases.js';
import { neighbours, validTrack, courses, stock, decode, race, programs, unlocked } from '../src/circuit.js';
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
import {incidents, meanPlan,matchRobots,watchRace,previewPlan,restoreSystems,soloTrade} from '../src/incident.js';
import {scenario,sensor} from '../live/incident.js';
import {championship} from '../src/trophy.js';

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
function missionEntry(e,i){
 const q=e.prompt;
 if(e.kind==='cascade')return {values:q.demand};
 if(e.kind==='exchange')return {values:[2,0,-1,2,0,-2]};
 if(e.kind==='bots')return {values:[[2,4,4],[1,8,0],[3,1,8]].map(v=>[...v,...v]).find(v=>previewPlan('bots',q,v).ok)};
 if(e.kind==='sabotage'){
   if(!e.stage)return {x:i%9,pick:i%3};
   const x=e.targets[(i-1)%4]%9;
   return {x,expected:x*q.factor+q.bias};
 }
 return q.choices?{pick:e.solution}:{x:e.solution};
}
test('Engineering games · privacy, permissions, late players, restoration, small classes and reports',()=>{
 for(const n of [0,1,2,3,11,12])for(let w=1;w<=14;w++){
  const s=session(n);
  for(const [kind] of incidents){
    if(kind==='decathlon')assert(!s.start(kind,w));
    assert(s.send(0,{type:'campaign',kind,week:w,earlier:0,group:3}));
    for(let stage=0;stage<3;stage++){
     const e=s.room.campaign;
     const p=publicOnly(s);
     assert.doesNotMatch(JSON.stringify(p),/"(group|targets|faults|lanes|readings|preferences|policies|solution|results|roll|hits)":/);
     if(n){
      const bad={x:1.5,pick:5,values:Array(640).fill(1)};
      assert(!s.enter(1,bad));
      assert(!s.send(1,{type:'sealCampaign'}));
      const answer=missionEntry(e,1);
      assert(!s.enter(1,{...answer,step:-1}));
      assert(!s.enter(1,{...answer,stage:stage+1}));
      s.room.hold={};assert(!s.enter(1,answer));delete s.room.hold;
      for(let i=1;i<=n;i++){
       if(i===11&&!stage)continue;
       const msg=missionEntry(e,i);
       assert(s.enter(i,msg),kind+stage+' '+i);
       assert(!s.enter(i,msg));assert(s.seat(i).sent);
      }
     }
     s.restore();
     if(kind==='decathlon'&&stage===2)assert(!s.next());
     assert(s.send(0,{type:'sealCampaign',confirmGroup:3}));
     if(n&&kind!=='exchange')assert(s.seat(1).last.passed);
    }
    assert(publicOnly(s).closed);
    if(n<=12)assert(!publicOnly(s).board);
  }
  const record={...campaignTerm(s.room),units:Array(14).fill(0),lessons:[]};
  const data=readTerm(JSON.stringify({schema:14,goal:42,records:{1800000000000:record},plans:{1:{when:'',steps:incidents.map(x=>x[0]),discipline:0}}}));
  assert.equal(findings(record).length,n>=3?17:0);
  assert.deepEqual(data.records[1800000000000],record);
  if(n>=3)assert.equal(record.championship[0][1],3);
  else assert(!record.championship);
 }
});
test('Unsigned seeds, budget, cascade propagation, stock and hidden fault families',()=>{
 assert.deepEqual(meanPlan([-1,1,0],3),[0,0,0]);
 assert.deepEqual(restoreSystems([8,7,7],[5,7,7]).gaps,[3,3,3]);
 for(let k=0;k<512;k++){
   const seed=(0xffffffff-k*8029189)>>>0;
   const e={stage:k%3,week:k%14+1,impact:[5,5,5]};
   const q=scenario({...e,kind:'cascade'},seed);
   assert(previewPlan('cascade',q,q.demand).ok);
   const m=scenario({...e,kind:'exchange'},seed);
   assert(m.prices.every(x=>x>=2&&x<=11));
   assert([[3,0,-3,3,0,-3],[3,-1,-2,3,-1,-2],[2,1,-3,2,1,-3],[3,-2,-2,3,-2,-2],[-1,-1,-1,-1,-1,-1],[1,1,1,1,1,1]].some(v=>soloTrade(m.prices,v).gain>0),m.prices.join());
   const f=scenario({...e,kind:'inspector'},seed);
   assert(!f.code.startsWith('x = -'));
 }
 for(let trap=0;trap<27;trap++){
  const s={targets:[trap],prompt:{factor:4,bias:2}};
  assert.notEqual(sensor(s,0,trap%9),4*(trap%9)+2);
 }
});
test('Every team drives all four corners. Replays expose movements only. Weekly best survives retries.',()=>{
 const s=session(12);
 s.start('bots');
 for(let stage=0;stage<3;stage++){
   const e=s.room.campaign;
   for(let i=1;i<=12;i++)assert(s.enter(i,{values:[2,3,4,5,4,0]}));
   s.next();
   const v=publicOnly(s);
   assert(new Set(v.board.map(x=>x.points)).size===1);
   assert.deepEqual(watchRace(v.replay).frames.map(x=>x.positions),matchRobots(e.prompt.map===v.replay.map?e.prompt.map:v.replay.map,Array(4).fill([2,3,4,5,4,0])).frames.map(x=>x.positions));
 }
 const team=championship({a:[[1,4,3,300],[1,4,3,0],[14,4,3,150]]})[0];
 assert.equal(team.points,150);
});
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
  assert(race(stock(1), policy, 1).charge.at(-1) === 6);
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

test('Every paper case distinguishes the misconception and varies the answer on both routes', () => {
  // A string minus an integer, int("") and a missing dict entry all raise in Python.
  const wrong = [
    (x, k) => (x - 2) * k,
    (x) => (typeof x.trim() === 'string' ? NaN : 0),
    (x, k) => Math.floor(x / k),
    (x, k) => Math.floor(x / k),
    (x, k) => k + x.reduce((n, r) => n + r, 0) - 1,
    (x, k) => (x.split(',').includes('') ? NaN : x.split(',').filter((n) => +n >= k).length),
    (x, k) => x.cells + k,
    (x, k) => (x[1][0] + x[1][1]) * k,
    (x, k) => x.filter((n) => n >= k).length,
    (x, k) => (x[1] - x[0]) * k,
    (x, k) => x[1] * k,
    (x) => x,
    (x, k) =>
      Math.max(
        0,
        x.reduce((n, r) => n + r - k, 0),
      ),
    (x, k) => x.filter((n) => n >= k).length,
  ];
  for (let w = 1; w <= 14; w++) {
    const coding = new Set();
    for (let i = 0; i < 180; i++)
      for (const r of [1, 2]) for (const x of specimen(w, i, 2, r).inputs) coding.add(JSON.stringify(x));
    for (const offset of [12, 24])
      for (const r of [1, 2]) {
        const keys = new Set();
        for (let seed = 0; seed < 168; seed++) {
          const q = checkpoint(w, seed, r, offset),
            { k } = specimen(w, seed, 1, r, offset);
          keys.add(q.key);
          assert.notEqual(q.key, wrong[w - 1](JSON.parse(q.input), k), 'misconception W' + w);
          assert(!coding.has(q.input), 'repeated coding case W' + w + ' ' + q.input);
        }
        assert(keys.size >= 6, 'answer spread W' + w);
      }
  }
  for (let seed = 0; seed < 168; seed++) {
    const t = specimen(14, seed, 0);
    assert.notDeepEqual(
      t.answer,
      t.inputs.map((x) => wrong[13](x, t.k)),
    );
  }
});
test('Gale · each module wins a different standard qualifier with optimal steering', () => {
  // A deterministic driver cannot escape a repeated tile. Enumerate every
  // simple path still within range and let the production simulator score it.
  const winners = courses.map((track) => {
    const scores = [0, 1, 2, 3].map((mod) => {
      const policy = Array(40).fill(0),
        used = new Set();
      let best = 0;
      const go = (i, charge) => {
        if (charge < 7 - (i % 8) + 4 - Math.floor(i / 8)) return;
        if (i === 39) {
          best = Math.max(best, race(track, policy, mod).score);
          return;
        }
        used.add(i);
        for (const [direction, j] of neighbours(i).entries()) {
          if (j < 0 || track[j] === '#' || used.has(j)) continue;
          policy[i] = direction;
          go(j, charge - (track[j] === '~' && mod !== 1 ? 3 : 1));
        }
        used.delete(i);
      };
      go(0, [20, 17, 15, 26][mod]);
      return best;
    });
    assert.equal(scores.filter((v) => v === Math.max(...scores)).length, 1);
    return scores.indexOf(Math.max(...scores));
  });
  assert.deepEqual(winners.sort(), [0, 1, 2, 3]);
});

test('Readiness keeps a prior program and paper pass when only the new vote has arrived', () => {
  const player = { data: {}, save() {} };
  const chapter = { id: 1, week: 8, caseId: 34, route: 1, outcome: 2 };
  recordRescue(chapter, { contributed: true, initial: 2, work: 2, lane: 1, final: 2 }, 10, player, () => {});
  recordRescue({ id: 1, week: 8 }, { contributed: true }, 11, player, () => {});
  const data = importProgress(exportProgress(player.data));
  assert.equal(paperMap(data)[7].level, 3);
  assert.equal(data['sortie-8'].log[0], 11);
  assert.equal(data['sortie-8'].log[6], 0);
});
import { gridDemand } from '../live/festival.js';
import { driveLap, allocation, facultyTest, festivalGames, stages, decipher } from '../src/festival.js';
import { placeAt } from '../src/race-studio.js';
import { calibrate, profile, difference } from '../src/lab-pairs.js';
import { paperCopy, teachingReport, findings } from '../src/teaching-desk.js';
import { projection } from '../src/seminar.js';

test('Grand Tour · all roles see only released information. Restored heat accepts new entries once', () => {
  for (const [kind] of festivalGames) {
    const s = session(4);
    assert(s.start(kind, 8));
    for (let stage = 0; stage < stages[kind].length; stage++) {
      const e = s.room.campaign,
        visible = s.view().public;
      assert.equal(e.stage, stage);
      const capture = projection({ campaign: visible, online: 4 }, '123456');
      for (const f of [capture, visible, remoteFrame(s.room, true)]) {
        assert.doesNotMatch(
          JSON.stringify(f),
          /"(seed|roll|digits|results|best|chosen|counted|hits|teams|lane|answer|key|pointsById|term|labReport|pieces)":/,
        );
      }
      assert.equal(s.send(1, { type: 'sealCampaign' }), false);
      assert.equal(s.send(1, { type: 'contribute', stage: stage - 1 }), false);
      const action =
        kind === 'grandTour'
          ? { values: [1, ...Array(10).fill(6)], score: 100000 }
          : kind === 'faculty'
          ? { x: 4, y: 1 }
          : kind === 'cipher'
          ? { x: 9 }
          : e.prompt.demand
          ? { values: [8, 8, 8] }
          : e.prompt.choices
          ? { pick: 1 }
          : stage === 1
          ? { values: specimen(8, e.roll, 1, e.route).answer }
          : { x: checkpoint(8, e.roll, e.cargo, 24).key };
      assert(s.enter(1, action));
      s.restore();
      assert(!s.enter(1, action));
      assert.equal(s.room.campaign.entries, 1);
      assert(s.seat(1).sent);
      assert(
        !waitingForAck(
          { phase: 'lobby', round: 0, step: e.id, stage, type: 'contribute' },
          { phase: 'lobby', round: 0, me: { cadet: s.seat(1) }, campaign: visible },
        ),
      );
      if (kind === 'grandTour') {
        assert(s.room.campaign.best[0].score < 1000);
        assert.equal(s.room.campaign.best[0].sectors, 3);
        assert.equal(s.view().public.replay?.length ?? 0, stage ? 1 : 0);
      }
      assert(s.next());
      assert.equal(s.view().desk.festival.length, 0);
    }
    assert(s.view().public.closed);
    assert(!s.next());
    assert(!campaignTerm(s.room).labReport);
  }
});
function bestPlan(demand) {
  let best = { score: -1 };
  for (let air = 0; air <= 24; air++)
    for (let water = 0; water <= 24 - air; water++) {
      const values = [air, water, 24 - air - water];
      const { score } = allocation(demand, values);
      if (score > best.score) best = { values, score };
    }
  return best;
}

test('Every generated Battle Royale and emergency power demand has a winning 24-pack design', () => {
  const settings = [0, 1, 2].map((stage) => ({ kind: 'survival', stage }));
  for (const route of [1, 2])
    for (const charge of [0, 1]) settings.push({ kind: 'mayday', stage: 2, route, charge });
  const tested = new Set();
  for (const scenario of settings)
    for (let roll = 0; roll < 99991; roll++) {
      const demand = gridDemand(scenario, roll);
      const key = demand.join(',');
      if (tested.has(key)) continue;
      tested.add(key);
      assert(bestPlan(demand).score >= 85, 'Impossible grid demand ' + key);
    }
  assert(tested.size > 100);
});

test('Grand Tour · survival, recovery and no early strategy disclosure with 0–8 students', () => {
  for (let n = 0; n <= 8; n++) {
    const s = session(n);
    s.start('grandTour');
    let total = 0;
    for (let i = 0; i < 3; i++) {
      for (let id = 1; id <= n; id++) {
        assert(!s.enter(id, { values: [1, 2, 3] }));
        assert(!s.enter(id, { values: [9, ...Array(10).fill(4)] }));
        assert(s.enter(id, { values: [0, ...Array(10).fill(3)] }));
      }
      if (n) total += driveLap(s.view().public.prompt.limits, [0, ...Array(10).fill(3)]).score;
      s.next();
      s.restore();
      const p = s.view().public;
      assert.equal(p.replay.length, Math.min(n, 4));
      assert.equal(s.view().desk.festival.length, n >= 3 ? i + 1 : 0);
      assert(!JSON.stringify(p).includes('labReport'));
    }
    assert.equal(s.view().public.standings[0].points, total);
    if (n >= 4) assert.match(s.view().public.ending, /share/);
  }
  const s = session(3);
  s.start('survival');
  for (let i = 0; i < 2; i++) {
    assert(!s.enter(1, { values: [9, 9, 9] }));
    s.enter(1, { values: [0, 1, 1] });
    s.next();
  }
  assert.equal(s.view().public.standings[0].lives, 0);
  const d = s.view().public.prompt.demand;
  assert(s.enter(1, { values: bestPlan(d).values }));
  s.next();
  assert.equal(s.view().public.standings[0].lives, 1);
  assert.deepEqual(allocation([10, 10, 10], [8, 8, 8]), { delivered: [8, 8, 8], score: 104 });
  assert.equal(placeAt([0, 10, 25], 17.5), 1.5);
  assert.equal(placeAt([0, 10], 18), 1);
  assert.equal(driveLap(Array(10).fill(4), [0, ...Array(10).fill(3)]).score, 900);
});
test('Escape locks split odd groups, recover missing clues privately and inherit the prior key', () => {
  for (const n of [1, 2, 3, 4, 5, 7, 20, 23, 30, 1000]) {
    const s = session(n);
    s.start('cipher', 8);
    assert(JSON.stringify(s.room).length < 60000);
    let prev = 0;
    for (let stage = 0; stage < 3; stage++) {
      for (let id = 1; id <= n; id++) {
        const { mine, team } = s.seat(id).pieces;
        assert(n === 1 || mine.includes(null));
        const peers = s.room.campaign.teams;
        assert(peers[id][2] >= Math.min(n, 2) && team > 0);
      }
      if (n > 1) assert(s.enter(1, { move: 'backup' }));
      assert(!s.seat(1).sent);
      const c = s.seat(1).pieces;
      assert.equal(c.previous, prev);
      assert(!c.mine.includes(null));
      prev = decipher(stage, c.mine, prev);
      assert(s.enter(1, { x: prev }));
      s.next();
      s.restore();
      assert(s.seat(1).last.passed);
    }
    assert.equal(s.seat(1).pieces.key, prev);
  }
});
test('Mission Impossible · every week, route and cargo uses a fresh task, distinct outcomes and a valid early exit', () => {
  const ends = new Set();
  for (let week = 1; week <= 14; week++)
    for (let route = 1; route <= 2; route++)
      for (let cargo = 1; cargo <= 2; cargo++) {
        const s = session();
        s.start('mayday', week);
        s.enter(1, { pick: route - 1 });
        s.next();
        let e = s.room.campaign;
        assert.equal(e.route, route);
        s.enter(1, { values: specimen(week, e.roll, 1, route).answer });
        s.next();
        assert.equal(s.view().public.charge, 1);
        s.enter(1, { values: [8, 8, 8] });
        s.next();
        s.enter(1, { pick: cargo - 1 });
        s.next();
        e = s.room.campaign;
        assert.equal(e.cargo, cargo);
        assert.equal(e.prompt.input, checkpoint(week, e.roll, cargo, 24).input);
        assert(!('key' in s.view().public.prompt));
        assert(s.enter(1, { x: checkpoint(week, e.roll, cargo, 24).key }));
        s.next();
        ends.add(s.view().public.ending);
        assert(s.start('mayday', week));
        assert(s.send(0, { type: 'sealCampaign', extract: true }));
        assert.match(s.view().public.ending, /extraction/);
      }
  assert(ends.size >= 2);
  for (let stage = 0; stage < 3; stage++)
    for (let n = 3; n <= 10; n++) {
      const task = facultyTest(stage, n);
      assert(
        Array.from({ length: 61 }, (_, x) => task.correct(x) !== task.wrong(x)).filter(Boolean).length >= 5,
      );
    }
});
test('Teaching record and separate student paper are bounded and exportable on upgrade', () => {
  const s = session();
  s.start('grandTour');
  for (let i = 1; i <= 3; i++) s.enter(i, { values: [0, ...Array(10).fill(3)] });
  s.next();
  const record = { ...campaignTerm(s.room), lessons: [], units: Array(14).fill(0) };
  const data = {
    schema: 1,
    goal: 30,
    plans: {
      8: { steps: ['grandTour', 'survival', 'cipher', 'faculty', 'mayday'], when: '', discipline: 0 },
    },
    records: { 1800000000000: record },
  };
  assert.deepEqual(readTerm(JSON.stringify(data)), data);
  assert.equal(findings(record).length, 1);
  assert.match(teachingReport(record), /3 \/ 3/);
  record.labReport[0][3] = 2;
  assert.throws(() => readTerm(JSON.stringify(data)));
  for (let i = 1; i <= 14; i++) {
    assert(!paperCopy(i).includes('Output ·'));
    assert.match(paperCopy(i, true), /Output ·/);
  }
  const d = {
    'book-8': { labCode: 'x=4', notes: 'x=5' },
    'circuit-8': { labCode: 'speed=5' },
    'field-1': { labCode: 'samples = []' },
  };
  calibrate(d['book-8'], 3, false);
  calibrate(d['book-8'], 1, true);
  assert.deepEqual(profile(importProgress(exportProgress(d))), [{ week: 8, confidence: 3, correct: false }]);
  assert.equal(difference({ names: [], local: [] }, { names: [], local: [] }), 'Same visible state');
});

import { compute } from '../live/constellation.js';
import { crewGames, supply } from '../src/constellation.js';
import { universeHistory } from '../src/semester.js';

function crewAnswer(e, i) {
  if (e.kind === 'human') return { x: compute(e, i) };
  if (e.kind === 'worldCup') return { pick: e.solution };
  if (e.kind === 'energyBid') return { values: [e.costs.indexOf(Math.min(...e.costs)), 4] };
  if (e.kind === 'metropolis') {
    const v = [...e.prompt.demand];
    if (v.reduce((a, b) => a + b) > 24) v[v.indexOf(10)]--;
    assert(supply(v, e.prompt.demand) >= 90);
    return { values: v };
  }
  return e.stage ? { x: e.solution } : { pick: 1 };
}
test('Constellation · all 14 weeks, full rounds, suppression and semester replay', () => {
  for (const n of [1, 2, 3, 12])
    for (let w = 1; w <= 14; w++) {
      const s = session(n);
      for (const [kind] of crewGames) {
        assert(s.start(kind, w));
        for (let stage = 0; stage < 3; stage++) {
          const e = s.room.campaign;
          const msg = crewAnswer(e, 1);
          assert(!s.enter(1, { ...msg, stage: stage - 1 }));
          assert(!s.enter(1, { ...msg, step: 0 }));
          assert(!s.send(1, { type: 'sealCampaign' }));
          assert(!s.enter(1, { x: 1.5, values: new Array(25).fill(1), pick: 1.5 }));
          assert(!s.enter(1, { x: NaN, values: [0, 31], pick: 99 }));
          s.room.hold = {};
          assert(!s.enter(1, msg));
          delete s.room.hold;
          for (let i = 1; i <= n; i++) {
            const answer = crewAnswer(e, i);
            if (kind === 'human') assert(s.seat(i).register);
            assert(s.enter(i, answer), kind + ' ' + stage);
            assert(!s.enter(i, answer));
            assert(s.seat(i).sent);
            assert.deepEqual(Object.keys(s.seats[i - 1].cadet).sort(), ['id', 'passed', 'stage']);
            assert(!s.seat(i).last);
          }
          assert.equal(e.entries, n);
          assert.equal(e.hits, n);
          const p = publicOnly(s);
          for (const item of [p, remoteFrame(s.room, true)])
            assert.doesNotMatch(
              JSON.stringify(item),
              /"(roll|costs|register|solution|lanes|passed|correct|signals|results)":/,
            );
          if (n < 12) assert(!p.board);
          if (n === 3 && kind === 'metropolis' && stage > 0) assert.match(p.reveal, /Class build/);
          s.restore();
          assert(s.seat(1).sent);
          assert(!s.enter(1, msg));
          assert(s.next());
          assert(s.seat(1).last.passed);
        }
        const p = publicOnly(s);
        assert(p.closed && p.ending);
        assert(!s.enter(1, {}));
        assert(!s.next());
        assert(!s.room.campaign.lanes);
        if (n < 12) assert(!p.board);
        if (n === 12 && kind === 'worldCup') assert.equal(new Set(p.bracket).size, 4);
      }
      const t = campaignTerm(s.room);
      if (n >= 3) {
        assert.equal(t.signals.length, 14);
        assert(t.signals.every((r) => r[3] === n && r[4] === n));
        assert.equal(t.horizon[w - 1], '4');
      } else {
        assert(!t.horizon);
        assert(!t.signals);
      }
      const record = { ...t, units: Array(14).fill(0), lessons: [] };
      const data = {
        schema: 1,
        goal: 30,
        plans: { 8: { steps: crewGames.map(([k]) => k), when: '', discipline: 0 } },
        records: { 1800000000000: record },
      };
      assert.deepEqual(readTerm(JSON.stringify(data)), data);
      record.signals = [[1, 0, 2, 2, 1]];
      assert.throws(() => readTerm(JSON.stringify(data)));
    }
});
test('Constellation · previous branches exclude current room, strict personalisation and earned medals', () => {
  const records = {
    1800000000000: { horizon: '13000000000000' },
    1800000000001: { horizon: '40000000000000' },
  };
  assert.equal(universeHistory(records, 1800000000001), '13000000000000');
  assert.equal(universeHistory(records, 0), '43000000000000');
  const s = session();
  assert(!s.send(0, { type: 'campaign', kind: 'universe', week: 1, earlier: 0, road: '00000000000005' }));
  const d = { 'orbit-1': { suit: [1, 2, 3], medals: 1 }, 'orbit-14': { medals: 8 } };
  assert.deepEqual(importProgress(exportProgress(d)), d);
  merge(d, { 'orbit-1': { medals: 2 } });
  assert.equal(d['orbit-1'].medals, 3);
  assert.throws(() => exportProgress({ 'orbit-2': { medals: 16 } }));
  assert.throws(() => exportProgress({ 'orbit-1': { suit: [1, 1, 4] } }));
});

import { mastery, labRecord, experimentFor } from '../src/flight-coach.js';
import { stageExercise } from '../src/crew-practice.js';
import { tutorial } from '../src/flight-director.js';
import { rounds } from '../src/constellation.js';

test('Constellation · a shield alone cannot win and an earlier rescue survives a failed replay', () => {
  const s = session(3);
  s.room.horizon = '44' + '0'.repeat(12);
  for (const w of [3, 2]) {
    assert(s.start('universe', w));
    for (let stage = 0; stage < 3; stage++) {
      for (let i = 1; i <= 3; i++)
        assert(s.enter(i, stage ? { x: s.room.campaign.solution + 1 } : { pick: 0 }));
      assert(s.next());
    }
    assert.match(s.view().public.ending, /Emergency tow/);
  }
  assert.equal(s.room.horizon, '441' + '0'.repeat(11));
  const records = {
    1800000000000: { horizon: s.room.horizon },
    1800000000001: { horizon: '111' + '0'.repeat(11) },
  };
  assert.equal(universeHistory(records, 0), s.room.horizon);
});
test('Constellation · a crew has funds for every auction and bids above the cap are refused', () => {
  const s = session(12);
  assert(s.start('energyBid'));
  for (const price of [12, 12, 6]) {
    assert(!s.enter(1, { values: [0, price + 1] }));
    for (let i = 1; i <= 12; i++) assert(s.enter(i, { values: [0, price] }));
    assert(s.next());
  }
  assert.deepEqual(s.view().public.balances, [0, 0, 0, 0]);
});
test('Constellation · visual badges follow their shared models and tutorials match the stage', () => {
  for (let w = 1; w <= 14; w++) {
    const data = { [labRecord(experimentFor(w))]: { medals: 1 } };
    assert(mastery(data)[w - 1].visual);
    assert(!mastery(data)[w - 1].strong);
    for (const [kind] of crewGames)
      for (let i = 0; i < 3; i++) {
        const row = { week: w, n: 3, hits: 1, label: rounds[kind][i] };
        const q = stageExercise(kind, i, w);
        assert(tutorial([row]).includes(q.code));
        assert(tutorial([row], true).includes('Output · ' + q.answer));
        assert(!tutorial([{ ...row, n: 2 }]).includes(q.code));
      }
  }
});

import {buildTrial, campusGames} from '../src/campus-games.js';

function campusSolution(e,seat){
  if(e.kind==='commandDeck')return [e.solution[(seat-1)%4]];
  if(e.kind==='breakLab'){
    const [m,b]=e.prompt.demand;
    const x=e.stage===2?4:6;
    return [x,m*x+b];
  }
  if(e.kind==='defenceGrid'||e.kind==='expo'){
    for(let a=0;a<=12;a++)for(let b=0;b<=12-a;b++)for(let c=0;c<=12-a-b;c++){
      if(buildTrial(e.kind,e.prompt.demand,[a,b,c]).pass)return [a,b,c];
    }
    assert.fail('No solution '+e.kind+' '+e.stage);
  }
  return [e.solution];
}
test('Campus · 14 weeks of six team missions, failed input, reconnection and disclosure',()=>{
  for(let w=1;w<=14;w++)for(const n of [1,2,3,11,12]){
    const s=session(n);
    for(const [kind] of campusGames){
      assert(s.start(kind,w),kind);
      for(let stage=0;stage<3;stage++){
        const e=s.room.campaign;
        let values=campusSolution(e,1);
        assert(!s.enter(1,{stage:stage-1,values}));
        assert(!s.enter(1,{values:[1.25]}));
        assert(!s.enter(1,{values:[30,-1,0]}));
        assert(!s.send(1,{type:'sealCampaign'}));
        s.room.hold={};
        assert(!s.enter(1,{values}));
        delete s.room.hold;
        for(let j=1;j<=n;j++){
          values=campusSolution(e,j);
          if(kind==='breakLab'&&stage){
            const a=s.seat(j).observed;
            const [m,b]=e.prompt.demand;
            const x=a.findIndex((value,k)=>value!==k*m+b);
            values=[x,x*m+b];
          }
          assert(s.enter(j,{values}));
          assert(!s.enter(j,{values}));
          assert(!s.seat(j).last);
          assert(s.seat(j).sent);
        }
        assert.equal(e.hits,n,kind+' '+stage);
        const p=publicOnly(s);
        if(n<12)assert(!p.board);
        for(const frame of [p,remoteFrame(s.room,true)])
          assert.doesNotMatch(JSON.stringify(frame),/"(seed|roll|solution|edges|lanes|observed|passed|signals|station|results|hits)":/);
        s.restore();
        assert(s.seat(1).sent);
        assert(s.next());
        assert(s.seat(1).last.passed);
      }
      assert(s.room.campaign.ending);
      assert.equal(!!s.room.campaign.board,n>=12);
    }
    const record={...campaignTerm(s.room),units:Array(14).fill(0),lessons:[]};
    const file={schema:15,goal:40,records:{1800000000000:record},plans:{[w]:{steps:campusGames.map(g=>g[0]),when:'',discipline:0}}};
    const copy=readTerm(JSON.stringify(file));
    assert.equal(copy.records[1800000000000].signals?.length||0,n>=3?18:0);
  }
});
