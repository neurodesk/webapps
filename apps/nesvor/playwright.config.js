import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

// Serve the BUILT output so the shared preview headers are exercised, and run
// the protocol's Node reference server (simulated nesvor) beside it so the whole
// workflow from example to download runs without a GPU.
const PREVIEW_PORT = Number(process.env.NESVOR_PREVIEW_PORT || 4553);
export const COMPUTE_PORT = Number(process.env.NESVOR_COMPUTE_PORT || 8766);
export const COMPUTE_TOKEN = 'test-token';

export default vitePreviewPlaywrightConfig({
  port: PREVIEW_PORT,
  extraWebServers: [
    {
      command: `node ../../test-utils/compute-reference-server.mjs --port ${COMPUTE_PORT} --token ${COMPUTE_TOKEN} --stage-delay-ms 300`,
      url: `http://127.0.0.1:${COMPUTE_PORT}/api/v1/info`,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
