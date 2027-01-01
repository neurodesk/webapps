import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';
import { MARKER, reportMainBuild } from '../scripts/lib/main-broken.mjs';

const SHA = 'a'.repeat(40);
const LOG = [
  '2027-01-01T04:24:12.1Z # curl timeout investigation: error: unrelated',
  ...Array.from({ length: 30 }, (_, index) => `2027-01-01T04:24:13.1Z earlier step ${index}`),
  "2027-01-01T04:24:31.4Z [ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY] Broken lockfile: no entry for 'vite@5.4.21'",
  '2027-01-01T04:24:31.5Z ##[error]Process completed with exit code 1.',
  '2027-01-01T04:24:32.1Z Post job cleanup.',
].join('\n');

function github({ issues = [], head = SHA, logs = () => ({ text: LOG }) } = {}) {
  const comments = [];
  const client = {
    list: async (path, key) => key === 'jobs'
      ? [{ id: 5, name: 'build', steps: [{ name: 'Checkout', conclusion: 'success' }, { name: 'Run pnpm install', conclusion: 'failure' }] }]
      : issues.filter(issue => issue.state === 'open'),
    request: async (path, { method = 'GET', body } = {}) => {
      if (path === '/commits/main') return { sha: head };
      if (path.startsWith('/commits/')) return { commit: { message: 'fix(deps): update @types/vite (#1485)\n\nbody' } };
      if (path.endsWith('/logs')) return logs();
      if (method === 'POST' && path === '/issues') {
        issues.push({ number: 10 + issues.length, state: 'open', ...body });
        return issues.at(-1);
      }
      if (method === 'POST') return comments.push({ path, ...body });
      assert.equal(method, 'PATCH');
      return Object.assign(issues.find(issue => path === `/issues/${issue.number}`), body);
    },
  };
  const build = (result, overrides) => reportMainBuild({ client, repository: 'owner/repo', result, sha: SHA, runId: '7', attempt: '1', ...overrides });
  return { build, issues, comments };
}

test('a broken main has one issue from its first failed build to the next good one', async () => {
  const { build, issues, comments } = github({ issues: [{ number: 1, state: 'open', body: '<!-- nightly-workflow:3 -->' }] });
  assert.deepEqual(await build('success'), { healthy: true });
  assert.deepEqual(await build('failure'), { issue: 11, opened: true });
  assert.deepEqual(await build('failure', { sha: 'b'.repeat(40), runId: '8' }), { issue: 11, alreadyOpen: true });
  assert.deepEqual(await build('success', { sha: 'c'.repeat(40), runId: '9' }), { issue: 11, closed: true });
  assert.deepEqual(issues.map(issue => issue.state), ['open', 'closed']);
  assert.deepEqual(comments.map(comment => comment.path), ['/issues/11/comments']);
  assert.deepEqual(await build('failure', { runId: '10' }), { issue: 12, opened: true });
});

test('the issue shows the commit, the failed step and the lines where it stopped', async () => {
  const { build, issues } = github();
  await build('failure');
  const { body } = issues[0];
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /actions\/runs\/7\/attempts\/1/);
  assert.match(body, /\(#1485\)/);
  assert.match(body, /Failed step: Run pnpm install/);
  assert.match(body, /ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY/);
  assert.doesNotMatch(body, /unrelated|Post job cleanup|@types/);
});

test('an unreadable log still opens the issue', async () => {
  const { build, issues } = github({ logs: () => { throw new Error('HTTP 503'); } });
  assert.deepEqual(await build('failure'), { issue: 10, opened: true });
  assert.match(issues[0].body, /Some details are unavailable: HTTP 503/);
});

test('a retry counts only while its commit is the head of main', async () => {
  const older = github({ head: 'b'.repeat(40), issues: [{ number: 1, state: 'open', body: MARKER }] });
  for (const result of ['success', 'failure']) assert.ok((await older.build(result, { attempt: '2' })).skipped);
  assert.equal(older.issues[0].state, 'open');
  const current = github({ issues: [{ number: 1, state: 'open', body: MARKER }] });
  assert.deepEqual(await current.build('success', { attempt: '2' }), { issue: 1, closed: true });
});

test('main-ci reports every finished build and only the report job can write issues', async () => {
  const { jobs } = YAML.parse(await readFile(new URL('../.github/workflows/main-ci.yml', import.meta.url), 'utf8'));
  const report = jobs['main-broken'];
  assert.equal(report.needs, 'build');
  assert.equal(report.if, jobs.checks.if);
  assert.equal(report.steps.at(-1).env.BUILD_RESULT, '${{ needs.build.result }}');
  assert.deepEqual(Object.keys(jobs).filter(id => jobs[id].permissions?.issues === 'write'), ['main-broken']);
  assert.ok(report.steps.every(step => !/pnpm|npm /.test(step.run ?? '')));
});
