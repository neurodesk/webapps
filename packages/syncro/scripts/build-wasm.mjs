// Builds the SYNcro Rust core (exes/syncro/wasm) as a wasm-bindgen package into ./wasm (gitignored).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, STAMP_DIR, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze({
  id: 'syncro',
  inputs: [
    'exes/syncro',
    'exes/nifti',
    'exes/pipeline-host',
    'exes/synthsr/src/nifti.rs',
    'packages/syncro/scripts/build-wasm.mjs',
  ],
  toolchain: 'stable',
  outputDirs: ['packages/syncro/wasm'],
  requiredOutputs: [
    'packages/syncro/wasm/syncro_wasm.js',
    'packages/syncro/wasm/syncro_wasm_bg.wasm',
  ],
  stampPath: `${STAMP_DIR}/syncro.json`,
});

function main() {
  const status = isWasmFresh(WASM_SPEC);
  if (status.fresh) {
    console.log(`Skipping SYNcro WebAssembly build (${status.digest.slice(0, 12)} up to date).`);
  } else {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    execFileSync('wasm-pack', ['build', `${root}exes/syncro/wasm`, '--release', '--target', 'web', '--no-pack',
      '--out-dir', fileURLToPath(new URL('../wasm', import.meta.url))], { stdio: 'inherit' });
    writeWasmStamp(WASM_SPEC);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
