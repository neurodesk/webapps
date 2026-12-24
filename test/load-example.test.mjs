import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { downloadedBytes } from '../test-utils/load-example.mjs';

// Runs `body` as a Playwright test. `load(ms)` selects an example that takes `ms` to load.
async function runSpec(t, body) {
  await mkdir(join(repoRoot, 'test-results'), { recursive: true });
  const dir = await mkdtemp(join(repoRoot, 'test-results/load-example-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Playwright empties its output folder, which would otherwise be the one that holds `dir`.
  await writeFile(join(dir, 'playwright.config.mjs'), "export default { testDir: '.', outputDir: 'output', reporter: 'line' };\n");
  await writeFile(join(dir, 'load.spec.mjs'), `
    import { test } from '@playwright/test';
    import { selectExample } from '../../test-utils/load-example.mjs';
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const load = (ms, options) => {
      let selectedAt;
      return selectExample({
        evaluate: async () => ({ state: Date.now() - selectedAt < ms ? 'loading' : 'ready', message: 'Loading Brain MRI…' }),
        locator: () => ({ selectOption: async () => { selectedAt = Date.now(); } }),
      }, 'brain', options);
    };
    test('spec', async () => { ${body} });
  `);
  return new Promise((resolve) => {
    execFile(process.execPath, [join(repoRoot, 'node_modules/@playwright/test/cli.js'), 'test'], { cwd: dir },
      (error, stdout, stderr) => resolve({ passed: !error, output: stdout + stderr }));
  });
}

test('loading an example does not use up the time limit of the test', async (t) => {
  const [slowLoad, slowTest, stuckLoad] = await Promise.all([
    runSpec(t, 'test.setTimeout(1_000); await load(1_500); await sleep(100);'),
    runSpec(t, 'test.setTimeout(1_000); await load(300); await sleep(3_000);'),
    runSpec(t, 'test.setTimeout(1_000); await load(60_000, { timeoutMs: 1_500 });'),
  ]);

  assert.equal(slowLoad.passed, true, slowLoad.output);
  assert.equal(slowTest.passed, false, slowTest.output);
  assert.match(slowTest.output, /Test timeout of 1\d{3}ms exceeded/);
  assert.equal(stuckLoad.passed, false, stuckLoad.output);
  assert.match(stuckLoad.output, /Timed out waiting for example brain to load \(state: loading/);
});

test('only a complete download of the file gives its bytes', async () => {
  const url = 'https://host.test/example.nii';
  const request = (address, redirectedFrom = null) => ({ url: () => address, redirectedFrom: () => redirectedFrom });
  const response = (body, { from = request(url), ok = true, failure = null } = {}) => ({
    request: () => from,
    ok: () => ok,
    finished: async () => failure,
    body: async () => body,
  });
  const responses = [
    response('another file', { from: request('https://host.test/other.nii') }),
    response('unavailable', { ok: false }),
    response('broken off', { failure: new Error('net::ERR_CONTENT_LENGTH_MISMATCH') }),
    response('complete', { from: request('https://cdn.test/1234', request(url)) }),
  ];
  const page = {
    waitForResponse: async (accepts) => {
      for (const candidate of responses) if (await accepts(candidate)) return candidate;
      throw new Error('No response was accepted');
    },
  };

  assert.equal(await downloadedBytes(page, url), 'complete');
});

test('a download that fails before its bytes are read raises no error of its own', async () => {
  const bytes = downloadedBytes({ waitForResponse: async () => { throw new Error('Test ended.'); } }, 'https://host.test/example.nii');
  await setImmediate();
  await assert.rejects(bytes, /Test ended\./);
});
