import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser, hardwareGpu } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4238,
  host: '127.0.0.1',
  basePath: '/medsam2/',
  timeout: 180_000,
  workers: hardwareGpu ? 1 : 2,
  use: {
    serviceWorkers: 'block',
    ...(hardwareGpu ? gpuBrowser : {}),
  },
});
