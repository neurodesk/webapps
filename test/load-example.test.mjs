import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';

// Runs `body` as a Playwright test. `load(ms)` selects an example that takes `ms` to load.
async function runSpec(t, body) {
  await mkdir(join(repoRoot, 'test-results'), { recursive: true });
  const dir = await mkdtemp(join(repoRoot, 'test-results/load-example-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Playwright empties its output folder, which would otherwise be the one that holds `dir`.
  await writeFile(join(dir, 'playwright.config.mjs'), "export default { testDir: '.', outputDir: 'output', reporter: 'line' };\n");
  await writeFile(join(dir, 'load.spec.mjs'), `
    import { test } from '@playwright/test';
    import { downloadedBytes, selectExample } from '../../test-utils/load-example.mjs';
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const load = (ms, options) => {
      let selectedAt;
      return selectExample({
        evaluate: async () => ({ state: Date.now() - selectedAt < ms ? 'loading' : 'ready', message: 'Loading Brain MRI…' }),
        locator: () => ({ selectOption: async () => { selectedAt = Date.now(); } }),
      }, 'brain', options);
    };
    test('spec', async ({ page }) => { ${body} });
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

test('the bytes of a download that broke off and was retried are the complete ones', async (t) => {
  let requests = 0;
  const server = createServer((request, response) => {
    if (request.url !== '/example.nii') return response.end('page');
    requests += 1;
    response.writeHead(200, { 'content-length': 8 });
    if (requests > 1) return response.end('complete');
    response.write('comp');
    setTimeout(() => response.destroy(), 200);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { passed, output } = await runSpec(t, `
    await page.goto('http://127.0.0.1:${server.address().port}/');
    const downloaded = downloadedBytes(page, page.url() + 'example.nii');
    const fetched = () => page.evaluate(() => fetch('/example.nii').then((response) => response.text(), String).catch(String));
    console.log('first:', await fetched());
    console.log('second:', await fetched());
    console.log('bytes:', String(await downloaded));
  `);

  assert.equal(passed, true, output);
  assert.match(output, /first: TypeError/);
  assert.match(output, /bytes: complete/);
});
