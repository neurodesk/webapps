import { readFile } from 'node:fs/promises';
import { neurodeskViteConfig } from '../../scripts/lib/vite-app-config.mjs';
import { isolationFallback } from '../../scripts/lib/isolation-fallback-plugin.mjs';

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
  appId: 'dental-segmentator',
  plugins: [isolationFallback(), notices()],
  build: { target: 'esnext', outDir: 'dist', assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
});
