import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4244,
  host: '127.0.0.1',
  basePath: '/derm-compare/',
  timeout: 120000,
  use: { serviceWorkers: 'block' },
});
