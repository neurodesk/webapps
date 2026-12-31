#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { batchLinuxTests, createAppPlan, E2E_TEST_DATA, fullPlanPolicy, isBroadPlan, linuxMatrixLimits, MATRIX_ROWS, pairLinuxTests, staticProvisionerIds, changedManifests, changedPathsFromGit, EASTER_EGG_OUTPUT, UnreadableDiffError } from './lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { FULL_CI_LABEL } from './lib/ci-usage.mjs';
import { eventPullRequest, fullPlanBudget } from './lib/full-plan-budget.mjs';
import { OFFLINE_SOURCES, offlineImpact } from './lib/offline-impact.mjs';
import { mergedPullRequestTests, PLANNER_FILES, testsLine, withoutPassed } from './lib/pull-request-tests.mjs';
import { resolveCiBase, TESTED_BASE } from './lib/tested-base.mjs';
import { loadConservativeWorkspaceGraph, reachableFrom, SITE, WorkspaceGraphConfigurationError } from './lib/workspace-graph.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const registry = await loadAppsRegistry();
const head = option('--head') || 'HEAD';
let base = option('--base');
// `--base last-success`: diff from the last commit a ci run finished on the
// branch (resolveCiBase), so merges whose own push run was cancelled are still
// tested, and select again the apps a failed run there left untested.
let baseFallback = '';
// Apps a failed run on main left untested at the base (resolveCiBase).
let carried = new Map();
// The run whose head is the base.
let baseRun;
// `--base merge-base` (a dispatched run): diff a branch from where it left
// main; a commit already on main diffs from the tested base like a push.
if (base === 'merge-base') {
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const mergeBase = git('merge-base', 'origin/main', head);
    base = mergeBase === git('rev-parse', `${head}^{commit}`) ? TESTED_BASE : mergeBase;
    if (base !== TESTED_BASE) console.error(`App planner: base ${base} is where ${head} left main`);
  } catch {
    base = '';
    baseFallback = `${head} has no merge base with origin/main`;
  }
}
if (base === TESTED_BASE) {
  const tested = await resolveCiBase({ head, branch: option('--branch') || 'main', cwd: repoRoot, appIds: new Set(registry.apps.map((app) => app.id)) });
  console.error(`App planner: ${tested.reason}`);
  base = tested.base;
  carried = tested.carried;
  baseRun = tested.run?.id;
  if (!base) baseFallback = tested.reason;
}
// A diff git cannot read is never an empty one: the run tests everything.
let changedPaths = [];
if (!process.argv.includes('--all') && !baseFallback) {
  try {
    changedPaths = changedPathsFromGit({ base, head, cwd: repoRoot });
  } catch (error) {
    if (!(error instanceof UnreadableDiffError)) throw error;
    baseFallback = `the changed paths could not be read: ${error.message}`;
  }
}
const hasOnly = process.argv.includes('--only');
const only = option('--only');
let onlyIds = null;
if (hasOnly && only !== 'affected') {
  onlyIds = new Set((only ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  if (!onlyIds.size) throw new Error('--only requires at least one app id');
  const unknown = [...onlyIds].filter((id) => !registry.apps.some((app) => app.id === id));
  if (unknown.length) throw new Error(`Unknown app ids: ${unknown.join(', ')}`);
  changedPaths = [...onlyIds].map((id) => `apps/${id}/package.json`);
}
// `--release` (release.yml): the apps to publish are the ones the version
// bumps reach, so release bookkeeping counts. Unlike CI tests, a release plan
// for `affected` must never fall back to the whole catalog on an invalid/equal
// base, unreadable diff, or unreadable workspace graph.
const release = process.argv.includes('--release');
if (release && !onlyIds) {
  if (!base || /^0+$/.test(base)) {
    throw new Error(
      `Refusing to fall back to the whole catalog for --release: invalid --base (${JSON.stringify(base ?? '')}). `
      + 'Pass a valid base commit before HEAD, or use apps=unreleased or an explicit app list.',
    );
  }
  if (baseFallback) {
    throw new Error(
      `Refusing to fall back to the whole catalog for --release: ${baseFallback}. `
      + 'Fix the diff or base revision, or use apps=unreleased or an explicit app list.',
    );
  }
  const revParse = (ref) => execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (revParse(base) === revParse(head)) {
    throw new Error(
      `Refusing to fall back to the whole catalog for --release: base (${base}) and head (${head}) point to the same commit. `
      + 'Pass an earlier --base commit, or use apps=unreleased or an explicit app list.',
    );
  }
}
const manifests = onlyIds
  ? new Map()
  : changedManifests({ base, head, cwd: repoRoot, changedPaths });
let graph;
let fallbackReason = baseFallback;
try {
  graph = await loadConservativeWorkspaceGraph(repoRoot);
} catch (error) {
  if (!(error instanceof WorkspaceGraphConfigurationError)) throw error;
  fallbackReason = error.message;
  console.error(`App planner: selecting the full catalog and site because ${fallbackReason}`);
}
if (release && !onlyIds && fallbackReason) {
  throw new Error(
    `Refusing to fall back to the whole catalog for --release: ${fallbackReason}. `
    + 'Fix the workspace configuration, or use apps=unreleased or an explicit app list.',
  );
}
const draft = process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.CI_DRAFT === 'true';
let plan = createAppPlan(registry, fallbackReason ? [] : changedPaths, graph, manifests, { draft, release, carried, releaseOnly: onlyIds });
if (release && !onlyIds && plan.reasons.fallback) {
  throw new Error(
    `Refusing to fall back to the whole catalog for --release: ${plan.reasons.fallback}. `
    + 'Use apps=unreleased or an explicit app list instead.',
  );
}

// A push repeats no test that passed in the pull request it merges. The apps a
// failed run on main left untested run again whatever a pull request showed, and
// so does everything on a re-run.
const notRepeated = [];
const rows = ({ apps, browserApps, gpuApps }) => [apps, browserApps, gpuApps].map((matrix) => matrix.include.length);
const firstPush = process.env.GITHUB_EVENT_NAME === 'push' && (process.env.GITHUB_RUN_ATTEMPT ?? '1') === '1';
if (firstPush && option('--base') === TESTED_BASE && !fallbackReason && rows(plan).some(Boolean)) {
  // The apps a change between the tested merge and head reaches. That merge is
  // not on main, so a commit with head's files on top of it is what the planner compares.
  const reachedSince = (tested) => {
    const top = execFileSync('git', ['-c', 'user.name=app-plan', '-c', 'user.email=app-plan@localhost', 'commit-tree', `${head}^{tree}`, '-p', tested, '-m', 'head'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const since = { base: tested, head: top, cwd: repoRoot };
    const paths = changedPathsFromGit(since);
    // Without a changed path a plan selects every app.
    if (!paths.length) return [];
    if (paths.some((path) => PLANNER_FILES.includes(path))) return registry.apps.map((app) => app.id);
    return createAppPlan(registry, paths, graph, changedManifests({ ...since, changedPaths: paths })).selected.map((app) => app.id);
  };
  try {
    const pulls = [];
    for (const { merge, number, run, tests, reason } of await mergedPullRequestTests({ base, baseRun, head, cwd: repoRoot })) {
      if (!tests) {
        notRepeated.push(`- ${merge.slice(0, 9)}: ${reason}`);
        continue;
      }
      const reached = new Set([...carried.keys(), ...reachedSince(tests.commit)]);
      pulls.push({ tests, reached });
      notRepeated.push(`- #${number} (run ${run}): ${tests.unit.filter((app) => !reached.has(app)).length} of the ${tests.unit.length} apps it tested are unchanged since`);
    }
    const all = rows(plan);
    plan = withoutPassed(plan, pulls);
    const [unit, browser, gpu] = rows(plan).map((left, index) => `${all[index] - left} of ${all[index]}`);
    notRepeated.unshift(`Passed in merged pull requests and not repeated: ${unit} unit, ${browser} browser and ${gpu} macOS GPU test rows.`);
  } catch (error) {
    notRepeated.push(`Every selected app is tested again: ${error.message}`);
  }
}

// A withheld run fails visibly. Keep direct unit feedback only when
// that selection is small enough to avoid another broad matrix.
let withheld = '';
let deferUnits = false;
let fullPlan = false;
if (process.env.GITHUB_EVENT_NAME === 'pull_request' && !draft && process.env.GITHUB_EVENT_PATH) {
  const draftPlan = createAppPlan(registry, fallbackReason ? [] : changedPaths, graph, manifests, { draft: true, releaseOnly: onlyIds });
  const policy = fullPlanPolicy(plan, draftPlan, registry);
  // A missing diff or graph forces full coverage without a budget check.
  // Record that work so the next ready plan can count it.
  fullPlan = plan.allApps || Boolean(policy);
  if (policy) {
    try {
      const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
      const decision = await fullPlanBudget({
        pullRequest: eventPullRequest(event), runId: Number(process.env.GITHUB_RUN_ID), ...policy,
      });
      console.error(`App planner budget: ${decision.reason}`);
      if (decision.withheld) {
        withheld = decision.reason;
        deferUnits = isBroadPlan(draftPlan, registry);
        plan = draftPlan;
        fullPlan = false;
      }
    } catch (error) {
      // The budget saves runner time; it never withholds coverage it cannot justify.
      console.error(`App planner budget: keeping the full plan because the budget check failed: ${error.message}`);
    }
  }
}

// A dispatched run's scope: `gpu` runs only the macOS GPU suite of the
// selected apps, `site` only the composite site (and agentic checks) and the easter egg.
const scope = option('--scope') || 'affected';
if (!['affected', 'all', 'gpu', 'site'].includes(scope)) throw new Error(`Unknown scope ${scope}`);
const none = { include: [] };
// A malformed workflow may be missing the browser job that would take
// over the unit tests, so nothing is paired without a graph. Without the
// provisioner table nothing is paired or batched, and a plan of the whole
// catalogue then fails in matrixOutputs.
let matrices = plan;
const excludedApps = staticProvisionerIds(await readFile(join(repoRoot, E2E_TEST_DATA), 'utf8').catch(() => ''));
if (excludedApps && graph && !draft && !withheld && !release && ['pull_request', 'push'].includes(process.env.GITHUB_EVENT_NAME)) {
  matrices = pairLinuxTests(plan, { excludedApps });
}
const single = {
  apps: deferUnits || ['gpu', 'site'].includes(scope) ? none : matrices.apps,
  browserApps: withheld || ['gpu', 'site'].includes(scope) ? none : matrices.browserApps,
};
// ci.yml runs the light apps in batches. Other consumers (releases and the local CLI) read one row per app.
const batch = process.argv.includes('--batch');
const scoped = {
  ...(batch ? batchLinuxTests({ selected: plan.selected, ...single }, { excludedApps }) : single),
  gpuApps: withheld || scope === 'site' ? none : plan.gpuApps,
  releaseApps: ['gpu', 'site'].includes(scope) ? none : plan.releaseApps,
  site: scope === 'site' || (scope !== 'gpu' && plan.site && !withheld),
};
// A push, the nightly and a dispatch run the easter egg every time; a pull request skips it only when no changed path can reach it.
const everyRun = Boolean(process.env.GITHUB_EVENT_NAME) && process.env.GITHUB_EVENT_NAME !== 'pull_request';
const easterEgg = scope === 'site' || (scope !== 'gpu' && (everyRun || plan.easterEgg.length > 0));
// Ready PRs, pushes, nightlies and dispatches run all shared package suites; drafts skip them when only app/docs files changed.
const packageTests = !draft || plan.packageTests.length > 0;
const emptyMatrix = { include: [{ app: '__none__', path: '', runtime: '', rust_wasm: false, python_reference: false, shared_runtime: false, browser_test: false, hardware_gpu: false, app_scoped_runtime: false, release_test: 'test', heavy_tests: false }] };
const fallback = (fallbackReason || (plan.reasons.fallback ?? '')).replace(/\s+/g, ' ');
// A wide change gives every app the same long list; keep the outputs small.
const REASONS_SHOWN = 10;
const shorten = (reasons) => reasons.length > REASONS_SHOWN
  ? [...reasons.slice(0, REASONS_SHOWN), `and ${reasons.length - REASONS_SHOWN} more`]
  : reasons;
const reasons = {
  fallback: fallback || null,
  apps: Object.fromEntries(Object.entries(plan.reasons.apps)
    .filter(([app]) => plan.selected.some((entry) => entry.id === app))
    .map(([app, list]) => [app, shorten(list)])),
  site: shorten(plan.reasons.site),
  easter_egg: shorten(plan.easterEgg),
};
const limits = batch && linuxMatrixLimits(scoped, process.env);
const emptyBatch = { include: [{ batch: '__none__', apps: '' }] };
function matrixOutputs(key, matrix, empty = emptyMatrix) {
  if (batch && matrix.include.length > MATRIX_ROWS) {
    const cause = excludedApps ? 'batch more apps (batchLinuxTests)' : `${E2E_TEST_DATA} is unreadable, so no browser test was batched`;
    throw new Error(`${key} has ${matrix.include.length} rows and GitHub expands ${MATRIX_ROWS}: ${cause}`);
  }
  return { [key]: JSON.stringify(matrix.include.length ? matrix : empty), [`has_${key}`]: String(matrix.include.length > 0) };
}
const outputs = {
  ...matrixOutputs('apps', scoped.apps),
  ...matrixOutputs('browser_apps', scoped.browserApps),
  ...(batch && {
    ...matrixOutputs('app_batches', scoped.appBatches, emptyBatch),
    ...matrixOutputs('browser_batches', scoped.browserBatches, emptyBatch),
    max_parallel: JSON.stringify(limits),
  }),
  gpu_apps: JSON.stringify(scoped.gpuApps.include.length ? scoped.gpuApps : emptyMatrix),
  release_apps: JSON.stringify(scoped.releaseApps.include.length ? scoped.releaseApps : emptyMatrix),
  selected_ids: JSON.stringify(plan.selected.map((app) => app.id)),
  has_gpu_apps: String(scoped.gpuApps.include.length > 0),
  has_release_apps: String(scoped.releaseApps.include.length > 0),
  all_apps: String(plan.allApps && !withheld),
  has_site: String(scoped.site),
  site_code: String(plan.siteCode),
  withheld: String(Boolean(withheld)),
  full_plan: String(fullPlan),
  fallback_reason: fallback,
  selection_reasons: JSON.stringify(reasons),
  easter_egg: easterEgg ? EASTER_EGG_OUTPUT.run : EASTER_EGG_OUTPUT.skip,
  package_tests: packageTests ? EASTER_EGG_OUTPUT.run : EASTER_EGG_OUTPUT.skip,
};

// The same reasons for a person: the job summary on GitHub, stderr locally.
const summary = fallback && !draft && !withheld
  ? [`Full catalog and site selected: ${fallback}`]
  : [
    `Selected ${plan.selected.length} of ${registry.apps.length} apps; site build ${draft || withheld ? 'deferred until ready' : scoped.site ? 'runs' : 'skipped'}.`,
    ...Object.entries(reasons.apps).map(([app, list]) => `- ${app}: ${list.join('; ')}`),
    ...reasons.site.map((reason) => `- site: ${reason}`),
  ];
if (limits && process.env.GITHUB_EVENT_NAME === 'push') {
  const active = Object.entries(limits).filter(([key]) => outputs[`has_${key}`] === 'true');
  if (active.length) summary.push(`Concurrent Linux app jobs by matrix — ${active.map(([key, slots]) => `${key} ${slots}`).join(', ')}.`);
}
if (graph && changedPaths.includes(OFFLINE_SOURCES)) {
  // Show the old whole-file rule next to the pin comparison, independently
  // of apps also selected by other files or deferred by draft policy.
  const previous = registry.apps.filter(({ id }) => reachableFrom(graph, `apps/${id}`).has(OFFLINE_SOURCES));
  const fullSite = reachableFrom(graph, SITE).has(OFFLINE_SOURCES);
  const impact = offlineImpact(OFFLINE_SOURCES, manifests.get(OFFLINE_SOURCES), graph, registry);
  const current = impact.shared ? 'full catalogue' : [...impact.owners].sort().join(', ') || 'none';
  summary.push(`Offline sources — previous file readers (${fullSite ? 'full site' : 'affected site'}) — ${previous.map(({ id }) => id).join(', ') || 'none'}.`,
    `Changed pin owners — ${current}. The plan above includes downstream readers and the rest of the diff.`);
}
summary.push(easterEgg ? `Homepage easter egg runs: ${scope === 'site' ? 'scope site' : everyRun ? `it runs on every ${process.env.GITHUB_EVENT_NAME} run` : reasons.easter_egg.join('; ')}.` : scope === 'gpu' ? 'Homepage easter egg skipped: scope gpu.' : 'Homepage easter egg skipped: every changed path lies in a tree it cannot read.');
summary.push(...notRepeated);
if (plan.bookkeeping.length) summary.push(`Release bookkeeping set aside (changelogs and version bumps, checked by workspace-contracts): ${plan.bookkeeping.length} ${plan.bookkeeping.length === 1 ? 'file' : 'files'}.`);
if (scope === 'gpu') summary.unshift('Scope gpu: only the macOS GPU suite of the selected apps runs.');
if (scope === 'site') summary.unshift('Scope site: only the composite site, its agentic checks and the homepage easter egg run.');
if (draft) summary.unshift('Draft feedback only: shared dependency coverage runs on ready_for_review and every subsequent ready PR push.');
const withheldAdvice = `Full plan withheld: ${withheld}. ${deferUnits ? 'The direct edits also cover most apps, so all app matrices are deferred.' : 'Only directly edited apps receive unit tests.'} Push changes in draft and wait for green ci and quality on that head before promotion. To test every app at this head, add the ${FULL_CI_LABEL} label and use "Re-run all jobs" on this run.`;
if (withheld) {
  summary.unshift(withheldAdvice);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Full plan withheld::${withheldAdvice}`);
}
console.error(summary.join('\n'));
// The push run after the merge reads this line.
if (process.env.GITHUB_EVENT_NAME === 'pull_request' && !draft && !withheld) console.error(testsLine(process.env.GITHUB_SHA, plan));
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `## App plan\n\n${summary.join('\n')}\n`);

if (process.env.GITHUB_OUTPUT) {
  await appendFile(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''),
  );
} else {
  console.log(JSON.stringify({ changedPaths, ...outputs }, null, 2));
}
