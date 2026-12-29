#!/usr/bin/env node
// Idempotent wrapper around build.sh for default threaded monorepo builds.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze(
  JSON.parse(readFileSync(new URL('../../../scripts/lib/wasm-specs.json', import.meta.url), 'utf8')).qsmbly,
);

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

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
