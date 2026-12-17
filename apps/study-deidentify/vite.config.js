import { createRequire } from "node:module";
import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { mindgrabAssets, mindgrabFromAssetPath } from "../../scripts/lib/mindgrab-asset-path-plugin.mjs";

// Resolve MindGrab through the package that pins it, as the Deface app does.
const require = createRequire(import.meta.resolve("@neurodesk/deface/browser"));
const runtimeRequire = createRequire(require.resolve("@neurodesk/runtime-support/mindgrab"));
const mindgrabPackage = runtimeRequire.resolve("@brainchop/core/package.json");

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  appId: "study-deidentify",
  plugins: [mindgrabAssets({ packageJson: mindgrabPackage, models: ["mindgrab"] })],
  // The MindGrab worker always passes assetPath, so its modules load from the mindgrab/ copies.
  worker: { plugins: () => [mindgrabFromAssetPath()] },
  build: { target: "esnext", outDir: "dist", assetsInlineLimit: 0 },
  // Vite's dev pre-bundler cannot resolve the dcm2niix WASM worker once it moves under .vite/deps.
  optimizeDeps: { exclude: ["@niivue/dcm2niix", "@brainchop/core"] },
});
