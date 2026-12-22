import test from 'node:test';
import assert from 'node:assert/strict';
import { gamePlan, lecturePlan } from '../src/lecture-run.js';
import { presenterLink, slideActions } from '../src/presenter.js';

const slide = (week, part, visual = {}) => ({
  host: true, phase: 'lobby', segment: { week, part, id: 11, ...visual },
});

test('All weekly lectures can run from one screen without reopening a check', () => {
  for (let w = 1; w <= 14; w++) {
    const plan = lecturePlan(w);
    for (const board of [0, 1]) {
      const first = board ? -1 : 0;
      const part = board ? 'explain' : 'brief';
      for (let frame = first; frame <= 4; frame++) {
        const s = slide(w, part, { board, frame });
        const a = slideActions(s, plan, board ? 4 : 1, false);
        assert.equal(a.back, frame > first);
        assert.equal(a.next, frame < 4 ? 'frame' : 'step');
        const waiting = slideActions(s, plan, 1, true);
        assert.equal(waiting.back, false);
        assert.equal(waiting.next, 'wait');
      }
    }
    const check = slideActions(slide(w, 'check'), plan, 2);
    assert.equal(check.next, 'check');
    assert.equal(check.back, false);
    const demo = { host: true, phase: 'results', campaign: { id: 13, week: w, kind: 'demo', version: 1 } };
    assert.equal(slideActions(demo, plan, 3).next, 'demo');
    demo.campaign.closed = true;
    assert.equal(slideActions(demo, plan, 3).next, 'step');
    assert.equal(slideActions(slide(w, 'exit'), plan, 5).next, 'check');
    assert.equal(slideActions(slide(w, 'exit', { results: {} }), plan, 5).next, 'last');
    assert.equal(slideActions(slide(w, 'check', { results: {} }), plan, 2).next, 'step');
  }
});

test('A presenter cannot publish arbitrary commands, enter guarded activities or skip a pause', () => {
  const s = slide(8, 'explain', { board: 1, frame: 4 });
  const plan = gamePlan(8);
  for (const patch of [{ host: false }, { hold: {} }, { phase: 'vote' }, { phase: 'code' },
    { voyage: {} }, { colony: {} }, { campaign: { kind: 'gallery' } }, { segment: { part: 'opinion' } }]) {
    assert.equal(slideActions({ ...s, ...patch }, plan, 4), null);
  }
  for (const next of ['fork', 'vote', 'opinion', 'floodWatch', 'compare', 'duelLive']) {
    const a = slideActions(s, { week: 8, steps: ['explain', next] }, 1);
    assert.equal(a.next, 'desk');
    assert.equal(a.back, true);
  }
  assert.equal(slideActions(s, plan, 4).next, 'desk');
  assert.equal(slideActions(s, lecturePlan(7), 4).next, 'desk');
  assert.equal(slideActions(s, lecturePlan(8), 2).next, 'desk');
  assert.equal(slideActions(slide(8, 'check'), null, 0).next, 'desk');
});

test('Display clicker rejects stale, duplicate, mistimed and out-of-scope messages', () => {
  let current, last;
  const presses = [];
  const channel = { postMessage(data) { last = data; }, close() {} };
  const link = presenterLink(() => current, () => channel);
  const press = data => channel.onmessage({ data });
  const plan = lecturePlan(1);
  const view = frame => slideActions(slide(1, 'brief', { board: 0, frame }), plan, 1);
  const doc = globalThis.document;
  globalThis.document = { getElementById: id => ({ closest: () => null, click: () => presses.push(id) }) };
  try {
    current = view(0);
    link.refresh();
    const packet = { ticket: last.ticket, direction: 1, time: Date.now() };
    for (const data of [null, {}, 'next', { ...packet, ticket: 'old' }, { ...packet, direction: '1' },
      { ...packet, direction: 0 }, { ...packet, time: 0 }, { ...packet, time: NaN }]) press(data);
    assert.deepEqual(presses, []);
    assert.notEqual(packet.ticket, last.ticket);
    packet.ticket = last.ticket;
    press(packet);
    press(packet);
    link.refresh();
    press(packet);
    assert.deepEqual(presses, ['classFigureNext']);
    current = view(1);
    link.refresh();
    const back = { ...packet, ticket: last.ticket, direction: -1 };
    current = null;
    press(back);
    link.refresh();
    assert.equal(last, null);
    current = view(1);
    link.refresh();
    press(back);
    assert.deepEqual(presses, ['classFigureNext']);
    press({ ...back, ticket: last.ticket });
    assert.deepEqual(presses, ['classFigureNext', 'classFigureBack']);
    link.close();
    assert.equal(last, null);
    assert.equal(channel.onmessage, null);
  } finally {
    if (doc) globalThis.document = doc;
    else delete globalThis.document;
  }
});
