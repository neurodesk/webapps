// Builds the fastprep core and glm as single-threaded wasm-bindgen packages into ./wasm (gitignored).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, STAMP_DIR, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze({
  id: 'fastprep',
  inputs: [
    'exes/fastprep',
    'exes/glm',
    'exes/nifti',
    'exes/pipeline-host',
    'packages/fastprep/scripts/build-wasm.mjs',
  ],
  toolchain: 'stable',
  outputDirs: ['packages/fastprep/wasm'],
  requiredOutputs: [
    'packages/fastprep/wasm/fastprep/fastprep_wasm.js',
    'packages/fastprep/wasm/fastprep/fastprep_wasm_bg.wasm',
    'packages/fastprep/wasm/glm/glm_wasm.js',
    'packages/fastprep/wasm/glm/glm_wasm_bg.wasm',
  ],
  stampPath: `${STAMP_DIR}/fastprep.json`,
});

function main() {
  const status = isWasmFresh(WASM_SPEC);
  if (status.fresh) {
    console.log(`Skipping FastPrep WebAssembly build (${status.digest.slice(0, 12)} up to date).`);
  } else {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    for (const [crate, out] of [['exes/fastprep/wasm', 'fastprep'], ['exes/glm/wasm', 'glm']]) {
      execFileSync('wasm-pack', ['build', `${root}${crate}`, '--release', '--target', 'web', '--no-pack',
        '--out-dir', fileURLToPath(new URL(`../wasm/${out}`, import.meta.url))], { stdio: 'inherit' });
    }
    writeWasmStamp(WASM_SPEC);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
