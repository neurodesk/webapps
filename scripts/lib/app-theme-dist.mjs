import { cp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { injectCompositeTheme } from './composite-theme.mjs';
import { stageStandaloneAssets } from './standalone.mjs';
import { buildShellAssets } from './shell-assets.mjs';
import { publishAppContract, publishAppExamples } from './app-automation.mjs';
import { writeRuntimeCacheManifest } from './runtime-cache.mjs';

export async function applyAppTheme({
  app, information, version, measurementId, distDir, themeFile, themeScriptFile, shellFile, analyticsFile, iconFile, composite = false,
}) {
  if (composite) {
    // Composite assembly (scripts/build-site.mjs) overwrites index.html, builds one shared copy
    // of the shell/theme/fonts/standalone assets at the site root, and rewrites runtime cache
    // manifests after deduplication. Only per-app metadata needs to be staged here.
    await publishAppContract({ app, version, distDir, includeSchema: false });
    await publishAppExamples({ app, distDir });
    return;
  }
  const indexPath = join(distDir, 'index.html');
  const html = await readFile(indexPath, 'utf8');

  const themed = injectCompositeTheme(html, {
    appId: app.id,
    shell: app.shell || 'static-html',
    title: app.title,
    description: app.description,
    version,
    measurementId,
    href: './app-theme.css',
    themeHref: './theme.js',
    shellHref: './app-shell.js',
    analyticsHref: './analytics.js',
    moreAppsHref: '../',
    iconHref: './neurodesk-logo.svg',
    information,
    localMounts: app.local_mounts,
  });
  await writeFile(indexPath, themed);
  await buildShellAssets(distDir, { themeFile, themeScriptFile, shellFile });
  await cp(join(dirname(themeFile), 'fonts'), join(distDir, 'fonts'), { recursive: true });
  await stageStandaloneAssets(distDir, { appId: app.id });
  await publishAppContract({ app, version, distDir });
  await publishAppExamples({ app, distDir });
  await cp(analyticsFile, join(distDir, 'analytics.js'));
  if (themed.includes('data-neurodesk-app-icon')) {
    await cp(iconFile, join(distDir, 'neurodesk-logo.svg'));
  }
  await writeRuntimeCacheManifest({ distDir, isolation: Boolean(app.app_scoped_runtime_families?.length) });
}
