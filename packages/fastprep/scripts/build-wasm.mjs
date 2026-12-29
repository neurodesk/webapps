// Builds the fastprep core and glm as single-threaded wasm-bindgen packages into ./wasm (gitignored).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, writeWasmStamp } from '../../../scripts/lib/wasm-build-stamp.mjs';

export const WASM_SPEC = Object.freeze(
  JSON.parse(readFileSync(new URL('../../../scripts/lib/wasm-specs.json', import.meta.url), 'utf8')).fastprep,
);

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

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
