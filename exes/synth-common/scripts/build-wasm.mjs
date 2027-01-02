// Builds the committed WebAssembly preprocessing/postprocessing modules for SynthSeg and SynthSR
// from packages/<app>/wasm (wasm32-unknown-unknown) with pinned rustc and binaryen wasm-opt.
//
//   build-wasm.mjs <synthseg|synthsr>          rebuild packages/<app>/src/<app>.wasm
//   build-wasm.mjs <synthseg|synthsr> --check  rebuild and fail unless bytes equal the committed module
//
// Because exes/nifti, exes/synth-common and exes/<app>/core live outside packages/<app>/wasm, Cargo
// would otherwise hash their absolute checkout paths into symbol metadata. Staging a temporary
// workspace root containing all four crates makes Cargo hash workspace-relative paths, and remapping
// the staging root, Cargo home and std sources removes host paths from panic messages.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUST_VERSION = '1.100.1';
const WASM_OPT_VERSION = 'version_117';

const SPECS = {
  synthseg: { maxMemory: 4294967296, crateName: 'synthseg-wasm', artifact: 'synthseg_wasm.wasm', out: 'packages/synthseg/src/synthseg.wasm' },
  synthsr: { maxMemory: 2147483648, crateName: 'synthsr-wasm', artifact: 'synthsr_wasm.wasm', out: 'packages/synthsr/src/synthsr.wasm' },
};

const args = process.argv.slice(2);
const app = args[0];
const rest = args.slice(1);
if (!SPECS[app] || rest.some((arg) => arg !== '--check') || rest.length > 1) {
  console.error('usage: build-wasm.mjs <synthseg|synthsr> [--check]');
  process.exit(2);
}
const check = rest.includes('--check');
const spec = SPECS[app];

const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const wasmCrateDir = join(root, `packages/${app}/wasm`);
const committed = join(root, spec.out);
const targetDir = process.env.CARGO_TARGET_DIR ?? join(wasmCrateDir, 'target/wasm-reproducible');

const wasmOpt = execFileSync('wasm-opt', ['--version'], { encoding: 'utf8' });
if (!wasmOpt.includes(WASM_OPT_VERSION)) {
  console.error(`${app}: binaryen ${WASM_OPT_VERSION} wasm-opt must be on PATH (found: ${wasmOpt.trim()}).`);
  process.exit(1);
}

const envWithToolchain = { ...process.env, RUSTUP_TOOLCHAIN: RUST_VERSION };
const rustc = (...flags) => execFileSync('rustc', flags, { cwd: wasmCrateDir, encoding: 'utf8', env: envWithToolchain }).trim();
const info = rustc('-vV');
const release = info.match(/^release: (\S+)$/m)[1];
if (release !== RUST_VERSION) {
  console.error(`${app}: rustc ${RUST_VERSION} builds the committed module (found ${release}). Install it with 'rustup toolchain install ${RUST_VERSION} --target wasm32-unknown-unknown'.`);
  process.exit(1);
}
const commit = info.match(/^commit-hash: (\S+)$/m)[1];

function stageWorkspace() {
  const stage = mkdtempSync(join(tmpdir(), `${app}-wasm-stage-`));
  const skipTarget = (src) => basename(src) !== 'target';

  writeFileSync(
    join(stage, 'Cargo.toml'),
    [
      '[workspace]',
      `members = ["packages/${app}/wasm"]`,
      'resolver = "2"',
      '',
      '[profile.release]',
      'opt-level = 3',
      'lto = true',
      'panic = "abort"',
      '',
    ].join('\n'),
  );
  copyFileSync(join(wasmCrateDir, 'Cargo.lock'), join(stage, 'Cargo.lock'));

  const wasmDest = join(stage, `packages/${app}/wasm`);
  cpSync(wasmCrateDir, wasmDest, { recursive: true, filter: skipTarget });
  const wasmManifestPath = join(wasmDest, 'Cargo.toml');
  const wasmManifest = readFileSync(wasmManifestPath, 'utf8')
    .replace(/\n?\[profile\.release\][\s\S]*?(?=\n\[|$)/, '\n')
    .replace(/\n?\[workspace\]\s*$/m, '\n');
  writeFileSync(wasmManifestPath, wasmManifest);

  const coreDest = join(stage, `exes/${app}/core`);
  cpSync(join(root, `exes/${app}/core`), coreDest, { recursive: true, filter: skipTarget });
  const coreManifestPath = join(coreDest, 'Cargo.toml');
  writeFileSync(coreManifestPath, readFileSync(coreManifestPath, 'utf8').replace(/\n?\[workspace\]\s*$/m, '\n'));

  const commonDest = join(stage, 'exes/synth-common');
  cpSync(join(root, 'exes/synth-common'), commonDest, { recursive: true, filter: skipTarget });
  const commonManifestPath = join(commonDest, 'Cargo.toml');
  const commonManifest = readFileSync(commonManifestPath, 'utf8')
    .replace(/\n?\[workspace\]\s*$/m, '\n')
    .replace(/^cli\s*=.*$/m, 'cli = []')
    .replace(/^metal\s*=.*$/m, 'metal = []')
    .replace(/^(?:serde_json|sha2)\s*=.*\r?\n?/gm, '')
    .replace(/\n?\[target\.'cfg\(target_os = "macos"\)'\.dependencies\][\s\S]*?(?=\n\[|$)/, '\n');
  writeFileSync(commonManifestPath, commonManifest);

  const niftiDest = join(stage, 'exes/nifti');
  cpSync(join(root, 'exes/nifti'), niftiDest, { recursive: true, filter: skipTarget });
  const niftiManifestPath = join(niftiDest, 'Cargo.toml');
  const niftiManifest = readFileSync(niftiManifestPath, 'utf8')
    .replace(/\n?\[workspace\]\s*$/m, '\n')
    .replace(/^gzip-zlib-rs\s*=.*$/m, 'gzip-zlib-rs = []');
  writeFileSync(niftiManifestPath, niftiManifest);

  return stage;
}

const stage = stageWorkspace();
const optOut = join(stage, `${app}.opt.wasm`);
let bytes;
try {
  const remap = [
    [stage, '/webapps'],
    [process.env.CARGO_HOME ?? join(homedir(), '.cargo'), '/cargo'],
    [join(rustc('--print', 'sysroot'), 'lib/rustlib/src/rust'), `/rustc/${commit}`],
  ].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);

  execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '-p', spec.crateName], {
    cwd: stage,
    stdio: 'inherit',
    env: {
      ...envWithToolchain,
      CARGO_TARGET_DIR: targetDir,
      RUSTFLAGS: ['-C', `link-arg=--max-memory=${spec.maxMemory}`, ...remap].join(' '),
    },
  });
  const built = join(targetDir, 'wasm32-unknown-unknown/release', spec.artifact);
  execFileSync('wasm-opt', ['-O3', '--strip-producers', built, '-o', optOut], { stdio: 'inherit' });
  bytes = readFileSync(optOut);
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
    console.log(`PASS ${spec.out} equals a rebuild from source (${bytes.length} bytes, sha256 ${sha(bytes)})`);
  } else {
    console.error(`FAIL ${spec.out} differs from a rebuild from source: committed ${current ? sha(current) : 'missing'}, rebuilt ${sha(bytes)}.`);
    console.error(`Run 'make -C packages/${app} wasm' on Linux with rustc ${RUST_VERSION} and binaryen ${WASM_OPT_VERSION} and commit ${spec.out}.`);
    process.exitCode = 1;
  }
} else {
  mkdirSync(join(committed, '..'), { recursive: true });
  writeFileSync(committed, bytes);
  console.log(`${app}: wrote ${spec.out} (${bytes.length} bytes, sha256 ${sha(bytes)})`);
}
