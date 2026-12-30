import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import { dataKey } from '../scripts/e2e-data-key.mjs';
import { identity, passingDraft } from '../scripts/verify-draft.mjs';
import { BATCH_APPS, batchLinuxTests, createAppPlan, E2E_TEST_DATA, linuxMatrixLimits, MATRIX_ROWS, pairLinuxTests, PAIRED_RUNTIMES, staticProvisionerIds } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { captureInterface } from '../scripts/lib/audit-capture.mjs';
import { mergeToLive } from '../scripts/lib/ci-measures.mjs';
import { OFFLINE_LOCK, OFFLINE_SOURCES, offlineImpact } from '../scripts/lib/offline-impact.mjs';
import { decideWorkflow, mainWorkflow } from '../scripts/lib/workflow-gate.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const read = (path) => readFileSync(join(repoRoot, path), 'utf8');
const flow = (name) => parse(read(`.github/workflows/${name}.yml`));
const registry = await loadAppsRegistry();
const graph = { root: repoRoot, offlineReaders: new Set(), edges: new Map(), jobScripts: new Map() };
const diff = (before, after) => ({ before: JSON.stringify(before), after: JSON.stringify(after) });
const sources = { schemaVersion: 1, apps: { bison: [{ url: 'shared', sha256: 'v1' }], hmc: [{ url: 'shared', sha256: 'v1' }] }, python: {}, exclusions: [] };
const ci = flow('ci');

test('source membership stays local, shared pins reach all readers and uncertain changes widen', () => {
  const impact = (after) => offlineImpact(OFFLINE_SOURCES, diff(sources, after), graph, registry);
  assert.deepEqual(impact({ ...sources, apps: { hmc: sources.apps.hmc } }).owners, new Set(['bison']));
  const updated = { ...sources, apps: { ...sources.apps, hmc: [{ url: 'shared', sha256: 'v2' }] } };
  assert.deepEqual(impact(updated).owners, new Set(['bison', 'hmc']));
  for (const change of [{ python: { wheels: ['new'] } }, { exclusions: ['file'] }, { future: {} }, { apps: { bison: [{ url: 'u', future: true }] } }, { apps: null }, { apps: { unregistered: [] } }]) {
    assert.ok(impact({ ...sources, ...change }).shared);
  }
  const comparison = diff(sources, updated);
  assert.ok(offlineImpact(OFFLINE_SOURCES, comparison, { ...graph, offlineReaders: ['packages/new/read.js'] }, registry).shared);
  assert.ok(offlineImpact(OFFLINE_SOURCES, { ...comparison, before: '{' }, graph, registry).shared);
  assert.ok(offlineImpact(OFFLINE_LOCK, undefined, graph, registry).shared);
  const plan = createAppPlan(registry, [OFFLINE_SOURCES], graph, new Map([[OFFLINE_SOURCES, comparison]]));
  assert.deepEqual(new Set(plan.selected.map((app) => app.id)), new Set(['bison', 'hmc']));
  assert.equal(plan.site, true);
  assert.equal(plan.siteCode, false);
});

test('transitive lock deletions and model hashes affect readers, unknown pin ownership runs everything', () => {
  const digest = JSON.parse(read('models/syncro.manifest.json')).assets.find((asset) => asset.sha256).sha256;
  const old = { schemaVersion: 1, apps: { bison: ['a'] }, assets: { a: { sha256: 'root', dependencies: ['b'] }, b: { sha256: digest } } };
  const next = { ...old, assets: { a: old.assets.a } };
  const affected = offlineImpact(OFFLINE_LOCK, diff(old, next), graph, registry);
  for (const pin of [{ sha256: digest, kind: 'python-wheel' }, { sha256: digest, kind: 'python-runtime' }, { sha256: digest, dependencies: [null] }, { sha256: digest, future: 'value' }, {}, null]) {
    const after = { ...old, assets: { ...old.assets, b: pin } };
    assert.ok(offlineImpact(OFFLINE_LOCK, diff(old, after), graph, registry).shared);
  }
  assert.ok(affected.owners.has('bison'));
  assert.ok(affected.owners.has('syncro'));
  assert.ok(offlineImpact(OFFLINE_LOCK, diff(old, { ...old, assets: { ...old.assets, unknown: {} } }), graph, registry).shared);
  // Deleting a stale non-Python orphan referenced by no app or app input stays narrow,
  // while adding or modifying an unowned entry still widens to the whole catalogue.
  const stale = { ...old, assets: { ...old.assets, orphan: { sha256: 'e'.repeat(64), bytes: 10, kind: 'example', dependencies: [] } } };
  assert.deepEqual(offlineImpact(OFFLINE_LOCK, diff(stale, old), graph, registry).owners, new Set());
  assert.ok(offlineImpact(OFFLINE_LOCK, diff(old, stale), graph, registry).shared);
  const modifiedOrphan = { ...stale, assets: { ...stale.assets, orphan: { ...stale.assets.orphan, bytes: 11 } } };
  assert.ok(offlineImpact(OFFLINE_LOCK, diff(stale, modifiedOrphan), graph, registry).shared);
  const digestOrphan = { ...old, assets: { ...old.assets, orphan: { sha256: digest, bytes: 10, kind: 'model', dependencies: [] } } };
  assert.deepEqual(offlineImpact(OFFLINE_LOCK, diff(digestOrphan, old), graph, registry).owners, new Set(['syncro']));

  // Auxiliary manifests (models/sdc-synb0.manifest.json, models/syncro-tutorials.manifest.json)
  // are indexed by their `app` field for both offline ownership and e2e data cache keys.
  const synb0Digest = JSON.parse(read('models/sdc-synb0.manifest.json')).assets[0].sha256;
  const synb0Orphan = { ...old, assets: { ...old.assets, synb0: { sha256: synb0Digest, bytes: 10, kind: 'model', dependencies: [] } } };
  assert.deepEqual(offlineImpact(OFFLINE_LOCK, diff(synb0Orphan, old), graph, registry).owners, new Set(['sdc']));
  const tutorialDigest = JSON.parse(read('models/syncro-tutorials.manifest.json')).assets[0].sha256;
  const tutorialOrphan = { ...old, assets: { ...old.assets, tutorial: { sha256: tutorialDigest, bytes: 10, kind: 'example', dependencies: [] } } };
  assert.deepEqual(offlineImpact(OFFLINE_LOCK, diff(tutorialOrphan, old), graph, registry).owners, new Set(['syncro']));
  const lock = JSON.parse(read(OFFLINE_LOCK));
  const synb0Url = JSON.parse(read('models/sdc-synb0.manifest.json')).base_url + JSON.parse(read('models/sdc-synb0.manifest.json')).assets[0].filename;
  const mutated = structuredClone(lock);
  mutated.assets[synb0Url].sha256 = '0'.repeat(64);
  assert.notEqual(dataKey(repoRoot, 'sdc', lock), dataKey(repoRoot, 'sdc', mutated));
});

test('the NODDI slab reaches HMC but leaves BISON and LST-AI jobs and caches alone', () => {
  const lock = JSON.parse(read(OFFLINE_LOCK));
  const url = JSON.parse(read('packages/hmc/validation/browser-reference.json')).cases[0].inputs.dwi.url;
  assert.ok(JSON.parse(read('apps/noddi/examples.json')).some((example) => example.files.some((file) => file.url === url)));
  const changed = structuredClone(lock);
  changed.assets[url].sha256 = 'f'.repeat(64);
  const args = { changedPaths: [OFFLINE_LOCK], registry, graph, root: repoRoot, manifests: new Map([[OFFLINE_LOCK, diff(lock, changed)]]) };
  for (const [name, run] of [['hmc', true], ['bison', false], ['lst-ai', false]]) {
    const config = flow(`${name}-native`);
    assert.equal(decideWorkflow({ flow: config, ...args }).run, run, name);
    assert.equal(mainWorkflow({ flow: config, ...args, event: 'schedule' }).run, run, name);
    assert.equal(dataKey(repoRoot, name, lock) !== dataKey(repoRoot, name, changed), run, name);
  }
  assert.equal(decideWorkflow({ flow: flow('bison-native'), ...args, manifests: new Map() }).run, true);
  assert.equal(decideWorkflow({ flow: flow('bison-native'), ...args, changedPaths: [OFFLINE_LOCK, 'packages/bison/bin/bison.js'] }).run, true);
  const unrelated = new Map([[OFFLINE_SOURCES, diff(sources, { ...sources, apps: { bison: sources.apps.bison } })]]);
  const python = new Map([[OFFLINE_SOURCES, diff(sources, { ...sources, python: { base: 'changed' } })]]);
  for (const [manifests, run] of [[unrelated, false], [python, true]]) {
    const options = { flow: flow('dicompare-native'), ...args, changedPaths: [OFFLINE_SOURCES], manifests };
    assert.equal(decideWorkflow(options).run, run);
    assert.equal(mainWorkflow({ ...options, event: 'schedule' }).run, run);
  }
});

test('both the shared FLAIR and the app-specific T1 pin reach LST-AI validation', () => {
  const lock = JSON.parse(read(OFFLINE_LOCK));
  const { files } = JSON.parse(read('apps/lst-ai/examples.json'))[0];
  const config = flow('lst-ai-native');
  for (const role of ['flair', 't1']) {
    const { url } = files.find(file => file.role === role);
    const changed = structuredClone(lock);
    changed.assets[url].sha256 = 'f'.repeat(64);
    const manifests = new Map([[OFFLINE_LOCK, diff(lock, changed)]]);
    const args = { flow: config, changedPaths: [OFFLINE_LOCK], registry, graph, root: repoRoot, manifests };
    assert.equal(decideWorkflow(args).run, true, role);
    assert.equal(mainWorkflow({ ...args, event: 'schedule' }).run, true, role);
    assert.notEqual(dataKey(repoRoot, 'lst-ai', lock), dataKey(repoRoot, 'lst-ai', changed), role);
  }
});

test('only single-lane, lightweight non-provisioned apps share an install and a prebuilt production bundle', () => {
  const excludedApps = staticProvisionerIds(read(E2E_TEST_DATA));
  assert.ok(excludedApps instanceof Set && excludedApps.size > 0, 'parses provisioners statically');
  assert.equal(staticProvisionerIds('not valid javascript {{{'), null);
  const plan = createAppPlan(registry);
  const paired = pairLinuxTests(plan, { excludedApps });
  const moved = paired.browserApps.include.filter((entry) => entry.run_unit);
  const expected = registry.apps
    .filter((app) => app.ci.browser_test
      && PAIRED_RUNTIMES.includes(app.runtime)
      && !excludedApps.has(app.id)
      && !app.ci.hardware_gpu
      && !app.ci.toolchains.includes('rust-wasm')
      && !app.ci.toolchains.includes('python-reference')
      && !app.ci.shared_runtime
      && app.app_scoped_runtime_families.length === 0
      && (app.ci.release_test ?? 'test') === 'test'
      && !app.ci.e2e_shards)
    .map((app) => app.id)
    .sort();
  assert.ok(expected.length > 0, `expected lightweight paired apps, got ${expected.length}`);
  assert.deepEqual(moved.map((entry) => entry.app).sort(), expected);
  assert.deepEqual([...paired.apps.include, ...moved].map((entry) => entry.app).sort(), plan.apps.include.map((entry) => entry.app).sort());
  assert.equal(paired.browserApps.include.length, plan.browserApps.include.length);
  for (const { app } of moved) {
    const scripts = JSON.parse(read(`apps/${app}/package.json`)).scripts;
    assert.ok(scripts.test && scripts.build && scripts['test:e2e'], `${app} declares test, build, test:e2e`);
    assert.equal(scripts.pretest, undefined, `${app} has no pretest hook`);
    assert.equal(scripts.posttest, undefined, `${app} has no posttest hook`);
    assert.equal(scripts.prebuild, undefined, `${app} has no prebuild hook`);
  }
  for (const change of [{ hardware_gpu: true }, { rust_wasm: true }, { python_reference: true }, { shared_runtime: true }, { app_scoped_runtime: true }, { runtime: 'static-esm' }, { shard: '1/2' }, { shard_match: 'a.spec.js' }, { shard_ignore: 'a.spec.js' }, { release_test: 'test:other' }]) {
    const entry = { ...moved[0], run_unit: undefined, ...change };
    assert.equal(pairLinuxTests({ apps: { include: [entry] }, browserApps: { include: [entry] } }).apps.include.length, 1);
  }
  // Configured multi-shard apps stay unpaired even when shared-code changes collapse them to one browser row.
  const shardedApp = registry.apps.find((app) => Boolean(app.ci.e2e_shards));
  assert.ok(shardedApp, 'at least one configured sharded app exists');
  const collapsedRow = { ...moved[0], app: shardedApp.id, run_unit: undefined };
  assert.equal(
    pairLinuxTests({ selected: [shardedApp], apps: { include: [collapsedRow] }, browserApps: { include: [collapsedRow] } }).apps.include.length,
    1,
    'configured e2e_shards disqualifies pairing even when collapsed',
  );
  // Provisioned apps stay unpaired when passed via excludedApps.
  const provisionedId = [...excludedApps][0];
  const provisionedRow = { ...moved[0], app: provisionedId, run_unit: undefined };
  assert.equal(
    pairLinuxTests({ apps: { include: [provisionedRow] }, browserApps: { include: [provisionedRow] } }, { excludedApps }).apps.include.length,
    1,
    'excludedApps disqualifies pairing',
  );
});

test('promotion requires an identical, trusted, recent draft and positive evidence of every test step', async () => {
  const repository = 'org/repo';
  const repo = { full_name: repository };
  const user = { id: 42, login: 'contributor' };
  const pr = { number: 8, user, head: { repo, sha: 'a'.repeat(40) }, base: { repo, ref: 'main', sha: 'b'.repeat(40) } };
  const event = { action: 'ready_for_review', pull_request: pr };
  const env = {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_ATTEMPT: '1', GITHUB_REF: 'refs/pull/8/merge',
    GITHUB_REPOSITORY: repository, GITHUB_SHA: 'c'.repeat(40), GITHUB_WORKFLOW_SHA: 'd'.repeat(40),
    GITHUB_JOB: 'workspace-contracts', ImageOS: 'ubuntu', ImageVersion: '1', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
  };
  const writer = async (path) => {
    assert.equal(path, 'collaborators/contributor/permission');
    return { permission: 'write', user };
  };
  const input = await identity(event, env, ['22.1'], writer);
  assert.ok(input.key);
  const draft = { action: 'synchronize', pull_request: { ...pr, draft: true } };
  const admin = async () => ({ permission: 'admin', user });
  assert.equal((await identity(draft, env, ['22.1'], admin)).key, input.key);
  for (const phase of [draft, event]) {
    const member = { ...phase, pull_request: { ...phase.pull_request, author_association: 'MEMBER' } };
    for (const response of [null, {}, { permission: 'read', user }, { permission: 'none', user }, { permission: 'admin', user: { id: 43 } }]) {
      assert.equal(await identity(member, env, ['22.1'], async () => response), null);
    }
    const unavailable = async () => { throw new Error('API unavailable'); };
    assert.equal(await identity(member, env, ['22.1'], unavailable), null);
  }
  for (const [change, reason] of [
    [{ ImageVersion: undefined }, 'missing ImageVersion'],
    [{ GITHUB_RUN_ATTEMPT: '2' }, 'rerun'],
    [{ GITHUB_EVENT_NAME: 'push' }, 'missing pull request'],
    [{ GITHUB_REF: 'refs/heads/main' }, 'unexpected base or merge ref'],
    [{ GITHUB_WORKFLOW_SHA: 'invalid' }, 'invalid workflow SHA'],
    [{ GITHUB_JOB: 'package-tests' }, 'unknown job or shard'],
  ]) {
    const messages = [];
    assert.equal(await identity(event, { ...env, ...change }, ['22.1'], writer, message => messages.push(message)), null);
    assert.deepEqual(messages, [reason]);
  }
  for (const change of [{ user: undefined }, { head: { ...pr.head, repo: { full_name: 'fork' } } }, { labels: [{ name: 'full-ci' }] }]) {
    assert.equal(await identity({ ...event, pull_request: { ...pr, ...change } }, env, ['22.1'], writer), null);
  }
  assert.equal(await identity({ ...event, action: 'synchronize' }, env, ['22.1'], writer), null);
  for (const change of [{ GITHUB_SHA: 'e'.repeat(40) }, { GITHUB_WORKFLOW_SHA: 'f'.repeat(40) }, { ImageVersion: '2' }, { GITHUB_JOB: 'package-tests', CI_PACKAGE_SHARD: 'general' }]) {
    assert.notEqual((await identity(event, { ...env, ...change }, ['22.1'], writer)).key, input.key);
  }
  assert.notEqual((await identity(event, env, ['22.2'], writer)).key, input.key);
  const run = {
    id: 90, event: 'pull_request', conclusion: 'success', status: 'completed', run_attempt: 1, path: '.github/workflows/ci.yml',
    head_sha: pr.head.sha, head_repository: repo, repository: repo, pull_requests: [pr], created_at: '2026-11-11T00:00:00Z', updated_at: '2026-11-11T01:00:00Z',
  };
  const job = { run_id: 90, id: 10, name: 'workspace-contracts', conclusion: 'success', runner_name: 'hosted', steps: [
    `Check draft validation (draft, ${input.merge})`, 'Run every repository contract test', 'Lint every workspace package',
  ].map((name) => ({ name, conclusion: 'success' })) };
  const marker = `2026-11-11T00:00:10.1234567Z Validated draft inputs ${input.key}`;
  const check = (record = run, entries = [job], log = marker) => passingDraft(input, async (path) => {
    if (path.startsWith('workflows/ci.yml/runs?')) return { workflow_runs: [record] };
    if (path === 'runs/90/attempts/1/jobs?per_page=30') return { jobs: entries };
    assert.equal(path, 'jobs/10/logs');
    return log;
  }, Date.parse('2026-11-11T02:00:00Z'));
  assert.equal(await check(), run.id);
  for (const name of ['Check draft validation', `Check draft validation (fresh, ${input.merge})`, 'Check draft validation (draft, other)']) {
    const steps = [{ name, conclusion: 'success' }, ...job.steps.slice(1)];
    assert.equal(await check(run, [{ ...job, steps }]), null);
  }
  for (const change of [{ pull_requests: [] }, { pull_requests: [{ ...pr, number: 9 }] }, { head_repository: null }, { conclusion: 'failure' }, { run_attempt: 2 }, { created_at: '2026-11-08T00:00:00Z' }]) {
    assert.equal(await check({ ...run, ...change }), null);
  }
  for (const entries of [[], [job, job], [{ ...job, conclusion: 'skipped' }], [{ ...job, steps: job.steps.slice(0, 2) }]]) assert.equal(await check(run, entries), null);
  for (const log of ['', marker + '\n' + marker, marker.replace(input.key, '1'.repeat(64))]) assert.equal(await check(run, [job], log), null);

  // A quality job reads its own workflow's draft run, and every command it leaves out must have passed there.
  const quality = flow('quality').jobs;
  for (const name of ['correctness', 'unused-code', 'dependencies']) {
    const lint = await identity(event, { ...env, GITHUB_JOB: name }, ['22.1'], writer);
    const left = quality[name].steps.filter((step) => step.run && step.if && !step.run.startsWith('pnpm install')).map((step) => `Run ${step.run}`);
    const reuse = (record, passed) => passingDraft(lint, async (path) => {
      if (path.startsWith('workflows/quality.yml/runs?')) return { workflow_runs: [record] };
      if (path === 'jobs/10/logs') return `Validated draft inputs ${lint.key}\n`;
      return { jobs: [{ ...job, name, steps: [`Check draft validation (draft, ${lint.merge})`, ...passed].map((each) => ({ name: each, conclusion: 'success' })) }] };
    }, Date.parse('2026-11-11T02:00:00Z'));
    const draftRun = { ...run, path: '.github/workflows/quality.yml' };
    assert.equal(await reuse(draftRun, left), run.id, name);
    assert.equal(await reuse(run, left), null, `${name}: a ci run is no quality result`);
    for (const missing of left) assert.equal(await reuse(draftRun, left.filter((step) => step !== missing)), null, `${name}: ${missing}`);
  }
});

test('only one capture timeout is retried and traced, with no retry for other failures', async () => {
  const run = async (errors, expected, deadline = {}) => {
    const calls = [];
    const diagnostics = { app: 'a', width: 390 };
    const page = {
      isClosed: () => false,
      context: () => ({ tracing: { start: async () => calls.push('start'), stop: async ({ path }) => calls.push(path) } }),
      screenshot: async () => {
        calls.push('shot');
        if (errors.length) throw errors.shift();
      },
    };
    const attempt = captureInterface(page, 'a.png', diagnostics, deadline, { ready: async () => ({ fonts: 'loaded' }) });
    if (expected) await assert.rejects(attempt, expected);
    else await attempt;
    return { calls, diagnostics };
  };
  const timeout = Object.assign(new Error('slow'), { name: 'TimeoutError' });
  assert.deepEqual((await run([])).calls, ['shot']);
  const retry = await run([timeout]);
  assert.equal(retry.diagnostics.capture.recovered, true);
  assert.equal(retry.diagnostics.capture.retryTimeoutMs, 300_000);
  assert.equal((await run([timeout], null, { remainingMs: 19_000 })).diagnostics.capture.retryTimeoutMs, 14_000);
  assert.deepEqual(retry.calls, ['shot', 'start', 'shot', 'a-retry.zip']);
  assert.deepEqual((await run([timeout, timeout], /slow/)).calls, retry.calls);
  assert.deepEqual((await run([new Error('disk')], /disk/)).calls, ['shot']);
  assert.deepEqual((await run([timeout], /slow/, { failure: 'expired' })).calls, ['shot']);
});

test('only a main push consumes the verified caller artifact and publication waits for release checks', () => {
  const main = flow('main-ci');
  assert.deepEqual(main.on, { push: { branches: ['main'] } });
  assert.equal(ci.on.push, undefined);
  assert.equal(main.concurrency, undefined);
  const group = (job, id, attempt = 1) => job.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expr) =>
    runInNewContext(expr, { github: { workflow: 'main-ci', event_name: 'push', ref: 'refs/heads/main', run_id: id, run_attempt: attempt } }));
  for (const job of [main.jobs.build, main.jobs.checks]) {
    assert.equal(job.concurrency['cancel-in-progress'], false);
    assert.equal(group(job, 1), group(job, 2));
    assert.notEqual(group(job, 1, 2), group(job, 2));
  }
  assert.equal(group(main.jobs.checks, 1), 'ci-ci-push-refs/heads/main');
  assert.notEqual(group(main.jobs.checks, 1), group(main.jobs.build, 1));
  assert.notEqual(group(ci, 1), group(ci, 2));
  assert.equal(main.jobs.publish.concurrency, undefined);
  const builder = './.github/actions/build-composite';
  const mainSteps = main.jobs.build.steps;
  assert.ok(mainSteps.some((step) => step.run === 'pnpm check:integration' && !step.if));
  assert.equal(mainSteps.at(-1).uses, builder);
  assert.equal(mainSteps.at(-1).if, undefined);
  assert.equal(ci.jobs['composite-site'].steps.find((step) => step.uses === builder).if, "github.event_name != 'push'");
  const checks = main.jobs.checks;
  assert.equal(checks.needs, 'build');
  assert.equal(checks.uses, './.github/workflows/ci.yml');
  assert.equal(checks.if, "${{ !cancelled() && (needs.build.result == 'success' || needs.build.result == 'failure') }}");
  assert.equal(checks.with.site_failed, "${{ needs.build.result != 'success' }}");
  assert.equal(checks.secrets, undefined);
  assert.equal(ci.on.workflow_call.inputs.site_failed.required, true);
  const publish = main.jobs.publish;
  assert.equal(publish.needs, 'build');
  assert.equal(publish.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
  assert.equal(publish.uses, './.github/workflows/deploy-pages.yml');
  assert.deepEqual(publish.permissions, { contents: 'read', deployments: 'read', pages: 'write', 'id-token': 'write' });
  const deploy = flow('deploy-pages');
  assert.equal(deploy.on.push, undefined);
  assert.ok(deploy.on.workflow_call);
  assert.deepEqual(deploy.permissions, { contents: 'read' });
  assert.deepEqual(deploy.jobs.current.permissions, { contents: 'read' });
  assert.deepEqual(deploy.jobs.build.permissions, { contents: 'read', pages: 'read' });
  assert.equal(deploy.jobs.build['timeout-minutes'], 90);
  assert.deepEqual(deploy.jobs.release.permissions, { contents: 'read', deployments: 'read', pages: 'write', 'id-token': 'write' });
  const publishSites = flow('publish-sites');
  const level = { none: 0, read: 1, write: 2 };
  const assertWithinGrant = (caller, callee, label) => {
    for (const [scope, requested] of Object.entries(callee)) {
      assert.ok((level[caller[scope]] ?? 0) >= (level[requested] ?? 99), `${label}: ${scope}:${requested} exceeds caller grant`);
    }
  };
  for (const [jobId, job] of Object.entries(deploy.jobs)) {
    assertWithinGrant(publish.permissions, job.permissions ?? deploy.permissions, `deploy-pages.${jobId}`);
  }
  for (const [jobId, job] of Object.entries(publishSites.jobs)) {
    assertWithinGrant(deploy.jobs.release.permissions, job.permissions ?? publishSites.permissions, `publish-sites.${jobId}`);
  }
  assert.equal(deploy.jobs.build.needs, 'current');
  assert.equal(deploy.jobs.build.if, "needs.current.outputs.current == 'true'");
  assert.match(deploy.jobs.current.if, /github.ref == 'refs\/heads\/main'/);
  const steps = deploy.jobs.build.steps;
  const restore = steps.findIndex((step) => step.uses === './.github/actions/composite-site');
  const projection = steps.findIndex((step) => step.run === 'node scripts/build-site.mjs --project-only');
  assert.ok(restore > 0 && projection > restore);
  assert.equal(steps[restore].if, "github.event_name == 'push'");
  assert.equal(steps[projection].if, steps[restore].if);
  assert.equal(steps.find((step) => step.run === 'pnpm build').if, "github.event_name != 'push'");
  const upload = steps.findIndex((step) => step.uses?.startsWith('actions/upload-pages-artifact'));
  for (const cmd of ['pnpm test:runtime-startup', 'pnpm audit:artifacts', 'node --test test/catalog-sites.test.mjs', 'pnpm test:smoke', 'node scripts/check-deploy-current.mjs']) {
    const check = steps.findIndex((step) => step.run?.includes(cmd));
    assert.ok(check > projection && check < upload && !steps[check].if, cmd);
  }
  const lateCheck = steps.find((step) => step.id === 'main');
  assert.equal(lateCheck.run, 'node scripts/check-deploy-current.mjs');
  assert.deepEqual(lateCheck.env, { GH_TOKEN: '${{ github.token }}' }, 'late build check must not enable strict mode');
  const lateEffectiveEnv = { ...deploy.env, ...deploy.jobs.build.env, ...lateCheck.env };
  assert.equal(lateEffectiveEnv.DEPLOY_STRICT, undefined, 'late build check must not inherit DEPLOY_STRICT from workflow or job env');
  assert.equal(deploy.jobs.release.if, "needs.build.outputs.current == 'true'");
  assert.deepEqual(Object.keys(deploy.jobs.release.secrets).sort(), ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']);
});

test('publication rechecks main after waiting and fails closed on an unreadable ref', (t) => {
  const publishSites = flow('publish-sites');
  assert.deepEqual(publishSites.permissions, { contents: 'read' });
  const check = publishSites.jobs['check-main'];
  assert.equal(check.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(check.permissions, { contents: 'read', deployments: 'read' });
  assert.equal(publishSites.jobs['record-publication'].permissions, undefined);
  assert.equal(publishSites.jobs['deploy-workers'].permissions, undefined);
  assert.equal(publishSites.jobs['verify-workers'].permissions, undefined);
  assert.equal(publishSites.jobs['require-fresh-check'].permissions, undefined);
  const step = check.steps.find(({ id }) => id === 'main');
  assert.equal(step.run, 'node scripts/check-deploy-current.mjs --check-live');
  assert.deepEqual(step.env, { GH_TOKEN: '${{ github.token }}' }, 'check-main must not enable strict mode');
  const checkMainEffectiveEnv = { ...publishSites.env, ...check.env, ...step.env };
  assert.equal(checkMainEffectiveEnv.DEPLOY_STRICT, undefined, 'check-main must not inherit DEPLOY_STRICT from workflow or job env');
  const early = flow('deploy-pages').jobs.current;
  assert.deepEqual(early.outputs, { current: '${{ steps.main.outputs.current }}' });
  assert.deepEqual(check.outputs, { current: '${{ steps.main.outputs.current }}', attempt: '${{ github.run_attempt }}' });
  const earlyStep = early.steps.find(({ id }) => id === 'main');
  assert.equal(earlyStep.run, 'node scripts/check-deploy-current.mjs');
  assert.equal(earlyStep.env.GH_TOKEN, '${{ github.token }}');
  for (const job of [early, check]) {
    const checkout = job.steps.find((candidate) => candidate.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.with['sparse-checkout'], 'scripts');
  }
  const evalStrict = (eventName, catalogRefresh = false) => runInNewContext(
    earlyStep.env.DEPLOY_STRICT.replace(/^\$\{\{\s*|\s*\}\}$/g, ''),
    { github: { event_name: eventName }, inputs: { catalog_refresh: catalogRefresh } },
  );
  assert.equal(evalStrict('workflow_dispatch', true), true);
  assert.equal(evalStrict('workflow_dispatch', false), false);
  assert.equal(evalStrict('push', false), false);
  assert.equal(evalStrict('schedule', false), false);

  const dir = mkdtempSync(join(tmpdir(), 'publish-sites-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = 'a'.repeat(40); // candidate M
  const newer = 'b'.repeat(40); // newer N
  const older = 'c'.repeat(40); // older P
  const stubEnv = stubCommand(dir, 'gh', `
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== 'api') {
      process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n');
      process.exit(2);
    }
    const path = args[1];
    const mode = process.env.STUB_MODE;
    if (path === 'repos/neurodesk/webapps/git/ref/heads/main') {
      if (mode === 'unavailable') process.exit(1);
      if (mode === 'null') { console.log('null'); process.exit(0); }
      if (mode === 'malformed') { console.log(JSON.stringify({ object: { sha: 'not-a-sha' } })); process.exit(0); }
      const head = mode === 'same' ? ${JSON.stringify(sha)} : ${JSON.stringify(newer)};
      console.log(JSON.stringify({ object: { sha: head } }));
      process.exit(0);
    }
    if (path === ${JSON.stringify(`repos/neurodesk/webapps/compare/${sha}...${newer}?per_page=1`)}) {
      if (mode === 'other-file') {
        console.log(JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'apps/niimath/main.js', status: 'modified', previous_filename: null }] }));
        process.exit(0);
      }
      console.log(JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'registry/standalone.json', status: 'modified', previous_filename: null }] }));
      process.exit(0);
    }
    if (path === ${JSON.stringify(`repos/neurodesk/webapps/compare/${older}...${sha}?per_page=1`)}) {
      console.log(JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0 }));
      process.exit(0);
    }
    if (path === ${JSON.stringify(`repos/neurodesk/webapps/compare/${newer}...${sha}?per_page=1`)}) {
      if (mode === 'diverged-live') {
        console.log(JSON.stringify({ status: 'diverged', ahead_by: 1, behind_by: 1 }));
        process.exit(0);
      }
      console.log(JSON.stringify({ status: 'behind', ahead_by: 0, behind_by: 1 }));
      process.exit(0);
    }
    if (path === 'repos/neurodesk/webapps/deployments?environment=site-publication&ref=main&per_page=1') {
      if (mode === 'first-run-pages-rollback') { console.log('[]'); process.exit(0); }
      const live = (mode === 'partial-worker-rollback' || mode === 'diverged-live') ? ${JSON.stringify(newer)} : ${JSON.stringify(older)};
      console.log(JSON.stringify([{ sha: live }]));
      process.exit(0);
    }
    if (path === 'repos/neurodesk/webapps/deployments?environment=github-pages&ref=main&per_page=1') {
      const live = (mode === 'first-run-pages-rollback' || mode === 'pages-newer-than-pub') ? ${JSON.stringify(newer)} : ${JSON.stringify(older)};
      console.log(JSON.stringify([{ sha: live }]));
      process.exit(0);
    }
    process.stderr.write('unexpected path: ' + path + '\\n');
    process.exit(2);
  `);
  const scriptPath = join(repoRoot, 'scripts/check-deploy-current.mjs');
  for (const [mode, args, extraEnv, status, expectedOutput] of [
    ['same', ['--check-live'], {}, 0, 'current=true'],
    ['listings-only', ['--check-live'], {}, 0, 'current=true'],
    ['listings-only', [], { DEPLOY_STRICT: 'true' }, 0, ''],
    ['other-file', ['--check-live'], {}, 0, ''],
    ['partial-worker-rollback', ['--check-live'], {}, 0, ''],
    ['pages-newer-than-pub', ['--check-live'], {}, 0, ''],
    ['first-run-pages-rollback', ['--check-live'], {}, 0, ''],
    ['diverged-live', ['--check-live'], {}, 1, ''],
    ['unavailable', ['--check-live'], {}, 1, ''],
    ['null', ['--check-live'], {}, 1, ''],
    ['malformed', ['--check-live'], {}, 1, ''],
  ]) {
    const output = join(dir, `out-${mode}-${extraEnv.DEPLOY_STRICT || 'default'}`);
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      env: {
        ...process.env,
        ...stubEnv,
        ...extraEnv,
        STUB_MODE: mode,
        GITHUB_REPOSITORY: 'neurodesk/webapps',
        GITHUB_SHA: sha,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, status, `${mode}: ${result.stderr}`);
    const written = (() => {
      try { return readFileSync(output, 'utf8').trim(); } catch { return ''; }
    })();
    assert.equal(written, expectedOutput, mode);
  }
});

test('partial reruns cannot publish with a carried check-main output, while verify-workers reruns keep working', () => {
  const publish = flow('publish-sites').jobs;
  const evalJobIf = (job, { attempt = '1', current = 'true', runAttempt = '1', checkResult = 'success', record = 'success', workers = 'success', pages = 'success', cancelled = false } = {}) => {
    const expr = job.if
      .replace(/needs\.([\w-]+)/g, "needs['$1']");
    return runInNewContext(expr, {
      always: () => true,
      cancelled: () => cancelled,
      github: { run_attempt: runAttempt },
      needs: {
        'check-main': { result: checkResult, outputs: { current, attempt } },
        'record-publication': { result: record },
        'deploy-workers': { result: workers },
        deploy: { result: pages },
      },
    });
  };

  // Attempt 1 with current=true runs all three publishing jobs and skips require-fresh-check.
  for (const name of ['record-publication', 'deploy-workers', 'deploy']) {
    assert.equal(evalJobIf(publish[name], { attempt: '1', runAttempt: '1' }), true, `${name} attempt 1`);
  }
  assert.equal(evalJobIf(publish['require-fresh-check'], { attempt: '1', runAttempt: '1' }), false);

  // Attempt 1 superseded skips all three publishing jobs and skips require-fresh-check.
  for (const name of ['record-publication', 'deploy-workers', 'deploy']) {
    assert.equal(evalJobIf(publish[name], { current: '', attempt: '1', runAttempt: '1' }), false, `${name} superseded`);
  }
  assert.equal(evalJobIf(publish['require-fresh-check'], { current: '', attempt: '1', runAttempt: '1', record: 'skipped', workers: 'skipped', pages: 'skipped' }), false);

  // Attempt 2 "Re-run failed jobs" carries attempt=1 from check-main: publishing jobs refuse to run
  // (preventing Worker/Pages rollbacks or new deployment records) and require-fresh-check fails visibly.
  for (const [label, states] of [
    ['record-publication failed', { record: 'skipped', workers: 'skipped', pages: 'skipped' }],
    ['deploy-workers failed', { record: 'success', workers: 'skipped', pages: 'skipped' }],
    ['deploy failed', { record: 'success', workers: 'success', pages: 'skipped' }],
  ]) {
    for (const name of ['record-publication', 'deploy-workers', 'deploy']) {
      assert.equal(evalJobIf(publish[name], { attempt: '1', runAttempt: '2' }), false, `${label}: ${name} blocked`);
    }
    assert.equal(evalJobIf(publish['require-fresh-check'], { attempt: '1', runAttempt: '2', ...states }), true, `${label}: require-fresh-check fails`);
  }
  const failStep = publish['require-fresh-check'].steps[0];
  assert.match(failStep.run, /Re-run the check-main job \(it re-runs the publication\), not only the failed jobs\./);
  assert.match(failStep.run, /\bexit 1\b/);

  // Re-running only a failed verify-workers job (after all publishing jobs succeeded) must NOT trigger require-fresh-check.
  assert.equal(publish['verify-workers'].if, undefined);
  assert.equal(
    evalJobIf(publish['require-fresh-check'], { attempt: '1', runAttempt: '2', record: 'success', workers: 'success', pages: 'success' }),
    false,
    'standalone verify-workers rerun stays green',
  );

  // Re-running the check-main job produces attempt=2 == run_attempt=2 and lets all publishing jobs run.
  for (const name of ['record-publication', 'deploy-workers', 'deploy']) {
    assert.equal(evalJobIf(publish[name], { attempt: '2', runAttempt: '2' }), true, `${name} fresh check-main`);
  }
  assert.equal(evalJobIf(publish['require-fresh-check'], { attempt: '2', runAttempt: '2' }), false);
  assert.equal(evalJobIf(publish['require-fresh-check'], { attempt: '1', runAttempt: '2', pages: 'skipped', cancelled: true }), false);
});

test('merge to live recognizes both generations of publication jobs and ignores superseded refreshes', () => {
  const push = { name: 'ci', event: 'push', head_branch: 'main', head_sha: 'a', created_at: '2026-11-11T00:00:00Z', id: 1, conclusion: 'failure' };
  const jobs = ['deploy', 'verify-workers (msk, https://example.com)'].map((name) => ({ name: `publish / ${name}`, conclusion: 'success', completed_at: '2026-11-11T00:15:00Z' }));
  assert.equal(mergeToLive([push], [], new Map([[1, jobs]])).median, 15);
  const nested = jobs.map((job) => ({ ...job, name: job.name.replace('publish / ', 'publish / release / ') }));
  assert.equal(mergeToLive([push], [], new Map([[1, nested]])).median, 15);
  assert.equal(mergeToLive([{ ...push, name: 'main-ci' }], [], new Map([[1, nested]])).median, 15);
  assert.equal(mergeToLive([push], [], new Map([[1, [nested[0], { ...nested[1], conclusion: 'failure' }]]])).count, 0);
  assert.equal(mergeToLive([push], [], new Map([[1, jobs.slice(0, 1)]])).count, 0);
  const later = { ...push, head_sha: 'b', id: 2, created_at: '2026-11-11T00:05:00Z' };
  const afterMidnight = mergeToLive([push], [], new Map([[2, jobs]]), [later]);
  assert.equal(afterMidnight.pushes, 1);
  assert.equal(afterMidnight.median, 15);
  const stale = { ...push, name: 'deploy-github-pages', conclusion: 'success', updated_at: '2026-11-11T00:10:00Z' };
  for (const name of ['deploy', 'release', 'release / deploy']) {
    assert.equal(mergeToLive([push], [stale], new Map([[1, [{ name, conclusion: 'skipped' }]]])).count, 0);
  }
  assert.equal(mergeToLive([push], [stale], new Map([[1, [{ name: 'release / deploy', conclusion: 'success' }]]])).median, 10);
});

test('only large pushes to main share the Linux app job limit, and never at the cost of a batch', () => {
  const main = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
  const matrix = (length) => ({ include: Array(length) });
  const limits = (units, unitBatches, browsers, browserBatches, env = main) => linuxMatrixLimits({
    apps: matrix(units), appBatches: matrix(unitBatches), browserApps: matrix(browsers), browserBatches: matrix(browserBatches),
  }, env);
  assert.deepEqual(limits(14, 2, 67, 11), { apps: 4, app_batches: 2, browser_apps: 23, browser_batches: 11 });
  // A suite with few rows leaves its slots to the other.
  assert.deepEqual(limits(2, 1, 100, 1), { apps: 2, app_batches: 1, browser_apps: 36, browser_batches: 1 });
  assert.deepEqual(limits(60, 1, 2, 1), { apps: 36, app_batches: 1, browser_apps: 2, browser_batches: 1 });
  assert.deepEqual(limits(20, 20, 20, 20), { apps: 4, app_batches: 20, browser_apps: 4, browser_batches: 20 });
  assert.deepEqual(limits(10, 1, 28, 1), { apps: 10, app_batches: 1, browser_apps: 28, browser_batches: 1 });
  assert.deepEqual(limits(0, 0, 0, 0), { apps: 1, app_batches: 1, browser_apps: 1, browser_batches: 1 });
  for (const env of [
    { ...main, GITHUB_REF: 'refs/heads/feature' },
    ...['pull_request', 'schedule', 'workflow_dispatch'].map(GITHUB_EVENT_NAME => ({ ...main, GITHUB_EVENT_NAME })),
  ]) {
    assert.deepEqual(limits(14, 2, 67, 11, env), { apps: 14, app_batches: 2, browser_apps: 67, browser_batches: 11 });
  }
});

test('batches and single jobs together hold every selected row, shard and paired unit exactly once', () => {
  const excludedApps = staticProvisionerIds(read(E2E_TEST_DATA));
  const full = createAppPlan(registry);
  const listed = (matrix) => matrix.include.flatMap((batch) => batch.apps.split(' '));
  for (const plan of [full, pairLinuxTests(full, { excludedApps })]) {
    const batched = batchLinuxTests(plan, { excludedApps });
    for (const [single, batches, rows, size] of [
      [batched.apps, batched.appBatches, plan.apps, BATCH_APPS.unit],
      [batched.browserApps, batched.browserBatches, plan.browserApps, BATCH_APPS.browser],
    ]) {
      assert.ok(batches.include.length > 0);
      assert.deepEqual([...single.include.map((row) => row.app), ...listed(batches)].sort(), rows.include.map((row) => row.app).sort());
      for (const { apps } of batches.include) assert.ok(apps.split(' ').length <= size, apps);
      for (const { include } of [single, batches]) assert.ok(include.length <= MATRIX_ROWS, 'GitHub expands the matrix');
    }
    // A single browser job runs no unit tests, so every paired row is in a batch.
    assert.ok(!batched.browserApps.include.some((row) => row.run_unit));
  }
  // An app that needs a toolchain, test data or its own command keeps its runner.
  const alone = batchLinuxTests(full, { excludedApps });
  const toolchains = (app) => registry.apps.find(({ id }) => id === app).ci.toolchains;
  for (const app of listed(alone.appBatches)) assert.ok(!toolchains(app).some((name) => ['rust-wasm', 'python-reference'].includes(name)), app);
  for (const app of listed(alone.browserBatches)) assert.ok(!excludedApps.has(app), app);
  // Without the provisioner table no app is known to need no data.
  assert.deepEqual(batchLinuxTests(full, { excludedApps: null }).browserApps.include, full.browserApps.include);
  // A batch has one setting for @heavy tests, so edited apps and those reached through shared code never share one.
  const [first, second] = listed(alone.browserBatches);
  const rows = [first, second].map((app, index) => ({ ...full.browserApps.include.find((row) => row.app === app), heavy_tests: index === 0 }));
  const mixed = batchLinuxTests({ apps: { include: [] }, browserApps: { include: rows } }, { excludedApps });
  assert.deepEqual(mixed.browserBatches.include, [
    { batch: '1/1', apps: first, heavy_tests: true, run_unit: false },
    { batch: '1/1', apps: second, heavy_tests: false, run_unit: false },
  ]);
});
