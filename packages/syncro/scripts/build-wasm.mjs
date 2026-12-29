// Builds the SYNcro Rust core (exes/syncro/wasm) as a wasm-bindgen package into ./wasm (gitignored).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze(
  JSON.parse(readFileSync(new URL('../../../scripts/lib/wasm-specs.json', import.meta.url), 'utf8')).syncro,
);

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

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
