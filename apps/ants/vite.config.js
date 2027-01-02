import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { mindgrabFromAssetPath } from "../../scripts/lib/mindgrab-asset-path-plugin.mjs";

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  base: "./",
  plugins: [mindgrabFromAssetPath()],
  optimizeDeps: { exclude: ["@brainchop/core"] },
});
