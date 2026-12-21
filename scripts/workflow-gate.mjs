#!/usr/bin/env node
// Decides whether a path-filtered workflow has to run for a pull request, a
// push to main or its nightly sweep (scripts/lib/workflow-gate.mjs). Writes
// `run=true|false` to GITHUB_OUTPUT and the reason to the job summary. Any
// failure to decide runs the workflow.
//
//   node scripts/workflow-gate.mjs --workflow elastix-native --base <sha> --head <sha>
//   node scripts/workflow-gate.mjs --workflow elastix-native --push --head <sha>
//   node scripts/workflow-gate.mjs --workflow neuroflow --sweep --head <sha>
//
// With --native it decides at once for every workflow native.yml may call
// (scripts/lib/native-decision.mjs), the ones NATIVE_ELIGIBLE names
// (space-separated; without it, those the workflow files list), and writes the
// JSON list of the ones it decided to skip to NATIVE_SKIPS, which pr-gate.yml
// checks before it passes it on (without it, `skips=<list>` goes to
// GITHUB_OUTPUT). native.yml runs every workflow that list does not name. A
// ready pull request over its full-plan budget writes `withheld=true` first
// and exits 1.
//
//   node scripts/workflow-gate.mjs --native --base <sha> --head <sha>
//   node scripts/workflow-gate.mjs --native --sweep --head <sha>
//
// --push and --sweep need GITHUB_REPOSITORY and a GITHUB_TOKEN that can read
// Actions runs. In a ready pull request's run (GITHUB_EVENT_NAME and
// GITHUB_EVENT_PATH), the token also reads the pull request's labels.
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { changedManifests } from './lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { eventPullRequest, fullPlanBudget } from './lib/full-plan-budget.mjs';
import { publishNative, pullRequestSelection, sweepSelection } from './lib/native-decision.mjs';
import { createGitHubClient } from './lib/nightly-failures.mjs';
import { gitAncestry, testedBase } from './lib/tested-base.mjs';
import { DISPATCHER, budgetedDecision, calledWorkflows, decideWorkflow, dispatchDecision, dispatched, dispatchedRuns, isDispatcher, mainWorkflow, usesOfflineAssets, readChangedPaths, swept } from './lib/workflow-gate.mjs';
import { loadConservativeWorkspaceGraph } from './lib/workspace-graph.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const native = process.argv.includes('--native');
const name = option('--workflow') || (native ? DISPATCHER : undefined);
if (!name || !/^[\w-]+$/.test(name)) throw new Error('Usage: workflow-gate.mjs (--workflow <name> | --native) (--base <sha> | --push | --sweep) --head <sha>');
if (native && !isDispatcher(name)) throw new Error(`--native requires a dispatcher workflow name, got "${name}"`);
const head = option('--head') || 'HEAD';
const event = process.argv.includes('--sweep') ? 'schedule' : process.argv.includes('--push') ? 'push' : 'pull_request';
const env = process.env;
const workflowsDirectory = `${repoRoot}/.github/workflows`;
const read = async (file) => parse(await readFile(`${workflowsDirectory}/${file}.yml`, 'utf8'));

// The pr-gate job times out after 10 minutes, and setting it up takes about
// two: the decision ends well before, and every workflow it has not decided
// for by then runs.
const deadline = Date.now() + Number(env.NATIVE_DECISION_SECONDS ?? 300) * 1000;
// Every API read stops at the deadline. Job listings come in pages of 30
// (createGitHubClient), and a read that fails leaves its base unknown.
let client;
const github = () => {
  if (!env.GITHUB_REPOSITORY || !env.GITHUB_TOKEN) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed to read workflow runs');
  client ??= createGitHubClient({
    token: env.GITHUB_TOKEN,
    repository: env.GITHUB_REPOSITORY,
    fetchImpl: (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))].filter(Boolean)) }),
  });
  return client;
};

// native.yml (and native-2.yml, ... when sharded) newest finished scheduled runs
// on main (only the newest few that did not finish green have their jobs read: an
// older one is left out, which can only move a base back and run more), with what
// each needs to be read as a run of one workflow it called (dispatchedRuns).
const JOB_READS = 10;
let history;
function dispatcherHistory() {
  history ??= (async () => {
    const dispatchers = (await readdir(workflowsDirectory))
      .filter((file) => file.endsWith('.yml') && isDispatcher(file.slice(0, -'.yml'.length)))
      .map((file) => file.slice(0, -'.yml'.length))
      .sort();
    if (!dispatchers.includes(DISPATCHER)) dispatchers.unshift(DISPATCHER);
    const runs = [];
    const jobs = new Map();
    let anyLoaded = false;
    let firstError = null;
    for (const dispatcher of dispatchers) {
      let shardRuns;
      try {
        const response = await github().request(`/actions/workflows/${dispatcher}.yml/runs?branch=main&event=schedule&status=completed&per_page=100`);
        if (!Array.isArray(response?.workflow_runs)) {
          throw new Error('GitHub API response missing workflow_runs array');
        }
        shardRuns = response.workflow_runs
          .filter((each) => each && typeof each === 'object' && each.event === 'schedule')
          .map((each) => {
            const createdMs = each.created_at === undefined ? 0 : (typeof each.created_at === 'string' ? Date.parse(each.created_at) : Number.NaN);
            if (!Number.isFinite(createdMs)) {
              throw new Error('GitHub API scheduled run has invalid created_at');
            }
            return { ...each, _dispatcher: dispatcher, _createdMs: createdMs };
          });
        anyLoaded = true;
      } catch (error) {
        if (error.status === 404 && dispatcher !== DISPATCHER) continue;
        firstError ??= error;
        console.warn(`${dispatcher}: failed to list scheduled runs (${error.message})`);
        continue;
      }
      runs.push(...shardRuns);
      for (const run of shardRuns.filter((each) => each.conclusion !== 'success').slice(0, JOB_READS)) {
        try {
          jobs.set(run.id, await github().list(`/actions/runs/${run.id}/attempts/${run.run_attempt ?? 1}/jobs`, 'jobs'));
        } catch (error) {
          console.warn(`${dispatcher}: failed to list jobs for run ${run.id} (${error.message})`);
        }
      }
    }
    if (!anyLoaded && firstError) throw firstError;
    runs.sort((a, b) => b._createdMs - a._createdMs);
    const called = new Map();
    const calls = (workflow) => (run) => {
      const dispatcher = run._dispatcher || DISPATCHER;
      const cacheKey = `${run.head_sha}:${dispatcher}`;
      if (!called.has(cacheKey)) {
        try {
          called.set(cacheKey, Object.keys(parse(execFileSync('git', ['show', `${run.head_sha}:.github/workflows/${dispatcher}.yml`], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).jobs ?? {}));
        } catch {
          called.set(cacheKey, []);
        }
      }
      return called.get(cacheKey).includes(workflow);
    };
    return { runs, calls, jobs: (run) => jobs.get(run.id) ?? null };
  })();
  return history;
}

// The commit a workflow last finished green at on main, by a push or a
// sweep: its own runs, and native.yml's scheduled runs for a workflow
// native.yml sweeps. A run that failed, was cancelled or that GitHub dropped
// leaves that commit where it was, so the next one still sees the change. A
// dispatch does not count: its inputs can run part of the workflow. A read
// that fails throws, and the workflow runs.
async function testedOnMain(file, flow) {
  const git = gitAncestry(repoRoot);
  const sha = git.resolve(head);
  if (!sha) return { base: null, reason: `${head} is not a commit in this checkout` };
  const { workflow_runs: green } = await github().request(`/actions/workflows/${file}.yml/runs?branch=main&status=success&per_page=100`);
  let runs = green;
  if (swept(flow)) {
    const { runs: sweeps, calls, jobs } = await dispatcherHistory();
    runs = [...runs, ...dispatchedRuns(file, sweeps, { calls: calls(file), jobs })];
  }
  return testedBase({ runs, head: sha, branch: 'main', git, workflow: file, atHead: event === 'schedule', events: new Set(['push', 'schedule']) });
}

function range(base) {
  const diff = readChangedPaths({ base, head, cwd: repoRoot });
  return diff.ok ? { ...diff, manifests: changedManifests({ base, head, cwd: repoRoot, changedPaths: diff.paths }) } : diff;
}

let mainGraph;
async function decideMain(context) {
  const needsIndex = usesOfflineAssets(context.flow.name) && context.changedPaths.some((path) => path.startsWith('registry/offline-assets.'));
  const graph = needsIndex ? await (mainGraph ??= loadConservativeWorkspaceGraph(repoRoot)) : undefined;
  return mainWorkflow({ ...context, graph });
}

async function onMain(file, flow, registry) {
  const tested = await testedOnMain(file, flow);
  if (!tested.base) return { run: true, reason: tested.reason };
  const changed = range(tested.base);
  if (!changed.ok) return { run: true, reason: `the changed paths are unknown (${changed.reason})` };
  return decideMain({ flow, changedPaths: changed.paths, manifests: changed.manifests, registry, event });
}

// A ready pull request over its full-plan budget withholds what would run.
function budget(context) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || !env.GITHUB_EVENT_PATH) return { withheld: false };
  const check = async ({ broad }) => {
    const pullRequest = eventPullRequest(JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')));
    return fullPlanBudget({ pullRequest, excludeHead: pullRequest.head, broad });
  };
  return budgetedDecision({ run: true, reason: 'it runs' }, { ...context, budget: check, log: (message) => console.error(`${name}: ${message}`) });
}

async function pullRequestContext(diff) {
  const base = option('--base');
  const manifests = changedManifests({ base, head, cwd: repoRoot, changedPaths: diff.paths });
  return { changedPaths: diff.paths, manifests, registry: await loadAppsRegistry(), graph: await loadConservativeWorkspaceGraph(repoRoot), root: repoRoot };
}

async function decideOne() {
  const flow = await read(name);
  if (event !== 'pull_request') return onMain(name, flow, await loadAppsRegistry());
  const diff = readChangedPaths({ base: option('--base'), head, cwd: repoRoot });
  if (!diff.ok) return { run: true, reason: `the changed paths are unknown (${diff.reason})` };
  const context = await pullRequestContext(diff);
  const calledFlows = await Promise.all(calledWorkflows(flow).map(read));
  const decision = decideWorkflow({ flow, calledFlows, ...context });
  if (!decision.run) return decision;
  const verdict = await budget(context);
  return verdict.withheld ? { run: false, withheld: true, reason: verdict.reason } : decision;
}

// The workflows this dispatcher shard may call for this event.
async function eligibleWorkflows() {
  if (env.NATIVE_ELIGIBLE !== undefined) {
    return env.NATIVE_ELIGIBLE.split(/\s+/).filter(Boolean);
  }
  const dispatcherFlow = await read(name).catch(() => null);
  const key = event === 'schedule' ? 'sweeps' : 'calls';
  const configured = dispatcherFlow?.jobs?.gate?.with?.[key];
  if (typeof configured === 'string') {
    return configured.split(/\s+/).filter(Boolean);
  }
  const files = (await readdir(workflowsDirectory)).filter((file) => file.endsWith('.yml')).map((file) => file.slice(0, -'.yml'.length)).sort();
  const flows = await Promise.all(files.map(async (file) => [file, await read(file)]));
  return flows.filter(([, flow]) => (event === 'schedule' ? swept(flow) : dispatched(flow))).map(([file]) => file);
}

function decideNative(eligible) {
  if (event === 'schedule') {
    return sweepSelection({ eligible, readRegistry: loadAppsRegistry, readFlow: read, readBase: testedOnMain, readRange: range, decide: decideMain, deadline });
  }
  return pullRequestSelection({
    eligible,
    readDiff: () => readChangedPaths({ base: option('--base'), head, cwd: repoRoot }),
    readFlow: read,
    readContext: pullRequestContext,
    decide: async ({ flow, diff, ...context }) => dispatchDecision({ flow, calledFlows: await Promise.all(calledWorkflows(flow).map(read)), ...context, changedPaths: diff.paths, renamed: diff.renamed }),
    budget,
    deadline,
  });
}

// Optional: a summary that cannot be written never changes a verdict or an exit code.
async function report(lines) {
  for (const line of lines) console.error(line);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}

async function output(text) {
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `${text}\n`);
  else console.log(text);
}

if (native) {
  const eligible = await eligibleWorkflows();
  let result;
  try {
    result = await decideNative(eligible);
  } catch (error) {
    result = { decisions: new Map(eligible.map((file) => [file, { run: true, reason: `the gate could not decide (${error.message})` }])) };
  }
  process.exitCode = await publishNative({
    eligible,
    result,
    writeOutput: output,
    // pr-gate.yml checks the skip list before it passes it on.
    writeSkips: (json) => (env.NATIVE_SKIPS ? writeFile(env.NATIVE_SKIPS, `${json}\n`) : output(`skips=${json}`)),
    writeSummary: report,
  });
  // Reads the decision gave up on (a budget read past the deadline) must not hold the step open.
  process.exit();
} else {
  let decision;
  try {
    decision = await decideOne();
  } catch (error) {
    decision = { run: true, reason: `the gate could not decide (${error.message})` };
    console.log(`::warning::${name}: ${decision.reason}`);
  }
  await output(`run=${decision.run}`);
  if (decision.run && decision.appOnly) await output('app_only=true');
  // A withheld suite fails, like ci's full-plan-withheld job, instead of reading as green.
  if (decision.withheld) {
    process.exitCode = 1;
    console.log(`::error title=Full plan withheld::${name}: ${decision.reason}`);
  }
  try {
    await report([`${name} ${decision.run ? 'runs' : 'is skipped'}: ${decision.reason}`]);
  } catch (error) {
    console.error(`${name}: the summary could not be written (${error.message})`);
  }
}
