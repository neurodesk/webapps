import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";

const port = Number(process.env.PLAYWRIGHT_PORT || 44817);

// Serve the BUILT output so the shared preview headers and asset paths are
// exercised — not just the dev server.
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  webServer: {
    command: withBrowserBuild(`pnpm preview --port ${port} --strictPort`),
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
  },
  use: { baseURL: `http://localhost:${port}` },
});
