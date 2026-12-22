import { Classroom } from '../live/worker.js';
import { remoteFrame } from '../live/remote.js';
import { retention } from '../src/recap.js';
import { evidence } from '../src/teaching-lab.js';
import { diagnostic } from '../src/voyage-data.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, ownCampaign, campaignReport } from '../live/campaign.js';
import { suspend } from '../live/expedition.js';
import { unlockCode } from '../live/campus.js';
import { openTime, assistance } from '../src/campus.js';
import { screenCampaign } from '../src/campaign.js';
import { brief, accepts } from '../src/field-briefs.js';
import { soloLevels, timetable } from '../src/weekly.js';
import { recordCampus } from '../src/campus-ui.js';
import { journal, exportProgress, importProgress, merge } from '../src/journal.js';

const start = 1800000000000;
function lesson(kind, week = 1) {
  const state = { room: newRoom('private', start), seats: [1, 2, 3, 4].map(newSeat) };
  const online = new Set([1, 2, 3, 4]);
  const send = (i, m, time = start) => {
    const { room, seats } = state;
    return campaignAction(
      room,
      i ? seats[i - 1] : null,
      { phase: room.phase, round: 0, step: room.segment?.id || 0, stage: room.campaign?.stage, ...m },
      seats,
      online,
      () => 832661,
      time,
    );
  };
  const launch = (k) =>
    send(0, { type: 'campaign', kind: k, week, earlier: 0, goal: 4, prior: Array(14).fill(1) });
  assert.ok(launch(kind));
  return {
    state,
    send,
    launch,
    view: () => campaignReport(state.room, state.seats, online),
    mine: (i) => ownCampaign(state.room, state.seats[i - 1]).cadet,
    play: (i, m, now) => send(i, { type: 'contribute', ...m }, now),
    close: () => send(0, { type: 'sealCampaign' }),
    restart: () => Object.assign(state, JSON.parse(JSON.stringify(state))),
  };
}
test('Lecture ballots survive hibernation and release only after reveal. Radar starts at three.', () => {
  const { state, view, mine, play, send, close, launch, restart } = lesson('lecture', 8);
  const player = { data: {}, save() {} };
  const remember = () => recordCampus(player, view().public, mine(1), state.room.expires);
  assert(!send(2, { type: 'sealCampaign' }));
  assert(play(1, { pick: 1 }));
  assert(!play(1, { pick: 1 }));
  assert(play(1, { pick: 0 }));
  assert(play(1, { pick: 1 }));
  assert(play(2, { pick: 0 }));
  remember();
  assert(!player.data['district-8'].lecture);
  assert(!view().desk.radar);
  assert(play(3, { pick: 1 }));
  restart();
  assert.deepEqual(view().desk.radar.counts, [1, 2, 0]);
  const stage = screenCampaign(view().public);
  assert(!stage.radar && !stage.votes && !('key' in stage.card));
  assert(!stage.tally);
  assert.equal(mine(1).before, 2);
  assert.equal(mine(4).before, 0);
  assert(close());
  assert('key' in view().public.card);
  assert.deepEqual(screenCampaign(view().public).tally, [1, 2, 0]);
  assert(!play(4, { pick: 2 }));
  remember();
  assert(close());
  assert(!('key' in view().public.card));
  assert(!play(1, { stage: 0, pick: 1 }));
  for (let i = 1; i <= 4; i++) assert(play(i, { pick: 2 }));
  const before = structuredClone(state.room.base.units);
  assert(play(2, { pick: 1 }));
  assert.deepEqual(state.room.base.units, before);
  remember();
  assert.equal(player.data['district-8'].lecture[4], 0);
  assert(close());
  remember();
  assert.deepEqual(player.data['district-8'].lecture.slice(3), [2, 3]);
  assert.deepEqual(view().public.tally, [0, 1, 3]);
  assert.deepEqual(
    state.room.insights.map((x) => x.votes),
    [3, 4],
  );
  assert.equal(view().public.levels[7], 100);
  assert(!mine(4).built);
  assert(launch('lecture'));
  assert(play(1, { pick: 2 }));
  assert(close() && close() && play(1, { pick: 2 }) && close());
  assert.equal(state.room.insights.length, 2);
  assert.equal(state.room.base.units[7], 3);
});
test('An invitation links exactly two seats. Only consenting, finished opponents see plain text.', () => {
  const { state, play, mine, view, close, restart } = lesson('battle');
  assert(play(1, { move: 'invite' }));
  const pin = mine(1).pin;
  assert(!mine(3).pin);
  assert(!play(1, { move: 'join', pin }));
  assert(play(2, { move: 'join', pin }));
  assert(!play(3, { move: 'join', pin }));
  const code = 'def solve(x): return x*3+2 # private sample';
  const shot = { move: 'submit', match: mine(1).match, values: brief(1).answers, share: true, code };
  assert(!play(1, shot));
  assert(!play(1, { ...shot, consent: true, code: '\u200b' }));
  assert(!play(1, { ...shot, consent: true, values: [1, 2, 3, 4] }));
  assert(play(1, { ...shot, consent: true }));
  assert(!play(1, { ...shot, consent: true }));
  restart();
  assert(!mine(2).other);
  assert(play(2, { ...shot, share: false, code: 'do not store' }));
  assert(!JSON.stringify(state).includes('do not store'));
  assert.equal(mine(1).other.text, '');
  assert.equal(mine(2).other.text, code);
  assert.equal(mine(1).won, true);
  assert.equal(mine(2).won, false);
  assert(!JSON.stringify([mine(3), view()]).includes('private sample'));
  assert(close());
  assert(!JSON.stringify(state).includes('private sample'));
  assert.equal(view().public.finished, 1);
});
test('Withdrawing cancels the original pairing and any consent to share with the next opponent', () => {
  const { state, play, mine, view } = lesson('battle');
  play(1, { move: 'invite' });
  play(2, { move: 'join', pin: mine(1).pin });
  const previous = {
    move: 'submit',
    match: mine(1).match,
    values: brief(1).answers,
    share: true,
    consent: true,
    code: 'first opponent only',
  };
  assert(play(1, previous));
  assert(play(2, { move: 'withdraw', match: previous.match }));
  assert(!JSON.stringify(state).includes('first opponent only'));
  assert(!mine(1).sent);
  assert(play(1, { move: 'invite' }));
  assert(play(3, { move: 'join', pin: mine(1).pin }));
  assert(!play(1, previous));
  for (const i of [1, 3]) assert(play(i, { ...previous, match: mine(i).match, share: false }));
  assert.equal(mine(3).other.text, '');
  assert.equal(view().public.pairs, 1);
  assert.equal(state.room.base.units[0], 2);
  assert(!play(1, { move: 'withdraw', match: mine(1).match }));
});
test('Escape clues are team-private. Turns, backup delay and countdown are enforced across pauses.', () => {
  const { state, view, play, mine, restart } = lesson('labEscape');
  assert.equal(mine(4).team, 2);
  assert(!view().public.teams);
  assert.deepEqual(
    [1, 2, 3].map((i) => mine(i).clues.filter(Boolean).length),
    [1, 1, 1],
  );
  const door = (lock) => ({ move: 'unlock', lock, answer: unlockCode(state.room.campaign, 1, lock) });
  assert(play(1, door(0)));
  assert(!play(2, door(0)));
  assert(!play(1, door(1)));
  assert(!play(1, { move: 'assist', lock: 1 }, start + assistance - 1));
  assert(suspend(state.room, 'pause', start + 5000, 1));
  assert(!play(2, door(1)));
  restart();
  assert(suspend(state.room, 'resume', start + 65000, 1));
  assert.equal(mine(2).assistAt, start + assistance + 60000);
  assert(play(1, { move: 'assist', lock: 1 }, mine(1).assistAt));
  assert(mine(2).clues.every(Boolean));
  assert(play(1, door(1), start + 130000));
  assert(!play(2, door(2), start + openTime + 60000));
  assert(play(2, door(2), start + openTime + 59999));
  assert.equal(mine(3).lock, 3);
  assert.equal(mine(4).lock, 0);
  assert.equal(view().public.escaped, 1);
  assert.equal(state.room.base.units[0], 2);
});
test('Every weekly challenge has numeric locks, finite results and a distinct teaching schedule', () => {
  const weeks = Array.from({ length: 14 }, (_, i) => i + 1);
  assert.deepEqual(
    weeks.filter((w) => timetable(w).quiz >= 0),
    [2, 3, 4, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.equal(timetable(8).appliedWeek, 7);
  for (const week of weeks) {
    assert(accepts(week, brief(week).answers));
    assert(!accepts(week, [NaN, ...brief(week).answers.slice(1)]));
    for (let seed = 1; seed <= 20; seed++)
      for (let lock = 0; lock < 3; lock++) assert(Number.isSafeInteger(unlockCode({ week, seed }, 400, lock)));
  }
  assert.deepEqual(
    soloLevels({
      'week-1': { predicted: true },
      'assignment-2': { solved: true },
      'district-3': { solved: true },
    }).slice(0, 4),
    [50, 100, 100, 0],
  );
});
test('Arena seals and semester progress survive v12 migration, rollback edits and strict backup import', (t) => {
  const map = new Map();
  const prior = 'engg1001:rover:v14';
  const original = {
    'week-3': { solved: true },
    'paperlab-2': { code: 'original', sealed: false, labCode: 'practice' },
  };
  map.set(prior, JSON.stringify(original));
  globalThis.localStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  globalThis.window = { addEventListener() {} };
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  const a = journal({}, {});
  a.data['arena-2'] = { code: 'new', sealed: false, notes: 'my plan' };
  a.data['district-3'] = { solved: true, lecture: [start, 3, 0, 1, 3] };
  a.save();
  assert.deepEqual(JSON.parse(map.get(prior)), original);
  original['paperlab-2'].sealed = true;
  map.set(prior, JSON.stringify(original));
  const b = journal({}, {});
  assert.deepEqual(b.data['paperlab-2'], original['paperlab-2']);
  assert.deepEqual(importProgress(exportProgress(b.data)), b.data);
  const baseline = structuredClone(b.data);
  b.data['arena-2'].code = 'unsaved';
  merge(b.data, { 'arena-2': { sealed: true, code: 'old' } }, baseline);
  assert.deepEqual(b.data['arena-2'], { code: 'unsaved', sealed: false, notes: 'my plan' });
  assert.throws(() => exportProgress({ 'district-2': { lecture: [start, 2, 0, 4, 0] } }));
  assert.throws(() => exportProgress({ 'district-2': { pin: 123456 } }));
});

function workerRoom(t, kind, quiet = false) {
  const sockets = Array.from({ length: 5 }, (_, id) => {
    let auth = { id, messages: 0, since: Date.now(), fresh: true, dashboard: id === 0 };
    const frames = [];
    return {
      frames,
      readyState: 1,
      deserializeAttachment: () => ({ ...auth }),
      serializeAttachment: (a) => (auth = a),
      send: (raw) => frames.push(JSON.parse(raw)),
    };
  });
  const c = new Classroom({
    getWebSockets: () => sockets,
    storage: { sql: { exec: () => ({ toArray: () => [] }) } },
  });
  c.room = newRoom('host', Date.now());
  c.room.quiet = quiet;
  t.after(() => clearTimeout(c.pending));
  for (let id = 1; id < sockets.length; id++) c.add('key' + id, newSeat(id));
  const send = (i, msg) =>
    c.webSocketMessage(
      sockets[i],
      JSON.stringify({
        type: 'contribute',
        round: 0,
        phase: 'lobby',
        stage: c.room.campaign?.stage || 0,
        step: c.room.segment?.id || 0,
        ...msg,
      }),
    );
  const latest = (i) => sockets[i].frames.at(-1);
  send(0, { type: 'campaign', kind, week: 6, earlier: 0, goal: 4, prior: Array(14).fill(0) });
  assert.equal(latest(1).campaign.kind, kind);
  return { c, send, frames: sockets.map((s) => s.frames), latest };
}
test('The first crew receipt reaches only the host before the batch, including in quiet mode',t=>{
  const {c,send,frames,latest}=workerRoom(t,'tribunal',true);
  const counts=frames.map(f=>f.length);
  send(1,{values:[1]});
  assert.deepEqual(latest(0).firstEntry,{id:c.room.campaign.id,stage:0,participants:1});
  assert.equal(latest(1).me.cadet.sent,true);
  assert.deepEqual(frames.map((f,i)=>f.length-counts[i]),[1,1,0,0,0]);
  send(2,{values:[2]});
  assert.equal(frames[0].length,counts[0]+1);
  c.broadcast();
  assert.equal(latest(0).campaign.entries,2);
  assert(!frames.slice(1).some(f=>f.some(s=>s.firstEntry)));
});
test('Every lecture variant reports initial and follow-up evidence and never manufactures a delayed result', (t) => {
  for (let v = 0; v < 3; v++) {
    const { c, send, latest } = workerRoom(t, 'lecture');
    c.room.campaign.version = v;
    const key = diagnostic(6, v).key;
    for (let i = 1; i <= 4; i++) send(i, { pick: i === 1 ? key : (key + 1) % 3 });
    assert.equal(remoteFrame(c.room, true).label, 'Next stage');
    send(0, { type: 'sealCampaign' });
    assert.equal(remoteFrame(c.room, true).label, 'Next stage');
    send(0, { type: 'sealCampaign' });
    assert.equal(remoteFrame(c.room, true).label, 'Close and reveal');
    for (let i = 1; i <= 4; i++) send(i, { pick: diagnostic(6, (v + 1) % 3).key });
    send(0, { type: 'sealCampaign' });
    const { insights } = latest(0).term;
    assert.deepEqual(
      insights.map((x) => x.level),
      [0, 1],
    );
    assert.deepEqual(evidence({ lessons: [], insights }), []);
    const week = retention({ records: { current: { insights } } })[5];
    assert.deepEqual(week.stages, [
      { votes: 4, correct: 1 },
      { votes: 4, correct: 4 },
      { votes: 0, correct: 0 },
    ]);
    assert.equal(week.early, 0);
  }
});
test('A worker sends backup clues to all three teammates even when the public room has not changed', (t) => {
  const { c, send, frames, latest } = workerRoom(t, 'labEscape');
  c.room.campaign.begun -= assistance + 1;
  const other = frames[4].length;
  send(1, { move: 'assist', lock: 0 });
  c.broadcast();
  for (let i = 1; i <= 3; i++) assert(latest(i).me.cadet.clues.every(Boolean));
  assert.equal(frames[4].length, other);
  assert(!JSON.stringify(latest(0)).includes('"clues"'));
  const delivered = frames[2].length;
  c.broadcast();
  assert.equal(frames[2].length, delivered);
});
test('The worker delivers private battle changes when one pair forms and another dissolves in the same batch', (t) => {
  for (const quiet of [true, false]) {
    const { c, send, latest } = workerRoom(t, 'battle', quiet);
    for (const id of [1, 3]) send(id, { move: 'invite' });
    const pin = latest(3).me.cadet.pin;
    send(2, { move: 'join', pin: latest(1).me.cadet.pin });
    c.broadcast();
    assert(latest(1).me.cadet.ready);
    assert.equal(latest(0).campaign.pairs, 1);
    send(2, { move: 'withdraw', match: latest(2).me.cadet.match });
    send(4, { move: 'join', pin });
    c.broadcast();
    assert.equal(latest(0).campaign.pairs, 1);
    assert(!latest(1).me.cadet.ready);
    assert(latest(3).me.cadet.ready);
    assert(!('pin' in latest(3).me.cadet));
    assert(!('matches' in latest(0).campaign));
  }
});

test('Course declines reach the author when another offer keeps the count unchanged', t => {
  for(const quiet of [false,true]){
    const {c,send,latest}=workerRoom(t,'grandprix',quiet);
    const offer={consent:true,track:'.*'+'.'.repeat(38)};
    send(1,offer);
    c.broadcast();
    assert(latest(1).me.cadet.sent);
    send(2,offer);
    send(0,{type:'curate',n:1,publish:false});
    assert.equal(c.room.campaign.entries,1);
    assert.equal(latest(1).me.cadet.sent,false);
    assert(latest(2).me.cadet.sent);
  }
});
