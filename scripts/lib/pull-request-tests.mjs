import { execFileSync } from 'node:child_process';
import { APP_JOBS, BATCH_JOBS, runJobs } from './tested-base.mjs';

// A ready pull request tests its merge with main, and the push run after the
// merge would test the same apps again. So the pull request's planner logs the
// tests it starts, and the planner on main leaves out those that passed there,
// unless a later change reaches the app.

const LABEL = 'Pull request tests';
const SHA = /^[0-9a-f]{40}$/;
// Merges further back than this are tested again.
const MERGES = 20;
// The code that turns a plan into jobs and logs them. What an older version of
// it logged does not count.
export const PLANNER_FILES = Object.freeze(['scripts/app-plan.mjs', 'scripts/lib/app-plan.mjs', 'scripts/lib/pull-request-tests.mjs']);

// The log line for a ready plan. `commit` is the merge its jobs check out.
export function testsLine(commit, { apps, browserApps, gpuApps, allApps }) {
  const ids = (rows) => [...new Set(rows.map((row) => row.app))];
  return `${LABEL}: ${JSON.stringify({
    commit,
    unit: ids(apps.include),
    browser: ids(browserApps.include),
    // ci.yml leaves the GPU tests of a whole-catalogue pull request to main.
    gpu: allApps ? [] : ids(gpuApps.include),
    heavy: ids([...browserApps.include, ...gpuApps.include].filter((row) => row.heavy_tests)),
  })}`;
}

function parseTests(log) {
  const lines = [...log.matchAll(new RegExp(`^(?:[\\dT:.-]+Z )?${LABEL}: (.*)\\r?\\n`, 'gm'))];
  if (lines.length !== 1) return null;
  const tests = JSON.parse(lines[0][1]);
  if (!SHA.test(tests.commit) || !['unit', 'browser', 'gpu', 'heavy'].every((key) => Array.isArray(tests[key]))) {
    throw new Error('the log line that lists the tests is malformed');
  }
  return tests;
}

const APP_JOB = new RegExp(`^(?:${[...APP_JOBS, ...BATCH_JOBS].join('|')}) \\(`);

// What the green ready run of each pull request merged in `base..head` tested,
// newest merge first, and why a merge has none. The tested commits are fetched.
// Throws when an app job of a run on main since `baseRun`, the run the push plans
// from, did not pass: the plan does not name that app.
export async function mergedPullRequestTests({ base, baseRun, head, cwd, env = process.env }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 }).trim();
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, GITHUB_API_URL: apiUrl = 'https://api.github.com' } = env;
  // One limit for all requests: the merges it leaves unread are tested in full.
  const signal = AbortSignal.timeout(120_000);
  const get = async (path, body = 'json') => {
    const response = await fetch(`${apiUrl}/repos/${repository}/${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      signal,
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
    return response[body]();
  };
  const passed = async (merge) => {
    const pull = (await get(`commits/${merge}/pulls`)).find((each) => each.merge_commit_sha === merge);
    if (!pull) return { reason: 'it merged no pull request' };
    const { workflow_runs: runs } = await get(`actions/workflows/ci.yml/runs?event=pull_request&status=success&per_page=5&head_sha=${pull.head.sha}`);
    for (const run of runs) {
      // The plan is one of the first jobs of every attempt.
      const { jobs } = await get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=20`);
      const planner = jobs.find((job) => job.name === 'app-plan' && job.conclusion === 'success');
      const tests = planner && parseTests(await get(`actions/jobs/${planner.id}/logs`, 'text'));
      if (tests) return { number: pull.number, pullHead: pull.head.sha, run: run.id, tests };
    }
    return { reason: `#${pull.number} has no green ready run that lists its tests` };
  };
  // Jobs rather than conclusions: a run still publishes the site after its tests
  // failed, and one job at its time limit makes GitHub call the run cancelled.
  // A re-run hides what its first attempt found, so it counts until it is green.
  const since = new Set([base, ...git('rev-list', `${base}..${head}`).split('\n')]);
  const listed = await Promise.all(['ci.yml', 'main-ci.yml'].map((workflow) => get(`actions/workflows/${workflow}/runs?branch=main&per_page=100`)));
  const unproven = listed.flatMap((list) => list.workflow_runs)
    .filter((run) => since.has(run.head_sha) && run.id !== baseRun && run.event !== 'pull_request' && run.conclusion !== 'success');
  await Promise.all(unproven.map(async (run) => {
    if (run.run_attempt !== 1) throw new Error(`run ${run.id} on main was started again and is not green`);
    const jobs = await runJobs({ repository, runId: run.id, attempt: 1, token, apiUrl, fetchImpl: (url, options) => fetch(url, { ...options, signal }) });
    const job = jobs.find((each) => APP_JOB.test(each.name) && each.conclusion !== 'success');
    if (job) throw new Error(`${job.name} did not pass in run ${run.id} on main`);
  }));
  const merges = git('rev-list', '--first-parent', `--max-count=${MERGES}`, `${base}..${head}`).split('\n').filter(Boolean);
  const found = await Promise.all(merges.map(async (merge) => ({ merge, ...await passed(merge).catch((error) => ({ reason: error.message })) })));
  return found.map((each) => {
    if (!each.tests) return each;
    const { commit } = each.tests;
    try {
      // Without --depth, which would cut main's own history short.
      git('fetch', '--quiet', '--no-tags', 'origin', commit);
      if (git('rev-parse', `${commit}^2`) === each.pullHead) return each;
    } catch {
      // The commit is gone or is not a merge.
    }
    return { merge: each.merge, reason: `run ${each.run} tested ${commit.slice(0, 9)}, which cannot be read as a merge of #${each.number}` };
  });
}

// `plan` without the tests that passed in `pulls` ({ tests, reached }), where
// `reached` holds the apps a change since then reaches. A plan that needs an
// app's @heavy tests keeps them unless the pull request ran those too.
export function withoutPassed(plan, pulls) {
  const keep = (suite, { include }) => ({
    include: include.filter((row) => !pulls.some(({ tests, reached }) => tests[suite].includes(row.app)
      && !reached.has(row.app)
      && (!row.heavy_tests || tests.heavy.includes(row.app)))),
  });
  return { ...plan, apps: keep('unit', plan.apps), browserApps: keep('browser', plan.browserApps), gpuApps: keep('gpu', plan.gpuApps) };
}
