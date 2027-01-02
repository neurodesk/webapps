import { staticAppPlaywrightConfig } from '../../test-utils/playwright-static-app.mjs';

const port = 4321;

export default staticAppPlaywrightConfig({
  port,
  command: `node ../../scripts/dev-server.mjs --dir dist --port ${port} --cache-policy no-store --staging-route /__lnm_downloads/`,
  buildCommand: 'pnpm build',
  url: `http://localhost:${port}/harness.html`,
  reuseExistingServer: false,
  serverTimeout: 120_000,
  // The ONNX example and software-WebGL workflows otherwise compete for the same CPU.
  workers: process.env.CI ? 1 : undefined,
});
