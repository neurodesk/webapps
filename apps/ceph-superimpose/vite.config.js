import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  server: { port: 4265 },
  preview: { port: 4265 },
});
