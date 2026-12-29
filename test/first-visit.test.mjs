import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstVisit } from '../test-utils/first-visit.mjs';

const URL = 'http://127.0.0.1/dicomview/';
const timedOut = () => Object.assign(new Error('page.goto: Timeout 10000ms exceeded.'), { name: 'TimeoutError' });

// A tab whose loads end as listed: 'commit' shows the page, an error leaves the tab at `stuckAt`.
function tab(engine, loads, stuckAt = 'about:blank') {
  let shown = 'about:blank';
  const calls = [];
  return {
    calls,
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => engine }) }) }),
    url: () => shown,
    async goto(url, options) {
      calls.push(options?.waitUntil ?? 'load');
      const outcome = loads.shift();
      shown = outcome === 'commit' ? url : stuckAt;
      if (outcome !== 'commit') throw outcome;
    },
    async waitForLoadState(state) { calls.push(`then ${state}`); },
  };
}

test('a WebKit tab left blank by a cancelled first load is loaded once more', async (context) => {
  context.mock.method(console, 'warn', () => {});
  const page = tab('webkit', [timedOut(), 'commit']);
  await firstVisit(page, URL);
  assert.equal(page.url(), URL);
  assert.deepEqual(page.calls, ['commit', 'commit', 'then load']);
  assert.match(console.warn.mock.calls[0].arguments[0], /WebKit bug 325840/);
});

for (const [name, page, message] of [
  ['a WebKit tab that stays blank twice', tab('webkit', [timedOut(), timedOut()]), /Timeout/],
  ['a WebKit tab that reached the page', tab('webkit', [timedOut(), 'commit'], URL), /Timeout/],
  ['a WebKit tab whose server refused', tab('webkit', [new Error('Could not connect'), 'commit']), /Could not connect/],
  ['a hang in another engine', tab('firefox', [timedOut(), 'commit']), /Timeout/],
]) {
  test(`${name} still fails`, async (context) => {
    context.mock.method(console, 'warn', () => {});
    await assert.rejects(firstVisit(page, URL), message);
    assert.equal(page.calls.length, name.endsWith('twice') ? 2 : 1);
  });
}
