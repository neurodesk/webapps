import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstVisit } from '../test-utils/first-visit.mjs';

const URL = 'http://127.0.0.1/dicomview/';
const timedOut = () => Object.assign(new Error('page.goto: Timeout 10000ms exceeded.'), { name: 'TimeoutError' });

// A tab whose loads end as listed: 'commit' shows the page, an error leaves the tab at `stuckAt`.
function tab(engine, loads, { shown = 'about:blank', stuckAt = shown, loadError } = {}) {
  const calls = [];
  return {
    calls,
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => engine }) }) }),
    url: () => shown,
    async goto(url, { waitUntil = 'load', timeout = 'default' } = {}) {
      calls.push(`${waitUntil}, ${timeout}`);
      const outcome = loads.shift();
      shown = outcome === 'commit' ? url : stuckAt;
      if (outcome !== 'commit') throw outcome;
    },
    async waitForLoadState(state) {
      calls.push(`then ${state}`);
      if (loadError) throw loadError;
    },
  };
}

test('a WebKit tab left blank by a cancelled first load is loaded once more', async (context) => {
  context.mock.method(console, 'warn', () => {});
  const page = tab('webkit', [timedOut(), 'commit']);
  await firstVisit(page, URL);
  assert.equal(page.url(), URL);
  assert.deepEqual(page.calls, ['commit, 10000', 'commit, default', 'then load']);
  assert.match(console.warn.mock.calls[0].arguments[0], /WebKit bug 325840/);
});

for (const [name, page, message, calls] of [
  ['a WebKit tab that stays blank twice', tab('webkit', [timedOut(), timedOut()]), /Timeout/, ['commit, 10000', 'commit, default']],
  ['a WebKit tab that reached the page', tab('webkit', [timedOut(), 'commit'], { stuckAt: URL }), /Timeout/, ['commit, 10000']],
  ['a WebKit tab whose server refused', tab('webkit', [new Error('Could not connect'), 'commit']), /Could not connect/, ['commit, 10000']],
  ['a WebKit page that never finishes loading', tab('webkit', ['commit'], { loadError: timedOut() }), /Timeout/, ['commit, 10000', 'then load']],
  ['a hang in a WebKit tab that already shows a page', tab('webkit', [timedOut(), 'commit'], { shown: URL }), /Timeout/, ['load, default']],
  ['a hang in another engine', tab('firefox', [timedOut(), 'commit']), /Timeout/, ['load, default']],
]) {
  test(`${name} still fails`, async (context) => {
    context.mock.method(console, 'warn', () => {});
    await assert.rejects(firstVisit(page, URL), message);
    assert.deepEqual(page.calls, calls);
  });
}
