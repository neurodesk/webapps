import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  appId: "support-vector-machines",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
