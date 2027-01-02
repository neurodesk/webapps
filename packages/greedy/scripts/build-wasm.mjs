import { fileURLToPath } from 'node:url';
import { atomicsRustflags, isMainModule, loadWasmSpec, runWasmBuild } from '../../../scripts/lib/build-wasm.mjs';

export const WASM_SPEC = loadWasmSpec('greedy');

function main() {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const outputRoot = fileURLToPath(new URL('../wasm', import.meta.url));
  runWasmBuild({
    spec: WASM_SPEC,
    label: 'Greedy',
    packageRoot,
    outputRoot,
    lockPath: fileURLToPath(new URL('../.wasm-build.lock', import.meta.url)),
    toolchain: 'nightly-2025-11-15',
    normalizeJs: true,
    builds: [
      {
        crateDir: fileURLToPath(new URL('../../../exes/greedy/wasm', import.meta.url)),
        outDir: outputRoot,
        outName: 'greedy_rs_wasm',
        rustflags: atomicsRustflags(2147483648),
        cargoArgs: ['-Z', 'build-std=panic_abort,std'],
        removeGitignore: true,
      },
    ],
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
