import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  appId: "linear-regression",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
