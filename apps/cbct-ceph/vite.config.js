import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "cbct-ceph",
  server: { host: "127.0.0.1", port: 4263 },
  preview: { host: "127.0.0.1", port: 4263 },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
