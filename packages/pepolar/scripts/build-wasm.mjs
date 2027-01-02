// Builds the two WebAssembly modules of exes/dwi/pepolar-wasm into wasm/ (gitignored):
// wasm/threads (atomics and wasm-bindgen-rayon, for cross-origin isolated pages) and
// wasm/single (one thread, for any page and Node tests). Both use the pinned nightly and wasm-pack.
import { fileURLToPath } from 'node:url';
import { atomicsRustflags, isMainModule, loadWasmSpec, runWasmBuild } from '../../../scripts/lib/build-wasm.mjs';

export const WASM_SPEC = loadWasmSpec('pepolar');

function main() {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const crateDir = fileURLToPath(new URL('../../../exes/dwi/pepolar-wasm', import.meta.url));
  const outputRoot = fileURLToPath(new URL('../wasm', import.meta.url));
  const maxMemory = 2147483648;
  runWasmBuild({
    spec: WASM_SPEC,
    label: 'pepolar',
    packageRoot,
    outputRoot,
    lockPath: fileURLToPath(new URL('../.wasm-build.lock', import.meta.url)),
    toolchain: 'nightly-2025-11-15',
    normalizeJs: true,
    builds: [
      {
        crateDir,
        outDir: `${outputRoot}/single`,
        outName: 'pepolar_wasm',
        rustflags: `-C link-arg=--max-memory=${maxMemory}`,
        targetDir: fileURLToPath(new URL('../../../exes/dwi/target/pepolar-wasm-single', import.meta.url)),
        removeGitignore: true,
      },
      {
        crateDir,
        outDir: `${outputRoot}/threads`,
        outName: 'pepolar_wasm',
        rustflags: atomicsRustflags(maxMemory),
        targetDir: fileURLToPath(new URL('../../../exes/dwi/target/pepolar-wasm-threads', import.meta.url)),
        cargoArgs: ['--features', 'threads', '-Z', 'build-std=panic_abort,std'],
        removeGitignore: true,
      },
    ],
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
