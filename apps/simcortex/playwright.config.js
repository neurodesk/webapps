import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.SIMCORTEX_TEST_PORT || 45961);

export default vitePreviewPlaywrightConfig({
  port: port,
  host: '127.0.0.1',
  basePath: '/simcortex/',
  workers: 2,
  use: { serviceWorkers: 'block' },
});
