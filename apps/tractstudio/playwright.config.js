import { e2eTier } from "../../test-utils/e2e-tier.mjs";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";

// Serve the BUILT output so the shared preview headers and worker/wasm asset
// paths are exercised — not just the dev server.
export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  workers: 1,
  webServer: {
    command: withBrowserBuild("pnpm preview --host 127.0.0.1 --port 4173 --strictPort"),
    url: "http://127.0.0.1:4173/tractstudio/",
    reuseExistingServer: !process.env.CI,
    timeout: 180000,
  },
  use: {
    baseURL: "http://127.0.0.1:4173/tractstudio/",
    serviceWorkers: "block",
    launchOptions: {
      args: ["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader"],
    },
  },
});
