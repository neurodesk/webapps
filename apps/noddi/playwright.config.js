import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4554,
  // Run MindGrab's CPU reference and browser examples one at a time.
  workers: 1,
});
