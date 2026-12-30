import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const options = { minify: true, charset: 'utf8' };

export async function buildShellAssets(distDir, { themeFile, themeScriptFile, shellFile, landingDir }) {
  // Keep theme.js classic and synchronous. Leaving landing.js unbundled also
  // keeps its analytics.js import replaceable in offline and release builds.
  const entryPoints = [
    { in: themeFile, out: 'app-theme' },
    { in: themeScriptFile, out: 'theme' },
  ];
  if (landingDir) {
    entryPoints.push(
      { in: join(landingDir, 'landing.js'), out: 'landing' },
      { in: join(landingDir, 'landing.css'), out: 'landing' },
    );
  }
  await Promise.all([
    build({ ...options, entryPoints, outdir: distDir }),
    // Inline the adapter registry and its three adapters into the shell.
    build({ ...options, entryPoints: [shellFile], bundle: true, format: 'esm', outfile: join(distDir, 'app-shell.js') }),
  ]);
}

export async function buildShellComponents(outdir, entries) {
  // Keep the public URLs used by new URL(..., metadata.componentsHref).
  // One split build shares pageDrop, ConsoleOutput and the mounts manager.
  const scripts = entries.filter(entry => entry.in.endsWith('.js'));
  const styles = entries.filter(entry => entry.in.endsWith('.css'));
  await Promise.all([
    build({ ...options, entryPoints: scripts, outdir, bundle: true, format: 'esm', splitting: true }),
    build({ ...options, entryPoints: styles, outdir }),
  ]);
}

// Import-map apps also load individual modules from the versioned runtime
// tree. Preserve their module URLs, exports and already-rewritten imports.
export async function minifyRuntimeComponents(distDir, modules) {
  const root = join(distDir, '_runtime', 'webapp-components');
  for (const version of await readdir(root)) {
    const src = join(root, version, 'src');
    const entryPoints = modules.map(name => join(src, name));
    await build({ ...options, entryPoints, outbase: src, outdir: src, allowOverwrite: true, format: 'esm' });
  }
}
