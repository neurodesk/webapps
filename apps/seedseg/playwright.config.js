import { staticAppPlaywrightConfig } from '../../test-utils/playwright-static-app.mjs';
import { gpuBrowser, hardwareGpu } from '../../test-utils/hardware-gpu.mjs';

const port = Number(process.env.SEEDSEG_E2E_PORT || 4327);

export default staticAppPlaywrightConfig({
  port,
  basePath: '/',
  command: `node ../../scripts/dev-server.mjs --dir dist --app seedseg --port ${port}`,
  buildCommand: 'pnpm build',
  workers: 1,
  use: hardwareGpu ? gpuBrowser : {},
});
