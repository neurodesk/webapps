import { e2eTier } from "../../test-utils/e2e-tier.mjs";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";

const port = process.env.SIMCORTEX_TEST_PORT || "45961";
const origin = `http://127.0.0.1:${port}`;
export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  workers: 2,
  webServer: {
    command: withBrowserBuild(`pnpm preview --host 127.0.0.1 --port ${port} --strictPort`),
    url: `${origin}/simcortex/`,
    reuseExistingServer: false,
  },
  use: { baseURL: `${origin}/simcortex/`, serviceWorkers: "block" },
});
