#!/usr/bin/env node
// Idempotent wrapper around build.sh for default threaded monorepo builds.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, STAMP_DIR, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze({
  id: 'qsmbly',
  inputs: [
    'apps/qsmbly/rust-wasm',
    'apps/qsmbly/build.sh',
    'apps/qsmbly/scripts/generate-defaults.mjs',
    'apps/qsmbly/scripts/build-wasm.mjs',
  ],
  toolchain: 'nightly-2025-11-15',
  toolchainEnv: 'QSM_WASM_TOOLCHAIN',
  useRustup: true,
  outputDirs: ['apps/qsmbly/wasm', 'apps/qsmbly/rust-wasm/pkg'],
  requiredOutputs: [
    'apps/qsmbly/wasm/qsm_wasm.js',
    'apps/qsmbly/wasm/qsm_wasm_bg.wasm',
    'apps/qsmbly/wasm/qsm_wasm_dl.js',
    'apps/qsmbly/wasm/qsm_wasm_dl_bg.wasm.gz.bin',
    'apps/qsmbly/wasm/snippets/rayon-base/workerHelpers.js',
    'apps/qsmbly/wasm/snippets/rayon-dl/workerHelpers.js',
    'apps/qsmbly/rust-wasm/pkg/qsm_wasm.js',
    'apps/qsmbly/rust-wasm/pkg/qsm_wasm_bg.wasm',
    'apps/qsmbly/js/app/qsm-defaults.js',
  ],
  requiredGlobs: [
    'apps/qsmbly/rust-wasm/pkg/snippets/wasm-bindgen-rayon-*/src/workerHelpers.js',
  ],
  stampPath: `${STAMP_DIR}/qsmbly.json`,
});

function main() {
  const appRoot = fileURLToPath(new URL('..', import.meta.url));
  const extraArgs = process.argv.slice(2);

  if (extraArgs.length === 0) {
    const status = isWasmFresh(WASM_SPEC);
    if (status.fresh) {
      console.log(`Skipping QSMbly WebAssembly build (${status.digest.slice(0, 12)} up to date).`);
      process.exit(0);
    }
  }

  execFileSync('bash', ['build.sh', ...extraArgs], { cwd: appRoot, stdio: 'inherit' });

  if (extraArgs.length === 0) {
    writeWasmStamp(WASM_SPEC);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
