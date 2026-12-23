import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { defineConfig } from "@playwright/test";

const staged = process.env.CODE_ROVER_STAGED === "1";

// Serve the BUILT output so the shared preview headers and worker/wasm asset
// paths are exercised — not just the dev server.
export default defineConfig({
  testDir: "./e2e",
  // The lecture pages need the room Worker, which only the staged site runs.
  testIgnore: staged ? [] : ["lectures.spec.js"],
  webServer: staged ? undefined : {
    command: withBrowserBuild("pnpm preview --host 127.0.0.1 --port 45482 --strictPort"),
    url: "http://127.0.0.1:45482/code-rover/",
    reuseExistingServer: false,
  },
  use: { baseURL: staged ? "http://127.0.0.1:49771/" : "http://127.0.0.1:45482/code-rover/", serviceWorkers: "block" },
});
