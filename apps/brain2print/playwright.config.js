import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

// The viewer is WebGPU-only, so every run needs an adapter. Without NEURODESK_HARDWARE_GPU=1 that
// is Chromium's software adapter (SwiftShader), what a hosted runner with no GPU has; it lacks
// shader-f16, so MindGrab cannot use WebGPU there and segmentation runs on the threaded CPU module.
export default vitePreviewPlaywrightConfig({
  port: 4506,
  use: { ...gpuBrowser },
});
