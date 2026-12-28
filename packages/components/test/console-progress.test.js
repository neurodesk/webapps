import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { ConsoleOutput } from '../src/ui/ConsoleOutput.js';

test('repeated progress messages log once, while changes, levels and new runs remain visible', () => {
  const entries = [];
  const log = new ConsoleOutput({ mirror: (text, level) => entries.push([text, level]) });
  for (let i = 0; i < 100; i += 1) log.log('Loading model…');
  assert.equal(entries.length, 1);
  log.log('Loading model…', 'error');
  log.log('Reconstructing…');
  log.log('Loading model…');
  assert.equal(entries.length, 4);
  log.clear();
  log.log('Loading model…');
  assert.equal(entries.length, 5);
});

test('bursts of log lines coalesce scroll layout reads to one animation frame and format timestamps', (t) => {
  const { window } = new JSDOM('<div id="out"></div>');
  t.after(() => window.close());
  const frames = [];
  window.requestAnimationFrame = callback => {
    frames.push(callback);
    return frames.length;
  };
  const element = window.document.getElementById('out');
  let scrollHeightReads = 0;
  Object.defineProperty(element, 'scrollHeight', {
    get() {
      scrollHeightReads += 1;
      return 420;
    },
  });
  const log = new ConsoleOutput({ element, mirrorToConsole: false });
  for (let i = 0; i < 50; i += 1) log.log(`line ${i}`);
  assert.equal(scrollHeightReads, 0, 'burst logging does not force synchronous layout per line');
  assert.equal(frames.length, 1, 'scroll update is coalesced to one frame');
  frames.shift()();
  assert.equal(scrollHeightReads, 1);
  assert.equal(element.scrollTop, 420);
  const timeText = element.querySelector('.nd-console-time').textContent;
  assert.match(timeText, /^\[\d{2}:\d{2}:\d{2}\]$/);
});
