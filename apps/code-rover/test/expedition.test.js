import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat, change } from '../live/engine.js';
import { teaching, prompts, privateLesson, publicLesson, responseStats } from '../live/seminar.js';
import { pairAction, pairInfo } from '../live/pairing.js';
import { journal, validated, exportProgress, importProgress, merge } from '../src/journal.js';
import { traceCard, quiz, quizzes, revision, writing } from '../src/study-bank.js';
import { score } from '../src/flight.js';
import { simulate, fieldwork } from '../src/fieldwork.js';

test('quiz trainers follow the practical timetable, including breaks and separate file and graph topics', () => {
  assert.deepEqual(quizzes.map(row => row[0]), [2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  quizzes.forEach(([, , a, b], i) => {
    const cards = quiz(i + 1, 20);
    assert.deepEqual(cards.map(c => c.w), i === 0 ? [1,2,1,1,2] : [a,b,a,b,b]);
    assert.equal(new Set(cards.map(c => c.code)).size, 5);
  });
  for (let w = 1; w <= 14; w++) {
    const writingSet = new Set(), outputSet = new Set();
    for (let v = 1; v <= 20; v++) {
      const q = writing(w, v);
      assert.equal(q.marks.length, 3);
      writingSet.add(q.prompt);
      outputSet.add(traceCard(w, v).code);
    }
    assert.equal(writingSet.size, 20);
    assert.equal(outputSet.size, 20);
  }
  assert.equal(revision({ 'week-9': { errors: 3 } }, 1)[0].w, 9);
});

test('simulator validates finite bounds, integrates signed velocity, tests pickup, calibration and one-time credit', () => {
  assert.equal(fieldwork.length, 14);
  for (const xs of [[], null, [NaN], [Infinity], Array(121).fill(3), ['7']]) assert.throws(() => simulate(1, xs));
  assert.ok(simulate(11, [2,2,0,0,-2,-2]).ok);
  assert.ok(!simulate(11, [-2,2,2,2,-2,-2]).ok);
  assert.ok(!simulate(14, [1,1,1,0,0,0,0]).ok);
  assert.ok(simulate(14, [1,1,0,0,1,0,0]).ok);
  assert.ok(simulate(3, [2,4,6,6,4,2]).ok);
  assert.ok(!simulate(3, [3,4,7,7,4,2]).ok);
  assert.equal(score({ 'week-3': { expedition: true } }).xp, 40);
});

test('old drafts migrate and awards merge while progress files reject unknown records, oversize drafts and secrets', () => {
  const old = { 'week-2': { code: 'print(4)', predicted: true, notes: 'hi' }, paint: 1 };
  const next = validated(old, false);
  next['week-2'].code = 'local edit';
  merge(next, { 'week-2': { code: 'other tab', expedition: true }, 'week-5': { guide: 3 } }, old);
  assert.equal(next['week-2'].code, 'local edit');
  assert.ok(next['week-2'].expedition);
  assert.equal(next['week-5'].guide, 3);
  assert.deepEqual(importProgress(exportProgress(next)), next);
  for (const value of [{ 'week-1': { code: 'x'.repeat(150001) } }, { 'week-15': {} }, { host: 'key' }, { gear: [20] }, { 'week-1': { solved: 42 } }]) {
    assert.throws(() => exportProgress(value));
  }
  assert.throws(() => importProgress('{"format":"engg1001-progress-2","work":{"__proto__":{}}}'));
  assert.throws(() => importProgress('{"format":"engg1001-progress-999","work":{"week-1":{}}}'));
  assert.equal(importProgress('{"format":"engg1001-progress-2","work":{"week-1":{"solved":true}}}')['week-1'].solved,true);
});

test('independent lecture steps reject delayed and duplicate ballots and compare only the same three students', () => {
  const room = newRoom('private', 0), students = [1, 2, 3, 4].map(newSeat);
  const send = (s, msg) => teaching(room, s, { round: 0, phase: 'lobby', step: room.segment?.id || 0, ...msg });
  const respond = (s, good = true) => send(s, { type: 'respond', values: prompts(room.segment).map(q => good ? q.answer : '0') });
  assert.ok(!send(students[0], { type: 'slide', part: 'check', week: 3 }));
  assert.ok(send(null, { type: 'slide', part: 'check', week: 3 }));
  assert.ok(respond(students[0], false));
  assert.ok(!respond(students[0]));
  students.slice(1,3).forEach(s => assert.ok(respond(s)));
  assert.ok(send(null, { type: 'slide', part: 'retry', week: 3 }));
  assert.ok(!send(students[1], { type: 'respond', step: 1, values: ['2'] }));
  students.slice(1).forEach(s => assert.ok(respond(s)));
  assert.equal(responseStats(room, students).comparison, undefined);
  assert.ok(respond(students[0]));
  assert.deepEqual(responseStats(room, students).comparison, { n: 3, before: 2, after: 3 });
  assert.equal(room.weeks.length, 0);
  assert.ok(change(room, null, { type: 'start', phase: 'lobby', round: 0, minutes: 2, week: 1 }, 1));
  assert.ok(!teaching(room, null, { type: 'slide', phase: 'vote', round: 1, step: 2, part: 'intro', week: 1 }));
});

test('the moderated wall omits authors and unapproved text, limits posts and counts one vote per seat', () => {
  const room = newRoom('private', 0), student = newSeat(1);
  const send = (s, type, extra = {}) => teaching(room, s, { type, round: 0, phase: 'lobby', qid: 1, ...extra });
  assert.ok(send(student, 'ask', { question: 'Test marker' }));
  assert.deepEqual(publicLesson(room, [student]).wall, []);
  assert.equal(privateLesson(room, [student]).pending[0].text, 'Test marker');
  assert.ok(!send(student, 'moderate', { accept: true }));
  assert.ok(!send(student, 'upvote'));
  assert.ok(send(null, 'moderate', { accept: true }));
  assert.ok(send(student, 'upvote'));
  assert.ok(!send(student, 'upvote'));
  assert.deepEqual(publicLesson(room, [student]).wall[0], { id: 1, text: 'Test marker', votes: 1 });
  for (const question of ['two', 'three']) assert.ok(send(student, 'ask', { question }));
  assert.ok(!send(student, 'ask', { question: 'four' }));
});

test('code is never saved in a seat and a stale driver cannot overwrite the partner after a handover', () => {
  const room = { phase: 'code', weeks: [1] };
  const a = newSeat(1), b = newSeat(2), c = newSeat(3);
  const seats = new Map([a,b,c].map(s => [s.id, s]));
  const send = (seat, action, options = {}) => pairAction(room, seat, {
    phase: 'code', round: 1, token: seat.duo?.token, action, ...options,
  }, seats, () => crypto.randomUUID(), 10000);
  assert.ok(send(a, 'create'));
  assert.ok(send(b, 'request', { invite: a.duo.invite }));
  assert.ok(!send(b, 'accept'));
  assert.ok(!send(a, 'edit', { code: 'secret' }));
  assert.ok(send(a, 'accept'));
  const token = a.duo.token;
  assert.ok(!send(c, 'edit', { token, code: 'secret' }));
  assert.ok(!send(a, 'edit', { code: '🪨'.repeat(2000) }));
  assert.equal(send(a, 'edit', { code: 'secret' }).target.id, b.id);
  const retry = send(a, 'edit', { code: 'latest' });
  assert.equal(retry.target.id, a.id);
  assert.equal(retry.event.sync, true);
  assert.ok(send(a, 'pass', { code: 'secret' }));
  assert.ok(!send(a, 'pass', { code: 'secret', token }));
  assert.ok(!send(a, 'edit', { code: 'secret' }));
  assert.ok(!JSON.stringify([a,b,c]).includes('secret'));
  assert.ok(pairInfo(room, b, seats).driver);
  assert.ok(send(b, 'leave'));
  assert.equal(pairInfo(room, a, seats), null);
});

function storageFixture(t, entries) {
  const stored = new Map(Object.entries(entries));
  const listeners = [];
  const storage = {
    getItem: name => stored.get(name) ?? null,
    setItem: (name, value) => stored.set(name, value),
    removeItem: name => stored.delete(name),
  };
  const original = ['window', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: { addEventListener: (_, fn) => listeners.push(fn) }, configurable: true });
  return { stored, listeners };
}
const v1 = 'engg1001:rover:v1', v2 = 'engg1001:rover:v2';
import {progressKey as v12,previousProgress} from '../src/save-keys.js';
test('re-release imports rollback changes once and keeps current drafts, rewards and paper records', t => {
  const v11 = previousProgress;
  const older = { 'week-1': { code:'prior draft', solved:true }, 'week-2':{code:'prior script'} };
  const { stored } = storageFixture(t, { [v11]:JSON.stringify(older) });
  const first = journal({}, {});
  first.data['week-1'].code = 'new draft';
  first.data['orbit-8']={medals:1,code:'print(14)'};
  first.data['flight-2'] = {transfer:[100,120,7,3]};
  first.save();
  older['week-2'] = { code:'written in rollback', solved:true };
  older['week-3'] = {code:'new work in rollback'};
  stored.set(v11,JSON.stringify(older));
  const again = journal({}, {});
  assert.equal(again.data['week-1'].code,'new draft');
  assert.deepEqual(again.data['orbit-8'],{medals:1,code:'print(14)'});
  assert.deepEqual(again.data['week-2'],older['week-2']);
  assert.equal(again.data['week-3'].code,'new work in rollback');
  assert.deepEqual(again.data['flight-2'].transfer,[100,120,7,3]);
  again.data['week-2'].code = 'edited after upgrade';
  again.save();
  assert.equal(journal({},{}).data['week-2'].code,'edited after upgrade');
  assert.equal(stored.get(v11),JSON.stringify(older));
  assert(!stored.get(v12+':previous').includes('prior draft'));
  stored.set(v11,'off');
  const remember={};
  assert.deepEqual(journal(remember,{}).data,{});
  assert.equal(remember.checked,false);
  assert.equal(stored.get(v12),'off');
  assert(!stored.has(v12+':previous'));
});
test('5.0 data and 6.0 card schedules survive a return to the old tab until explicit opt-out',t=>{
  const base=JSON.stringify({'log-2':{issue1:3},'week-2':{code:'print(4)'}});
  const {stored}=storageFixture(t,{[previousProgress]:base});
  const player=journal({},{});
  player.data['log-2'].card1=[3,9000,1,1];player.save();
  assert.equal(stored.get(previousProgress),base);
  stored.set(previousProgress,JSON.stringify({...JSON.parse(base),'week-4':{solved:true}}));
  const after=journal({},{});
  assert.deepEqual(after.data['log-2'].card1,[3,9000,1,1]);
  assert.equal(after.data['week-4'].solved,true);
  stored.set(previousProgress,'off');
  const opt={};
  assert.deepEqual(journal(opt,{}).data,{});
  assert.equal(opt.checked,false);
});
test('first use during a rollback adds completed weeks without damaging newer work', t => {
  const { stored }=storageFixture(t,{});
  const first=journal({},{});
  first.data['week-1']={solved:true};
  first.save();
  stored.set(previousProgress,'{"week-2":{"solved":true}}');
  assert.deepEqual(journal({},{}).data,{'week-1':{solved:true},'week-2':{solved:true}});
  stored.set(previousProgress,'broken');
  assert(journal({},{}).data['week-2'].solved);
});
test('v4 remains readable across a v12 upgrade and later progress stays isolated',t=>{
  const name='engg1001:rover:v4', raw='{"log-3":{"code":"print(8)","decoded":true}}';
  const {stored}=storageFixture(t,{[name]:raw});
  const reader=journal({},{});
  assert.deepEqual(reader.data, importProgress(JSON.stringify({format:'engg1001-progress-4',work:JSON.parse(raw)})));
  reader.data['workshop-4']={settlement:[1,16,19,3,9,0]};
  reader.data['cadet-3']={evidence:[21123,2,1,0,2,0,2]};
  reader.save();
  assert.equal(stored.get(name),raw);
  stored.set(name,'{}');
  assert.deepEqual(importProgress(exportProgress(journal({},{}).data)),reader.data);
  assert.throws(()=>exportProgress({'cadet-1':{evidence:[1,9,1,0,1,1,1]}}));
  const other=journal({},{});
  reader.data['workshop-4'].settlement[0]++;
  reader.save();
  other.data['week-1']={code:'a = 1'};
  other.save();
  assert.equal(journal({},{}).data['workshop-4'].settlement[0],2);
});
test('v3 drafts survive a Voyage migration, export, downgrade and re-open', t=>{
  const v3='engg1001:rover:v3';
  const raw='{"week-1":{"code":"battery = 4"},"mars-storm-1":{"scenario":63456789}}';
  const {stored}=storageFixture(t,{[v3]:raw});
  const reader=journal({},{});
  assert.deepEqual(reader.data,importProgress(JSON.stringify({format:'engg1001-progress-3',work:JSON.parse(raw)})));
  reader.data['log-1']={route:2,decoded:true,issue4:2,returnMask:16};
  reader.data['bridge-14']={returnMask:8191};
  reader.save();
  assert.equal(stored.get(v3),raw);
  stored.set(v3,'{}');
  assert.deepEqual(importProgress(exportProgress(journal({},{}).data)),reader.data);
  for(const bad of [{route:3},{issue4:1000},{returnMask:8192},{photo:'no'}])assert.throws(()=>exportProgress({'log-1':bad}));
});
test('old releases cannot overwrite the upgraded colony record', t => {
  const old = '{"week-1":{"code":"draft"}}';
  const { stored } = storageFixture(t, { [v2]: old });
  const tab=journal({}, {});
  assert.equal(tab.data['week-1'].code,'draft');
  tab.data['mars-colony-1']={solved:true};
  tab.save();
  assert.equal(stored.get(v2),old);
  stored.set(v2,'{}');
  assert.equal(journal({},{}).data['mars-colony-1'].solved,true);
});
test('a tab paused by a reset cannot overwrite later work on the device', t => {
  const { stored, listeners } = storageFixture(t, { [v2]: '{"week-1":{"code":"draft"}}' });
  const first = journal({}, {}), second = journal({}, {});
  first.clear();
  listeners[1]({ key: v12, newValue: stored.get(v12) });
  first.data['week-3'] = { code: 'new work' };
  first.save();
  second.data['week-1'].code = 'stale edit';
  second.save();
  assert.equal(JSON.parse(stored.get(v12))['week-3'].code, 'new work');
});
test('migration preserves healthy parts of a damaged v1 record and leaves the original intact', t => {
  const raw = JSON.stringify({ paint: 5, gear: [0], 'week-1': null, 'week-2': { code: 'saved', misses: -1 } });
  const { stored } = storageFixture(t, { [v1]: raw });
  assert.equal(journal({}, {}).data['week-2'].code, 'saved');
  assert.deepEqual(JSON.parse(stored.get(v12))['week-2'], { code: 'saved' });
  assert.equal(stored.get(v1), raw);
});
test('typing after a failed load cannot erase unreadable stored progress', t => {
  const { stored } = storageFixture(t, { [v1]: '{}', [v2]: 'bad json' });
  const remember = {};
  const tab = journal(remember, {});
  tab.data['week-1'] = { code: 'local only' };
  tab.save();
  remember.checked = true;
  remember.onchange();
  assert.equal(remember.checked, false);
  assert.equal(stored.has(v12), false);
  assert.equal(stored.get(v1), '{}');
  assert.equal(stored.get(v2), 'bad json');
  tab.restore({ 'week-3': { code: 'recovered' } });
  assert.equal(remember.checked, true);
  assert.equal(journal({}, {}).data['week-3'].code, 'recovered');
});
test('large disaster seeds survive saving, reload and strict portable backups', t => {
  const { stored } = storageFixture(t, {});
  const tab = journal({}, {});
  tab.data['week-1'] = { solved: true };
  tab.data['mars-storm-7'] = { scenario: 73456789, code: 'def save(): pass' };
  tab.data['mars-storm-8'] = { scenario: 100000000 };
  tab.save();
  const reopened = journal({}, {});
  assert.deepEqual(importProgress(exportProgress(reopened.data)), tab.data);
  const damaged = JSON.parse(stored.get(v12));
  damaged['mars-storm-7'].scenario = 100000001;
  damaged['week-1'].misses = -1;
  assert.throws(() => exportProgress(damaged));
  stored.set(v12, JSON.stringify(damaged));
  const restored = journal({}, {});
  assert.deepEqual(restored.data['week-1'], { solved: true });
  assert.deepEqual(restored.data['mars-storm-7'], { code: 'def save(): pass' });
});

test('An explicit clear of a populated rollback record sticks. First use of an empty version does not erase work', t => {
  const v11 = previousProgress;
  const { stored } = storageFixture(t, {});
  const newer = journal({}, {});
  newer.data['arena-1'] = { code: 'unsent paper' };
  newer.save();
  stored.set(v11, '{}');
  assert.equal(journal({}, {}).data['arena-1'].code, 'unsent paper');
  stored.set(v11, JSON.stringify({ 'week-3': { solved: true } }));
  assert.equal(journal({}, {}).data['week-3'].solved, true);
  stored.set(v11, '{}');
  assert.deepEqual(journal({}, {}).data, {});
  assert.equal(stored.get(v12), '{}');
  const again = journal({}, {});
  again.data['week-6'] = { code: 'after clear' };
  again.save();
  assert.deepEqual(journal({}, {}).data, { 'week-6': { code: 'after clear' } });
});
test('12.0 → 13.0 → 12.0 → 13.0 preserves both notebooks and later work',t=>{
  const k='engg1001:rover:v22';
  const original={'week-3':{code:'x = 4'}};
  const snapshot=JSON.stringify(original);
  const {stored}=storageFixture(t,{[k]:snapshot});
  const player=journal({},{});
  player.data['lens-9']={route:[1000,7,1,3,5,6,7,8,9], faults:2, paper:[11,3,1,1,1,1],reviews:[[42,20111,0,[[1,0]]]],grid:[1,7,2,1]};
  player.data['studio-7']={cell2:'print(89)',medals:6};
  player.data['cadet-9']={ink0:'work',inkPass:5};
  player.save();
  assert.equal(stored.get(k),snapshot);
  const edited=JSON.stringify({...original,'week-4':{code:'x = 9',solved:true}});
  stored.set(k,edited);
  const back=journal({},{});
  assert.equal(back.data['week-4'].solved,true);
  assert.deepEqual(back.data['lens-9'],player.data['lens-9']);
  assert.deepEqual(back.data['studio-7'],player.data['studio-7']);
  assert.deepEqual(back.data['cadet-9'],player.data['cadet-9']);
  assert.equal(stored.get(k),edited);
  stored.set(k,'{}');
  assert.deepEqual(journal({},{}).data,{});
});

test('15 → 16 → 15 → 16 preserves returning edits and never revives cleared or opted-out work',t=>{
  const old='engg1001:rover:v23';
  const key='engg1001:rover:v24';
  const orig=JSON.stringify({'week-3':{code:'print(9)'}});
  const {stored}=storageFixture(t,{[old]:orig});
  const current=journal({},{});
  assert.equal(current.data['week-3'].code,'print(9)');
  current.data['lens-3']={follow:[[21000,1,-21007,21028]]};
  current.save();
  assert.equal(stored.get(old),orig);
  const changed=JSON.stringify({'week-3':{code:'print(1)'}});
  stored.set(old,changed);
  const back=journal({},{});
  assert.equal(back.data['week-3'].code,'print(1)');
  assert.deepEqual(back.data['lens-3'],current.data['lens-3']);
  assert.equal(stored.get(old),changed);
  assert.ok(stored.has(key));
  stored.set(old,'{}');
  assert.deepEqual(journal({},{}).data,{});
  stored.set(old,'off');
  const remember={};
  assert.deepEqual(journal(remember,{}).data,{});
  assert.equal(remember.checked,false);
});
