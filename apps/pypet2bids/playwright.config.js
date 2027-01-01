import { defineConfig } from "@playwright/test";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { e2eTier } from "../../test-utils/e2e-tier.mjs";

// Exercise the production worker/WASM URLs and shell on a distinct preview port.
export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  timeout: 180_000,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:4287",
    headless: true,
    launchOptions: {
      args: ["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader"],
    },
  },
  webServer: {
    command: withBrowserBuild("pnpm preview --host 127.0.0.1 --port 4287 --strictPort"),
    url: "http://127.0.0.1:4287",
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
