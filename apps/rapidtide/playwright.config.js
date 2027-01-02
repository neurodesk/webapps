import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 4567);

export default vitePreviewPlaywrightConfig({
  port: port,
  host: '127.0.0.1',
});
