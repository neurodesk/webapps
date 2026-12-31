import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { appUrl, catalogApps, findCatalog, resultTarget } from './apps-registry.mjs';
import { appInformationPayload } from './app-information.mjs';
import { renderCatalogJson } from './catalog-json.mjs';
import { injectCompositeTheme } from './composite-theme.mjs';
import { renderHubPage } from './hub-page.mjs';
import { elsewhereApps, renderLandingPage } from './landing-page.mjs';
import { renderNotFoundPage } from './not-found-page.mjs';
import { runtimeClosure, runtimeFiles, writeCompositeRuntimeCacheManifests } from './runtime-cache.mjs';
import { headersFile } from './vite-app-config.mjs';
import { rankApps } from '../write-analytics.mjs';

export { runtimeClosure, runtimeReferences } from './runtime-cache.mjs';

// Each catalogue's deployable site, and the hub's, beside the all-app `dist/`
// that the desktop suite assembles from.
export const SITES_DIR = 'dist-sites';
export const HUB_SITE = 'hub';

// Files every hosted app page loads from the site root (scripts/build-site.mjs).
export const SHARED_ROOT_FILES = [
  'app-theme.css',
  'theme.js',
  'app-shell.js',
  'shell-adapters',
  'analytics.js',
  'neurodesk-logo.svg',
  'sciget-logo.svg',
  'sciget-icon.svg',
  'fonts',
  'landing.css',
  'landing.js',
  'automation.schema.json',
  'LICENSE',
  'LICENSES.md',
];
export const SHARED_ROOT_DIRECTORIES = new Set(['shell-adapters', 'fonts']);
// Served only by the primary catalogue: the Vessel Surfer game.
const PRIMARY_ROOT_FILES = ['surf'];

const RUNTIME_DIRECTORY = '_runtime';

function posix(path) {
  return path.split(sep).join('/');
}

/**
 * The theme options of an app on one host that serves it (its home catalogue by
 * default); `siteAppIds` limits its handoff menu. Every copy names the home
 * page as canonical, so search engines index one page per app.
 */
export function hostedThemeOptions({ registry, information, app, version, siteAppIds, catalog = findCatalog(registry, app.catalog) }) {
  // Only a multi-app build has neighbours. Resolve them here so a copy
  // lists the apps on its actual host, including in the offline suite.
  const resultTargets = registry.apps
    .filter(target => target.id !== app.id && (!siteAppIds || siteAppIds.includes(target.id)))
    .map(resultTarget).filter(Boolean)
    .sort((a, b) => a.title.localeCompare(b.title, 'en'));
  return {
    appId: app.id,
    shell: app.shell,
    title: app.title,
    description: app.description,
    version,
    measurementId: registry.site.analytics.measurement_id,
    url: appUrl(registry, app, catalog),
    canonical: appUrl(registry, app),
    siteTitle: catalog.title,
    brandName: catalog.brand.name,
    brandTheme: catalog.brand.theme,
    moreAppsLabel: catalog.brand.more_apps,
    iconHref: `../${catalog.brand.icon}`,
    information: { ...appInformationPayload(information, app.id, siteAppIds), resultTargets },
    // app-shell.js itself is loaded from the site root (`../app-shell.js`), so
    // these URLs resolve relative to it without climbing above a subpath host.
    standaloneHref: './standalone.json',
    componentsHref: './shell-adapters/components/',
    localMounts: app.local_mounts,
  };
}

/**
 * Redirect a standalone-themed app page's shell assets (`./app-theme.css`,
 * `./theme.js`, `./app-shell.js`, `./analytics.js`) to the site root's shared
 * copies (`../...`) so composite assembly can drop each app's baked duplicates.
 */
export function useSharedSiteAssets(html) {
  return html
    .replace(/<link\b[^>]*\bdata-neurodesk-app-theme(?:\s|=|(?=>))[^>]*>/i, (tag) => (
      tag.replace(/\bhref="\.\/app-theme\.css"/i, 'href="../app-theme.css"')
    ))
    .replace(/<script\b[^>]*\bdata-neurodesk-theme-controller(?:\s|=|(?=>))[^>]*>/i, (tag) => (
      tag.replace(/\bsrc="\.\/theme\.js"/i, 'src="../theme.js"')
    ))
    .replace(/<script\b[^>]*\bdata-neurodesk-app-shell(?:\s|=|(?=>))[^>]*>/i, (tag) => (
      tag
        .replace(/\bsrc="\.\/app-shell\.js"/i, 'src="../app-shell.js"')
        .replace(/\bdata-analytics-href="\.\/analytics\.js"/i, 'data-analytics-href="../analytics.js"')
    ));
}

/**
 * One catalogue's usage report, from the all-app report scripts/write-analytics.mjs
 * writes: its apps, with the totals and countries of their visits alone.
 */
export function catalogAnalytics(report, apps, catalog) {
  const { catalogs, ...all } = report;
  const own = catalogs?.[catalog.id];
  if (!own) throw new Error(`analytics.json has no report for catalogue ${catalog.id}; rerun scripts/write-analytics.mjs`);
  const recorded = new Map(all.apps.map((app) => [app.id, app]));
  return { ...all, ...own, apps: rankApps(apps.map(({ id, path, title }) => recorded.get(id)
    ?? { id, path, title, users: 0, pageViews: 0, countries: [] })) };
}

/**
 * Write one catalogue's site from the all-app assembly in `siteDist`: its apps,
 * themed so the handoff menu lists only them, the root files they load, the
 * runtime families they reference, its landing page, usage report, 404
 * redirects and the standalone entries of its apps.
 */
export async function projectCatalogSite({ repoRoot, siteDist, destination, registry, catalog, information, standalone, notFoundTemplate, allowResultLinks = true }) {
  const apps = catalogApps(registry, catalog);
  const siteAppIds = apps.map((app) => app.id);
  const catalogInputs = allowResultLinks ? [...new Set(apps.flatMap(app => app.inputs))].join(' ') : '';
  const listed = { ...registry, apps };
  const primary = catalog.host === registry.site.domain;
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });

  for (const name of [...SHARED_ROOT_FILES, ...(primary ? PRIMARY_ROOT_FILES : [])]) {
    await cp(join(siteDist, name), join(destination, name), { recursive: true });
  }
  for (const app of apps) {
    await cp(join(siteDist, app.path), join(destination, app.path), { recursive: true });
    const indexPath = join(destination, app.path, 'index.html');
    const version = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8')).version;
    // Only a catalogue site, hosted or in its desktop suite, names its catalogue; the all-app assembly has none.
    await writeFile(indexPath, useSharedSiteAssets(injectCompositeTheme(await readFile(indexPath, 'utf8'), {
      ...hostedThemeOptions({ registry, information, app, version, siteAppIds, catalog }),
      catalogId: catalog.id,
      catalogInputs,
      originTrial: catalog.webmcp_origin_trial ?? '',
    })));
  }

  // Read the references from the copies, then take the families from the full assembly.
  const ownFiles = await runtimeFiles(destination);
  const families = await runtimeClosure(siteDist, ownFiles.map((file) => join(siteDist, relative(destination, file))));
  for (const family of families) {
    await cp(family, join(destination, relative(siteDist, family)), { recursive: true });
  }
  await mkdir(join(destination, RUNTIME_DIRECTORY), { recursive: true });

  // GitHub Pages cannot serve COOP/COEP headers, so every app on a Pages host
  // must share the coi-serviceworker isolation partition; otherwise Chromium
  // partitions sessionStorage by crossOriginIsolated and drops handoff secrets
  // sent between isolated and non-isolated apps on the same origin.
  await writeCompositeRuntimeCacheManifests({
    siteDist: destination,
    registry: listed,
    isolation: catalog.hosting === 'pages',
  });

  const ownStandalone = { ...standalone, apps: Object.fromEntries(siteAppIds.map((id) => [id, standalone.apps[id]])) };
  // Desktop projects an already scoped registry, so it has no other hosts.
  const elsewhere = elsewhereApps(registry, catalog, standalone);
  const hasElsewhere = elsewhere.length > 0;
  if (hasElsewhere) await writeFile(join(destination, 'elsewhere.json'), JSON.stringify(elsewhere));
  await writeFile(join(destination, 'index.html'), renderLandingPage(listed, standalone, catalog, { hasElsewhere }));
  await writeFile(join(destination, 'catalog.json'), renderCatalogJson(listed, standalone, catalog));
  const report = JSON.parse(await readFile(join(siteDist, 'analytics.json'), 'utf8'));
  await writeFile(join(destination, 'analytics.json'), `${JSON.stringify(catalogAnalytics(report, apps, catalog), null, 2)}\n`);
  await writeFile(join(destination, 'standalone.json'), `${JSON.stringify(ownStandalone, null, 2)}\n`);
  await writeFile(join(destination, '404.html'), renderNotFoundPage(notFoundTemplate, { registry, catalog }));
  await writeFile(join(destination, '_headers'), headersFile);
  if (catalog.hosting === 'pages') await writeFile(join(destination, '.nojekyll'), '');
  return { apps: siteAppIds, families: families.map((family) => posix(relative(siteDist, family))) };
}

/** webapps.sciget.org: the hub page, its stylesheet, theme controller, fonts, logo and icon. */
export async function projectHubSite({ siteDist, destination, registry }) {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const { logo, icon } = registry.site.hub.brand;
  for (const name of new Set(['landing.css', 'theme.js', 'fonts', logo, icon])) {
    await cp(join(siteDist, name), join(destination, name), { recursive: true });
  }
  await writeFile(join(destination, 'index.html'), renderHubPage(registry));
  await writeFile(join(destination, '_headers'), headersFile);
}

// Workers runtime behaviour the assets-only sites were checked with.
const WORKER_COMPATIBILITY_DATE = '2026-07-12';

/**
 * The Wrangler configuration that deploys one site (`dist-sites/<site>`) as an
 * assets-only Cloudflare Worker on its custom domain. It sits beside the site
 * directory so `wrangler deploy --config dist-sites/<site>.wrangler.json` finds it.
 */
export function workerConfig(host, site) {
  return {
    name: host.replaceAll('.', '-'),
    compatibility_date: WORKER_COMPATIBILITY_DATE,
    workers_dev: false,
    routes: [{ pattern: host, custom_domain: true }],
    assets: {
      directory: `./${site}`,
      html_handling: 'auto-trailing-slash',
      not_found_handling: '404-page',
    },
  };
}

/** Every site a Cloudflare Worker serves: the worker-hosted catalogues and the hub. */
export function workerSites(registry) {
  return [
    ...registry.site.catalogs.filter((catalog) => catalog.hosting === 'worker').map((catalog) => ({ host: catalog.host, site: catalog.id })),
    { host: registry.site.hub.host, site: HUB_SITE },
  ];
}
