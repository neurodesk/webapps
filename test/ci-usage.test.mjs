import assert from 'node:assert/strict';
import test from 'node:test';
import { BUDGETS, budgetFindings, FULL_CI_LABEL, FULL_PLAN_JOB, fullPlanDecision, fullPlanRun, largeRunCandidates, LARGE_RUN_JOBS, summarizeUsage, usageMarkdown } from '../scripts/lib/ci-usage.mjs';

let next = 1;
const run = (fields) => {
  const minutes = fields.minutes ?? 30;
  return {
    id: next++,
    name: 'ci',
    event: 'pull_request',
    conclusion: 'success',
    head_branch: 'feature',
    head_sha: `${String(next).padStart(9, '0')}abcdef`,
    created_at: '2026-11-10T10:00:00Z',
    run_started_at: '2026-11-10T10:00:00Z',
    updated_at: new Date(Date.parse('2026-11-10T10:00:00Z') + minutes * 60e3).toISOString(),
    ...fields,
  };
};
const usageOf = (runs, jobs = LARGE_RUN_JOBS) => summarizeUsage(runs, new Map(largeRunCandidates(runs).map((each) => [each.id, jobs])));

test('a pull request that repeats whole-catalogue runs is over budget', () => {
  const allowed = Array.from({ length: BUDGETS.largeRunsPerPullRequest }, () => run({}));
  assert.deepEqual(budgetFindings(usageOf(allowed)), []);
  // A run cancelled by the next push still used its runners until then.
  const findings = budgetFindings(usageOf([...allowed, run({ conclusion: 'cancelled' })]));
  assert.equal(findings.length, 1);
  assert.match(findings[0], /^feature started 3 whole-catalogue ci runs \(budget 2\)/);
});

test('small, draft-tier and skipped ci runs do not count as whole-catalogue runs', () => {
  const runs = Array.from({ length: 5 }, () => run({}));
  assert.deepEqual(budgetFindings(usageOf(runs, LARGE_RUN_JOBS - 1)), []);
  const quick = [run({ minutes: 1 }), run({ conclusion: 'skipped' }), run({ event: 'push', head_branch: 'main' })];
  assert.deepEqual(largeRunCandidates(quick), []);
});

test('many pull requests selecting every app are over the total budget', () => {
  const runs = Array.from({ length: BUDGETS.largeRuns + 1 }, (_, index) => run({ head_branch: `feature-${index}` }));
  const findings = budgetFindings(usageOf(runs));
  assert.equal(findings.length, 1);
  assert.match(findings[0], new RegExp(`^${BUDGETS.largeRuns + 1} whole-catalogue pull request ci runs`));
});

test('a run still going when the report is made counts up to then', () => {
  const until = '2026-11-10T12:00:00Z';
  const running = run({ status: 'in_progress', conclusion: null, updated_at: '2026-11-10T10:00:05Z' });
  const runs = [run({ status: 'completed' }), run({ status: 'completed' }), running];
  const usage = summarizeUsage(runs, new Map(largeRunCandidates(runs, until).map((each) => [each.id, LARGE_RUN_JOBS])), until);
  assert.match(budgetFindings(usage)[0], /^feature started 3 whole-catalogue ci runs/);
  assert.deepEqual(usage.largeRuns[0].runs.at(-1), { id: running.id, sha: running.head_sha.slice(0, 9), conclusion: 'in_progress', jobs: LARGE_RUN_JOBS, wallMinutes: 120, withoutPriorPassingRun: true });
  // One that only just started has done no work yet.
  assert.deepEqual(largeRunCandidates([run({ status: 'queued', conclusion: null, run_started_at: '2026-11-10T11:59:00Z' })], until), []);
});

test('over-budget findings report whole-catalogue runs started without a prior passing draft ci run on that head', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);
  const draftPass = run({ head_sha: shaA, head_repository: 'neurodesk/webapps', pull_requests: [996], created_at: '2026-11-10T09:00:00Z', run_started_at: '2026-11-10T09:00:00Z', updated_at: '2026-11-10T09:08:00Z', conclusion: 'success' });
  const draftCancelled = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T10:00:00Z', run_started_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:00:30Z', conclusion: 'cancelled' });
  const draftFailed = run({ head_sha: shaC, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T11:00:00Z', run_started_at: '2026-11-10T11:00:00Z', updated_at: '2026-11-10T11:06:00Z', conclusion: 'failure' });
  // Empty pull_requests on the ready run still matches the draft pass via head_repository + head_branch.
  const readyA = run({ head_sha: shaA, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T09:10:00Z', run_started_at: '2026-11-10T09:10:00Z', updated_at: '2026-11-10T10:40:00Z', conclusion: 'success' });
  const readyB = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T10:00:20Z', run_started_at: '2026-11-10T10:00:20Z', updated_at: '2026-11-10T11:30:00Z', conclusion: 'success' });
  const readyC = run({ head_sha: shaC, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T11:10:00Z', run_started_at: '2026-11-10T11:10:00Z', updated_at: '2026-11-10T12:40:00Z', conclusion: 'success' });
  const counts = new Map([
    [draftPass.id, 10],
    [draftCancelled.id, 1],
    [draftFailed.id, 10],
    [readyA.id, LARGE_RUN_JOBS],
    [readyB.id, LARGE_RUN_JOBS],
    [readyC.id, LARGE_RUN_JOBS],
  ]);
  const usage = summarizeUsage([draftPass, draftCancelled, draftFailed, readyA, readyB, readyC], counts);
  assert.deepEqual(usage.largeRuns[0].runs.map((each) => each.withoutPriorPassingRun), [false, true, true]);
  const [finding] = budgetFindings(usage);
  assert.match(finding, /^neurodesk\/webapps:feature started 3 whole-catalogue ci runs \(budget 2\): 2 of 3 started without a prior passing draft ci run visible on that head in this window;/);

  // Re-readying the same head after a passing whole-catalogue run does not count as draft validation.
  const secondReadyB = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T12:00:00Z', run_started_at: '2026-11-10T12:00:00Z', updated_at: '2026-11-10T13:30:00Z', conclusion: 'success' });
  const sameHead = summarizeUsage([readyB, secondReadyB], new Map([[readyB.id, LARGE_RUN_JOBS], [secondReadyB.id, LARGE_RUN_JOBS]]));
  assert.deepEqual(sameHead.largeRuns[0].runs.map((each) => each.withoutPriorPassingRun), [true, true]);

  // Distinct known PR numbers on the same branch/SHA do not satisfy each other.
  const otherPrDraft = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [995], created_at: '2026-11-10T09:00:00Z', run_started_at: '2026-11-10T09:00:00Z', updated_at: '2026-11-10T09:08:00Z', conclusion: 'success' });
  const thisPrReady = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [996], created_at: '2026-11-10T09:10:00Z', run_started_at: '2026-11-10T09:10:00Z', updated_at: '2026-11-10T10:40:00Z', conclusion: 'success' });
  const distinctPrs = summarizeUsage([otherPrDraft, thisPrReady], new Map([[otherPrDraft.id, 10], [thisPrReady.id, LARGE_RUN_JOBS]]));
  assert.deepEqual(distinctPrs.largeRuns[0].runs.map((each) => each.withoutPriorPassingRun), [true]);

  // When every whole-catalogue run followed a passing draft run on its head, omit the missing-draft clause.
  const passB = run({ head_sha: shaB, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T09:50:00Z', run_started_at: '2026-11-10T09:50:00Z', updated_at: '2026-11-10T09:58:00Z', conclusion: 'success' });
  const passC = run({ head_sha: shaC, head_repository: 'neurodesk/webapps', pull_requests: [], created_at: '2026-11-10T11:00:00Z', run_started_at: '2026-11-10T11:00:00Z', updated_at: '2026-11-10T11:08:00Z', conclusion: 'success' });
  const allValidated = summarizeUsage([draftPass, passB, passC, readyA, readyB, readyC], new Map([[draftPass.id, 10], [passB.id, 10], [passC.id, 10], [readyA.id, LARGE_RUN_JOBS], [readyB.id, LARGE_RUN_JOBS], [readyC.id, LARGE_RUN_JOBS]]));
  assert.deepEqual(allValidated.largeRuns[0].runs.map((each) => each.withoutPriorPassingRun), [false, false, false]);
  const [validatedFinding] = budgetFindings(allValidated);
  assert.doesNotMatch(validatedFinding, /without a prior passing draft ci run/);
  assert.match(validatedFinding, /^neurodesk\/webapps:feature started 3 whole-catalogue ci runs \(budget 2\): wait for draft ci and quality checks to pass/);
});

test('pull requests are told apart by number, and forks by repository', () => {
  const fork = (owner) => run({ head_branch: 'main', head_repository: `${owner}/webapps`, pull_requests: [] });
  assert.deepEqual(budgetFindings(usageOf([fork('ada'), fork('grace'), fork('alan')])), []);
  assert.match(budgetFindings(usageOf([fork('ada'), fork('ada'), fork('ada')]))[0], /^ada\/webapps:main started 3/);
  // The same pull request after its branch was renamed.
  const renamed = ['one', 'two', 'three'].map((head_branch) => run({ head_branch, head_repository: 'neurodesk/webapps', pull_requests: [788] }));
  assert.match(budgetFindings(usageOf(renamed))[0], /^#788 started 3/);
});

test('a release that runs most native workflows is listed, not over budget', () => {
  const push = (name, fields = {}) => run({ name, event: 'push', head_branch: 'main', head_sha: 'aaaaaaaaa1234', ...fields });
  const usage = usageOf([...Array.from({ length: 40 }, (_, index) => push(`native-${index}`)), push('ci'), push('gated-out', { minutes: 1 })]);
  assert.deepEqual(budgetFindings(usage), []);
  assert.equal(usage.pushes[0].workflows.length, 40);
  assert.match(usageMarkdown(usage, [], { since: 'a', until: 'b' }), /- aaaaaaaaa: 40 \(/);
});

test('the report lists the runs behind each finding', () => {
  const runs = [run({}), run({}), run({ conclusion: 'cancelled' })];
  const usage = usageOf(runs);
  const text = usageMarkdown(usage, budgetFindings(usage), { since: 'a', until: 'b' });
  assert.match(text, /### Over budget\n\n- feature started 3/);
  assert.match(text, new RegExp(`- feature: .*run ${runs[2].id} ${runs[2].head_sha.slice(0, 9)} \\(100 jobs, 30 min, cancelled\\)`));
  assert.match(text, /\| ci \| pull_request \| 3 \| 3 \| 1 \| 90 \|/);
  assert.match(usageMarkdown(usageOf([]), [], { since: 'a', until: 'b' }), /### Inside every budget/);
});

// A run's jobs: a partial full plan runs the marker; a whole-catalogue run, from before the marker, many jobs.
// GitHub lists a job its `if` skipped too: a draft run lists the marker as skipped.
const ran = (names) => names.map((name) => ({ name, conclusion: 'success' }));
const marked = ran(['app-plan', FULL_PLAN_JOB, 'app-tests (calmar)']);
const wholeCatalogue = ran(Array.from({ length: LARGE_RUN_JOBS }, (_, index) => `browser-e2e (${index})`));
const draftTier = [...ran(['app-plan', 'app-tests (calmar)', 'browser-e2e (calmar)']), { name: FULL_PLAN_JOB, conclusion: 'skipped' }];

test('a ready pull request gets the full plan until its earlier full-plan runs fill the budget', () => {
  const now = '2026-11-10T12:00:00Z';
  const mine = (fields = {}) => run({ head_repository: 'neurodesk/webapps', pull_requests: [814], ...fields });
  const decide = (runs, fields = {}) => fullPlanDecision({
    runs,
    jobs: new Map(runs.map((each) => [each.id, each.names ?? marked])),
    pullRequest: { number: 814, repository: 'neurodesk/webapps', branch: 'feature' },
    runId: fields.runId ?? -1,
    labels: fields.labels ?? [],
    now,
  });
  const allowed = Array.from({ length: BUDGETS.fullPlansPerPullRequest - 1 }, () => mine());
  assert.equal(decide(allowed).withheld, false);
  // A partial plan counts as much as a whole-catalogue one, and a run cancelled by the next push still used its runners.
  const spent = [...allowed, mine({ conclusion: 'cancelled', names: wholeCatalogue })];
  const decision = decide(spent);
  assert.equal(decision.withheld, true);
  assert.match(decision.reason, /^#814 already started 2 full-plan ci runs in 24 hours \(budget 2\)$/);
  // Whole-catalogue runs are full-plan runs, so the report never sees more than the budget for this pull request.
  assert.ok(fullPlanRun(wholeCatalogue));
  assert.ok(BUDGETS.fullPlansPerPullRequest <= BUDGETS.largeRunsPerPullRequest);
  assert.deepEqual(budgetFindings(usageOf(spent)), []);
  assert.equal(decide(spent, { labels: ['bug', FULL_CI_LABEL] }).withheld, false);
});

test('the budget counts only this pull request\'s earlier full-plan runs', () => {
  const now = '2026-11-10T12:00:00Z';
  const decide = (runs, { runId = -1, excludeHead } = {}) => fullPlanDecision({
    runs, jobs: new Map(runs.map((each) => [each.id, each.names ?? marked])), pullRequest: { number: 827, repository: 'neurodesk/webapps', branch: 'feature' }, runId, excludeHead, labels: [], now,
  });
  const mine = (fields = {}) => run({ head_repository: 'neurodesk/webapps', pull_requests: [827], ...fields });
  assert.equal(decide([mine({ names: draftTier }), mine({ names: wholeCatalogue.slice(1) })]).withheld, false, 'draft-tier runs, whose marker was skipped, and runs that withheld the plan');
  // A run cancelled while planning lists the marker as cancelled; a run cancelled later had a successful marker.
  const cancelledPlanning = [{ name: 'app-plan', conclusion: 'cancelled' }, { name: FULL_PLAN_JOB, conclusion: 'cancelled' }];
  assert.equal(decide([mine({ conclusion: 'cancelled', names: cancelledPlanning }), mine({ conclusion: 'cancelled', names: cancelledPlanning })]).withheld, false, 'runs cancelled while planning');
  const fast = (names) => mine({ minutes: 1, conclusion: 'cancelled', names });
  assert.equal(decide([fast(marked), fast(marked)]).withheld, true, 'two quick cancellations after the full-plan marker');
  assert.equal(decide([fast(marked), fast(cancelledPlanning)]).withheld, false, 'cancelled before expansion');
  const skippedCatalogue = [...wholeCatalogue.slice(1), { name: 'full-plan-withheld', conclusion: 'skipped' }];
  assert.equal(decide([mine({ names: skippedCatalogue }), mine({ names: skippedCatalogue })]).withheld, false, 'skipped jobs do not make a run whole-catalogue');
  assert.equal(decide([mine({ names: undefined }), mine({ names: wholeCatalogue })]).withheld, true);
  assert.equal(decide([mine({ minutes: 1 }), mine({ conclusion: 'skipped' })]).withheld, false, 'runs that did no work');
  assert.equal(decide([mine({ pull_requests: [826] }), mine({ pull_requests: [826] })]).withheld, false, 'another pull request');
  // A fork's runs list no pull request; its branch name alone does not make them this pull request's.
  const fork = () => run({ head_repository: 'ada/webapps', pull_requests: [] });
  assert.equal(decide([fork(), fork()]).withheld, false, 'a fork with the same branch');
  // GitHub empties the list on a merged pull request's runs; the head branch still ties them to it.
  assert.equal(decide([mine({ pull_requests: [] }), mine({ pull_requests: [] })]).withheld, true, 'runs listing no pull request');
  const current = mine();
  assert.equal(decide([mine(), current], { runId: current.id }).withheld, false, 'the run deciding is not one of its earlier runs');
  // A native workflow's gate leaves out every ci run of the commit it tests, so it never withholds where ci does not.
  const tested = mine();
  assert.equal(decide([mine(), tested, mine({ head_sha: tested.head_sha })], { excludeHead: tested.head_sha }).withheld, false, 'runs of the commit being tested');
  assert.equal(decide([mine(), tested], { runId: tested.id + 1 }).withheld, true);
});

test('whole-catalogue planner step counts below the historical threshold only when it ran', () => {
  const plan = (conclusion) => [{ name: 'app-plan', conclusion: 'success', steps: [{ name: 'Whole catalogue selected', conclusion }] }];
  assert.equal(fullPlanRun(plan('success')), true);
  assert.equal(fullPlanRun([...plan('success'), ...wholeCatalogue, { name: FULL_PLAN_JOB, conclusion: 'skipped' }]), false, 'a broad draft does not spend a ready slot');
  assert.equal(fullPlanRun(plan('skipped')), false);
  assert.equal(fullPlanRun([...plan('skipped'), ...wholeCatalogue]), false);
  assert.equal(fullPlanRun([...plan('cancelled'), ...wholeCatalogue]), true);
  assert.equal(fullPlanRun([...plan('skipped'), { name: FULL_PLAN_JOB, conclusion: 'success' }]), true);
  const runs = [run({}), run({}), run({})];
  assert.deepEqual(budgetFindings(usageOf(runs, { count: 150, whole: false })), []);
  assert.equal(budgetFindings(usageOf(runs, { count: 30, whole: true })).length, 1);
});
