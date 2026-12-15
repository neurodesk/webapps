import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";
import { e2eTier } from "../../test-utils/e2e-tier.mjs";

export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  timeout: 120000,
  workers: 2,
  webServer: {
    command: withBrowserBuild("pnpm preview --host 127.0.0.1 --port 4266 --strictPort"),
    url: "http://127.0.0.1:4266/cvm-staging/",
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
  },
  use: {
    baseURL: "http://127.0.0.1:4266/cvm-staging/",
    serviceWorkers: "block",
  },
});
