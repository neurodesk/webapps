import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4243,
  host: '127.0.0.1',
  basePath: '/wound-planimetry/',
  use: { serviceWorkers: 'block' },
});
