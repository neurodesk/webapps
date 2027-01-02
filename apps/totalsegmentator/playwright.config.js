import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4237,
  host: '127.0.0.1',
  basePath: '/totalsegmentator/',
  webgl: true,
  timeout: 180000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
