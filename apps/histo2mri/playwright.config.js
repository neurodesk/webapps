import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";
import { e2eTier } from "../../test-utils/e2e-tier.mjs";

const port = Number(process.env.HISTO2MRI_E2E_PORT || 4173);
const baseURL = `http://localhost:${port}`;

// Serve the BUILT output so the shared preview headers and worker/wasm asset
// paths are exercised — not just the dev server.
export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  webServer: {
    command: withBrowserBuild(`pnpm preview --port ${port} --strictPort`),
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
  use: { baseURL },
});
