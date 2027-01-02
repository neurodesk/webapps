import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4507,
  host: '127.0.0.1',
  webgl: true,
  timeout: 120000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
