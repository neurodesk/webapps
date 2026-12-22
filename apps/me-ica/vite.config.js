import { createRequire } from "node:module";
import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { mindgrabAssets, mindgrabFromAssetPath } from "../../scripts/lib/mindgrab-asset-path-plugin.mjs";

const require = createRequire(import.meta.url);
const mindgrabPackage = require.resolve("@brainchop/core/package.json");

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  appId: "me-ica",
  plugins: [mindgrabAssets({ packageJson: mindgrabPackage, models: ["mindgrab"] })],
  worker: { plugins: () => [mindgrabFromAssetPath()] },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
  // Dev pre-bundling targets es2020; MindGrab's Emscripten glue uses top-level await.
  optimizeDeps: { exclude: ["@brainchop/core"] },
});
