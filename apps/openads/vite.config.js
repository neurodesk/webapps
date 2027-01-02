import { neurodeskViteConfig } from '../../scripts/lib/vite-app-config.mjs';

export default neurodeskViteConfig({
  build: { target: "esnext" },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
});
