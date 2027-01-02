import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4420,
  host: '127.0.0.1',
  basePath: '/expression-de/',
  timeout: 120000,
  workers: 2,
  use: { serviceWorkers: 'block' },
});
