import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4584,
  host: '127.0.0.1',
  basePath: '/tractstudio/',
  webgl: true,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
