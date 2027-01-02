// Whether the CI got cheaper and faster: the measures of one day of workflow
// runs, from the run and job records the daily usage report already lists
// (scripts/ci-usage-report.mjs). Every function here is pure; the definitions
// are in docs/quality/ci-development-tiers.md, "Daily measures".
//
// Jobs are classified by one table, WORKFLOWS. A workflow or a `ci` job the
// table does not name is `unclassified`, and the report lists it, so a rename
// shows up instead of counting as zero. test/ci-measures.test.mjs requires an
// entry for every workflow file and every job of ci.yml.
import { deploymentTimings, verifiedAt } from './ci-deployments.mjs';
import { percentile } from './ci-minutes.mjs';
import { catalogueSelected, LARGE_RUN_JOBS, ofPullRequest, PLAN_JOBS } from './ci-usage.mjs';
import { isDispatcher } from './native-dispatcher.mjs';

// What a job spends its runner on.
//   plan: decides what to run (planner, gate, plan marker); tests nothing
//   fixed: the baseline group the fixed-job share is measured against, the
//     jobs that tested every ci run on 16-18 November: workspace-contracts,
//     which still does, and homepage-easter-egg, which still runs on every
//     push, nightly and dispatch, and which a pull request skips only when
//     every changed path lies in a tree it cannot read.
//   app: tests the apps the plan selected
//   site: builds and checks the composite site
//   test: a test job of another workflow
//   deliver: deploys, publishes, releases or syncs
//   report: reports on other runs
const ROLES = Object.freeze(['plan', 'fixed', 'app', 'site', 'test', 'deliver', 'report', 'unclassified']);
const TESTED_NOTHING = new Set(['plan', 'report']);

// The jobs of ci.yml, by job id. A job of the `ci` workflow not listed here is
// unclassified. The two `-extra` jobs, replaced by the batches, stay while the
// daily report can still list their runs.
const CI_JOBS = Object.freeze({
  ...Object.fromEntries(PLAN_JOBS.map((name) => [name, 'plan'])),
  'workspace-contracts': 'fixed',
  'package-tests': 'fixed',
  'homepage-easter-egg': 'fixed',
  'app-tests': 'app',
  'app-tests-batch': 'app',
  'app-tests-extra': 'app',
  'browser-e2e': 'app',
  'browser-e2e-batch': 'app',
  'browser-e2e-extra': 'app',
  'browser-e2e-gpu': 'app',
  'composite-site': 'site',
  publish: 'deliver',
  'site-runtime': 'site',
  'site-audit': 'site',
  'site-e2e': 'site',
  'site-mobile': 'site',
  'site-webmcp-interaction': 'site',
  'site-catalog': 'site',
  'processing-workflows': 'site',
  'example-cache-retention': 'site',
  'turbo-cache-retention': 'site',
  'agent-interactions': 'site',
});

// The ci jobs a pull request run starts only once the pull request is ready
// for review. Historical ready runs that selected neither the site nor more
// than their draft plan have no marker. The final check covers these now.
export const READY_ONLY_CI_JOBS = Object.freeze(['webapps-ci', 'full-plan', 'full-plan-withheld', 'composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog']);

// The workflow that puts the catalogue sites live, by name and file.
export const DEPLOY_WORKFLOW = Object.freeze({ name: 'deploy-github-pages', file: 'deploy-pages.yml' });

// Every workflow by its `name:`. In a `test` workflow the reusable gate's jobs
// (`gate / decide`) plan and every other job tests. A workflow removed from the
// tree keeps its entry while the daily report can still list its runs:
// code-quality, dependency-quality, mutation-quality, unused-code (now quality)
// and the two workflow_run reporters (now workflow failure reports).
const TEST = 'test';
const QUALITY_JOBS = Object.freeze({
  'webapps-quality': 'plan',
  'quality-inactive': 'plan',
  correctness: TEST,
  'unused-code': TEST,
  dependencies: TEST,
  mutation: TEST,
  'mutation-full': TEST,
  maintainability: 'report',
});
export const WORKFLOWS = Object.freeze({
  ci: CI_JOBS,
  'main-ci': { build: 'site', 'main-broken': 'report', checks: 'plan', publish: 'deliver' },
  'ants-denoise-native': TEST,
  'ants-native': TEST,
  'aria-report-native': TEST,
  'asl-perfusion-native': TEST,
  'aurora-native': TEST,
  'b1-b0-mapping-native': TEST,
  'bison-native': TEST,
  'brain-extraction-native': TEST,
  'brain2print-native': TEST,
  'brainchomp-native': TEST,
  'brainchop-native': TEST,
  'brainqcnet-native': TEST,
  'browserqc-native': TEST,
  'calcium-imaging-native': TEST,
  'calmar-native': TEST,
  'catalog-validation': TEST,
  'cardiac-cine-native': TEST,
  'carotid-flow-native': TEST,
  'cartilage-t1rho-native': TEST,
  'cellpose-native': TEST,
  'cest-mri-native': TEST,
  'code-quality': TEST,
  'compute-server-native': TEST,
  'coverage-qc-native': TEST,
  'dce-mri-native': TEST,
  'deconvolution-native': TEST,
  'deface-native': TEST,
  'degibbs-native': TEST,
  'denoise-native': TEST,
  'dependency-quality': TEST,
  'derm-compare-native': TEST,
  'dermoscope-native': TEST,
  'dermvit-native': TEST,
  'desktop-source-approval': TEST,
  'dicompare-native': TEST,
  'disconnectome-native': TEST,
  'dixon-fat-native': TEST,
  'dsc-mri-native': TEST,
  'dwi-native': TEST,
  'dwi2trx-native': TEST,
  'dwicorrect-native': TEST,
  'dwidenoise-native': TEST,
  'easy-mp2rage-native': TEST,
  'edgereg-native': TEST,
  'elastix-native': TEST,
  'emg-explorer-native': TEST,
  'expression-de-native': TEST,
  'fastq-qc-native': TEST,
  'fireants-native': TEST,
  'flim-phasor-native': TEST,
  'frap-kinetics-native': TEST,
  'gliomoda-native': TEST,
  'greedy-native': TEST,
  'hippunfold-native': TEST,
  'histo2mri-native': TEST,
  'hmc-native': TEST,
  'hmc-registration': TEST,
  'interval-tools-native': TEST,
  'ivim-dki-native': TEST,
  'laynii-native': TEST,
  'laynii-wasm-source': TEST,
  'lcmodel-native': TEST,
  'lightsheet-atlas-native': TEST,
  'limbstack-native': TEST,
  'lst-ai-native': TEST,
  'lung-ct-densitometry-native': TEST,
  'microct-bone-native': TEST,
  'microscope-qc-native': TEST,
  'mri2vid-native': TEST,
  'mt-mri-native': TEST,
  'musclemap-native': TEST,
  'musclemap-parity': TEST,
  'mutation-quality': TEST,
  'myelin-water-native': TEST,
  'n4-native': TEST,
  'n4-wasm-source': TEST,
  native: TEST,
  'native-nifti': TEST,
  'native-publish': TEST,
  'nesvor-real-validation': TEST,
  neuroflow: TEST,
  'neuromorph-native': TEST,
  'niimath-native': TEST,
  'noddi-native': TEST,
  'node-cli': TEST,
  'node-drivers': TEST,
  'omezarr-convert-native': TEST,
  'openads-native': TEST,
  'pc-flow-native': TEST,
  'pet-kinetics-native': TEST,
  'petpvc-native': TEST,
  'plasmid-verify-native': TEST,
  'qiba-msk-native': TEST,
  'qsmbly-native': TEST,
  quality: QUALITY_JOBS,
  'r2star-iron-native': TEST,
  'read-mapper-native': TEST,
  'samsrf-native': TEST,
  'sct-full-tests': TEST,
  'sdc-native': TEST,
  'sdc-registration-gate': TEST,
  'seedseg-native': TEST,
  'skin-chromophore-native': TEST,
  'spinalcordtoolbox-native': TEST,
  'spot-detection-native': TEST,
  'stardist-native': TEST,
  'structure-tensor-native': TEST,
  standalone: TEST,
  'standalone-links': TEST,
  'stitching-native': TEST,
  'syncro-native': TEST,
  'synthseg-native': TEST,
  'synthseg-portable': TEST,
  'synthsr-native': TEST,
  't1-mapping-native': TEST,
  't2-mapping-native': TEST,
  'topofit-native': TEST,
  'totalsegmentator-native': TEST,
  'tumor-kinetics-native': TEST,
  'tumour-report-native': TEST,
  'unused-code': TEST,
  'variant-effects-native': TEST,
  'vcf-inspect-native': TEST,
  'vesselboost-native': TEST,
  'vesselcharter-native': TEST,
  'white-matter-lesions-native': TEST,
  'windows-signing-policy': TEST,
  'wound-planimetry-native': TEST,
  'deploy-github-pages': 'deliver',
  'Deploy ENGG1001': 'deliver',
  'publish-sites': 'deliver',
  'deploy-vessel-surfer-leaderboard': 'deliver',
  'release-apps': 'deliver',
  renovate: Object.freeze({ validate: TEST, renovate: 'deliver' }),
  'scanner-catalog': 'deliver',
  'standalone-catalog': 'deliver',
  'upstream sync': 'deliver',
  'CALMaR knowledge-base sync': 'deliver',
  'beads-pr-worker': 'deliver',
  'beads-reconcile': 'deliver',
  'Apple notarization alert': 'report',
  'CI approval report': 'report',
  'ci-usage': 'report',
  'ci-usage-snapshot': 'report',
  'scheduled workflow failure reports': 'report',
  'unused-code-triage': 'report',
  'workflow failure reports': 'report',
});

// A gate's job, also inside a workflow native.yml calls (`bison-native / gate / decide`).
const GATE_JOB = /(?:^| \/ )gate( \/ |$)/;
// A job's name without its matrix values: `app-tests (calmar, calmar)` is `app-tests`.
const jobKind = (name) => name.replace(/ \(.*$/, '');

export function workflowRole(workflow) {
  if (Object.hasOwn(WORKFLOWS, workflow)) return WORKFLOWS[workflow];
  if (isDispatcher(workflow)) return TEST;
  return undefined;
}

export const isCi = (name) => name === 'ci' || name === 'main-ci';

export function jobRole(workflow, jobName) {
  if (workflow === 'main-ci' && jobName.startsWith('checks / ')) return jobRole('ci', jobName.slice('checks / '.length));
  if (isCi(workflow) && jobName.startsWith('publish / ')) return CI_JOBS.publish;
  const entry = workflowRole(workflow);
  if (entry === undefined) return 'unclassified';
  if (typeof entry === 'object') return Object.hasOwn(entry, jobKind(jobName)) ? entry[jobKind(jobName)] : 'unclassified';
  if (entry === TEST && GATE_JOB.test(jobName)) return 'plan';
  return entry;
}

const ran = (jobs = []) => jobs.filter((job) => tookRunner(job) && job.started_at);
const codeQL = (run) => run.path === 'dynamic/github-code-scanning/codeql';
const dependabotGraph = (run) => run.path === 'dynamic/dependabot/update-graph';
const managedRunRole = (run) => (codeQL(run) ? 'test' : dependabotGraph(run) ? 'report' : null);
// GitHub gives a job it cancelled before a runner took it a start time too;
// only a runner shows that the job ran.
const tookRunner = (job) => job.conclusion !== 'skipped' && Boolean(job.runner_name);

// GitHub can give a carried result a new job ID on a partial re-run. Count
// its original execution, even if the later attempt was returned first.
// Never collapse similar matrix legs from one attempt or unfinished work.
export function uniqueJobExecutions(jobs) {
  const first = new Map();
  const keys = jobs.map((job) => {
    if (!Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1 || !tookRunner(job)
      || !job.started_at || !job.completed_at || !job.conclusion) return null;
    const key = JSON.stringify([job.name, job.runner_name, job.started_at, job.completed_at, job.conclusion]);
    first.set(key, Math.min(first.get(key) ?? Infinity, job.run_attempt));
    return key;
  });
  return jobs.filter((job, index) => keys[index] === null || job.run_attempt === first.get(keys[index]));
}

// A job's runner minutes; one still running counts up to `now`.
function jobMinutes(job, now) {
  if (!tookRunner(job) || !job.started_at) return 0;
  const end = job.completed_at ? Date.parse(job.completed_at) : Date.parse(now);
  const minutes = (end - Date.parse(job.started_at)) / 60000;
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

const sumMinutes = (jobs, now) => jobs.reduce((sum, job) => sum + jobMinutes(job, now), 0);
const minutesBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 60000;
const round = (value) => (value === null ? null : Math.round(value));
const stats = (values) => ({ count: values.length, median: round(percentile(values, 0.5)), p90: round(percentile(values, 0.9)), max: round(values.length ? Math.max(...values) : null) });

// A pull request ci run is `whole` when it ran most of the catalogue, `ready`
// when a ready-only job took a runner and `draft` otherwise. A cancelled run
// whose ready-only jobs were neither skipped nor given a runner is `unknown`:
// a run cancelled while planning cancels them whatever its plan.
export function ciPullRequestTier(jobs = [], conclusion = 'success') {
  const listed = jobs.filter((job) => job.conclusion !== 'skipped');
  const counts = new Map();
  for (const job of listed) {
    if (!PLAN_JOBS.includes(job.name)) counts.set(job.run_attempt, (counts.get(job.run_attempt) ?? 0) + 1);
  }
  if (catalogueSelected(listed) ?? [...counts.values()].some((count) => count >= LARGE_RUN_JOBS)) return 'whole';
  const markers = listed.filter((job) => READY_ONLY_CI_JOBS.includes(jobKind(job.name)));
  if (markers.some(tookRunner)) return 'ready';
  return conclusion === 'cancelled' && markers.length ? 'unknown' : 'draft';
}

const ciPullRequestRuns = (runs) => runs.filter((run) => run.name === 'ci' && run.event === 'pull_request');

// Of the job minutes of pull request ci runs, the share in plan and fixed jobs, per tier.
export function fixedJobShare(runs, jobs, now) {
  const tiers = Object.fromEntries(['draft', 'ready', 'whole', 'unknown', 'all'].map((tier) => [tier, { runs: 0, minutes: 0, fixedMinutes: 0 }]));
  for (const run of ciPullRequestRuns(runs)) {
    const list = jobs.get(run.id) ?? [];
    const fixed = list.filter((job) => ['plan', 'fixed'].includes(jobRole('ci', job.name)));
    for (const tier of [ciPullRequestTier(list, run.conclusion), 'all']) {
      tiers[tier].runs += 1;
      tiers[tier].minutes += sumMinutes(list, now);
      tiers[tier].fixedMinutes += sumMinutes(fixed, now);
    }
  }
  return Object.fromEntries(Object.entries(tiers).map(([tier, row]) => [tier, { runs: row.runs, minutes: Math.round(row.minutes), fixedMinutes: Math.round(row.fixedMinutes), share: row.minutes ? row.fixedMinutes / row.minutes : null }]));
}

// Minutes from the start of the latest attempt to completion of the ready
// pull request ci runs that finished green, apart for runs that tested most
// of the catalogue. A re-run hours later counts from the re-run.
export function readyToGreen(runs, jobs, { includeRetries = false } = {}) {
  const walls = { ready: [], whole: [] };
  for (const run of ciPullRequestRuns(runs)) {
    if (run.conclusion !== 'success') continue;
    const tier = ciPullRequestTier(jobs.get(run.id), run.conclusion);
    if (Object.hasOwn(walls, tier)) walls[tier].push(minutesBetween(includeRetries ? run.created_at : run.run_started_at ?? run.created_at, run.updated_at));
  }
  return { ready: stats(walls.ready), whole: stats(walls.whole) };
}

// Include failed attempts even when the latest attempt went green.
export function ciFailures(runs, jobs) {
  const counts = new Map();
  for (const run of runs.filter((each) => isCi(each.name))) {
    for (const job of ran(jobs.get(run.id))) {
      if (!['failure', 'timed_out', 'success'].includes(job.conclusion)) continue;
      const name = job.name.replace(/^checks \/ /, '');
      const row = counts.get(name) ?? { name, failures: 0, attempts: 0 };
      row.attempts++;
      if (job.conclusion !== 'success') row.failures++;
      counts.set(row.name, row);
    }
  }
  return [...counts.values()].filter((row) => row.failures).sort((a, b) => b.failures - a.failures);
}

// Minutes from each push to main to the completion of the first successful
// deploy on main of that commit or a later one. Pushes are the commits of the
// window's push runs on main, at their first run's creation. `deploys` may
// reach past the window. A deploy on main runs main's head when it is
// created, so a deploy of a commit the pushes do not name covers the pushes
// created before it; one created in the same second may not have seen the push.
export function mergeToLive(runs, deploys, jobs = new Map(), lateRuns = []) {
  const pushes = new Map();
  for (const run of runs) {
    if (run.event !== 'push' || run.head_branch !== 'main') continue;
    if (!pushes.has(run.head_sha) || run.created_at < pushes.get(run.head_sha)) pushes.set(run.head_sha, run.created_at);
  }
  const order = [...pushes].sort((a, b) => a[1].localeCompare(b[1]));
  const index = new Map(order.map(([sha], position) => [sha, position]));
  // A refresh can skip the entire release before upload or skip just its
  // publishing jobs after waiting for the lock. Older runs deployed directly.
  const live = [];
  for (const run of deploys) {
    if (run.name !== DEPLOY_WORKFLOW.name || run.head_branch !== 'main' || run.conclusion !== 'success') continue;
    const list = jobs.get(run.id);
    // A historical summary may only have the workflow conclusion.
    if (!run.run_attempt && (!list || list.some((job) => /^(release \/ )?deploy$/.test(job.name) && job.conclusion === 'success'))) {
      live.push(run);
      continue;
    }
    const verified = verifiedAt(list ?? [], false);
    if (verified) live.push({ ...run, updated_at: verified });
  }
  // A failed GPU job can finish after a successful publication.
  for (const run of [...runs, ...lateRuns]) {
    if (!isCi(run.name) || run.event !== 'push' || run.head_branch !== 'main') continue;
    const verified = verifiedAt(jobs.get(run.id) ?? [], true);
    if (verified) live.push({ ...run, updated_at: verified });
  }
  const covers = (deploy, position, pushedAt) => (index.has(deploy.head_sha) ? index.get(deploy.head_sha) >= position : deploy.created_at > pushedAt);
  const minutes = [];
  const pending = [];
  order.forEach(([sha, pushedAt], position) => {
    const done = live.filter((deploy) => covers(deploy, position, pushedAt) && deploy.updated_at >= pushedAt).map((deploy) => deploy.updated_at).sort()[0];
    if (done) minutes.push(minutesBetween(pushedAt, done));
    else pending.push(sha.slice(0, 9));
  });
  return { ...stats(minutes), pushes: order.length, pending };
}

// Whether a run belongs to a merged pull request: its runs on the head branch
// from its opening to its merge, its merge queue runs and the push runs of its
// merge commit.
function ofMergedPullRequest(run, pullRequest) {
  // Managed scans run on the same branches, outside the repository workflows.
  if (run.event === 'dynamic' || run.event === 'schedule') return false;
  if (run.event === 'push' && run.head_branch === 'main') return run.head_sha === pullRequest.mergeCommit;
  if (run.event === 'merge_group') return run.head_branch?.startsWith(`gh-readonly-queue/main/pr-${pullRequest.number}-`) ?? false;
  return run.created_at >= pullRequest.createdAt && run.created_at <= pullRequest.mergedAt && ofPullRequest(run, pullRequest);
}

// Job minutes of every run of each merged pull request ({ number, repository,
// branch, createdAt, mergedAt, mergeCommit }). `runs` holds the window's runs
// and the earlier runs of pull requests opened before it.
export function minutesPerMergedPullRequest(pullRequests, runs, jobs, now) {
  const rows = pullRequests.map((pullRequest) => {
    const own = runs.filter((run) => ofMergedPullRequest(run, pullRequest));
    return { number: pullRequest.number, runs: own.length, minutes: Math.round(own.reduce((sum, run) => sum + sumMinutes(jobs.get(run.id) ?? [], now), 0)) };
  }).sort((a, b) => b.minutes - a.minutes);
  return { pullRequests: rows.length, median: round(percentile(rows.map((row) => row.minutes), 0.5)), largest: rows.slice(0, 3) };
}

// Why a run tested nothing, or null when it ran a job that tests or delivers.
function idleReason(run, jobs) {
  if (run.conclusion === 'skipped') return 'skipped';
  const managed = managedRunRole(run);
  const roles = ran(jobs).map((job) => managed ?? jobRole(run.name, job.name));
  if (!roles.length) return 'no job';
  if (!roles.every((role) => TESTED_NOTHING.has(role))) return null;
  return roles.includes('report') ? 'report only' : 'plan or gate only';
}

export function idleRuns(runs, jobs) {
  const reasons = { skipped: 0, 'no job': 0, 'report only': 0, 'plan or gate only': 0 };
  for (const run of runs) {
    const reason = idleReason(run, jobs.get(run.id));
    if (reason) reasons[reason] += 1;
  }
  const idle = Object.values(reasons).reduce((sum, count) => sum + count, 0);
  return { runs: runs.length, idle, share: runs.length ? idle / runs.length : null, reasons };
}

export function cancelledMinutes(runs, jobs, now) {
  const cancelled = runs.filter((run) => run.conclusion === 'cancelled');
  const minutesOf = (list) => Math.round(list.reduce((sum, run) => sum + sumMinutes(jobs.get(run.id) ?? [], now), 0));
  return { runs: cancelled.length, minutes: minutesOf(cancelled), pullRequestCiMinutes: minutesOf(ciPullRequestRuns(cancelled)) };
}

// Job minutes by role, and every unclassified workflow or ci job with its minutes.
export function minutesByRole(runs, jobs, now) {
  const roles = Object.fromEntries(ROLES.map((role) => [role, 0]));
  let scanMinutes = 0;
  const unclassified = new Map();
  for (const run of runs) {
    // A workflow the table does not name shows even when it started no job.
    const managed = managedRunRole(run);
    const known = managed !== null || workflowRole(run.name) !== undefined;
    if (!known) unclassified.set(run.name, unclassified.get(run.name) ?? 0);
    for (const job of ran(jobs.get(run.id))) {
      const role = managed ?? jobRole(run.name, job.name);
      if (codeQL(run)) scanMinutes += jobMinutes(job, now);
      roles[role] += jobMinutes(job, now);
      if (role !== 'unclassified') continue;
      const key = known ? `${run.name}: ${jobKind(job.name)}` : run.name;
      unclassified.set(key, (unclassified.get(key) ?? 0) + jobMinutes(job, now));
    }
  }
  return {
    total: Math.round(Object.values(roles).reduce((sum, minutes) => sum + minutes, 0)),
    codeql: Math.round(scanMinutes),
    roles: Object.fromEntries(Object.entries(roles).map(([role, minutes]) => [role, Math.round(minutes)])),
    unclassified: [...unclassified].map(([name, minutes]) => ({ name, minutes: Math.round(minutes) })).sort((a, b) => b.minutes - a.minutes),
  };
}

// The program's goals. They are compared in the report, not enforced: a
// budget that fails the daily job opens an issue, and the changes that reach
// these have not all landed.
export const TARGETS = Object.freeze({
  readyToGreenMedianMinutes: 20,
  draftFixedShare: 0.3,
});

// The fields each kind of API record must have, and of which type, before a
// measure reads it. Times are compared as text, so they must be the API's
// second-precision UTC form.
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const isTime = (value) => typeof value === 'string' && TIME.test(value) && !Number.isNaN(Date.parse(value));
const isName = (value) => typeof value === 'string' && value !== '';
const nullOr = (check) => (value) => value === null || check(value);
const RECORDS = Object.freeze({
  run: {
    id: Number.isSafeInteger,
    name: isName,
    event: isName,
    conclusion: nullOr(isName),
    head_branch: nullOr((value) => typeof value === 'string'),
    head_sha: isName,
    head_repository: nullOr(isName),
    pull_requests: (value) => Array.isArray(value) && value.every(Number.isSafeInteger),
    created_at: isTime,
    updated_at: isTime,
    run_started_at: (value) => value === undefined || nullOr(isTime)(value),
  },
  job: {
    name: isName,
    conclusion: nullOr(isName),
    started_at: nullOr(isTime),
    completed_at: nullOr(isTime),
    runner_name: nullOr((value) => typeof value === 'string'),
  },
  'pull request': {
    number: Number.isSafeInteger,
    repository: nullOr(isName),
    branch: isName,
    createdAt: isTime,
    mergedAt: isTime,
    mergeCommit: isName,
  },
});

// `records` as the measures read them. Throws, naming the first field that is
// missing or of the wrong type, so that the measures reading them are
// unavailable rather than computed from `undefined`.
export function checkRecords(kind, records) {
  const fields = RECORDS[kind];
  if (!Array.isArray(records)) throw new Error(`the API answered no list of ${kind} records`);
  for (const record of records) {
    if (record === null || typeof record !== 'object') throw new Error(`the API answered a ${kind} record that is not an object`);
    const bad = Object.keys(fields).find((field) => !fields[field](record[field]));
    if (bad) throw new Error(`the API answered a ${kind} record without a valid ${bad}`);
  }
  return records;
}

// The data each measure reads beyond the window's runs, which every measure
// reads. The report collects the jobs in priority order (`ciJobs`, `lateRuns`,
// `deploys`, `cancelledJobs`, `otherJobs`, then `pullRequests` history) under
// a request cap so `ci`, `mergeToLive` and `cancelled` measures remain
// available even when a high-volume day exhausts the cap on other workflows.
const SOURCES = Object.freeze({
  minutes: ['ciJobs', 'cancelledJobs', 'otherJobs'],
  perMergedPullRequest: ['ciJobs', 'cancelledJobs', 'otherJobs', 'pullRequests', 'lateRuns'],
  fixedShare: ['ciJobs'],
  readyToGreen: ['ciJobs'],
  includingRetries: ['ciJobs'],
  failures: ['ciJobs'],
  mergeToLive: ['deploys', 'ciJobs', 'lateRuns'],
  timings: ['ciJobs', 'deploys'],
  idle: ['ciJobs', 'cancelledJobs', 'otherJobs'],
  cancelled: ['ciJobs', 'cancelledJobs'],
});

// `runs` are the window's runs, `earlierRuns` the runs before it of the pull
// requests merged in it, `lateRuns` the later main CI runs and push runs
// of those merge commits, and `deploys` the deploy runs from the window's start to
// the report. `unavailable` maps a source the report could not read to why: a
// measure that reads it is `{ unavailable: reason }`, never a zero.
export function summarizeMeasures({ runs, earlierRuns = [], lateRuns = [], jobs: attempts, pullRequests, deploys, now, unavailable = {} }) {
  const jobs = new Map([...attempts].map(([id, list]) => [id, uniqueJobExecutions(list)]));
  const compute = {
    minutes: () => minutesByRole(runs, jobs, now),
    perMergedPullRequest: () => minutesPerMergedPullRequest(pullRequests, [...earlierRuns, ...runs, ...lateRuns], jobs, now),
    fixedShare: () => fixedJobShare(runs, jobs, now),
    readyToGreen: () => readyToGreen(runs, jobs),
    includingRetries: () => readyToGreen(runs, jobs, { includeRetries: true }),
    failures: () => ciFailures(runs, jobs),
    mergeToLive: () => mergeToLive(runs, deploys, attempts, lateRuns),
    timings: () => deploymentTimings(runs, attempts),
    idle: () => idleRuns(runs, jobs),
    cancelled: () => cancelledMinutes(runs, jobs, now),
  };
  return Object.fromEntries(Object.entries(compute).map(([measure, measureOf]) => {
    const missing = ['runs', ...SOURCES[measure]].find((source) => unavailable[source]);
    return [measure, missing ? { unavailable: unavailable[missing] } : measureOf()];
  }));
}

const percent = (share) => (share === null ? '-' : `${Math.round(share * 100)}%`);
const value = (number) => (number === null ? '-' : String(number));
const against = (met, target) => (met === null ? `target ${target}, no runs` : `${met ? 'meets' : 'misses'} the target ${target}`);

export function measuresMarkdown(measures, targets = TARGETS) {
  const { minutes, perMergedPullRequest: merged, fixedShare, readyToGreen: green, mergeToLive: live, idle, cancelled } = measures;
  const lines = ['### Measures', '', 'Job minutes are runner minutes: the time each job held a runner. The targets are report-only.', '', '| Measure | Value | Compared with |', '| --- | --- | --- |'];
  // A row's cells, or "unavailable" with the reason when its measure could not be read.
  const row = (label, measure, cells) => lines.push(`| ${label} | ${(measure.unavailable ? [`unavailable: ${measure.unavailable}`, '-'] : cells()).join(' | ')} |`);
  row('Job minutes per merged pull request, median', merged, () => [`${value(merged.median)} over ${merged.pullRequests} pull requests; largest ${merged.largest.map((each) => `#${each.number} ${each.minutes} (${each.runs} runs)`).join(', ') || '-'}`, '-']);
  row('Fixed-job share of draft pull request ci runs', fixedShare, () => {
    const share = fixedShare.draft.share;
    return [`${percent(share)} (${fixedShare.draft.fixedMinutes} of ${fixedShare.draft.minutes} min, ${fixedShare.draft.runs} runs)`, against(share === null ? null : share < targets.draftFixedShare, `under ${percent(targets.draftFixedShare)}`)];
  });
  row('Fixed-job share of ready, whole-catalogue and all pull request ci runs', fixedShare, () => [`${percent(fixedShare.ready.share)}, ${percent(fixedShare.whole.share)}, ${percent(fixedShare.all.share)}`, '-']);
  row('Cancelled pull request ci runs of unknown tier', fixedShare, () => [`${fixedShare.unknown.runs} runs, ${fixedShare.unknown.minutes} min: cancelled before a ready-only job took a runner or was skipped`, '-']);
  row('Ready to green, median and 90th percentile', green, () => {
    const median = green.ready.median;
    return [`${value(median)} and ${value(green.ready.p90)} min over ${green.ready.count} runs`, against(median === null ? null : median < targets.readyToGreenMedianMinutes, `under ${targets.readyToGreenMedianMinutes} min`)];
  });
  row('Ready to green of whole-catalogue runs, median and 90th percentile', green, () => [`${value(green.whole.median)} and ${value(green.whole.p90)} min over ${green.whole.count} runs`, '-']);
  const { includingRetries, failures } = measures;
  for (const tier of ['ready', 'whole']) {
    row(`Creation to green including retries (${tier}), median and 90th percentile`, includingRetries, () => [
      `${value(includingRetries[tier].median)} and ${value(includingRetries[tier].p90)} min over ${includingRetries[tier].count} runs`, '-',
    ]);
  }
  row('CI job failures / completed attempts, top ten', failures, () => [failures.slice(0, 10).map(({ name, failures, attempts }) => `${name} ${failures}/${attempts}`).join(', ') || 'None', '-']);
  row('Merge to live, median and maximum', live, () => [`${value(live.median)} and ${value(live.max)} min over ${live.count} of ${live.pushes} pushes`, live.pending.length ? `not live yet: ${live.pending.join(', ')}` : '-']);
  const { timings } = measures;
  row('Large main plans, peak active Linux jobs and idle seconds inside matrices', timings, () => [
    `${value(timings.peak)} peak, ${value(timings.idle.median)} / ${value(timings.idle.p90)} s idle (median / p90)`,
    `${timings.idle.count} complete, ${timings.incomplete} incomplete`,
  ]);
  for (const [name, times] of Object.entries(timings.waits ?? {})) {
    row(name, times, () => [`${times.median} / ${times.p90} s (median / p90)`, `${times.count} observations`]);
  }
  row('Latest attempts with failed or cancelled publication checks', timings, () => [timings.failed.join(', ') || 'None', '-']);
  row('Runs that tested nothing', idle, () => [`${idle.idle} of ${idle.runs} (${percent(idle.share)}): ${Object.entries(idle.reasons).map(([reason, count]) => `${count} ${reason}`).join(', ')}`, '-']);
  row('Job minutes of cancelled runs', cancelled, () => [`${cancelled.minutes} in ${cancelled.runs} runs, ${cancelled.pullRequestCiMinutes} of them in pull request ci runs`, '-']);
  if (minutes.unavailable) {
    lines.push('', `Job minutes by role unavailable: ${minutes.unavailable}.`, '');
    return `${lines.join('\n')}\n`;
  }
  lines.push('', `${minutes.total} job minutes: ${ROLES.map((role) => `${role} ${minutes.roles[role]}`).join(', ')}.`, '');
  lines.push(`Test minutes include ${minutes.codeql} from managed CodeQL scans. Per-PR figures exclude dynamic and scheduled runs.`, '');
  if (minutes.unclassified.length) {
    lines.push('Unclassified jobs: no measure counts them as fixed, test or idle. Name their workflow or ci job in WORKFLOWS (scripts/lib/ci-measures.mjs).', '', ...minutes.unclassified.map((each) => `- ${each.name}: ${each.minutes} min`), '');
  }
  return `${lines.join('\n')}\n`;
}
