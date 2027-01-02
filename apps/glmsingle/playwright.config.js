import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";

const port = Number(process.env.PLAYWRIGHT_PORT || 4173);

// Serve the BUILT output so the shared preview headers and worker/wasm asset
// paths are exercised — not just the dev server.
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  webServer: {
    command: withBrowserBuild(`pnpm preview --host 127.0.0.1 --port ${port} --strictPort`),
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI && !process.env.PLAYWRIGHT_PORT,
  },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    serviceWorkers: "block",
    launchOptions: {
      args: process.platform === "linux" ? ["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader"] : [],
    },
  },
});
