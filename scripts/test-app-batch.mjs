#!/usr/bin/env node
// Tests several apps on one runner, one after another, so they share its
// checkout and install. Every app runs whatever happened to the ones before
// it, and the command fails when any of them failed.
//
//   node scripts/test-app-batch.mjs <unit|browser|browser-and-unit> <app>... [--desktop-check] [--timeout <minutes>]
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { BATCH_SUITES, keyLine, resultLine } from './lib/app-batch.mjs';

const argv = process.argv.slice(2);
const at = argv.indexOf('--timeout');
// Four times what the slowest batched app needs, so one that hangs fails alone.
const minutes = at < 0 ? 20 : Number(argv.splice(at, 2)[1]);
const desktopCheck = argv.includes('--desktop-check');
const [suite, ...apps] = argv.filter((arg) => arg !== '--desktop-check');
if (!Object.hasOwn(BATCH_SUITES, suite ?? '') || !apps.length || !(minutes > 0)) {
  console.error(`Usage: test-app-batch.mjs <${Object.keys(BATCH_SUITES).join('|')}> <app>... [--desktop-check] [--timeout <minutes>]`);
  process.exit(2);
}

// Kills a process and everything it started. Playwright's preview server and
// browser have process groups of their own, and a server left behind would
// hold the port the next app needs.
function killTree(root) {
  const processes = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const parent of tree) tree.push(...processes.filter(([, ppid]) => ppid === parent).map(([pid]) => pid));
  for (const pid of tree) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

// Why the script failed, or null.
function run(app, { script, root, env }) {
  const [command, args] = root ? ['node', [root, app]] : ['pnpm', ['--filter', app, '--fail-if-no-match', 'run', script]];
  return new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...env } });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, minutes * 60e3);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve(error.message);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) resolve(`timed out after ${minutes} minutes`);
      else resolve(code === 0 ? null : `failed (${signal ?? `exit ${code}`})`);
    });
  });
}

const key = randomUUID();
console.log(keyLine(key));
const results = [];
for (const app of apps) {
  const started = Date.now();
  const problems = [];
  for (const step of BATCH_SUITES[suite]) {
    if (problems.length && !step.always) continue;
    if (step.optional && !desktopCheck) continue;
    console.log(`::group::${app}: ${step.script}`);
    const problem = await run(app, step);
    console.log('::endgroup::');
    if (problem) {
      problems.push(`${step.script} ${problem}`);
      console.log(`::error title=${app}::${step.script} ${problem}`);
    }
  }
  const outcome = problems.join('; ') || 'passed';
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(`${app}: ${outcome} (${seconds} s)`);
  results.push({ app, outcome, seconds });
}

const passed = results.filter(({ outcome }) => outcome === 'passed').map(({ app }) => app);
const failed = apps.filter((app) => !passed.includes(app));
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map(({ app, outcome, seconds }) => `| ${app} | ${outcome} | ${seconds} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${failed.length} of ${apps.length} apps failed.\n\n| App | Result | Seconds |\n| --- | --- | --- |\n${rows.join('\n')}\n`);
}
console.log(resultLine(key, { passed, failed }));
process.exitCode = failed.length ? 1 : 0;
