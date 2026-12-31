#!/usr/bin/env node
import { stageDicompareRoutes } from './lib/dicompare-routes.mjs';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { loadAppInformation } from './lib/app-information.mjs';
import { renderCatalogJson } from './lib/catalog-json.mjs';
import {
  HUB_SITE,
  SITES_DIR,
  hostedThemeOptions,
  projectCatalogSite,
  projectHubSite,
  useSharedSiteAssets,
  workerConfig,
  workerSites,
} from './lib/catalog-sites.mjs';
import { injectCompositeTheme } from './lib/composite-theme.mjs';
import { renderLandingPage } from './lib/landing-page.mjs';
import { loadNotFoundTemplate, renderNotFoundPage } from './lib/not-found-page.mjs';
import { assembleRuntimeAssetStore } from './lib/runtime-assets.mjs';
import { headersFile } from './lib/vite-app-config.mjs';
import { stageAppLicenses } from './lib/license-staging.mjs';
import { COMPUTE_SHELL_COMPONENTS, SHELL_COMPONENTS, loadStandalone, stageStandaloneAssets } from './lib/standalone.mjs';
import { buildShellAssets, minifyRuntimeComponents } from './lib/shell-assets.mjs';
import { contractJsonSchema } from '../packages/desktop/src/contracts.js';

const registry = await loadAppsRegistry();
const information = await loadAppInformation(registry);
const standalone = await loadStandalone(registry);
// dist/ is the all-app assembly the desktop suite reads; each catalogue's
// deployable site is projected from it into dist-sites/<catalog id>.
const siteDist = join(repoRoot, 'dist');
const sitesDir = join(repoRoot, SITES_DIR);
const notFoundTemplate = await loadNotFoundTemplate(repoRoot);

// Publish the same assembly CI tested on main, with freshly generated analytics.
if (!process.argv.includes('--project-only')) {
  const catalogInputs = [...new Set(registry.apps.flatMap(app => app.inputs))].join(' ');
  // Standalone builds bake these shell assets into each app's dist/. The
  // composite site serves one shared copy at the site root, points every hosted
  // app page at it (`useSharedSiteAssets`), and drops the per-app copies so
  // small catalogues do not blow their duplicate-content budget.
  const sharedSiteAssets = [
    ['analytics.js', join(repoRoot, 'packages', 'analytics', 'src', 'index.js')],
    ['neurodesk-logo.svg', join(repoRoot, 'site', 'neurodesk-logo.svg')],
    ['sciget-logo.svg', join(repoRoot, 'site', 'sciget-logo.svg')],
    ['sciget-icon.svg', join(repoRoot, 'site', 'sciget-icon.svg')],
    ['fonts', join(repoRoot, 'site', 'fonts')],
  ];
  const standaloneCopies = [
    'app-theme.css', 'theme.js', 'app-shell.js', 'shell-adapters',
    ...sharedSiteAssets.map(([name]) => name),
  ];
  await rm(siteDist, { recursive: true, force: true });
  await mkdir(siteDist, { recursive: true });

  for (const app of registry.apps) {
    const source = join(repoRoot, 'apps', app.id, 'dist');
    const destination = join(siteDist, app.path);
    await cp(source, destination, { recursive: true });

    const indexPath = join(destination, 'index.html');
    const indexHtml = await readFile(indexPath, 'utf8');
    const appPackage = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
    await writeFile(indexPath, useSharedSiteAssets(injectCompositeTheme(indexHtml, {
      ...hostedThemeOptions({ registry, information, app, version: appPackage.version }),
      catalogInputs,
    })));
    for (const name of standaloneCopies) {
      await rm(join(destination, name), { recursive: true, force: true });
    }
    await rm(join(destination, 'standalone.json'), { force: true });
    await rm(join(destination, 'automation.schema.json'), { force: true });
    await rm(join(destination, '_headers'), { force: true });
    await stageAppLicenses({ repoRoot, app, distDir: destination });
  }

  await cp(join(repoRoot, 'site/easter-eggs/vessel-surfer/dist'), join(siteDist, 'surf'), { recursive: true });

  await assembleRuntimeAssetStore({ repoRoot, siteDist, registry });
  await minifyRuntimeComponents(siteDist, [...SHELL_COMPONENTS, ...COMPUTE_SHELL_COMPONENTS]);
  const workers = registry.apps.filter(app => existsSync(join(siteDist, app.path, 'coi-serviceworker.js'))).length;
  console.log(`Service worker included for ${workers} apps, omitted for ${registry.apps.length - workers}`);

  await writeFile(join(siteDist, 'index.html'), renderLandingPage(registry, standalone));
  await writeFile(join(siteDist, 'catalog.json'), renderCatalogJson(registry, standalone));
  await buildShellAssets(siteDist, {
    themeFile: join(repoRoot, 'site', 'app-theme.css'),
    themeScriptFile: join(repoRoot, 'site', 'theme.js'),
    shellFile: join(repoRoot, 'site', 'app-shell.js'),
    extraEntries: [
      { in: join(repoRoot, 'site', 'landing.js'), out: 'landing' },
      { in: join(repoRoot, 'site', 'landing.css'), out: 'landing' },
    ],
  });
  for (const [name, sharedSource] of sharedSiteAssets) {
    await cp(sharedSource, join(siteDist, name), { recursive: true });
  }
  await cp(join(repoRoot, 'LICENSE'), join(siteDist, 'LICENSE'));
  await cp(join(repoRoot, 'LICENSES.md'), join(siteDist, 'LICENSES.md'));
  await writeFile(join(siteDist, 'automation.schema.json'), `${JSON.stringify(contractJsonSchema(), null, 2)}\n`);
  await stageStandaloneAssets(siteDist);
  await stageDicompareRoutes({ repoRoot, siteDist });
  await writeFile(join(siteDist, '404.html'), renderNotFoundPage(notFoundTemplate, { registry }));
  await writeFile(join(siteDist, '.nojekyll'), '');
  await writeFile(join(siteDist, '_headers'), headersFile);
  console.log(`Assembled ${registry.apps.length} apps at ${siteDist}`);
}
await cp(join(repoRoot, 'site', 'analytics.json'), join(siteDist, 'analytics.json'));

await rm(sitesDir, { recursive: true, force: true });
for (const catalog of registry.site.catalogs) {
  const destination = join(sitesDir, catalog.id);
  const site = await projectCatalogSite({
    repoRoot, siteDist, destination, registry, catalog, information, standalone, notFoundTemplate,
  });
  console.log(`Projected ${site.apps.length} apps and ${site.families.length} runtime families for ${catalog.host} at ${destination}`);
}
await projectHubSite({ siteDist, destination: join(sitesDir, HUB_SITE), registry });
console.log(`Wrote the ${registry.site.hub.host} hub at ${join(sitesDir, HUB_SITE)}`);
for (const { host, site } of workerSites(registry)) {
  await writeFile(join(sitesDir, `${site}.wrangler.json`), `${JSON.stringify(workerConfig(host, site), null, 2)}\n`);
}
