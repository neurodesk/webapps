import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4175,
  host: '127.0.0.1',
  basePath: '/synthseg/',
  previewCommand: 'node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4175 --strictPort',
  buildCommand: 'node node_modules/vite/bin/vite.js build && node ../../scripts/theme-app-dist.mjs --app synthseg',
  timeout: 600_000,
  workers: 1,
  // The full-model run needs NEURODESK_HARDWARE_GPU=1 (Metal, or Vulkan on Linux); SwiftShader is too slow.
  use: { ...gpuBrowser, screenshot: 'only-on-failure' },
});
