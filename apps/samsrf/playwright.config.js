import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4572,
  timeout: 600000,
  use: { serviceWorkers: 'block' },
});
