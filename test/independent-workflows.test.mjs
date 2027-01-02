import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import YAML from 'yaml';
import { catalogApps, loadAppsRegistry } from '../scripts/lib/apps-registry.mjs';
import { createAppPlan } from '../scripts/lib/app-plan.mjs';
import { commandLineClosure } from '../scripts/lib/module-closure.mjs';
import { pathGlob, pullRequestFilters, sharedPaths, swept } from '../scripts/lib/workflow-gate.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { syncNativeAppPathsInSource } from '../scripts/sync-native-app-paths.mjs';

async function workflow(name) {
  return YAML.parse(await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

// The samsrf-mkl-avx512 integration suites (exes/samsrf/mkl-avx512/tests/*.rs) and the fixture
// variables each reads, from its source: every "SAMSRF_..." literal except the outputs below,
// and the pairs it requires together. A suite that is not in the workflow, a fixture no
// invocation of its suite configures, or a half-configured pair fails the contract.
const INTEL_OUTPUTS = new Set(['SAMSRF_DIVERGENCE_REPORT_DIR', 'SAMSRF_HELDOUT_DUMP']);

async function intelSuites() {
  const directory = new URL('../exes/samsrf/mkl-avx512/tests/', import.meta.url);
  const suites = new Map();
  for (const file of (await readdir(directory)).filter((name) => name.endsWith('.rs')).sort()) {
    const source = await readFile(new URL(file, directory), 'utf8');
    const variables = new Set([...source.matchAll(/"(SAMSRF_[A-Z0-9_]+)"/g)].map((match) => match[1]).filter((name) => !INTEL_OUTPUTS.has(name)));
    const pairs = [...source.matchAll(/\b(?:fixture_pair|pair)\(\["(SAMSRF_\w+)", "(SAMSRF_\w+)"\]\)/g)].map((match) => match.slice(1));
    suites.set(file.slice(0, -'.rs'.length), { variables, pairs });
  }
  return suites;
}

// Every command of the test job that runs the crate's suites: `-p samsrf-mkl-avx512` with
// `--test NAME` flags (those suites), `--tests` or no target filter (every suite), and
// `cargo test` of the whole samsrf workspace (every suite). Configured fixtures are the
// command's own assignments and the step's and job's environment.
function intelInvocations(flow, suites) {
  const job = flow.jobs.test;
  const invocations = [];
  for (const step of job.steps) {
    const inherited = [...Object.keys(flow.env || {}), ...Object.keys(job.env || {}), ...Object.keys(step.env || {})];
    for (const command of (step.run || '').replace(/\\\r?\n/g, ' ').split('\n')) {
      if (!/\bcargo\s+(?:\+\S+\s+)?test\b/.test(command) || !command.includes('exes/samsrf/Cargo.toml')) continue;
      const packages = [...command.matchAll(/(?:^|\s)(?:-p|--package)[ =](\S+)/g)].map((match) => match[1]);
      if (packages.length && !packages.includes('samsrf-mkl-avx512')) continue;
      const named = [...command.matchAll(/(?:^|\s)--test[ =](\S+)/g)].map((match) => match[1]);
      const filtered = named.length > 0 || /(?:^|\s)--(?:lib|bins?|bin|examples?|example|benches?|bench|doc)\b/.test(command);
      const run = named.length && !/(?:^|\s)--tests\b/.test(command) ? named : filtered && !/(?:^|\s)--tests\b/.test(command) ? [] : [...suites.keys()];
      const own = [...command.matchAll(/\b(SAMSRF_\w+)=/g)].map((match) => match[1]);
      invocations.push({ step: step.name, command: command.trim(), run, own: new Set(own), configured: new Set([...inherited, ...own]) });
    }
  }
  return invocations;
}

function checkIntelContract(flow, suites) {
  const invocations = intelInvocations(flow, suites);
  assert.ok(invocations.length > 0, 'find the samsrf-mkl-avx512 invocations');
  for (const invocation of invocations) {
    for (const name of invocation.run) assert.ok(suites.has(name), `${invocation.step}: no suite ${name}`);
    const read = new Set(invocation.run.flatMap((name) => [...suites.get(name).variables]));
    for (const variable of invocation.own) {
      assert.ok(read.has(variable), `${invocation.step}: no suite it runs reads ${variable}`);
    }
    for (const name of invocation.run) {
      for (const [first, second] of suites.get(name).pairs) {
        assert.equal(invocation.configured.has(first), invocation.configured.has(second),
          `${invocation.step}: ${name} needs both ${first} and ${second}`);
      }
    }
  }
  for (const [name, { variables }] of suites) {
    const runs = invocations.filter((invocation) => invocation.run.includes(name));
    assert.ok(runs.length > 0, `${name} runs in CI`);
    for (const variable of variables) {
      assert.ok(runs.some((invocation) => invocation.configured.has(variable)), `${name} runs in CI with ${variable}`);
    }
  }
  return invocations;
}

// A copy of the workflow with each logical command of the test job rewritten (continuations joined).
function rewriteCommands(flow, rewrite) {
  const copy = structuredClone(flow);
  for (const step of copy.jobs.test.steps) {
    if (step.run) step.run = step.run.replace(/\\\r?\n/g, ' ').split('\n').map(rewrite).filter((line) => line !== null).join('\n');
  }
  return copy;
}

const intelCommand = (line) => /cargo\s+test\b/.test(line) && /-p samsrf-mkl-avx512\b/.test(line);

test('each samsrf-mkl-avx512 suite runs in CI with every fixture it reads, in complete pairs', async () => {
  const suites = await intelSuites();
  assert.deepEqual([...suites.keys()], ['blas_recordings', 'divergence', 'intel_norm_single_css', 'recordings'], 'the crate\'s integration suites');
  const invocations = checkIntelContract(await workflow('samsrf-native'), suites);
  for (const name of suites.keys()) assert.ok(invocations.some((invocation) => invocation.run.includes(name) && invocation.own.size > 0), `${name} runs with fixtures`);
});

test('the samsrf-mkl-avx512 CI contract rejects a dropped suite, invocation, fixture or half pair', async () => {
  const suites = await intelSuites();
  const flow = await workflow('samsrf-native');
  const mutants = {
    'every --test blas_recordings and --test divergence removed': rewriteCommands(flow, (line) =>
      intelCommand(line) ? line.replaceAll(' --test blas_recordings', '').replaceAll(' --test divergence', '') : line),
    'the intel_norm_single_css invocation removed': rewriteCommands(flow, (line) =>
      intelCommand(line) && line.includes('--test intel_norm_single_css') ? null : line),
    '--test divergence removed from the QR command': rewriteCommands(flow, (line) =>
      intelCommand(line) && line.includes('SAMSRF_QR_KERNELS_DIR') ? line.replace(' --test divergence', '') : line),
    'the single-kernels divergence invocation removed': rewriteCommands(flow, (line) =>
      intelCommand(line) && line.includes('SAMSRF_SINGLE_KERNELS_DIR') && line.includes('--test divergence') ? null : line),
    'SAMSRF_ARITHMETIC_ORDER_DIR removed from the crate command': rewriteCommands(flow, (line) =>
      intelCommand(line) ? line.replace(/SAMSRF_ARITHMETIC_ORDER_DIR="[^"]*"\s+/, '') : line),
    'SAMSRF_CGG_DIR removed from the crate command': rewriteCommands(flow, (line) =>
      intelCommand(line) ? line.replace(/SAMSRF_CGG_DIR="[^"]*"\s+/, '') : line),
    'half of the CLI pair': rewriteCommands(flow, (line) =>
      intelCommand(line) ? line.replace(/SAMSRF_CLI_COURSES_DIR="[^"]*"\s+/, '') : line),
    'half of the nonnegative CSS pair': rewriteCommands(flow, (line) =>
      intelCommand(line) ? line.replace(/SAMSRF_INTEL_NONNEGATIVE_CSS_INPUT_DIR="[^"]*"\s+/, '') : line),
    'a fixture no suite of the command reads': rewriteCommands(flow, (line) =>
      intelCommand(line) && line.includes('SAMSRF_SINGLE_KERNELS_DIR') && line.includes('--test divergence') ? line.replace(' --test divergence', ' --test recordings') : line),
  };
  for (const [name, mutant] of Object.entries(mutants)) {
    assert.notDeepEqual(mutant, flow, `${name}: the mutation changed the workflow`);
    assert.throws(() => checkIntelContract(mutant, suites), assert.AssertionError, name);
  }
  assert.doesNotThrow(() => checkIntelContract(rewriteCommands(flow, (line) => line), suites), 'the unmutated workflow passes after the rewrite');
});

// Every workflow whose portable job calls the shared Node packager, with its package directory.
async function portableCallers() {
  const files = await readdir(new URL('../.github/workflows/', import.meta.url));
  const callers = [];
  for (const file of files.filter((name) => name.endsWith('.yml')).sort()) {
    const name = file.slice(0, -'.yml'.length);
    const flow = await workflow(name);
    if (flow.jobs?.portable?.uses === './.github/workflows/node-cli-portable.yml') callers.push([name, flow.jobs.portable.with.package]);
  }
  return callers;
}

async function packagesWithReleaseSpec() {
  const packages = [];
  for (const name of (await readdir(new URL('../packages/', import.meta.url))).sort()) {
    const spec = new URL(`../packages/${name}/release.json`, import.meta.url);
    // A release.json with a tag is an external release, built by another repository.
    if (await readFile(spec, 'utf8').then((text) => !JSON.parse(text).tag, () => false)) packages.push(`packages/${name}`);
  }
  return packages;
}

test('the desktop build reuses main CI cache entries without saving duplicates', async () => {
  const flow = await workflow('standalone');
  const cache = flow.jobs.bundle.steps.find(step => step.id === 'turbo-cache');
  assert.deepEqual(cache.with['restore-keys'].trim().split('\n'), [
    'turbo-ci-${{ runner.os }}-${{ github.sha }}',
    'standalone-turbo-${{ runner.os }}-',
  ]);
  const prune = flow.jobs.bundle.steps.find(step => step.id === 'prune-turbo');
  const save = flow.jobs.bundle.steps.find(step => step.uses?.startsWith('actions/cache/save@'));
  const shouldSave = (key, hit = false, ref = 'refs/heads/main', run = 'true') => {
    const steps = {
      'check-changes': { outputs: { run } },
      'turbo-cache': { outputs: { 'cache-matched-key': key, 'cache-hit': String(hit) } },
    };
    const evaluate = expr => runInNewContext(expr.replace(/\.(\w+-[\w-]+)/g, '["$1"]'), {
      github: { ref }, steps, startsWith: (value, prefix) => value.startsWith(prefix),
    });
    steps['prune-turbo'] = { outcome: evaluate(prune.if) ? 'success' : 'skipped' };
    return evaluate(save.if);
  };
  assert.equal(shouldSave('turbo-ci-Linux-current'), false);
  assert.equal(shouldSave('standalone-turbo-Linux-current', true), false);
  assert.equal(shouldSave('standalone-turbo-Linux-old'), true);
  assert.equal(shouldSave(''), true);
  assert.equal(shouldSave('', false, 'refs/heads/test'), false);
  assert.equal(shouldSave('', false, 'refs/heads/main', 'false'), false);
});

test('the desktop workflow builds, tests and publishes one suite per catalogue independently from one build', async () => {
  const flow = await workflow('standalone');
  const suiteFlow = await workflow('desktop-suite');
  const registry = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(new URL('../registry/offline-assets.sources.json', import.meta.url), 'utf8'));
  const { selectSuiteCatalogs, suiteHasModels } = await import('../scripts/desktop/suite.mjs');
  const outputs = Object.fromEntries(execFileSync(process.execPath, ['scripts/desktop/suite.mjs'], { cwd: repoRoot, encoding: 'utf8' })
    .trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const expectedSuites = registry.site.catalogs.map(catalog => ({
    catalog: catalog.id,
    release: catalog.desktop.release,
    has_models: suiteHasModels(registry, catalog, sources),
  }));
  assert.deepEqual(JSON.parse(outputs.suites), expectedSuites);
  assert.deepEqual(JSON.parse(outputs.model_suites), expectedSuites.filter(suite => suite.has_models));
  assert.equal(outputs.primary, 'neuro');
  assert.deepEqual(selectSuiteCatalogs(registry, 'neuro,msk').map(c => c.id), ['neuro', 'msk']);
  assert.throws(() => selectSuiteCatalogs(registry, 'neuro,nonexistent'), /Unknown catalogue ids: nonexistent/);
  const filtered = Object.fromEntries(execFileSync(process.execPath, ['scripts/desktop/suite.mjs', '--catalogs', 'neuro'], { cwd: repoRoot, encoding: 'utf8' })
    .trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  assert.deepEqual(JSON.parse(filtered.suites).map(s => s.catalog), ['neuro']);
  assert.equal(flow.jobs.bundle.outputs.suites, '${{ steps.suites.outputs.suites }}');
  assert.equal(flow.jobs.bundle.outputs.model_suites, '${{ steps.suites.outputs.model_suites }}');
  assert.equal(flow.jobs.suite.uses, './.github/workflows/desktop-suite.yml');
  assert.equal(flow.jobs.suite.strategy['fail-fast'], false);
  assert.equal(flow.jobs.suite.strategy.matrix.suite, '${{ fromJSON(needs.bundle.outputs.suites) }}');
  assert.deepEqual(flow.jobs.suite.secrets, {
    CSC_LINK: '${{ secrets.CSC_LINK }}',
    CSC_KEY_PASSWORD: '${{ secrets.CSC_KEY_PASSWORD }}',
    APPLEID: '${{ secrets.APPLEID }}',
    APPLEIDPASS: '${{ secrets.APPLEIDPASS }}',
    APPLE_TEAM_ID: '${{ secrets.APPLE_TEAM_ID }}',
  });
  assert.deepEqual(flow.jobs.suite.permissions, { contents: 'write', 'id-token': 'write' });
  const run = (job, pattern) => suiteFlow.jobs[job].steps.find(step => pattern.test(step.run || ''));
  assert.ok(run('assemble', /assemble\.mjs --catalog "\$CATALOG"/));
  assert.equal(run('assemble', /models-pack\.mjs/).if, 'inputs.has_models');
  const modelsUpload = suiteFlow.jobs.assemble.steps.find(step => step.with?.name === 'desktop-${{ inputs.catalog }}-models-pack');
  assert.equal(modelsUpload.if, 'inputs.has_models');
  assert.ok(run('publish', /publish\.mjs release-artifacts --catalog "\$CATALOG"/));
  const coverage = suiteFlow.jobs.assemble.steps.find(step => step.id === 'coverage');
  assert.equal(coverage.env.CATALOG, '${{ inputs.catalog }}');
  assert.equal(coverage.run, 'node scripts/desktop/ci-apps.mjs --catalog "$CATALOG" --matrix >> "$GITHUB_OUTPUT"');
  assert.equal(suiteFlow.jobs['models-offline'].if, 'inputs.has_models');
  assert.deepEqual(suiteFlow.jobs.desktop.strategy.matrix.os, ['ubuntu-22.04', 'macos-15', 'windows-latest']);
  for (const [job, output] of [['desktop', 'desktop_tests'], ['models-offline', 'model_tests']]) {
    assert.equal(suiteFlow.jobs.assemble.outputs[output], `\${{ steps.coverage.outputs.${output} }}`);
    assert.equal(suiteFlow.jobs[job].strategy.matrix.shard, `\${{ fromJSON(needs.assemble.outputs.${output}) }}`);
    assert.equal(suiteFlow.jobs[job].strategy['fail-fast'], false);
    const steps = suiteFlow.jobs[job].steps;
    const smoke = steps.find(step => step.env?.NEURODESK_WORKFLOWS === '1');
    assert.match(smoke.run, /node scripts\/desktop\/smoke\.mjs/);
    assert.equal(smoke.env.NEURODESK_TEST_APP, "${{ join(matrix.shard.workflows, ',') }}");
    assert.equal(smoke.env.NEURODESK_BUNDLE, '${{ github.workspace }}/packages/desktop/resources-light');
    assert.ok(!steps.some(step => step.run?.includes('without-models.mjs')));
    const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    const platform = job === 'desktop' ? '${{ matrix.os }}' : 'models-offline';
    assert.equal(upload.with.name, 'desktop-${{ inputs.catalog }}-' + platform + '${{ matrix.shard.suffix }}');
    assert.ok(upload.with.path.includes('reports/'));
    assert.equal(smoke.env.NEURODESK_TEST_REPORT, 'reports/desktop-workflow-reports');
  }
  const archive = run('assemble', /without-models\.mjs/);
  assert.equal(archive.if, undefined, 'model-free catalogues also ship the light bundle');
  assert.match(archive.run, /without-models\.mjs\s+tar -czf offline-resources\.tar\.gz -C packages\/desktop resources-light$/m);
  const startup = suiteFlow.jobs.desktop.steps.find(step => step.env?.NEURODESK_TEST_REPORT === 'desktop-reports');
  assert.equal(startup.if, "join(matrix.shard.startup, ',') != ''");
  assert.equal(startup.env.NEURODESK_TEST_APP, "${{ join(matrix.shard.startup, ',') }}");
  assert.equal(suiteFlow.jobs.desktop.env?.NEURODESK_TEST_APP, undefined);
  const pack = suiteFlow.jobs.desktop.steps.filter(step => /scripts\/desktop\/(pack|container)\.mjs/.test(step.run || ''));
  assert.equal(pack.length, 3);
  for (const step of pack) {
    assert.match(step.if, /matrix\.shard\.suffix == ''/);
    assert.equal(step.env?.NEURODESK_TEST_APP, undefined, 'installed suites retain every app');
  }
  const container = suiteFlow.jobs.desktop.steps.find(step => step.run === 'node scripts/desktop/container.mjs');
  assert.equal(container.if, "runner.os == 'Linux' && matrix.shard.suffix == '' && inputs.catalog == inputs.primary_catalog");
  const download = suiteFlow.jobs.publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.pattern, 'desktop-${{ inputs.catalog }}-*');
  // Primary suite macOS and models-offline get 150 min headroom, Linux gets 180 min.
  const desktopTimeout = suiteFlow.jobs.desktop['timeout-minutes'];
  const modelsTimeout = suiteFlow.jobs['models-offline']['timeout-minutes'];
  const evalTimeout = (expr, ctx) => runInNewContext(expr.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), { startsWith: (s, p) => s.startsWith(p), ...ctx });
  assert.equal(evalTimeout(desktopTimeout, { inputs: { catalog: 'neuro', primary_catalog: 'neuro' }, matrix: { os: 'ubuntu-22.04' } }), 180);
  assert.equal(evalTimeout(desktopTimeout, { inputs: { catalog: 'neuro', primary_catalog: 'neuro' }, matrix: { os: 'macos-15' } }), 150);
  assert.equal(evalTimeout(desktopTimeout, { inputs: { catalog: 'neuro', primary_catalog: 'neuro' }, matrix: { os: 'windows-latest' } }), 150);
  assert.equal(evalTimeout(desktopTimeout, { inputs: { catalog: 'msk', primary_catalog: 'neuro' }, matrix: { os: 'macos-15' } }), 100);
  assert.equal(evalTimeout(modelsTimeout, { inputs: { catalog: 'neuro', primary_catalog: 'neuro' } }), 150);
  assert.equal(evalTimeout(modelsTimeout, { inputs: { catalog: 'msk', primary_catalog: 'neuro' } }), 100);
});

test('desktop shards exercise each hosted workflow once and launch every served app before packaging', async () => {
  const { catalogWorkflowApps, modelWorkflowApps } = await import('../scripts/desktop/ci-apps.mjs');
  const registry = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(new URL('../registry/offline-assets.sources.json', import.meta.url), 'utf8'));
  for (const catalog of registry.site.catalogs) {
    const matrix = execFileSync(process.execPath, ['scripts/desktop/ci-apps.mjs', '--catalog', catalog.id, '--matrix'], { cwd: repoRoot, encoding: 'utf8' });
    const { desktop_tests: local, model_tests: offline } = Object.fromEntries(matrix.trim().split('\n').map(line => {
      const [name, json] = line.split('=');
      return [name, JSON.parse(json)];
    }));
    const expectedModels = modelWorkflowApps(registry, catalog, sources);
    const suffixes = catalog.id === 'neuro' ? ['', '-long'] : [''];
    assert.deepEqual(local.map(shard => shard.suffix), suffixes);
    assert.deepEqual(offline.map(shard => shard.suffix), expectedModels.length ? suffixes : []);
    assert.deepEqual(local.flatMap(shard => shard.workflows).sort(), catalogWorkflowApps(registry, catalog).sort());
    assert.deepEqual(local.flatMap(shard => [...shard.startup, ...shard.workflows]).sort(), catalogApps(registry, catalog).map(app => app.id).sort());
    assert.deepEqual(offline.flatMap(shard => shard.workflows).sort(), expectedModels.sort());
    assert.ok(offline.every(shard => shard.workflows.length && !shard.startup.length));
    assert.ok(local.slice(1).every(shard => shard.workflows.length && !shard.startup.length));
  }
});

test('desktop builds run on the daily schedule or by hand, and each suite gates its own publish', async () => {
  const flow = await workflow('standalone');
  const suiteFlow = await workflow('desktop-suite');
  assert.deepEqual(flow.on, {
    schedule: [{ cron: '23 3 * * *' }],
    workflow_dispatch: { inputs: {
      publish: { description: 'Publish the desktop release when every job of a suite passes', type: 'boolean', default: false },
      catalogs: { description: 'Comma-separated catalogue ids, or "all"', type: 'string', default: 'all' },
      source_approval_only: { description: 'Run only the native Windows source approval tests', type: 'boolean', default: false },
    } },
  });
  assert.equal(flow.concurrency['cancel-in-progress'], false);
  assert.equal(flow.jobs.suite.with.publish, "${{ github.ref == 'refs/heads/main' && (github.event_name == 'schedule' || inputs.publish) }}");
  assert.equal(flow.jobs.suite.with.keep_existing, "${{ github.event_name == 'schedule' }}");
  assert.equal(suiteFlow.on.workflow_call.inputs.keep_existing.default, false);
  const publishStep = suiteFlow.jobs.publish.steps.find(step => /scripts\/desktop\/publish\.mjs/.test(step.run || ''));
  assert.equal(publishStep.env.KEEP_EXISTING, '${{ inputs.keep_existing }}');
  assert.match(publishStep.run, /--keep-existing/);
  assert.deepEqual(suiteFlow.jobs.publish.needs, ['assemble', 'desktop', 'models-offline']);
  assert.deepEqual(suiteFlow.jobs.publish.concurrency, { group: 'desktop-publish-${{ inputs.catalog }}', 'cancel-in-progress': false });
  // Truth table for per-suite publish gating.
  const publishIf = suiteFlow.jobs.publish.if.replaceAll('needs.models-offline.', "needs['models-offline'].");
  const evalPublish = (ctx) => runInNewContext(publishIf, { cancelled: () => false, ...ctx });
  assert.equal(evalPublish({ inputs: { publish: true, has_models: true }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'success' } } }), true);
  assert.equal(evalPublish({ inputs: { publish: true, has_models: false }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'skipped' } } }), true);
  assert.equal(evalPublish({ inputs: { publish: true, has_models: true }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'skipped' } } }), false, 'model suite requires models-offline to succeed');
  assert.equal(evalPublish({ inputs: { publish: true, has_models: true }, needs: { assemble: { result: 'success' }, desktop: { result: 'failure' }, 'models-offline': { result: 'success' } } }), false, 'desktop failure blocks that suite publish');
  assert.equal(evalPublish({ inputs: { publish: true, has_models: true }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'failure' } } }), false, 'models-offline failure blocks that suite publish');
  assert.equal(evalPublish({ inputs: { publish: false, has_models: false }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'skipped' } } }), false, 'dry-run dispatch never publishes');
  assert.equal(evalPublish({ cancelled: () => true, inputs: { publish: true, has_models: false }, needs: { assemble: { result: 'success' }, desktop: { result: 'success' }, 'models-offline': { result: 'skipped' } } }), false, 'cancelled run never publishes');
  assert.ok(flow.jobs.bundle.steps.some(step => step.run === 'pnpm build'));
  assert.equal(flow.jobs.bundle.outputs.release_date, '${{ steps.date.outputs.release_date }}');
  for (const name of ['assemble', 'desktop', 'models-offline', 'publish']) {
    assert.ok(!suiteFlow.jobs[name].steps.some(step => /pnpm build/.test(step.run || '')), `${name} reuses the one build`);
  }
  for (const [name, job] of Object.entries(flow.jobs)) {
    if (job.uses || name === 'turbo-cache-retention' || name === 'announce') continue;
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with?.ref, undefined, 'use the scheduled run commit for every job');
    const stamp = job.steps.find(step => step.run === 'node scripts/desktop/daily-version.mjs');
    assert.equal(stamp.env.DESKTOP_RELEASE_DATE, '${{ steps.date.outputs.release_date }}');
  }
  for (const [name, job] of Object.entries(suiteFlow.jobs)) {
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with?.ref, undefined, `${name}: use the scheduled run commit`);
    const stamp = job.steps.find(step => step.run === 'node scripts/desktop/daily-version.mjs');
    assert.equal(stamp.env.DESKTOP_RELEASE_DATE, '${{ inputs.release_date }}', name);
  }
  assert.deepEqual(flow.jobs.announce.needs, ['bundle', 'suite']);
  assert.equal(flow.jobs.bundle.outputs.desktop_version, '${{ steps.desktop-version.outputs.version }}');
});

test('web releases and deployments do not wait for the desktop suite', async () => {
  for (const name of ['release', 'deploy-pages', 'publish-sites']) {
    const flow = await workflow(name);
    assert.doesNotMatch(JSON.stringify(flow), /scripts\/desktop\/|standalone\.yml/);
  }
});

test('refresh builds leave the deployment lock free and cannot displace a waiting push', async () => {
  const prepare = await workflow('deploy-pages');
  assert.equal(prepare.on.workflow_dispatch.inputs.catalog_refresh.default, false);
  assert.equal(prepare.concurrency.queue, 'max');
  assert.equal(prepare.concurrency['cancel-in-progress'], false);
  const group = (event, id, automatic = false, ref = 'refs/heads/main') =>
    prepare.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, {
      github: { event_name: event, ref, run_id: id }, inputs: { catalog_refresh: automatic },
    }));
  assert.equal(group('workflow_dispatch', 1, true), group('workflow_dispatch', 2, true));
  const others = [group('push', 3), group('push', 4, true), group('workflow_dispatch', 5), group('schedule', 6), group('workflow_dispatch', 7, true, 'refs/heads/topic')];
  assert.equal(new Set([group('workflow_dispatch', 1, true), ...others]).size, 6);
  assert.equal(prepare.jobs.build.concurrency, undefined);
  assert.equal(prepare.jobs.release.needs, 'build');
  assert.equal(prepare.jobs.release.if, "needs.build.outputs.current == 'true'");
  assert.equal(prepare.jobs.release.uses, './.github/workflows/publish-sites.yml');
  const publish = await workflow('publish-sites');
  assert.deepEqual(Object.keys(publish.on), ['workflow_call']);
  assert.deepEqual(publish.concurrency, {
    group: 'neurodesk-webapps-pages',
    queue: 'max',
    'cancel-in-progress': false,
  });
  assert.equal(publish.jobs['record-publication'].needs, 'check-main');
  assert.equal(publish.jobs['record-publication'].environment.name, 'site-publication');
  assert.equal(
    publish.jobs['record-publication'].if,
    "needs.check-main.outputs.current == 'true' && needs.check-main.outputs.attempt == github.run_attempt",
  );
  assert.deepEqual(publish.jobs['deploy-workers'].needs, ['check-main', 'record-publication']);
  assert.equal(
    publish.jobs['deploy-workers'].if,
    "needs.check-main.outputs.current == 'true' && needs.check-main.outputs.attempt == github.run_attempt",
  );
  assert.deepEqual(publish.jobs.deploy.needs, ['check-main', 'deploy-workers']);
  assert.equal(
    publish.jobs.deploy.if,
    "needs.check-main.outputs.current == 'true' && needs.check-main.outputs.attempt == github.run_attempt",
  );
  assert.equal(publish.jobs['verify-workers'].needs, 'deploy-workers');
  assert.deepEqual(publish.jobs['require-fresh-check'].needs, ['check-main', 'record-publication', 'deploy-workers', 'deploy']);
});

test('Standalone link checks run nightly and on main, never as a pull request gate', async () => {
  const flow = await workflow('standalone-links');
  assert.deepEqual(Object.keys(flow.on).sort(), ['push', 'schedule', 'workflow_dispatch']);
  assert.deepEqual(flow.on.push.branches, ['main']);
  assert.ok(flow.on.push.paths.includes('registry/standalone.json'));
  assert.deepEqual(flow.permissions, { contents: 'read' });
  assert.ok(flow.jobs.links.steps.some(step => /node scripts\/check-standalone-links\.mjs/.test(step.run || '')));
  const ci = await workflow('ci');
  assert.doesNotMatch(JSON.stringify(ci), /check-standalone-links/);
});

test('routine CI uses the lightweight SCT gate and full inference runs independently', async () => {
  const ci = await workflow('ci');
  const full = await workflow('sct-full-tests');
  const release = await workflow('release');
  const registry = await loadAppsRegistry();
  const entry = createAppPlan(registry, ['apps/spinalcordtoolbox/package.json']).apps.include[0];
  const step = ci.jobs['app-tests'].steps.find(step => step.name === 'Test ${{ matrix.app }}');
  assert.equal(entry.release_test, 'test:release');
  assert.equal(step.env.TEST_SCRIPT, '${{ matrix.release_test }}');
  assert.match(step.run, /run "\$TEST_SCRIPT"/);
  assert.deepEqual(Object.keys(full.on).sort(), ['schedule', 'workflow_dispatch']);
  assert.equal(full.jobs['full-suite']['timeout-minutes'], 240);
  assert.equal(full.jobs['full-suite'].env.SCT_WORKER_TIMEOUT_MINUTES, '30');
  assert.equal(full.concurrency['cancel-in-progress'], false);
  for (const flow of [ci, release]) {
    assert.ok(!JSON.stringify(flow).includes('sct-full-tests'));
  }
});

test('native packages share one gated publisher while signing stays isolated', async () => {
  const flow = await workflow('synthsr-native');
  assert.deepEqual(flow.permissions, {contents: 'read'});
  assert.equal(flow.jobs.release.if, "github.event_name == 'workflow_dispatch' && inputs.sign_release");
  assert.deepEqual(flow.jobs.release.needs, ['portable', 'macos']);
  assert.deepEqual(
    flow.jobs.portable.strategy.matrix.include.map(entry => entry.platform).sort(),
    ['linux-x64', 'windows-x64'],
  );
  const linux = flow.jobs.portable.strategy.matrix.include.find(entry => entry.platform === 'linux-x64');
  assert.equal(linux.os, 'ubuntu-24.04');
  assert.ok(!JSON.stringify(flow.jobs.portable).includes('secrets.'));
  assert.ok(!JSON.stringify(flow.jobs.macos).includes('secrets.'));
  assert.match(JSON.stringify(flow.jobs.portable), /portable_release\.py package/);
  assert.match(JSON.stringify(flow.jobs.portable), /portable_release\.py verify/);
  const steps = flow.jobs.release.steps;
  const target = steps.findIndex(step => step.name === 'Check release target');
  const sign = steps.findIndex(step => step.name === 'Sign and notarize installer');
  const publish = steps.findIndex(step => step.name === 'Attach verified release assets');
  assert.ok(target >= 0 && target < sign && sign < publish);
  assert.match(steps[target].run, /node scripts\/release-upload\.mjs --check-target/);
  assert.doesNotMatch(steps[target].run, /gh release view|isDraft|isPrerelease/);
  assert.match(steps[target].run, /git rev-parse/);
  assert.match(steps[target].run, /GITHUB_SHA/);
  assert.match(steps[publish].run, /node scripts\/release-upload\.mjs --attach-sets/);
  assert.doesNotMatch(steps[publish].run, /--clobber/);
  assert.ok(steps.some(step => step.uses?.startsWith('actions/download-artifact@')));
});

test('native and independent test workflows pin actions and discard checkout credentials', async () => {
  const portable = (await portableCallers()).map(([name]) => name);
  for (const name of ['synthsr-native', 'synthseg-native', ...portable, 'node-cli-portable', 'node-cli', 'greedy-native', 'sct-full-tests', 'native-nifti', 'native-publish', 'standalone-links', 'hmc-registration', 'laynii-wasm-source', 'n4-wasm-source', 'desktop-source-approval']) {
    const flow = await workflow(name);
    for (const job of Object.values(flow.jobs)) {
      if (job.uses) assert.match(job.uses, /^\.\/\.github\/workflows\/[\w-]+\.yml$/, `${name}: ${job.uses}`);
      for (const step of job.steps || []) {
        if (!step.uses) continue;
        if (['./.github/actions/setup-pnpm-node', './.github/actions/restore-pnpm-store', './.github/actions/setup-wasm-opt', './.github/actions/setup-wasm-pack', './.github/actions/setup-playwright', './.github/actions/windows-signing'].includes(step.uses)) continue;
        assert.match(step.uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, `${name}: ${step.uses}`);
        if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
      }
    }
  }
});

test('desktop source approval runs on Windows without an offline bundle or dependency install', async () => {
  const flow = await workflow('desktop-source-approval');
  for (const event of ['pull_request', 'push']) {
    for (const path of ['packages/desktop/src/**', 'packages/desktop/test/source-approval.test.js', '.github/workflows/desktop-source-approval.yml']) {
      assert.ok(flow.on[event].paths.includes(path), `${event}: ${path}`);
    }
  }
  assert.ok(Object.hasOwn(flow.on, 'workflow_dispatch'));
  assert.ok(Object.hasOwn(flow.on, 'workflow_call'));
  const job = flow.jobs['windows-paths'];
  assert.equal(job['runs-on'], 'windows-latest');
  assert.equal(job.needs, undefined);
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/setup-node@')).with['node-version'], 24);
  assert.deepEqual(job.steps.filter(step => step.run).map(step => step.run), ['node --test packages/desktop/test/source-approval.test.js']);
  const standalone = await workflow('standalone');
  assert.equal(standalone.jobs['source-approval'].uses, './.github/workflows/desktop-source-approval.yml');
  assert.equal(standalone.jobs['source-approval'].needs, undefined);
  for (const event of ['schedule', 'workflow_dispatch']) {
    for (const ref of ['refs/heads/main', 'refs/heads/feature']) {
      for (const only of [false, true]) {
        for (const publish of [false, true]) {
          for (const run of ['true', 'false']) {
            const context = {
              github: { event_name: event, ref },
              inputs: { source_approval_only: only, publish },
              needs: { bundle: { outputs: { run } } },
            };
            assert.equal(runInNewContext(standalone.jobs['source-approval'].if, context), event === 'workflow_dispatch' && only);
            assert.equal(runInNewContext(standalone.jobs.bundle.if, context), event !== 'workflow_dispatch' || !only);
            assert.equal(runInNewContext(standalone.jobs.suite.if, context), !only && run === 'true');
            assert.equal(runInNewContext(standalone.jobs.suite.with.publish.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), context), ref === 'refs/heads/main' && (event === 'schedule' || publish));
          }
        }
      }
    }
  }
});

test('portable Node command lines build on target runners and publish through one gated job', async () => {
  const shared=await workflow('node-cli-portable');
  assert.deepEqual(Object.keys(shared.on),['workflow_call']);
  assert.deepEqual(shared.permissions,{contents:'read'});
  assert.deepEqual(shared.jobs.portable.permissions,{contents:'read', 'id-token':'write'});
  assert.equal(shared.jobs.release.if,'inputs.publish_release');
  assert.deepEqual(shared.jobs.release.needs,['runners','portable']);
  assert.equal(shared.jobs.release.permissions.contents,'write');
  assert.equal(shared.jobs.release['runs-on'],"${{ inputs.sign_release && 'macos-15' || 'ubuntu-latest' }}");
  const signing=['APPLEID','APPLEIDPASS','APPLE_TEAM_ID','CSC_LINK','CSC_KEY_PASSWORD','CSC_INSTALLER_LINK','CSC_INSTALLER_KEY_PASSWORD'];
  assert.deepEqual(Object.keys(shared.on.workflow_call.secrets),signing);
  assert.ok(!JSON.stringify(shared.jobs.portable).includes('secrets.'));
  const sign=shared.jobs.release.steps.find(step=>step.name==='Sign and notarize installer');
  assert.equal(sign.if,'inputs.sign_release');
  assert.match(sign.run,/^exes\/synthsr\/scripts\/ci_macos_release\.sh exes\/node-cli$/m);
  for(const name of signing)assert.equal(sign.env[name],`\${{ secrets.${name} }}`);
  const unsigned=shared.jobs.release.steps.filter(step=>step!==sign);
  assert.ok(!JSON.stringify(unsigned).includes('secrets.'),'signing secrets reach only the signing step');
  const upload=shared.jobs.portable.steps.find(step=>step.uses?.startsWith('actions/upload-artifact@'));
  // native.yml runs several callers in one workflow run, where an artifact name must be unique.
  assert.equal(upload.if,"inputs.publish_release || runner.os == 'macOS'");
  assert.equal(upload.with.name,"${{ runner.os == 'macOS' && 'test-installer' || 'portable' }}-${{ needs.runners.outputs.package }}-${{ matrix.platform }}");
  assert.equal(shared.jobs.runners.outputs.package,'${{ steps.select.outputs.package }}');
  const download=shared.jobs.release.steps.find(step=>step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.pattern,'portable-${{ needs.runners.outputs.package }}-*');
  const build=JSON.stringify(shared.jobs.portable);
  for(const command of ['portable_release\\.py package','portable_release\\.py verify','test_portable_release\\.py','cargo test --manifest-path exes/node-cli/Cargo\\.toml','cargo clippy --manifest-path exes/node-cli/Cargo\\.toml --locked -- -D warnings','cargo fmt --manifest-path exes/node-cli/Cargo\\.toml --check']) {
    assert.match(build,new RegExp(command));
  }
  // GitHub's Windows runners have a current Visual C++ runtime, so the archive must also pass in clean containers.
  const portableSteps=shared.jobs.portable.steps;
  const packaged=portableSteps.findIndex(step=>/portable_release\.py verify/.test(step.run??''));
  const clean=portableSteps.findIndex(step=>step.name==='Check the archive on clean Windows');
  assert.ok(packaged>=0&&clean>packaged,'clean Windows check runs after verify');
  assert.equal(portableSteps[clean].if,"runner.os == 'Windows'");
  assert.match(portableSteps[clean].run,/verify_clean_windows\.ps1 -Archive/);
  const uploaded=portableSteps.findIndex(step=>step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(clean<uploaded,'only archives that ran on clean Windows are uploaded');
  const steps=shared.jobs.release.steps;
  const target=steps.findIndex(step=>step.name==='Check release target');
  const signStep=steps.indexOf(sign);
  const verify=steps.findIndex(step=>step.name==='Check portable release assets');
  const publish=steps.findIndex(step=>step.name==='Attach verified release assets');
  assert.ok(target>=0&&target<signStep&&signStep<verify&&verify<publish);
  assert.match(steps[target].run,/tagPrefix/);
  assert.match(steps[target].run,/git rev-parse/);
  assert.match(steps[target].run,/GITHUB_SHA/);
  const runners={'linux-x64':'ubuntu-22.04','windows-x64':'windows-latest','macos-arm64':'macos-15'};
  const registry=await loadAppsRegistry();
  const callers=await portableCallers();
  assert.deepEqual(callers.map(([,packageDir])=>packageDir).sort(),await packagesWithReleaseSpec(),'every package with release.json has exactly one portable workflow');
  for(const [name,packageDir] of callers) {
    const flow=await workflow(name);
    assert.deepEqual(flow.permissions,{contents:'read'},name);
    assert.equal(flow.jobs.portable.uses,'./.github/workflows/node-cli-portable.yml',name);
    assert.equal(flow.jobs.portable.with.package,packageDir,name);
    const release=JSON.parse(await readFile(new URL(`../${packageDir}/release.json`,import.meta.url),'utf8'));
    // The archives attach to the app's own release, which exists only for apps the release plan includes.
    assert.equal(registry.apps.find(app=>app.id===release.app)?.ci.release,true,`${name}: ${release.app} is released, so ${release.app}-vVERSION exists`);
    const installer=Object.values(release.targets).some(target=>target.archive==='pkg');
    // A release with a macOS installer is published only by signing it.
    const publishInput=installer?'sign_release':'publish_release';
    const referenceInputs = name === 'dwi2trx-native' ? ['tracking_only'] : name === 'samsrf-native' ? ['record_matlab', 'include_matrix', 'diagnostics_only', 'geometry_only', 'geometry_probe', 'geometry_causal', 'geometry_reproducers', 'geometry_hull_area', 'revcor_only', 'revcor_edges', 'wasm_only', 'qr_only', 'qr_kernels', 'numerics_only', 'css_pipelines_only', 'kernels_only', 'gemv_order', 'focused_probes', 'arithmetic_order', 'fitted_hrf', 'probes', 'controls_only', 'runtime_cli', 'runtime_image'] : [];
    assert.deepEqual(Object.keys(flow.on.workflow_dispatch.inputs), [publishInput, ...referenceInputs], name);
    assert.equal(flow.jobs.portable.with.publish_release,`\${{ github.event_name == 'workflow_dispatch' && inputs.${publishInput} }}`,name);
    assert.equal(flow.jobs.portable.with.sign_release,installer?"${{ github.event_name == 'workflow_dispatch' && inputs.sign_release }}":undefined,name);
    assert.equal(Object.keys(flow.jobs.portable.secrets||{}).length,installer?7:0,name);
    const targets=JSON.parse(flow.jobs.portable.with.targets);
    assert.deepEqual(targets.map(entry=>entry.platform).sort(),Object.keys(release.targets).sort(),`${name} builds every release target`);
    for(const entry of targets)assert.equal(entry.os,runners[entry.platform],`${name} ${entry.platform}`);
    for(const path of [`.github/workflows/${name}.yml`,`${packageDir}/**`])assert.ok(flow.on.pull_request.paths.includes(path),`${name} pull requests select ${path}`);
    for(const path of ['exes/node-cli/**','.github/workflows/node-cli-portable.yml',`${packageDir}/**`])assert.ok(flow.on.push.paths.includes(path),`${name} pushes select ${path}`);
    for(const path of ['exes/node-cli/**','.github/workflows/node-cli-portable.yml'])assert.ok(!flow.on.pull_request.paths.includes(path),`${name}: node-cli.yml gates ${path} on pull requests`);
    assert.equal(flow.jobs.portable.with.all_platforms_on_pull_request,undefined,`${name} builds linux-x64 only on pull requests`);
  }
});

test('SynthSR pins Cargo without pinning static SynthSeg or committed WASM builds', async () => {
  const toolchain = await readFile(new URL('../exes/synthsr/rust-toolchain.toml', import.meta.url), 'utf8');
  const channel = toolchain.match(/^channel = "([^"]+)"$/m)?.[1];
  assert.equal(channel, '1.99.1', "SynthSR local and make builds avoid ort-sys rc.13's Cargo 1.100 incompatibility");
  const synthsr = await workflow('synthsr-native');
  for (const job of Object.values(synthsr.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith('dtolnay/rust-toolchain@')) {
        assert.equal(step.with?.toolchain, channel, 'SynthSR CI and local toolchains agree');
      }
    }
  }
  // SynthSeg's CPU/CoreML archive is static and does not hit ort-sys's dylib-copy path.
  const synthseg = await workflow('synthseg-native');
  for (const job of Object.values(synthseg.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith('dtolnay/rust-toolchain@')) {
        assert.equal(step.with?.toolchain, undefined, 'unaffected SynthSeg native builds keep stable Rust');
      }
    }
  }
  await assert.rejects(readFile(new URL('../exes/synthseg/rust-toolchain.toml', import.meta.url)), { code: 'ENOENT' });
  for (const path of ['rust-toolchain', 'rust-toolchain.toml']) {
    await assert.rejects(readFile(new URL(`../${path}`, import.meta.url)), { code: 'ENOENT' });
  }
  const easy = await readFile(new URL('../packages/easy-mp2rage/scripts/build-wasm.sh', import.meta.url), 'utf8');
  assert.match(easy, /^RUST_TOOLCHAIN=1\.98\.0$/m);
  assert.match(easy, /^export RUSTUP_TOOLCHAIN="\$RUST_TOOLCHAIN"$/m);
});

test('clean Windows checks use immutable inputs and verify the installer before use', async () => {
  const directory = new URL('../exes/node-cli/scripts/', import.meta.url);
  const pins = JSON.parse(await readFile(new URL('clean-windows-inputs.json', directory), 'utf8'));
  assert.equal(pins.vc2019.version, '14.29.30157.0');
  assert.match(pins.vc2019.url, /^https:\/\/download\.visualstudio\.microsoft\.com\/download\/pr\/[a-f0-9-]+\/[A-F0-9]{64}\/VC_redist\.x64\.exe$/);
  assert.match(pins.vc2019.sha256, /^[a-f0-9]{64}$/);
  assert.ok(pins.vc2019.url.includes(pins.vc2019.sha256.toUpperCase()));
  assert.deepEqual(Object.keys(pins.images).sort(), ['17763', '20348', '26100']);
  for (const pin of Object.values(pins.images)) {
    assert.match(pin.image, /^mcr\.microsoft\.com\/windows\/servercore@sha256:[a-f0-9]{64}$/);
  }
  const script = await readFile(new URL('verify_clean_windows.ps1', directory), 'utf8');
  assert.doesNotMatch(script, /aka\.ms/);
  assert.ok(script.indexOf('Get-FileHash') < script.indexOf('docker run'));
  assert.match(script, /\$installerHash -ne \$pins\.vc2019\.sha256/);
  assert.match(script, /@\('-InstallVc2019', '-ExpectFailure'\)/);
  assert.match(script, /function Invoke-WithRetry/);
  assert.match(script, /function Invoke-ProcessWithTimeout/);
  assert.match(script, /Invoke-WithRetry[\s\S]*Remove-Item -LiteralPath \$installerPath[\s\S]*Invoke-WebRequest[\s\S]*Get-FileHash/);
  assert.match(script, /Invoke-WithRetry[\s\S]*Invoke-ProcessWithTimeout "docker pull \$image" 'docker' @\('pull', \$image\) \$dockerPullTimeoutSeconds[\s\S]*Restart-Service docker -Force/);
});

test('the clean Windows negative control accepts each way a missing runtime was reported', async () => {
  const check = await readFile(new URL('../exes/node-cli/scripts/clean-windows-self-check.ps1', import.meta.url), 'utf8');
  const pattern = /\$output -match '([^']+)'/.exec(check)?.[1];
  assert.ok(pattern, 'the control matches loader failures in the output');
  const loaderFailure = new RegExp(pattern, 'i');
  // Outputs seen in the clean Server Core container on 13-14 November 2026.
  assert.match("Error: The specified module could not be found.\r\n\\\\?\\C:\\x\\onnxruntime_binding.node\r\n  code: 'ERR_DLOPEN_FAILED'", loaderFailure);
  assert.match('syncro.exe : The specified module could not be found.\r\n\\\\?\\C:\\x\\onnxruntime_binding.node', loaderFailure);
  assert.match('syncro.exe : A dynamic link library (DLL) initialization routine failed.', loaderFailure);
  // packages/qsmbly/test/node.test.js pins this message for a child that could not load a DLL.
  assert.match('qsmbly.exe : QSMxT --version failed (exit 3221225781 (0xC0000135)): no output', loaderFailure);
  assert.doesNotMatch('Error: Cannot find module ./model.json', loaderFailure);
  assert.doesNotMatch('QSMxT --version failed (exit 2 (0x00000002)): bad flag', loaderFailure);
  // The access violation counts only on the old runtime, and success never does.
  assert.match(check, /elseif \(\$InstallVc2019 -and \$code -eq -1073741819\)/);
  assert.ok(check.indexOf("if ($code -eq 0) { throw 'Negative control passed") < check.indexOf('$output -match'));
  // QSMxT runs on the 14.29 runtime; only ONNX Runtime's Node binding is known not to.
  const verify = await readFile(new URL('../exes/node-cli/scripts/verify_clean_windows.ps1', import.meta.url), 'utf8');
  const binding = verify.indexOf("-Filter 'onnxruntime_binding.node'");
  assert.ok(binding > 0 && binding < verify.indexOf("@('-InstallVc2019', '-ExpectFailure')"));
});

test('manual SamSrf WASM diagnosis isolates the build without changing draft or ready checks', async () => {
  const flow = await workflow('samsrf-native');
  assert.equal(flow.on.workflow_dispatch.inputs.wasm_only.default, false);
  assert.deepEqual(flow.jobs.portable.needs, ['test', 'wasm-source']);
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const draft of [false, true]) {
      for (const only of [false, true]) {
        const context = { github: { event_name: event, event: { pull_request: { draft } } }, inputs: { wasm_only: only, record_matlab: false } , needs: { gate: { outputs: { run: String(event !== 'pull_request' || !draft) } } } };
        const runs = event !== 'pull_request' || !draft;
        assert.equal(runInNewContext(flow.jobs['wasm-source'].if, context), runs);
        for (const name of ['test', 'recorder-smoke']) {
          assert.equal(runInNewContext(flow.jobs[name].if, context), runs && !(event === 'workflow_dispatch' && only), name);
        }
      }
    }
  }
});

test('manual DWI2TRX tracking diagnostics isolate Metal from reference and publication jobs', async () => {
  const flow = await workflow('dwi2trx-native');
  assert.equal(flow.on.workflow_dispatch.inputs.tracking_only.default, false);
  const tracking = flow.jobs.tracking;
  assert.equal(tracking['runs-on'], 'macos-15');
  assert.equal(tracking.needs, undefined);
  assert.equal(tracking.env.NEURODESK_HARDWARE_GPU, '1');
  assert.equal(tracking.env.NEURODESK_HARDWARE_GPU_VENDOR, 'apple');
  assert.ok(tracking.steps.some(step => /e2e\/real-data\.spec\.js.*--trace=on/.test(step.run ?? '')));
  assert.ok(tracking.steps.some(step => step.if === 'always()' && step.with?.name === 'dwi2trx-tracking-diagnostic'));
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const only of [false, true]) {
      const context = { github: { event_name: event, event: { pull_request: { draft: false } } }, inputs: { tracking_only: only, sign_release: true }, needs: { gate: { outputs: { run: 'true' } } } };
      assert.equal(runInNewContext(tracking.if, context), event === 'workflow_dispatch' && only);
      for (const name of ['web-app-reference', 'portable']) {
        assert.equal(runInNewContext(flow.jobs[name].if, context), event !== 'workflow_dispatch' || !only);
      }
    }
  }
});

test('manual SamSrf MATLAB recording uses pinned source and cannot publish releases', async () => {
  const flow = await workflow('samsrf-native');
  const source = JSON.parse(await readFile(new URL('../packages/samsrf/validation/matlab/source.json', import.meta.url), 'utf8'));
  assert.equal(flow.on.workflow_dispatch.inputs.record_matlab.default, false);
  const recording = flow.jobs['matlab-reference'];
  assert.equal(recording.env.MKL_CBWR, source.mklCbwr);
  const checkout = recording.steps.find(step => step.with?.repository === 'samsrf/samsrf');
  assert.equal(checkout.with.ref, source.commit);
  const spm = recording.steps.find(step => step.with?.repository === 'spm/spm12');
  assert.equal(spm.with.ref, source.spm.commit);
  const setup = recording.steps.find(step => step.uses?.startsWith('matlab-actions/setup-matlab@'));
  assert.equal(setup.with.release, source.release);
  assert.ok(!setup.with.products.includes('MATLAB_Compiler'));
  assert.ok(recording.steps.some(step => step.if === 'always()' && step.uses?.startsWith('actions/upload-artifact@')));
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const only of [false, true]) {
      for (const revcor of [false, true]) {
        const context = { github: { event_name: event, event: { pull_request: { draft: false } } }, inputs: { record_matlab: only, revcor_only: revcor, sign_release: true } , needs: { gate: { outputs: { run: 'true' } } } };
        assert.equal(runInNewContext(recording.if, context), event === 'workflow_dispatch' && (only || revcor));
        for (const name of ['test', 'wasm-source']) {
          assert.equal(runInNewContext(flow.jobs[name].if, context), event !== 'workflow_dispatch' || !(only || revcor));
        }
      }
    }
  }
  assert.deepEqual(flow.jobs.portable.needs, ['test', 'wasm-source']);
});

test('manual SamSrf least-squares kernel probe runs MATLAB alone on more runners', async () => {
  const flow = await workflow('samsrf-native');
  assert.equal(flow.on.workflow_dispatch.inputs.qr_kernels.default, false);
  assert.ok(flow.on.workflow_dispatch.inputs.probes.options.includes('intel-norm-single-css'));
  const recording = flow.jobs['matlab-reference'];
  const expectedReplicaExpr = "${{ fromJSON((inputs.qr_kernels || (inputs.record_matlab && inputs.probes == 'intel-norm-single-css')) && '[1, 2, 3]' || '[1]') }}";
  assert.equal(recording.strategy.matrix.replica, expectedReplicaExpr);
  const replicaInner = recording.strategy.matrix.replica.slice(3, -2).trim();
  const evalReplica = (inputs) => JSON.parse(runInNewContext(replicaInner, { inputs, fromJSON: value => value }));
  assert.deepEqual(evalReplica({ qr_kernels: true, record_matlab: false, probes: 'none' }), [1, 2, 3]);
  assert.deepEqual(evalReplica({ qr_kernels: false, record_matlab: true, probes: 'intel-norm-single-css' }), [1, 2, 3]);
  assert.deepEqual(evalReplica({ qr_kernels: false, record_matlab: false, probes: 'intel-norm-single-css' }), [1]);
  assert.deepEqual(evalReplica({ qr_kernels: false, record_matlab: true, probes: 'none' }), [1]);
  const qrFetch = recording.steps.find(step => step.name === 'Fetch the pinned least-squares designs for the kernel probe');
  const runQrGuard = (inputs) => {
    const rendered = qrFetch.run.replace(/\$\{\{([^}]+)\}\}/g, (_, expr) => String(runInNewContext(expr.trim(), { inputs })));
    return execFileSync('bash', ['-c', `python3() { printf 'DOWNLOAD_REACHED\\n'; }\n${rendered}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  assert.match(runQrGuard({ qr_kernels: true, record_matlab: false, revcor_only: false, qr_only: false, probes: 'none' }), /DOWNLOAD_REACHED/);
  assert.throws(
    () => runQrGuard({ qr_kernels: true, record_matlab: false, revcor_only: false, qr_only: false, probes: 'intel-norm-single-css' }),
    (error) => error.status !== 0 && !String(error.stdout ?? '').includes('DOWNLOAD_REACHED'),
    'qr_kernels guard must exit non-zero before downloading when probes=intel-norm-single-css is also set',
  );
  const intelSteps = recording.steps.filter(step => /intel-norm-single-css/.test(step.name ?? ''));
  assert.equal(intelSteps.length, 4);
  for (const step of intelSteps) {
    assert.equal(step.if, "inputs.record_matlab && inputs.probes == 'intel-norm-single-css'");
  }
  const upload = recording.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.match(upload.with.name, /matrix\.replica/);
  assert.ok(recording.steps.some(step => step.if === 'inputs.qr_kernels' && /record_qr_kernels\(/.test(step.with?.command ?? '')));
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const only of [false, true]) {
      const context = { github: { event_name: event, event: { pull_request: { draft: false } } }, inputs: { qr_kernels: only, qr_only: false, record_matlab: false, revcor_only: false, diagnostics_only: false, probes: 'none' } , needs: { gate: { outputs: { run: 'true' } } } };
      assert.equal(runInNewContext(recording.if, context), event === 'workflow_dispatch' && only);
      for (const name of ['test', 'wasm-source']) {
        assert.equal(runInNewContext(flow.jobs[name].if, context), event !== 'workflow_dispatch' || !only, name);
      }
      for (const name of ['Record numerical intermediates and fitted maps', 'Prepare verified inputs and declared source repairs']) {
        const step = recording.steps.find(item => item.name === name);
        assert.equal(runInNewContext(step.if, context), !only, name);
      }
    }
  }
});

test('manual SamSrf least-squares recording runs MATLAB alone under several MKL requests', async () => {
  const flow = await workflow('samsrf-native');
  assert.equal(flow.on.workflow_dispatch.inputs.qr_only.default, false);
  const recording = flow.jobs['matlab-reference'];
  const steps = recording.steps.filter(step => step.if === 'inputs.qr_only' && step.uses?.startsWith('matlab-actions/run-command@'));
  const labels = steps.map(step => step.with.command.match(/record_qr_backends\(.*,'([^']+)',/)[1]);
  assert.deepEqual(labels, ['compatible', 'compatible-repeat', 'auto', 'sse4_2', 'avx2', 'avx512', 'enable-sse4_2']);
  for (const step of steps) assert.ok(step.env.MKL_CBWR, `${step.name} requests a branch before MATLAB starts`);
  assert.ok(recording.steps.some(step => step.if === 'inputs.qr_only' && /compare-qr-backends\.mjs/.test(step.run ?? '')));
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const only of [false, true]) {
      const context = { github: { event_name: event, event: { pull_request: { draft: false } } }, inputs: { qr_only: only, record_matlab: false, revcor_only: false, diagnostics_only: false } , needs: { gate: { outputs: { run: 'true' } } } };
      assert.equal(runInNewContext(recording.if, context), event === 'workflow_dispatch' && only);
      for (const name of ['test', 'wasm-source']) {
        assert.equal(runInNewContext(flow.jobs[name].if, context), event !== 'workflow_dispatch' || !only, name);
      }
      const record = recording.steps.find(step => step.name === 'Record numerical intermediates and fitted maps');
      assert.equal(runInNewContext(record.if, context), !only);
    }
  }
});

test('the SamSrf Runtime reference builds only with a Compiler token and is validated without MATLAB', async () => {
  const flow = await workflow('samsrf-native');
  const source = JSON.parse(await readFile(new URL('../packages/samsrf/validation/matlab/source.json', import.meta.url), 'utf8'));
  const inputs = flow.on.workflow_dispatch.inputs;
  assert.deepEqual(inputs.runtime_cli.options, ['none', 'source', 'build']);
  assert.equal(inputs.runtime_cli.default, 'none');
  assert.equal(inputs.runtime_image.default, '');
  const cli = flow.jobs['runtime-cli'];
  assert.equal(cli.env.MKL_CBWR, source.mklCbwr);
  assert.equal(cli.steps.find(step => step.with?.repository === 'samsrf/samsrf').with.ref, source.commit);
  assert.equal(cli.steps.find(step => step.with?.repository === 'spm/spm12').with.ref, source.spm.commit);
  const setup = cli.steps.find(step => step.uses?.startsWith('matlab-actions/setup-matlab@'));
  assert.equal(setup.with.release, source.release);
  assert.match(setup.with.products, /^\$\{\{ inputs\.runtime_cli == 'build' && 'MATLAB_Compiler ' \|\| '' \}\}/);
  // The CLI reference carries prepare.py's opt-in CLI repairs in both modes.
  assert.ok(cli.steps.some(step => /prepare\.py --cli reference-source/.test(step.run ?? '')));
  assert.ok(cli.steps.some(step => /verify_cli_hrf\(/.test(step.with?.command ?? '')));
  // The token reaches only the guard and the Compiler build, never the source runs.
  const tokenSteps = cli.steps.filter(step => JSON.stringify(step).includes('secrets.MLM_LICENSE_TOKEN'));
  assert.deepEqual(tokenSteps.map(step => step.if), ["inputs.runtime_cli == 'build'", "inputs.runtime_cli == 'build'"]);
  assert.ok(!JSON.stringify(cli.env).includes('secrets.'));
  const publish = cli.steps.find(step => /docker push/.test(step.run ?? ''));
  assert.equal(publish.if, "inputs.runtime_cli == 'build'");
  assert.ok(cli.steps.indexOf(publish) > cli.steps.findIndex(step => /compiled-vs-source\.json/.test(step.run ?? '')), 'publish after the same-host gate');
  const runtime = flow.jobs['runtime-image'];
  assert.deepEqual(runtime.permissions, { contents: 'read', packages: 'read' });
  assert.ok(!runtime.steps.some(step => step.uses?.startsWith('matlab-actions/')), 'no MATLAB on the Runtime-only host');
  assert.ok(!JSON.stringify(runtime).includes('secrets.'));
  assert.deepEqual(runtime.env, { IMAGE: '${{ inputs.runtime_image }}' });
  const pullStep = runtime.steps.find(step => /docker pull "\$IMAGE"/.test(step.run ?? ''));
  assert.ok(pullStep, 'runtime-image pulls IMAGE in its own step');
  assert.deepEqual(pullStep.env, { GITHUB_TOKEN: '${{ github.token }}', ACTOR: '${{ github.actor }}' });
  const allowedNonPullExpressions = new Set(['${{ github.run_id }}', '${{ github.run_attempt }}', '${{ runner.temp }}']);
  for (const step of runtime.steps) {
    assert.ok(!/\$\{\{[\s\S]*?\}\}/.test(step.run ?? ''), `runtime-image shell scripts must not interpolate Actions expressions ("${step.name ?? step.uses}")`);
    if (step === pullStep) continue;
    assert.ok(!step.env?.GITHUB_TOKEN, `GITHUB_TOKEN must stay scoped to the pull step, not "${step.name ?? step.uses}"`);
    const expressions = JSON.stringify(step).match(/\$\{\{[\s\S]*?\}\}/g) ?? [];
    for (const expr of expressions) {
      assert.ok(allowedNonPullExpressions.has(expr), `unexpected Actions expression ${expr} in runtime-image step "${step.name ?? step.uses}"`);
    }
  }
  const runStepIndex = runtime.steps.findIndex(step => /run_runtime_cli\.py/.test(step.run ?? ''));
  assert.ok(runtime.steps.indexOf(pullStep) < runStepIndex, 'pull and log out before running the container');
  const runPullStep = (image, { failPull = false } = {}) => {
    const stub = `
docker() {
  if [ "$1" = login ]; then
    local token
    token="$(cat)"
    printf 'LOGIN:%s:%s\\n' "$*" "$token"
  elif [ "$1" = pull ]; then
    printf 'PULL:%s\\n' "$*"
    ${failPull ? 'return 1' : 'return 0'}
  elif [ "$1" = logout ]; then
    printf 'LOGOUT:%s\\n' "$*"
  else
    printf 'OTHER:%s\\n' "$*"
  fi
}
${pullStep.run}
`;
    try {
      const stdout = execFileSync('bash', ['-e', '-c', stub], {
        encoding: 'utf8',
        env: { ...process.env, IMAGE: image, GITHUB_TOKEN: 'stub-token', ACTOR: 'stub-actor' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, lines: stdout.trim().split('\n').filter(Boolean) };
    } catch (error) {
      return { status: error.status ?? 1, lines: String(error.stdout ?? '').trim().split('\n').filter(Boolean) };
    }
  };
  const ghcrImage = 'ghcr.io/neurodesk/samsrf-reference@sha256:' + '0'.repeat(64);
  const ghcrOk = runPullStep(ghcrImage);
  assert.equal(ghcrOk.status, 0);
  assert.deepEqual(ghcrOk.lines, [
    'LOGIN:login ghcr.io --username stub-actor --password-stdin:stub-token',
    `PULL:pull ${ghcrImage}`,
    'LOGOUT:logout ghcr.io',
  ]);
  const ghcrFail = runPullStep(ghcrImage, { failPull: true });
  assert.notEqual(ghcrFail.status, 0);
  assert.deepEqual(ghcrFail.lines, [
    'LOGIN:login ghcr.io --username stub-actor --password-stdin:stub-token',
    `PULL:pull ${ghcrImage}`,
    'LOGOUT:logout ghcr.io',
  ], 'docker logout must run even when docker pull fails');
  const otherImage = 'docker.io/library/alpine@sha256:' + '1'.repeat(64);
  const otherOk = runPullStep(otherImage);
  assert.equal(otherOk.status, 0);
  assert.deepEqual(otherOk.lines, [`PULL:pull ${otherImage}`], 'non-GHCR images must pull without GHCR login or logout');
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const mode of ['none', 'source', 'build']) {
      for (const image of ['', 'ghcr.io/neurodesk/samsrf-reference@sha256:' + '0'.repeat(64)]) {
        const context = { github: { event_name: event, event: { pull_request: { draft: false } } }, inputs: event === 'workflow_dispatch' ? { runtime_cli: mode, runtime_image: image, wasm_only: false } : {} , needs: { gate: { outputs: { run: 'true' } } } };
        const dispatch = event === 'workflow_dispatch';
        assert.equal(runInNewContext(cli.if, context), dispatch && mode !== 'none');
        assert.equal(runInNewContext(runtime.if, context), dispatch && image !== '');
        for (const name of ['test', 'wasm-source', 'recorder-smoke']) {
          assert.equal(runInNewContext(flow.jobs[name].if, context), !dispatch || (mode === 'none' && image === ''), name);
        }
      }
    }
  }
});

test('pull requests and main pushes build the portable packager on linux-x64, except the packager gate', async () => {
  const shared=await workflow('node-cli-portable');
  const select=shared.jobs.runners.steps.find(step=>step.id==='select');
  assert.equal(select.env.LINUX_ONLY,"${{ (github.event_name == 'pull_request' || github.event_name == 'push') && !inputs.all_platforms_on_pull_request }}");
  assert.match(select.run,/select\(\.platform == "linux-x64"\)/);
  assert.deepEqual(shared.jobs.portable.needs,['runners']);
  assert.equal(shared.jobs.portable.strategy.matrix.include,'${{ fromJSON(needs.runners.outputs.targets) }}');
  const gate=await workflow('node-cli');
  assert.deepEqual(Object.keys(gate.on),['pull_request']);
  for(const path of ['exes/node-cli/**','.github/workflows/node-cli-portable.yml'])assert.ok(gate.on.pull_request.paths.includes(path));
  assert.equal(gate.jobs.packager.uses,'./.github/workflows/node-cli-portable.yml');
  assert.equal(gate.jobs.packager.with.all_platforms_on_pull_request,true);
  assert.deepEqual(JSON.parse(gate.jobs.packager.with.targets).map(entry=>entry.platform).sort(),['linux-x64','macos-arm64','windows-x64']);
});

test('the N4 module rebuild runs weekly or by hand and compares both committed files', async () => {
  const flow = await workflow('n4-wasm-source');
  assert.deepEqual(Object.keys(flow.on).sort(), ['schedule', 'workflow_dispatch']);
  assert.equal(flow.on.schedule.length, 1);
  assert.match(flow.on.schedule[0].cron, /^\d+ \d+ \* \* \d$/, 'once a week');
  assert.deepEqual(flow.permissions, { contents: 'read' });
  assert.equal(flow.concurrency['cancel-in-progress'], false);
  assert.ok(!JSON.stringify(flow).includes('secrets.'));
  const steps = flow.jobs.rebuild.steps;
  assert.ok(steps.some(step => step.run === 'bash packages/n4/scripts/build.sh --check "$RUNNER_TEMP/n4-build"'));
  const script = await readFile(new URL('../packages/n4/scripts/build.sh', import.meta.url), 'utf8');
  for (const file of ['n4-bias.wasm', 'n4-bias.mjs']) assert.match(script, new RegExp(`for file in .*${file.replace('.', '\\.')}`));
  assert.match(script, /SOURCE_DATE_EPOCH="\$source_date_epoch"/, 'ANTsVersion.cxx compiles in __DATE__ and __TIME__');
});

test('a push to main never cancels the nightly full-catalog CI run', async () => {
  const ci = await workflow('ci');
  const group = (event, ref) => ci.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, {
    github: { workflow: 'ci', event_name: event, ref },
  }));
  assert.notEqual(group('schedule', 'refs/heads/main'), group('push', 'refs/heads/main'));
  assert.notEqual(group('pull_request', 'refs/pull/1/merge'), group('pull_request', 'refs/pull/2/merge'));
});

test('a push to main plans from the last green main run, so superseded merges are still tested', async () => {
  const ci = await workflow('ci');
  const job = ci.jobs['app-plan'];
  const step = job.steps.find((candidate) => candidate.id === 'plan');
  const evaluate = (value, github, inputs = {}) => value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, { github, inputs }));
  const push = { event_name: 'push', event: { before: 'previous' }, sha: 'head' };
  const pullRequest = { event_name: 'pull_request', event: { pull_request: { base: { sha: 'base' }, head: { sha: 'head' } } } };
  assert.equal(evaluate(step.env.BASE_SHA, push), 'last-success');
  assert.equal(evaluate(step.env.BASE_SHA, pullRequest), 'base');
  assert.equal(evaluate(step.env.BASE_SHA, { event_name: 'schedule', event: {} }), '');
  // A dispatch tests what its branch changed since it left main, unless its scope is all.
  for (const scope of ['affected', 'gpu', 'site']) assert.equal(evaluate(step.env.BASE_SHA, { event_name: 'workflow_dispatch', event: {} }, { scope }), 'merge-base', scope);
  assert.equal(evaluate(step.env.BASE_SHA, { event_name: 'workflow_dispatch', event: {} }, { scope: 'all' }), '');
  assert.match(step.run, /--base "\$BASE_SHA"/);
  assert.match(step.run, /--scope "\$SCOPE"/);
  assert.equal(step.env.SCOPE, '${{ inputs.scope }}');
  assert.equal(step.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.equal(job.permissions.actions, 'read');
  assert.equal(job.steps.find((candidate) => candidate.uses?.startsWith('actions/checkout'))?.with?.['fetch-depth'], 0);
});

test('no pull request trigger depends on contract tests or release-only signing scripts', async () => {
  const files=(await readdir(new URL('../.github/workflows/',import.meta.url))).filter(name=>name.endsWith('.yml'));
  for(const file of files) {
    const flow=await workflow(file.slice(0,-'.yml'.length));
    const paths=flow.on?.pull_request?.paths??[];
    for(const path of ['test/independent-workflows.test.mjs','exes/synthsr/scripts/ci_macos_release.sh','exes/synthsr/scripts/notarize_macos.sh']) {
      assert.ok(!paths.includes(path),`${file} starts on ${path}`);
    }
    if(flow.on?.pull_request&&flow.concurrency)assert.notEqual(flow.concurrency['cancel-in-progress'],false,`${file} cancels superseded pull request runs`);
  }
});


test('SynthSeg verifies native parity before its isolated signing job', async () => {
  const flow = await workflow('synthseg-native');
  assert.deepEqual(flow.permissions, { contents: 'read' });
  assert.equal(flow.jobs.release.if, "github.event_name == 'workflow_dispatch' && inputs.sign_release");
  assert.equal(flow.jobs.release.needs, 'verify');
  assert.ok(!JSON.stringify(flow.jobs.verify).includes('secrets.'));
  assert.equal(flow.jobs.verify.env.SYNTHSEG_REAL_DEVICES, 'cpu,metal');
  assert.equal(flow.jobs.release.env.SYNTHSEG_REAL_DEVICES, 'cpu,metal');
  const verifySteps = flow.jobs.verify.steps;
  assert.ok(verifySteps.some(step => /make -C exes\/synthseg fmt lint test(?:\n|$)/.test(step.run || '')));
  assert.ok(verifySteps.some(step => step.run === 'make -C exes/synthseg test-real'));
  assert.ok(verifySteps.some(step => step.run === 'make -C exes/synthseg macos-pkg-adhoc'));
  assert.ok(verifySteps.some(step => /rm -f exes\/synthseg\/validation\/report.json/.test(step.run || '')));
  const evidence = verifySteps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(evidence.if, 'always()');
  assert.match(evidence.with.path, /validation\/report.json/);
  const steps = flow.jobs.release.steps;
  const extract = steps.findIndex(step => step.name === 'Extract release uploader from workflow commit');
  const target = steps.findIndex(step => step.name === 'Check release target');
  const sign = steps.findIndex(step => step.name === 'Sign and notarize installer');
  const publish = steps.findIndex(step => step.name === 'Attach verified release assets');
  assert.ok(extract >= 0 && extract < target && target < sign && sign < publish);
  assert.match(steps[extract].run, /git archive "\$GITHUB_SHA" scripts \| tar -x -C "\$RUNNER_TEMP\/release-tools"/);
  assert.equal(steps[extract].env?.GH_TOKEN, undefined);
  assert.doesNotMatch(steps[extract].run, /git\b.*\bfetch\b|AUTHORIZATION/);
  assert.match(steps[target].run, /node "\$RUNNER_TEMP\/release-tools\/scripts\/release-upload\.mjs" --check-target/);
  assert.doesNotMatch(steps[target].run, /gh release view|isDraft|isPrerelease/);
  assert.match(steps[target].run, /GITHUB_SHA/);
  assert.match(steps[publish].run, /node "\$RUNNER_TEMP\/release-tools\/scripts\/release-upload\.mjs" --attach-sets/);
  assert.doesNotMatch(steps[publish].run, /--clobber/);
  // Normal tag dispatch and backfill dispatch for the same release share one concurrency group.
  const evalGroup = (eventName, releaseTag, ref) => flow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expr) => runInNewContext(expr, {
    github: { event_name: eventName, ref },
    inputs: releaseTag === undefined ? {} : { release_tag: releaseTag },
  }));
  assert.equal(
    evalGroup('workflow_dispatch', 'synthseg-v0.5.20261231', 'refs/heads/main'),
    'synthseg-native-workflow_dispatch-refs/tags/synthseg-v0.5.20261231',
  );
  assert.equal(
    evalGroup('workflow_dispatch', '', 'refs/tags/synthseg-v0.5.20261231'),
    'synthseg-native-workflow_dispatch-refs/tags/synthseg-v0.5.20261231',
  );
  assert.equal(
    evalGroup('pull_request', undefined, 'refs/pull/1/merge'),
    'synthseg-native-pull_request-refs/pull/1/merge',
  );
  // A backfill builds a published tag's own source with main's workflow, never another ref's.
  assert.equal(flow.on.workflow_dispatch.inputs.release_tag.type, 'string');
  for (const job of [flow.jobs.verify, flow.jobs.release]) {
    assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ inputs.release_tag }}');
  }
  assert.equal(steps[target].env.BACKFILL_TAG, '${{ inputs.release_tag }}');
  assert.match(steps[target].run, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(steps[target].run, /test "\$BACKFILL_TAG" = "\$tag"/);
  assert.match(steps[target].run, /test "\$\(git rev-parse "\$tag\^\{commit\}"\)" = "\$\(git rev-parse HEAD\)"/);
});


test('shared NIfTI changes select both native suites and the model-free cross-platform gate', async () => {
  for (const name of ['synthsr-native', 'synthseg-native', 'native-nifti']) {
    const flow = await workflow(name);
    for (const trigger of [flow.on.pull_request, flow.on.push].filter(Boolean)) {
      assert.ok(trigger.paths.includes('exes/nifti/**'), `${name} selects shared decoding changes`);
      assert.ok(trigger.paths.includes('test-utils/native-nifti/**'), `${name} selects caller characterization changes`);
    }
  }
  const flow = await workflow('native-nifti');
  assert.deepEqual(flow.permissions, { contents: 'read' });
  assert.deepEqual(flow.jobs.core.strategy.matrix.os, ['ubuntu-24.04', 'windows-latest', 'macos-latest']);
  const core = flow.jobs.core.steps.map(step => step.run || '').join('\n');
  for (const manifest of ['exes/nifti/Cargo.toml', 'test-utils/native-nifti/Cargo.toml']) {
    assert.ok(core.includes(`cargo test --locked --manifest-path ${manifest}`));
    assert.ok(core.includes(`cargo test --locked --release --manifest-path ${manifest}`));
    assert.ok(core.includes(`cargo fmt --manifest-path ${manifest} --check`));
  }
  assert.ok(!JSON.stringify(flow).includes('secrets.'));
  assert.doesNotMatch(core, /fetch_model|test-real/);
  const steps = flow.jobs.wasm.steps;
  const tests = steps.flatMap((step, index) => step.run === 'node --test packages/synthseg/test/nifti.test.js' ? [index] : []);
  const build = steps.findIndex(step => step.run === 'make -C packages/synthseg wasm');
  assert.equal(tests.length, 2);
  assert.ok(tests[0] < build && build < tests[1]);
  assert.ok(steps.some(step => step.with?.targets === 'wasm32-unknown-unknown'));
  assert.ok(steps.some(step => step.with?.['node-version'] === 24));
  assert.ok(steps.some(step => step.uses === './.github/actions/setup-wasm-opt'));
});

test('shared publication changes select both callers and independently test the dependency', async () => {
  for (const name of ['synthsr-native', 'synthseg-native', 'native-publish']) {
    const flow = await workflow(name);
    assert.ok(flow.on.pull_request, `${name} runs on pull requests`);
    for (const trigger of [flow.on.pull_request, flow.on.push].filter(Boolean)) {
      assert.ok(trigger.paths.includes('exes/native-publish/**'), `${name} selects shared publication changes`);
    }
  }
  const flow = await workflow('native-publish');
  assert.deepEqual(flow.permissions, { contents: 'read' });
  assert.deepEqual(flow.jobs.core.strategy.matrix.os, ['ubuntu-24.04', 'windows-latest', 'macos-latest']);
  const steps = flow.jobs.core.steps;
  const commands = steps.map(step => step.run || '').join('\n');
  const manifest = 'exes/native-publish/Cargo.toml';
  for (const command of [
    `cargo test --locked --manifest-path ${manifest}`,
    `cargo test --locked --release --manifest-path ${manifest}`,
    `cargo fmt --manifest-path ${manifest} --check`,
    `cargo clippy --locked --manifest-path ${manifest} --all-targets -- -D warnings`,
  ]) {
    assert.ok(commands.split('\n').includes(command), `isolated dependency gate runs ${command}`);
  }
  assert.ok(steps.some(step => step.with?.components === 'rustfmt, clippy'));
  assert.doesNotMatch(JSON.stringify(flow), /fetch_model|test-real|ort|setup-node|pnpm|secrets\./);
});

test('live browser release checks are opt-in and provision a production app separately', async () => {
  const shared = await workflow('node-cli-portable');
  assert.equal(shared.on.workflow_call.inputs.validation_app.default, '');
  for (const [name, packageDir] of await portableCallers()) {
    const caller = await workflow(name);
    const spec = JSON.parse(await readFile(new URL(`../${packageDir}/release.json`, import.meta.url), 'utf8'));
    assert.equal(caller.jobs.portable.with.validation_app, spec.validationApp);
  }
  for (const name of ['Configure browser reference cache', 'Install browser reference Chromium', 'Build production browser reference app', 'Provision browser reference comparison']) {
    const build = shared.jobs.portable.steps.find(step => step.name === name);
    const release = shared.jobs.release.steps.find(step => step.name === name);
    assert.equal(build.if, "inputs.validation_app != ''");
    assert.equal(release.if, "inputs.sign_release && inputs.validation_app != ''");
  }
});

test('CPU Node driver parity skips optional CUDA installation', async () => {
  const flow = await workflow('node-drivers');
  assert.equal(flow.env.ONNXRUNTIME_NODE_INSTALL, 'skip');
  assert.ok(flow.jobs.node.steps.some(step => step.run === 'pnpm install --frozen-lockfile'));
});

// onnxruntime-node's postinstall downloads CUDA libraries into a directory named by the millisecond,
// so the postinstalls of two pinned versions can share it and one deletes it under the other.
test('every workflow that runs install scripts skips the optional CUDA download', async () => {
  const files = (await readdir(new URL('../.github/workflows/', import.meta.url))).filter((name) => name.endsWith('.yml')).sort();
  const gaps = [];
  for (const file of files) {
    const flow = await workflow(file.slice(0, -'.yml'.length));
    for (const [id, job] of Object.entries(flow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        const installs = String(step.run ?? '').split('\n')
          .filter((line) => /\bpnpm install\b/.test(line) && !/--ignore-scripts|--lockfile-only/.test(line));
        if (installs.length === 0) continue;
        const flag = step.env?.ONNXRUNTIME_NODE_INSTALL ?? job.env?.ONNXRUNTIME_NODE_INSTALL ?? flow.env?.ONNXRUNTIME_NODE_INSTALL;
        if (flag !== 'skip') gaps.push(`${file} ${id}: ${installs[0].trim()}`);
      }
    }
  }
  assert.deepEqual(gaps, []);
});

test('Brain2Print browser CPU parity skips optional CUDA installation', async () => {
  const flow = await workflow('brain2print-native');
  const job = flow.jobs['browser-reference'];
  const install = job.steps.find(step => step.run === 'pnpm install --frozen-lockfile');
  assert.equal(install.env.ONNXRUNTIME_NODE_INSTALL, 'skip');
  assert.ok(job.steps.some(step => step.run === 'node packages/brain2print/validation/browser-reference.mjs --check'));
});

const OWN_PATHS_ONLY = ['neuroflow.yml', 'sdc-registration-gate.yml'];
test('a native or CLI workflow runs when a file its command line imports changes', async () => {
  const files = (await readdir(new URL('../.github/workflows/', import.meta.url))).filter((name) => name.endsWith('.yml')).sort();
  const gaps = [];
  for (const file of files) {
    const flow = await workflow(file.slice(0, -'.yml'.length));
    for (const event of ['pull_request', 'push']) {
      // A pull request reaches a workflow through its own paths or, by native.yml, its shared_paths.
      const filters = event === 'pull_request' ? pullRequestFilters(flow) : flow.on?.[event]?.paths;
      if (!Array.isArray(filters)) continue;
      // These start for a pull request only on their own paths; the SDC gate's pushes hold the rule.
      if (event === 'pull_request' && OWN_PATHS_ONLY.includes(file)) continue;
      const patterns = filters.filter((filter) => !filter.startsWith('!')).map(pathGlob);
      // A gated workflow's pushes leave its shared paths to native.yml's nightly sweep.
      if (event === 'push' && swept(flow)) patterns.push(...sharedPaths(flow).map(pathGlob));
      // A workflow owns the packages it filters on whole.
      const owned = filters.map((filter) => filter.match(/^((?:packages|exes)\/[^/*]+)\/\*\*$/)?.[1]).filter(Boolean);
      for (const directory of owned) {
        if (!await access(new URL(`../${directory}/package.json`, import.meta.url)).then(() => true, () => false)) continue;
        for (const path of commandLineClosure(repoRoot, directory)) {
          if (!patterns.some((pattern) => pattern.test(path))) gaps.push(`${file} ${event}: ${directory} imports ${path}`);
        }
      }
    }
  }
  assert.deepEqual(gaps, []);
});

test('the command-line closure follows workspace exports and relative imports', () => {
  // brain2print reaches node-drivers through its exports and components through relative imports.
  const brain2print = commandLineClosure(repoRoot, 'packages/brain2print');
  for (const path of ['packages/node-drivers/src/mindgrab.js', 'packages/components/src/file-io/mesh.js']) assert.ok(brain2print.includes(path), path);
  assert.ok(brain2print.every((path) => !path.startsWith('packages/brain2print/')));
  const lcmodel = commandLineClosure(repoRoot, 'packages/lcmodel');
  assert.ok(lcmodel.includes('packages/node-drivers/src/dcm2niix.js'));
  // A worker loaded through new URL(..., import.meta.url).
  assert.ok(lcmodel.includes('packages/node-drivers/src/mindgrab-worker.js'));
  // An asset named without ./ is relative to the module too.
  assert.ok(commandLineClosure(repoRoot, 'packages/deface').includes('packages/runtime-support/src/niimath/niimath.wasm'));
});

// GitHub rejects a workflow with more than 25 workflow_dispatch inputs. A rejected file fails
// every push without jobs, even pushes its branch filter leaves out (samsrf-native, #730).
test('no workflow declares more than 25 workflow_dispatch inputs', async () => {
  const files = await readdir(new URL('../.github/workflows/', import.meta.url));
  for (const file of files.filter((name) => /\.ya?ml$/.test(name))) {
    const flow = YAML.parse(await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
    const inputs = Object.keys(flow.on?.workflow_dispatch?.inputs ?? {});
    assert.ok(inputs.length <= 25, `${file} declares ${inputs.length} workflow_dispatch inputs; GitHub accepts at most 25`);
  }
});

test('portable native workflows keep generated app paths, app_only gates and runtime isolation in sync', async () => {
  execFileSync(process.execPath, ['scripts/sync-native-app-paths.mjs', '--check'], { cwd: repoRoot, stdio: 'pipe' });
  const shared = await workflow('node-cli-portable');
  assert.equal(shared.on.workflow_call.inputs.allowed_app_paths.default, '');
  const isolate = shared.jobs.portable.steps.find((step) => step.name === 'Isolate declared app inputs');
  assert.ok(isolate, 'node-cli-portable isolates apps/ against allowed_app_paths');
  assert.equal(isolate.if, "inputs.validation_app == '' && inputs.allowed_app_paths != ''");
  assert.match(isolate.run, /scripts\/isolate-portable-apps\.mjs/);
  // Portable-only UI edits no longer trigger workflows whose packages read only static app files.
  const denoise = await workflow('denoise-native');
  assert.ok(!denoise.on.pull_request.paths.includes('apps/denoise/**'));
  assert.ok(denoise.on.pull_request.paths.includes('apps/denoise/package.json'));

  // If a managed package later introduces a computed apps/ path, sync rolls back stale
  // allowlists, app_only gates and narrowed triggers so --check catches drift instead of passing.
  const denoiseRaw = await readFile(new URL('../.github/workflows/denoise-native.yml', import.meta.url), 'utf8');
  const rolledBackDenoise = syncNativeAppPathsInSource('denoise-native.yml', denoiseRaw, { app: 'denoise', computed: true, paths: [] });
  assert.notEqual(rolledBackDenoise, denoiseRaw, 'computed rollback changes narrowed portable-only workflow');
  const parsedDenoise = YAML.parse(rolledBackDenoise);
  assert.ok(parsedDenoise.on.pull_request.paths.includes('apps/denoise/**'));
  assert.ok(parsedDenoise.on.push.paths.includes('apps/denoise/**'));
  assert.equal(parsedDenoise.jobs.portable.with.allowed_app_paths, undefined);

  // Rollback on a portable-only workflow with cross-app fixtures preserves the cross-app trigger.
  const vesselcharterRaw = await readFile(new URL('../.github/workflows/vesselcharter-native.yml', import.meta.url), 'utf8');
  const rolledBackVessel = syncNativeAppPathsInSource('vesselcharter-native.yml', vesselcharterRaw, { app: 'vesselcharter', computed: true, paths: [] });
  const parsedVessel = YAML.parse(rolledBackVessel);
  const crossFixture = 'apps/vesselboost/test/fixtures/upstream-reference/lausanne-tof-crop-192x192x64_vesselboost-manual_0429.nii.gz';
  assert.ok(parsedVessel.on.pull_request.paths.includes('apps/vesselcharter/**'));
  assert.ok(parsedVessel.on.pull_request.paths.includes(crossFixture));
  assert.ok(parsedVessel.on.push.paths.includes('apps/vesselcharter/**'));
  assert.ok(parsedVessel.on.push.paths.includes(crossFixture));
  assert.equal(parsedVessel.jobs.portable.with.allowed_app_paths, undefined);

  // Forward sync also preserves manually declared cross-app triggers not in the generated list.
  const forwardWithManualCross = syncNativeAppPathsInSource('vesselcharter-native.yml', vesselcharterRaw, {
    app: 'vesselcharter',
    computed: false,
    paths: ['apps/vesselcharter/package.json'],
  });
  const parsedForward = YAML.parse(forwardWithManualCross);
  assert.ok(parsedForward.on.pull_request.paths.includes('apps/vesselcharter/package.json'));
  assert.ok(parsedForward.on.pull_request.paths.includes(crossFixture));
  assert.ok(parsedForward.on.push.paths.includes(crossFixture));

  const hmcRaw = await readFile(new URL('../.github/workflows/hmc-native.yml', import.meta.url), 'utf8');
  const rolledBackHmc = syncNativeAppPathsInSource('hmc-native.yml', hmcRaw, { app: 'hmc', computed: true, paths: [] });
  assert.notEqual(rolledBackHmc, hmcRaw, 'computed rollback changes mixed workflow');
  const parsedHmc = YAML.parse(rolledBackHmc);
  assert.equal(parsedHmc.jobs.gate.with.portable_app_paths, undefined);
  assert.equal(parsedHmc.jobs.portable.with.allowed_app_paths, undefined);
  assert.ok(!String(parsedHmc.jobs.portable.if ?? '').includes('app_only'));

  // Unmanaged computed workflows without stale isolation keys stay untouched.
  const dicompareRaw = await readFile(new URL('../.github/workflows/dicompare-native.yml', import.meta.url), 'utf8');
  assert.equal(syncNativeAppPathsInSource('dicompare-native.yml', dicompareRaw, { app: 'dicompare', computed: true, paths: [] }), dicompareRaw);
});

test('every workflow job running release-upload.mjs --attach-sets uses a ref-independent native-release- concurrency group', async () => {
  const files = (await readdir(new URL('../.github/workflows/', import.meta.url))).filter((name) => /\.ya?ml$/.test(name)).sort();
  const attachJobs = [];
  for (const file of files) {
    const flow = YAML.parse(await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
    for (const [jobId, job] of Object.entries(flow?.jobs ?? {})) {
      const runsAttach = (job?.steps ?? []).some((step) => /release-upload\.mjs["']?\s+--attach-sets\b/.test(step?.run ?? ''));
      if (!runsAttach) continue;
      attachJobs.push({ file, jobId, job });
      assert.ok(job.concurrency && typeof job.concurrency === 'object', `${file} job ${jobId} must declare job concurrency`);
      assert.ok(
        typeof job.concurrency.group === 'string' && job.concurrency.group.startsWith('native-release-'),
        `${file} job ${jobId}: concurrency.group must start with native-release-, got ${JSON.stringify(job.concurrency.group)}`,
      );
      assert.equal(job.concurrency.queue, 'max', `${file} job ${jobId}: concurrency.queue must be max`);
      assert.equal(job.concurrency['cancel-in-progress'], false, `${file} job ${jobId}: cancel-in-progress must be false`);
      assert.equal(job.concurrency.group.includes('github.ref'), false, `${file} job ${jobId}: group must not depend on github.ref`);
    }
  }
  assert.ok(attachJobs.length >= 6, `expected at least 6 attach-sets jobs, found ${attachJobs.length}`);
  const synthsegJob = attachJobs.find(({ file }) => file === 'synthseg-native.yml');
  const portableJob = attachJobs.find(({ file }) => file === 'node-cli-portable.yml');
  assert.ok(synthsegJob && portableJob);
  assert.equal(
    synthsegJob.job.concurrency.group,
    portableJob.job.concurrency.group.replace('${{ inputs.package }}', 'packages/synthseg'),
    'synthseg-native and synthseg-portable must share one native-release concurrency group',
  );
});
