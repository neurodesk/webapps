// Builds the committed WebAssembly module wasm/histo2mri.wasm from exes/histo2mri/wasm
// (wasm32-unknown-unknown, +simd128). The web app and the Node tests load the committed bytes, so every
// platform runs one binary.
//
//   build-wasm.mjs          rebuild wasm/histo2mri.wasm from the Rust source
//   build-wasm.mjs --check  rebuild and fail unless the result equals the committed module byte for byte
//
// The build is reproducible given the pinned rustc below. Because exes/nifti is a path dependency
// outside exes/histo2mri, Cargo would otherwise hash its absolute path into symbol metadata; staging
// a temporary workspace root that contains both exes/nifti and exes/histo2mri makes Cargo hash only
// workspace-relative paths. Panic messages also embed source paths, so the staging root, Cargo home
// and toolchain std sources are remapped to fixed names: the bytes do not depend on the checkout path.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUST_VERSION = '1.100.1';
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--check') || args.length > 1) {
  console.error('usage: build-wasm.mjs [--check]');
  process.exit(2);
}
const check = args.includes('--check');

const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const crateDir = join(root, 'exes/histo2mri');
const committed = fileURLToPath(new URL('../wasm/histo2mri.wasm', import.meta.url));
// A target directory of its own: the remapped RUSTFLAGS would otherwise invalidate the native build cache.
const targetDir = process.env.CARGO_TARGET_DIR ?? join(crateDir, 'target/wasm-reproducible');

const rustc = (...flags) => execFileSync('rustc', flags, { cwd: crateDir, encoding: 'utf8' }).trim();
const info = rustc('-vV');
const release = info.match(/^release: (\S+)$/m)[1];
if (release !== RUST_VERSION) {
  console.error(`histo2mri: rustc ${RUST_VERSION} builds the committed module (found ${release}). Install it with 'rustup toolchain install ${RUST_VERSION} --target wasm32-unknown-unknown' and run with RUSTUP_TOOLCHAIN=${RUST_VERSION}.`);
  process.exit(1);
}
const commit = info.match(/^commit-hash: (\S+)$/m)[1];

function stageWorkspace() {
  const stage = mkdtempSync(join(tmpdir(), 'histo2mri-wasm-stage-'));
  const skipTarget = (src) => basename(src) !== 'target';
  const rootManifest = readFileSync(join(crateDir, 'Cargo.toml'), 'utf8').replace(
    /members\s*=\s*\[[^\]]*\]/,
    'members = ["exes/histo2mri/core", "exes/histo2mri/cli", "exes/histo2mri/wasm"]',
  );
  writeFileSync(join(stage, 'Cargo.toml'), rootManifest);
  copyFileSync(join(crateDir, 'Cargo.lock'), join(stage, 'Cargo.lock'));
  if (existsSync(join(crateDir, '.cargo'))) {
    cpSync(join(crateDir, '.cargo'), join(stage, '.cargo'), { recursive: true });
  }
  for (const member of ['core', 'cli', 'wasm']) {
    cpSync(join(crateDir, member), join(stage, 'exes/histo2mri', member), { recursive: true, filter: skipTarget });
  }
  cpSync(join(root, 'exes/nifti'), join(stage, 'exes/nifti'), { recursive: true, filter: skipTarget });
  const niftiManifestPath = join(stage, 'exes/nifti/Cargo.toml');
  const niftiManifest = readFileSync(niftiManifestPath, 'utf8')
    .replace(/\n?\[workspace\]\s*$/m, '\n')
    .replace(/^gzip-zlib-rs\s*=.*$/m, 'gzip-zlib-rs = []');
  writeFileSync(niftiManifestPath, niftiManifest);
  return stage;
}

const stage = stageWorkspace();
let bytes;
const built = join(targetDir, 'wasm32-unknown-unknown/release/histo2mri_wasm.wasm');
try {
  const remap = [
    [stage, '/webapps'],
    [process.env.CARGO_HOME ?? join(homedir(), '.cargo'), '/cargo'],
    [join(rustc('--print', 'sysroot'), 'lib/rustlib/src/rust'), `/rustc/${commit}`],
  ].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);

  // RUSTFLAGS replaces the rustflags of .cargo/config.toml, so +simd128 is repeated here.
  execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '-p', 'histo2mri-wasm'], {
    cwd: stage,
    stdio: 'inherit',
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, RUSTFLAGS: ['-C', 'target-feature=+simd128', ...remap].join(' ') },
  });
  bytes = readFileSync(built);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
const sha = (data) => createHash('sha256').update(data).digest('hex');

if (check) {
  let current;
  try {
    current = readFileSync(committed);
  } catch {
    current = null;
  }
  if (current && bytes.equals(current)) {
    console.log(`PASS packages/histo2mri/wasm/histo2mri.wasm equals a rebuild from source (${bytes.length} bytes, sha256 ${sha(bytes)})`);
  } else {
    console.error(`FAIL packages/histo2mri/wasm/histo2mri.wasm differs from a rebuild from source: committed ${current ? sha(current) : 'missing'}, rebuilt ${sha(bytes)}.`);
    console.error("Run 'pnpm --filter @neurodesk/histo2mri build:wasm' on Linux and commit wasm/histo2mri.wasm.");
    // CI uploads this directory, so a mismatch can be compared with a local build.
    if (process.env.HISTO2MRI_WASM_REBUILD) {
      mkdirSync(process.env.HISTO2MRI_WASM_REBUILD, { recursive: true });
      writeFileSync(join(process.env.HISTO2MRI_WASM_REBUILD, 'histo2mri.wasm'), bytes);
    }
    process.exitCode = 1;
  }
} else {
  mkdirSync(fileURLToPath(new URL('../wasm/', import.meta.url)), { recursive: true });
  writeFileSync(committed, bytes);
  console.log(`histo2mri: wrote packages/histo2mri/wasm/histo2mri.wasm (${bytes.length} bytes, sha256 ${sha(bytes)})`);
}
