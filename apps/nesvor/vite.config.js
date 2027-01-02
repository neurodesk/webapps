import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  define: { "import.meta.env.NESVOR_LOCAL_MODELS": Boolean(process.env.NESVOR_MODEL_DIR) },
  resolve: { conditions: ["onnxruntime-web-use-extern-wasm"] },
});
