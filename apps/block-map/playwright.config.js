import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4416,
  host: '127.0.0.1',
  basePath: '/block-map/',
  timeout: 120000,
  workers: 2,
  use: { serviceWorkers: 'block' },
});
