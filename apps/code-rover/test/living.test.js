import test from 'node:test';
import assert from 'node:assert/strict';
import { newRoom, newSeat } from '../live/engine.js';
import { campaignAction, campaignReport, campaignTerm } from '../live/campaign.js';
import { screenCampaign } from '../src/campaign.js';
import { readTerm } from '../src/semester.js';
import { exportProgress, importProgress, merge, withRecall } from '../src/journal.js';
import { schedule, playlist } from '../src/field-test.js';
import { priorities, prescription, comparison } from '../src/room-insights.js';
import { gate, trainingLimits, replayOf } from '../src/telemetry.js';
import { reel } from '../src/theatre.js';
import { captured } from '../src/lesson-bank.js';
import { annotated } from '../src/clinic.js';
import { worldRoute, minutes } from '../src/autopilot.js';
import { fleetLevel } from '../src/hangar.js';
import { suspend } from '../live/expedition.js';

function room() {
  const r = newRoom('host', 1800000000000),
    seats = [newSeat(1), newSeat(2)],
    online = new Set([1, 2]);
  const send = (index, payload) =>
    campaignAction(
      r,
      index ? seats[index - 1] : null,
      { phase: 'lobby', round: 0, stage: r.campaign?.stage, step: r.segment?.id || 0, ...payload },
      seats,
      online,
      () => 49,
    );
  return {
    r,
    send,
    launch: (kind, extra) => send(0, { type: 'campaign', earlier: 0, week: 8, kind, ...extra }),
    view: () => screenCampaign(campaignReport(r, seats, online).public),
  };
}

test('A numeric telemetry reading is required for every new lap. No code or key goes to the projector', () => {
  const arena = room();
  assert(arena.launch('grandTour', { telemetry: 1 }));
  for (let i = 0; i < 3; i++) {
    const view = arena.view(),
      q = gate(8, view.prompt.limits);
    assert.equal(view.telemetry, 1);
    assert.doesNotMatch(JSON.stringify(view), /reading|solution|answer|seed/);
    const msg = { type: 'contribute', values: [1, ...trainingLimits(8)] };
    assert(!arena.send(1, msg));
    assert(!arena.send(1, { ...msg, reading: q.answer + 1 }));
    assert(arena.send(1, { ...msg, reading: q.answer }));
    assert(!arena.send(1, { ...msg, reading: q.answer }));
    assert(arena.send(0, { type: 'sealCampaign' }));
  }
});
test('Only four positions are carried forward with the semester, and a drill holds the class clock', () => {
  const a = room(),
    sites = [0, 13, 18, 34];
  assert(!a.launch('commons', { sites: [0, 1, 2, 35] }));
  assert(a.launch('commons', { sites }));
  assert.equal(a.view().weather, 0);
  assert(a.send(1, { type: 'contribute', values: [1, 2, 3, 2, 2, 0, 3, 0, 0, 5, 2, 0] }));
  assert.deepEqual(a.view().sites, [23, 13, 18, 34]);
  const record = { units: Array(14).fill(0), lessons: [], sites: campaignTerm(a.r).sites };
  const data = { schema: 1, goal: 5, records: { 1800000000000: record }, plans: {} };
  for (let w = 1; w <= 14; w++) {
    const steps = worldRoute(w),
      time = steps.reduce((s, k) => s + minutes(k), 0);
    assert(time >= 45 && time <= 49);
    data.plans[w] = { steps, discipline: 0, when: '' };
  }
  assert.deepEqual(readTerm(JSON.stringify(data)), data);
  record.sites = [3, 5, 6, 7, 8];
  assert.throws(() => readTerm(JSON.stringify(data)));
  for (const stage of [1, 2]) {
    assert(a.send(0, { type: 'sealCampaign' }));
    assert(stage === 1 ? [1, 3].includes(a.view().weather) : a.view().weather === 2);
  }
  a.r.deadline = 100;
  assert(suspend(a.r, 'drill', 1, 8));
  assert.equal(a.r.deadline, 0);
  assert(suspend(a.r, 'resume', 20, 8));
  assert.equal(a.r.deadline, 119);
});
test('Cleanly migrate v13, re-evaluate the best lap, and preserve a delayed response', () => {
  const data = importProgress(
    '{"format":"engg1001-progress-13","work":{"circuit-8":{"labCode":"day zero","best":999}}}',
  );
  const code = 'speed = 4',
    record = [1, 1, ...trainingLimits(8)];
  data['lap-8'] = { record, code, solved: true };
  data['lap-1'] = { rig: [0, 1, 0] };
  assert.equal(fleetLevel(data).level, 1);
  const signal = schedule(data, 8, 2000);
  assert(!playlist(data, 8, 2006).some((x) => x.type === 'delay'));
  assert.equal(playlist(data, 8, 2007)[0].type, 'delay');
  signal[2] = 2007;
  signal[3] = 2;
  merge(data, {
    'lap-8': { record: [1, 2, ...Array(10).fill(6)] },
    'flight-8': { application: [2002, 3, 0, 0] },
  });
  assert.equal(data['flight-8'].application[3], 2);
  const earlier = { 'flight-8': { application: [1999, 2, 2006, 1] } };
  const latest = structuredClone(data);
  merge(data, earlier);
  merge(data, latest);
  assert.deepEqual(data['flight-8'], earlier['flight-8']);
  assert.deepEqual(withRecall(latest, earlier)['flight-8'], earlier['flight-8']);
  assert.equal(data['circuit-8'].labCode, 'day zero');
  assert.equal(data['lap-8'].code, code);
  assert(replayOf(8, data['lap-8'].record).score >= replayOf(8, record).score);
  assert.deepEqual(importProgress(exportProgress(data)), data);
  assert.throws(() => exportProgress({ 'lap-8': { record: [1, 0, 1] } }));
  assert.throws(() => exportProgress({ 'lap-1': { rig: [4, 0, 1] } }));
});

test('Lecturer can release a single spot. Neither a student nor a stale press can advance it', () => {
  const a = room();
  assert(a.launch('demo'));
  const code = 'x=6\nprint(x)';
  const event = { names: [], local: [], event: 'line', line: 1, output: '' };
  const frames = reel({
    events: [
      event,
      { ...event, names: [['x', '6']], line: 2 },
      { ...event, event: 'return', output: 'HIDDEN' },
    ],
  });
  assert.equal(frames.length, 3);
  const payload = { type: 'publishDemo', code, version: 0, spot: frames[0] };
  assert(!a.send(1, payload));
  assert(a.send(0, payload));
  assert(!a.send(0, payload));
  assert(!JSON.stringify(a.view()).includes('HIDDEN'));
  assert(!a.send(0, { ...payload, version: 1, spot: 'x'.repeat(601) }));
  assert(a.send(0, { ...payload, version: 1, spot: frames.at(-1) }));
  assert.equal(captured({ host: true, campaign: a.view() }).at(-1)[1].kind, 'checkpoint');
  assert.equal(captured({ host: false, campaign: a.view() }).length, 0);
  const previous = captured({ host: true, campaign: a.view() }, code);
  assert.deepEqual(
    previous.map(([, f]) => f.kind),
    ['note', 'checkpoint'],
  );
  assert.match(annotated(code, 2), /▶ 2 {2}print/);
});
test('A revision sheet contains no private figures, keys, labels or suppressed groups', () => {
  const rows = [
    { n: 2, hits: 0, week: 1 },
    { n: 3, hits: 1, week: 7, label: 'PRIVATE', advice: 'SPECIAL' },
    { n: 10, hits: 7, week: 12 },
  ];
  assert.equal(priorities(rows).length, 1);
  const student = prescription(rows),
    staff = prescription(rows, true);
  assert.match(student, /W7 /);
  assert.doesNotMatch(student, /PRIVATE|SPECIAL|Output ·|W12 |W1 /);
  assert.match(staff, /SPECIAL/);
  assert(!comparison(2, 1, 10, 9).includes('%'));
  assert.match(comparison(10, 2, 10, 9), /70.0 percentage points/);
});
