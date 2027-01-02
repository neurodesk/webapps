import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 4589);

export default vitePreviewPlaywrightConfig({
  port,
  host: '127.0.0.1',
  workers: 1,
  webgl: process.platform === 'linux',
  reuseExistingServer: !process.env.CI && !process.env.PLAYWRIGHT_PORT,
  use: {
    serviceWorkers: 'block',
  },
});
