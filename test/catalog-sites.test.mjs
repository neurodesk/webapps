// Checks the catalogue sites `pnpm build` writes to dist-sites/ against the
// all-app assembly in dist/. Run after a build (CI composite-site, Pages deploy).
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { appUrl, catalogApps, loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { HUB_SITE, SITES_DIR, projectCatalogSite, runtimeClosure } from '../scripts/lib/catalog-sites.mjs';
import { loadAppInformation } from '../scripts/lib/app-information.mjs';
import { loadStandalone } from '../scripts/lib/standalone.mjs';
import { loadNotFoundTemplate } from '../scripts/lib/not-found-page.mjs';
import { firstPageScript } from '../scripts/lib/composite-theme.mjs';

const registry = await loadAppsRegistry();
const dist = join(repoRoot, 'dist');
const sites = join(repoRoot, SITES_DIR);
const MOVED = ['musclemap', 'seedseg', 'carotid-flow'];
const TEXT = new Set(['.html', '.js', '.mjs', '.css']);
const ATTRIBUTE = /\b(?:src|href)=["']([^"']+)["']/g;
const LITERAL = /(['"`])((?:\.\.?\/|\/)[^'"`\s]*)\1/g;

async function walk(directory, files = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, files);
    else files.push(path);
  }
  return files;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Paths a page or module names relative to itself or the site root. Many bundled
// strings only look like paths (Emscripten's /dev/stdin), so a path counts when
// it names a file of the all-app assembly.
function references(source, file) {
  const pattern = extname(file) === '.html' ? ATTRIBUTE : LITERAL;
  return [...source.matchAll(pattern)]
    .map((match) => match[pattern === ATTRIBUTE ? 1 : 2])
    .filter((reference) => !/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(reference))
    .map((reference) => reference.split(/[?#]/)[0])
    .filter(Boolean);
}

function resultFormats(html) {
  const formats = html.match(/data-catalog-inputs="([^"]*)"/)?.[1];
  return new Set(formats?.split(' '));
}

test('the all-app assembly offers result links for every supported input format', async () => {
  const inputs = new Set(registry.apps.flatMap(app => app.inputs));
  for (const app of registry.apps) {
    const html = await readFile(join(dist, app.path, 'index.html'), 'utf8');
    assert.deepEqual(resultFormats(html), inputs, app.id);
  }
});

for (const catalog of registry.site.catalogs) {
  const site = join(sites, catalog.id);
  const apps = catalogApps(registry, catalog);
  const primary = catalog.host === registry.site.domain;

  test(`${catalog.host} holds exactly the apps of catalogue ${catalog.id}`, async () => {
    const directories = (await readdir(site, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map(({ name }) => name);
    const shared = ['_runtime', 'fonts', 'shell-adapters', ...(primary ? ['surf'] : [])];
    assert.deepEqual(directories.sort(), [...shared, ...apps.map(({ path }) => path)].sort());
    const standalone = JSON.parse(await readFile(join(site, 'standalone.json'), 'utf8'));
    assert.deepEqual(Object.keys(standalone.apps).sort(), apps.map(({ id }) => id).sort());
    const landing = await readFile(join(site, 'index.html'), 'utf8');
    const listed = new Set([...landing.matchAll(/data-app-id="([^"]+)"/g)].map((match) => match[1]));
    assert.deepEqual([...listed].sort(), apps.map(({ id }) => id).sort());
    const report = JSON.parse(await readFile(join(site, 'analytics.json'), 'utf8'));
    assert.deepEqual(report.apps.map(({ id }) => id).sort(), apps.map(({ id }) => id).sort());
    const catalogJson = JSON.parse(await readFile(join(site, 'catalog.json'), 'utf8'));
    assert.equal(catalogJson.schemaVersion, 1);
    assert.equal(catalogJson.catalog.id, catalog.id);
    assert.equal(catalogJson.catalog.host, catalog.host);
    assert.deepEqual(catalogJson.apps.map(({ id }) => id).sort(), apps.map(({ id }) => id).sort());
    for (const entry of catalogJson.apps) {
      assert.equal('support_status' in entry, false, `${catalog.host} catalog.json must omit support_status`);
      assert.equal('experimental' in entry, false, `${catalog.host} catalog.json must omit experimental`);
      assert.match(entry.url, new RegExp(`^https://${catalog.host.replaceAll('.', '\\.')}/[a-z0-9-]+/$`));
    }
  });

  test(`${catalog.host} serves every runtime family its files reference, and no other`, async () => {
    const families = await runtimeClosure(site, await walk(site));
    const served = [];
    for (const name of await readdir(join(site, '_runtime'))) {
      for (const version of await readdir(join(site, '_runtime', name))) served.push(join(site, '_runtime', name, version));
    }
    assert.deepEqual(served.sort(), families);
  });

  test(`${catalog.host} keeps every reference that resolves in the all-app assembly`, async () => {
    const missing = new Set();
    for (const file of (await walk(site)).filter((path) => TEXT.has(extname(path)))) {
      const path = relative(site, file);
      const own = path.includes(sep) ? join(site, path.split(sep)[0]) : site;
      for (const reference of references(await readFile(file, 'utf8'), file)) {
        const target = reference.startsWith('/') ? join(site, reference) : resolve(dirname(file), reference);
        if (target.startsWith(own + sep) && own !== site) continue;
        const counterpart = join(dist, relative(site, target));
        if (await exists(counterpart) && !await exists(target)) missing.add(`${path} -> ${reference}`);
      }
    }
    assert.deepEqual([...missing], []);
  });

  test(`${catalog.host} scopes handoffs and result links to apps on the same host`, async () => {
    const ids = apps.map(({ id }) => id);
    const inputs = new Set(apps.flatMap(app => app.inputs));
    for (const app of apps) {
      const html = await readFile(join(site, app.path, 'index.html'), 'utf8');
      assert.deepEqual(resultFormats(html), inputs, app.id);
      const payload = JSON.parse(html.match(/data-neurodesk-app-information>([\s\S]*?)<\/script>/)[1]);
      for (const entry of payload.catalog) assert.ok(ids.includes(entry.id), `${app.id} offers ${entry.id}, which ${catalog.host} does not serve`);
      const targets = apps.filter(other => other.id !== app.id && other.result_inputs && other.support_status !== 'retired');
      assert.deepEqual(payload.resultTargets, targets.map(other => ({
        path: other.path, title: other.title, formats: other.result_inputs,
      })).sort((a, b) => a.title.localeCompare(b.title, 'en')), `${catalog.host}/${app.path}`);
      assert.match(html, new RegExp(`data-app-url="https://${catalog.host.replaceAll('.', '\\.')}/${app.path}/"`));
      assert.match(html, new RegExp(`data-brand-name="${catalog.brand.name}"`));
      assert.match(html, new RegExp(`<html\\b[^>]*\\sdata-neurodesk-catalog="${catalog.id}"`));
    }
  });

  test(`${catalog.host} app pages name their home page as canonical`, async () => {
    for (const app of apps) {
      const html = await readFile(join(site, app.path, 'index.html'), 'utf8');
      const canonical = [...html.matchAll(/<link\b[^>]*\brel="canonical"[^>]*>/g)].map(([tag]) => tag);
      assert.deepEqual(canonical, [`<link rel="canonical" href="${appUrl(registry, app)}">`], `${catalog.id}/${app.path}`);
    }
  });

  test(`${catalog.host} offers the apps of other catalogues when a search finds none here`, async () => {
    const landing = await readFile(join(site, 'index.html'), 'utf8');
    const served = new Set(apps.map(({ id }) => id));
    const expected = registry.apps.filter(({ id }) => !served.has(id)).map(({ id }) => id);
    const path = join(site, 'elsewhere.json');
    assert.doesNotMatch(landing, /elsewhere-apps/);
    assert.equal(landing.includes('id="elsewhere"'), expected.length > 0);
    assert.equal(await exists(path), expected.length > 0);
    if (!expected.length) return;
    const elsewhere = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(elsewhere.map(({ id }) => id), expected);
    for (const entry of elsewhere) assert.equal(entry.url, appUrl(registry, registry.apps.find(({ id }) => id === entry.id)));
  });
}

test('the neurodesk DICOM View menu leaves out the apps that moved to mskapps.sciget.org', async () => {
  const html = await readFile(join(sites, 'neuro', 'dicomview', 'index.html'), 'utf8');
  const { catalog } = JSON.parse(html.match(/data-neurodesk-app-information>([\s\S]*?)<\/script>/)[1]);
  const offered = catalog.map(({ id }) => id);
  for (const moved of MOVED) assert.ok(!offered.includes(moved), `DICOM View must not offer ${moved}`);
  assert.ok(offered.includes('white-matter-lesions'));
});

test('webapps.neurodesk.org redirects the moved apps to mskapps.sciget.org', async () => {
  for (const moved of MOVED) assert.equal(await exists(join(sites, 'neuro', moved)), false, `${moved} is not served from neuro`);
  const page = await readFile(join(sites, 'neuro', '404.html'), 'utf8');
  const routes = JSON.parse(page.match(/id="moved-apps">([\s\S]*?)<\/script>/)[1]);
  for (const moved of MOVED) assert.equal(routes[moved], `https://mskapps.sciget.org/${moved}`);
  assert.equal(routes.dicom2vid, '/mri2vid');
});

test('every app page of the assembly and of each site runs the theme controller, which installs the WebMCP recorder, before any other script', async () => {
  const pages = [];
  for (const root of [dist, ...registry.site.catalogs.map((catalog) => join(sites, catalog.id))]) {
    for (const { path } of registry.apps) {
      const directory = join(root, path);
      if (!await exists(directory)) continue;
      for (const file of await walk(directory)) {
        if (extname(file) !== '.html') continue;
        const html = await readFile(file, 'utf8');
        if (/data-neurodesk-app-shell(?:\s|=|>)/.test(html)) pages.push([relative(repoRoot, file), html]);
      }
    }
  }
  assert.ok(pages.length >= registry.apps.length, `found ${pages.length} app pages`);
  const late = pages.filter(([, html]) => !/\bdata-neurodesk-theme-controller\b/.test(firstPageScript(html) ?? '')).map(([file, html]) => `${file}: ${firstPageScript(html)}`);
  assert.deepEqual(late, []);
  const unshared = pages.filter(([, html]) => /"\.\/(?:app-theme\.css|theme\.js|app-shell\.js|analytics\.js)"/.test(html)).map(([file]) => file);
  assert.deepEqual(unshared, [], 'hosted app pages must load shared shell assets from the site root');
});

test('the all-app assembly still holds every app the suites are projected from', async () => {
  assert.equal(await exists(join(dist, 'elsewhere.json')), false);
  assert.doesNotMatch(await readFile(join(dist, 'index.html'), 'utf8'), /id="elsewhere/);
  for (const app of registry.apps) assert.ok(await exists(join(dist, app.path, 'index.html')), app.id);
  const html = await readFile(join(dist, 'dicomview', 'index.html'), 'utf8');
  const { catalog } = JSON.parse(html.match(/data-neurodesk-app-information>([\s\S]*?)<\/script>/)[1]);
  for (const moved of MOVED) assert.ok(catalog.some(({ id }) => id === moved), `the all-app DICOM View hands off to ${moved}`);
});

test('the hub holds only the hub page and what it loads', async () => {
  const hub = join(sites, HUB_SITE);
  assert.deepEqual((await readdir(hub)).sort(), ['_headers', 'fonts', 'index.html', 'landing.css', registry.site.hub.brand.logo, registry.site.hub.brand.icon, 'theme.js'].sort());
  const html = await readFile(join(hub, 'index.html'), 'utf8');
  for (const reference of references(html, join(hub, 'index.html'))) assert.ok(await exists(join(hub, reference)), reference);
  for (const catalog of registry.site.catalogs) assert.match(html, new RegExp(`href="https://${catalog.host.replaceAll('.', '\\.')}/"`));
});

test('each host\'s WebMCP origin trial token reaches only its own app pages', async () => {
  for (const catalog of registry.site.catalogs) {
    for (const app of catalogApps(registry, catalog)) {
      const page = await readFile(join(sites, catalog.id, app.path, 'index.html'), 'utf8');
      const tokens = [...page.matchAll(/<meta http-equiv="origin-trial" content="([^"]*)"/g)].map(([, token]) => token);
      assert.deepEqual(tokens, catalog.webmcp_origin_trial ? [catalog.webmcp_origin_trial] : [], `${catalog.host}/${app.path}`);
    }
  }
  for (const app of registry.apps) assert.doesNotMatch(await readFile(join(dist, app.path, 'index.html'), 'utf8'), /origin-trial/, `dist/${app.path}`);
  const catalog = registry.site.catalogs.find(({ id }) => id === 'preclinical');
  const destination = join(process.env.TMPDIR ?? repoRoot, `origin-trial-site-${process.pid}`);
  try {
    const information = await loadAppInformation(registry);
    const standalone = await loadStandalone(registry);
    const notFoundTemplate = await loadNotFoundTemplate(repoRoot);
    const fake = { ...catalog, webmcp_origin_trial: 'RmFrZVRva2VuRm9yVGVzdGluZ09ubHk=' };
    await projectCatalogSite({ repoRoot, siteDist: dist, destination, registry, catalog: fake, information, standalone, notFoundTemplate });
    for (const app of catalogApps(registry, fake)) {
      assert.match(await readFile(join(destination, app.path, 'index.html'), 'utf8'), /<meta http-equiv="origin-trial" content="RmFrZVRva2VuRm9yVGVzdGluZ09ubHk=" data-neurodesk-origin-trial>/, app.path);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
});

test('every catalogue site and app directory ships its license and notice files', async () => {
  const rootLicense = await readFile(join(repoRoot, 'LICENSE'), 'utf8');
  const rootLicensesMd = await readFile(join(repoRoot, 'LICENSES.md'), 'utf8');
  for (const catalog of registry.site.catalogs) {
    const site = join(sites, catalog.id);
    assert.equal(await readFile(join(site, 'LICENSE'), 'utf8'), rootLicense, `${catalog.host}/LICENSE`);
    assert.equal(await readFile(join(site, 'LICENSES.md'), 'utf8'), rootLicensesMd, `${catalog.host}/LICENSES.md`);
    for (const app of catalogApps(registry, catalog)) {
      assert.ok((await stat(join(site, app.path, 'LICENSE'))).isFile(), `${catalog.host}/${app.path}/LICENSE`);
    }
  }
  // Independent spot-checks for copyleft, multi-license, and non-commercial apps.
  const neuroSite = join(sites, 'neuro');
  for (const rel of [
    'easy-mp2rage/LICENSE',
    'easy-mp2rage/NOTICE',
    'easy-mp2rage/CORRESPONDING-SOURCE.txt',
    'fastprep/LICENSE',
    'fastprep/NOTICE',
    'fastprep/CORRESPONDING-SOURCE.txt',
    'fastprep/licenses/fastprep-package/LICENSE',
    'fastprep/licenses/sdc/LICENSE',
    'fastprep/licenses/niivue-meica/LICENSE',
    'fastprep/licenses/niivue-meica/NOTICE',
    'fastprep/licenses/niivue-niimath/LICENSE',
    'fastprep/licenses/onnxruntime-web/LICENSE',
    'dwicorrect/LICENSE',
    'dwicorrect/NOTICE',
    'dwicorrect/CORRESPONDING-SOURCE.txt',
    'dwicorrect/licenses/shoreline/LICENSE',
    'dwicorrect/licenses/shoreline/NOTICE',
    'dwicorrect/licenses/sdc/LICENSE',
    'me-ica/LICENSE',
    'me-ica/NOTICE',
    'me-ica/CORRESPONDING-SOURCE.txt',
    'me-ica/licenses/niivue-niivue/LICENSE',
    'sct/LICENSE',
    'sct/NOTICE',
    'sct/CORRESPONDING-SOURCE.txt',
    'sct/licenses/sct/LICENSE',
    'sct/licenses/sct/GPL-3.0-LICENSE',
    'dwi2trx/LICENSE',
    'dwi2trx/NOTICE',
    'dwi2trx/licenses/gpu-streamlines/LICENSE',
    'niimath/LICENSE',
    'niimath/licenses/niimath-package/LICENSE',
    'syncro/licenses/greedy/NOTICE',
    'syncro/licenses/synthsr/NOTICE',
    'openads/LICENSE',
    'openads/NOTICE',
  ]) {
    assert.ok((await stat(join(neuroSite, rel))).isFile(), `expected staged file in neuro site: ${rel}`);
  }
});
