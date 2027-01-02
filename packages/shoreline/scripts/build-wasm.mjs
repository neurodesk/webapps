// Builds the two WebAssembly modules of exes/dwi/shoreline-wasm into wasm/ (gitignored):
// wasm/threads (atomics and wasm-bindgen-rayon, for cross-origin isolated pages) and
// wasm/single (one thread, for any page). Both use the pinned nightly and wasm-pack.
import { fileURLToPath } from 'node:url';
import { atomicsRustflags, isMainModule, loadWasmSpec, runWasmBuild } from '../../../scripts/lib/build-wasm.mjs';

export const WASM_SPEC = loadWasmSpec('shoreline');

function main() {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const crateDir = fileURLToPath(new URL('../../../exes/dwi/shoreline-wasm', import.meta.url));
  const outputRoot = fileURLToPath(new URL('../wasm', import.meta.url));
  // A series of a clinical size needs a few GB: allow WebAssembly's 4 GB.
  const maxMemory = 4294967296;
  runWasmBuild({
    spec: WASM_SPEC,
    label: 'Shoreline',
    packageRoot,
    outputRoot,
    lockPath: fileURLToPath(new URL('../.wasm-build.lock', import.meta.url)),
    toolchain: 'nightly-2025-11-15',
    normalizeJs: true,
    builds: [
      {
        crateDir,
        outDir: `${outputRoot}/single`,
        outName: 'shoreline_wasm',
        rustflags: `-C link-arg=--max-memory=${maxMemory}`,
        targetDir: fileURLToPath(new URL('../../../exes/dwi/target/shoreline-wasm-single', import.meta.url)),
        removeGitignore: true,
      },
      {
        crateDir,
        outDir: `${outputRoot}/threads`,
        outName: 'shoreline_wasm',
        rustflags: atomicsRustflags(maxMemory),
        targetDir: fileURLToPath(new URL('../../../exes/dwi/target/shoreline-wasm-threads', import.meta.url)),
        cargoArgs: ['--features', 'threads', '-Z', 'build-std=panic_abort,std'],
        removeGitignore: true,
      },
    ],
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
