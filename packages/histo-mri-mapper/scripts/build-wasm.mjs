// Builds the committed WebAssembly module wasm/histo_mri_mapper.wasm from exes/histo-mri-mapper/wasm
// (wasm32-unknown-unknown, +simd128). The web app and the Node tests load the committed bytes, so every
// platform runs one binary.
//
//   build-wasm.mjs          rebuild wasm/histo_mri_mapper.wasm from the Rust source
//   build-wasm.mjs --check  rebuild and fail unless the result equals the committed module byte for byte
//
// The build is reproducible given the pinned rustc below. Panic messages embed source paths, so this
// checkout, the Cargo registry and the toolchain's std sources are remapped to fixed names: the bytes
// then do not depend on where the repository or the Cargo home lives.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUST_VERSION = '1.100.1';
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--check') || args.length > 1) {
  console.error('usage: build-wasm.mjs [--check]');
  process.exit(2);
}
const check = args.includes('--check');

const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const crateDir = join(root, 'exes/histo-mri-mapper');
const committed = fileURLToPath(new URL('../wasm/histo_mri_mapper.wasm', import.meta.url));
// A target directory of its own: the remapped RUSTFLAGS would otherwise invalidate the native build cache.
const targetDir = process.env.CARGO_TARGET_DIR ?? join(crateDir, 'target/wasm-reproducible');

const rustc = (...flags) => execFileSync('rustc', flags, { cwd: crateDir, encoding: 'utf8' }).trim();
const info = rustc('-vV');
const release = info.match(/^release: (\S+)$/m)[1];
if (release !== RUST_VERSION) {
  console.error(`histo-mri-mapper: rustc ${RUST_VERSION} builds the committed module (found ${release}). Install it with 'rustup toolchain install ${RUST_VERSION} --target wasm32-unknown-unknown' and run with RUSTUP_TOOLCHAIN=${RUST_VERSION}.`);
  process.exit(1);
}
const commit = info.match(/^commit-hash: (\S+)$/m)[1];
const remap = [
  [root, '/webapps'],
  [process.env.CARGO_HOME ?? join(homedir(), '.cargo'), '/cargo'],
  [join(rustc('--print', 'sysroot'), 'lib/rustlib/src/rust'), `/rustc/${commit}`],
].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);

// RUSTFLAGS replaces the rustflags of .cargo/config.toml, so +simd128 is repeated here.
execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '-p', 'histo-mri-mapper-wasm'], {
  cwd: crateDir,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: targetDir, RUSTFLAGS: ['-C', 'target-feature=+simd128', ...remap].join(' ') },
});
const built = join(targetDir, 'wasm32-unknown-unknown/release/histo_mri_mapper_wasm.wasm');
const bytes = readFileSync(built);
const sha = (data) => createHash('sha256').update(data).digest('hex');

if (check) {
  let current;
  try {
    current = readFileSync(committed);
  } catch {
    current = null;
  }
  if (current && bytes.equals(current)) {
    console.log(`PASS packages/histo-mri-mapper/wasm/histo_mri_mapper.wasm equals a rebuild from source (${bytes.length} bytes, sha256 ${sha(bytes)})`);
  } else {
    console.error(`FAIL packages/histo-mri-mapper/wasm/histo_mri_mapper.wasm differs from a rebuild from source: committed ${current ? sha(current) : 'missing'}, rebuilt ${sha(bytes)}.`);
    console.error("Run 'pnpm --filter @neurodesk/histo-mri-mapper build:wasm' on Linux and commit wasm/histo_mri_mapper.wasm.");
    // CI uploads this directory, so a mismatch can be compared with a local build.
    if (process.env.HISTO_MRI_MAPPER_WASM_REBUILD) {
      mkdirSync(process.env.HISTO_MRI_MAPPER_WASM_REBUILD, { recursive: true });
      writeFileSync(join(process.env.HISTO_MRI_MAPPER_WASM_REBUILD, 'histo_mri_mapper.wasm'), bytes);
    }
    process.exitCode = 1;
  }
} else {
  mkdirSync(fileURLToPath(new URL('../wasm/', import.meta.url)), { recursive: true });
  copyFileSync(built, committed);
  console.log(`histo-mri-mapper: wrote packages/histo-mri-mapper/wasm/histo_mri_mapper.wasm (${bytes.length} bytes, sha256 ${sha(bytes)})`);
}
