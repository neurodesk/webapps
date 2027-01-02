import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

// public/brainchomp/ serves the unhashed WebGPU, WebGL2 and threaded CPU WASM modules.
export default neurodeskViteConfig({
  build: { target: "esnext" },
});
