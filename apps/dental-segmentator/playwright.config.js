import { defineConfig } from '@playwright/test';
import { withBrowserBuild } from '../../test-utils/playwright-build.mjs';

export default defineConfig({
  testDir: './e2e',
  timeout: 300000,
  retries: 0,
  use: {
    baseURL: 'http://127.0.0.1:4282',
    acceptDownloads: true,
  },
  webServer: {
    command: withBrowserBuild('pnpm preview --host 127.0.0.1 --port 4282 --strictPort'),
    url: 'http://127.0.0.1:4282',
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
});
