import { execFileSync } from 'node:child_process';
import { batchResult } from './app-batch.mjs';

// Push runs on main supersede each other, so a merge whose own run was
// cancelled is tested by no later run that diffs only from its own `before`.
// The base for a push is instead the newest commit a `ci` run on the branch
// finished on (resolveCiBase; the workflow gate's sweep asks for green runs):
// the diff from there covers every merge not yet tested, however many runs in
// a row were cancelled.
export const TESTED_BASE = 'last-success';

// Pull request runs test a head against an older main, and a fork's pull
// request can come from a branch named main; neither tested the branch itself.
// A dispatch can test part of the plan (its gpu or site scope), so it does not
// count either.
const BRANCH_EVENTS = new Set(['push', 'schedule']);

// Of `runs` (GitHub workflow runs), the head of the green branch run nearest
// to `head`, or why there is none. `git.isAncestor(a, b)` and
// `git.distance(a, b)` (commits in a..b) answer for the checked-out history.
// With `atHead`, a green run of `head` itself answers with `head`: nothing is
// left to test. `events` narrows which runs count as having tested the branch.
// With `conclusions`, a run that finished another way (a failed run, for
// carriedApps) can be the base too.
export function testedBase({ runs, head, branch, git, workflow = 'ci', atHead = false, events = BRANCH_EVENTS, conclusions = ['success'] }) {
  const candidates = new Map();
  for (const run of runs) {
    if (!conclusions.includes(run.conclusion) || run.head_branch !== branch || !events.has(run.event)) continue;
    if (run.head_sha === head) {
      if (atHead) return { base: head, reason: `${workflow} run ${run.id} (${run.event}) already finished green at ${head}` };
      continue;
    }
    if (candidates.has(run.head_sha)) continue;
    if (!git.isAncestor(run.head_sha, head)) continue;
    candidates.set(run.head_sha, run);
  }
  if (!candidates.size) {
    const outcome = conclusions.length === 1 && conclusions[0] === 'success' ? 'successful' : 'finished';
    return { base: null, reason: `no ${outcome} ${workflow} run on ${branch} has a head that is an ancestor of ${head}` };
  }
  const [base, run] = [...candidates].reduce((best, entry) => (git.distance(entry[0], head) < git.distance(best[0], head) ? entry : best));
  const outcome = run.conclusion === 'success' ? 'successful' : 'failed';
  return { base, run, reason: `base ${base} is the head of the last ${outcome} ${workflow} run on ${branch} (${run.event} run ${run.id})` };
}

// A run that failed tested every app it selected; only those whose jobs did
// not pass are untested at its head. `jobs` ({ name, conclusion }) are the
// listed attempt's, and `appIds` the registry's. The per-app jobs are named by
// their matrix, whose first value is the app id (matrixEntry). A batch job
// tests many apps, so its `failedApps`, read from its log, name them; without
// them it is tied to no app. Jobs every push runs again whatever its plan, and
// the agentic jobs only the nightly (which tests every app) or a dispatch
// runs, need no carrying. Any other failed job (the plan itself), a job that
// has not finished, or an app id the registry does not know cannot be tied to
// an app. The site jobs check only the apps their run selected and the
// canaries (scripts/lib/smoke-apps.mjs) and name no app, so a failure there is
// tied to none either. test/app-plan.test.mjs holds ci.yml to these job lists.
export const APP_JOBS = ['app-tests', 'browser-e2e', 'browser-e2e-gpu'];
export const BATCH_JOBS = ['app-tests-batch', 'browser-e2e-batch'];
export const RERUN_JOBS = ['publish', 'workspace-contracts', 'package-tests', 'homepage-easter-egg', 'example-cache-retention', 'turbo-cache-retention', 'full-plan', 'full-plan-withheld'];
export const SITE_JOBS = ['composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog'];
export const NIGHTLY_JOBS = ['agent-interactions', 'processing-workflows'];
// Runs from before the batch jobs also had `-extra` jobs for matrix overflow.
const APP_JOB = new RegExp(`^(?:${APP_JOBS.join('|')})(?:-extra)? \\(([^,)]+)[,)]`);
const baseName = (job) => job.name.split(' / ')[0].replace(/ \(.*$/, '');
const UNPASSED = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale']);
const PASSED = new Set(['success', 'skipped', 'neutral']);
export function carriedApps(jobs, appIds) {
  const carried = new Map();
  const unattributed = [];
  for (const job of jobs) {
    if (PASSED.has(job.conclusion)) continue;
    const apps = job.failedApps ?? job.name.match(APP_JOB)?.slice(1, 2) ?? [];
    if (!UNPASSED.has(job.conclusion)) unattributed.push(`${job.name} (not finished)`);
    else if (apps.length && (!appIds || apps.every((app) => appIds.has(app)))) {
      for (const app of apps) carried.set(app, [...(carried.get(app) ?? []), job.name]);
    } else if (apps.length || ![...RERUN_JOBS, ...NIGHTLY_JOBS].includes(baseName(job))) unattributed.push(job.name);
  }
  return { carried, unattributed };
}

// The jobs of one attempt of a run, from the Actions API: the attempt the run
// listing reported, so a re-run started since cannot answer with its own
// unfinished jobs.
export async function runJobs({ repository, runId, attempt, token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=50&page=${page}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`the Actions API answered ${response.status} for the jobs of run ${runId}`);
    const batch = (await response.json()).jobs ?? [];
    jobs.push(...batch.map(({ id, name, conclusion }) => ({ id, name: name.replace(/^checks \/ /, ''), conclusion })));
    if (batch.length < 50) return jobs;
  }
}

// The apps to test again after a batch job that did not pass: those its log
// reports as failed, or all of them when it reports none. Undefined when the
// log cannot be read or does not name them.
async function failedApps({ repository, jobId, token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  try {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}/actions/jobs/${jobId}/logs`, {
      headers: { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    const result = response.ok ? batchResult(await response.text()) : null;
    return result?.failed.length ? result.failed : result?.passed;
  } catch {
    return undefined;
  }
}

// The base `ci` on main diffs from, and the apps it carries: the head of the
// nearest finished push or nightly run, green or failed. After a failed run
// only the apps whose jobs failed are untested at its head, so they are
// selected again instead of every app since the last green run. When a failed
// job cannot be tied to an app, the base is the last green run as before, and
// the apps whose own jobs failed are still selected again. A failed batch whose
// apps are unknown leaves no base: the last green run can be of the same commit
// (a push, then a nightly), and a diff from it is empty.
export async function resolveCiBase({ head, branch = 'main', cwd, env = process.env, fetchImpl, appIds }) {
  const git = gitAncestry(cwd);
  const sha = git.resolve(head);
  if (!sha) return { base: null, carried: new Map(), reason: `${head} is not a commit in this checkout` };
  const repository = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  let runs;
  let finished;
  try {
    // Nightlies and historical main pushes belong to ci.yml. New pushes
    // complete only when their main-ci caller finishes.
    runs = (await Promise.all(['ci.yml', 'main-ci.yml'].map((workflow) =>
      successfulRuns({ repository, workflow, branch, token, apiUrl: env.GITHUB_API_URL, fetchImpl, status: 'completed' })))).flat();
    finished = testedBase({ runs, head: sha, branch, git, conclusions: ['success', 'failure'] });
    if (finished.run?.conclusion !== 'failure') return { ...finished, carried: new Map() };
    const jobs = await runJobs({ repository, runId: finished.run.id, attempt: finished.run.run_attempt ?? 1, token, apiUrl: env.GITHUB_API_URL, fetchImpl });
    const batches = jobs.filter((job) => UNPASSED.has(job.conclusion) && BATCH_JOBS.includes(baseName(job)));
    await Promise.all(batches.map(async (job) => {
      job.failedApps = await failedApps({ repository, jobId: job.id, token, apiUrl: env.GITHUB_API_URL, fetchImpl });
    }));
    const unread = batches.find((job) => !job.failedApps);
    if (unread) return { base: null, carried: new Map(), reason: `the log of ${unread.name} in the failed ci run ${finished.run.id} does not name its apps` };
    const { carried, unattributed } = carriedApps(jobs, appIds);
    // A matrix expansion failure may have no failed job at all.
    if (jobs.every((job) => PASSED.has(job.conclusion))) unattributed.push('missing failed job');
    if (finished.run.name === 'main-ci' && !jobs.some((job) => job.name === 'app-plan' && job.conclusion === 'success')) {
      unattributed.push('missing successful main plan');
    }
    const apps = [...carried.keys()];
    const why = apps.length
      ? `it failed for ${apps.join(', ')}, which ${apps.length === 1 ? 'is' : 'are'} selected again (without @slow tests on a push)`
      : 'it failed only in jobs every push runs again or only the nightly runs';
    if (!unattributed.length) return { ...finished, carried, reason: `${finished.reason}; ${why}` };
    const green = testedBase({ runs, head: sha, branch, git });
    return { ...green, carried, reason: `${green.reason}; the nearest finished run failed in ${unattributed.slice(0, 3).join(', ')}, which no app owns${apps.length ? `; ${why}` : ''}` };
  } catch (error) {
    return { base: null, carried: new Map(), reason: `the last finished ci run on ${branch} is unknown: ${error.message}` };
  }
}

export function gitAncestry(cwd) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return {
    resolve(revision) {
      try {
        return git(['rev-parse', '--verify', `${revision}^{commit}`]);
      } catch {
        return null;
      }
    },
    isAncestor(ancestor, descendant) {
      try {
        git(['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
      } catch {
        return false;
      }
    },
    distance(ancestor, descendant) {
      return Number(git(['rev-list', '--count', `${ancestor}..${descendant}`]));
    },
  };
}

// The newest successful runs of `workflow` on `branch`, from the Actions API.
// `status: 'completed'` lists failed runs too.
export async function successfulRuns({ repository, workflow, branch, token, apiUrl = 'https://api.github.com', fetchImpl = fetch, status = 'success' }) {
  if (!repository || !token) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed to find the last successful run');
  const url = `${apiUrl}/repos/${repository}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&status=${status}&per_page=100`;
  const response = await fetchImpl(url, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`the Actions API answered ${response.status} for ${workflow} runs on ${branch}`);
  return (await response.json()).workflow_runs ?? [];
}

// The base a push run on `branch` diffs from, or null and why: the caller
// then selects the whole catalog.
export async function resolveTestedBase({ head, branch = 'main', workflow = 'ci.yml', cwd, env = process.env, fetchImpl, atHead = false, events }) {
  const git = gitAncestry(cwd);
  const sha = git.resolve(head);
  if (!sha) return { base: null, reason: `${head} is not a commit in this checkout` };
  let runs;
  try {
    runs = await successfulRuns({ repository: env.GITHUB_REPOSITORY, workflow, branch, token: env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL, fetchImpl });
  } catch (error) {
    return { base: null, reason: `the last successful ${workflow.replace(/\.yml$/, '')} run on ${branch} is unknown: ${error.message}` };
  }
  return testedBase({ runs, head: sha, branch, git, workflow: workflow.replace(/\.yml$/, ''), atHead, events });
}
