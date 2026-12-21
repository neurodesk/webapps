import { FULL_CI_LABEL, FULL_PLAN_JOB, fullPlanCandidates, fullPlanDecision, ofPullRequest } from './ci-usage.mjs';
import { jobOutcomes, listPullRequestRuns, mapLimited, pullRequestLabels } from './github-actions.mjs';

// The pull request a `pull_request` event names, as fullPlanDecision matches runs.
export function eventPullRequest(event) {
  const pullRequest = event.pull_request;
  return { number: pullRequest.number, repository: pullRequest.head.repo?.full_name, branch: pullRequest.head.ref, head: pullRequest.head.sha };
}

// This controls when to spend runners. It never authorizes reuse of a
// result. verify-draft still checks trust, base, merge and input fingerprints.
function draftCi(jobs) {
  return jobs.some((job) => job.name === 'workspace-contracts' && job.conclusion === 'success'
    && job.steps?.some((step) => step.conclusion === 'success' && /^Check draft validation \(draft, [0-9a-f]{40}\)$/.test(step.name)));
}

function draftQuality(jobs) {
  const passed = (name) => jobs.some((job) => job.name === name && job.conclusion === 'success');
  return ['correctness', 'unused-code', 'dependencies'].every(passed)
    && jobs.some((job) => job.name === 'mutation' && job.conclusion === 'skipped');
}

async function passedDraft(pullRequest, workflow, evidence, runId) {
  const runs = await listPullRequestRuns({ branch: pullRequest.branch, head: pullRequest.head, workflow });
  for (const run of runs) {
    if (run.id === runId || run.head_sha !== pullRequest.head || !ofPullRequest(run, pullRequest)
      || run.event !== 'pull_request' || run.status !== 'completed' || run.conclusion !== 'success') continue;
    const jobs = await jobOutcomes(run.id, (rows) => evidence(rows) || rows.some((job) => job.name === FULL_PLAN_JOB && job.conclusion === 'success'));
    if (evidence(jobs)) return true;
  }
  return false;
}

// Whether a ready pull request is over its full-plan budget, read live from
// the Actions API and its labels, so a re-run sees a label added since. The
// `ci` planner passes its own `runId`; a native workflow's gate passes
// `excludeHead`, leaving out every `ci` run of the commit it tests, so it
// withholds only where that commit's `ci` run withholds too.
export async function fullPlanBudget({ pullRequest, runId, excludeHead, broad, now = new Date().toISOString() }) {
  const labels = await pullRequestLabels(pullRequest.number);
  if (labels.includes(FULL_CI_LABEL)) return fullPlanDecision({ runs: [], jobs: new Map(), pullRequest, labels, now });
  const runs = await listPullRequestRuns({ branch: pullRequest.branch, since: new Date(Date.parse(now) - 24 * 3600e3) });
  const candidates = fullPlanCandidates(runs, now)
    .filter((run) => run.id !== runId && run.head_sha !== excludeHead && ofPullRequest(run, pullRequest));
  // A broad draft and a ready run can have the same app-plan marker.
  // Look for the ready-only job, including on later pages.
  const enough = (rows) => rows.some((job) => job.name === FULL_PLAN_JOB && ['success', 'skipped'].includes(job.conclusion));
  const outcomes = await mapLimited(candidates, 6, (run) => jobOutcomes(run.id, enough));
  const decision = fullPlanDecision({
    runs,
    jobs: new Map(candidates.map((run, index) => [run.id, outcomes[index]])),
    pullRequest,
    runId,
    excludeHead,
    labels,
    now,
  });
  if (decision.withheld || !broad) return decision;
  if (!/^[0-9a-f]{40}$/.test(pullRequest.head)) throw new Error('unknown pull request head');
  for (const [workflow, evidence] of [['ci.yml', draftCi], ['quality.yml', draftQuality]]) {
    if (!await passedDraft(pullRequest, workflow, evidence, runId)) {
      return { withheld: true, reason: `missing successful draft ${workflow} for head ${pullRequest.head.slice(0, 9)}` };
    }
  }
  return decision;
}
