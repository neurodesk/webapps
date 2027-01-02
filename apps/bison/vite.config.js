import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  build: { target: "esnext" },
  // @niivue/niimath is imported via @neurodesk/bison/browser; pre-bundling separates niimath.js from niimath.wasm in dev.
  optimizeDeps: { exclude: ["onnxruntime-web", "@niivue/niimath"] },
});
