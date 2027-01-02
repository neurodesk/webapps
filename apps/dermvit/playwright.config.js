import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4245,
  host: '127.0.0.1',
  basePath: '/dermvit/',
  timeout: 180000,
  workers: 2,
  use: { serviceWorkers: 'block' },
});
