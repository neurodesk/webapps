import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4417,
  host: '127.0.0.1',
  basePath: '/spatial-map/',
  timeout: 120000,
  workers: 2,
  use: { serviceWorkers: 'block' },
});
