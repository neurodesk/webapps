// The course serves the app at / and the optional live rooms at /api/class.
// Run after building Code Rover with WEBAPPS_BASE_PATH=/.
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rounds } from '../live/rounds.js';
import { build } from 'esbuild';
import { stageOffline } from './offline.mjs';
import { findApp, loadAppsRegistry, repoRoot } from '../../../scripts/lib/apps-registry.mjs';
import { loadAppInformation } from '../../../scripts/lib/app-information.mjs';
import { hostedThemeOptions, workerConfig } from '../../../scripts/lib/catalog-sites.mjs';
import { injectCompositeTheme } from '../../../scripts/lib/composite-theme.mjs';

const host = 'engg1001.sciget.org';
const site = 'engg1001';
const url = 'https://' + host + '/';
const registry = await loadAppsRegistry();
const app = findApp(registry, 'code-rover');
const { hub } = registry.site;
const dir = join(repoRoot, 'apps', app.id);
const output = join(repoRoot, 'dist-sites');
const root = join(output, site);
const { version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
const html = await readFile(join(dir, 'dist', 'index.html'), 'utf8');
if (!html.includes('src="/assets/') || html.includes('="/code-rover/')) {
  throw new Error('Build the course with WEBAPPS_BASE_PATH=/ before staging.');
}

const page = injectCompositeTheme(html, {
  ...hostedThemeOptions({
    registry, app, version, catalog: hub, siteAppIds: [app.id],
    information: await loadAppInformation(registry),
  }),
  // On the course site the lectures are the product. Code Rover names only
  // the practice app behind them.
  title: 'ENGG1001',
  description: 'Python for engineers: lectures with questions and live code.',
  siteTitle: 'SciGet',
  url, canonical: url,
  iconHref: './' + hub.brand.icon,
  moreAppsHref: 'https://' + hub.host + '/',
});
const source = 'https://github.com/neurodesk/webapps/tree/deploy/engg1001/apps/code-rover';
await mkdir(output, { recursive: true });
// Staging can reuse a previous build directory. Retire the old deck there too.
await rm(join(root, 'ENGG1001.pptx'), { force: true });
await cp(join(dir, 'dist'), root, { recursive: true });
if ((await readdir(root, { recursive: true })).some(name => /\.pp(?:t|s)x?$/i.test(name)))
  throw new Error('Publish lessons inside Code Rover only.');
// Reject any public chunk containing the private ballot bank, including
// dynamically loaded chunks and files left by an earlier local build.
const assets = join(root, 'assets');
for (const name of await readdir(assets, { recursive: true })) {
  if (!/\.(?:m?js|map)$/.test(name)) continue;
  const source = await readFile(join(assets, name), 'utf8');
  if (rounds.some(([question, , , reason]) => source.includes(question) || source.includes(reason))) {
    throw new Error('Private classroom ballot in public asset ' + name);
  }
}
await cp(join(repoRoot, 'site', hub.brand.icon), join(root, hub.brand.icon));
await writeFile(join(root, 'index.html'), page.replace(/data-source-href="[^"]*"/, 'data-source-href="' + source + '"'));
// This classroom site has no need for the catalogue's page-view tracking.
await writeFile(join(root, 'analytics.js'), 'export function initAnalytics() { return { enabled: false }; }\n');
await writeFile(join(root, '404.html'), '<!doctype html><html lang="en"><meta charset="utf-8"><title>ENGG1001</title><h1>Page not found</h1><a href="/">Open Code Rover</a></html>\n');
// Keep the worker outside the public assets directory.
const main = site + '-live.mjs';
await build({
  entryPoints: [join(dir, 'live/worker.js')], bundle: true, format: 'esm', target: 'es2022',
  outfile: join(output, main),
});
const config = workerConfig(host, site);
config.main = main;
config.assets.binding = 'ASSETS';
config.durable_objects = { bindings: [
  { name: 'CLASSROOMS', class_name: 'Classroom' },
  { name: 'LECTURES', class_name: 'LectureRoom' },
] };
config.migrations = [
  { tag: 'engg1001-v1', new_sqlite_classes: ['Classroom'] },
  { tag: 'engg1001-v2', new_sqlite_classes: ['LectureRoom'] },
];
config.triggers = { crons: ['*/15 * * * *'] };
await writeFile(join(output, site + '.wrangler.json'), JSON.stringify(config, null, 2) + '\n');
await stageOffline(root, join(dir, 'dist'));
