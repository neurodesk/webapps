import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { glob, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import test from 'node:test';
import { parse, parseDocument } from 'yaml';
import { createAppPlan } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { loadConservativeWorkspaceGraph } from '../scripts/lib/workspace-graph.mjs';

const configPath = '.github/renovate.json';
const workflowPath = '.github/workflows/renovate.yml';
const read = (path) => readFile(join(repoRoot, path), 'utf8');
const config = JSON.parse(await read(configPath));
const workflowText = await read(workflowPath);
const workflowDocument = parseDocument(workflowText);
const workflow = workflowDocument.toJS();
const rules = config.packageRules;

function matchFilePatterns(candidate, patterns) {
  const positive = patterns.filter((pattern) => !pattern.startsWith('!'));
  const negative = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  if (positive.length > 0 && !positive.some((pattern) => matchesGlob(candidate, pattern))) return false;
  if (negative.some((pattern) => matchesGlob(candidate, pattern))) return false;
  return true;
}

function ruleMatches(rule, {
  manager, depType, name, updateType, currentVersion = '1.2.3',
  fileName = 'apps/example/package.json',
  lockFiles = manager === 'npm' ? ['pnpm-lock.yaml'] : [],
}) {
  if (rule.matchManagers && !rule.matchManagers.includes(manager)) return false;
  if (rule.matchFileNames) {
    // Renovate's FileNamesMatcher matches if either packageFile or any lockFile satisfies matchFileNames.
    const candidates = [fileName, ...lockFiles];
    if (!candidates.some((candidate) => matchFilePatterns(candidate, rule.matchFileNames))) return false;
  }
  if (rule.matchDepTypes && !rule.matchDepTypes.includes(depType)) return false;
  if (rule.matchUpdateTypes && !rule.matchUpdateTypes.includes(updateType)) return false;
  if (rule.matchPackageNames && !rule.matchPackageNames.some((pattern) => matchesGlob(name, pattern))) return false;
  if (rule.matchDepNames && !rule.matchDepNames.some((pattern) => matchesGlob(name, pattern))) return false;
  if (rule.matchCategories) return false;
  if (rule.matchCurrentVersion) {
    const match = /^\/(.+)\/$/.exec(rule.matchCurrentVersion);
    if (match && !new RegExp(match[1]).test(currentVersion)) return false;
  }
  return true;
}

function effectiveRuleFields(spec) {
  const merged = { dependencyDashboardApproval: false, enabled: true, groupName: undefined, addLabels: [], prBodyNotes: [] };
  for (const rule of rules) {
    if (!ruleMatches(rule, spec)) continue;
    if (rule.dependencyDashboardApproval !== undefined) merged.dependencyDashboardApproval = rule.dependencyDashboardApproval;
    if (rule.enabled !== undefined) merged.enabled = rule.enabled;
    if (rule.groupName !== undefined) merged.groupName = rule.groupName;
    if (Array.isArray(rule.addLabels)) merged.addLabels.push(...rule.addLabels);
    if (Array.isArray(rule.prBodyNotes)) merged.prBodyNotes.push(...rule.prBodyNotes);
  }
  return merged;
}

test('Renovate opens limited numbers of drafts within the update window', () => {
  assert.equal(config.draftPR, true);
  for (const [key, limit] of Object.entries({ prConcurrentLimit: 5, branchConcurrentLimit: 5, prHourlyLimit: 3 })) {
    assert.ok(Number.isInteger(config[key]) && config[key] > 0 && config[key] <= limit, key);
  }
  assert.equal(config.rebaseWhen, 'conflicted');
  assert.equal(config.updateNotScheduled, false);
  assert.deepEqual(config.schedule, ['* 6-11 * * 4']);
  assert.ok(Number(/^(\d+) days$/.exec(config.minimumReleaseAge)?.[1]) >= 3);
  assert.ok(
    Number.isInteger(config.toolSettings?.nodeMaxMemory)
    && config.toolSettings.nodeMaxMemory >= 1536
    && config.toolSettings.nodeMaxMemory <= 2560,
    'toolSettings.nodeMaxMemory stays within the Mend-hosted 1.5–2.5 GiB range so pnpm lockfile updates do not OOM',
  );
  function checkOverrides(value) {
    if (!value || typeof value !== 'object') return;
    assert.notEqual(value.automerge, true);
    assert.notEqual(value.draftPR, false);
    for (const key of ['labels', 'addLabels']) assert.ok(!value[key]?.includes('full-ci'));
    Object.values(value).forEach(checkOverrides);
  }
  checkOverrides(config);
});

const securityOnly = rules.find((rule) => rule.enabled === false && rule.matchFileNames);

function assertSecurityUpdatesOnly(fileName, manager) {
  assert.ok(!config.ignorePaths.some((pattern) => matchesGlob(fileName, pattern)), `${fileName} must be extracted`);
  for (const updateType of ['patch', 'minor', 'major', 'digest']) {
    const result = effectiveRuleFields({ manager, depType: 'dependencies', name: 'example', updateType, fileName, lockFiles: [] });
    assert.equal(result.enabled, false, `${fileName} routine ${updateType}`);
  }
}

test('every upstream-synced app takes security updates only', async () => {
  for await (const path of glob('apps/*/upstream.json', { cwd: repoRoot })) {
    const app = path.replaceAll('\\', '/').replace('/upstream.json', '');
    assert.ok(securityOnly.matchFileNames.includes(`${app}/**`), app);
    assertSecurityUpdatesOnly(`${app}/package.json`, 'npm');
  }
});

test('pinned conversion, reference and export requirements take security updates only', () => {
  for (const path of [
    'apps/musclemap/scripts/requirements-conversion.txt',
    'apps/musclemap/scripts/requirements-reference.txt',
    'apps/synthsr/scripts/requirements-convert.txt',
    'apps/zarro/scripts/nextbrain/requirements.txt',
    'packages/topofit/requirements-export.txt',
  ]) {
    assert.ok(securityOnly.matchFileNames.includes(path), path);
    assertSecurityUpdatesOnly(path, 'pip_requirements');
  }
});

test('Renovate excludes compiled workflows, validation and vendor trees', () => {
  for (const path of [
    '.github/workflows/*.lock.yml',
    '.github/aw/**',
    '**/validation/**',
    '**/vendor/**',
  ]) {
    assert.ok(config.ignorePaths.includes(path), path);
  }
});

test('GitHub Actions majors retain dashboard approval and scientific runtimes carry notes on majors too', () => {
  for (const dep of ['actions/checkout', 'actions/cache', 'renovatebot/github-action']) {
    const result = effectiveRuleFields({ manager: 'github-actions', depType: 'action', name: dep, updateType: 'major' });
    assert.equal(result.dependencyDashboardApproval, true, dep);
  }
  for (const dep of ['@niivue/niivue', '@niivue/nv-mcp', '@brainchop/core', 'onnxruntime-web', '@itk-wasm/dam']) {
    for (const updateType of ['patch', 'minor', 'major']) {
      const result = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name: dep, updateType });
      assert.equal(result.dependencyDashboardApproval, true, `${dep} ${updateType}`);
      assert.ok(result.prBodyNotes.some((note) => note.includes('AUDITED_NV_MCP')), `${dep} ${updateType} missing coupled-pin note`);
    }
  }
});

test('Renovate preserves reviewed action and Rust pins', () => {
  for (const [manager, selector, value] of [
    ['github-actions', 'matchPackageNames', 'Azure/login'],
    ['github-actions', 'matchPackageNames', 'dtolnay/rust-toolchain'],
    ['github-actions', 'matchDepTypes', 'github-runner'],
    ['github-actions', 'matchDepTypes', 'uses-with'],
    ['cargo', 'matchDepNames', 'qsm-core'],
    ['cargo', 'matchDepNames', 'qsmxt-engine'],
  ]) {
    assert.ok(rules.some((rule) => rule.enabled === false && rule.matchManagers?.includes(manager) && rule[selector]?.includes(value)), value);
  }
  assert.ok(rules.some((rule) => rule.enabled === false && rule.matchManagers?.includes('rust-toolchain')));
});

test('workspace extensions, patches, bundled devDependencies and overrides retain effective review policy', async () => {
  const workspace = parse(await read('pnpm-workspace.yaml'));
  const { devDependencies } = JSON.parse(await read('package.json'));
  const packageName = (pin) => pin.replace(/(?<=.)@[^@]+$/, '');

  for (const [pin, extension] of Object.entries(workspace.packageExtensions)) {
    for (const name of [packageName(pin), ...['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((t) => Object.keys(extension[t] ?? {}))]) {
      for (const updateType of ['patch', 'minor', 'major']) {
        const result = effectiveRuleFields({ manager: 'npm', depType: 'devDependencies', name, updateType });
        assert.equal(result.dependencyDashboardApproval, true, `packageExtensions ${name} (${updateType}) must stay approval-gated`);
      }
    }
  }
  for (const pin of Object.keys(workspace.patchedDependencies)) {
    const name = packageName(pin);
    for (const updateType of ['patch', 'minor', 'major']) {
      const result = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name, updateType });
      assert.equal(result.dependencyDashboardApproval, true, `patchedDependencies ${name} (${updateType}) must stay approval-gated`);
    }
  }
  for (const name of ['geotiff', 'zarrita', '@zarrita/storage', 'fast-png', 'fflate', 'ajv', 'ajv-formats', 'electron', '@electron-toolkit/utils']) {
    for (const updateType of ['patch', 'minor', 'major']) {
      const result = effectiveRuleFields({ manager: 'npm', depType: 'devDependencies', name, updateType });
      assert.equal(result.dependencyDashboardApproval, true, `bundled devDependency ${name} (${updateType}) must stay approval-gated`);
    }
  }
  const runtimeFastPng = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name: 'fast-png', updateType: 'patch', fileName: 'apps/cellpose/package.json' });
  assert.equal(runtimeFastPng.dependencyDashboardApproval, true);
  assert.equal(runtimeFastPng.prBodyNotes.length, 1, 'runtime dependencies should not duplicate the devDependencies-bundled note');
  for (const [fileName, name] of [
    ['scripts/quality/package.json', 'eslint'],
    ['scripts/quality/package.json', '@typescript-eslint/parser'],
    ['packages/dependency-quality/package.json', 'enhanced-resolve'],
  ]) {
    for (const updateType of ['patch', 'minor']) {
      const result = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name, updateType, fileName });
      assert.equal(result.groupName, 'dev tooling', `${fileName} ${name} ${updateType}`);
      assert.equal(result.dependencyDashboardApproval, false, `${fileName} ${name} ${updateType}`);
      assert.ok(!result.addLabels.includes('runtime'), `${fileName} ${name} should not carry runtime label`);
      assert.deepEqual(result.prBodyNotes, [], `${fileName} ${name} should not carry app changeset note`);
    }
    const major = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name, updateType: 'major', fileName });
    assert.equal(major.dependencyDashboardApproval, true, `${fileName} ${name} major`);
    const preOne = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name, updateType: 'minor', currentVersion: '0.5.0', fileName });
    assert.equal(preOne.groupName, 'dev tooling (0.x minors)', `${fileName} ${name} 0.x minor`);
    assert.equal(preOne.dependencyDashboardApproval, true, `${fileName} ${name} 0.x minor`);
  }
  for (const name of ['dependency-cruiser', '@swc/core']) {
    const result = effectiveRuleFields({ manager: 'npm', depType: 'dependencies', name, updateType: 'minor', fileName: 'packages/dependency-quality/package.json' });
    assert.equal(result.groupName, 'dependency-cruiser', name);
    assert.equal(result.dependencyDashboardApproval, true, name);
  }
  assert.equal(effectiveRuleFields({ manager: 'npm', depType: 'pnpm-workspace.overrides', name: 'tar', updateType: 'patch' }).dependencyDashboardApproval, true);
  for (const name of ['playwright', '@playwright/test']) {
    assert.ok(devDependencies[name], name);
    assert.equal(workspace.overrides[name], devDependencies[name], name);
    for (const depType of ['devDependencies', 'pnpm-workspace.overrides']) {
      assert.equal(effectiveRuleFields({ manager: 'npm', depType, name, updateType: 'minor' }).dependencyDashboardApproval, false, `${name} ${depType} minor`);
      assert.equal(effectiveRuleFields({ manager: 'npm', depType, name, updateType: 'minor' }).groupName, 'playwright', `${name} ${depType} group`);
      assert.equal(effectiveRuleFields({ manager: 'npm', depType, name, updateType: 'major' }).dependencyDashboardApproval, true, `${name} ${depType} major`);
    }
  }
});

test('monthly lockfile maintenance refreshes pnpm and excludes Cargo locks', () => {
  assert.deepEqual(config.lockFileMaintenance, { enabled: true, schedule: ['* 6-11 1-7 * 4'], minimumReleaseAge: null });
  assert.ok(rules.some((rule) => rule.enabled === false && rule.matchManagers?.includes('cargo') && rule.matchUpdateTypes?.includes('lockFileMaintenance')));
});

test('security alerts cap concurrency, respect pnpm release age, override disabled rules, and keep OSV dashboard-only', () => {
  assert.equal(config.osvVulnerabilityAlerts, false);
  assert.equal(config.dependencyDashboard?.osvVulnerabilitySummary, 'unresolved');
  assert.equal(config.vulnerabilityAlerts.enabled, true, 'alerts must override disabled rules, or security-only paths get no fixes');
  assert.equal(config.vulnerabilityAlerts.dependencyDashboardApproval, false);
  assert.ok(Number(/^(\d+) days?$/.exec(config.vulnerabilityAlerts.minimumReleaseAge)?.[1]) >= 1, 'security release age must satisfy pnpm 24h cooldown');
  for (const key of ['prConcurrentLimit', 'branchConcurrentLimit']) {
    assert.ok(Number.isInteger(config.vulnerabilityAlerts[key]) && config.vulnerabilityAlerts[key] > 0 && config.vulnerabilityAlerts[key] <= 3, key);
  }
  assert.ok(config.vulnerabilityAlerts.addLabels.includes('security'));
});

test('only the live job on main mints an App token, after validation on the home repository', async () => {
  const { validate, renovate } = workflow.jobs;
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.concurrency, undefined);
  assert.equal(validate.permissions, undefined);
  assert.equal(renovate.needs, 'validate');
  assert.equal(renovate.if, "github.event_name != 'pull_request' && github.repository == 'neurodesk/webapps' && github.ref == 'refs/heads/main'");
  assert.equal(renovate.concurrency['cancel-in-progress'], false);
  assert.ok(renovate['timeout-minutes'] < 60);
  assert.deepEqual(renovate.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read' });
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const paths = [['jobs', id, 'uses'], ...(job.steps ?? []).map((_, i) => ['jobs', id, 'steps', i, 'uses'])];
    for (const path of paths) {
      const uses = workflowDocument.getIn(path, true);
      if (!uses || uses.value.startsWith('./')) continue;
      assert.match(uses.value, /@[0-9a-f]{40}$/);
      const lineEnd = workflowText.slice(uses.range[1]).split('\n', 1)[0];
      assert.match(lineEnd, /^\s+# v\d+(?:\.\d+)*\s*$/, uses.value);
    }
  }
  const app = renovate.steps.find((step) => step.id === 'app');
  assert.equal(app.if, "steps.setup.outputs.token == 'app'");
  assert.deepEqual(Object.fromEntries(Object.entries(app.with).filter(([key]) => key.startsWith('permission-'))), {
    'permission-contents': 'write',
    'permission-pull-requests': 'write',
    'permission-issues': 'write',
    'permission-workflows': 'write',
    'permission-statuses': 'write',
    'permission-checks': 'read',
    'permission-vulnerability-alerts': 'read',
  });
  assert.deepEqual(workflow.on.pull_request.paths.toSorted(), [configPath, workflowPath]);
  assert.equal(workflow.on.schedule, undefined, 'Mend-hosted Renovate owns scheduled runs; the Actions workflow stays PR-validation and manual dispatch only');
});

test('token selection handles manual live runs, dry runs and partially configured credentials', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'renovate-setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'env');
  const output = join(dir, 'output');
  const script = workflow.jobs.renovate.steps.find((step) => step.id === 'setup').run;
  for (const [event, dryRun, ignoreSchedule, clientId, hasKey, expected] of [
    ['workflow_dispatch', 'off', false, 'client', true, 'app'],
    ['workflow_dispatch', 'full', true, 'client', false, 'workflow'],
    ['workflow_dispatch', 'full', true, 'client', true, 'app'],
    ['workflow_dispatch', 'off', false, '', false, 'error'],
    ['workflow_dispatch', 'off', false, 'client', false, 'error'],
  ]) {
    await writeFile(envFile, '');
    await writeFile(output, '');
    const run = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: {
      GITHUB_ENV: envFile, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event,
      DRY_RUN: dryRun, IGNORE_SCHEDULE: String(ignoreSchedule), CLIENT_ID: clientId, HAS_KEY: String(hasKey),
    } });
    assert.equal(run.status, expected === 'error' ? 1 : 0, run.stderr);
    assert.equal(await readFile(output, 'utf8'), expected === 'error' ? '' : `token=${expected}\n`);
    const exports = await readFile(envFile, 'utf8');
    assert.equal(exports.includes(`RENOVATE_DRY_RUN=${dryRun}\n`), dryRun !== 'off');
    assert.equal(exports.includes('RENOVATE_FORCE={"schedule":null}\n'), ignoreSchedule);
    if (expected === 'workflow') assert.match(run.stdout, /::notice::/);
    if (expected === 'error') assert.match(run.stdout, /::error::.*docs\/architecture\/renovate\.md/);
  }
});

test('the digest-pinned Renovate image is shared by validation and execution and unblocked from missing GHCR timestamps', () => {
  assert.match(workflow.env.RENOVATE_IMAGE, /^ghcr\.io\/renovatebot\/renovate:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.ok(config.extends.includes('customManagers:githubActionsVersions'));
  assert.ok(config.enabledManagers.includes('custom.regex'));
  const custom = config.customManagers.find((entry) => entry.depNameTemplate === 'ghcr.io/renovatebot/renovate');
  assert.ok(custom, 'custom manager for RENOVATE_IMAGE');
  assert.equal(custom.datasourceTemplate, 'docker');
  assert.ok(
    rules.some((rule) => rule.matchDepNames?.includes('ghcr.io/renovatebot/renovate') && rule.minimumReleaseAgeBehaviour === 'timestamp-optional'),
    'GHCR Renovate image needs timestamp-optional so minimumReleaseAge does not hold it pending forever',
  );
  const matcher = new RegExp(custom.matchStrings[0]);
  const extracted = matcher.exec(workflowText);
  assert.ok(extracted?.groups?.currentValue && extracted?.groups?.currentDigest, 'custom manager extracts version and digest from workflow');
  const run = workflow.jobs.renovate.steps.find((step) => step.uses?.startsWith('renovatebot/github-action@'));
  assert.equal(run.if, undefined);
  assert.equal(run.with.token, '${{ steps.app.outputs.token || github.token }}');
  assert.equal(run.with['renovate-image'], '${{ env.RENOVATE_IMAGE }}');
  assert.equal(run.env.RENOVATE_PLATFORM_COMMIT, 'enabled');
  assert.ok(workflow.jobs.validate.steps.some((step) => step.run?.includes('"$RENOVATE_IMAGE"') && step.run?.includes('renovate-config-validator --strict --no-global .github/renovate.json')));
});

test('Renovate changes are independent of all application and site builds', async () => {
  const registry = await loadAppsRegistry();
  const graph = await loadConservativeWorkspaceGraph(repoRoot);
  const plan = createAppPlan(registry, [configPath, workflowPath, 'test/renovate.test.mjs', 'docs/architecture/renovate.md', 'scripts/lib/ci-measures.mjs'], graph);
  assert.deepEqual(plan.selected, []);
  assert.equal(plan.site, false);
  assert.equal(plan.reasons.fallback, null);
  const readers = spawnSync('git', ['grep', '-l', 'renovate\\.json', '--', 'apps', 'packages', 'exes', 'site', 'scripts', 'templates'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(readers.status, 1, readers.stdout + readers.stderr);
});
