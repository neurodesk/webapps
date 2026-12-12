import { defineConfig } from '@playwright/test';
import { withBrowserBuild } from '../../test-utils/playwright-build.mjs';

export default defineConfig({
  testDir: './e2e',
  timeout: 180000,
  retries: 0,
  use: {
    baseURL: 'http://127.0.0.1:4281',
    acceptDownloads: true,
  },
  webServer: {
    command: withBrowserBuild('pnpm preview --host 127.0.0.1 --port 4281 --strictPort'),
    url: 'http://127.0.0.1:4281',
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
});
