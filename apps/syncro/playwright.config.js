import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

const port = Number(process.env.SYNCRO_TEST_PORT || 4176);

export default vitePreviewPlaywrightConfig({
  port,
  host: '127.0.0.1',
  basePath: '/syncro/',
  workers: 1,
  // The viewer and the real pipeline both run on software rendering in CI; allow for a busy machine.
  timeout: 120_000,
  expect: { timeout: 20_000 },
  use: gpuBrowser,
});
