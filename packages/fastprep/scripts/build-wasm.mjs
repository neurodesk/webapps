// Builds the fastprep core and glm as single-threaded wasm-bindgen packages into ./wasm (gitignored).
import { fileURLToPath } from 'node:url';
import { isMainModule, loadWasmSpec, runWasmBuild } from '../../../scripts/lib/build-wasm.mjs';

export const WASM_SPEC = loadWasmSpec('fastprep');

function main() {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const outputRoot = fileURLToPath(new URL('../wasm', import.meta.url));
  runWasmBuild({
    spec: WASM_SPEC,
    label: 'FastPrep',
    packageRoot,
    outputRoot,
    builds: [
      {
        crateDir: fileURLToPath(new URL('../../../exes/fastprep/wasm', import.meta.url)),
        outDir: `${outputRoot}/fastprep`,
        noPack: true,
      },
      {
        crateDir: fileURLToPath(new URL('../../../exes/glm/wasm', import.meta.url)),
        outDir: `${outputRoot}/glm`,
        noPack: true,
      },
    ],
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
