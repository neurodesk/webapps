import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 4574);

export default vitePreviewPlaywrightConfig({
  port: port,
});
