import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import YAML from 'yaml';
import { createAppPlan } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';

async function* specFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && !['node_modules', 'dist'].includes(entry.name)) yield* specFiles(join(dir, entry.name));
    else if (/\.spec\.[cm]?[jt]s$/.test(entry.name)) yield join(dir, entry.name);
  }
}

test('every app uses a shared Playwright config builder with e2eTier, PW_EXECUTABLE_PATH and a unique preview port', async () => {
  const builders = new Map();
  for (const name of ['playwright-vite-preview.mjs', 'playwright-static-app.mjs']) {
    const source = await readFile(join(repoRoot, 'test-utils', name), 'utf8');
    assert.match(source, /e2e-tier\.mjs/, `${name} imports e2eTier`);
    assert.match(source, /\.\.\.e2eTier/, `${name} spreads e2eTier into its config`);
    assert.match(source, /PW_EXECUTABLE_PATH/, `${name} forwards PW_EXECUTABLE_PATH`);
    builders.set(name, source);
  }
  const ports = new Map();
  const apps = (await readdir(join(repoRoot, 'apps'))).sort();
  for (const app of apps) {
    const configs = (await readdir(join(repoRoot, 'apps', app))).filter((name) => /^playwright\.config\./.test(name));
    assert.equal(configs.length, 1, `${app} has one Playwright config`);
    const configPath = join(repoRoot, 'apps', app, configs[0]);
    const config = await readFile(configPath, 'utf8');
    const builder = config.match(/test-utils\/(playwright-(?:static-app|vite-preview)\.mjs)/)?.[1];
    assert.ok(builder && builders.has(builder), `${app} must use playwright-vite-preview.mjs or playwright-static-app.mjs`);
    assert.doesNotMatch(config, /\bretries\s*:/, `${app} delegates retries to e2eTier`);
    const loaded = (await import(pathToFileURL(configPath).href)).default;
    const primaryServer = Array.isArray(loaded.webServer) ? loaded.webServer[0] : loaded.webServer;
    const port = Number(new URL(primaryServer.url).port);
    assert.ok(Number.isInteger(port) && port > 0, `${app} declares a numeric preview port`);
    assert.equal(ports.has(port), false, `${app} collides with ${ports.get(port)} on preview port ${port}`);
    ports.set(port, app);
  }
});

test('ci skips @slow repeats on pull requests and pushes and logs every test duration', async () => {
  const ci = YAML.parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  assert.equal(ci.env.NEURODESK_E2E_SKIP_SLOW, "${{ (github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && '1' || '' }}");
  assert.equal(ci.env.PW_TEST_REPORTER, '${{ github.workspace }}/test-utils/test-durations-reporter.mjs');
  const release = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.doesNotMatch(release, /NEURODESK_E2E_SKIP_SLOW/, 'releases run every test');
});

test('the CI environment selects the slow-test filter, retries and the Playwright shard', async () => {
  const { execFileSync } = await import('node:child_process');
  const tier = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', "const { e2eTier } = await import('./test-utils/e2e-tier.mjs'); console.log(JSON.stringify({ ...e2eTier, grepInvert: e2eTier.grepInvert?.source }))"], { cwd: repoRoot, env: { ...process.env, CI: '', NEURODESK_E2E_RETRIES: '', NEURODESK_E2E_SKIP_SLOW: '', NEURODESK_E2E_SKIP_HEAVY: '', NEURODESK_E2E_SKIP_GPU_OWNED: '', NEURODESK_E2E_SKIP_CPU_OWNED: '', NEURODESK_E2E_SHARD: '', NEURODESK_E2E_SHARD_MATCH: '', NEURODESK_E2E_SHARD_IGNORE: '', ...env }, encoding: 'utf8' }));
  assert.deepEqual(tier({}), {});
  assert.deepEqual(tier({ CI: 'true' }), { retries: 1 });
  assert.deepEqual(tier({ CI: 'true', NEURODESK_E2E_RETRIES: '0' }), {});
  assert.deepEqual(tier({ NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SHARD: '2/3' }), { grepInvert: '@slow', shard: { current: 2, total: 3 } });
  assert.deepEqual(tier({ NEURODESK_E2E_SKIP_HEAVY: '1' }), { grepInvert: '@heavy' });
  assert.deepEqual(tier({ NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SKIP_HEAVY: '1' }), { grepInvert: '@slow|@heavy' });
  assert.deepEqual(tier({ NEURODESK_E2E_SKIP_GPU_OWNED: '1' }), { grepInvert: '@gpu-owned' });
  assert.deepEqual(tier({ NEURODESK_E2E_SKIP_CPU_OWNED: '1' }), { grepInvert: '@cpu-owned' });
  assert.deepEqual(tier({ NEURODESK_E2E_SHARD: '1/2', NEURODESK_E2E_SHARD_MATCH: 'e2e/reference.spec.js' }), { testMatch: ['e2e/reference.spec.js'] });
  assert.deepEqual(tier({ NEURODESK_E2E_SHARD: '2/2', NEURODESK_E2E_SHARD_IGNORE: 'e2e/reference.spec.js' }), { testIgnore: ['e2e/reference.spec.js'] });
});

test('browser-e2e passes each job its shard and skips the examples smoke rebuild', async () => {
  const ci = YAML.parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  const step = ci.jobs['browser-e2e'].steps.find((entry) => entry.run === 'pnpm --filter ${{ matrix.app }} test:e2e');
  assert.equal(step.env.NEURODESK_E2E_SHARD, '${{ matrix.shard }}');
  assert.equal(step.env.NEURODESK_E2E_SHARD_MATCH, '${{ matrix.shard_match }}');
  assert.equal(step.env.NEURODESK_E2E_SHARD_IGNORE, '${{ matrix.shard_ignore }}');
  assert.equal(step.env.NEURODESK_E2E_PREBUILT, '1');
  const smoke = await readFile(join(repoRoot, 'test/examples.smoke.mjs'), 'utf8');
  assert.match(smoke, /NEURODESK_E2E_PREBUILT !== '1'/);
});

test('the pull request tier collects Calmar structural candidate inference', () => {
  const collected = execFileSync(process.execPath, [
    join(repoRoot, 'node_modules/@playwright/test/cli.js'),
    'test', '--list', '--reporter=json',
  ], {
    cwd: join(repoRoot, 'apps/calmar'),
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: process.env.TMPDIR || tmpdir(),
      NEURODESK_E2E_SKIP_SLOW: '1',
      PW_TEST_REPORTER: '',
    },
  });
  assert.match(collected, /"title":\s*"real structural example produces an unconfirmed native lesion candidate"/);
});

test('the pull request tier collects no-CSF SynthStrip inference', () => {
  const collected = execFileSync(process.execPath, [
    join(repoRoot, 'node_modules/@playwright/test/cli.js'),
    'test', '--list', '--reporter=json',
  ], {
    cwd: join(repoRoot, 'apps/brain-extraction'),
    encoding: 'utf8',
    env: {
      ...process.env,
      NEURODESK_E2E_SKIP_SLOW: '1',
      PW_TEST_REPORTER: '',
    },
  });
  assert.match(collected, /"title":\s*"synthstrip-nocsf on the T1 example matches the recorded browser reference"/);
});

for (const app of ['brain2print', 'white-matter-lesions', 'lcmodel', 'synthseg']) {
  test(`the pull request tier's @slow filter retains every completed scientific path in ${app}`, () => {
    const collect = (tier) => JSON.parse(execFileSync(process.execPath, [
      join(repoRoot, 'node_modules/@playwright/test/cli.js'),
      'test', '--list', '--reporter=json',
    ], {
      cwd: join(repoRoot, 'apps', app),
      encoding: 'utf8',
      env: {
        ...process.env,
        TMPDIR: process.env.TMPDIR || tmpdir(),
        NEURODESK_E2E_SKIP_SLOW: tier,
        PW_TEST_REPORTER: '',
      },
    }));
    const full = collect('');
    const pullRequest = collect('1');
    assert.deepEqual(full.errors, []);
    assert.deepEqual(pullRequest.errors, []);
    assert.deepEqual(pullRequest.suites, full.suites);
  });
}

test('an app reached only through shared code leaves its @heavy tests to the nightly run', async () => {
  const ci = YAML.parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  const flag = "${{ !matrix.heavy_tests && (github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && '1' || '' }}";
  const step = (job) => ci.jobs[job].steps.find((entry) => entry.run === 'pnpm --filter ${{ matrix.app }} test:e2e');
  assert.equal(step('browser-e2e').env.NEURODESK_E2E_SKIP_HEAVY, flag);
  // @heavy is measured in the CPU job; on Metal the same tests can take seconds.
  assert.equal(step('browser-e2e-gpu').env.NEURODESK_E2E_SKIP_HEAVY, undefined);
  const release = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.doesNotMatch(release, /NEURODESK_E2E_SKIP_HEAVY/, 'releases run every test');
});

// With both filters on, white-matter-lesions still completes its automation run on one fold.
test('the shared-change tier keeps a completed white-matter-lesions run', () => {
  const listed = execFileSync(process.execPath, [join(repoRoot, 'node_modules/@playwright/test/cli.js'), 'test', '--list'], {
    cwd: join(repoRoot, 'apps', 'white-matter-lesions'),
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: process.env.TMPDIR || tmpdir(), NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SKIP_HEAVY: '1', PW_TEST_REPORTER: '' },
  });
  assert.match(listed, /automation segments the MS example with 1 fold\(s\) on the input grid/);
  assert.doesNotMatch(listed, /with 5 fold\(s\)/);
});

function collectTestIds(app, extraEnv = {}) {
  const raw = JSON.parse(execFileSync(process.execPath, [
    join(repoRoot, 'node_modules/@playwright/test/cli.js'),
    'test', '--list', '--reporter=json',
  ], {
    cwd: join(repoRoot, 'apps', app),
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: process.env.TMPDIR || tmpdir(),
      PW_TEST_REPORTER: '',
      NEURODESK_E2E_SKIP_SLOW: '',
      NEURODESK_E2E_SKIP_HEAVY: '',
      NEURODESK_E2E_SKIP_GPU_OWNED: '',
      NEURODESK_E2E_SKIP_CPU_OWNED: '',
      NEURODESK_E2E_SHARD: '',
      NEURODESK_E2E_SHARD_MATCH: '',
      NEURODESK_E2E_SHARD_IGNORE: '',
      ...extraEnv,
    },
  }));
  assert.deepEqual(raw.errors, [], `${app} Playwright --list errors`);
  const ids = [];
  const visit = (suite, prefix = '') => {
    const next = suite.title ? `${prefix}${suite.title} > ` : prefix;
    for (const spec of suite.specs ?? []) {
      ids.push(`${spec.file}::${next}${spec.title}`);
    }
    for (const child of suite.suites ?? []) visit(child, next);
  };
  for (const suite of raw.suites ?? []) visit(suite);
  return ids.sort();
}

test('heavy tests in hardware-GPU apps have one PR lane owner and CPU+GPU lanes cover the full suite', async () => {
  const ci = YAML.parse(await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  assert.deepEqual(ci.on.schedule, [{ cron: '23 3 * * 1-6' }, { cron: '23 3 * * 0' }]);
  const step = (job) => ci.jobs[job].steps.find((entry) => entry.run === 'pnpm --filter ${{ matrix.app }} test:e2e');
  assert.equal(
    step('browser-e2e').env.NEURODESK_E2E_SKIP_GPU_OWNED,
    "${{ matrix.hardware_gpu && (github.event.schedule == '23 3 * * 1-6' || (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'pull_request' && needs.app-plan.outputs.all_apps != 'true')) && '1' || '' }}",
  );
  assert.equal(
    step('browser-e2e-gpu').env.NEURODESK_E2E_SKIP_CPU_OWNED,
    "${{ matrix.heavy_tests && (github.event.schedule == '23 3 * * 1-6' || github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && '1' || '' }}",
  );
  assert.match(ci.jobs['browser-e2e-gpu'].if, /needs\.app-plan\.outputs\.all_apps != 'true'/, 'CPU @gpu-owned skip mirrors GPU deferral on whole-catalogue PRs');
  const release = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.doesNotMatch(release, /NEURODESK_E2E_SKIP_(?:GPU|CPU)_OWNED/, 'releases run every test');

  const registry = await loadAppsRegistry();
  const ownedGpuApps = [];
  const TAG_CALL = /\btest(?:\.(?:only|skip|fixme))?\(\s*(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)\s*,\s*\{[^}]*\btag:\s*(\[[^\]]*\]|[^,}]+)/g;
  for (const app of registry.apps.filter((entry) => entry.ci.hardware_gpu)) {
    let hasHeavy = false;
    for await (const file of specFiles(join(repoRoot, 'apps', app.id))) {
      const source = await readFile(file, 'utf8');
      for (const match of source.matchAll(TAG_CALL)) {
        const tagExpr = match[1];
        if (!tagExpr.includes('@heavy')) continue;
        hasHeavy = true;
        const hasGpu = tagExpr.includes('@gpu-owned');
        const hasCpu = tagExpr.includes('@cpu-owned');
        assert.equal(hasGpu !== hasCpu, true, `${app.id} (${file}): @heavy test in a hardware-GPU app must carry exactly one of @gpu-owned or @cpu-owned`);
        assert.equal(tagExpr.includes('@slow'), false, `${app.id} (${file}): @heavy owned test must not also carry @slow`);
      }
    }
    if (hasHeavy) ownedGpuApps.push(app.id);
  }
  assert.deepEqual(ownedGpuApps.sort(), ['histo2mri', 'sdc', 'synthseg']);

  for (const app of ownedGpuApps) {
    const full = collectTestIds(app, { NEURODESK_E2E_SKIP_SLOW: '1' });
    const cpuPr = collectTestIds(app, { NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SKIP_GPU_OWNED: '1' });
    const gpuPr = collectTestIds(app, { NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SKIP_CPU_OWNED: '1' });
    const union = [...new Set([...cpuPr, ...gpuPr])].sort();
    assert.deepEqual(union, full, `${app}: CPU-PR union GPU-PR must equal the full PR suite`);
  }
});

test('file-group e2e_shards partition every spec cleanly and collapse safely when @heavy is skipped', async () => {
  const registry = await loadAppsRegistry();
  const grouped = registry.apps.filter((app) => Array.isArray(app.ci.e2e_shards));
  assert.ok(grouped.length >= 2, 'bison and noddi use file-group sharding');
  for (const app of grouped) {
    const configs = (await readdir(join(repoRoot, 'apps', app.id))).filter((name) => /^playwright\.config\./.test(name));
    assert.equal(configs.length, 1, `${app.id} has one Playwright config`);
    const configSource = await readFile(join(repoRoot, 'apps', app.id, configs[0]), 'utf8');
    const builder = configSource.match(/test-utils\/(playwright-(?:static-app|vite-preview)\.mjs)/)?.[1];
    const effectiveSource = builder ? await readFile(join(repoRoot, 'test-utils', builder), 'utf8') : configSource;
    assert.match(effectiveSource, /\.\.\.e2eTier/, `${app.id} spreads e2eTier into its Playwright config`);
    assert.doesNotMatch(configSource, /\btest(?:Match|Ignore)\s*:/, `${app.id} does not override e2eTier testMatch/testIgnore`);

    const named = app.ci.e2e_shards.flatMap((group) => (group.length === 1 && group[0] === '*' ? [] : group));
    // Verify exact non-empty disjoint partition under both full and PR-direct-edit (@slow skipped) tiers.
    for (const [tierLabel, tierEnv] of [
      ['full', {}],
      ['PR direct edit', { NEURODESK_E2E_SKIP_SLOW: '1' }],
    ]) {
      const full = collectTestIds(app.id, tierEnv);
      const seen = new Set();
      for (const group of app.ci.e2e_shards) {
        const isRest = group.length === 1 && group[0] === '*';
        const shardIds = collectTestIds(
          app.id,
          {
            ...tierEnv,
            ...(isRest
              ? { NEURODESK_E2E_SHARD_IGNORE: named.join(',') }
              : { NEURODESK_E2E_SHARD_MATCH: group.join(',') }),
          },
        );
        assert.ok(shardIds.length > 0, `${app.id} (${tierLabel}): shard ${JSON.stringify(group)} collected 0 tests`);
        for (const id of shardIds) {
          assert.equal(seen.has(id), false, `${app.id} (${tierLabel}): duplicate test across shards: ${id}`);
          seen.add(id);
        }
      }
      assert.deepEqual([...seen].sort(), full, `${app.id} (${tierLabel}): union of file-group shards must equal the tier suite`);
    }

    // Shared-code runs set heavy_tests: false and collapse file-group shards into one unsharded job
    // so @heavy-only shards never exit with "No tests found".
    const directPlan = createAppPlan(registry, [`apps/${app.id}/src/main.js`]);
    const directEntries = directPlan.browserApps.include.filter((entry) => entry.app === app.id);
    assert.equal(directEntries.length, app.ci.e2e_shards.length, `${app.id}: direct edit emits ${app.ci.e2e_shards.length} file-group shards`);
    assert.ok(directEntries.every((entry) => entry.heavy_tests === true));

    const sharedPlan = createAppPlan(registry, ['packages/components/src/index.js']);
    const sharedEntries = sharedPlan.browserApps.include.filter((entry) => entry.app === app.id);
    assert.equal(sharedEntries.length, 1, `${app.id}: shared-code edit collapses file-group shards to 1 unsharded job`);
    assert.equal(sharedEntries[0].shard, '');
    assert.equal(sharedEntries[0].shard_match, undefined);
    assert.equal(sharedEntries[0].shard_ignore, undefined);
    assert.equal(sharedEntries[0].heavy_tests, false);

    const sharedIds = collectTestIds(app.id, { NEURODESK_E2E_SKIP_SLOW: '1', NEURODESK_E2E_SKIP_HEAVY: '1' });
    assert.ok(sharedIds.length > 0, `${app.id}: unsharded shared-code run collects > 0 non-heavy tests`);
  }
});
