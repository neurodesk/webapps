// The course runs one standalone app at /, independently of catalogue releases.
// Run after building Code Rover with WEBAPPS_BASE_PATH=/.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
  siteTitle: 'ENGG1001 · SciGet',
  url, canonical: url,
  iconHref: './' + hub.brand.icon,
  moreAppsHref: 'https://' + hub.host + '/',
});
const source = 'https://github.com/neurodesk/webapps/tree/deploy/engg1001/apps/code-rover';
await mkdir(output, { recursive: true });
await cp(join(dir, 'dist'), root, { recursive: true });
await cp(join(repoRoot, 'site', hub.brand.icon), join(root, hub.brand.icon));
await writeFile(join(root, 'index.html'), page.replace(/data-source-href="[^"]*"/, 'data-source-href="' + source + '"'));
// This classroom site has no need for the catalogue's page-view tracking.
await writeFile(join(root, 'analytics.js'), 'export function initAnalytics() { return { enabled: false }; }\n');
await writeFile(join(root, '404.html'), '<!doctype html><html lang="en"><meta charset="utf-8"><title>ENGG1001</title><h1>Page not found</h1><a href="/">Open Code Rover</a></html>\n');
await writeFile(join(output, site + '.wrangler.json'), JSON.stringify(workerConfig(host, site), null, 2) + '\n');
