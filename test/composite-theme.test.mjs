import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { firstPageScript, injectCompositeTheme } from '../scripts/lib/composite-theme.mjs';
import { neurodeskViteConfig } from '../scripts/lib/vite-app-config.mjs';

const document = '<!doctype html><html lang="en"><head><title>Example</title></head><body></body></html>';
const metadata = {
  appId: 'example-app',
  title: 'Example App',
  description: 'A short explanation.',
  version: '1.2.3',
  measurementId: 'G-4Z9774J59Y',
};

test('injects the hosted app identity, theme, and shared top-bar contract', () => {
  const themed = injectCompositeTheme(document, metadata);

  assert.match(themed, /<html data-neurodesk-app="example-app" data-neurodesk-shell="static-html" data-neurodesk-theme="dark" lang="en">/);
  assert.match(themed, /<script src="\.\.\/theme\.js" data-neurodesk-theme-controller><\/script>/);
  assert.match(themed, /<link rel="stylesheet" href="\.\.\/app-theme\.css" data-neurodesk-app-theme>/);
  assert.match(themed, /src="\.\.\/app-shell\.js" data-neurodesk-app-shell/);
  assert.match(themed, /data-app-title="Example App"/);
  assert.match(themed, /data-app-description="A short explanation\."/);
  assert.match(themed, /data-app-version="1\.2\.3"/);
  assert.match(themed, /<title>Example App \| Neurodesk Webapps<\/title>/);
  assert.match(themed, /<meta name="description" content="A short explanation\.">/);
  assert.match(themed, /<meta property="og:type" content="website">/);
  assert.match(themed, /<meta property="og:title" content="Example App \| Neurodesk Webapps">/);
  assert.match(themed, /<meta property="og:description" content="A short explanation\.">/);
  assert.match(themed, /<meta name="twitter:card" content="summary">/);
  assert.doesNotMatch(themed, /og:url/);
  assert.match(themed, /<link rel="icon" type="image\/svg\+xml" href="\.\.\/neurodesk-logo\.svg" data-neurodesk-app-icon>/);
  assert.match(themed, /data-ga4-measurement-id="G-4Z9774J59Y"/);
  assert.match(themed, /data-analytics-href="\.\.\/analytics\.js"/);
  assert.match(themed, /data-source-href="https:\/\/github\.com\/neurodesk\/webapps\/tree\/main\/apps\/example-app"/);
});

test('theme injection is idempotent', () => {
  const themed = injectCompositeTheme(document, metadata);
  const repeated = injectCompositeTheme(themed, metadata);

  assert.equal(repeated, themed);
  assert.equal((repeated.match(/data-neurodesk-app-theme/g) ?? []).length, 1);
  assert.equal((repeated.match(/data-neurodesk-theme-controller/g) ?? []).length, 1);
  assert.equal((repeated.match(/data-neurodesk-app-shell/g) ?? []).length, 1);
  assert.equal((repeated.match(/data-neurodesk-theme="/g) ?? []).length, 1);
  assert.equal((repeated.match(/<title>/g) ?? []).length, 1);
  assert.equal((repeated.match(/name="description"/g) ?? []).length, 1);
  assert.equal((repeated.match(/property="og:title"/g) ?? []).length, 1);
  assert.equal((repeated.match(/data-neurodesk-app-icon/g) ?? []).length, 1);
});

test('normalizes head metadata from the registry', () => {
  const legacy = [
    '<!doctype html><html lang="en"><head>',
    '  <meta charset="utf-8">',
    '  <title>CALMaR | Co-designed Automated Lesion Mapping</title>',
    '  <meta name="description" content="Stale copy from the app">',
    '  <meta property="og:title" content="Stale share title">',
    '</head><body></body></html>',
  ].join('\n');
  const themed = injectCompositeTheme(legacy, { ...metadata, url: 'https://webapps.neurodesk.org/example/' });

  assert.equal((themed.match(/<title>/g) ?? []).length, 1);
  assert.match(themed, /<title>Example App \| Neurodesk Webapps<\/title>/);
  assert.equal((themed.match(/name="description"/g) ?? []).length, 1);
  assert.match(themed, /<meta name="description" content="A short explanation\.">/);
  assert.doesNotMatch(themed, /Stale/);
  assert.match(themed, /<meta property="og:url" content="https:\/\/webapps\.neurodesk\.org\/example\/">/);
  assert.match(themed, /<meta charset="utf-8">\n {2}<title>/);
  assert.equal(injectCompositeTheme(themed, { ...metadata, url: 'https://webapps.neurodesk.org/example/' }), themed);
});

test('refreshes the shell title and description of an already themed app', () => {
  const themed = injectCompositeTheme('<!doctype html><html><head></head><body></body></html>', { ...metadata, description: 'A stale explanation from a cached build.' });
  const refreshed = injectCompositeTheme(themed, metadata);

  assert.match(refreshed, /data-app-description="A short explanation\."/);
  assert.doesNotMatch(refreshed, /stale explanation/);
  assert.equal(injectCompositeTheme(refreshed, metadata), refreshed);
});

test('theming again for another catalogue replaces every catalogue value', () => {
  const neuro = injectCompositeTheme(document, { ...metadata, url: 'https://webapps.neurodesk.org/example/' });
  const msk = {
    ...metadata,
    measurementId: 'G-OTHER1',
    url: 'https://mskapps.sciget.org/example/',
    siteTitle: 'MSK Webapps',
    brandName: 'SciGet',
    moreAppsLabel: 'More MSK web apps',
    iconHref: '../sciget-icon.svg',
  };
  const themed = injectCompositeTheme(neuro, msk);

  assert.match(themed, /<title>Example App \| MSK Webapps<\/title>/);
  assert.match(themed, /<meta property="og:url" content="https:\/\/mskapps\.sciget\.org\/example\/">/);
  assert.match(themed, /data-ga4-measurement-id="G-OTHER1"/);
  assert.match(themed, /data-app-url="https:\/\/mskapps\.sciget\.org\/example\/"/);
  assert.match(themed, /data-brand-name="SciGet"/);
  assert.match(themed, /data-more-apps-label="More MSK web apps"/);
  assert.match(themed, /<link rel="icon" type="image\/svg\+xml" href="\.\.\/sciget-icon\.svg" data-neurodesk-app-icon>/);
  assert.doesNotMatch(themed, /Neurodesk Webapps|neurodesk\.org|G-4Z9774J59Y|neurodesk-logo/);
  assert.equal(injectCompositeTheme(themed, msk), themed);
});

test('names the hosting catalogue on the page, once, and only when one hosts it', () => {
  const catalogs = (html) => [...html.matchAll(/data-neurodesk-catalog="([^"]*)"/g)].map(([, id]) => id);
  const standalone = injectCompositeTheme(document, metadata);
  assert.deepEqual(catalogs(standalone), []);

  const neuro = injectCompositeTheme(standalone, { ...metadata, catalogId: 'neuro' });
  assert.deepEqual(catalogs(neuro), ['neuro']);
  assert.match(neuro, /<html\b[^>]*\sdata-neurodesk-catalog="neuro"[^>]*>/);

  const microscopy = injectCompositeTheme(neuro, { ...metadata, catalogId: 'microscopy' });
  assert.deepEqual(catalogs(microscopy), ['microscopy']);
  assert.equal(injectCompositeTheme(microscopy, { ...metadata, catalogId: 'microscopy' }), microscopy);
  assert.equal(injectCompositeTheme(document, { ...metadata, catalogId: 'microscopy' }).match(/<html\b[^>]*>/)[0], microscopy.match(/<html\b[^>]*>/)[0]);

  assert.throws(() => injectCompositeTheme(document, { ...metadata, catalogId: '"><script>' }), /Invalid catalog id/);
});

test('marks a SciGet page with its brand, and clears it when Neurodesk hosts the page', () => {
  const html = (themed) => themed.match(/<html\b[^>]*>/)[0];
  const standalone = injectCompositeTheme(document, metadata);
  assert.doesNotMatch(html(standalone), /data-neurodesk-brand/);

  const sciget = injectCompositeTheme(standalone, { ...metadata, catalogId: 'msk', brandTheme: 'sciget' });
  assert.match(html(sciget), /\sdata-neurodesk-brand="sciget"[^>]*>$/);
  assert.equal(injectCompositeTheme(sciget, { ...metadata, catalogId: 'msk', brandTheme: 'sciget' }), sciget);

  const neuro = injectCompositeTheme(sciget, { ...metadata, catalogId: 'neuro' });
  assert.equal(html(neuro), html(injectCompositeTheme(document, { ...metadata, catalogId: 'neuro' })));
});

test('names the canonical page once, and only when given one', () => {
  const home = 'https://webapps.neurodesk.org/example/';
  const shipped = document.replace('</head>', '<link rel="canonical" href="https://example.org/stale/"></head>');
  const neuro = injectCompositeTheme(shipped, { ...metadata, url: home, canonical: home });
  assert.equal((neuro.match(/rel="canonical"/g) ?? []).length, 1);
  assert.match(neuro, /<link rel="canonical" href="https:\/\/webapps\.neurodesk\.org\/example\/">/);
  assert.equal(injectCompositeTheme(neuro, { ...metadata, url: home, canonical: home }), neuro);

  const copy = injectCompositeTheme(neuro, { ...metadata, url: 'https://mskapps.sciget.org/example/', canonical: home });
  assert.equal((copy.match(/rel="canonical"/g) ?? []).length, 1);
  assert.match(copy, /<link rel="canonical" href="https:\/\/webapps\.neurodesk\.org\/example\/">/);
  assert.match(copy, /<meta property="og:url" content="https:\/\/mskapps\.sciget\.org\/example\/">/);

  assert.doesNotMatch(injectCompositeTheme(document, metadata), /rel="canonical"/);
  assert.doesNotMatch(injectCompositeTheme(neuro, metadata), /rel="canonical"/, 'a standalone build names no host');
  assert.throws(() => injectCompositeTheme(document, { ...metadata, canonical: '../example/' }), /canonical must be an absolute/);
});

test('inserts title and metadata when the app ships none', () => {
  const bare = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
  const themed = injectCompositeTheme(bare, metadata);

  assert.match(themed, /<title>Example App \| Neurodesk Webapps<\/title>/);
  assert.match(themed, /<meta name="description" content="A short explanation\.">/);
  assert.equal(injectCompositeTheme(themed, metadata), themed);
});

test('escapes registry copy in the metadata block', () => {
  const themed = injectCompositeTheme(document, { ...metadata, title: 'T1 & B1 <Maps>', description: 'Say "hi"' });

  assert.match(themed, /<title>T1 &amp; B1 &lt;Maps&gt; \| Neurodesk Webapps<\/title>/);
  assert.match(themed, /<meta name="description" content="Say &quot;hi&quot;">/);
  assert.match(themed, /data-app-title="T1 &amp; B1 &lt;Maps&gt;"/);
});

test('keeps an app-provided favicon and drops data: placeholders', () => {
  const branded = document.replace('</head>', '<link rel="icon" type="image/png" href="img/app.png" sizes="64x64"></head>');
  const themedBranded = injectCompositeTheme(branded, metadata);
  assert.match(themedBranded, /href="img\/app\.png"/);
  assert.doesNotMatch(themedBranded, /data-neurodesk-app-icon/);

  const multi = document.replace('</head>', '<link rel="icon" href="/x/favicon.svg" type="image/svg+xml" /><link rel="apple-touch-icon" href="/x/logo192.png" /></head>');
  assert.doesNotMatch(injectCompositeTheme(multi, metadata), /data-neurodesk-app-icon/);

  const placeholder = document.replace('</head>', '<link rel="icon" href="data:," /></head>');
  const themedPlaceholder = injectCompositeTheme(placeholder, metadata);
  assert.doesNotMatch(themedPlaceholder, /data:,/);
  assert.equal((themedPlaceholder.match(/rel="icon"/g) ?? []).length, 1);
  assert.match(themedPlaceholder, /data-neurodesk-app-icon/);
  assert.equal(injectCompositeTheme(themedPlaceholder, metadata), themedPlaceholder);
});

test('adds the controller to an app that already has the shared stylesheet', () => {
  const legacy = document.replace(
    '</head>',
    '<link rel="stylesheet" href="../app-theme.css" data-neurodesk-app-theme></head>',
  );
  const themed = injectCompositeTheme(legacy, metadata);

  assert.match(themed, /data-neurodesk-theme-controller/);
  assert.equal((themed.match(/data-neurodesk-app-theme/g) ?? []).length, 1);
});

test('rejects invalid app ids and incomplete documents', () => {
  assert.throws(() => injectCompositeTheme(document, { ...metadata, appId: 'Not Valid' }), /Invalid app id/);
  assert.throws(() => injectCompositeTheme(document, { ...metadata, title: '' }), /title must be a non-empty string/);
  assert.throws(() => injectCompositeTheme('<html><body></body></html>', metadata), /missing <\/head>/);
  assert.throws(() => injectCompositeTheme(document, { ...metadata, url: 'example/' }), /url must be an absolute/);
});

test('shared Vite development config injects the production shell contract', async () => {
  const config = await neurodeskViteConfig({ appId: 'deface' });
  const plugin = config.plugins.find(({ name }) => name === 'neurodesk-dev-shell');
  const themed = plugin.transformIndexHtml(document);

  assert.equal(plugin.apply, 'serve');
  assert.match(themed, /data-neurodesk-app="deface"/);
  assert.match(themed, /href="@fs\/.*\/site\/app-theme\.css"/);
  assert.match(themed, /src="@fs\/.*\/site\/app-shell\.js"/);
  const pkg = JSON.parse(await readFile(new URL('../apps/deface/package.json', import.meta.url), 'utf8'));
  assert.ok(themed.includes(`data-app-version="${pkg.version}"`));
  assert.match(themed, /data-neurodesk-app-information/);
  assert.match(themed, /lightniing.org/);
  assert.match(themed, /data-analytics-href="data:text\/javascript/);
});

test('the development server serves the automation contract but leaves Vite\'s JSON imports to Vite', async () => {
  const config = await neurodeskViteConfig({ appId: 'deface' });
  const plugin = config.plugins.find(({ name }) => name === 'neurodesk-automation-contract');
  let middleware;
  plugin.configureServer({ middlewares: { use: handler => { middleware = handler; } } });
  const request = url => {
    const response = { headers: {}, body: undefined, setHeader(key, value) { this.headers[key] = value; }, end(body) { this.body = body; } };
    let passed = false;
    middleware({ url }, response, () => { passed = true; });
    return { response, passed };
  };

  const served = request('/automation.json');
  assert.equal(served.passed, false);
  assert.equal(served.response.headers['Content-Type'], 'application/json');
  assert.equal(typeof JSON.parse(served.response.body), 'object');

  const imported = request('/automation.json?import');
  assert.equal(imported.passed, true, 'an import of automation.json must reach Vite, which turns it into a module');
  assert.equal(imported.response.body, undefined);

  assert.equal(request('/index.html').passed, true);
});

test('composite assembly redirects baked standalone controls to shared root assets', () => {
  const standalone = injectCompositeTheme(document, metadata);
  const composite = injectCompositeTheme(standalone, { ...metadata, standaloneHref: '../standalone.json', componentsHref: '../shell-adapters/components/' });
  assert.match(composite, /data-standalone-href="\.\.\/standalone.json"/);
  assert.match(composite, /data-components-href="\.\.\/shell-adapters\/components\/"/);
  assert.equal(injectCompositeTheme(composite, { ...metadata, standaloneHref: '../standalone.json', componentsHref: '../shell-adapters/components/' }), composite);
});

test('a host\'s origin trial token goes into its pages once, and a page themed without one carries none', () => {
  const token = 'RmFrZVRva2VuRm9yVGVzdGluZ09ubHk=';
  const themed = injectCompositeTheme(document, { ...metadata, originTrial: token });
  assert.equal(themed.match(/<meta http-equiv="origin-trial" content="RmFrZVRva2VuRm9yVGVzdGluZ09ubHk=" data-neurodesk-origin-trial>/g)?.length, 1);
  assert.match(themed, /<head>\n {2}<meta http-equiv="origin-trial"/, 'it precedes the scripts');
  assert.equal(injectCompositeTheme(themed, { ...metadata, originTrial: token }), themed);
  assert.doesNotMatch(injectCompositeTheme(themed, metadata), /origin-trial/);
  assert.throws(() => injectCompositeTheme(document, { ...metadata, originTrial: '"><script>' }), /origin trial token/);
});

test('the theme controller, which installs the WebMCP recorder, is the first script of the page, after its metadata', () => {
  const page = '<!doctype html><html><head>\n  <meta charset="utf-8">\n  <script src="./coi-serviceworker.js"></script>\n  <script type="application/json" id="data">{}</script>\n</head><body><script src="runtime.js"></script></body></html>';
  const themed = injectCompositeTheme(page, { ...metadata, originTrial: 'dG9rZW4=' });
  assert.equal(firstPageScript(themed), '<script src="../theme.js" data-neurodesk-theme-controller>');
  assert.ok(themed.indexOf('origin-trial') < themed.indexOf('data-neurodesk-theme-controller'), 'the origin trial token, which exposes the model context, comes first');
  const standalone = injectCompositeTheme(page, { ...metadata, themeHref: './theme.js' }).replace('<head>', '<head>\n  <script>window.early = true;</script>');
  const rethemed = injectCompositeTheme(standalone, metadata);
  assert.equal(firstPageScript(rethemed), '<script src="./theme.js" data-neurodesk-theme-controller>', 'a page themed before moves its controller ahead of a script added since');
  assert.equal((rethemed.match(/data-neurodesk-theme-controller/g) ?? []).length, 1);
  assert.equal(injectCompositeTheme(rethemed, metadata), rethemed);
});

test('an imaging workspace page carries its region classes, so it is laid out before the app bundle runs', () => {
  const page = '<!doctype html><html lang="en"><head><title>Example</title></head><body>'
    + '<header id="controls"></header><main id="viewer" class="app-viewer"></main><footer id="status"></footer></body></html>';
  const themed = injectCompositeTheme(page, { ...metadata, shell: 'imaging-workspace' });

  assert.match(themed, /<header id="controls" class="nd-imaging-controls">/);
  assert.match(themed, /<main id="viewer" class="app-viewer nd-imaging-viewer">/);
  assert.match(themed, /<footer id="status" class="nd-imaging-status">/);
  assert.equal(injectCompositeTheme(themed, { ...metadata, shell: 'imaging-workspace' }), themed);

  assert.doesNotMatch(injectCompositeTheme(page, metadata), /nd-imaging-/, 'other shells keep their own layout');
  const inert = page.replace('<header id="controls">', '<header title="1 > 0" id=\'controls\'>')
    .replace('<body>', '<body><!-- <main id="viewer"> --><template><footer id="status"></footer></template>'
      + '<script>const markup = \'<header id="controls">\';</script>');
  const stamped = injectCompositeTheme(inert, { ...metadata, shell: 'imaging-workspace' });
  assert.match(stamped, /<!-- <main id="viewer"> --><template><footer id="status"><\/footer><\/template>/, 'comments and templates are not markup of the page');
  assert.match(stamped, /const markup = '<header id="controls">';/);
  assert.match(stamped, /<header title="1 > 0" id='controls' class="nd-imaging-controls">/);
  assert.match(stamped, /<footer id="status" class="nd-imaging-status">/);

  const quoted = injectCompositeTheme(page.replace('class="app-viewer"', 'class=\'a"b\''), { ...metadata, shell: 'imaging-workspace' });
  assert.match(quoted, /<main id="viewer" class='a"b nd-imaging-viewer'>/, 'a class keeps its own quotes');
  const nested = page.replace('<header id="controls"></header>', '<template><template></template><header id="controls"></header></template>');
  assert.doesNotMatch(injectCompositeTheme(nested, { ...metadata, shell: 'imaging-workspace' }), /nd-imaging-/, 'a region inside a template is not a region of the page');

  const partial = page.replace(' id="viewer"', ' id="canvas"');
  assert.doesNotMatch(injectCompositeTheme(partial, { ...metadata, shell: 'imaging-workspace' }), /nd-imaging-/, 'a page without all three regions is left to its app');
});

test('localMounts disabled policy stamps both the shell script and html root and clears on re-theme', () => {
  const disabled = injectCompositeTheme(document, { ...metadata, localMounts: 'disabled' });
  assert.match(disabled, /<html [^>]*data-neurodesk-local-mounts="disabled"/);
  assert.match(disabled, /data-neurodesk-app-shell[^>]*data-local-mounts="disabled"/);
  assert.equal(injectCompositeTheme(disabled, { ...metadata, localMounts: 'disabled' }), disabled);

  const enabled = injectCompositeTheme(disabled, metadata);
  assert.doesNotMatch(enabled, /data-neurodesk-local-mounts/);
  assert.doesNotMatch(enabled, /data-local-mounts="disabled"/);
});

test('neurodeskViteConfig applies shared defaults, infers appId from caller path, and wires coiServiceWorker', async () => {
  const standard = await (await import('../apps/achilles-explorer/vite.config.js')).default;
  assert.equal(standard.base, '/achilles-explorer/');
  assert.equal(standard.build.target, 'es2022');
  assert.equal(standard.build.outDir, 'dist');
  assert.equal(standard.build.assetsInlineLimit, 0);
  assert.equal(standard.server.host, '127.0.0.1');
  assert.equal(standard.preview.host, '127.0.0.1');

  const esnext = await (await import('../apps/brkraw/vite.config.js')).default;
  assert.equal(esnext.base, '/brkraw/');
  assert.equal(esnext.build.target, 'esnext');
  assert.equal(esnext.build.outDir, 'dist');
  assert.equal(esnext.build.assetsInlineLimit, 0);

  for (const app of ['fireants', 'lcmodel', 'ants', 'syncro']) {
    const config = await (await import(`../apps/${app}/vite.config.js`)).default;
    assert.ok(config.plugins.some(plugin => plugin.name === 'neurodesk-isolation-fallback'), `${app} auto-enables isolationFallback`);
  }
});
