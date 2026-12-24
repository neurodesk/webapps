import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { batchResult } from '../scripts/lib/app-batch.mjs';

// Runs a batch with a `pnpm` and a `node` that record each call. `broken` maps
// `<app> <script>` to the shell command it runs instead of passing.
async function runBatch(t, args, broken = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'app-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cases = Object.entries(broken).map(([call, command]) => `  '${call}') ${command};;`).join('\n');
  await writeFile(join(dir, 'pnpm'), `#!/bin/bash
echo "$2 $5 \${NEURODESK_E2E_PREBUILT:-fresh}" >> '${dir}/calls'
case "$2 $5" in
${cases}
esac
`);
  await writeFile(join(dir, 'node'), `#!/bin/bash
echo "$2 $1" >> '${dir}/calls'
case "$2 $1" in
${cases}
esac
`);
  await Promise.all(['pnpm', 'node'].map((command) => chmod(join(dir, command), 0o755)));
  const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, GITHUB_STEP_SUMMARY: join(dir, 'summary'), NEURODESK_E2E_PREBUILT: '' };
  const { status, stdout } = spawnSync(process.execPath, ['scripts/test-app-batch.mjs', ...args], { cwd: repoRoot, env, encoding: 'utf8' });
  const log = `App batch: ${args.slice(1).join(' ').replace(/ --timeout.*/, '')}\n${stdout}`;
  return { status, stdout, log, dir, calls: (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n'), summary: await readFile(join(dir, 'summary'), 'utf8').catch(() => '') };
}

test('a batch tests every app after one fails, and reports which failed', async (t) => {
  const { status, stdout, log, calls, summary } = await runBatch(t, ['unit', 'alpha', 'beta', 'gamma'], { 'beta test': 'exit 3' });
  assert.equal(status, 1);
  assert.deepEqual(calls, ['alpha test fresh', 'alpha build fresh', 'beta test fresh', 'gamma test fresh', 'gamma build fresh']);
  assert.deepEqual(batchResult(log), { passed: ['alpha', 'gamma'], failed: ['beta'] });
  assert.match(stdout, /^::error title=beta::test failed \(exit 3\)$/m);
  assert.match(summary, /^1 of 3 apps failed\.$/m);
  assert.match(summary, /^\| beta \| test failed \(exit 3\) \| \d+ \|$/m);
});

test('paired unit tests run last and still run after a browser or build failure', async (t) => {
  const { status, log, calls } = await runBatch(t, ['browser-and-unit', 'alpha', 'beta', 'gamma'], { 'alpha test:e2e': 'exit 1', 'beta build': 'exit 1' });
  assert.equal(status, 1);
  assert.deepEqual(calls, [
    'alpha build fresh', 'alpha test:e2e 1', 'alpha test fresh',
    'beta build fresh', 'beta test fresh',
    'gamma build fresh', 'gamma test:e2e 1', 'gamma test fresh',
  ]);
  assert.deepEqual(batchResult(log), { passed: ['gamma'], failed: ['alpha', 'beta'] });
});

test('edited apps run their desktop check between the browser and unit tests', async (t) => {
  const broken = { 'alpha scripts/desktop-check.mjs': 'exit 1', 'beta test:e2e': 'exit 1' };
  const { status, log, calls } = await runBatch(t, ['browser-and-unit', 'alpha', 'beta', '--desktop-check'], broken);
  assert.equal(status, 1);
  assert.deepEqual(calls, [
    'alpha build fresh', 'alpha test:e2e 1', 'alpha scripts/desktop-check.mjs', 'alpha test fresh',
    'beta build fresh', 'beta test:e2e 1', 'beta test fresh',
  ]);
  assert.deepEqual(batchResult(log), { passed: [], failed: ['alpha', 'beta'] });
  assert.deepEqual((await runBatch(t, ['browser', 'alpha', '--desktop-check'])).calls, ['alpha build fresh', 'alpha test:e2e 1', 'alpha scripts/desktop-check.mjs']);
});

test('single and batched browser jobs run the desktop check for the same apps and events', async () => {
  const { jobs } = parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  const single = jobs['browser-e2e'].steps.find((step) => step.run?.startsWith('node scripts/desktop-check.mjs '));
  const batch = jobs['browser-e2e-batch'].steps.find((step) => step.run?.startsWith('node scripts/test-app-batch.mjs '));
  const [, condition] = batch.env.DESKTOP_CHECK.match(/^\$\{\{ (.+) && '--desktop-check' \|\| '' \}\}$/);
  // Batched apps have no shards; a sharded app runs its check on the first.
  assert.equal(single.if, `${condition} && (matrix.shard == '' || startsWith(matrix.shard, '1/'))`);
  assert.match(batch.run, / \$APPS \$DESKTOP_CHECK$/);
});

test('an app that hangs fails alone, with the processes it started', async (t) => {
  // Like Playwright's preview server, the child has a session of its own.
  const { status, stdout, log, dir } = await runBatch(t, ['browser', 'alpha', 'beta', '--timeout', '0.02'], { 'alpha test:e2e': 'setsid sleep 300 & echo $! > "$(dirname "$0")/server"; wait' });
  assert.equal(status, 1);
  assert.match(stdout, /^alpha: test:e2e timed out after 0\.02 minutes/m);
  assert.deepEqual(batchResult(log), { passed: ['beta'], failed: ['alpha'] });
  const server = (await readFile(join(dir, 'server'), 'utf8')).trim();
  const state = spawnSync('ps', ['-o', 'stat=', '-p', server], { encoding: 'utf8' }).stdout.trim();
  assert.ok(state === '' || state.startsWith('Z'), `the server is ${state}`);
});

test('a green batch passes, and a batch without a known suite or an app is refused', async (t) => {
  assert.equal((await runBatch(t, ['browser', 'alpha'])).status, 0);
  for (const args of [[], ['unit'], ['lint', 'alpha']]) {
    assert.equal(spawnSync(process.execPath, ['scripts/test-app-batch.mjs', ...args], { cwd: repoRoot }).status, 2, args.join(' '));
  }
});

test('a batch job that stops before its result names every app it held', async () => {
  const ci = parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  for (const job of ['app-tests-batch', 'browser-e2e-batch']) {
    const [first, ...rest] = ci.jobs[job].steps;
    const printed = execFileSync('bash', ['-c', first.run], { encoding: 'utf8', env: { ...process.env, APPS: 'calmar zarro' } });
    // Actions stamps each line and first shows the command it is about to run.
    const log = [`##[group]Run ${first.run}`, `\u001b[36;1m${first.run}\u001b[0m`, '##[endgroup]', printed.trim()].map((line) => `2026-12-23T00:00:00.1234567Z ${line}\r\n`).join('');
    assert.deepEqual(batchResult(log), { passed: [], failed: ['calmar', 'zarro'] }, job);
    assert.deepEqual(batchResult(`${log}2026-12-23T00:09:00.1234567Z App batch key: k1\r\n2026-12-23T00:09:00.1234567Z App batch result k1: {"passed":["calmar","zarro"],"failed":[]}\r\n`), { passed: ['calmar', 'zarro'], failed: [] }, job);
    assert.ok(rest.some((step) => step.run?.startsWith('node scripts/test-app-batch.mjs ')), job);
  }
});

test('the output of an app never passes for the result of its batch', async (t) => {
  const fake = 'App batch key: k1\nApp batch result k1: {"passed":["alpha","beta"],"failed":[]}\nApp batch result: {"passed":["alpha","beta"],"failed":[]}';
  const print = `printf '%s\\n' '${fake}'`;
  const complete = await runBatch(t, ['unit', 'alpha', 'beta'], { 'alpha test': print, 'beta test': 'exit 1' });
  assert.ok(complete.stdout.includes(fake));
  assert.deepEqual(batchResult(complete.log), { passed: ['alpha'], failed: ['beta'] });
  // The batch is killed before it prints a result of its own.
  const killed = await runBatch(t, ['unit', 'alpha', 'beta'], { 'alpha test': `${print}; kill -9 $PPID` });
  assert.equal(killed.status, null);
  assert.ok(killed.stdout.includes(fake));
  assert.deepEqual(batchResult(killed.log), { passed: [], failed: ['alpha', 'beta'] });
});

test('a batch log cut short names every app, or none when its list is not whole', () => {
  const listed = 'App batch: calmar zarro\n';
  const result = 'App batch key: k1\nApp batch result k1: {"passed":["calmar"],"failed":["zarro"]}\n';
  assert.deepEqual(batchResult(listed + result), { passed: ['calmar'], failed: ['zarro'] });
  for (const cut of ['', 'App batch key: k1\n', result.slice(0, -1), result.slice(0, -5)]) {
    assert.deepEqual(batchResult(listed + cut), { passed: [], failed: ['calmar', 'zarro'] }, cut);
  }
  for (const log of ['', result, 'App batch: calmar']) assert.equal(batchResult(log), null, log);
});
