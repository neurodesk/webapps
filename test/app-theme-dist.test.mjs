import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { applyAppTheme } from '../scripts/lib/app-theme-dist.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { injectCompositeTheme } from '../scripts/lib/composite-theme.mjs';
import { useSharedSiteAssets } from '../scripts/lib/catalog-sites.mjs';
import { buildShellAssets, minifyRuntimeComponents } from '../scripts/lib/shell-assets.mjs';
import { COMPUTE_SHELL_COMPONENTS, SHELL_COMPONENTS, SHELL_ENTRIES, stageStandaloneAssets } from '../scripts/lib/standalone.mjs';

test('split shell entries and minified runtime modules keep the same public API', async t => {
  const dist = await mkdtemp(join(tmpdir(), 'neurodesk-components-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  const runtime = join(dist, '_runtime/webapp-components/fixture/src');
  const modules = [...SHELL_COMPONENTS, ...COMPUTE_SHELL_COMPONENTS];
  for (const name of modules) {
    await cp(join(repoRoot, 'packages/components/src', name), join(runtime, name));
  }
  await minifyRuntimeComponents(dist, modules);
  await stageStandaloneAssets(dist);
  for (const name of [...SHELL_ENTRIES, ...COMPUTE_SHELL_COMPONENTS]) {
    const entry = join(dist, 'shell-adapters/components', name);
    if (name.endsWith('.css')) {
      assert.equal(await readFile(entry, 'utf8'), await readFile(join(runtime, name), 'utf8'));
      continue;
    }
    const bundled = await import(pathToFileURL(entry));
    const individual = await import(pathToFileURL(join(runtime, name)));
    assert.deepEqual(Object.keys(bundled), Object.keys(individual), name);
  }
});

async function packagedShell(t) {
  const dist = await mkdtemp(join(tmpdir(), 'neurodesk-shell-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  const site = join(repoRoot, 'site');
  await buildShellAssets(dist, {
    themeFile: join(site, 'app-theme.css'),
    themeScriptFile: join(site, 'theme.js'),
    shellFile: join(site, 'app-shell.js'),
    extraEntries: [
      { in: join(site, 'landing.js'), out: 'landing' },
      { in: join(site, 'landing.css'), out: 'landing' },
    ],
  });
  const shell = await readFile(join(dist, 'app-shell.js'), 'utf8');
  assert.doesNotMatch(shell, /shell-adapters\/index\.js/);
  assert.match(await readFile(join(dist, 'landing.js'), 'utf8'), /from\s*["']\.\/analytics\.js["']/);
  for (const name of ['app-theme.css', 'theme.js', 'app-shell.js', 'landing.js', 'landing.css']) {
    assert.ok((await readFile(join(dist, name))).length < (await readFile(join(site, name))).length, name);
  }
  // JSDOM runs the built adapter and shell. Intercept the browser's dynamic imports.
  return ({ hash = '', head = '', idle = true } = {}) => {
    const html = injectCompositeTheme(`<html><head>${head}</head>
      <body><header></header><div id="controls"></div><div id="viewer"></div></body></html>`, {
      appId: 'example', shell: 'static-html', title: 'Example', description: 'A test app', version: '1.0', measurementId: 'G-TEST',
    });
    const { window } = new JSDOM(html, {
      url: 'https://apps.test/catalog/example/index.html' + hash, runScripts: 'outside-only',
    });
    t.after(() => window.close());
    const imports = [];
    const frames = [];
    const tasks = [];
    window.loadModule = async url => {
      imports.push(new URL(url).pathname);
      return { initAnalytics() {}, bindPageDrop() {}, bindMemoryCrashMonitor() {}, sweepHandoffs() {}, receiveHandoff() {} };
    };
    window.requestAnimationFrame = callback => frames.push(callback);
    if (idle) window.requestIdleCallback = (callback, options) => tasks.push({ callback, delay: options.timeout });
    else window.setTimeout = (callback, delay) => tasks.push({ callback, delay });
    window.eval(shell.replaceAll('import(', 'loadModule('));
    return { window, imports, frames, tasks };
  };
}

test('packaged shell receives only handoff links and retires only its own obsolete worker at idle', async t => {
  const open = await packagedShell(t);
  const { window, imports, tasks } = open();
  const scope = 'https://apps.test/catalog/example/';
  const removed = [];
  const worker = { scriptURL: scope + 'coi-serviceworker.js' };
  const registrations = [
    { scope, active: worker },
    { scope, active: { scriptURL: scope + 'other.js' } },
    { scope: scope + 'child/', waiting: worker },
    { scope: 'https://apps.test/catalog/other/', installing: worker },
  ];
  window.navigator.serviceWorker = {
    getRegistrations: async () => registrations.map((item, index) => ({ ...item, unregister: () => removed.push(index) })),
  };
  assert.equal(imports.some(url => url.includes('/handoff/')), false);
  assert.ok(tasks[0].delay > 0 && tasks[0].delay <= 5000);
  tasks[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removed, [0]);
  assert.deepEqual(imports.filter(url => url.includes('/handoff/')), ['/catalog/shell-adapters/components/handoff/index.js']);

  for (const head of ['<meta name="neurodesk-runtime-manifest">', '<script src="./coi-serviceworker.js"></script>']) {
    const page = open({ hash: '#x=1&handoff=example', head, idle: false });
    assert.ok(page.imports.includes('/catalog/shell-adapters/components/handoff/receive.js'));
    let inspected = false;
    page.window.navigator.serviceWorker = { getRegistrations: async () => { inspected = true; return []; } };
    assert.equal(page.tasks[0].delay, 1000);
    page.tasks[0].callback();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inspected, false);
  }
});

test('packaged shell ignores workspace churn but refits changes to versions, headers and controls', async t => {
  const open = await packagedShell(t);
  const { window, frames } = open();
  const { document } = window;
  const viewer = document.querySelector('#viewer');
  const controls = document.querySelector('#controls');
  viewer.innerHTML = '<div><canvas></canvas></div>';
  controls.textContent = 'Processing';
  controls.firstChild.data = 'Ready';
  await Promise.resolve();
  assert.equal(frames.length, 0);
  controls.innerHTML = '<div><span id="appVersion">2.0</span></div>';
  await Promise.resolve();
  assert.equal(frames.length, 1);
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(document.querySelector('.nd-app-bar__version').textContent, 'v2.0');
  await Promise.resolve();
  while (frames.length) frames.shift()();
  document.querySelector('header').replaceWith(document.createElement('header'));
  await Promise.resolve();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.ok(document.querySelector('header > .nd-app-bar'));
  await Promise.resolve();
  while (frames.length) frames.shift()();
  controls.dataset.neurodeskControl = 'about';
  await Promise.resolve();
  assert.equal(frames.length, 1);
});

test('adds the shared theme to a standalone app distribution', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-app-theme-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const distDir = join(root, 'dist');
  const themeFile = join(root, 'theme.css');
  const themeScriptFile = join(root, 'theme.js');
  const shellFile = join(root, 'app-shell.js');
  const analyticsFile = join(root, 'analytics.js');
  const iconFile = join(root, 'neurodesk-logo.svg');
  await mkdir(distDir);
  await writeFile(
    join(distDir, 'index.html'),
    '<!doctype html><html lang="en"><head><title>App</title></head><body></body></html>',
  );
  await writeFile(join(distDir, 'engine.wasm'), 'final runtime binary');
  await writeFile(themeFile, ':root { --neurodesk-primary: #6aa329; }');
  await mkdir(join(root, 'fonts'));
  await writeFile(themeScriptFile, '/* shared theme controller */ window.themeReady = true;');
  await writeFile(shellFile, '/* shared app shell */ window.shellReady = true;');
  await writeFile(analyticsFile, '/* page-view analytics */');
  await writeFile(iconFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

  await applyAppTheme({
    app: {
      id: 'example-app',
      title: 'Example App',
      description: 'An example scientific app.',
    },
    version: '1.2.3',
    measurementId: 'G-4Z9774J59Y',
    distDir,
    themeFile,
    themeScriptFile,
    shellFile,
    analyticsFile,
    iconFile,
  });

  const themedHtml = await readFile(join(distDir, 'index.html'), 'utf8');
  const manifestName = themedHtml.match(/content="\.\/(runtime-cache-manifest\.[a-f0-9]{64}\.json)"/)[1];
  const manifest = JSON.parse(await readFile(join(distDir, manifestName), 'utf8'));
  assert.equal(manifest.assets[0].url, './engine.wasm');
  assert.equal(manifest.assets[0].bytes, 20);
  const html = await readFile(join(distDir, 'index.html'), 'utf8');
  assert.match(html, /src="\.\/coi-serviceworker\.js"/);
  assert.ok(html.indexOf('data-neurodesk-theme-controller') < html.indexOf('coi-serviceworker.js'));
  assert.match(html, /<html data-neurodesk-app="example-app" data-neurodesk-shell="static-html" data-neurodesk-theme="dark" lang="en">/);
  assert.match(html, /href="\.\/app-theme\.css" data-neurodesk-app-theme/);
  assert.match(html, /src="\.\/theme\.js" data-neurodesk-theme-controller/);
  assert.match(html, /src="\.\/app-shell\.js" data-neurodesk-app-shell/);
  assert.match(html, /data-app-title="Example App"/);
  assert.match(html, /data-ga4-measurement-id="G-4Z9774J59Y"/);
  assert.match(html, /<title>Example App \| Neurodesk Webapps<\/title>/);
  assert.match(html, /<meta name="description" content="An example scientific app\.">/);
  assert.match(html, /<meta property="og:title" content="Example App \| Neurodesk Webapps">/);
  assert.doesNotMatch(html, /og:url/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\.\/neurodesk-logo\.svg" data-neurodesk-app-icon>/);
  assert.equal(
    await readFile(join(distDir, 'neurodesk-logo.svg'), 'utf8'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  );
  assert.equal(
    await readFile(join(distDir, 'app-theme.css'), 'utf8'),
    ':root{--neurodesk-primary: #6aa329}\n',
  );
  assert.equal(await readFile(join(distDir, 'theme.js'), 'utf8'), 'window.themeReady=!0;\n');
  assert.equal(await readFile(join(distDir, 'app-shell.js'), 'utf8'), 'window.shellReady=!0;\n');
  assert.equal(await readFile(join(distDir, 'analytics.js'), 'utf8'), '/* page-view analytics */');
});

test('keeps an app-provided favicon and does not copy the site mark', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-app-theme-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const distDir = join(root, 'dist');
  await mkdir(distDir);
  await writeFile(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><link rel="icon" href="favicon.ico"><title>App</title></head><body></body></html>',
  );
  const files = {};
  for (const name of ['theme.css', 'theme.js', 'app-shell.js', 'analytics.js', 'neurodesk-logo.svg']) {
    files[name] = join(root, name);
    await writeFile(files[name], `/* ${name} */`);
  }
  await mkdir(join(root, 'fonts'));

  await applyAppTheme({
    app: { id: 'example-app', title: 'Example App', description: 'An example scientific app.' },
    version: '1.2.3',
    measurementId: 'G-4Z9774J59Y',
    distDir,
    themeFile: files['theme.css'],
    themeScriptFile: files['theme.js'],
    shellFile: files['app-shell.js'],
    analyticsFile: files['analytics.js'],
    iconFile: files['neurodesk-logo.svg'],
  });

  const html = await readFile(join(distDir, 'index.html'), 'utf8');
  assert.match(html, /<link rel="icon" href="favicon\.ico">/);
  assert.doesNotMatch(html, /data-neurodesk-app-icon|coi-serviceworker|neurodesk-runtime-manifest/);
  await assert.rejects(readFile(join(distDir, 'coi-serviceworker.js')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(distDir, 'neurodesk-logo.svg')), { code: 'ENOENT' });
});

test('composite mode skips standalone theming churn and produces identical hosted HTML', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'neurodesk-composite-fastpath-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const rawHtml = '<!doctype html><html lang="en"><head><title>App</title></head><body><div id="controls"></div><div id="viewer"></div><footer id="status"></footer></body></html>';
  const standaloneDist = join(root, 'standalone');
  const compositeDist = join(root, 'composite');
  await mkdir(standaloneDist);
  await mkdir(compositeDist);
  await writeFile(join(standaloneDist, 'index.html'), rawHtml);
  await writeFile(join(compositeDist, 'index.html'), rawHtml);

  const files = {};
  for (const name of ['theme.css', 'theme.js', 'app-shell.js', 'analytics.js', 'neurodesk-logo.svg']) {
    files[name] = join(root, name);
    await writeFile(files[name], `/* ${name} */`);
  }
  await mkdir(join(root, 'fonts'));

  const app = { id: 'example-app', shell: 'imaging-workspace', title: 'Example App', description: 'An example scientific app.' };
  const common = {
    app,
    version: '1.2.3',
    measurementId: 'G-4Z9774J59Y',
    themeFile: files['theme.css'],
    themeScriptFile: files['theme.js'],
    shellFile: files['app-shell.js'],
    analyticsFile: files['analytics.js'],
    iconFile: files['neurodesk-logo.svg'],
  };

  await applyAppTheme({ ...common, distDir: standaloneDist });
  await applyAppTheme({ ...common, distDir: compositeDist, composite: true });

  // Composite mode does not touch index.html or emit standalone shell copies.
  assert.equal(await readFile(join(compositeDist, 'index.html'), 'utf8'), rawHtml);
  for (const skipped of ['app-theme.css', 'theme.js', 'app-shell.js', 'analytics.js', 'standalone.json', 'automation.schema.json', 'fonts', 'shell-adapters']) {
    await assert.rejects(readFile(join(compositeDist, skipped)), { code: 'ENOENT' }, `composite mode skips ${skipped}`);
  }

  // Hosted composite theming produces byte-identical HTML from both outputs.
  const hostedOpts = {
    appId: app.id,
    shell: app.shell,
    title: app.title,
    description: app.description,
    version: '1.2.3',
    measurementId: 'G-4Z9774J59Y',
    url: 'https://webapps.neurodesk.org/example-app/',
    canonical: 'https://webapps.neurodesk.org/example-app/',
    standaloneHref: './standalone.json',
    componentsHref: './shell-adapters/components/',
    catalogInputs: 'nifti dicom',
  };
  const fromStandalone = useSharedSiteAssets(injectCompositeTheme(await readFile(join(standaloneDist, 'index.html'), 'utf8'), hostedOpts));
  const fromComposite = useSharedSiteAssets(injectCompositeTheme(await readFile(join(compositeDist, 'index.html'), 'utf8'), hostedOpts));
  // Normalize attribute order on the app-shell tag: standalone vs composite inject the exact same attributes.
  const normalizeAttrs = (html) => html.replace(/<script\b[^>]*\bdata-neurodesk-app-shell[^>]*>/, (tag) => {
    const attrs = [...tag.matchAll(/\s+([\w-]+(?:="[^"]*")?)/g)].map(m => m[1]).sort();
    return `<script ${attrs.join(' ')}>`;
  });
  assert.equal(normalizeAttrs(fromComposite), normalizeAttrs(fromStandalone));
});
