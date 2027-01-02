import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { mindgrabFromAssetPath } from "../../scripts/lib/mindgrab-asset-path-plugin.mjs";

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  // The tissue worker always passes assetPath to the versioned MindMap runtime.
  worker: { plugins: () => [mindgrabFromAssetPath()] },
  optimizeDeps: { exclude: ["@brainchop/core"] },
});
