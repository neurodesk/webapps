import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import YAML from 'yaml';
import { createAppPlan } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry } from '../scripts/lib/apps-registry.mjs';
import { isDispatcher, isSharedFilter, pathGlob } from '../scripts/lib/workflow-gate.mjs';
import { NOT_DRAFT_CONDITION } from '../scripts/lib/native-workflow.mjs';

const workflow = async (name) => YAML.parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
// What pr-gate.yml answers without a checkout: false for a draft, true for
// every event other than pull_request. A ready pull request is decided by
// scripts/lib/workflow-gate.mjs; `reached` stands for its answer.
// Each native dispatcher's gate names every workflow it may call in its skip list for a draft.
const nativeCalls = JSON.stringify(YAML.parse(readFileSync(new URL('../.github/workflows/native.yml', import.meta.url), 'utf8')).jobs.gate.with.calls.split(' '));
const gate = (github, reached = true, callsList = nativeCalls) => {
  const run = github.event_name !== 'pull_request' || (!github.event?.pull_request?.draft && reached);
  return { gate: { result: 'success', outputs: { run: String(run), skips: run ? undefined : callsList } } };
};
// GitHub's contains() and fromJSON(), as native.yml's calls use them.
const text = (value) => (value === undefined || value === null ? '' : String(value)).toLowerCase();
const functions = {
  contains: (search, item) => (Array.isArray(search) ? search.includes(item) : text(search).includes(text(item))),
  startsWith: (search, item) => text(search).startsWith(text(item)),
  endsWith: (search, item) => text(search).endsWith(text(item)),
  cancelled: () => false,
  always: () => true,
  fromJSON: JSON.parse,
};
const evaluate = (expression, github, inputs = {}, needs = gate(github)) => runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), { github, inputs, needs, ...functions });

test('draft feedback selects direct app edits; ready PRs retain shared coverage', async () => {
  const registry = await loadAppsRegistry();
  const changed = ['apps/niimath/main.js', 'pnpm-workspace.yaml'];
  const draft = createAppPlan(registry, changed, null, new Map(), { draft: true });
  assert.deepEqual(draft.selected.map(({ id }) => id), ['niimath']);
  assert.deepEqual(draft.browserApps.include.map(({ app }) => app), ['niimath']);
  assert.equal(createAppPlan(registry, changed).selected.length, registry.apps.length);
  assert.equal(createAppPlan(registry, ['pnpm-workspace.yaml'], null, new Map(), { draft: true }).selected.length, 0);
  assert.equal(createAppPlan(registry, [], null, new Map(), { draft: true }).selected.length, registry.apps.length, 'unknown diff fails open to complete coverage');
});

test('ready and updated PRs run deferred native jobs; pushes and dispatches keep their entry jobs', async () => {
  let guarded = 0;
  let gated = 0;
  for (const file of await readdir(new URL('../.github/workflows', import.meta.url))) {
    if (!file.endsWith('.yml')) continue;
    const flow = await workflow(file);
    const usesGate = Object.hasOwn(flow.jobs, 'gate');
    if (usesGate) {
      gated++;
      // Drafts skip the gate at the workflow level (0 runners); ready PRs and non-PR events run it.
      const { shared_paths: shared, calls, sweeps, portable_app_paths: portableAppPaths, ...inputs } = flow.jobs.gate.with;
      assert.deepEqual({ ...flow.jobs.gate, with: inputs }, { if: NOT_DRAFT_CONDITION, uses: './.github/workflows/pr-gate.yml', permissions: { contents: 'read', actions: 'read', 'pull-requests': 'read' }, with: { workflow: file.slice(0, -'.yml'.length) } }, file);
      for (const list of [shared, calls, sweeps, portableAppPaths]) assert.ok(list === undefined || typeof list === 'string', `${file}: the gate's lists are strings`);
    }
    const dispatcher = isDispatcher(file.slice(0, -'.yml'.length));
    const dispatcherCalls = dispatcher ? JSON.stringify(flow.jobs.gate.with.calls.split(' ').filter(Boolean)) : nativeCalls;
    if (file !== 'ci.yml' && flow.on?.pull_request?.types?.includes('ready_for_review')) {
      for (const [id, job] of Object.entries(flow.jobs)) {
        if (id === 'gate' || (job.needs && job.needs !== 'gate')) continue;
        // Fast quality checks (correctness, unused-code, dependencies) still run on drafts; mutation defers.
        if (file === 'quality.yml' && (id === 'correctness' || id === 'unused-code' || id === 'dependencies')) continue;
        assert.equal(evaluate(job.if ?? 'true', {
          event_name: 'pull_request', event: { pull_request: { draft: true } },
        }, {}, gate({ event_name: 'pull_request', event: { pull_request: { draft: true } } }, true, dispatcherCalls)), false, `${file}: entry job ${id} must defer drafts or be restricted to non-PR events`);
      }
    }
    for (const [id, job] of Object.entries(flow.jobs)) {
      const deferred = String(job.if).includes('!github.event.pull_request.draft');
      const waits = String(job.if).includes('needs.gate.outputs.run');
      if (!deferred && !waits) continue;
      if (file === 'ci.yml') continue;
      if (dispatcher && id === 'full-plan-withheld') continue;
      guarded++;
      if (waits) {
        if (file === 'neuroflow.yml' && id === 'exported-template') {
          // exported-template fails open past select (skipped on non-PR events or failed selector),
          // while still gating strictly on needs.gate.result == 'success'.
          assert.deepEqual(job.needs, ['gate', 'select'], `${file}: ${id} waits for gate and select`);
          assert.match(job.if, /needs\.gate\.result == 'success'/, `${file}: ${id} respects a failed gate`);
          assert.equal(evaluate(job.if, { event_name: 'pull_request', event: { pull_request: { draft: false } } }, {}, { gate: { result: 'failure', outputs: { run: '' } } }), false, `${file}: ${id} skips when gate fails`);
        } else {
          assert.equal(job.needs, 'gate', `${file}: ${id} reads the gate it waits for`);
          assert.doesNotMatch(job.if, /always\(|cancelled\(|failure\(/, `${file}: ${id} respects a failed gate`);
        }
        const ready = { event_name: 'pull_request', event: { pull_request: { draft: false } } };
        assert.equal(evaluate(job.if, ready, {}, gate(ready, false, dispatcherCalls)), false, `${file}: ${id} skips a pull request that does not reach it`);
      }
      if (file === 'quality.yml') {
        for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) assert.ok(flow.on.pull_request.types.includes(action), `${file} ${action}`);
        for (const draft of [true, false]) {
          const github = { event_name: 'pull_request', base_ref: 'main', event: { pull_request: { draft } } };
          assert.equal(evaluate(job.if, github), !draft, `${file}: ${id}`);
          assert.equal(evaluate(job.if, { ...github, base_ref: 'stack' }), !draft && id !== 'ready-quality', `${file}: ${id} on a stacked PR`);
        }
        continue;
      }
      for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) assert.ok(flow.on.pull_request.types.includes(action), `${file} ${action}`);
      for (const draft of [true, false]) {
        assert.equal(evaluate(job.if, { event_name: 'pull_request', event: { pull_request: { draft } } }, {}, gate({ event_name: 'pull_request', event: { pull_request: { draft } } }, true, dispatcherCalls)), !draft, `${file}: ${id}`);
      }
      const sweeps = dispatcher ? flow.jobs.gate.with.sweeps.split(' ').filter(Boolean) : null;
      for (const event_name of ['push', 'schedule', 'workflow_dispatch']) {
        // neuroflow.yml's select job only narrows PR templates; other events skip it and run both templates.
        const expected = file === 'neuroflow.yml' && id === 'select'
          ? false
          : dispatcher && id !== 'gate' && event_name === 'schedule' ? sweeps.includes(id) : true;
        assert.equal(evaluate(job.if, { event_name, event: {} }, {}, gate({ event_name, event: {} }, true, dispatcherCalls)), expected, `${file}: ${id} (${event_name})`);
      }
    }
  }
  assert.ok(guarded > 30);
  assert.ok(gated > 20);
});

test('main CI can finish while PR pushes cancel their predecessors', async () => {
  const flow = await workflow('ci.yml');
  for (const event_name of ['push', 'schedule', 'workflow_dispatch', 'pull_request']) {
    assert.equal(evaluate(flow.concurrency['cancel-in-progress'], { event_name }), event_name === 'pull_request');
  }
  assert.ok(flow.on.pull_request.types.includes('ready_for_review'));
  const plan = flow.jobs['app-plan'].steps.find(({ id }) => id === 'plan');
  assert.equal(evaluate(plan.env.CI_DRAFT, { event_name: 'push', event: {} }), false);
  assert.equal(evaluate(plan.env.CI_DRAFT, { event_name: 'pull_request', event: { pull_request: { draft: true } } }), true);
});

test('a ready pull request over its full-plan budget fails instead of passing on the draft plan', async () => {
  const flow = await workflow('ci.yml');
  const plan = flow.jobs['app-plan'];
  assert.equal(plan.permissions['pull-requests'], 'read');
  assert.equal(plan.outputs.withheld, '${{ steps.plan.outputs.withheld }}');
  const job = flow.jobs['full-plan-withheld'];
  assert.deepEqual([job.needs].flat(), ['app-plan']);
  assert.equal(job.if, "needs.app-plan.outputs.withheld == 'true'");
  assert.match(job.steps.at(-1).run, /Re-run all jobs[\s\S]*\nexit 1|Re-run all jobs[\s\S]*exit 1/);
  // The budget counts the runs that start the marker job (FULL_PLAN_JOB in scripts/lib/ci-usage.mjs).
  assert.equal(plan.outputs.full_plan, '${{ steps.plan.outputs.full_plan }}');
  const marker = flow.jobs['full-plan'];
  assert.deepEqual([marker.needs].flat(), ['app-plan']);
  assert.equal(marker.if, "needs.app-plan.outputs.full_plan == 'true'");
});

test('a dispatched run asks for its scope and only the jobs of that scope start', async () => {
  const flow = await workflow('ci.yml');
  const scope = flow.on.workflow_dispatch.inputs.scope;
  assert.deepEqual(scope.options, ['affected', 'all', 'gpu', 'site']);
  assert.equal(scope.default, 'affected');
  const dispatch = { event_name: 'workflow_dispatch', event: {} };
  const condition = (id) => flow.jobs[id].if.replaceAll('needs.app-plan', "needs['app-plan']");
  const starts = (id, inputs, outputs = {}, github = dispatch, result = 'success') => evaluate(condition(id), github, inputs, { 'app-plan': { result, outputs: { has_site: 'true', has_gpu_apps: 'true', ...outputs } } });
  for (const id of ['workspace-contracts', 'homepage-easter-egg']) {
    assert.equal(starts(id, { scope: 'affected' }), true, id);
    assert.equal(starts(id, { scope: 'gpu' }), false, id);
  }
  assert.equal(starts('workspace-contracts', { scope: 'site' }), false);
  // A dispatch runs the easter egg in every scope but gpu, whatever the plan says, as a push and the nightly do.
  for (const scope of ['affected', 'all', 'site']) assert.equal(starts('homepage-easter-egg', { scope }, { easter_egg: 'skip' }), true, scope);
  for (const event_name of ['push', 'schedule']) assert.equal(starts('homepage-easter-egg', {}, { easter_egg: 'skip' }, { event_name, event: {} }), true, event_name);
  // A pull request skips it only when the plan succeeded and wrote skip (every case: test/ci-required-jobs.test.mjs).
  const pull = { event_name: 'pull_request', event: { action: 'synchronize', pull_request: { draft: false } } };
  assert.equal(starts('homepage-easter-egg', {}, { easter_egg: 'skip' }, pull), false);
  assert.equal(starts('homepage-easter-egg', {}, { easter_egg: 'run' }, pull), true);
  assert.equal(starts('homepage-easter-egg', {}, { easter_egg: '' }, pull), true);
  assert.equal(starts('homepage-easter-egg', {}, {}, pull, 'failure'), true);
  // The plan decides the site build of a dispatch (has_site is false for the gpu scope); pushes and the nightly always build it.
  assert.equal(starts('composite-site', { scope: 'gpu' }, { has_site: 'false' }), false);
  assert.equal(starts('composite-site', { scope: 'site' }), true);
  for (const event_name of ['push', 'schedule']) {
    assert.equal(evaluate(condition('composite-site'), { event_name, event: {} }, {}, { 'app-plan': { outputs: { has_site: 'false' } } }), true, event_name);
  }
  assert.equal(starts('browser-e2e-gpu', { scope: 'gpu' }, { all_apps: 'true' }), true);
});

test('returning to draft cancels the prior run without starting CI jobs', async () => {
  const flow = await workflow('ci.yml');
  assert.ok(flow.on.pull_request.types.includes('converted_to_draft'));
  const skipped = new Set();
  for (const [id, job] of Object.entries(flow.jobs)) {
    const needs = [job.needs ?? []].flat();
    if (needs.length) {
      assert.ok(needs.every(dependency => skipped.has(dependency)), `${id} depends on skipped jobs`);
      // A job that runs past a skipped dependency must not start on its own.
      if (/always\(|!cancelled\(/.test(job.if ?? '')) {
        const none = Object.fromEntries(needs.map((dependency) => [dependency, { result: 'skipped', outputs: {} }]));
        assert.equal(evaluate(job.if.replace(/needs\.([\w-]+)/g, "needs['$1']"), { event_name: 'pull_request', event: { action: 'converted_to_draft', pull_request: { draft: true } } }, {}, none), false, `${id} must respect skipped dependencies`);
      }
    } else {
      assert.equal(evaluate(job.if, { event: { action: 'converted_to_draft' } }), false, id);
      for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', undefined]) {
        assert.equal(evaluate(job.if, { event: { action } }), true, `${id}: ${action}`);
      }
    }
    skipped.add(id);
  }
});

test('NeuroFlow and the SDC registration gate start for a pull request only on their own paths', async () => {
  // Both take hours of runner time. A shared change reaches them nightly, and the SDC gate on main.
  // A merge starts no NeuroFlow run: the nightly covers it, and a failure there opens an issue.
  // Their gate only sets release bookkeeping aside; with no shared filter, their nightly run is not a sweep.
  for (const file of ['neuroflow.yml', 'sdc-registration-gate.yml']) {
    const flow = await workflow(file);
    const own = flow.on.pull_request.paths;
    assert.deepEqual(own.filter(isSharedFilter), [], `${file} filters pull requests on shared paths`);
    assert.equal(flow.jobs.gate.uses, './.github/workflows/pr-gate.yml', file);
    // A nested file each pull request filter matches, which the SDC gate's push filter has to match too.
    const sample = (filter) => filter.replace('**', 'nested/file.js').replace('*', 'name');
    for (const filter of own) assert.ok(pathGlob(filter).test(sample(filter)), `${file}: ${sample(filter)} is a file ${filter} matches`);
    assert.ok(flow.on.schedule.length, `${file} keeps its nightly run`);
    if (file === 'neuroflow.yml') {
      assert.equal(flow.on.push, undefined);
      continue;
    }
    // The SDC gate also lists the few files it imports from other packages.
    const push = flow.on.push.paths;
    const covers = push.map(pathGlob);
    assert.deepEqual(own.filter((filter) => !covers.some((glob) => glob.test(sample(filter)))), [], `${file}: a push to main covers every pull request path`);
    assert.ok(push.some(isSharedFilter), `${file} keeps its shared filters on main`);
    assert.deepEqual(flow.on.push.branches, ['main']);
  }
});

test('native driver filters are generated from their imported files', () => {
  execFileSync(process.execPath, ['scripts/sync-native-driver-paths.mjs', '--check']);
});


test('DWI2TRX preserves manual tracking-only selection', async () => {
  const flow = await workflow('dwi2trx-native.yml');
  const github = { event_name: 'workflow_dispatch', event: {} };
  for (const tracking_only of [true, false]) {
    for (const id of ['web-app-reference', 'portable']) {
      assert.equal(evaluate(flow.jobs[id].if, github, { tracking_only }), !tracking_only);
    }
    assert.equal(evaluate(flow.jobs.tracking.if, github, { tracking_only }), tracking_only);
  }
});

test('the interface audit reads the example cache the job restored, filled and saves from main', async () => {
  const { steps } = (await workflow('ci.yml')).jobs['site-audit'];
  const position = (description, matches) => {
    const found = steps.flatMap((step, index) => matches(step) ? [index] : []);
    assert.equal(found.length, 1, `site-audit has one step that ${description}`);
    return found[0];
  };
  const restoreAt = position('restores the examples', step => String(step.uses).startsWith('actions/cache/restore@') && step.with.key.startsWith('example-assets-'));
  const fillAt = position('fills the example cache', step => step.run?.includes('scripts/fetch-example-cache.mjs'));
  const saveAt = position('saves the examples', step => String(step.uses).startsWith('actions/cache/save@') && step.with.key.includes('example-cache'));
  const auditAt = position('audits the interfaces', step => step.run === 'pnpm audit:interfaces');
  const [restore, fill, save, audit] = [restoreAt, fillAt, saveAt, auditAt].map(index => steps[index]);
  assert.ok(restoreAt < fillAt && fillAt < saveAt && fillAt < auditAt, 'restore, then fill, then save and audit');
  const directory = restore.with.path;
  // The cache's contents follow the lock, the examples and the list of apps the audit runs offline.
  for (const source of ['registry/offline-assets.lock.json', 'apps/*/examples.json', 'scripts/lib/example-asset-cache.mjs']) {
    assert.ok(restore.with.key.includes(`'${source}'`), `the cache key changes with ${source}`);
  }
  assert.match(directory, /^\$\{\{ runner\.temp \}\}\/[\w-]+$/);
  assert.equal(fill.env.EXAMPLE_ASSET_CACHE, directory, 'the fill writes the restored directory');
  assert.match(fill.run, /fetch-example-cache\.mjs "\$EXAMPLE_ASSET_CACHE" --prune$/);
  // The fill runs over every app, so main never saves a partial copy (and --prune refuses SMOKE_APPS).
  assert.equal(fill.env.SMOKE_APPS, undefined);
  assert.equal(audit.env.EXAMPLE_ASSET_CACHE, directory, 'the audit reads the filled directory instead of the network');
  assert.equal(save.with.path, directory, 'the save stores the filled directory');
  assert.equal(save.with.key, `\${{ steps.${restore.id}.outputs.cache-primary-key }}`, 'the save uses the key the restore looked up');
  assert.ok(restore.with['restore-keys'] && restore.with.key.startsWith(restore.with['restore-keys']), 'an older copy is restored and topped up');
  const saves = ref => runInNewContext(save.if.replace(/\.(\w+-[\w-]+)/g, '["$1"]'), { github: { ref }, steps: { [restore.id]: { outputs: { 'cache-hit': 'false' } } } });
  assert.equal(saves('refs/heads/main'), true);
  assert.equal(saves('refs/pull/809/merge'), false, 'a pull request stores no second copy');
  const diskAt = steps.flatMap((step, index) => /^df\b/.test(step.run ?? '') ? [index] : []);
  assert.ok(diskAt.some(index => index < restoreAt), 'free disk space is logged before the restore');
  assert.ok(diskAt.some(index => index > fillAt && index < auditAt), 'free disk space is logged after the fill');
});

test('superseded per-commit caches are deleted by a job that holds nothing else', async () => {
  const ci = await workflow('ci.yml');
  const pages = await workflow('deploy-pages.yml');
  assert.equal(pages.jobs['turbo-cache-retention'], undefined, 'only CI publishes and prunes the per-commit build cache');
  const standalone = await workflow('standalone.yml');
  const build = (await workflow('../actions/build-composite/action.yml')).runs;
  const cacheKey = (job, prefix) => job.steps
    .flatMap(step => step.uses === './.github/actions/build-composite' ? build.steps : [step])
    .map(step => step.with?.key).find(key => key?.startsWith(prefix));
  const retentionJobs = [
    ['ci.yml', ci, 'example-cache-retention', 'site-audit', 'example-assets-'],
    ['ci.yml', ci, 'turbo-cache-retention', 'composite-site', 'turbo-ci-'],
    ['standalone.yml', standalone, 'turbo-cache-retention', 'bundle', 'standalone-turbo-'],
  ];
  const allowedWriters = new Map();
  for (const [file, , id] of retentionJobs) {
    if (!allowedWriters.has(file)) allowedWriters.set(file, new Set());
    allowedWriters.get(file).add(id);
  }
  for (const [file, flow, id, saver, prefix] of retentionJobs) {
    const job = flow.jobs[id];
    assert.ok(job, `${file} deletes superseded ${prefix} caches`);
    assert.ok(cacheKey(flow.jobs[saver], prefix), `${file}: ${saver} saves the ${prefix} caches`);
    assert.ok([job.needs].flat().includes(saver), `${file}: ${id} runs once ${saver} has saved its cache`);
    assert.deepEqual(job.permissions, { actions: 'write' }, `${file}: ${id} can delete caches and nothing else`);
    assert.equal(job['continue-on-error'], true, `${file}: a failed cleanup does not fail the run`);
    assert.ok(job.steps.every(step => !step.uses), `${file}: ${id} runs no action with its write token`);
    const [{ run, env }] = job.steps;
    assert.equal(job.steps.length, 1);
    // Newest first, and everything after the first is deleted.
    assert.match(run, new RegExp(`^gh cache list --ref "\\$CACHE_REF" --key ${prefix} --sort created_at --order desc --limit 100 --json id --jq '\\.\\[1:\\]\\[\\]\\.id' \\|\\s+xargs --no-run-if-empty --max-args 1 gh cache delete\\s*$`));
    assert.deepEqual(Object.keys(env).sort(), ['CACHE_REF', 'GH_REPO', 'GH_TOKEN']);
    for (const [other, { needs }] of Object.entries(flow.jobs)) {
      assert.ok(![needs].flat().includes(id), `${file}: ${other} does not wait for the cleanup`);
    }
    for (const [other, { permissions }] of Object.entries(flow.jobs)) {
      if (!allowedWriters.get(file).has(other)) assert.notEqual(permissions?.actions, 'write', `${file}: only cache retention jobs may delete caches (${other})`);
    }
    assert.notEqual(flow.permissions.actions, 'write', `${file}: the write permission is the job's alone`);
  }
  for (const [job, ref] of [
    [ci.jobs['example-cache-retention'], 'refs/heads/main'],
    [ci.jobs['turbo-cache-retention'], 'refs/heads/main'],
    [standalone.jobs['turbo-cache-retention'], 'refs/heads/main'],
  ]) {
    assert.equal(job.steps[0].env.CACHE_REF, ref);
    assert.equal(job.if, "github.ref == 'refs/heads/main'", 'only main saves, so only main has a copy to supersede');
  }
});
