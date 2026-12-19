import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findApp, loadAppsRegistry, repoRoot } from './apps-registry.mjs';
import { loadAppInformation, appInformationPayload } from './app-information.mjs';
import { injectCompositeTheme } from './composite-theme.mjs';
import { loadAppContract } from './app-automation.mjs';

// The one production header policy for every deployable. The composite root
// `_headers` (scripts/build-site.mjs) serves COEP `credentialless`, so the
// standalone static dists (scripts/build-static.mjs) and Vite app bundles emit
// the same policy instead of drifting per-app copies of `require-corp`.
export const isolationHeaders = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()',
});

// Cloudflare Workers / Pages `_headers` file with the same policy plus HSTS
// (HSTS is omitted from `isolationHeaders` so Vite dev/preview on localhost is not pinned to HTTPS).
export const headersFile = `/*\n${Object.entries({
  ...isolationHeaders,
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
})
  .map(([name, value]) => `  ${name}: ${value}`)
  .join('\n')}\n\n/catalog.json\n  Access-Control-Allow-Origin: *\n`;

function emitHeadersFile() {
  return {
    name: 'neurodesk-static-headers',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile });
    },
  };
}

const fsUrl = (path) => `@fs/${path.replaceAll('\\', '/').replace(/^\/+/, '')}`;

function injectDevShell({ app, version, measurementId, information }) {
  let base = '/';
  return {
    name: 'neurodesk-dev-shell',
    apply: 'serve',
    configResolved(config) { base = config.base; },
    transformIndexHtml(html) {
      return injectCompositeTheme(html, {
        appId: app.id,
        shell: app.shell || 'static-html',
        title: app.title,
        description: app.description,
        version,
        information,
        // the shell resolves these two against its own script URL, so they must be rooted
        standaloneHref: base + fsUrl(join(repoRoot, 'registry/standalone.json')),
        componentsHref: `${base}${fsUrl(join(repoRoot, 'packages/components/src'))}/`,
        measurementId,
        href: fsUrl(join(repoRoot, 'site', 'app-theme.css')),
        themeHref: fsUrl(join(repoRoot, 'site', 'theme.js')),
        shellHref: fsUrl(join(repoRoot, 'site', 'app-shell.js')),
        analyticsHref: 'data:text/javascript,export function initAnalytics(){return Object.freeze({enabled:false,reason:"development"})}',
        moreAppsHref: '/',
        iconHref: fsUrl(join(repoRoot, 'site', 'neurodesk-logo.svg')),
        localMounts: app.local_mounts,
      });
    },
  };
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeConfig(defaults, overrides) {
  const merged = { ...defaults };
  for (const [key, override] of Object.entries(overrides)) {
    const current = merged[key];
    if (Array.isArray(current) && Array.isArray(override)) merged[key] = [...current, ...override];
    else if (isPlainObject(current) && isPlainObject(override)) merged[key] = mergeConfig(current, override);
    else merged[key] = override;
  }
  return merged;
}

// Shared Vite config for the bundled apps. Derives `base` from the app's
// registry `path` (apps are served below the composite site), applies the
// COOP/COEP isolation headers to the dev and preview servers, and ships the
// `_headers` file in the bundle. `WEBAPPS_BASE_PATH` still overrides the base
// to keep one-off preview builds portable; an explicit `base` override wins
// over the registry default (niimath's relative `./` keeps its standalone
// release zip hostable at any path). Everything else merges over the defaults
// (plugins concatenate). Vite accepts the returned promise as a config export.
export async function neurodeskViteConfig({ appId, base, ...overrides }) {
  const registry = await loadAppsRegistry();
  const app = findApp(registry, appId);
  const appPackage = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
  const contract = await loadAppContract(app, appPackage.version);
  return mergeConfig({
    base: process.env.WEBAPPS_BASE_PATH || base || `/${app.path}/`,
    worker: { format: 'es' },
    server: { headers: { ...isolationHeaders } },
    preview: { headers: { ...isolationHeaders } },
    plugins: [emitHeadersFile(), {
      name: 'neurodesk-automation-contract',
      configureServer(server) {
        if (!contract) return;
        server.middlewares.use((request, response, next) => {
          const url = new URL(request.url, 'http://localhost');
          if (!url.pathname.endsWith('/automation.json') || url.search) return next();
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(contract));
        });
      },
    }, injectDevShell({
      app,
      information: appInformationPayload(await loadAppInformation(registry), app.id),
      version: appPackage.version,
      measurementId: registry.site.analytics.measurement_id,
    })],
  }, overrides);
}
