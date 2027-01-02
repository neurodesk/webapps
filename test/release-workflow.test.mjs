import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { AUTO_DRAFT_MARKER } from '../scripts/release-upload.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const parsedWorkflow = YAML.parse(workflow);

test('standalone theme is applied after tests and before auditing and packaging, with pinned commits everywhere', () => {
  const steps = parsedWorkflow.jobs.verify.steps;
  const indexOfStep = (name) => steps.findIndex((step) => step.name === name);
  const scopeTest = indexOfStep('Test app-scoped runtime worker scope');
  const browserTest = indexOfStep('Test app in a browser');
  const applyTheme = indexOfStep('Apply Neurodesk app theme');
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, undefined, 'verify checks out the workflow commit before verifying matrix.commit');
  assert.equal(checkout.with['fetch-depth'], 0);
  const pinCheckout = indexOfStep('Check out pinned app version commit');
  assert.ok(pinCheckout > steps.indexOf(checkout) && pinCheckout < scopeTest);
  assert.equal(steps[pinCheckout].env.TARGET_SHA, '${{ matrix.commit }}');
  assert.equal(steps[pinCheckout].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(steps[pinCheckout].run, /git merge-base --is-ancestor "\$TARGET_SHA" "\$WORKFLOW_SHA"/);
  assert.match(steps[pinCheckout].run, /git checkout --detach "\$TARGET_SHA"/);
  const ensureTools = indexOfStep('Ensure the workflow commit is available for catch-up tools');
  const stageLicenses = indexOfStep('Stage app license and notice files');
  const disableAnalytics = indexOfStep('Disable analytics in standalone bundle');
  const auditArtifact = indexOfStep('Enforce standalone artifact budgets');
  const packageBundle = indexOfStep('Package standalone app bundle');

  assert.ok(scopeTest >= 0, 'app-scoped runtime worker-scope test step is missing');
  assert.ok(browserTest >= 0, 'browser test step is missing');
  assert.ok(stageLicenses >= 0, 'license staging step is missing');
  assert.ok(disableAnalytics >= 0, 'standalone analytics removal step is missing');
  assert.equal(steps[scopeTest].if, 'matrix.app_scoped_runtime', 'worker-scope step must be gated by the registry-derived app_scoped_runtime flag, not an app id');

  assert.ok(applyTheme < ensureTools && ensureTools < stageLicenses);
  assert.equal(steps[ensureTools].if, 'matrix.commit != github.sha');
  assert.equal(steps[ensureTools].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.equal(steps[ensureTools].env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  const disableStep = steps[disableAnalytics];
  assert.equal(disableStep.env.APP, '${{ matrix.app }}');
  assert.equal(disableStep.env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(disableStep.run, /node scripts\/disable-analytics\.mjs --app "\$APP"/);
  assert.match(disableStep.run, /git show "\$\{WORKFLOW_SHA\}:scripts\/disable-analytics\.mjs"/);
  assert.match(disableStep.run, /git show "\$\{WORKFLOW_SHA\}:scripts\/lib\/disable-analytics\.mjs"/);
  assert.match(disableStep.run, /--dir "apps\/\$\{APP\}\/dist"/);

  assert.ok(scopeTest < browserTest, 'worker-scope unit tests must run before browser tests');
  assert.ok(browserTest < applyTheme, 'browser tests can overwrite the themed distribution');
  assert.ok(applyTheme < stageLicenses, 'license staging must run after the themed distribution is assembled');
  assert.ok(stageLicenses < disableAnalytics, 'standalone analytics removal must run after theming and staging');
  assert.ok(disableAnalytics < auditArtifact, 'analytics removal must run before the artifact audit');
  assert.ok(auditArtifact < packageBundle, 'the audited artifact must be the packaged artifact');

  // No matrix.commit || github.sha fallback anywhere in release.yml, and publishing uses release-upload.mjs without --clobber.
  assert.doesNotMatch(workflow, /matrix\.commit\s*\|\|\s*github\.sha/);
  assert.doesNotMatch(workflow, /--clobber/);
  const createRelease = parsedWorkflow.jobs.release.steps.find((step) => step.name === 'Create app release');
  assert.equal(createRelease.env.TARGET_SHA, '${{ matrix.commit }}');
  assert.match(createRelease.run, /node scripts\/release-upload\.mjs/);
});

test('catch-up stages the historical license and source commit even when the checkout predates staging', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'neurodesk-catchup-licenses-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = async (...args) => (await execFileAsync('git', args, { cwd })).stdout.trim();
  const commit = async (message) => {
    await git('add', 'apps', 'scripts', 'registry');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  await git('init', '-q');
  await git('config', 'core.autocrlf', 'false');
  const app = join(cwd, 'apps', 'me-ica');
  const dist = join(app, 'dist');
  await mkdir(app, { recursive: true });
  await symlink(join(repoRoot, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  for (const path of ['registry/apps.yml', 'scripts/lib/apps-registry.mjs']) {
    await cp(join(repoRoot, path), join(cwd, path));
  }
  await writeFile(join(app, 'package.json'), '{"version":"1.0.20261124"}');
  await writeFile(join(app, 'LICENSE'), 'Historical license');
  const historical = await commit('app release');

  for (const path of ['stage-app-licenses.mjs', 'stage-catchup-licenses.mjs', 'lib/license-staging.mjs']) {
    await cp(join(repoRoot, 'scripts', path), join(cwd, 'scripts', path));
  }
  await writeFile(join(app, 'LICENSE'), 'New license');
  const current = await commit('add release tooling');
  const step = parsedWorkflow.jobs.verify.steps.find(({ name }) => name === 'Stage app license and notice files');
  assert.equal(step.env.APP, '${{ matrix.app }}');
  assert.equal(step.env.WORKFLOW_SHA, '${{ github.sha }}');
  const stage = () => execFileAsync('bash', ['-eo', 'pipefail', '-c', step.run], {
    cwd, env: { ...process.env, APP: 'me-ica', WORKFLOW_SHA: current, GITHUB_SHA: current },
  });
  await git('checkout', '-q', historical);
  await stage();
  assert.equal(await readFile(join(dist, 'LICENSE'), 'utf8'), 'Historical license');
  assert.ok((await readFile(join(dist, 'CORRESPONDING-SOURCE.txt'), 'utf8')).includes(`/tree/${historical}/apps/me-ica`));
  assert.equal(await git('rev-parse', 'HEAD'), historical);
  assert.equal(await git('status', '--porcelain', '--', 'scripts', 'registry'), '');

  // No other commit may borrow a missing license from the workflow checkout.
  await rm(join(app, 'LICENSE'));
  await assert.rejects(stage(), /no LICENSE file resolved for non-MIT app/);
  await git('restore', 'apps/me-ica/LICENSE');
  await git('checkout', '-q', current);
  await stage();
  assert.equal(await readFile(join(dist, 'LICENSE'), 'utf8'), 'New license');
  assert.ok((await readFile(join(dist, 'CORRESPONDING-SOURCE.txt'), 'utf8')).includes(`/tree/${current}/apps/me-ica`));
});

test('extracted disable-analytics tooling runs standalone against a historical app checkout without repo dependencies', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'neurodesk-catchup-release-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const toolDir = join(scratch, 'tool');
  await mkdir(join(toolDir, 'lib'), { recursive: true });
  await cp(join(repoRoot, 'scripts', 'disable-analytics.mjs'), join(toolDir, 'disable-analytics.mjs'));
  await cp(join(repoRoot, 'scripts', 'lib', 'disable-analytics.mjs'), join(toolDir, 'lib', 'disable-analytics.mjs'));

  const historicalDist = join(scratch, 'historical-repo', 'apps', 'musclemap', 'dist');
  await mkdir(historicalDist, { recursive: true });
  await writeFile(
    join(historicalDist, 'index.html'),
    '<!doctype html><html><head><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id="G-4Z9774J59Y" data-analytics-href="./analytics.js"></script></head><body></body></html>',
  );
  await cp(join(repoRoot, 'packages', 'analytics', 'src', 'index.js'), join(historicalDist, 'analytics.js'));

  await execFileAsync(process.execPath, [
    join(toolDir, 'disable-analytics.mjs'),
    '--dir', historicalDist,
  ], { cwd: scratch });

  const html = await readFile(join(historicalDist, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /data-ga4-measurement-id|G-4Z9774J59Y/i);
  assert.match(html, /data-analytics-href="\.\/analytics\.js"/);

  const stub = await import(`${pathToFileURL(join(historicalDist, 'analytics.js')).href}?t=${Date.now()}`);
  assert.equal(stub.isTrackingAllowed(), false);
  assert.deepEqual(stub.initAnalytics('G-4Z9774J59Y'), { enabled: false, reason: 'standalone' });
});

test('app-plan writes pinned release_apps once through unreleased-apps --plan without GITHUB_OUTPUT parsing', async (t) => {
  const planStep = parsedWorkflow.jobs['app-plan'].steps.find((step) => step.id === 'plan');
  assert.match(planStep.run, /node scripts\/unreleased-apps\.mjs --plan --apps "\$APPS" --base "\$\{BASE_SHA:-HEAD~1\}" --github-output/);
  assert.doesNotMatch(planStep.run, /--attach-commits/);
  assert.doesNotMatch(planStep.run, /GITHUB_SHA/);
  assert.equal(parsedWorkflow.jobs['app-plan'].outputs.unbuilt_releases, '${{ steps.plan.outputs.unbuilt_releases }}');
  assert.equal(parsedWorkflow.jobs['app-plan'].outputs.has_unbuilt_releases, '${{ steps.plan.outputs.has_unbuilt_releases }}');

  const dir = await mkdtemp(join(tmpdir(), 'neurodesk-release-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const qsmblyVersion = JSON.parse(await readFile(join(repoRoot, 'apps/qsmbly/package.json'), 'utf8')).version;

  // Stub gh returning empty releases -> explicit qsmbly writes release_apps exactly once with a pinned 40-hex commit.
  const emptyBin = join(dir, 'empty-gh');
  await mkdir(emptyBin, { recursive: true });
  const emptyStub = stubCommand(emptyBin, 'gh', "process.stdout.write('[]');");
  const outFile = join(dir, 'github-output.txt');
  await execFileAsync(
    process.execPath,
    [join(repoRoot, 'scripts/unreleased-apps.mjs'), '--plan', '--apps', 'qsmbly', '--github-output'],
    { cwd: repoRoot, env: { ...process.env, ...emptyStub, GITHUB_OUTPUT: outFile } },
  );
  const lines = (await readFile(outFile, 'utf8')).trim().split(/\r?\n/);
  const releaseLines = lines.filter((line) => line.startsWith('release_apps='));
  assert.equal(releaseLines.length, 1, 'release_apps must be written exactly once');
  const matrix = JSON.parse(releaseLines[0].slice('release_apps='.length));
  assert.equal(matrix.include.length, 1);
  assert.equal(matrix.include[0].app, 'qsmbly');
  assert.match(matrix.include[0].commit, /^[0-9a-f]{40}$/i);

  // Stub gh returning qsmbly already published with its uploaded web archive -> explicit list fails naming qsmbly.
  const pubBin = join(dir, 'pub-gh');
  await mkdir(pubBin, { recursive: true });
  const published = [{
    tag_name: `qsmbly-v${qsmblyVersion}`,
    draft: false,
    prerelease: false,
    assets: [{ name: `qsmbly-${qsmblyVersion}-web.zip`, state: 'uploaded' }],
  }];
  const pubStub = stubCommand(pubBin, 'gh', `process.stdout.write(${JSON.stringify(JSON.stringify(published))});`);
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [join(repoRoot, 'scripts/unreleased-apps.mjs'), '--plan', '--apps', 'qsmbly', '--github-output'],
      { cwd: repoRoot, env: { ...process.env, ...pubStub, GITHUB_OUTPUT: join(dir, 'should-not-pass.txt') } },
    ),
    new RegExp(`qsmbly@${qsmblyVersion.replaceAll('.', '\\.')}`),
  );
});

test('app-plan --release refuses planner fallbacks (invalid base, zero base, equal base, broken workspace graph)', async (t) => {
  const env = { ...process.env, GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '' };
  const runPlan = (args, cwd = repoRoot) => spawnSync(
    process.execPath,
    [join(cwd, 'scripts/app-plan.mjs'), ...args],
    { cwd, encoding: 'utf8', env },
  );

  // Invalid base ref -> refuses instead of releasing the whole catalog.
  const badBase = runPlan(['--release', '--base', 'nonexistent-ref-000000', '--head', 'HEAD']);
  assert.notEqual(badBase.status, 0);
  assert.match(badBase.stderr, /Refusing to fall back to the whole catalog for --release/);

  // Zero base SHA -> refuses.
  const zeroBase = runPlan(['--release', '--base', '0'.repeat(40), '--head', 'HEAD']);
  assert.notEqual(zeroBase.status, 0);
  assert.match(zeroBase.stderr, /invalid --base/);

  // Equal base (HEAD..HEAD) -> refuses.
  const equalBase = runPlan(['--release', '--base', 'HEAD', '--head', 'HEAD']);
  assert.notEqual(equalBase.status, 0);
  assert.match(equalBase.stderr, /point to the same commit/);

  // Control: without --release (ci.yml), equal base still falls back to the full catalog.
  const ciEqual = runPlan(['--base', 'HEAD', '--head', 'HEAD']);
  assert.equal(ciEqual.status, 0, ciEqual.stderr);
  assert.equal(JSON.parse(ciEqual.stdout).all_apps, 'true');

  // Unreadable workspace graph -> --release refuses while CI keeps falling back.
  const broken = await mkdtemp(join(tmpdir(), 'neurodesk-broken-graph-'));
  t.after(() => rm(broken, { recursive: true, force: true }));
  await symlink(join(repoRoot, 'node_modules'), join(broken, 'node_modules'), 'junction');
  for (const rel of ['scripts', 'registry', '.github/workflows/ci.yml', '.github/actions/build-composite/action.yml', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    // The fixture already has the workspace install. Copy only the source
    // tree so pnpm's nested links do not require Windows symlink privileges.
    await cp(join(repoRoot, rel), join(broken, rel), {
      recursive: true,
      filter: (source) => basename(source) !== 'node_modules',
    });
  }
  const ciWorkflow = YAML.parse(await readFile(join(broken, '.github/workflows/ci.yml'), 'utf8'));
  delete ciWorkflow.jobs['app-tests'];
  await writeFile(join(broken, '.github/workflows/ci.yml'), YAML.stringify(ciWorkflow));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: broken, encoding: 'utf8' });
  git('init', '-q');
  git('add', 'pnpm-workspace.yaml');
  git('commit', '-qm', 'base');
  await mkdir(join(broken, 'apps/qsmbly'), { recursive: true });
  await writeFile(join(broken, 'apps/qsmbly/package.json'), '{"version":"0.1.20261231"}\n');
  git('add', 'apps/qsmbly/package.json');
  git('commit', '-qm', 'edit app');

  const releaseBroken = runPlan(['--release', '--base', 'HEAD~1', '--head', 'HEAD'], broken);
  assert.notEqual(releaseBroken.status, 0);
  assert.match(releaseBroken.stderr, /Refusing to fall back to the whole catalog for --release/);

  const ciBroken = runPlan(['--base', 'HEAD~1', '--head', 'HEAD'], broken);
  assert.equal(ciBroken.status, 0, ciBroken.stderr);
  assert.equal(JSON.parse(ciBroken.stdout).all_apps, 'true');
});

async function startLocalGitHubMock(t, { releases = [], tags = {}, standaloneCatalog = { apps: {} } } = {}) {
  let nextReleaseId = 200;
  let nextAssetId = 800;
  const state = {
    releases: structuredClone(releases),
    tags: structuredClone(tags),
    assetBytes: new Map(),
    calls: [],
  };
  for (const rel of state.releases) {
    for (const asset of rel.assets ?? []) {
      if (asset.content !== undefined) {
        state.assetBytes.set(String(asset.id), Buffer.from(asset.content, 'utf8'));
        delete asset.content;
      }
    }
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const path = url.pathname + url.search;
    state.calls.push({ method: req.method, path });

    const sendJson = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    const uploadMatch = /^\/uploads\/repos\/neurodesk\/webapps\/releases\/(\d+)\/assets$/.exec(url.pathname);
    if (req.method === 'POST' && uploadMatch) {
      const release = state.releases.find((item) => String(item.id) === uploadMatch[1]);
      if (!release) return sendJson(404, { message: 'Not Found' });
      const name = url.searchParams.get('name');
      const digest = createHash('sha256').update(rawBody).digest('hex');
      const asset = { id: nextAssetId++, name, size: rawBody.length, digest: `sha256:${digest}`, state: 'uploaded' };
      release.assets.push(asset);
      state.assetBytes.set(String(asset.id), rawBody);
      return sendJson(201, asset);
    }

    if (req.method === 'GET' && url.pathname === '/repos/neurodesk/webapps/contents/registry/standalone.json') {
      return sendJson(200, {
        name: 'standalone.json',
        encoding: 'base64',
        content: Buffer.from(JSON.stringify(standaloneCatalog), 'utf8').toString('base64'),
      });
    }

    const tagMatch = /^\/repos\/neurodesk\/webapps\/releases\/tags\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && tagMatch) {
      const tag = decodeURIComponent(tagMatch[1]);
      const found = state.releases.find((item) => !item.draft && item.tag_name === tag);
      if (!found) return sendJson(404, { message: 'Not Found' });
      return sendJson(200, found);
    }

    if (req.method === 'GET' && url.pathname === '/repos/neurodesk/webapps/releases') {
      return sendJson(200, state.releases);
    }

    const assetMatch = /^\/repos\/neurodesk\/webapps\/releases\/assets\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && assetMatch) {
      if (req.headers.accept === 'application/octet-stream') {
        const bytes = state.assetBytes.get(assetMatch[1]);
        if (!bytes) return sendJson(404, { message: 'Not Found' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(bytes);
        return;
      }
      for (const rel of state.releases) {
        const asset = (rel.assets ?? []).find((item) => String(item.id) === assetMatch[1]);
        if (asset) return sendJson(200, asset);
      }
      return sendJson(404, { message: 'Not Found' });
    }

    const relIdMatch = /^\/repos\/neurodesk\/webapps\/releases\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && relIdMatch) {
      const found = state.releases.find((item) => String(item.id) === relIdMatch[1]);
      if (!found) return sendJson(404, { message: 'Not Found' });
      return sendJson(200, found);
    }

    if (req.method === 'POST' && url.pathname === '/repos/neurodesk/webapps/releases') {
      const body = JSON.parse(rawBody.toString('utf8'));
      const id = nextReleaseId++;
      const addr = server.address();
      const created = {
        id,
        tag_name: body.tag_name,
        target_commitish: body.target_commitish,
        name: body.name,
        body: body.body ?? '',
        draft: Boolean(body.draft),
        make_latest: body.make_latest ?? 'true',
        upload_url: `http://127.0.0.1:${addr.port}/uploads/repos/neurodesk/webapps/releases/${id}/assets{?name,label}`,
        assets: [],
      };
      state.releases.push(created);
      return sendJson(201, created);
    }

    if (req.method === 'PATCH' && relIdMatch) {
      const body = JSON.parse(rawBody.toString('utf8'));
      const found = state.releases.find((item) => String(item.id) === relIdMatch[1]);
      if (!found) return sendJson(404, { message: 'Not Found' });
      if (body.draft === false) {
        found.draft = false;
        if (body.body !== undefined) found.body = body.body;
        if (body.make_latest !== undefined) found.make_latest = body.make_latest;
        if (!state.tags[found.tag_name]) {
          state.tags[found.tag_name] = { ref: `refs/tags/${found.tag_name}`, object: { type: 'commit', sha: found.target_commitish } };
        }
      }
      return sendJson(200, found);
    }

    const refMatch = /^\/repos\/neurodesk\/webapps\/git\/matching-refs\/tags\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && refMatch) {
      const tag = decodeURIComponent(refMatch[1]);
      const entry = state.tags[tag];
      return sendJson(200, entry ? [entry] : []);
    }

    sendJson(404, { message: `Unhandled ${req.method} ${path}` });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  for (const rel of state.releases) {
    if (!rel.upload_url) {
      rel.upload_url = `http://127.0.0.1:${port}/uploads/repos/neurodesk/webapps/releases/${rel.id}/assets{?name,label}`;
    }
  }
  return { apiBase: `http://127.0.0.1:${port}`, state };
}

test('changed native and compute-server workflow run steps execute cleanly against GitHub REST without --clobber', async (t) => {
  const workflowNames = [
    'node-cli-portable.yml',
    'greedy-native.yml',
    'synthsr-native.yml',
    'synthseg-native.yml',
    'syncro-native.yml',
    'qiba-msk-native.yml',
    'compute-server-native.yml',
  ];
  const parsed = {};
  for (const name of workflowNames) {
    const raw = await readFile(join(repoRoot, '.github/workflows', name), 'utf8');
    assert.doesNotMatch(raw, /--clobber/, `${name} must not use --clobber`);
    assert.doesNotMatch(raw, /\bgh release view\b/, `${name} must not use gh release view`);
    parsed[name] = YAML.parse(raw);
  }

  // Create a temporary git repo with real commits and release tags and copy only the Node built-in scripts.
  const work = await mkdtemp(join(tmpdir(), 'neurodesk-native-shell-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const git = async (...args) => (await execFileAsync('git', args, { cwd: work })).stdout.trim();
  await git('init', '-q');
  await git('config', 'core.autocrlf', 'false');

  // First commit: historical SynthSeg tag that predates scripts/release-upload.mjs!
  await mkdir(join(work, 'exes/synthseg'), { recursive: true });
  await writeFile(join(work, 'exes/synthseg/Cargo.toml'), '[package]\nname = "synthseg"\nversion = "0.5.20261231"\n');
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'historical synthseg tag without release-upload');
  const synthsegOldTagSha = await git('rev-parse', 'HEAD');
  await git('tag', 'synthseg-v0.5.20261231');

  await mkdir(join(work, 'scripts/lib'), { recursive: true });
  for (const rel of [
    'scripts/release-upload.mjs',
    'scripts/check-native-receipts.mjs',
    'scripts/verify-compute-release.mjs',
    'scripts/compute-release-notes.mjs',
    'scripts/lib/github-release.mjs',
    'scripts/lib/hash.mjs',
    'scripts/lib/standalone-import.mjs',
    'scripts/lib/portable-command.mjs',
    'scripts/lib/scanner-releases.mjs',
  ]) {
    await cp(join(repoRoot, rel), join(work, rel));
  }
  await writeFile(join(work, 'scripts/lib/windows_signing.py'), 'import sys\nsys.exit(0)\n');
  const binDir = await mkdtemp(join(tmpdir(), 'neurodesk-native-bin-'));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  const shasumJs = join(binDir, 'shasum.cjs');
  await writeFile(shasumJs, `
const fs = require('node:fs');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
const checkIdx = args.indexOf('-c');
if (checkIdx < 0) process.exit(2);
for (const file of args.slice(checkIdx + 1)) {
  for (const line of fs.readFileSync(file, 'utf8').trim().split(/\\r?\\n/).filter(Boolean)) {
    const [expected, target] = line.trim().split(/\\s+[*]?/);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    if (actual !== expected) {
      process.stderr.write(target + ': FAILED\\n');
      process.exit(1);
    }
  }
}
`);
  const shasumFn = `shasum() { node ${JSON.stringify(shasumJs.replaceAll('\\', '/'))} "$@"; }\nexport -f shasum\n`;
  const pyStub = stubCommand(binDir, process.platform === 'win32' ? 'python' : 'python3', 'process.exit(0);');
  const bashExe = process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : 'bash';

  // Populate minimal manifests and release assets for all 7 changed workflows.
  await mkdir(join(work, 'packages/demo'), { recursive: true });
  await writeFile(join(work, 'packages/demo/package.json'), JSON.stringify({ version: '0.1.20261231' }));
  await writeFile(join(work, 'packages/demo/release.json'), JSON.stringify({ app: 'demo', tagPrefix: 'demo-v' }));
  await mkdir(join(work, 'apps/greedy'), { recursive: true });
  await writeFile(join(work, 'apps/greedy/package.json'), JSON.stringify({ version: '0.11.20261231' }));
  await mkdir(join(work, 'apps/syncro'), { recursive: true });
  await writeFile(join(work, 'apps/syncro/package.json'), JSON.stringify({ version: '1.1.20261231' }));
  await mkdir(join(work, 'exes/synthsr'), { recursive: true });
  await writeFile(join(work, 'exes/synthsr/Cargo.toml'), '[package]\nname = "synthsr"\nversion = "0.4.20261231"\n');
  await mkdir(join(work, 'exes/qiba-msk'), { recursive: true });
  await writeFile(join(work, 'exes/qiba-msk/Cargo.toml'), '[package]\nname = "qiba-msk"\nversion = "0.2.20261231"\n');
  await mkdir(join(work, 'exes/compute-server'), { recursive: true });
  await writeFile(join(work, 'exes/compute-server/Cargo.toml'), '[package]\nname = "compute-server"\nversion = "0.9.20261231"\n');
  await writeFile(
    join(work, 'exes/compute-server/RELEASE_NOTES.md'),
    'Compute overview.\n\n## Changes\n\n### 0.9.20261231\n\n- Shell test release.\n',
  );
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'release commit');
  const headSha = await git('rev-parse', 'HEAD');
  for (const tag of ['demo-v0.1.20261231', 'greedy-v0.11.20261231', 'synthsr-v0.4.20261231', 'syncro-v1.1.20261231']) {
    await git('tag', tag);
  }

  const writeSetFiles = async (dir, archiveName, body) => {
    await mkdir(dir, { recursive: true });
    const digest = createHash('sha256').update(body).digest('hex');
    await writeFile(join(dir, archiveName), body);
    await writeFile(join(dir, `${archiveName}.sha256`), `${digest}  ${archiveName}\n`);
    await writeFile(join(dir, `${archiveName}.validation.txt`), `PASS\nsha256: ${digest}  ${archiveName}\n`);
  };
  await writeSetFiles(join(work, 'exes/node-cli/dist/portable'), 'demo-0.1.20261231-linux-x64.tar.gz', 'demo-archive');
  await writeSetFiles(join(work, 'exes/synthsr/dist'), 'synthsr-0.4.20261231-macos-arm64.pkg', 'synthsr-pkg');
  await writeSetFiles(join(work, 'exes/synthsr/dist/portable'), 'synthsr-0.4.20261231-linux-x64.tar.gz', 'synthsr-linux');
  await writeSetFiles(join(work, 'exes/synthseg/dist'), 'synthseg-0.5.20261231-macos-arm64.pkg', 'synthseg-pkg');
  await writeSetFiles(join(work, 'exes/qiba-msk/dist/portable'), 'qiba-msk-0.2.20261231-linux-x64.tar.gz', 'qiba-linux');
  await writeSetFiles(join(work, 'release-bundle/greedy-linux-x64'), 'greedy-0.11.20261231-linux-x64.tar.gz', 'greedy-linux');
  await writeSetFiles(join(work, 'release-bundle/greedy-windows-x64'), 'greedy-0.11.20261231-windows-x64.zip', 'greedy-win');
  await writeSetFiles(join(work, 'release-bundle/greedy-signed-macos'), 'greedy-0.11.20261231-macos-arm64.pkg', 'greedy-mac');
  const greedyNpmBody = 'greedy-npm-tarball';
  const greedyNpmDigest = createHash('sha256').update(greedyNpmBody).digest('hex');
  await mkdir(join(work, 'release-bundle/greedy-npm-tarball'), { recursive: true });
  await writeFile(join(work, 'release-bundle/greedy-npm-tarball/neurodesk-greedy-0.11.20261231.tgz'), greedyNpmBody);
  await writeFile(
    join(work, 'release-bundle/greedy-npm-tarball/neurodesk-greedy-0.11.20261231.tgz.sha256'),
    `${greedyNpmDigest}  neurodesk-greedy-0.11.20261231.tgz\n`,
  );
  await mkdir(join(work, 'release-bundle/greedy-npm-validation-Linux'), { recursive: true });
  await writeFile(
    join(work, 'release-bundle/greedy-npm-validation-Linux/greedy-npm-Linux.validation.txt'),
    `PASS\nsha256: ${greedyNpmDigest}  neurodesk-greedy-0.11.20261231.tgz\n`,
  );
  await writeSetFiles(join(work, 'release-bundle/syncro-linux-x64'), 'syncro-1.1.20261231-linux-x64.tar.gz', 'syncro-linux');
  await writeSetFiles(join(work, 'release-bundle/syncro-windows-x64'), 'syncro-1.1.20261231-windows-x64.zip', 'syncro-win');
  await writeSetFiles(join(work, 'release-bundle/syncro-macos-arm64'), 'syncro-1.1.20261231-macos-arm64.pkg', 'syncro-mac');

  const computeArchive = 'neurodesk-compute-0.9.20261231-linux-x64.tar.gz';
  const computeBytes = Buffer.from('compute-archive-bytes');
  const computeDigest = createHash('sha256').update(computeBytes).digest('hex');
  await mkdir(join(work, 'release-assets'), { recursive: true });
  await writeFile(join(work, 'release-assets', computeArchive), computeBytes);
  await writeFile(join(work, 'release-assets', `${computeArchive}.sha256`), `${computeDigest}  ${computeArchive}\n`);
  await writeFile(
    join(work, 'release-assets/neurodesk-compute-0.9.20261231-linux-x64.json'),
    JSON.stringify({ version: '0.9.20261231', platform: 'linux-x64', archive: computeArchive, bytes: computeBytes.length, sha256: computeDigest }),
  );

  const mock = await startLocalGitHubMock(t, {
    releases: [
      { id: 10, tag_name: 'demo-v0.1.20261231', target_commitish: headSha, draft: false, assets: [] },
      { id: 11, tag_name: 'synthseg-v0.5.20261231', target_commitish: synthsegOldTagSha, draft: false, assets: [] },
      { id: 12, tag_name: 'neurodesk-compute-v0.9.20261231', target_commitish: headSha, draft: true, body: `old\n\n${AUTO_DRAFT_MARKER}\n`, assets: [] },
      { id: 13, tag_name: 'greedy-v0.11.20261231', target_commitish: headSha, draft: false, assets: [] },
      { id: 14, tag_name: 'synthsr-v0.4.20261231', target_commitish: headSha, draft: false, assets: [] },
      { id: 15, tag_name: 'syncro-v1.1.20261231', target_commitish: headSha, draft: false, assets: [] },
    ],
    tags: {
      'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: headSha } },
      'greedy-v0.11.20261231': { ref: 'refs/tags/greedy-v0.11.20261231', object: { type: 'commit', sha: headSha } },
      'synthsr-v0.4.20261231': { ref: 'refs/tags/synthsr-v0.4.20261231', object: { type: 'commit', sha: headSha } },
      'synthseg-v0.5.20261231': { ref: 'refs/tags/synthseg-v0.5.20261231', object: { type: 'commit', sha: synthsegOldTagSha } },
      'syncro-v1.1.20261231': { ref: 'refs/tags/syncro-v1.1.20261231', object: { type: 'commit', sha: headSha } },
      'neurodesk-compute-v0.9.20261231': { ref: 'refs/tags/neurodesk-compute-v0.9.20261231', object: { type: 'commit', sha: headSha } },
    },
  });

  const runBash = async (script, extraEnv = {}, cwd = work) => {
    const id = Math.random().toString(16).slice(2);
    const outFile = join(work, `gh-out-${id}.txt`);
    const scriptFile = join(work, `step-${id}.sh`);
    await writeFile(outFile, '');
    await writeFile(scriptFile, `${shasumFn}${script}\n`);
    await execFileAsync(bashExe, ['-eo', 'pipefail', scriptFile], {
      cwd,
      env: {
        ...process.env,
        ...pyStub,
        GH_TOKEN: 'test-token',
        GITHUB_API_URL: mock.apiBase,
        GITHUB_REPOSITORY: 'neurodesk/webapps',
        GITHUB_SHA: headSha,
        GITHUB_OUTPUT: outFile,
        ...extraEnv,
      },
    });
    const outText = await readFile(outFile, 'utf8');
    return Object.fromEntries(outText.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }));
  };

  // 1. node-cli-portable.yml: Check release target + Attach verified release assets.
  const portableTarget = parsed['node-cli-portable.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const portableAttach = parsed['node-cli-portable.yml'].jobs.release.steps.find((s) => s.name === 'Attach verified release assets').run;
  const portableOut = await runBash(portableTarget, { PACKAGE_DIR: 'packages/demo' });
  assert.equal(portableOut.tag, 'demo-v0.1.20261231');
  assert.equal(portableOut.release, 'demo@0.1.20261231');
  await runBash(portableAttach, { RELEASE_TAG: portableOut.tag });
  assert.equal(mock.state.releases.find((r) => r.id === 10).assets.length, 3);

  // 2. greedy-native.yml: Check release target (macos-sign + release) + npm digest step + Attach verified packages.
  const greedySignTarget = parsed['greedy-native.yml'].jobs['macos-sign'].steps.find((s) => s.id === 'target').run;
  const greedyTarget = parsed['greedy-native.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const greedyAttach = parsed['greedy-native.yml'].jobs.release.steps.find((s) => s.name === 'Attach verified packages').run;
  const greedyNpmDigestStep = parsed['greedy-native.yml'].jobs['npm-test'].steps
    .find((s) => s.name === 'Record npm archive digest in validation receipt')
    .run.replace('${{ runner.os }}', 'Linux');
  await runBash(greedySignTarget);
  const greedyOut = await runBash(greedyTarget);
  assert.equal(greedyOut.tag, 'greedy-v0.11.20261231');
  // Exercise npm digest recording step on a fresh validation file.
  const npmTestDir = join(work, 'npm-test-scratch');
  await mkdir(join(npmTestDir, 'release-bundle'), { recursive: true });
  await cp(
    join(work, 'release-bundle/greedy-npm-tarball/neurodesk-greedy-0.11.20261231.tgz.sha256'),
    join(npmTestDir, 'release-bundle/neurodesk-greedy-0.11.20261231.tgz.sha256'),
  );
  await writeFile(join(npmTestDir, 'greedy-npm-Linux.validation.txt'), 'PASS\n');
  await runBash(greedyNpmDigestStep, { RUNNER_TEMP: npmTestDir }, npmTestDir);
  assert.match(
    await readFile(join(npmTestDir, 'greedy-npm-Linux.validation.txt'), 'utf8'),
    new RegExp(`sha256: ${greedyNpmDigest}  neurodesk-greedy-0\\.11\\.20261231\\.tgz`),
  );
  await runBash(greedyAttach, { RELEASE_TAG: greedyOut.tag });
  assert.equal(mock.state.releases.find((r) => r.id === 13).assets.length, 12);

  // 3. synthsr-native.yml: Check release target + Attach verified release assets.
  const synthsrTarget = parsed['synthsr-native.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const synthsrAttach = parsed['synthsr-native.yml'].jobs.release.steps.find((s) => s.name === 'Attach verified release assets').run;
  const synthsrOut = await runBash(synthsrTarget);
  assert.equal(synthsrOut.tag, 'synthsr-v0.4.20261231');
  await runBash(synthsrAttach, { RELEASE_TAG: synthsrOut.tag });
  assert.equal(mock.state.releases.find((r) => r.id === 14).assets.length, 6);

  // 4. synthseg-native.yml: Backfill on an older tag that genuinely lacks scripts/release-upload.mjs!
  const synthsegExtract = parsed['synthseg-native.yml'].jobs.release.steps.find((s) => s.name === 'Extract release uploader from workflow commit').run;
  const synthsegTarget = parsed['synthseg-native.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const synthsegAttach = parsed['synthseg-native.yml'].jobs.release.steps.find((s) => s.name === 'Attach verified release assets').run;
  const synthsegRunnerTemp = join(work, 'synthseg-runner-temp');
  await mkdir(synthsegRunnerTemp, { recursive: true });
  const synthsegRunnerTempPosix = process.platform === 'win32'
    ? synthsegRunnerTemp.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/')
    : synthsegRunnerTemp;
  await git('checkout', '-q', 'synthseg-v0.5.20261231');
  assert.equal(existsSync(join(work, 'scripts/release-upload.mjs')), false, 'older SynthSeg tag must genuinely lack scripts/release-upload.mjs');
  await runBash(synthsegExtract, { RUNNER_TEMP: synthsegRunnerTempPosix, GITHUB_SHA: headSha });
  const synthsegOut = await runBash(synthsegTarget, {
    RUNNER_TEMP: synthsegRunnerTempPosix,
    BACKFILL_TAG: 'synthseg-v0.5.20261231',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: headSha,
  });
  assert.equal(synthsegOut.tag, 'synthseg-v0.5.20261231');
  assert.equal(synthsegOut.target, synthsegOldTagSha);
  await runBash(synthsegAttach, { RUNNER_TEMP: synthsegRunnerTempPosix, RELEASE_TAG: synthsegOut.tag, TARGET_SHA: synthsegOut.target });
  assert.equal(mock.state.releases.find((r) => r.id === 11).assets.length, 3);
  await git('checkout', '-q', headSha);

  // 5. syncro-native.yml: Check release target + Attach verified packages.
  const syncroTarget = parsed['syncro-native.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const syncroAttach = parsed['syncro-native.yml'].jobs.release.steps.find((s) => s.name === 'Attach verified packages').run;
  const syncroOut = await runBash(syncroTarget);
  assert.equal(syncroOut.tag, 'syncro-v1.1.20261231');
  await runBash(syncroAttach, { RELEASE_TAG: syncroOut.tag, RELEASE_VERSION: syncroOut.version });
  assert.equal(mock.state.releases.find((r) => r.id === 15).assets.length, 9);

  // 6. qiba-msk-native.yml: Create or update GitHub Release (creates through draft route).
  const qibaStep = parsed['qiba-msk-native.yml'].jobs.release.steps.find((s) => s.name === 'Create or update qiba-msk GitHub Release').run;
  await runBash(qibaStep);
  const qibaRel = mock.state.releases.find((r) => !r.draft && r.tag_name === 'qiba-msk-v0.2.20261231');
  assert.ok(qibaRel, 'qiba-msk-native created and published release through draft route');
  assert.equal(qibaRel.assets.length, 3);

  // 7. compute-server-native.yml: Check target (recovers over leftover auto-draft + matching tag) + Verify and publish release.
  const computeTarget = parsed['compute-server-native.yml'].jobs.release.steps.find((s) => s.id === 'target').run;
  const computePublish = parsed['compute-server-native.yml'].jobs.release.steps.find((s) => s.name === 'Verify and publish release').run;
  const computeOut = await runBash(computeTarget, { EVENT_NAME: 'push' });
  assert.equal(computeOut.publish, 'true');
  assert.equal(computeOut.tag, 'neurodesk-compute-v0.9.20261231');
  await runBash(computePublish, { VERSION: computeOut.version, RELEASE_TAG: computeOut.tag });
  const computeRel = mock.state.releases.find((r) => !r.draft && r.tag_name === 'neurodesk-compute-v0.9.20261231');
  assert.ok(computeRel, 'compute-server-native published new release ignoring leftover auto-draft');
  assert.notEqual(computeRel.id, 12, 'leftover auto-draft #12 was not published');
  assert.equal(mock.state.releases.find((r) => r.id === 12).draft, true, 'leftover auto-draft #12 stayed untouched');
  assert.equal(computeRel.make_latest, 'false');
  assert.equal(computeRel.assets.length, 3);

  // Re-running compute-server target check after publication yields publish=false on push.
  const secondComputeOut = await runBash(computeTarget, { EVENT_NAME: 'push' });
  assert.equal(secondComputeOut.publish, 'false');
});
