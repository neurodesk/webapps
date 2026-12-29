#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { disableAnalytics } from './lib/disable-analytics.mjs';

const USAGE = 'Usage: node scripts/disable-analytics.mjs (--app <app-id> [--out <dir>] | --dir <dir>) [--reason <reason>]';

const options = new Map();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const flag = args[i];
  if (!['--app', '--out', '--dir', '--reason'].includes(flag)) {
    throw new Error(`Unknown option: ${flag}\n${USAGE}`);
  }
  const value = args[i + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}\n${USAGE}`);
  }
  options.set(flag, value);
  i += 1;
}

const appId = options.get('--app');
const outDir = options.get('--out');
const dirArg = options.get('--dir');
if ((!appId && !dirArg) || (appId && dirArg) || (outDir && !appId)) {
  throw new Error(USAGE);
}

let distDir;
if (dirArg) {
  distDir = resolve(dirArg);
} else {
  const { findApp, loadAppsRegistry, repoRoot } = await import('./lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const app = findApp(registry, appId);
  distDir = outDir ? resolve(outDir) : join(repoRoot, 'apps', app.id, 'dist');
}

const reason = options.get('--reason') ?? 'standalone';
const result = await disableAnalytics(distDir, { reason, requireAnalyticsFile: true });
console.log(`Disabled analytics in ${distDir} (${result.analyticsFiles} analytics.js, ${result.strippedHtmlFiles}/${result.htmlFiles} HTML file(s) updated)`);
