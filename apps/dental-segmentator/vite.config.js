import { readFile } from 'node:fs/promises';
import { neurodeskViteConfig } from '../../scripts/lib/vite-app-config.mjs';

function notices() {
  return {
    name: 'dental-segmentator-notices',
    async generateBundle() {
      for (const fileName of ['LICENSE', 'NOTICE']) {
        this.emitFile({ type: 'asset', fileName, source: await readFile(new URL(fileName, import.meta.url)) });
      }
    },
  };
}

export default neurodeskViteConfig({
  plugins: [notices()],
  build: { target: "esnext" },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
});
