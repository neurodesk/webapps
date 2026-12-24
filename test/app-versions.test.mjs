import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  EMBEDDED_VERSION_SITES, LINKED_PACKAGES, applyRelease, embeddedVersionMismatches, mergeSameVersionSections,
  planRelease, releaseDate, syncEmbeddedVersions, unsyncedVersionLiterals, validateReleaseDate, workspacePackages,
} from '../scripts/lib/app-versions.mjs';
import { stringLiterals } from '../scripts/lib/string-literals.mjs';

const registry = await loadAppsRegistry();
const packages = await workspacePackages();
const run = promisify(execFile);

test('pending changesets resolve against the current workspace', async () => {
  await assert.doesNotReject(planRelease(repoRoot, { sameDay: true }));
});

test('every app is versioned MAJOR.MINOR.YYYYMMDD with a valid past date', () => {
  for (const app of registry.apps) {
    const pkg = [...packages.values()].find((item) => item.group === 'apps' && item.id === app.id);
    assert.ok(pkg, `${app.id} has a package.json`);
    // The scheme is written out here so that loosening DATE_VERSION cannot loosen this check.
    assert.match(pkg.manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.20\d{6}$/, `${app.id} version`);
    const date = pkg.manifest.version.split('.')[2];
    validateReleaseDate(date);
    assert.ok(date <= releaseDate(), `${app.id} release date ${date} must not be in the future`);
  }
  for (const pkg of packages.values()) {
    if (pkg.group !== 'site/easter-eggs' || !/\.20\d{6}$/.test(pkg.manifest.version)) continue;
    const date = pkg.manifest.version.split('.')[2];
    validateReleaseDate(date);
    assert.ok(date <= releaseDate(), `${pkg.name} release date ${date} must not be in the future`);
  }
});

test('embedded version strings and linked packages match their app', async () => {
  assert.deepEqual(await embeddedVersionMismatches(packages), []);
  for (const [linked, appId] of Object.entries(LINKED_PACKAGES)) {
    assert.ok(packages.get(linked), `${linked} exists`);
    assert.ok(registry.apps.some((app) => app.id === appId), `${appId} is registered`);
  }
});

test('every app version literal in app, package and site sources is read from package.json or an embedded version site', async () => {
  assert.deepEqual(await unsyncedVersionLiterals(), []);
});

test('version literals outside the embedded version sites are reported, comments, pins and URLs are not', async (t) => {
  const { root, put, manifest } = await fixture(t);
  await manifest('apps/newapp', { name: 'newapp', version: '0.1.20261001', private: true });
  await manifest('site/easter-eggs/egg', { name: 'egg', version: '0.1.20260930', private: true });
  await manifest('packages/semver-only', { name: 'semver-only', version: '1.0.0' });
  // A nested package.json without a date version (like easy-mp2rage's web/) defers to the app's.
  await manifest('apps/newapp/web', { name: 'newapp-web', version: '0.1.0', private: true });
  const reported = {
    'apps/newapp/src/config.js': 'export const APP = { id: "newapp", version: "0.0.0" };\n',
    'apps/newapp/src/quoted.ts': 'export const APP = { "version": "0.0.0" };\n',
    'apps/newapp/src/spaced.mts': "export const APP = { version : '0.0.0' };\n",
    'apps/newapp/src/backtick.cts': 'export const VERSION = `0.0.0`;\n',
    'apps/newapp/src/annotated.ts': 'export const VERSION: string = "0.0.0";\n',
    'apps/newapp/src/app-version.js': "export const APP_VERSION = '0.0.0';\n",
    'apps/newapp/src/camel.js': "export const meta = { appVersion: '0.0.0' };\n",
    'apps/newapp/web/js/app.js': 'export const APP = { version: "0.0.0" };\n',
    'apps/newapp/src/worker.js': "const runtime = { app: 'NewApp web 0.1.20261001' };\n",
    'apps/newapp/src/prefixed.js': "const banner = 'NewApp v0.1.20261001';\n",
    'apps/newapp/src/increment.js': 'let n = 0;\nn++ / 2; const VERSION = "0.0.0"; n / 2;\n',
    'apps/newapp/src/property.js': 'const obj = { return: 4 };\nobj.return / 2; const VERSION = "0.0.0"; obj.return / 2;\n',
    'apps/newapp/index.html': "<p>Don't 0.1.20261001</p>\n<script>const v = '0.1.20261001';</script>\n",
    'site/easter-eggs/egg/src/config.js': 'export const APP = { version: "0.1.20260918" };\n',
  };
  const passed = {
    'apps/newapp/src/comment.js': "// newapp's 0.1.20261001 has no STL writer\nconst a = 'x';\n/* \"0.1.20261001\" */\n",
    'apps/newapp/src/regex.js': "const f = (a) => { return /it's/.test(a); };\nconst re = /it's/g;\nconst b = 'ok';\nconst c = 4 / 2 / '0';\n",
    'apps/newapp/src/pins.js': [
      'export const NIIMATH_VERSION = "1.4.20261016";',
      'const deps = { "@niivue/dcm2niix": "1.4.20261029", "@neurodesk/library": "0.1.20260901" };',
      "const provenance = { tool: { name: '@niivue/niimath', version: '1.4.20261016' } };",
      "const stages = [{ name: '@neurodesk/greedy', version: '0.0.20261020' }];",
      "const pin = '@niivue/niimath@0.1.20261016';",
      'const url = "https://huggingface.co/datasets/x/resolve/0.1.20261001/model.onnx";',
      'import packageJson from "../package.json" with { type: "json" };',
      'export const APP = { version: packageJson.version };',
      '',
    ].join('\n'),
    // JSX is not scanned: its text cannot be tokenized without a parser.
    'apps/newapp/src/view.jsx': 'export const View = () => <p>Don\'t</p>;\nexport const VERSION = "0.0.0";\n',
    'apps/newapp/test/config.test.js': "const expected = '0.1.20261001';\n",
    // A package without a date version is not an app release.
    'packages/semver-only/src/server.js': "export function start({ version = '0.0.0' } = {}) {}\n",
  };
  for (const [path, text] of Object.entries({ ...reported, ...passed })) await put(path, text);
  await run('git', ['-C', root, 'add', '.']);
  const message = "read it from package.json (preferred; a dependency's version from that dependency's package.json), or register it in EMBEDDED_VERSION_SITES";
  assert.deepEqual(await unsyncedVersionLiterals(root), [
    `apps/newapp/index.html:2: 0.1.20261001: ${message}`,
    `apps/newapp/src/annotated.ts:1: 0.0.0: ${message}`,
    `apps/newapp/src/app-version.js:1: 0.0.0: ${message}`,
    `apps/newapp/src/backtick.cts:1: 0.0.0: ${message}`,
    `apps/newapp/src/camel.js:1: 0.0.0: ${message}`,
    `apps/newapp/src/config.js:1: 0.0.0: ${message}`,
    `apps/newapp/src/increment.js:2: 0.0.0: ${message}`,
    `apps/newapp/src/prefixed.js:1: 0.1.20261001: ${message}`,
    `apps/newapp/src/property.js:2: 0.0.0: ${message}`,
    `apps/newapp/src/quoted.ts:1: 0.0.0: ${message}`,
    `apps/newapp/src/spaced.mts:1: 0.0.0: ${message}`,
    `apps/newapp/src/worker.js:1: 0.1.20261001: ${message}`,
    `apps/newapp/web/js/app.js:1: 0.0.0: ${message}`,
    `site/easter-eggs/egg/src/config.js:1: 0.1.20260918: ${message}`,
  ]);
});

test('string literals skip comments and regular expressions and split template literals', () => {
  const source = "// it's\nconst a = { 'VERSION': `x${ { b: '/' }.b }y`, r: /['`]/g, d: 4 / 2 }; /* 'no' */ const e = 'a\\'b';";
  assert.deepEqual(stringLiterals(source).map(({ value, key }) => [value, key]), [
    ['VERSION', null], ['x', 'VERSION'], ['/', 'b'], ['y', null], ["a\\'b", 'e'],
  ]);
});

test('MuscleMap app releases version portable features separately from checkpoints', () => {
  const { manifest } = packages.get('musclemap');
  assert.equal(manifest.releaseSeries, '1.5');
  assert.equal(manifest.version.split('.').slice(0, 2).join('.'), manifest.releaseSeries);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'app-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const manifest = (path, data) => put(`${path}/package.json`, JSON.stringify(data));
  const json = async (path) => JSON.parse(await readFile(join(root, path, 'package.json'), 'utf8'));
  await manifest('.', { name: 'release-fixture', private: true, packageManager: 'pnpm@11.7.0' });
  await put('pnpm-workspace.yaml', "packages:\n  - apps/*\n  - packages/*\n");
  await put('.changeset/config.json', await readFile(join(repoRoot, '.changeset/config.json'), 'utf8'));
  await manifest('apps/zarro', {
    name: 'zarro', version: '0.1.20260930', private: true,
    dependencies: { '@neurodesk/webapp-components': 'workspace:*' },
  });
  await put('apps/zarro/src/config.js', "export const APP = { version: '0.1.20260930' };\n");
  await put('apps/zarro/CHANGELOG.md', '# zarro\n\n## 0.1.20260930\n\n### Patch Changes\n\n- Earlier work.\n');
  await manifest('packages/components', { name: '@neurodesk/webapp-components', version: '0.1.3' });
  await manifest('packages/unrelated', { name: 'unrelated', version: '1.0.0' });
  await manifest('apps/synthsr', { name: 'synthsr', version: '0.2.20260930', private: true });
  await put('apps/synthsr/src/inference-worker.js', "const runtime = { app: 'SynthSR web 0.2.20260930' };\n");
  await manifest('packages/synthsr', { name: '@neurodesk/synthsr', version: '0.2.20260930' });
  await put('exes/synthsr/Cargo.toml', '[package]\nname = "synthsr"\nversion = "0.2.20260930"\n\n[dependencies]\nort = { version = "=2.0.0" }\n');
  await put('exes/synthsr/Cargo.lock', '[[package]]\nname = "synthsr"\nversion = "0.2.20260930"\n');
  await run('git', ['init', '-q', root]);
  await run('git', ['-C', root, 'add', '.']);
  await run('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture']);
  return { root, put, manifest, json };
}

test('mixed shared changesets retain the strongest bump, attribution and dated dependents', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('.changeset/a.md', '---\n"@neurodesk/webapp-components": minor\n---\n\nNew controls.\n');
  await put('.changeset/b.md', '---\n"@neurodesk/webapp-components": patch\n---\n\nControl fix.\n');
  await put('.changeset/c.md', '---\n"unrelated": patch\n---\n\nUnrelated fix.\n');
  const release = await planRelease(root, { date: '20261001' });
  assert.deepEqual(release.plan.releases.map(({ name, newVersion }) => [name, newVersion]).sort(), [
    ['@neurodesk/webapp-components', '0.2.0'], ['unrelated', '1.0.1'], ['zarro', '0.1.20261001'],
  ]);
  assert.equal((await json('apps/zarro')).version, '0.1.20260930', 'planning writes nothing');
  assert.equal((await readdir(join(root, '.changeset'))).filter((name) => name.endsWith('.md')).length, 3);
  await applyRelease(release);
  assert.equal((await json('packages/components')).version, '0.2.0');
  assert.equal((await json('apps/zarro')).version, '0.1.20261001');
  const changelog = await readFile(join(root, 'packages/components/CHANGELOG.md'), 'utf8');
  assert.match(changelog, /New controls/);
  assert.match(changelog, /Control fix/);
  assert.doesNotMatch(changelog, /Unrelated fix/);
  assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
  assert.deepEqual(await readdir(join(root, '.changeset')), ['config.json']);
});

test('site workspace dependents retain ordinary semver during shared releases', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n  - site/easter-eggs/*\n');
  await put('site/easter-eggs/game/package.json', JSON.stringify({
    name: 'game', version: '0.1.0', private: true,
    dependencies: { '@neurodesk/webapp-components': 'workspace:*' },
  }));
  await put('.changeset/shared.md', '---\n"@neurodesk/webapp-components": patch\n---\n\nShared styles.\n');
  const release = await planRelease(root, { date: '20261001' });
  assert.equal(release.plan.releases.find(item => item.name === 'game').newVersion, '0.1.1');
  assert.equal(release.plan.releases.find(item => item.name === 'zarro').newVersion, '0.1.20261001');
  await applyRelease(release);
  assert.equal((await json('site/easter-eggs/game')).version, '0.1.1');
});

test('dated site workspaces retain UTC date versions and support same-day releases', async (t) => {
  const { root, put, manifest, json } = await fixture(t);
  await put('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n  - site/easter-eggs/*\n');
  await manifest('site/easter-eggs/game', { name: 'game', version: '0.1.20260930', private: true });
  await put('.changeset/site.md', '---\n"game": patch\n---\n\nRead the released version.\n');
  await applyRelease(await planRelease(root, { date: '20261111' }));
  assert.equal((await json('site/easter-eggs/game')).version, '0.1.20261111');
  await put('.changeset/site.md', '---\n"game": patch\n---\n\nSame-day site fix.\n');
  await assert.rejects(planRelease(root, { date: '20261111' }), /already at/);
  await applyRelease(await planRelease(root, { date: '20261111', sameDay: true }));
  assert.equal((await json('site/easter-eggs/game')).version, '0.1.20261111');
  const changelog = await readFile(join(root, 'site/easter-eggs/game/CHANGELOG.md'), 'utf8');
  assert.equal(changelog.split('## 0.1.20261111').length - 1, 1);
  assert.match(changelog, /Read the released version/);
  assert.match(changelog, /Same-day site fix/);
});

test('a linked-package changeset releases the app, package and native versions together', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('.changeset/a.md', '---\n"@neurodesk/synthsr": minor\n---\n\nNew synthesis method.\n');
  const release = await planRelease(root, { date: '20261001' });
  await applyRelease(release);
  assert.equal((await json('apps/synthsr')).version, '0.3.20261001');
  assert.equal((await json('packages/synthsr')).version, '0.3.20261001');
  assert.equal(await readFile(join(root, 'apps/synthsr/src/inference-worker.js'), 'utf8'), "const runtime = { app: 'SynthSR web 0.3.20261001' };\n");
  assert.match(await readFile(join(root, 'packages/synthsr/CHANGELOG.md'), 'utf8'), /New synthesis method/);
  assert.match(await readFile(join(root, 'exes/synthsr/Cargo.toml'), 'utf8'), /ort = \{ version = "=2.0.0" \}/);
  assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
});

test('diffusion app releases synchronize the app, package and embedded version without dating the shared Rust workspace', async (t) => {
  for (const app of ['noddi', 'degibbs', 'n4', 'dwidenoise']) {
    const { root, put, json } = await fixture(t);
    await put(`apps/${app}/package.json`, JSON.stringify({ name: app, version: '0.1.20260930', private: true }));
    await put(`packages/${app}/package.json`, JSON.stringify({ name: `@neurodesk/${app}`, version: '0.1.20260930', private: true }));
    await put(`apps/${app}/src/config.js`, 'export const APP = { version: "0.1.20260930" };\n');
    const rustWorkspace = '[workspace.package]\nversion = "0.1.0"\n';
    await put('exes/dwi/Cargo.toml', rustWorkspace);
    await put('.changeset/diffusion.md', `---\n"@neurodesk/${app}": minor\n---\n\nUpdated diffusion method.\n`);
    await applyRelease(await planRelease(root, { date: '20261001' }));
    assert.equal((await json(`apps/${app}`)).version, '0.2.20261001', app);
    assert.equal((await json(`packages/${app}`)).version, '0.2.20261001', app);
    assert.equal(await readFile(join(root, `apps/${app}/src/config.js`), 'utf8'), 'export const APP = { version: "0.2.20261001" };\n', app);
    assert.equal(await readFile(join(root, 'exes/dwi/Cargo.toml'), 'utf8'), rustWorkspace);
    assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
  }
});

test('an app release leaves the desktop suite version unchanged', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('packages/desktop/package.json', JSON.stringify({ name: '@neurodesk/desktop', version: '0.1.20260930', private: true }));
  await put('.changeset/app.md', '---\n"zarro": patch\n---\n\nUpdated offline app.\n');
  const release = await planRelease(root, { date: '20261001' });
  assert.ok(!release.plan.releases.some(item => item.name === '@neurodesk/desktop'));
  await applyRelease(release);
  assert.equal((await json('packages/desktop')).version, '0.1.20260930');
});

test('daily desktop stamping preserves app versions and can be repeated across jobs', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('packages/desktop/package.json', JSON.stringify({ name: '@neurodesk/desktop', version: '0.9.20260930', private: true }));
  const app = await json('apps/zarro');
  const options = { cwd: root, env: { ...process.env, DESKTOP_RELEASE_DATE: '20261001' } };
  const script = join(repoRoot, 'scripts/desktop/daily-version.mjs');
  for (let i = 0; i < 2; i += 1) {
    await run(process.execPath, [script], options);
    assert.equal((await json('packages/desktop')).version, '0.9.20261001');
    assert.deepEqual(await json('apps/zarro'), app);
  }
  await assert.rejects(run(process.execPath, [script], {
    ...options, env: { ...process.env, DESKTOP_RELEASE_DATE: '20260230' },
  }), /Invalid release date/);
  assert.equal((await json('packages/desktop')).version, '0.9.20261001');
});

test('same-day app updates do not release the desktop suite', async (t) => {
  const { root, put } = await fixture(t);
  await put('packages/desktop/package.json', JSON.stringify({ name: '@neurodesk/desktop', version: '0.1.20260930', private: true }));
  await put('.changeset/app.md', '---\n"zarro": patch\n---\n\nSame-day offline fix.\n');
  const release = await planRelease(root, { date: '20260930', sameDay: true });
  assert.ok(!release.plan.releases.some(item => item.name === '@neurodesk/desktop'));
});

test('an app release uses the strongest linked bump and updates pinned dependents to the final date', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('packages/unrelated/package.json', JSON.stringify({
    name: 'unrelated', version: '1.0.0', dependencies: { '@neurodesk/synthsr': '0.2.20260930' },
  }));
  await put('.changeset/a.md', '---\n"synthsr": major\n"@neurodesk/synthsr": patch\n---\n\nBreaking synthesis change.\n');
  await applyRelease(await planRelease(root, { date: '20261001' }));
  assert.equal((await json('apps/synthsr')).version, '1.0.20261001');
  assert.equal((await json('packages/synthsr')).version, '1.0.20261001');
  assert.equal((await json('packages/unrelated')).dependencies['@neurodesk/synthsr'], '1.0.20261001');
  assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
});

test('linked packages inherit the app release series for every changeset bump', async (t) => {
  const { root, put, json } = await fixture(t);
  const app = await json('apps/synthsr');
  await put('apps/synthsr/package.json', JSON.stringify({ ...app, releaseSeries: '0.2' }));
  for (const bump of ['patch', 'minor', 'major']) {
    await put('.changeset/a.md', `---\n"@neurodesk/synthsr": ${bump}\n---\n\nShared pipeline change.\n`);
    const release = await planRelease(root, { date: '20261001' });
    for (const name of ['synthsr', '@neurodesk/synthsr']) {
      assert.equal(release.plan.releases.find((item) => item.name === name).newVersion, '0.2.20261001', `${name}: ${bump}`);
    }
  }
  await applyRelease(await planRelease(root, { date: '20261001' }));
  assert.equal((await json('apps/synthsr')).version, '0.2.20261001');
  assert.equal((await json('packages/synthsr')).version, '0.2.20261001');
  assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
});

test('same-day updates are explicit and retain one changelog version heading', async (t) => {
  const { root, put } = await fixture(t);
  await put('.changeset/a.md', "---\n'zarro': patch\n---\n\nSame-day fix.\n");
  await assert.rejects(planRelease(root, { date: '20260930' }), /already at/);
  await applyRelease(await planRelease(root, { date: '20260930', sameDay: true }));
  const changelog = await readFile(join(root, 'apps/zarro/CHANGELOG.md'), 'utf8');
  assert.equal(changelog, '# zarro\n\n## 0.1.20260930\n\n### Patch Changes\n\n- Same-day fix.\n- Earlier work.\n');
});

test('same-day sections merge change types in changeset order', () => {
  const text = '# x\n\n## 1.0.1\n\n### Patch Changes\n\n- New patch.\n\n### Minor Changes\n\n- New minor.\n\n## 1.0.1\n\n### Patch Changes\n\n- Old patch.\n  - nested\n\n## 1.0.0\n\n- First.\n';
  assert.equal(mergeSameVersionSections(text, '1.0.1'), '# x\n\n## 1.0.1\n\n### Minor Changes\n\n- New minor.\n\n### Patch Changes\n\n- New patch.\n- Old patch.\n  - nested\n\n## 1.0.0\n\n- First.\n');
  assert.equal(mergeSameVersionSections('# x\n\n## 1.0.1\n\n## 1.0.1\n\n\n## 1.0.0\n', '1.0.1'), '# x\n\n## 1.0.1\n\n## 1.0.0\n');
  assert.equal(mergeSameVersionSections(text, '9.9.9'), text);
});

test('upstream release series survives patch, minor and major webapp changes', async (t) => {
  const { root, put, json } = await fixture(t);
  const manifest = await json('apps/zarro');
  await put('apps/zarro/package.json', JSON.stringify({ ...manifest, releaseSeries: '0.1' }));
  for (const bump of ['patch', 'minor', 'major']) {
    await put('.changeset/a.md', `---\n"zarro": ${bump}\n---\n\nWebapp changes.\n`);
    const release = await planRelease(root, { date: '20261001' });
    assert.equal(release.plan.releases.find(({ name }) => name === 'zarro').newVersion, '0.1.20261001');
    await assert.rejects(planRelease(root, { date: '20260930' }), /already at/);
  }
  await applyRelease(await planRelease(root, { date: '20261001' }));
  assert.equal((await json('apps/zarro')).version, '0.1.20261001');
  assert.deepEqual(await embeddedVersionMismatches(await workspacePackages(root), root), []);
});

test('broken embedded version sites fail before consuming changesets or editing manifests', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('.changeset/a.md', '---\n"zarro": patch\n---\n\nFix the viewer.\n');
  await put('apps/zarro/src/config.js', 'export const APP = {};\n');
  await assert.rejects(planRelease(root, { date: '20261001' }), /version site not found/);
  assert.equal((await json('apps/zarro')).version, '0.1.20260930');
  assert.match(await readFile(join(root, '.changeset/a.md'), 'utf8'), /Fix the viewer/);
  await rm(join(root, 'apps/zarro/src/config.js'));
  await assert.rejects(planRelease(root, { date: '20261001' }), { code: 'ENOENT' });
  assert.equal((await json('apps/zarro')).version, '0.1.20260930');
});

test('every embedded version site in the real repo resolves', async () => {
  for (const [appId, sites] of Object.entries(EMBEDDED_VERSION_SITES)) {
    for (const site of sites) {
      const text = await readFile(join(repoRoot, site.file), 'utf8');
      const lf = text.replaceAll('\r\n', '\n');
      // Git checks Cargo files out with CRLF on Windows.
      for (const [ending, checkout] of [['LF', lf], ['CRLF', lf.replaceAll('\n', '\r\n')]]) {
        assert.ok(site.pattern.test(checkout), `${appId}: ${site.file} matches its version pattern with ${ending} line endings`);
      }
    }
  }
  const pkg = [...packages.values()].find((item) => item.id === 'zarro');
  assert.deepEqual(await syncEmbeddedVersions('zarro', pkg.manifest.version), []);
});

test('an SDC pipeline release keeps the app and package on the same UTC version', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('apps/sdc/package.json', JSON.stringify({
    name: 'sdc', version: '0.1.20261019', private: true,
    dependencies: { '@neurodesk/sdc': 'workspace:*' },
  }));
  await put('packages/sdc/package.json', JSON.stringify({
    name: '@neurodesk/sdc', version: '0.1.0',
  }));
  await put('.changeset/sdc.md', '---\n"@neurodesk/sdc": patch\n---\n\nValidate reverse-pair metadata.\n');
  await applyRelease(await planRelease(root, { date: '20261020' }));
  assert.equal((await json('apps/sdc')).version, '0.1.20261020');
  assert.equal((await json('packages/sdc')).version, '0.1.20261020');
  assert.match(await readFile(join(root, 'packages/sdc/CHANGELOG.md'), 'utf8'), /Validate reverse-pair metadata/);
});

test('scoped --only releases consume only targeted changesets, keep linked pairs together, and reject mixed changesets', async (t) => {
  const { root, put, json } = await fixture(t);
  await put('.changeset/synthsr-feature.md', '---\n"@neurodesk/synthsr": minor\n---\n\nAdd new SynthSR model.\n');
  await put('.changeset/zarro-fix.md', '---\n"zarro": patch\n---\n\nUnrelated Zarro fix.\n');
  await put('.changeset/shared-ui.md', '---\n"@neurodesk/webapp-components": patch\n---\n\nUnselected shared update.\n');

  // Unknown targets fail before touching anything.
  await assert.rejects(planRelease(root, { date: '20261001', only: ['does-not-exist'] }), /Unknown release target: does-not-exist/);

  // Scoped release moves synthsr + @neurodesk/synthsr together and leaves other changesets intact.
  const scoped = await planRelease(root, { date: '20261001', only: ['synthsr'] });
  assert.deepEqual(scoped.plan.changesets.map((cs) => cs.id), ['synthsr-feature']);
  assert.deepEqual(
    scoped.plan.releases.map(({ name, newVersion }) => [name, newVersion]).sort(),
    [['@neurodesk/synthsr', '0.3.20261001'], ['synthsr', '0.3.20261001']],
  );
  await applyRelease(scoped);
  assert.equal((await json('apps/synthsr')).version, '0.3.20261001');
  assert.equal((await json('packages/synthsr')).version, '0.3.20261001');
  assert.equal((await json('apps/zarro')).version, '0.1.20260930');
  assert.equal((await json('packages/components')).version, '0.1.3');
  const remaining = (await readdir(join(root, '.changeset'))).filter((name) => name.endsWith('.md')).sort();
  assert.deepEqual(remaining, ['shared-ui.md', 'zarro-fix.md']);

  // A mixed changeset spanning inside and outside --only is rejected with the widened --only list.
  await put('.changeset/mixed.md', '---\n"synthsr": patch\n"zarro": patch\n---\n\nCross-app change.\n');
  await assert.rejects(
    planRelease(root, { date: '20261002', only: ['synthsr'] }),
    /also name packages outside --only.*--only synthsr,zarro/,
  );
});
