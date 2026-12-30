import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { appInformationPayload, loadAppInformation } from '../scripts/lib/app-information.mjs';
import { applyAppTheme } from '../scripts/lib/app-theme-dist.mjs';
import { findApp, findCatalog, loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  SHARED_ROOT_DIRECTORIES,
  SHARED_ROOT_FILES,
  hostedThemeOptions,
  projectCatalogSite,
  useSharedSiteAssets,
} from '../scripts/lib/catalog-sites.mjs';
import { injectCompositeTheme } from '../scripts/lib/composite-theme.mjs';
import { disableAnalytics, stripAnalyticsFromHtml } from '../scripts/lib/disable-analytics.mjs';
import { loadNotFoundTemplate } from '../scripts/lib/not-found-page.mjs';
import { loadStandalone } from '../scripts/lib/standalone.mjs';
import { emptyAnalytics } from '../scripts/write-analytics.mjs';

const execFileAsync = promisify(execFile);
const registry = await loadAppsRegistry();
const information = await loadAppInformation(registry);
const standalone = await loadStandalone(registry);

function fakeBrowser() {
  const scripts = [];
  const document = {
    referrer: '',
    createElement: () => ({ dataset: {} }),
    head: { append: (script) => scripts.push(script) },
    querySelector: (selector) => scripts.find((script) => selector.includes(script.dataset.neurodeskGa4)),
  };
  return {
    document,
    scripts,
    window: { location: { href: 'https://webapps.neurodesk.org/niimath/' } },
    navigator: { doNotTrack: '0', webdriver: false },
  };
}

async function importFresh(filePath) {
  return import(`${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`);
}

async function put(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

test('standalone release disables analytics while hosted projection keeps GA4 intact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-standalone-analytics-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const app = findApp(registry, 'niimath');
  const appPackage = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
  const measurementId = registry.site.analytics.measurement_id;
  const distDir = join(root, 'app-dist');
  await mkdir(distDir, { recursive: true });
  await writeFile(
    join(distDir, 'index.html'),
    '<!doctype html><html lang="en"><head><title>niimath</title></head><body><main></main></body></html>',
  );
  await writeFile(join(distDir, 'engine.wasm'), 'mock wasm binary bytes');

  await applyAppTheme({
    app,
    information: appInformationPayload(information, app.id),
    version: appPackage.version,
    measurementId,
    distDir,
    themeFile: join(repoRoot, 'site', 'app-theme.css'),
    themeScriptFile: join(repoRoot, 'site', 'theme.js'),
    shellFile: join(repoRoot, 'site', 'app-shell.js'),
    shellAdaptersDir: join(repoRoot, 'site', 'shell-adapters'),
    analyticsFile: join(repoRoot, 'packages', 'analytics', 'src', 'index.js'),
    iconFile: join(repoRoot, 'site', 'neurodesk-logo.svg'),
  });

  // Positive control: before disabling analytics, the themed dist loads GA4.
  const beforeHtml = await readFile(join(distDir, 'index.html'), 'utf8');
  assert.match(beforeHtml, new RegExp(`data-ga4-measurement-id="${measurementId}"`));
  assert.match(beforeHtml, /data-analytics-href="\.\/analytics\.js"/);
  const beforeModule = await importFresh(join(distDir, 'analytics.js'));
  const beforeBrowser = fakeBrowser();
  assert.deepEqual(beforeModule.initAnalytics(measurementId, beforeBrowser), { enabled: true, reason: 'loaded' });
  assert.equal(beforeBrowser.scripts.length, 1);
  assert.equal(beforeBrowser.scripts[0].src, `https://www.googletagmanager.com/gtag/js?id=${measurementId}`);

  // Hosted site assembly built from the same themed dist keeps GA4 enabled.
  const siteDist = join(root, 'site-dist');
  for (const name of SHARED_ROOT_FILES) {
    if (name === 'analytics.js') {
      await mkdir(siteDist, { recursive: true });
      await cp(join(repoRoot, 'packages', 'analytics', 'src', 'index.js'), join(siteDist, name));
    } else if (SHARED_ROOT_DIRECTORIES.has(name)) {
      await put(siteDist, `${name}/keep.txt`, '');
    } else {
      await put(siteDist, name, '');
    }
  }
  await put(siteDist, 'analytics.json', JSON.stringify(emptyAnalytics(registry)));
  await put(siteDist, 'surf/index.html', '<!doctype html><html><head><title>surf</title></head><body></body></html>');
  await mkdir(join(siteDist, '_runtime'), { recursive: true });
  await cp(distDir, join(siteDist, app.path), { recursive: true });
  await writeFile(
    join(siteDist, app.path, 'index.html'),
    useSharedSiteAssets(injectCompositeTheme(beforeHtml, hostedThemeOptions({
      registry, information, app, version: appPackage.version,
    }))),
  );
  await rm(join(siteDist, app.path, 'analytics.js'), { force: true });

  const catalog = findCatalog(registry, app.catalog);
  const projected = join(root, 'projected-site');
  await projectCatalogSite({
    repoRoot,
    siteDist,
    destination: projected,
    registry: { ...registry, apps: [app] },
    catalog,
    information,
    standalone,
    notFoundTemplate: await loadNotFoundTemplate(repoRoot),
  });

  const hostedHtml = await readFile(join(projected, app.path, 'index.html'), 'utf8');
  assert.match(hostedHtml, new RegExp(`data-ga4-measurement-id="${measurementId}"`));
  assert.match(hostedHtml, /data-analytics-href="\.\.\/analytics\.js"/);
  const hostedLandingHtml = await readFile(join(projected, 'index.html'), 'utf8');
  assert.match(hostedLandingHtml, new RegExp(`name="neurodesk-ga4-measurement-id" content="${measurementId}"`));
  const hostedAnalytics = await importFresh(join(projected, 'analytics.js'));
  const hostedBrowser = fakeBrowser();
  assert.deepEqual(hostedAnalytics.initAnalytics(measurementId, hostedBrowser), { enabled: true, reason: 'loaded' });
  assert.equal(hostedBrowser.scripts.length, 1);
  assert.equal(hostedBrowser.scripts[0].src, `https://www.googletagmanager.com/gtag/js?id=${measurementId}`);

  // Standalone release step disables analytics in the app bundle without invalidating binary cache hashes.
  await execFileAsync(process.execPath, [
    join(repoRoot, 'scripts', 'disable-analytics.mjs'),
    '--app', app.id,
    '--out', distDir,
  ], { cwd: repoRoot });

  const afterHtml = await readFile(join(distDir, 'index.html'), 'utf8');
  assert.doesNotMatch(afterHtml, /data-ga4-measurement-id/i);
  assert.ok(!afterHtml.includes(measurementId), 'standalone index.html must not carry the GA4 measurement id');
  assert.match(afterHtml, /data-analytics-href="\.\/analytics\.js"/);

  const afterModule = await importFresh(join(distDir, 'analytics.js'));
  assert.equal(afterModule.isTrackingAllowed(), false);
  const afterBrowser = fakeBrowser();
  const afterResult = afterModule.initAnalytics(measurementId, afterBrowser);
  assert.deepEqual(afterResult, { enabled: false, reason: 'standalone' });
  assert.equal(Object.isFrozen(afterResult), true);
  assert.equal(afterBrowser.scripts.length, 0);
  assert.equal(afterBrowser.window.dataLayer, undefined);

  const manifestMatch = afterHtml.match(/name="neurodesk-runtime-manifest"\s+content="\.\/(runtime-cache-manifest\.[a-f0-9]{64}\.json)"/);
  assert.ok(manifestMatch, 'runtime cache manifest meta tag stays intact');
  assert.ok(beforeHtml.includes(manifestMatch[0]), 'standalone export keeps the same content-addressed manifest');
  assert.match(afterHtml, /<script src="\.\/coi-serviceworker\.js"[^>]*><\/script>/);
  const manifest = JSON.parse(await readFile(join(distDir, manifestMatch[1]), 'utf8'));
  assert.equal(manifest.assets.length, 1);
  for (const asset of manifest.assets) {
    const filePath = join(distDir, asset.url);
    const bytes = await readFile(filePath);
    assert.equal(bytes.length, asset.bytes);
    assert.equal((await stat(filePath)).size, asset.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256);
  }
});

test('tracker stripping follows HTML character references in script URLs', () => {
  const html = [
    '<script src="https&colon;//www.googletagmanager.com/gtag/js"></script>',
    '<script src="ht&Tab;tps&colon;&sol;&sol;www&period;google-analytics&period;com/analytics.js"></script>',
    '<script src="//www.google&shy;tag&ZeroWidthSpace;manager.com/gtag/js"></script>',
    '<script src="https&amp;colon;//www.googletagmanager.com/local.js"></script>',
  ].join('');
  const url = 'https://bundle.invalid/';
  const sources = (markup) => [...new JSDOM(markup, { url }).window.document.scripts].map((el) => el.src);
  const local = 'https://bundle.invalid/https&colon;//www.googletagmanager.com/local.js';
  assert.deepEqual(sources(html), [
    'https://www.googletagmanager.com/gtag/js',
    'https://www.google-analytics.com/analytics.js',
    'https://www.googletagmanager.com/gtag/js',
    local,
  ]);
  assert.deepEqual(sources(stripAnalyticsFromHtml(html)), [local]);
});

test('tracker stripping accounts for HTTP and HTTPS hosting when a scheme lacks //', () => {
  for (const [documentScheme, trackerScheme] of [['http', 'https'], ['https', 'http']]) {
    const url = `${documentScheme}://bundle.invalid/`;
    const tracker = `${trackerScheme}://www.googletagmanager.com/gtag/js`;
    for (const separator of ['', '/', '\\']) {
      const prefix = `${trackerScheme}:${separator}www.googletagmanager.com/`;
      for (const [base, src] of [['', `${prefix}gtag/js`], [`<base href="${prefix}">`, 'gtag/js']]) {
        const html = `${base}<script src="${src}"></script>`;
        const { document } = new JSDOM(html, { url }).window;
        assert.equal(document.scripts[0].src, tracker, html);
        assert.equal(stripAnalyticsFromHtml(html), base, html);
      }
    }
  }
});

test('Unicode before mixed-case base, meta and script tags preserves their source offsets', () => {
  const prefix = '<title>İstanbul</title><BaSe href="https://www.googletagmanager.com/">';
  const suffix = '<p>İ</p>';
  const html = prefix
    + '<MeTa name="neurodesk-ga4-measurement-id" content="G-TEST">'
    + '<ScRiPt src="gtag/js">/* İ */</sCrIpT>'
    + suffix;
  const { document } = new JSDOM(html, { url: 'https://bundle.invalid/' }).window;
  assert.equal(document.scripts[0].src, 'https://www.googletagmanager.com/gtag/js');
  assert.equal(document.querySelector('meta').content, 'G-TEST');
  assert.equal(stripAnalyticsFromHtml(html), prefix + suffix);
});

test('dot and root-relative bases resolve the shell module beside the document', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-dot-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [dir, base] of [['nested', '.'], ['a+b@c', '/a+b@c/']]) {
    const html = `<base href="${base}"><script data-neurodesk-app-shell data-analytics-href="./analytics.js"></script>`;
    const { document } = new JSDOM(html, { url: `https://bundle.invalid/${dir}/index.html` }).window;
    const target = new URL(document.scripts[0].dataset.analyticsHref, document.baseURI);
    assert.equal(target.href, `https://bundle.invalid/${dir}/analytics.js`);
    await put(root, `${dir}/index.html`, html);
    await put(root, `${dir}/analytics.js`, '');
  }
  assert.equal((await disableAnalytics(root, { requireAnalyticsFile: true })).analyticsFiles, 2);
});

test('shell validation rejects URL controls before trimming and checks both resolved origins', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-unsafe-url-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(root, 'analytics.js', '');
  for (const [base, href, expected] of [
    ['/&#9;/evil.example/', './analytics.js', 'https://evil.example/analytics.js'],
    ['/&Tab;/evil.example/', './analytics.js', 'https://evil.example/analytics.js'],
    ['&#1;//evil.example/', './analytics.js', 'https://evil.example/analytics.js'],
    [null, '&#1;//evil.example/analytics.js', 'https://evil.example/analytics.js'],
    ['&NewLine;./', './analytics.js', 'https://bundle.invalid/analytics.js'],
    ['./', './analytics.js&#13;', 'https://bundle.invalid/analytics.js'],
    [null, '\t./analytics.js', 'https://bundle.invalid/analytics.js'],
    ['/', './analytics.js?v=&#10', 'https://bundle.invalid/analytics.js?v='],
  ]) {
    const html = (base === null ? '' : `<base href="${base}">`)
      + `<script data-neurodesk-app-shell data-analytics-href="${href}"></script>`;
    const { document } = new JSDOM(html, { url: 'https://bundle.invalid/index.html' }).window;
    assert.equal(new URL(document.scripts[0].dataset.analyticsHref, document.baseURI).href, expected, html);
    await put(root, 'index.html', html);
    await assert.rejects(disableAnalytics(root), /unsupported (?:<base href|data-analytics-href)/, html);
  }
});

test('disableAnalytics strips external analytics tags and rejects unstubbed or escaping references', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-disable-analytics-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bundle = join(root, 'bundle');
  await put(bundle, 'analytics.js', 'export function initAnalytics() { throw new Error("should be replaced"); }');
  await put(bundle, 'index.html', [
    '<!doctype html><html><head>',
    '  <meta name = "neurodesk-ga4-measurement-id" content="G-4Z9774J59Y">',
    '  <script async src="https://www.googletagmanager.com/gtag/js?id=G-4Z9774J59Y"></script>',
    '  <script src = "https://www.googletagmanager.com/gtag/js"></script>',
    '  <script data-src="local" src="https://static.cloudflareinsights.com/beacon.min.js"></script>',
    '  <script src="https://www.googletagmanager.com/gtag/js?id=G-4Z9774J59Y"></script\t\n bar>',
    '  <scr<script src="https://www.googletagmanager.com/gtag/js?id=G-4Z9774J59Y"></script>ipt src="https://www.googletagmanager.com/gtag/js?id=G-4Z9774J59Y"></script>',
    '  <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\'{"token":"x"}\'></script>',
    '  <script type="module" src="./app.js?ref=google-analytics"></script>',
    '  <script data-src="https://www.googletagmanager.com/gtag/js" src="./local.js"></script>',
    '</head><body></body></html>',
  ].join('\n'));
  await put(bundle, 'nested/page.html', [
    '<!doctype html><html><head>',
    '  <base href="/nested/" />',
    '  <script type="module" src="../app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id = "G-4Z9774J59Y" data-analytics-href="../analytics.js"></script>',
    '</head><body></body></html>',
  ].join('\n'));

  const summary = await disableAnalytics(bundle, { reason: 'offline', requireAnalyticsFile: true });
  assert.deepEqual(summary, { analyticsFiles: 1, htmlFiles: 2, strippedHtmlFiles: 2 });

  const rootHtml = await readFile(join(bundle, 'index.html'), 'utf8');
  assert.doesNotMatch(rootHtml, /neurodesk-ga4-measurement-id|G-4Z9774J59Y|cloudflareinsights/i);
  const rootScripts = [...new JSDOM(rootHtml).window.document.querySelectorAll('script')].map((el) => el.getAttribute('src'));
  assert.deepEqual(rootScripts, ['./app.js?ref=google-analytics', './local.js']);
  assert.match(rootHtml, /<script data-src="https:\/\/www\.googletagmanager\.com\/gtag\/js" src="\.\/local\.js"><\/script>/);

  const nestedHtml = await readFile(join(bundle, 'nested/page.html'), 'utf8');
  assert.doesNotMatch(nestedHtml, /data-ga4-measurement-id|G-4Z9774J59Y/i);
  assert.match(nestedHtml, /data-analytics-href="\.\.\/analytics\.js"/);

  // Standalone single-app bundle mounted at a subpath (like dicompare's <base href="/dicompare/">)
  // accepts ./analytics.js with query/fragment and rejects ../analytics.js escaping the mount.
  const dicompareStandalone = join(root, 'dicompare-standalone');
  await put(dicompareStandalone, 'analytics.js', 'export function initAnalytics() {}');
  await put(dicompareStandalone, 'index.html', [
    '<!doctype html><html><head>',
    '  <base href="/dicompare/" />',
    '  <script type="module" src="./app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id="G-4Z9774J59Y" data-analytics-href="./analytics.js?v=2#frag"></script>',
    '</head><body></body></html>',
  ].join('\n'));
  await disableAnalytics(dicompareStandalone, { reason: 'standalone', requireAnalyticsFile: true });
  const dicompareHtml = await readFile(join(dicompareStandalone, 'index.html'), 'utf8');
  assert.doesNotMatch(dicompareHtml, /data-ga4-measurement-id|G-4Z9774J59Y/i);

  const stub = await importFresh(join(bundle, 'analytics.js'));
  assert.deepEqual(stub.initAnalytics('G-4Z9774J59Y'), { enabled: false, reason: 'offline' });

  // Missing analytics.js fails when required.
  const emptyDir = join(root, 'empty');
  await put(emptyDir, 'index.html', '<!doctype html><html><head></head><body></body></html>');
  await assert.rejects(disableAnalytics(emptyDir, { requireAnalyticsFile: true }), /No analytics\.js found/);

  // External, root-relative, escaping, non-stubbed, missing data-analytics-href, or bad <base href> fails closed.
  for (const [label, head] of [
    ['external url', '<script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="https://example.test/analytics.js"></script>'],
    ['root-relative', '<script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="/analytics.js"></script>'],
    ['escaping', '<script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="../outside/analytics.js"></script>'],
    ['non-stubbed target', '<script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="./other.js"></script>'],
    ['missing attr', '<script type="module" src="./app-shell.js" data-neurodesk-app-shell></script>'],
    ['external base', '<base href="https://evil.example/"><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="./analytics.js?v=2#fragment"></script>'],
    ['protocol-relative base', '<base href="//evil.example/"><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="./analytics.js"></script>'],
    ['escaping relative base', '<base href="../outside/"><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="./analytics.js"></script>'],
    ['escaping mount base', '<base href="/dicompare/"><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="../analytics.js"></script>'],
    ['traversal root base', '<base href="/dicompare/../../"><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-analytics-href="./analytics.js"></script>'],
  ]) {
    const bad = join(root, label.replaceAll(' ', '-'));
    await put(bad, 'analytics.js', 'export function initAnalytics() {}');
    await put(bad, 'other.js', 'export function initAnalytics() {}');
    await put(bad, 'index.html', `<!doctype html><html><head>${head}</head><body></body></html>`);
    await assert.rejects(disableAnalytics(bad, { requireAnalyticsFile: true }), /data-analytics-href|<base href/, label);
  }

  // Symlinked analytics.js fails closed on platforms that permit unprivileged symlinks.
  if (process.platform !== 'win32') {
    const symDir = join(root, 'symlink-bundle');
    await mkdir(symDir, { recursive: true });
    await put(root, 'target-analytics.js', 'export function initAnalytics() {}');
    await symlink(join(root, 'target-analytics.js'), join(symDir, 'analytics.js'));
    await assert.rejects(disableAnalytics(symDir, { requireAnalyticsFile: true }), /Refusing to follow symlink/);
  }
});
