// Runs one app's desktop check in Chromium on its production build.
// The app is the working directory; scripts/desktop-check.mjs sets it, the served folder and the port.
import { basename, join, resolve } from 'node:path';
import { defineConfig } from '@playwright/test';
import { resolveAppTimeoutMs } from '../scripts/desktop/smoke-timeouts.mjs';
import { gpuBrowser } from './hardware-gpu.mjs';

const directory = process.cwd();
const app = basename(directory);
const { DESKTOP_CHECK_SITE: site, DESKTOP_CHECK_PORT: port } = process.env;
const server = resolve(import.meta.dirname, '../scripts/dev-server.mjs');
const baseURL = `http://localhost:${port}/${app}/`;

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: 'desktop-check.spec.mjs',
  outputDir: join(directory, 'test-results/desktop-check'),
  timeout: resolveAppTimeoutMs(app, { workflows: true }),
  retries: process.env.CI ? 1 : 0,
  // WebGPU and WebGL render in software, as in the Linux desktop suite. The server sends the
  // isolation headers, and page.route does not see a service worker's requests.
  use: { ...gpuBrowser, baseURL, serviceWorkers: 'block' },
  webServer: { command: `node "${server}" --dir "${site}" --port ${port}`, url: baseURL },
});
