import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { catalogApps, findCatalog, loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { loadAppInformation } from '../scripts/lib/app-information.mjs';
import { SHARED_ROOT_DIRECTORIES, SHARED_ROOT_FILES } from '../scripts/lib/catalog-sites.mjs';
import { loadStandalone } from '../scripts/lib/standalone.mjs';
import { emptyAnalytics } from '../scripts/write-analytics.mjs';
import { assembleSuite } from '../scripts/desktop/assemble.mjs';
import { testShards } from '../scripts/desktop/ci-apps.mjs';
import { modelsPack } from '../scripts/desktop/models-pack.mjs';
import { renderInstallationNotes } from '../scripts/desktop/release-notes.mjs';
import { suiteCatalog, suiteHasModels, suitePlatforms } from '../scripts/desktop/suite.mjs';
import { staysWithoutModels, withoutModels } from '../scripts/desktop/without-models.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileHash, verifyBundle } from '../packages/desktop/src/bundle.js';
import { startOfflineServer } from '../packages/desktop/src/server.js';
import { stubCommand } from '../test-utils/stub-command.mjs';

const registry = await loadAppsRegistry();
const standalone = await loadStandalone(registry);
const information = await loadAppInformation(registry);
const assetUrl = id => `https://example.test/${id}/model.bin`;

async function put(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

// An all-app dist, one pinned asset per app and a cache holding them, without downloading anything.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-assemble-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = join(root, 'dist');
  for (const name of SHARED_ROOT_FILES) await put(dist, SHARED_ROOT_DIRECTORIES.has(name) ? `${name}/keep.txt` : name, name === 'LICENSE' ? 'MIT License\n' : '');
  for (const path of ['app-theme.css', 'fonts']) await cp(join(repoRoot, 'site', path), join(dist, path), { recursive: true });
  await put(dist, 'analytics.json', JSON.stringify(emptyAnalytics(registry)));
  await put(dist, 'surf/index.html', '<!doctype html><html><head><title>surf</title></head><body></body></html>');
  for (const app of registry.apps) {
    const runtime = app.id === 'zarro' ? '<script type="module" src="../_runtime/viewer/1.0/viewer.js"></script>' : '';
    await put(dist, `${app.path}/index.html`, `<!doctype html><html><head><title>x</title><link rel="stylesheet" href="../app-theme.css">${runtime}</head><body>Offline app</body></html>`);
  }
  await put(dist, '_runtime/viewer/1.0/viewer.js', 'export {};');
  await put(dist, '_runtime/unused/2.0/unused.js', 'export {};');
  const cache = join(root, 'cache');
  await mkdir(cache);
  const lock = { assets: {}, apps: {} };
  const sources = { apps: {}, python: { base: 'https://example.test/python/', packages: [], wheels: [] } };
  for (const app of registry.apps) {
    const sha256 = createHash('sha256').update(app.id).digest('hex');
    await writeFile(join(cache, sha256), app.id);
    lock.assets[assetUrl(app.id)] = { sha256, bytes: Buffer.byteLength(app.id), kind: 'model', dependencies: [] };
    lock.apps[app.id] = [assetUrl(app.id)];
    sources.apps[app.id] = [{ url: assetUrl(app.id), kind: 'model' }];
  }
  return { root, dist, cache, lock, sources };
}

async function assemble(t, catalogId, ids) {
  const { root, ...inputs } = await fixture(t);
  const destination = join(root, 'offline');
  const catalog = findCatalog(registry, catalogId);
  await assembleSuite({ registry, catalog, ids, destination, standalone, information, version: '0.1.20261110', ...inputs });
  return { destination, catalog, dist: inputs.dist };
}

test('the suite defaults to the primary catalogue and takes another by --catalog', () => {
  assert.equal(suiteCatalog(registry, undefined).id, 'neuro');
  assert.equal(suiteCatalog(registry, 'msk').id, 'msk');
  assert.throws(() => suiteCatalog(registry, 'unknown'), /Unknown catalog 'unknown'/);
});

test('a catalogue suite holds exactly the apps, landing page, handoffs and assets of its host', async t => {
  const { destination, catalog } = await assemble(t, 'microscopy');
  const apps = catalogApps(registry, catalog);
  const ids = apps.map(app => app.id).sort();
  assert.ok(ids.includes('elastix') && !ids.includes('synthseg'), 'microscopy serves a copy of elastix and no neuro-only app');
  const manifest = JSON.parse(await readFile(join(destination, 'manifest.json')));
  assert.equal(manifest.catalog, 'microscopy');
  assert.equal(manifest.defaultApp, null);
  assert.deepEqual(manifest.apps.map(entry => entry.id).sort(), ids);
  assert.deepEqual(Object.keys(manifest.assets).sort(), ids.map(assetUrl).sort());
  const site = (await readdir(join(destination, 'site'))).sort();
  assert.deepEqual(site, [...new Set([...apps.map(app => app.path), ...SHARED_ROOT_FILES, '_runtime', 'analytics.json', 'catalog.json', 'index.html', 'standalone.json'])].sort());
  const catalogJson = JSON.parse(await readFile(join(destination, 'site/catalog.json'), 'utf8'));
  assert.equal(catalogJson.schemaVersion, 1);
  assert.equal(catalogJson.catalog.id, 'microscopy');
  assert.deepEqual(catalogJson.apps.map(app => app.id).sort(), ids);
  assert.ok((await stat(join(destination, 'site/LICENSE'))).isFile(), 'desktop suite carries root LICENSE as a file');
  assert.ok((await stat(join(destination, 'site/LICENSES.md'))).isFile(), 'desktop suite carries root LICENSES.md as a file');
  assert.equal(await readFile(join(destination, 'site/LICENSE'), 'utf8'), 'MIT License\n');
  assert.deepEqual(JSON.parse(await readFile(join(destination, 'site/analytics.json'))).apps.map(app => app.id).sort(), ids, 'the usage report covers only the suite\'s apps');
  assert.deepEqual(await readdir(join(destination, 'site/_runtime')), ['viewer']);
  const landingHtml = await readFile(join(destination, 'site/index.html'), 'utf8');
  assert.doesNotMatch(landingHtml, /neurodesk-ga4-measurement-id|G-4Z9774J59Y/i, 'offline desktop landing page carries no GA4 id');
  const offlineAnalytics = await readFile(join(destination, 'site/analytics.js'), 'utf8');
  assert.match(offlineAnalytics, /enabled:\s*false,\s*reason:\s*"offline"/, 'offline desktop stubs analytics.js');
  const landing = new JSDOM(landingHtml).window.document;
  assert.equal(landing.title, 'Microscopy Webapps');
  assert.equal(landing.querySelector('#elsewhere-apps, #elsewhere'), null, 'an offline suite offers no other catalogue\'s apps');
  assert.deepEqual([...new Set([...landing.querySelectorAll('[data-app-card]')].map(card => card.dataset.appId))].sort(), ids);
  for (const id of ['elastix', 'zarro']) {
    const html = await readFile(join(destination, 'site', id, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /data-ga4-measurement-id|G-4Z9774J59Y/i, `${id} offline page carries no GA4 id`);
    const payload = JSON.parse(html.match(/data-neurodesk-app-information>([\s\S]*?)<\/script>/)[1]);
    const handoffs = payload.catalog.map(entry => entry.id);
    assert.ok(handoffs.includes('niimath') && handoffs.every(handoff => ids.includes(handoff)), `${id} hands off only to the suite's apps: ${handoffs}`);
    assert.match(html, /data-brand-name="SciGet"/);
    assert.match(html, /\| Microscopy Webapps<\/title>/);
  }
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(destination, 'site/standalone.json')))).sort(), Object.keys(standalone).sort());
  await verifyBundle(destination);
});

test('a suite of some of its catalogue apps lists only them, and refuses another catalogue app', async t => {
  const { destination } = await assemble(t, 'microscopy', ['zarro']);
  const manifest = JSON.parse(await readFile(join(destination, 'manifest.json')));
  assert.deepEqual(manifest.apps.map(entry => entry.id), ['zarro']);
  assert.equal(manifest.defaultApp, 'zarro');
  assert.deepEqual(Object.keys(manifest.assets), [assetUrl('zarro')]);
  await assert.rejects(assemble(t, 'microscopy', ['musclemap']), /Not in the microscopy catalogue: musclemap/);
});

test('the primary suite keeps the game and serves fonts offline', async t => {
  const { destination, dist } = await assemble(t, 'neuro');
  const manifest = JSON.parse(await readFile(join(destination, 'manifest.json')));
  assert.deepEqual(manifest.apps.map(entry => entry.id).sort(), catalogApps(registry, findCatalog(registry, 'neuro')).map(app => app.id).sort());
  assert.ok(!manifest.apps.some(entry => entry.id === 'musclemap'), 'MuscleMap ships in the MSK suite');
  for (const path of ['analytics.json', 'surf/index.html', '_offline/python.json']) await readFile(join(destination, 'site', path));
  for (const path of ['404.html', '_headers', '.nojekyll']) await assert.rejects(readFile(join(destination, 'site', path)), { code: 'ENOENT' });
  for (const path of ['fonts/inter.woff2', 'fonts/OFL.txt']) {
    assert.equal(manifest.files[`site/${path}`].sha256, await fileHash(join(dist, path)));
  }
  const { server, origin } = await startOfflineServer(destination);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const stylesheetUrl = new URL('../app-theme.css', `${origin}/mri2vid/`);
  const stylesheet = await (await fetch(stylesheetUrl)).text();
  const fontPath = /url\(["']?(fonts\/[^)"']+)/.exec(stylesheet)?.[1];
  assert.equal(fontPath, 'fonts/inter.woff2');
  const response = await fetch(new URL(fontPath, stylesheetUrl));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'font/woff2');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(repoRoot, 'site/fonts/inter.woff2')));
  await writeFile(join(destination, 'site/fonts/inter.woff2'), 'corrupt font');
  await assert.rejects(verifyBundle(destination), /missing or corrupt: site\/fonts\/inter\.woff2/);
});

// Serves each app's pinned asset as the fixture locked it, or `body(id)` instead.
async function assetServer(t, body = id => id) {
  const { createServer } = await import('node:http');
  const requested = [];
  const server = createServer((request, response) => {
    const id = request.url.split('/')[1];
    requested.push(id);
    response.end(body(id));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requested };
}

// The fixture's assets at the server's URLs, with an empty cache.
async function uncached(t, origin) {
  const inputs = await fixture(t);
  const moved = url => url.replace('https://example.test', origin);
  const lock = { assets: {}, apps: {} };
  for (const [url, asset] of Object.entries(inputs.lock.assets)) lock.assets[moved(url)] = asset;
  for (const [id, urls] of Object.entries(inputs.lock.apps)) lock.apps[id] = urls.map(moved);
  for (const list of Object.values(inputs.sources.apps)) for (const source of list) source.url = moved(source.url);
  await rm(inputs.cache, { recursive: true });
  return { ...inputs, lock };
}

test('a suite fetches the locked assets of its own apps that the cache lacks, and only those', async t => {
  const { origin, requested } = await assetServer(t);
  const { root, ...inputs } = await uncached(t, origin);
  const catalog = findCatalog(registry, 'microscopy');
  const destination = join(root, 'offline');
  await assembleSuite({ registry, catalog, destination, standalone, information, version: '0.1.20261110', ...inputs });
  const ids = catalogApps(registry, catalog).map(app => app.id);
  assert.deepEqual(requested.sort(), [...ids].sort());
  for (const id of ids) {
    const sha256 = createHash('sha256').update(id).digest('hex');
    assert.equal(await readFile(join(destination, 'assets', sha256), 'utf8'), id);
    assert.equal(await fileHash(join(inputs.cache, sha256)), sha256);
  }
});

test('a fetched asset whose bytes differ from the lock fails the suite and stays out of the cache', async t => {
  const { origin } = await assetServer(t, id => `${id} altered`);
  const { root, ...inputs } = await uncached(t, origin);
  const destination = join(root, 'offline');
  await assert.rejects(
    assembleSuite({ registry, catalog: findCatalog(registry, 'microscopy'), destination, standalone, information, version: '0.1.20261110', ...inputs }),
    /checksum mismatch/,
  );
  assert.deepEqual(await readdir(inputs.cache), []);
});

test('a single Python app fetches the shared runtime even when dicompare is outside the suite', async t => {
  const { origin, requested } = await assetServer(t);
  const { root, ...inputs } = await uncached(t, origin);
  inputs.sources.python.base = `${origin}/dicompare/`;
  const destination = join(root, 'offline');
  await assembleSuite({ registry, catalog: findCatalog(registry, 'msk'), ids: ['seedseg'], destination, standalone, information, version: '0.1.20261110', ...inputs });
  assert.deepEqual(requested.sort(), ['dicompare', 'seedseg']);
  assert.equal(await readFile(join(destination, 'site/_offline/python/model.bin'), 'utf8'), 'dicompare');
  const manifest = JSON.parse(await readFile(join(destination, 'manifest.json')));
  assert.deepEqual(manifest.apps.map(app => app.id), ['seedseg']);
  assert.ok(manifest.assets[`${origin}/dicompare/model.bin`]);
  await verifyBundle(destination);
});

test('a suite repairs a corrupt cached asset from its pinned URL', async t => {
  const { origin, requested } = await assetServer(t);
  const { root, ...inputs } = await uncached(t, origin);
  const sha256 = inputs.lock.assets[`${origin}/zarro/model.bin`].sha256;
  await mkdir(inputs.cache);
  await writeFile(join(inputs.cache, sha256), 'corrupt');
  const destination = join(root, 'offline');
  await assembleSuite({ registry, catalog: findCatalog(registry, 'microscopy'), ids: ['zarro'], destination, standalone, information, version: '0.1.20261110', ...inputs });
  assert.deepEqual(requested, ['zarro']);
  assert.equal(await fileHash(join(inputs.cache, sha256)), sha256);
  await verifyBundle(destination);
});

test('a model-free catalogue suite assembles, skips the model pack, and prepares publication cleanly', async t => {
  const { root, ...inputs } = await fixture(t);
  const catalog = findCatalog(registry, 'genomics');
  const apps = catalogApps(registry, catalog);
  for (const app of apps) {
    const url = assetUrl(app.id);
    inputs.lock.assets[url].kind = 'example';
    inputs.sources.apps[app.id] = [{ url, kind: 'example' }];
  }
  assert.equal(suiteHasModels(registry, catalog, inputs.sources), false);
  const full = join(root, 'offline-full');
  const light = join(root, 'offline-light');
  await assembleSuite({ registry, catalog, destination: full, standalone, information, version: '0.1.20261110', ...inputs });
  const stripped = await withoutModels(full, light);
  assert.equal(stripped.models, 0);
  const emptyPack = await modelsPack(full, light, join(root, 'models.tar.gz'), join(root, 'github'), { version: '0.1.20261110', desktop: catalog.desktop, allowEmpty: true });
  assert.deepEqual(emptyPack, { models: [], release: null });
  await assert.rejects(
    modelsPack(full, light, join(root, 'models.tar.gz'), join(root, 'github'), { version: '0.1.20261110', desktop: catalog.desktop }),
    /no downloadable models/,
  );

  const { artifacts, prepare, desktopVersion } = await releaseFixture(root, catalog);
  prepare();
  const publishedCatalog = JSON.parse(await readFile(join(artifacts, 'standalone-catalog.json'), 'utf8'));
  assert.equal(publishedCatalog.suites.genomics.version, desktopVersion);
  assert.equal(publishedCatalog.suites.genomics.models, undefined);
  assert.equal(publishedCatalog.suites.genomics.downloads.length, 3);
  const notes = await readFile(join(artifacts, 'release-notes.md'), 'utf8');
  assert.doesNotMatch(notes, /optional model pack|extracted model pack/);
  const install = renderInstallationNotes(publishedCatalog.suites.genomics.downloads, undefined, catalog.desktop);
  assert.doesNotMatch(install, /optional model pack|Model pack/);
});

test('the package without models keeps the template Deface loads on opening', async () => {
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json'), 'utf8'));
  const template = lock.apps.deface.filter(url => /tpl-MNI152NLin2009cAsym_res-01_T1w/.test(url));
  assert.equal(template.length, 1);
  for (const url of lock.apps.deface) assert.ok(staysWithoutModels(url, lock.assets[url]), url);
  assert.equal(staysWithoutModels('https://example.test/weights.onnx', { kind: 'model' }), false);
});

async function releaseFixture(root, catalog, modelSources) {
  const artifacts = join(root, 'release-artifacts');
  const desktopVersion = JSON.parse(await readFile(join(repoRoot, 'packages/desktop/package.json'), 'utf8')).version;
  const platforms = suitePlatforms(registry, catalog);
  if (platforms.includes('linux-x64-apptainer')) {
    await put(artifacts, `desktop-${catalog.id}-ubuntu-22.04/container-reports/batch.json`, '{}');
  }
  if (modelSources) platforms.push('any');
  for (const platform of platforms) {
    const filename = `${catalog.desktop.release}-${desktopVersion}-${platform}.tar.gz`;
    const body = `fake-${platform}`;
    const sha256 = createHash('sha256').update(body).digest('hex');
    const dir = join(artifacts, `desktop-${catalog.id}-${platform}`);
    await put(dir, filename, body);
    await put(dir, `${platform}.json`, JSON.stringify({
      version: desktopVersion,
      platform,
      kind: platform === 'any' ? 'models' : 'desktop',
      url: `https://github.com/neurodesk/webapps/releases/download/${catalog.desktop.release}-v${desktopVersion}/${filename}`,
      sha256,
      bytes: Buffer.byteLength(body),
    }));
  }
  const startup = catalogApps(registry, catalog).map(app => ({ app: app.id, passed: true }));
  for (const os of ['ubuntu-22.04', 'macos-15', 'windows-latest', ...(modelSources ? ['models-offline'] : [])]) {
    const target = `desktop-${catalog.id}-${os}`;
    if (os !== 'models-offline') {
      await put(artifacts, `${target}/packaged-desktop-reports/startup.json`, JSON.stringify(startup));
    }
    for (const shard of testShards(registry, catalog, os === 'models-offline' ? modelSources : undefined)) {
      const dir = join(artifacts, target + shard.suffix);
      if (shard.startup.length) {
        await put(dir, 'desktop-reports/startup.json', JSON.stringify(startup.filter(row => shard.startup.includes(row.app))));
      }
      const rows = shard.workflows.map(app => ({ app, passed: true, workflow: { completed: true }, downloaded: 0 }));
      const parent = os === 'models-offline' ? dir : join(dir, 'reports');
      await put(parent, 'desktop-workflow-reports/startup.json', JSON.stringify(rows));
    }
  }
  const prepare = () => execFileSync(process.execPath, ['scripts/desktop/publish.mjs', artifacts, '--catalog', catalog.id, '--prepare-only'], {
    cwd: repoRoot,
    env: { ...process.env, GITHUB_SHA: '0'.repeat(40), WINDOWS_SIGNING_ENABLED: 'false' },
    stdio: 'pipe',
  });
  return { artifacts, prepare, desktopVersion };
}

test('publication requires every desktop and offline model shard with complete and distinct results', async t => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json'), 'utf8'));
  const { artifacts, prepare } = await releaseFixture(root, findCatalog(registry, 'neuro'), sources);
  prepare();
  const pack = join(artifacts, 'desktop-neuro-models-offline-long/desktop-workflow-reports/startup.json');
  const models = JSON.parse(await readFile(pack));
  await writeFile(pack, JSON.stringify(models.map(row => ({ ...row, downloaded: 1 }))));
  assert.throws(prepare, /Downloaded a model/);
  await writeFile(pack, JSON.stringify(models));
  const mac = join(artifacts, 'desktop-neuro-macos-15-long/reports/desktop-workflow-reports/startup.json');
  const rows = JSON.parse(await readFile(mac));
  await writeFile(mac, JSON.stringify(rows.map(row => ({ ...row, workflow: null }))));
  assert.throws(prepare, /Missing workflow result/);
  await writeFile(mac, JSON.stringify(rows.map(() => rows[0])));
  assert.throws(prepare, /Incomplete desktop-workflow-reports/);
  await rm(mac);
  assert.throws(prepare, /Missing or duplicate desktop-workflow-reports/);
});

test('publish.mjs keeps an already published same-day suite only when --keep-existing is passed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-publish-existing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = findCatalog(registry, 'omop');
  const { artifacts, desktopVersion } = await releaseFixture(root, catalog, null);
  const existingRevision = 'a'.repeat(40);
  const currentRevision = 'b'.repeat(40);
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ suites: { omop: { version: desktopVersion, revision: existingRevision } } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();

  const bin = join(root, 'bin');
  const callsLog = join(root, 'gh-calls.log');
  await mkdir(bin, { recursive: true });
  const existingRelease = JSON.stringify({
    isDraft: false,
    targetCommitish: existingRevision,
    assets: [{ name: 'standalone-catalog.json', url: `http://127.0.0.1:${port}/standalone-catalog.json` }],
  });
  const stub = stubCommand(bin, 'gh', [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(callsLog)}, args.join(" ") + "\\n");`,
    'if (args[0] === "release" && args[1] === "view") {',
    `  process.stdout.write(${JSON.stringify(existingRelease)});`,
    '  process.exit(0);',
    '}',
    'process.stderr.write("unexpected gh call: " + args.join(" "));',
    'process.exit(1);',
  ].join('\n'));

  const execFileAsync = promisify(execFile);
  const runPublish = extra => execFileAsync(
    process.execPath,
    ['scripts/desktop/publish.mjs', artifacts, '--catalog', catalog.id, ...extra],
    {
      cwd: repoRoot,
      env: { ...process.env, ...stub, GITHUB_SHA: currentRevision, WINDOWS_SIGNING_ENABLED: 'false' },
      encoding: 'utf8',
    },
  );

  await assert.rejects(
    runPublish([]),
    error => /Refusing to replace an already published release/.test(String(error.stderr)) && String(error.stderr).includes(existingRevision),
  );
  const { stdout } = await runPublish(['--keep-existing']);
  assert.match(stdout, new RegExp(`keeping existing same-day release instead of replacing with ${currentRevision}`));
  const calls = (await readFile(callsLog, 'utf8')).trim().split('\n');
  assert.ok(calls.every(line => line.startsWith('release view ')), `never mutates an already published release: ${calls.join('; ')}`);
});
