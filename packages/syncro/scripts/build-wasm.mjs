// Builds the SYNcro Rust core (exes/syncro/wasm) as a wasm-bindgen package into ./wasm (gitignored).
import { fileURLToPath } from 'node:url';
import { isMainModule, loadWasmSpec, runWasmBuild } from '../../../scripts/lib/build-wasm.mjs';

export const WASM_SPEC = loadWasmSpec('syncro');

function main() {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const outputRoot = fileURLToPath(new URL('../wasm', import.meta.url));
  runWasmBuild({
    spec: WASM_SPEC,
    label: 'SYNcro',
    packageRoot,
    outputRoot,
    builds: [
      {
        crateDir: fileURLToPath(new URL('../../../exes/syncro/wasm', import.meta.url)),
        outDir: outputRoot,
        noPack: true,
      },
    ],
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
