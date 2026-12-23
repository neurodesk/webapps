// Runs one app's desktop check in Chromium, on the server its own Playwright config starts.
// The app is the working directory; scripts/desktop-check.mjs sets it.
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig } from '@playwright/test';
import { resolveAppTimeoutMs } from '../scripts/desktop/smoke-timeouts.mjs';

const directory = process.cwd();
const { default: loaded } = await import(pathToFileURL(join(directory, 'playwright.config.js')).href);
// Playwright compiles the config of a package without "type": "module" to CommonJS.
const app = loaded.default ?? loaded;

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: 'desktop-check.spec.mjs',
  outputDir: join(directory, 'test-results/desktop-check'),
  timeout: resolveAppTimeoutMs(basename(directory), { workflows: true }),
  retries: process.env.CI ? 1 : 0,
  // The preview server sends the isolation headers, and page.route does not see a service worker's requests.
  use: { ...app.use, ...app.projects?.[0]?.use, serviceWorkers: 'block' },
  webServer: [app.webServer].flat().map(server => ({ ...server, cwd: directory })),
});
