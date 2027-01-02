import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, openSync, readdirSync, readFileSync, readSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import {
  checkRecords, ciPullRequestTier, cancelledMinutes, DEPLOY_WORKFLOW, fixedJobShare, idleRuns, jobRole, measuresMarkdown, mergeToLive,
  minutesByRole, minutesPerMergedPullRequest, READY_ONLY_CI_JOBS, readyToGreen, summarizeMeasures, TARGETS, uniqueJobExecutions, workflowRole, WORKFLOWS,
} from '../scripts/lib/ci-measures.mjs';
import { deploymentTimings } from '../scripts/lib/ci-deployments.mjs';
import { jobEvidence } from '../scripts/lib/ci-snapshot.mjs';
import { readJobPages } from '../scripts/lib/github-actions.mjs';
import { LARGE_RUN_JOBS } from '../scripts/lib/ci-usage.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file)).map((file) => ({ file, ...parse(readFileSync(new URL(file, workflowsDir), 'utf8')) }));

// The names the Actions API lists a job under, before its matrix values: its
// `name:` or else its id, and for a reusable workflow call that name, ' / '
// and the name of each job the called workflow runs.
function apiJobNames(workflow, id) {
  const job = workflow.jobs[id];
  const name = job.name ?? id;
  if (id === 'ready-ci' || id === 'ready-quality') {
    const names = /&& '([\w-]+)' \|\| '([\w-]+)' \}\}$/.exec(name);
    assert.ok(names, name);
    return names.slice(1);
  }
  if (!job.uses) return [name];
  const called = workflows.find((each) => job.uses === `./.github/workflows/${each.file}`);
  assert.ok(called, `${workflow.file}: ${id} calls ${job.uses}, a workflow of this repository`);
  return Object.keys(called.jobs).flatMap((calledId) => apiJobNames(called, calledId).map((inner) => `${name} / ${inner}`));
}

test('every workflow and every ci job has a role under the name the API lists it by', () => {
  for (const workflow of workflows) {
    if (Object.keys(workflow.on).every((event) => event === 'workflow_call')) continue;
    const role = workflowRole(workflow.name);
    assert.ok(role !== undefined, `${workflow.file}: name "${workflow.name}" in WORKFLOWS or dispatcher (scripts/lib/ci-measures.mjs)`);
    if (role !== 'test') continue;
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (job.uses !== './.github/workflows/pr-gate.yml') continue;
      for (const name of apiJobNames(workflow, id)) assert.equal(jobRole(workflow.name, name), 'plan', `${workflow.file}: the gate's job "${name}" plans`);
    }
  }
  assert.equal(jobRole('native-4', 'gate / decide'), 'plan');
  assert.equal(jobRole('native-10', 'bison-native / portable / linux-x64'), 'test');
  assert.equal(jobRole('native-1', 'gate / decide'), 'unclassified');
  const ci = workflows.find((workflow) => workflow.file === 'ci.yml');
  const ciNames = Object.keys(ci.jobs).flatMap((id) => apiJobNames(ci, id));
  assert.deepEqual(ciNames.filter((name) => jobRole('ci', name) === 'unclassified'), [], 'ci.yml jobs missing from CI_JOBS');
  const main = workflows.find((workflow) => workflow.file === 'main-ci.yml');
  const nested = Object.keys(main.jobs).flatMap((id) => apiJobNames(main, id));
  assert.deepEqual(nested.filter((name) => jobRole('main-ci', name) === 'unclassified'), []);
  assert.equal(jobRole('main-ci', 'checks / browser-e2e-batch (1/2, synthseg zarro)'), 'app');
  assert.equal(jobRole('main-ci', 'publish / release / deploy'), 'deliver');
  const quality = workflows.find((workflow) => workflow.file === 'quality.yml');
  const qualityNames = Object.keys(quality.jobs).flatMap((id) => apiJobNames(quality, id));
  assert.deepEqual(qualityNames.filter((name) => jobRole('quality', name) === 'unclassified'), [], 'quality.yml jobs missing from QUALITY_JOBS');
  for (const job of READY_ONLY_CI_JOBS) assert.ok(ciNames.includes(job), `${job} is the name of a ci.yml job`);
  assert.equal(workflows.find((workflow) => workflow.file === DEPLOY_WORKFLOW.file).name, DEPLOY_WORKFLOW.name);
  assert.equal(WORKFLOWS[DEPLOY_WORKFLOW.name], 'deliver');
});

test('a job a renamed workflow or ci job ran is unclassified, not dropped', () => {
  assert.equal(jobRole('ci', 'app-tests (calmar, calmar)'), 'app');
  assert.equal(jobRole('ci', 'workspace-contracts'), 'fixed');
  assert.equal(jobRole('ci', 'site-build'), 'unclassified');
  assert.equal(jobRole('ants-native', 'gate / decide'), 'plan');
  assert.equal(jobRole('ants-native', 'portable / linux-x64'), 'test');
  // native.yml runs the workflows it calls, whose gates answer at once.
  assert.equal(jobRole('native', 'gate / decide'), 'plan');
  assert.equal(jobRole('native', 'bison-native / gate / decide'), 'plan');
  assert.equal(jobRole('native', 'bison-native / portable / linux-x64'), 'test');
  assert.equal(jobRole('native', 'bison-native'), 'test');
  assert.equal(jobRole('lint-suite', 'lint'), 'unclassified');
  assert.equal(jobRole('constructor', 'lint'), 'unclassified');

  // A run of an unknown workflow that started no job is listed too.
  const runs = [run({ name: 'lint-suite', id: 1 }), run({ id: 2 }), run({ name: 'constructor', id: 3, conclusion: 'skipped' })];
  const jobs = new Map([[1, [job('lint', 7)]], [2, [job('site-build', 3), job('app-plan', 1)]]]);
  const minutes = minutesByRole(runs, jobs);
  assert.equal(minutes.total, 11);
  assert.equal(minutes.roles.unclassified, 10);
  assert.deepEqual(minutes.unclassified, [{ name: 'lint-suite', minutes: 7 }, { name: 'ci: site-build', minutes: 3 }, { name: 'constructor', minutes: 0 }]);
  const text = measuresMarkdown(summarizeMeasures({ runs, jobs, pullRequests: [], deploys: [] }));
  assert.match(text, /plan 1, .*unclassified 10\./);
  assert.match(text, /- lint-suite: 7 min\n- ci: site-build: 3 min\n- constructor: 0 min/);
});

let nextId = 100;
function run(fields = {}) {
  return { id: nextId++, name: 'ci', event: 'pull_request', conclusion: 'success', head_branch: 'feature', head_sha: 'f'.repeat(40), head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:30:00Z', ...fields };
}
function job(name, minutes, conclusion = 'success') {
  const started = '2026-11-10T10:00:00Z';
  if (minutes === null) return { name, conclusion, started_at: null, completed_at: null, runner_name: null };
  return { name, conclusion, started_at: started, completed_at: new Date(Date.parse(started) + minutes * 60e3).toISOString(), runner_name: conclusion === 'skipped' ? null : 'GitHub Actions 1' };
}
// GitHub gives a job it cancelled before a runner took it a start time, but no runner.
const unstarted = (name) => ({ name, conclusion: 'cancelled', started_at: '2026-11-10T10:01:00Z', completed_at: '2026-11-10T10:01:00Z', runner_name: null });
const many = (count, name, minutes) => Array.from({ length: count }, () => job(name, minutes));

test('pull request ci runs are draft, ready, whole-catalogue or unknown by the jobs that took a runner', () => {
  assert.equal(ciPullRequestTier([job('app-plan', 1), job('app-tests (a, a)', 2), job('composite-site', 0, 'skipped')]), 'draft');
  assert.equal(ciPullRequestTier([job('app-plan', 1), job('full-plan', 0)]), 'ready');
  // Cancelled while planning: the ready-only jobs were cancelled before any took a runner.
  const markers = READY_ONLY_CI_JOBS.map(unstarted);
  assert.equal(ciPullRequestTier([job('app-plan', 1, 'cancelled'), ...markers], 'cancelled'), 'unknown');
  // Cancelled after the plan skipped them: a draft run.
  assert.equal(ciPullRequestTier([job('app-plan', 1), job('workspace-contracts', 5, 'cancelled'), job('composite-site', 0, 'skipped')], 'cancelled'), 'draft');
  // Cancelled before the site job the plan selected took a runner: its plan does not show.
  assert.equal(ciPullRequestTier([job('app-plan', 1), job('full-plan', 0, 'skipped'), unstarted('composite-site')], 'cancelled'), 'unknown');
  // Cancelled after the site job took a runner: a ready run.
  assert.equal(ciPullRequestTier([job('app-plan', 1), job('composite-site', 4, 'cancelled'), unstarted('full-plan')], 'cancelled'), 'ready');
  assert.equal(ciPullRequestTier(many(LARGE_RUN_JOBS, 'browser-e2e (x)', 1)), 'whole');
  assert.equal(ciPullRequestTier([...many(LARGE_RUN_JOBS - 1, 'browser-e2e (x)', 1), job('app-tests', 0, 'skipped')]), 'draft');
});

test('the fixed-job share counts plan and fixed jobs of pull request ci runs, per tier', () => {
  const draft = run();
  const ready = run();
  const cancelled = run({ conclusion: 'cancelled' });
  const push = run({ event: 'push', head_branch: 'main' });
  const jobs = new Map([
    [draft.id, [job('app-plan', 1), job('workspace-contracts', 10), job('homepage-easter-egg', 4), job('app-tests (a, a)', 5)]],
    [ready.id, [job('app-plan', 1), job('full-plan', 0), job('workspace-contracts', 10), job('composite-site', 30), job('browser-e2e (a, a, 1/1)', 19)]],
    [cancelled.id, [job('app-plan', 1, 'cancelled'), job('workspace-contracts', 2, 'cancelled'), ...READY_ONLY_CI_JOBS.map(unstarted)]],
    [push.id, [job('workspace-contracts', 10)]],
  ]);
  const share = fixedJobShare([draft, ready, cancelled, push], jobs);
  assert.deepEqual(share.draft, { runs: 1, minutes: 20, fixedMinutes: 15, share: 0.75 });
  assert.deepEqual(share.ready, { runs: 1, minutes: 60, fixedMinutes: 11, share: 11 / 60 });
  assert.deepEqual(share.unknown, { runs: 1, minutes: 3, fixedMinutes: 3, share: 1 });
  assert.deepEqual(share.all, { runs: 3, minutes: 83, fixedMinutes: 29, share: 29 / 83 });
  assert.equal(share.whole.share, null);
  assert.match(measuresMarkdown(summarizeMeasures({ runs: [cancelled], jobs, pullRequests: [], deploys: [] })), /\| Cancelled pull request ci runs of unknown tier \| 1 runs, 3 min: /);
});

test('ready to green times the green ready runs from the start of their latest attempt to completion', () => {
  const at = (minutes) => new Date(Date.parse('2026-11-10T10:00:00Z') + minutes * 60e3).toISOString();
  const runs = [10, 30, 40].map((minutes) => run({ updated_at: at(minutes) }));
  const failed = run({ conclusion: 'failure', updated_at: at(5) });
  const draft = run({ updated_at: at(2) });
  const whole = run({ updated_at: at(60) });
  const jobs = new Map([...runs, failed].map((each) => [each.id, [job('composite-site', 1)]]));
  jobs.set(draft.id, [job('app-plan', 1)]);
  jobs.set(whole.id, many(LARGE_RUN_JOBS, 'app-tests (x)', 1));
  const green = readyToGreen([...runs, failed, draft, whole], jobs);
  assert.deepEqual(green.ready, { count: 3, median: 30, p90: 40, max: 40 });
  assert.deepEqual(green.whole, { count: 1, median: 60, p90: 60, max: 60 });
  // A re-run 21 hours after the run was created counts from the re-run.
  const rerun = run({ run_started_at: at(21 * 60), updated_at: at(21 * 60 + 30) });
  assert.equal(readyToGreen([rerun], new Map([[rerun.id, [job('composite-site', 1)]]])).ready.median, 30);
  // Re-running one failed site check reuses the build: its attempt lists that check alone.
  for (const check of ['site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog']) {
    const retried = run({ run_started_at: at(60), updated_at: at(75) });
    assert.equal(ciPullRequestTier([job(check, 12)]), 'ready', check);
    assert.equal(readyToGreen([retried], new Map([[retried.id, [job(check, 12)]]])).ready.median, 15, check);
  }
});

test('a push is live when a deploy of it or of a later commit succeeds', () => {
  const push = (sha, created_at) => run({ name: 'ci', event: 'push', head_branch: 'main', head_sha: sha, created_at });
  const deploy = (sha, created_at, updated_at, conclusion = 'success') => run({ name: DEPLOY_WORKFLOW.name, event: 'push', head_branch: 'main', head_sha: sha, created_at, updated_at, conclusion });
  const runs = [push('a', '2026-11-10T10:00:00Z'), run({ name: 'samsrf-native', event: 'push', head_branch: 'main', head_sha: 'a', created_at: '2026-11-10T10:00:05Z' }), push('b', '2026-11-10T10:05:00Z'), push('c', '2026-11-10T12:00:00Z'), push('d', '2026-11-10T23:50:00Z'), push('e', '2026-11-10T23:55:00Z')];
  const deploys = [
    deploy('a', '2026-11-10T10:00:00Z', '2026-11-10T10:30:00Z', 'cancelled'),
    deploy('b', '2026-11-10T10:05:00Z', '2026-11-10T10:25:00Z'),
    deploy('c', '2026-11-10T12:00:00Z', '2026-11-10T12:40:00Z'),
    // A deploy of a commit pushed after the window covers every push in it.
    deploy('later', '2026-11-11T00:10:00Z', '2026-11-11T00:30:00Z'),
  ];
  assert.deepEqual(mergeToLive(runs, deploys), { count: 5, median: 35, p90: 40, max: 40, pushes: 5, pending: [] });
  assert.deepEqual(mergeToLive(runs, deploys.slice(0, 3)).pending, ['d', 'e']);
});

test('only a deploy on main, of the push or of a commit created after it, puts a push live', () => {
  const pushes = [run({ event: 'push', head_branch: 'main', head_sha: 'a', created_at: '2026-11-10T10:00:00Z' })];
  const deploy = (fields) => run({ name: DEPLOY_WORKFLOW.name, event: 'workflow_dispatch', head_branch: 'main', ...fields });
  // Dispatched from another branch after the window: it deploys that branch, not main.
  assert.deepEqual(mergeToLive(pushes, [deploy({ head_branch: 'feature', head_sha: 'x', created_at: '2026-11-11T00:10:00Z', updated_at: '2026-11-11T00:30:00Z' })]).pending, ['a']);
  // A deploy on main runs main's head when it is created: after the push, it covers it.
  const unnamed = deploy({ head_sha: 'y', created_at: '2026-11-10T10:30:00Z', updated_at: '2026-11-10T10:50:00Z' });
  assert.equal(mergeToLive(pushes, [unnamed]).median, 50);
  const skipped = new Map([[unnamed.id, [{ name: 'deploy', conclusion: 'skipped' }]]]);
  assert.deepEqual(mergeToLive(pushes, [unnamed], skipped).pending, ['a']);
  assert.deepEqual(mergeToLive([{ ...pushes[0], head_sha: 'b', created_at: '2026-11-10T11:00:00Z' }], [unnamed]).pending, ['b']);
  // Created in the same second as the push, it may have run the commit before it.
  const same = deploy({ head_sha: 'z', created_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:20:00Z' });
  assert.deepEqual(mergeToLive(pushes, [same]).pending, ['a']);
});

test('a pull request merged late in the window keeps the push runs its merge commit started after it', () => {
  const pullRequest = { number: 880, repository: 'neurodesk/webapps', branch: 'late', createdAt: '2026-11-10T20:00:00Z', mergedAt: '2026-11-10T23:58:00Z', mergeCommit: 'm'.repeat(40) };
  const inWindow = run({ event: 'push', head_branch: 'main', head_sha: 'm'.repeat(40), created_at: '2026-11-10T23:58:10Z' });
  const late = run({ name: 'ants-native', event: 'push', head_branch: 'main', head_sha: 'm'.repeat(40), created_at: '2026-11-11T00:01:00Z' });
  const jobs = new Map([[inWindow.id, [job('app-tests (a)', 5)]], [late.id, [job('portable / linux-x64', 7)]]]);
  const measures = summarizeMeasures({ runs: [inWindow], lateRuns: [late], jobs, pullRequests: [pullRequest], deploys: [] });
  assert.deepEqual(measures.perMergedPullRequest.largest, [{ number: 880, runs: 2, minutes: 12 }]);
  // The runs after the window count in the next report's totals, not this one's.
  assert.equal(measures.minutes.total, 5);
  const missing = summarizeMeasures({ runs: [inWindow], jobs, pullRequests: [pullRequest], deploys: [], unavailable: { lateRuns: 'rate limited' } });
  assert.equal(missing.mergeToLive.unavailable, 'rate limited');
  assert.equal(missing.perMergedPullRequest.unavailable, 'rate limited');
  assert.equal(missing.minutes.total, 5);
});

test('a merged pull request costs every run on its branch from opening to merge and its merge commit\'s push runs', () => {
  const pullRequest = { number: 864, repository: 'neurodesk/webapps', branch: 'ci/audit', createdAt: '2026-11-09T08:00:00Z', mergedAt: '2026-11-10T12:00:00Z', mergeCommit: 'm'.repeat(40) };
  const other = { ...pullRequest, number: 872, branch: 'site/link', mergeCommit: 'n'.repeat(40) };
  const mine = [
    run({ head_branch: 'ci/audit', pull_requests: [864], created_at: '2026-11-09T09:00:00Z' }),
    // GitHub empties the list on a merged pull request's runs; the branch still ties them to it.
    run({ name: 'ants-native', head_branch: 'ci/audit', created_at: '2026-11-10T11:00:00Z' }),
    run({ event: 'push', head_branch: 'main', head_sha: 'm'.repeat(40), created_at: '2026-11-10T12:00:05Z' }),
    run({ event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-864-0123abc', created_at: '2026-11-10T11:50:00Z' }),
  ];
  const notMine = [
    run({ head_branch: 'ci/audit', head_repository: 'ada/webapps', created_at: '2026-11-10T09:00:00Z' }),
    run({ head_branch: 'ci/audit', pull_requests: [870], created_at: '2026-11-10T09:00:00Z' }),
    run({ head_branch: 'ci/audit', created_at: '2026-11-08T09:00:00Z' }),
    run({ event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-8640-0123abc', created_at: '2026-11-10T11:50:00Z' }),
    run({ head_branch: 'site/link', created_at: '2026-11-10T09:00:00Z' }),
  ];
  const jobs = new Map([...mine, ...notMine].map((each, index) => [each.id, [job('app-tests (a, a)', 10 + index)]]));
  const result = minutesPerMergedPullRequest([pullRequest, other], [...mine, ...notMine], jobs);
  assert.deepEqual(result.largest, [{ number: 864, runs: 4, minutes: 10 + 11 + 12 + 13 }, { number: 872, runs: 1, minutes: 18 }]);
  assert.equal(result.median, 18);
  assert.equal(minutesPerMergedPullRequest([], [], jobs).median, null);
});

test('runs that tested nothing are skipped, jobless, report-only or plan-only', () => {
  const runs = [
    run({ conclusion: 'skipped' }),
    run({ name: 'ants-native' }),
    run({ name: 'scheduled workflow failure reports', event: 'schedule' }),
    run({ name: 'ants-native' }),
    run({}),
    run({ name: DEPLOY_WORKFLOW.name, event: 'push' }),
    run({ name: 'quality' }),
    run({ name: 'workflow failure reports', event: 'schedule' }),
  ];
  const jobs = new Map([
    // Cancelled before a runner took its only job.
    [runs[1].id, [job('portable / linux-x64', null, 'cancelled')]],
    [runs[2].id, [job('report', 1)]],
    [runs[3].id, [job('gate / decide', 1), job('portable / linux-x64', 0, 'skipped')]],
    [runs[4].id, [job('app-plan', 1), job('workspace-contracts', 9)]],
    [runs[5].id, [job('deploy', 2)]],
    [runs[6].id, [job('correctness', 2)]],
    [runs[7].id, [job('report', 1)]],
  ]);
  assert.deepEqual(idleRuns(runs, jobs), { runs: 8, idle: 5, share: 5 / 8, reasons: { skipped: 1, 'no job': 1, 'report only': 2, 'plan or gate only': 1 } });
});

test('a workflow removed from the tree keeps its role while its runs are in the daily window', () => {
  for (const name of ['code-quality', 'dependency-quality', 'mutation-quality', 'unused-code']) assert.equal(jobRole(name, 'report'), 'test', name);
  for (const name of ['Apple notarization alert', 'scheduled workflow failure reports']) assert.equal(jobRole(name, 'report'), 'report', name);
  for (const name of ['correctness', 'unused-code', 'dependencies', 'mutation']) assert.equal(jobRole('quality', name), 'test', name);
  assert.equal(jobRole('quality', 'maintainability'), 'report');
  assert.equal(jobRole('workflow failure reports', 'report'), 'report');
});

test('cancelled runs keep the job minutes they used', () => {
  const runs = [run({ conclusion: 'cancelled' }), run({ name: 'ants-native', conclusion: 'cancelled' }), run({})];
  const jobs = new Map([[runs[0].id, [job('app-tests (a)', 6), { ...job('browser-e2e (a)', 75, 'cancelled'), runner_name: null }]], [runs[1].id, [job('gate / decide', 1)]], [runs[2].id, [job('app-tests (a)', 50)]]]);
  assert.deepEqual(cancelledMinutes(runs, jobs), { runs: 2, minutes: 7, pullRequestCiMinutes: 6 });
  // A job still running when the report is made counts up to then.
  assert.equal(cancelledMinutes([runs[0]], new Map([[runs[0].id, [{ ...job('app-tests (a)', 0), completed_at: null }]]]), '2026-11-10T10:12:00Z').minutes, 12);
});

test('the report compares the targets without failing on them', () => {
  const measures = summarizeMeasures({ runs: [], jobs: new Map(), pullRequests: [], deploys: [] });
  const empty = measuresMarkdown(measures);
  assert.match(empty, /target under 30%, no runs/);
  assert.match(empty, /target under 20 min, no runs/);
  const met = measuresMarkdown({ ...measures, fixedShare: { ...measures.fixedShare, draft: { runs: 4, minutes: 100, fixedMinutes: 20, share: 0.2 } }, readyToGreen: { ...measures.readyToGreen, ready: { count: 3, median: 25, p90: 30, max: 31 } } });
  assert.match(met, /\| 20% \(20 of 100 min, 4 runs\) \| meets the target under 30% \|/);
  assert.match(met, /\| 25 and 30 min over 3 runs \| misses the target under 20 min \|/);
  assert.deepEqual(TARGETS, { readyToGreenMedianMinutes: 20, draftFixedShare: 0.3 });
});

// The 48 hours the CI analysis measured by hand (16 Nov 11:00 to 18 Nov 11:00 UTC 2026),
// cut to the runs the timed measures read and the counted shape of the rest.
test('the measures reproduce the hand-computed numbers of the measured window', () => {
  const fixture = JSON.parse(readFileSync(new URL('fixtures/ci-usage-2026-11-18.json', import.meta.url), 'utf8'));
  const runs = [];
  const jobs = new Map();
  for (const { jobs: compact, ...fields } of fixture.runs) {
    const each = run(fields);
    runs.push(each);
    // The fixture leaves out skipped jobs and records a job cancelled before a runner took it as 0 minutes.
    jobs.set(each.id, compact.flatMap(([name, count, minutes, conclusion]) => Array.from({ length: count }, () => (conclusion === 'cancelled' && minutes === 0 ? unstarted(name) : job(name, minutes === null ? null : minutes / count, conclusion)))));
  }
  for (const [name, event, conclusion, kinds, count] of fixture.groups) {
    for (let index = 0; index < count; index += 1) {
      const each = run({ name, event, conclusion, created_at: '2026-11-17T00:00:00Z' });
      runs.push(each);
      jobs.set(each.id, kinds.map((kind) => job(kind, 0)));
    }
  }
  const until = '2026-11-18T11:00:00Z';
  const measures = summarizeMeasures({ runs, jobs, pullRequests: [], deploys: runs.filter((each) => each.name === DEPLOY_WORKFLOW.name), now: until });
  assert.equal(runs.length, 1256);
  assert.equal(measures.minutes.unclassified.length, 0);
  // 1,015 of 1,743 draft minutes (58%); the runs the analysis set apart as empty add 2 minutes here.
  assert.equal(measures.fixedShare.draft.fixedMinutes, 1015);
  assert.ok(Math.abs(measures.fixedShare.draft.share - 0.58) <= 0.01, `draft fixed share ${measures.fixedShare.draft.share}`);
  // 34 minutes for one-app ready runs, within a minute: the analysis timed from the run's start.
  assert.ok(Math.abs(measures.readyToGreen.ready.median - 34) <= 1, `ready to green ${measures.readyToGreen.ready.median}`);
  assert.deepEqual([measures.mergeToLive.median, measures.mergeToLive.max, measures.mergeToLive.pushes], [20, 65, 12]);
  assert.deepEqual([measures.cancelled.runs, measures.cancelled.minutes], [31, 640]);
  // About 690 runs tested nothing in the analysis, which left out the 50 scheduled
  // reports (CI approval report 48, ci-usage 2) that this counts as report-only.
  assert.equal(measures.idle.idle, 694 + 50);
  assert.deepEqual(measures.idle.reasons, { skipped: 306, 'no job': 9, 'report only': 235, 'plan or gate only': 194 });
});

// The report run through its CLI with the `gh` stub of
// test/fixtures/ci-usage-gh-stub.cjs, which `mode` steers. One whole-catalogue
// ci run of one pull request keeps the window inside every budget; `over`
// makes it three. `requests` are the calls the measures sent: every page and
// retry of theirs is one `gh` call.
async function stubbed(t, { mode = [], args = [], summary = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ci-usage-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const stub = stubCommand(bin, 'gh', `require(${JSON.stringify(fileURLToPath(new URL('fixtures/ci-usage-gh-stub.cjs', import.meta.url)))});`);
  const log = join(root, 'calls.jsonl');
  await writeFile(log, '');
  const summaryPath = join(root, 'summary.md');
  const argv = [fileURLToPath(new URL('../scripts/ci-usage-report.mjs', import.meta.url)), '--hours', '2', '--until', '2026-11-18T11:00:00Z', ...args];
  const env = { ...process.env, ...stub, GH_STUB_MODE: mode.join(','), GH_STUB_LOG: log, GH_STUB_STATE: root, GITHUB_REPOSITORY: 'neurodesk/webapps', GITHUB_STEP_SUMMARY: summary ? summaryPath : '' };
  return { root, log, summaryPath, argv, env };
}

async function reportWith(t, options = {}) {
  const { log, summaryPath, argv, env } = await stubbed(t, options);
  const begun = Date.now();
  // A report that hangs fails here with status null.
  const result = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 60e3, env });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const requests = calls.filter((call) => call[1] === 'graphql' || call.some((arg) => /&page=\d+$/.test(arg) && !arg.includes('filter=latest')));
  return { ...result, seconds: (Date.now() - begun) / 1000, requests, summaryPath, log };
}

const MEASURE_ROWS = ['Job minutes per merged pull request, median', 'Fixed-job share of draft pull request ci runs', 'Ready to green, median and 90th percentile', 'Merge to live, median and maximum', 'Runs that tested nothing', 'Job minutes of cancelled runs'];
const NO_JUNK = /undefined|NaN|#null/;

test('the measures of a complete read print values, and the report counts every page and retry it sent', async (t) => {
  const result = await reportWith(t, { mode: ['retry'] });
  // A dropped connection once emptied two daily reports. It costs one more request, like the 502.
  const dropped = await reportWith(t, { mode: ['dropped'] });
  assert.equal(dropped.stdout, result.stdout);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /### Inside every budget/);
  // Deploys 3 pages, the search 2, #864's earlier runs 1, the late main runs 1,
  // jobs of runs 1 (2 pages) and 4-8, run 4 retried once, of #864's run 20 and of the late run 30.
  assert.equal(result.requests.length, 3 + 2 + 1 + 1 + 2 + 5 + 1 + 1 + 1);
  assert.match(result.stdout, new RegExp(`and ${result.requests.length} for the measures \\(cap 600\\)`));
  assert.match(result.stdout, /\| Job minutes per merged pull request, median \| \d+ over 2 pull requests; largest #864 /);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| 130 and 130 min over 1 of 1 pushes \| - \|/);
  assert.doesNotMatch(result.stdout, /unavailable/);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('a steady HTTP 502 on 100-job pages falls back to 30-job pages without halting the report', async (t) => {
  const result = await reportWith(t, { mode: ['fallback-502'] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /### Inside every budget/);
  // Run 1 fails once at per_page=100 then reads 105 jobs in four pages of 30 (+3 requests over the 16-request baseline).
  assert.equal(result.requests.length, 16 + 3);
  assert.equal(result.requests.filter((call) => call.some((arg) => arg.includes('/runs/1/jobs?per_page=100&'))).length, 1);
  assert.equal(result.requests.filter((call) => call.some((arg) => arg.includes('/runs/1/jobs?per_page=30&'))).length, 4);
  assert.match(result.stdout, /1100 job minutes: plan 0, fixed 0, app 1050, site 0, test 50/);
  assert.doesNotMatch(result.stdout, /unavailable/);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('exhausting the cap on earlier pull request runs still keeps the window measures and merge to live', async (t) => {
  const result = await reportWith(t, { args: ['--max-requests', '15'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests.length, 15);
  assert.match(result.stdout, /\| Job minutes per merged pull request, median \| unavailable: the request cap of 15 was reached \| - \|/);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| 130 and 130 min over 1 of 1 pushes \| - \|/);
  assert.match(result.stdout, /\| Runs that tested nothing \| 0 of 6 \(0%\)/);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('exhausting the cap on non-ci workflow runs still keeps ci, cancelled and merge to live measures', async (t) => {
  // Deploys (3), merged PRs (2), lateRuns list (1), ciJobs run 1 (2), lateRuns run 30 (1) = 9 requests.
  // Remaining non-ci runs 4-8 exhaust cap 10, leaving ci, cancelled and merge-to-live available.
  const result = await reportWith(t, { args: ['--max-requests', '10'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests.length, 10);
  assert.match(result.stdout, /\| Fixed-job share of ready, whole-catalogue and all pull request ci runs \| -, 0%, 0% \| - \|/);
  assert.match(result.stdout, /\| Ready to green of whole-catalogue runs, median and 90th percentile \| 40 and 40 min over 1 runs \| - \|/);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| 130 and 130 min over 1 of 1 pushes \| - \|/);
  assert.match(result.stdout, /\| Job minutes of cancelled runs \| 0 in 0 runs, 0 of them in pull request ci runs \| - \|/);
  assert.match(result.stdout, /\| Runs that tested nothing \| unavailable: the request cap of 10 was reached \| - \|/);
  assert.match(result.stdout, /\| Job minutes per merged pull request, median \| unavailable: the request cap of 10 was reached \| - \|/);
  assert.match(result.stdout, /Job minutes by role unavailable: the request cap of 10 was reached\./);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('in-window standalone deploys are read before other workflows so skipped refreshes are never counted as live under cap', async (t) => {
  // Deploys (1), merged PRs (2), lateRuns list (1), ciJobs run 1 (2), lateRuns run 30 (1), deploy 1000 (1) = 8 requests.
  // Cap 9 stops inside otherJobs (runs 4-8), after deploy 1000's skipped `release / deploy` job is read.
  const result = await reportWith(t, { mode: ['skipped-deploy'], args: ['--max-requests', '9'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests.length, 9);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| - and - min over 0 of 1 pushes \| not live yet: bbbbbbbbb \|/);
  assert.match(result.stdout, /\| Runs that tested nothing \| unavailable: the request cap of 9 was reached \| - \|/);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('action_required runs do not spend job-listing requests and count as jobless', async (t) => {
  const result = await reportWith(t, { mode: ['action-req'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests.length, 16);
  assert.match(result.stdout, /\| Runs that tested nothing \| 1 of 7 \(14%\): 0 skipped, 1 no job, 0 report only, 0 plan or gate only \| - \|/);
  assert.doesNotMatch(result.stdout, /unavailable/);
  assert.doesNotMatch(result.stdout, NO_JUNK);
});

test('the measures send at most --max-requests requests, concurrent job listings included', async (t) => {
  // 16 is what the window needs without a retry; 9 stops before the six concurrent non-ci job listings finish.
  for (const cap of [0, 1, 5, 9, 17]) {
    const result = await reportWith(t, { args: ['--max-requests', String(cap)] });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /### Inside every budget/);
    assert.ok(result.requests.length <= cap, `cap ${cap}: the stub received ${result.requests.length} requests`);
    assert.match(result.stdout, new RegExp(`and ${result.requests.length} for the measures \\(cap ${cap}\\)`));
    if (cap === 17) {
      assert.equal(result.requests.length, 16);
      assert.doesNotMatch(result.stdout, /unavailable/);
    } else {
      assert.match(result.stdout, new RegExp(`\\| Runs that tested nothing \\| unavailable: the request cap of ${cap} was reached \\| - \\|`));
    }
    assert.doesNotMatch(result.stdout, NO_JUNK);
  }
});

test('--max-requests takes a whole number and --time-limit a number of minutes, before any request', async (t) => {
  for (const args of [['--max-requests', '0.5'], ['--max-requests', '5.5'], ['--max-requests', '-1'], ['--max-requests', 'Infinity'], ['--time-limit', '-1'], ['--time-limit', 'Infinity'], ['--time-limit', 'soon']]) {
    const result = await reportWith(t, { args });
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Usage: ci-usage-report\.mjs/);
    assert.equal(result.stdout, '');
    assert.equal(readFileSync(result.log, 'utf8'), '', `${args.join(' ')} sent a request`);
  }
});

test('with no time left the measures send nothing and name the time limit', async (t) => {
  for (const [mode, code] of [[[], 0], [['over'], 1]]) {
    const result = await reportWith(t, { mode, args: ['--time-limit', '0'] });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.requests.length, 0);
    for (const row of MEASURE_ROWS) assert.match(result.stdout, new RegExp(`\\| ${row} \\| unavailable: the time limit of 0 minutes was reached \\| - \\|`));
    assert.match(result.stdout, /and 0 for the measures \(cap 600\)/);
  }
});

test('the pull request search must give a cursor for a page it announces', async (t) => {
  const result = await reportWith(t, { mode: ['null-cursor'] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| Job minutes per merged pull request, median \| unavailable: the API announced another page of the pull request search without a cursor \| - \|/);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| 130 and 130 min/);
});

// A pipe whose reader has not read yet: a FIFO filled to its capacity before
// the report starts. The reader drains it after `lateBy` milliseconds, or
// once the report exited if that is sooner. `sentBeforeReader` are the `gh`
// calls of the measures until then.
async function reportIntoFullPipe(t, options, lateBy) {
  const { root, log, argv, env } = await stubbed(t, options);
  const fifo = join(root, 'stdout');
  execFileSync('mkfifo', [fifo]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  let filled = 0;
  try {
    for (;;) filled += writeSync(writer, Buffer.alloc(65536));
  } catch (error) {
    if (error.code !== 'EAGAIN') throw error;
  }
  const child = spawn(process.execPath, argv, { env, stdio: ['ignore', writer, 'pipe'] });
  closeSync(writer);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const exitedBeforeReader = await Promise.race([exited.then(() => true), sleep(lateBy).then(() => false)]);
  const sentBeforeReader = readFileSync(log, 'utf8').split('\n').filter((line) => (line.includes('&page=') && !line.includes('filter=latest')) || line.includes('"graphql"')).length;
  const chunks = [];
  const buffer = Buffer.alloc(65536);
  for (;;) {
    let size;
    try {
      size = readSync(reader, buffer);
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      await sleep(20);
      continue;
    }
    if (size === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, size)));
  }
  closeSync(reader);
  return { status: await exited, stderr, exitedBeforeReader, sentBeforeReader, stdout: Buffer.concat(chunks).subarray(filled).toString('utf8') };
}

test('a reader that drains stdout late still gets the budget result and the measures', { skip: process.platform === 'win32' }, async (t) => {
  const result = await reportIntoFullPipe(t, { mode: ['over'] }, 2000);
  assert.equal(result.exitedBeforeReader, false, 'the report exited before its output was read');
  // The measures start only once the budget lines and annotations are delivered.
  assert.equal(result.sentBeforeReader, 0);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^### Over budget/m);
  assert.match(result.stdout, /^::error::/m);
  assert.match(result.stdout, /\| Merge to live, median and maximum \| 130 and 130 min/);
  assert.match(result.stdout, /and 18 for the measures \(cap 600\)/);
  assert.doesNotMatch(result.stdout, /unavailable/);
});

test('a reader that closes stdout after the budget result leaves the exit code to the budgets', { skip: process.platform === 'win32' }, async (t) => {
  for (const [mode, code, heading] of [[['slow-deploys'], 0, 'Inside every budget'], [['slow-deploys', 'over'], 1, 'Over budget']]) {
    // The step summary write keeps the measures going after their stdout write failed.
    const { argv, env, summaryPath } = await stubbed(t, { mode, summary: true });
    const child = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const exited = new Promise((resolve) => child.on('exit', (status) => resolve(status)));
    // The first deploy page takes a second: the measures print after the reader left.
    await new Promise((resolve) => child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes(`### ${heading}`)) resolve();
    }));
    await sleep(200);
    child.stdout.destroy();
    assert.equal(await exited, code, stderr);
    assert.doesNotMatch(stderr, /EPIPE|Error/);
    assert.doesNotMatch(stdout, /### Measures/);
    assert.match(readFileSync(summaryPath, 'utf8'), /### Measures/);
  }
});

test('a refused job listing makes the measures that read jobs unavailable, after the budgets decided the exit code', async (t) => {
  const result = await reportWith(t, { mode: ['fail-jobs'] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /### Inside every budget/);
  assert.match(result.stdout, /- #864: run 1 aaaaaaaaa \(45 jobs, 40 min, success\)/);
  assert.match(result.stdout, /\| Ready to green, median and 90th percentile \| unavailable: gh: You have exceeded a secondary rate limit \(HTTP 403\) \| - \|/);
  assert.match(result.stdout, /\| Job minutes per merged pull request, median \| unavailable: gh: You have exceeded/);
  assert.match(result.stdout, /Job minutes by role unavailable: gh: You have exceeded/);
  // Main pushes now publish through jobs of ci itself.
  assert.match(result.stdout, /\| Merge to live, median and maximum \| unavailable: gh: You have exceeded/);
  // The first refusal halts the reads: no job listing after it.
  assert.equal(result.requests.filter((call) => call.some((arg) => arg.includes('/jobs?'))).length <= 6, true);
});

test('a request that never answers ends the report at the time limit with the budgets\' exit code', async (t) => {
  for (const [mode, code] of [[['hang-jobs'], 0], [['hang-jobs', 'over'], 1]]) {
    const result = await reportWith(t, { mode, args: ['--time-limit', '0.05'] });
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stdout, code ? /### Over budget/ : /### Inside every budget/);
    assert.ok(result.seconds < 3 + 2, `ended after ${result.seconds} s`);
    assert.match(result.stdout, /\| Ready to green, median and 90th percentile \| unavailable: the time limit of 0\.05 minutes was reached \| - \|/);
    assert.match(result.stdout, /\| Merge to live, median and maximum \| unavailable: the time limit of 0\.05 minutes was reached/);
  }
});

test('a step summary that stops accepting writes leaves the exit code to the budgets', async (t) => {
  for (const [mode, code] of [[['break-summary'], 0], [['break-summary', 'over'], 1]]) {
    const result = await reportWith(t, { mode, summary: true });
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stdout, /\| Runs that tested nothing \| \d+ of /);
    assert.match(result.stdout, /The measures did not complete: EISDIR/);
  }
  if (process.platform === 'win32') return; // No FIFOs there.
  // A summary no one reads (a FIFO) fails at once instead of blocking the report.
  const result = await reportWith(t, { mode: ['fifo-summary', 'over'], summary: true });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.seconds < 5, `ended after ${result.seconds} s`);
  assert.match(result.stdout, /The measures did not complete: ENXIO/);
});

test('records without the fields the measures read make those measures unavailable, never undefined', async (t) => {
  const search = await reportWith(t, { mode: ['empty-pr'] });
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stdout, /\| Job minutes per merged pull request, median \| unavailable: the API answered a pull request record without a valid number \| - \|/);
  assert.match(search.stdout, /\| Runs that tested nothing \| 0 of 6 \(0%\)/);
  assert.doesNotMatch(search.stdout, NO_JUNK);
  const jobs = await reportWith(t, { mode: ['bad-job'] });
  assert.equal(jobs.status, 0, jobs.stderr);
  for (const row of MEASURE_ROWS.filter((each) => !each.startsWith('Merge'))) {
    assert.match(jobs.stdout, new RegExp(`\\| ${row} \\| unavailable: the API answered a job record without a valid started_at \\| - \\|`));
  }
  assert.doesNotMatch(jobs.stdout, NO_JUNK);
});

test('the window\'s runs, deploys, pull requests and jobs are checked for the fields the measures read', () => {
  const valid = run({ run_started_at: '2026-11-10T10:00:00Z' });
  assert.deepEqual(checkRecords('run', [valid, run({ conclusion: null, head_branch: null, head_repository: null })]).length, 2);
  for (const [field, value] of [['id', '7'], ['name', ''], ['created_at', '2026-11-10'], ['updated_at', undefined], ['pull_requests', [{ number: 1 }]], ['run_started_at', 'soon']]) {
    assert.throws(() => checkRecords('run', [{ ...valid, [field]: value }]), new RegExp(`a run record without a valid ${field}$`));
  }
  assert.throws(() => checkRecords('job', [null]), /a job record that is not an object/);
  const listed = { name: 'app-plan', conclusion: 'success', started_at: '2026-11-10T10:00:00Z', completed_at: null, runner_name: null };
  assert.equal(checkRecords('job', [listed]).length, 1);
  assert.throws(() => checkRecords('job', [{ ...listed, runner_name: 3 }]), /without a valid runner_name/);
  assert.throws(() => checkRecords('job', [{ ...listed, completed_at: '2026-11-10T10:00:00.000Z' }]), /without a valid completed_at/);
  assert.throws(() => checkRecords('pull request', [{}]), /a pull request record without a valid number/);
  assert.throws(() => checkRecords('run', {}), /no list of run records/);
  // A run whose records fail makes every measure unavailable with the reason.
  const measures = summarizeMeasures({ runs: [], jobs: new Map(), pullRequests: [], deploys: [], unavailable: { runs: 'the API answered a run record without a valid id' } });
  for (const measure of Object.values(measures)) assert.deepEqual(measure, { unavailable: 'the API answered a run record without a valid id' });
});

test('planner scope survives consolidation and retries count toward cost, failures and elapsed time', () => {
  const retry = run({ run_started_at: '2026-11-10T10:20:00Z' });
  const scope = { ...job('app-plan', 1), steps: [{ name: 'Whole catalogue selected', conclusion: 'success' }] };
  assert.equal(ciPullRequestTier([scope]), 'whole');
  const jobs = new Map([[retry.id, [scope, job('site-audit', 10, 'failure'), job('site-audit', 5)]]]);
  const report = summarizeMeasures({ runs: [retry], jobs, pullRequests: [], deploys: [] });
  assert.equal(report.includingRetries.whole.median, 30);
  assert.equal(report.readyToGreen.whole.median, 10);
  assert.deepEqual(report.failures, [{ name: 'site-audit', failures: 1, attempts: 2 }]);
  assert.equal(report.minutes.total, 16);
  const attempts = [1, 2].flatMap((run_attempt) => many(60, 'site-audit', 1).map((each) => ({ ...each, run_attempt })));
  assert.equal(ciPullRequestTier(attempts), 'ready');
});

test('reports all 1,335 rows even on 30-job pages and charges only the distinct executions', async (t) => {
  const result = await reportWith(t, { mode: ['long-retry', 'fallback-502'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.requests.filter((call) => call.some((arg) => arg.includes('/runs/1/jobs?per_page=30&'))).length, 45);
  assert.match(result.stdout, /13390 job minutes: plan 0, fixed 0, app 13340, site 0, test 50/);
  assert.match(result.stdout, /Removed 1 copied retry results/);
});

test('the report finds a late negative marker and stops optional collection at the quota reserve', async (t) => {
  const { log, argv, env, root } = await stubbed(t, { mode: ['over', 'late-planner', 'low-quota'] });
  const result = spawnSync(process.execPath, argv, { encoding: 'utf8', env: { ...env, CI_USAGE_DIRECTORY: root } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /preserving 500 API requests/);
  const requests = readFileSync(log, 'utf8');
  assert.match(requests, /filter=latest&page=2/);
  assert.doesNotMatch(requests, /filter=all/);
  const { coverage } = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'));
  assert.ok(coverage.expected > 0);
  assert.equal(coverage.missing.length, coverage.expected);
});

test('job listings need distinct IDs and a stable total, including across overlapping pages', async () => {
  const pages = (...lists) => readJobPages(2, (page) => ({ items: lists[page - 1].map((id) => ({ id })), total: 4 }));
  assert.deepEqual(await pages([1, 2], [2, 3], [4]), [1, 2, 3, 4].map((id) => ({ id })));
  await assert.rejects(pages([1, 2], [1, 2]), /2 distinct jobs of 4/);
  await assert.rejects(pages([1, 2], [3]), /3 distinct jobs of 4/);
  await assert.rejects(readJobPages(1, (page) => ({ total: page + 1, items: [{ id: page }] })), /count changed/);
  let starts = 0;
  const fresh = await readJobPages(1, (page) => {
    if (page === 1) starts++;
    return { total: starts === 1 && page === 1 ? 2 : 3, items: [{ id: starts * 10 + page }] };
  }, 3);
  assert.deepEqual(fresh.map(({ id }) => id), [21, 22, 23]);
});

test('retry copies can precede the original without losing same-attempt legs, real retries or cancelled placeholders', () => {
  const original = { ...job('app-tests (a)', 3), id: 1, run_attempt: 1 };
  const copy = { ...original, run_attempt: 2, id: 2 };
  const rows = [
    copy, original, { ...original, id: 3 }, { ...copy, id: 4, runner_name: 'other' },
    { ...copy, id: 5, conclusion: 'failure' }, { ...copy, id: 6, completed_at: '2026-11-10T10:18:00Z' },
    ...[1, 2].map((attempt) => ({ ...unstarted('app-tests (b)'), run_attempt: attempt, id: 6 + attempt })),
  ];
  assert.deepEqual(uniqueJobExecutions(rows).map((job) => job.id), [1, 3, 4, 5, 6, 7, 8]);
  assert.equal(ciPullRequestTier([...many(99, 'app-tests (a)', 1), job('webapps-ci', 1)]), 'ready');
});

test('a partial checkpoint reuses only unchanged completed runs and expires on retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-job-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runs = [1, 2, 3].map((id) => run({ id, status: 'completed', run_attempt: 1 }));
  const calls = [];
  const reads = {
    async listJobs(id) {
      calls.push(id);
      if (id === 3 && calls.length === 3) throw new Error('cap');
      const build = job('build', id);
      return [{ ...build, completed_at: build.completed_at.replace('.000Z', 'Z') }];
    },
  };
  const first = await jobEvidence(runs, reads, dir);
  await assert.rejects(first.readJobs(runs), /cap/);
  await first.save();
  assert.deepEqual(first.coverage().missing, [3]);
  runs[1].run_attempt = 2;
  const next = await jobEvidence(runs, reads, dir);
  await next.readJobs(runs);
  assert.deepEqual(calls, [1, 2, 3, 2, 3]);
  assert.deepEqual(next.coverage(), { expected: 3, restored: 1, missing: [], copied: 0 });
});

test('managed CodeQL is identified by workflow path and separated from per-PR cost', () => {
  const scan = run({ name: 'PR #864', event: 'dynamic', path: 'dynamic/github-code-scanning/codeql', pull_requests: [864] });
  const pull = { number: 864, createdAt: '2026-11-10T09:00:00Z', mergedAt: '2026-11-10T11:00:00Z' };
  const results = summarizeMeasures({ runs: [scan], jobs: new Map([[scan.id, [job('Analyze', 20)]]]), pullRequests: [pull], deploys: [] });
  assert.equal(results.minutes.total, 20);
  assert.equal(results.minutes.codeql, 20);
  assert.equal(results.perMergedPullRequest.median, 0);
  assert.match(measuresMarkdown(results), /include 20 from managed CodeQL/);
});

test('managed Dependabot dependency graph updates are classified as report instead of unclassified', () => {
  const graphUpdate = run({
    name: 'Graph Update: pip in /apps/musclemap/scripts #1845044413',
    event: 'dynamic',
    path: 'dynamic/dependabot/update-graph',
  });
  const results = summarizeMeasures({
    runs: [graphUpdate],
    jobs: new Map([[graphUpdate.id, [job('update-graph', 1)]]]),
    pullRequests: [],
    deploys: [],
  });
  assert.equal(results.minutes.total, 1);
  assert.equal(results.minutes.roles.report, 1);
  assert.equal(results.minutes.roles.unclassified, 0);
  assert.deepEqual(results.minutes.unclassified, []);
  assert.equal(results.idle.reasons['report only'], 1);
});

test('a complete release must verify each worker and Pages together, even on partial retries', () => {
  const push = run({ name: 'main-ci', event: 'push', head_branch: 'main', run_attempt: 2 });
  const checks = ['check-main', 'deploy-workers (hub, url)', 'deploy-workers (msk, url)', 'deploy', 'verify-workers (msk, url)'];
  const attempt = (number, failure) => checks.map((name) => ({
    ...job(`publish / release / ${name}`, 4 * number, name === failure ? 'failure' : 'success'), run_attempt: number,
  }));
  const bad = attempt(1, 'deploy');
  const live = (second) => mergeToLive([push], [], new Map([[push.id, [...bad, ...second]]]));
  assert.equal(live(attempt(2, checks.at(-1))).count, 0);
  assert.equal(live(attempt(2).slice(0, -1)).count, 0);
  assert.equal(live(attempt(2)).median, 8);
  const rows = new Map([[push.id, [...bad, ...attempt(2, 'deploy')]]]);
  assert.deepEqual(deploymentTimings([push], rows).failed, [push.id]);
});

test('record-publication and require-fresh-check failures are reported without counting refused runs as live', () => {
  const mainPush = (id) => run({ id, name: 'main-ci', event: 'push', head_branch: 'main', run_attempt: 1 });
  const standaloneDeploy = (id) => run({ id, name: DEPLOY_WORKFLOW.name, event: 'workflow_dispatch', head_branch: 'main', run_attempt: 1 });

  // Failures of record-publication and require-fresh-check count in deploymentTimings().failed
  // under both `publish / release / ` (main-ci) and `release / ` (deploy-github-pages).
  for (const failedJob of ['record-publication', 'require-fresh-check']) {
    const pushRun = mainPush(900);
    const deployRun = standaloneDeploy(901);
    const jobMap = new Map([
      [pushRun.id, [{ ...job(`publish / release / ${failedJob}`, 1, 'failure'), run_attempt: 1 }]],
      [deployRun.id, [{ ...job(`release / ${failedJob}`, 1, 'failure'), run_attempt: 1 }]],
    ]);
    assert.deepEqual(deploymentTimings([pushRun, deployRun], jobMap).failed, [pushRun.id, deployRun.id], failedJob);
  }

  // A refused partial rerun (require-fresh-check failed, publishing jobs skipped) is recorded
  // as a publication failure and never counted as live in mergeToLive.
  const refused = run({ id: 902, name: 'main-ci', event: 'push', head_branch: 'main', run_attempt: 2 });
  const refusedJobs = [
    { ...job('publish / release / check-main', 1, 'success'), run_attempt: 1 },
    { ...job('publish / release / record-publication', 1, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy-workers (hub, url)', 2, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy-workers (msk, url)', 2, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy', 2, 'failure'), run_attempt: 1 },
    { ...job('publish / release / check-main', 1, 'success'), run_attempt: 2 },
    { ...job('publish / release / record-publication', 1, 'success'), run_attempt: 2 },
    { ...job('publish / release / deploy-workers (hub, url)', 2, 'success'), run_attempt: 2 },
    { ...job('publish / release / deploy-workers (msk, url)', 2, 'success'), run_attempt: 2 },
    { ...job('publish / release / deploy', 0, 'skipped'), run_attempt: 2 },
    { ...job('publish / release / require-fresh-check', 1, 'failure'), run_attempt: 2 },
  ];
  assert.deepEqual(deploymentTimings([refused], new Map([[refused.id, refusedJobs]])).failed, [refused.id]);
  assert.equal(mergeToLive([refused], [], new Map([[refused.id, refusedJobs]])).count, 0);

  // Passing record-publication and skipped require-fresh-check do not disturb verifiedAt/mergeToLive.
  const ok = mainPush(903);
  const okJobs = [
    { ...job('publish / release / check-main', 1, 'success'), run_attempt: 1 },
    { ...job('publish / release / record-publication', 2, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy-workers (hub, url)', 3, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy-workers (msk, url)', 3, 'success'), run_attempt: 1 },
    { ...job('publish / release / deploy', 4, 'success'), run_attempt: 1 },
    { ...job('publish / release / verify-workers (msk, url)', 5, 'success'), run_attempt: 1 },
    { ...job('publish / release / require-fresh-check', 0, 'skipped'), run_attempt: 1 },
  ];
  assert.deepEqual(deploymentTimings([ok], new Map([[ok.id, okJobs]])).failed, []);
  assert.equal(mergeToLive([ok], [], new Map([[ok.id, okJobs]])).median, 5);
});

test('main timing separates time before guard creation, runner waits, parallelism and idle intervals', () => {
  const push = run({ name: 'main-ci', event: 'push', head_branch: 'main' });
  const at = (seconds) => new Date(Date.parse(push.created_at) + seconds * 1000).toISOString();
  const timed = (name, created, start, end) => ({
    name, created_at: at(created), started_at: at(start), completed_at: at(end), runner_name: 'linux', conclusion: 'success',
  });
  const rows = [
    timed('publish / build', 0, 1, 12), timed('publish / release / check-main', 30, 35, 37),
    timed('checks / site-mobile', 20, 29, 50), timed('checks / browser-e2e-gpu (a)', 5, 10, 50),
    ...Array.from({ length: 40 }, (_, index) => timed(`checks / browser-e2e (${index})`, 10, 20, 30)),
    timed('checks / app-tests-batch (a)', 10, 45, 60),
  ];
  const data = deploymentTimings([push], new Map([[push.id, rows]]));
  assert.equal(data.waits['After preparation to guard creation'].median, 18);
  assert.equal(data.waits['check-main queue'].median, 5);
  assert.equal(data.waits['Site checks queue'].median, 9);
  assert.equal(data.waits['browser-e2e queue'].count, 40);
  assert.equal(data.peak, 40);
  assert.equal(data.idle.p90, 15);
  rows.at(-1).runner_name = null;
  assert.equal(deploymentTimings([push], new Map([[push.id, rows]])).incomplete, 1);
});
