import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4542,
  webgl: true,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
