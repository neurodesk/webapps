import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4548,
  host: '127.0.0.1',
  basePath: '/microsam/',
  timeout: 180000,
  workers: 2,
  use: { serviceWorkers: 'block' },
});
