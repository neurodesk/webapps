import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4377,
  use: { serviceWorkers: 'block' },
});
