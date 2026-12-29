// What one day of workflow runs cost, and whether it stayed inside the budget.
//
// Each budget names one way the catalogue has wasted runner time before:
//   - a ready pull request pushed to again and again, each push testing every
//     app (keep iterative work in draft, AGENTS.md "CI scope"),
//   - many pull requests selecting every app, which points at a file the
//     planner ties to the whole catalogue.
// The report also lists how many workflows each push to main ran. That has no
// budget: a release changes most packages and rightly runs their workflows,
// and test/workflow-gate.test.mjs keeps shared paths out of `push` filters.
// The report reads run lists and the job count of long `ci` runs only, so it
// stays far below the hourly API limit of the workflow token.

export const BUDGETS = Object.freeze({
  // Whole-catalogue `ci` runs one pull request may start in the window.
  largeRunsPerPullRequest: 2,
  // Full-plan `ci` runs one ready pull request may start in 24 hours before
  // its runs get the draft plan (fullPlanDecision): the run on ready and one
  // round of fixes.
  fullPlansPerPullRequest: 2,
  // Whole-catalogue pull request `ci` runs over all pull requests: five pull
  // requests at their own budget, the most that merged in one day when the
  // planner was replayed over 60 merged pull requests in November 2026.
  largeRuns: 10,
});

// A planner step records the scope independently of matrix size. Keep counting
// large historical runs, partial API responses and runs cancelled mid-plan.
export function catalogueSelected(jobs) {
  const plans = jobs.filter((job) => job.name === 'app-plan');
  const marker = (job) => job.steps?.find((step) => step.name === 'Whole catalogue selected')?.conclusion;
  if (plans.some((job) => marker(job) === 'success')) return true;
  if (plans.length && plans.every((job) => job.conclusion === 'success' && marker(job) === 'skipped')) return false;
  return undefined;
}
export const LARGE_RUN_JOBS = 100;
export const PLAN_JOBS = Object.freeze(['app-plan', 'full-plan', 'full-plan-withheld', 'webapps-ci', 'ci-inactive']);
// A run shorter than this did no work beyond its plan or gate job.
export const WORKED_SECONDS = 180;
const PER_PUSH_EXEMPT = new Set(['ci', 'main-ci', 'deploy-github-pages']);

// A run that has not finished has used its runners up to `now`, when the
// report is made. Leaving it out would lose it: the next report's window
// starts after it was created.
export function wallSeconds(run, now) {
  const end = run.status && run.status !== 'completed' ? Date.parse(now) : Date.parse(run.updated_at);
  const seconds = (end - Date.parse(run.run_started_at ?? run.created_at)) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

export const worked = (run, now) => run.conclusion !== 'skipped' && wallSeconds(run, now) >= WORKED_SECONDS;

// The `ci` runs whose job count is worth asking for.
export function largeRunCandidates(runs, now) {
  return runs.filter((run) => run.name === 'ci' && run.event === 'pull_request' && worked(run, now));
}

// What names a run's pull request. A fork's run lists no pull request, and
// forks share branch names, so its repository is part of the name.
export function pullRequestOf(run) {
  if (run.pull_requests?.length) return `#${run.pull_requests[0]}`;
  return run.head_repository ? `${run.head_repository}:${run.head_branch}` : run.head_branch;
}

// Whether two pull_request runs belong to the same pull request, tolerating
// one side having an empty `pull_requests` list (as GitHub returns once a PR
// merges) while keeping distinct known PR numbers and forks separate.
function samePullRequest(a, b) {
  if (a.pull_requests?.length && b.pull_requests?.length) {
    return a.pull_requests.some((number) => b.pull_requests.includes(number));
  }
  return a.head_repository === b.head_repository && a.head_branch === b.head_branch;
}

// Values are { count, whole } from the jobs API or historical counts.
export function summarizeUsage(runs, jobCounts = new Map(), now = undefined) {
  const count = (id) => jobCounts.get(id)?.count ?? jobCounts.get(id) ?? 0;
  const large = (id) => jobCounts.get(id)?.whole ?? count(id) >= LARGE_RUN_JOBS;
  const byWorkflow = new Map();
  for (const run of runs) {
    const key = `${run.name}\u0000${run.event}`;
    const row = byWorkflow.get(key) ?? { workflow: run.name, event: run.event, runs: 0, worked: 0, cancelled: 0, wallMinutes: 0 };
    row.runs += 1;
    if (worked(run, now)) row.worked += 1;
    if (run.conclusion === 'cancelled') row.cancelled += 1;
    row.wallMinutes += wallSeconds(run, now) / 60;
    byWorkflow.set(key, row);
  }

  // Zero-API-call proxy for whether a head passed draft `ci` before promotion:
  // tracks passing non-whole-catalogue `ci` pull_request runs visible in the
  // window (based on each run's latest-attempt `updated_at` in the listing).
  // `quality` runs are not checked here, and prior whole-catalogue runs do not
  // count as draft validation.
  const passingCiBySha = new Map();
  for (const run of runs) {
    if (run.name !== 'ci' || run.event !== 'pull_request' || run.conclusion !== 'success' || !run.head_sha) continue;
    if (large(run.id)) continue;
    const completedAt = Date.parse(run.updated_at);
    if (!Number.isFinite(completedAt)) continue;
    const list = passingCiBySha.get(run.head_sha) ?? [];
    list.push({ id: run.id, completedAt, pull_requests: run.pull_requests, head_repository: run.head_repository, head_branch: run.head_branch });
    passingCiBySha.set(run.head_sha, list);
  }

  const largeByPullRequest = new Map();
  for (const run of largeRunCandidates(runs, now)) {
    if (!large(run.id)) continue;
    const key = pullRequestOf(run);
    const list = largeByPullRequest.get(key) ?? [];
    const startedAt = Date.parse(run.created_at ?? run.run_started_at);
    const prior = passingCiBySha.get(run.head_sha) ?? [];
    const withoutPriorPassingRun = !(Number.isFinite(startedAt) && prior.some((other) => other.id !== run.id && other.completedAt <= startedAt && samePullRequest(other, run)));
    list.push({
      id: run.id,
      sha: run.head_sha.slice(0, 9),
      conclusion: run.conclusion ?? run.status,
      jobs: count(run.id),
      wallMinutes: Math.round(wallSeconds(run, now) / 60),
      withoutPriorPassingRun,
    });
    largeByPullRequest.set(key, list);
  }

  const byPush = new Map();
  for (const run of runs) {
    if (run.event !== 'push' || run.head_branch !== 'main' || PER_PUSH_EXEMPT.has(run.name) || !worked(run, now)) continue;
    const workflows = byPush.get(run.head_sha) ?? new Set();
    workflows.add(run.name);
    byPush.set(run.head_sha, workflows);
  }

  return {
    runs: runs.length,
    byWorkflow: [...byWorkflow.values()].map((row) => ({ ...row, wallMinutes: Math.round(row.wallMinutes) })).sort((a, b) => b.wallMinutes - a.wallMinutes),
    largeRuns: [...largeByPullRequest].map(([pullRequest, list]) => ({ pullRequest, runs: list })).sort((a, b) => b.runs.length - a.runs.length),
    pushes: [...byPush].map(([sha, workflows]) => ({ sha: sha.slice(0, 9), workflows: [...workflows].sort() })).sort((a, b) => b.workflows.length - a.workflows.length),
  };
}

// The label that restores the full plan to a pull request over its budget.
export const FULL_CI_LABEL = 'full-ci';

// Whether a run belongs to a pull request ({ number, repository, branch }).
// GitHub lists the pull request on a run of its own repository while it is
// open; a fork's runs, and runs whose list GitHub left empty, are matched by
// head repository and branch, as pullRequestOf groups them.
export function ofPullRequest(run, { number, repository, branch }) {
  if (run.pull_requests?.length) return run.pull_requests.includes(number);
  return run.head_repository === repository && run.head_branch === branch;
}

// The marker job a `ci` run starts when it tests a ready pull request's
// complete plan for a broad or expanded selection (.github/workflows/ci.yml).
export const FULL_PLAN_JOB = 'full-plan';

// Whether a run with these jobs ({ name, conclusion }) tested its pull
// request's complete plan: its marker succeeded, or, like runs from before the
// marker, it ran most of the catalogue. GitHub lists a job its `if` skipped,
// and a job a run cancelled before it started, too: the marker counts only
// once it succeeded, which it does right after the plan, so a run cancelled
// while planning never counts and one cancelled later still does.
export function fullPlanRun(jobs = []) {
  const marker = jobs.find((job) => job.name === FULL_PLAN_JOB);
  if (marker?.conclusion === 'success') return true;
  // A draft can run unit tests for every app without spending a ready slot.
  if (marker?.conclusion === 'skipped') return false;
  const ran = jobs.filter((job) => job.conclusion !== 'skipped');
  return catalogueSelected(ran) ?? ran.filter((job) => !PLAN_JOBS.includes(job.name)).length >= LARGE_RUN_JOBS;
}

// A cancelled run can start its full matrix in under three minutes.
// Count those early cancellations only with a positive marker.
export function fullPlanCandidates(runs, now) {
  return runs.filter((run) => run.name === 'ci' && run.event === 'pull_request'
    && (worked(run, now) || run.conclusion === 'cancelled'));
}

// Whether a ready pull request's next run withholds its complete plan. It
// counts the pull request's full-plan runs that did work in the 24 hours
// before, cancelled ones too, and withholds once they fill the budget. For historical or
// ambiguous runs only, the budget falls back to 100 non-skipped jobs. `runs` are the head branch's `ci` pull request
// runs and `jobs` maps their ids to their jobs ({ name, conclusion }). `runId` (the
// deciding run) and runs of `excludeHead` (the commit being tested) are not
// counted.
export function fullPlanDecision({ runs, jobs, pullRequest, runId, excludeHead, labels, now, budget = BUDGETS.fullPlansPerPullRequest }) {
  if (labels.includes(FULL_CI_LABEL)) return { withheld: false, reason: `the ${FULL_CI_LABEL} label restores the full plan` };
  const spent = fullPlanCandidates(runs, now)
    .filter((run) => run.id !== runId && run.head_sha !== excludeHead && ofPullRequest(run, pullRequest))
    .filter((run) => worked(run, now) ? fullPlanRun(jobs.get(run.id))
      : jobs.get(run.id)?.some((job) => job.name === FULL_PLAN_JOB && job.conclusion === 'success'));
  if (spent.length < budget) return { withheld: false, reason: `${spent.length} of ${budget} full-plan runs used in 24 hours` };
  return { withheld: true, reason: `#${pullRequest.number} already started ${spent.length} full-plan ci runs in 24 hours (budget ${budget})` };
}

// One sentence per exceeded budget; empty when the day stayed inside all of them.
export function budgetFindings(usage, budgets = BUDGETS) {
  const findings = [];
  for (const { pullRequest, runs } of usage.largeRuns) {
    if (runs.length > budgets.largeRunsPerPullRequest) {
      const unvalidated = runs.filter((run) => run.withoutPriorPassingRun).length;
      const detail = unvalidated
        ? `${unvalidated} of ${runs.length} started without a prior passing draft ci run visible on that head in this window; `
        : '';
      findings.push(`${pullRequest} started ${runs.length} whole-catalogue ci runs (budget ${budgets.largeRunsPerPullRequest}): ${detail}wait for draft ci and quality checks to pass before marking ready, convert to draft before pushing fixes, or review any full-ci override.`);
    }
  }
  const total = usage.largeRuns.reduce((sum, { runs }) => sum + runs.length, 0);
  if (total > budgets.largeRuns) {
    findings.push(`${total} whole-catalogue pull request ci runs (budget ${budgets.largeRuns}): read each run's app-plan summary for the file that selects every app.`);
  }
  return findings;
}

export function usageMarkdown(usage, findings, { since, until }) {
  const lines = [`## CI usage, ${since} to ${until}`, '', `${usage.runs} workflow runs. Minutes are run wall time, not runner minutes: a run with parallel jobs uses more.`, ''];
  lines.push(findings.length ? '### Over budget' : '### Inside every budget', '', ...findings.map((finding) => `- ${finding}`), '');
  lines.push('### Whole-catalogue pull request ci runs', '');
  if (!usage.largeRuns.length) lines.push('None.');
  for (const { pullRequest, runs } of usage.largeRuns) {
    lines.push(`- ${pullRequest}: ${runs.map((run) => `run ${run.id} ${run.sha} (${run.jobs} jobs, ${run.wallMinutes} min, ${run.conclusion})`).join(', ')}`);
  }
  lines.push('', '### Workflows per push to main (besides ci and the deploy)', '');
  if (!usage.pushes.length) lines.push('None.');
  for (const { sha, workflows } of usage.pushes.slice(0, 10)) lines.push(`- ${sha}: ${workflows.length} (${workflows.slice(0, 6).join(', ')}${workflows.length > 6 ? ', ...' : ''})`);
  lines.push('', '### Workflows by wall time', '', '| Workflow | Event | Runs | Did work | Cancelled | Wall minutes |', '| --- | --- | --- | --- | --- | --- |');
  for (const row of usage.byWorkflow.slice(0, 25)) lines.push(`| ${row.workflow} | ${row.event} | ${row.runs} | ${row.worked} | ${row.cancelled} | ${row.wallMinutes} |`);
  return `${lines.join('\n')}\n`;
}
