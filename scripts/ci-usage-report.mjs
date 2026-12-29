#!/usr/bin/env node
// Reports what one UTC day of workflow runs cost and exits 1 when a budget in
// scripts/lib/ci-usage.mjs is exceeded, so the scheduled run fails and
// workflow-reports.yml opens an issue. The measures of scripts/lib/ci-measures.mjs
// follow the budgets; they are report-only.
//
//   node scripts/ci-usage-report.mjs [--hours 24] [--until 2026-11-11T00:00:00Z] [--max-requests 600] [--time-limit 10]
//
// Without --until the window ends at the last UTC midnight. Consecutive daily
// reports then share a boundary whenever they start, so no run falls between
// two reports or into both, and every run in the window has had hours to show
// how many jobs it has. Needs an authenticated `gh`.
//
// The budgets come first and alone decide the exit code. They read one
// listing per two hours of the window and per 100 runs, plus the planner
// scope of long `ci` pull request runs. The measures then read the deploy runs, the
// merged pull requests, their runs outside the window and the jobs of every
// run that was not skipped, through one runner (limitedReads) that sends at
// most --max-requests requests and kills every request at --time-limit
// minutes after the report started. Whatever the measures meet (a refused or
// stalled request, the cap, a record without the fields they read, a step
// summary that cannot be written), they show `unavailable:` with the reason
// and the report exits with the budgets' code.
import { constants } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { jobEvidence } from './lib/ci-snapshot.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkRecords, DEPLOY_WORKFLOW, isCi, measuresMarkdown, summarizeMeasures } from './lib/ci-measures.mjs';
import { budgetFindings, largeRunCandidates, ofPullRequest, summarizeUsage, usageMarkdown } from './lib/ci-usage.mjs';
import { jobScope, limitedReads, listAllRuns, mapLimited } from './lib/github-actions.mjs';

// Well below the 1,000 requests an hour a workflow token may make, which the
// budgets and other workflows share.
const MEASURE_REQUEST_CAP = 600;
// Minutes from the report's start; well below the job's timeout-minutes of 15
// in .github/workflows/ci-usage.yml, so the job ends with the budgets' code.
const MEASURE_TIME_LIMIT = 10;
// After the time limit kills the requests, how long the measures may take to
// print before the report exits without them.
const GRACE_MS = 5000;
const started = Date.now();

const argv = process.argv.slice(2);
const option = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const hours = Number(option('--hours', 24));
const cap = Number(option('--max-requests', MEASURE_REQUEST_CAP));
const timeLimit = Number(option('--time-limit', MEASURE_TIME_LIMIT));
const now = new Date();
const until = new Date(option('--until', new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()));
if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(cap) || cap < 0 || !Number.isFinite(timeLimit) || timeLimit < 0 || Number.isNaN(until.getTime())) throw new Error('Usage: ci-usage-report.mjs [--hours <n>] [--until <ISO time>] [--max-requests <n>] [--time-limit <minutes>]');
const since = new Date(until.getTime() - hours * 3600e3);
const nowIso = now.toISOString();
// Settles once `chunk` is handed to the operating system. On a pipe stdout is
// asynchronous, and process.exit drops what is still queued.
const flushed = (chunk) => new Promise((resolve, reject) => process.stdout.write(chunk, (error) => (error ? reject(error) : resolve())));

// The budgets.
const runs = await listAllRuns({ since, until });
// A run still going has used its runners up to now, not up to the window's end.
const candidates = largeRunCandidates(runs, nowIso);
const counts = await mapLimited(candidates, 6, (run) => jobScope(run.id));
const usage = summarizeUsage(runs, new Map(candidates.map((run, index) => [run.id, counts[index]])), nowIso);
const findings = budgetFindings(usage);
const budgetRequests = Math.ceil(hours / 2) + Math.floor(runs.length / 100) + counts.reduce((sum, scope) => sum + scope.pages, 0);
const text = usageMarkdown(usage, findings, { since: since.toISOString(), until: until.toISOString() });

// As before the measures: the budget lines are delivered before they start,
// and a stdout or summary that cannot be written fails the report here.
await flushed(text);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
for (const finding of findings) await flushed(`::error::${finding}\n`);
// The one exit code; nothing after this line changes it.
const exitCode = findings.length ? 1 : 0;
process.exitCode = exitCode;

// The measures. Every read goes through `reads`; each source either completes
// or names why it did not.
const deadline = started + timeLimit * 60e3;
let printed = false;
// From here stdout carries only the measures: a reader that left (EPIPE) or
// stalls loses them, never the exit code.
process.stdout.on('error', () => {});
const shown = (chunk) => flushed(chunk).catch(() => {});

async function measures() {
  const directory = process.env.CI_USAGE_DIRECTORY;
  const reads = limitedReads({ cap, deadline, timeLimitMinutes: timeLimit, reserve: directory ? 500 : 0 });
  const unavailable = {};
  async function collect(source, task) {
    try {
      await task();
    } catch (error) {
      unavailable[source] ??= (error.stderr || error.message || String(error)).trim().split('\n')[0];
    }
  }

  await collect('runs', async () => checkRecords('run', runs));

  const { jobs, readJobs, coverage, save } = await jobEvidence(runs, reads, directory);

  // A push late in the window can go live after it ends.
  let deploys = [];
  await collect('deploys', async () => {
    deploys = checkRecords('run', await reads.listRuns({ workflow: DEPLOY_WORKFLOW.file, since }));
  });

  let pullRequests = [];
  const earlierRuns = [];
  const lateRuns = [];
  await collect('pullRequests', async () => {
    pullRequests = checkRecords('pull request', await reads.mergedPullRequests({ since, until }));
  });

  // Read later pushes independently. Publication may supersede a push from
  // this window even when the merged pull request search is unavailable.
  await collect('lateRuns', async () => {
    const mergeCommits = new Set(pullRequests.map((each) => each.mergeCommit));
    if (until < now && (mergeCommits.size || runs.some((run) => run.event === 'push' && run.head_branch === 'main'))) {
      const listed = checkRecords('run', await reads.listBranchRuns({ branch: 'main', since: until, until: now }));
      // A newer main push can be the first to publish an earlier merge.
      lateRuns.push(...listed.filter((run) => run.event === 'push' && (isCi(run.name) || mergeCommits.has(run.head_sha))));
    }
  });

  // Read `ci`, `lateRuns`, post-window deploys and `cancelled` runs before the
  // rest of the window and historical PR runs so core CI and deploy measures
  // stay available even when a busy day exhausts the request cap.
  if (!unavailable.runs) await collect('ciJobs', () => readJobs(runs.filter((run) => isCi(run.name))));
  if (!unavailable.lateRuns) await collect('lateRuns', () => readJobs(lateRuns));
  // A standalone refresh can succeed after skipping a superseded deployment.
  // Read deployment status and probe failures for standalone deploys on main
  // (both in-window and post-window) before other workflows and PR history.
  if (!unavailable.deploys) await collect('deploys', () => readJobs(deploys.filter((run) =>
    run.event !== 'push' && run.head_branch === 'main')));
  if (!unavailable.runs) await collect('cancelledJobs', () => readJobs(runs.filter((run) => run.conclusion === 'cancelled')));
  if (!unavailable.runs) await collect('otherJobs', () => readJobs(runs));
  if (!unavailable.pullRequests) {
    await collect('pullRequests', async () => {
      // A pull request opened before the window ran there too.
      for (const pullRequest of pullRequests.filter((each) => Date.parse(each.createdAt) < since.getTime())) {
        const listed = checkRecords('run', await reads.listBranchRuns({ branch: pullRequest.branch, since: pullRequest.createdAt, until: since }));
        earlierRuns.push(...listed.filter((run) => ofPullRequest(run, pullRequest)));
      }
      await readJobs(earlierRuns);
    });
  }

  const report = summarizeMeasures({ runs, earlierRuns, lateRuns, jobs, pullRequests, deploys, now: nowIso, unavailable });
  const { expected, missing, restored, copied } = coverage();
  const scope = unavailable.runs ? 'Job coverage unavailable because the run listing is invalid.'
    : `${missing.length ? 'Partial' : 'Complete'} job listings for ${expected - missing.length} of ${expected} eligible runs. Restored ${restored} completed runs. Removed ${copied} copied retry results.`;
  const measured = `\n${measuresMarkdown(report)}\n${scope}\nAbout ${budgetRequests} API requests for the budgets and ${reads.requests()} for the measures (cap ${cap}).\n`;
  if (report.timings.failed?.length) await shown(`::warning::Publication checks failed or were cancelled in runs ${report.timings.failed.join(', ')}.\n`);
  if (report.mergeToLive.pending?.length) await shown(`::warning::No verified release yet for ${report.mergeToLive.pending.length} main pushes.\n`);
  const delivered = shown(measured);
  printed = true;
  await delivered;
  // Non-blocking: a summary path no one reads (a FIFO) fails at once, where a
  // blocking open would hold a libuv thread that even process.exit waits for.
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, measured, { flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK });
  if (directory) {
    await save();
    await writeFile(join(directory, 'report.json'), JSON.stringify({ since, until, usage, findings, coverage: coverage(), unavailable, report, runs }));
    await writeFile(join(directory, 'report.md'), text + measured);
  }
}

// The measures settle, or the time limit passes and the report leaves them.
let timer;
const failure = await Promise.race([
  measures().then(() => null, (error) => error),
  new Promise((resolve) => {
    timer = setTimeout(() => resolve(new Error(`the time limit of ${timeLimit} minutes was reached`)), Math.max(0, deadline - Date.now()) + GRACE_MS);
  }),
]);
clearTimeout(timer);
if (failure) {
  const reason = (failure.message || String(failure)).trim().split('\n')[0];
  await Promise.race([shown(printed ? `\nThe measures did not complete: ${reason}\n` : `\n### Measures\n\nUnavailable: ${reason}\n`), sleep(GRACE_MS)]);
}
// A `gh` process or socket that outlives the measures cannot hold the job open.
process.exit(exitCode);
