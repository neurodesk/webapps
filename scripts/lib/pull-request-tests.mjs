import { execFileSync } from 'node:child_process';
import { runJobs } from './tested-base.mjs';

// A ready pull request tests its merge with main, and the push run after the
// merge would test the same apps again. So the pull request's planner logs the
// tests it starts, and the planner on main leaves out those that passed there,
// unless a later change reaches the app.

const LABEL = 'Pull request tests';
const SHA = /^[0-9a-f]{40}$/;
// Merges further back than this are tested again. Each costs about six API requests.
const MERGES = 20;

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
  const text = log.match(new RegExp(`^(?:[\\dT:.-]+Z )?${LABEL}: (.*)\\r?\\n`, 'm'))?.[1];
  if (!text) return null;
  const tests = JSON.parse(text);
  if (!SHA.test(tests.commit)) throw new Error('the logged commit is not a commit id');
  return tests;
}

// What the green ready run of each pull request merged in `base..head` tested,
// newest merge first, and why a merge has none. The tested commits are fetched.
export async function mergedPullRequestTests({ base, head, cwd, env = process.env }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).trim();
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, GITHUB_API_URL: apiUrl = 'https://api.github.com' } = env;
  const get = async (path, body = 'json') => {
    const response = await fetch(`${apiUrl}/repos/${repository}/${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
    return response[body]();
  };
  const passed = async (merge) => {
    const pull = (await get(`commits/${merge}/pulls`)).find((each) => each.merge_commit_sha === merge);
    if (!pull) return { reason: 'it merged no pull request' };
    const { workflow_runs: runs } = await get(`actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${pull.head.sha}`);
    for (const run of runs) {
      const jobs = await runJobs({ repository, runId: run.id, attempt: run.run_attempt, token, apiUrl });
      const planner = jobs.find((job) => job.name === 'app-plan' && job.conclusion === 'success');
      const tests = planner && parseTests(await get(`actions/jobs/${planner.id}/logs`, 'text'));
      if (tests) return { number: pull.number, pullHead: pull.head.sha, run: run.id, tests };
    }
    return { reason: `#${pull.number} has no green ready run that lists its tests` };
  };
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
      return { merge: each.merge, reason: `the commit #${each.number} tested could not be fetched` };
    }
    return { merge: each.merge, reason: `run ${each.run} did not test the merge of #${each.number}` };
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
