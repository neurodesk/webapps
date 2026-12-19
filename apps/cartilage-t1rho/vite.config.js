import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "cartilage-t1rho",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
