// Build native multi-threaded `shoreline` (exes/dwi/shoreline) and stage `sdc.wasm`
// into packages/dwicorrect/native/ for portable CLI packaging.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(pkgDir, '..', '..');
const dwiDir = join(repoRoot, 'exes', 'dwi');
const nativeDir = join(pkgDir, 'native');
const isWin = process.platform === 'win32';
const exeName = isWin ? 'shoreline.exe' : 'shoreline';

mkdirSync(nativeDir, { recursive: true });

const env = { ...process.env };
if (isWin) {
  env.RUSTFLAGS = `${env.RUSTFLAGS ?? ''} -C target-feature=+crt-static`.trim();
}

execFileSync('cargo', ['build', '--locked', '--release', '-p', 'dwi-shoreline'], {
  cwd: dwiDir,
  env,
  stdio: 'inherit',
});

const built = join(dwiDir, 'target', 'release', exeName);
const destExe = join(nativeDir, exeName);
copyFileSync(built, destExe);
if (!isWin) chmodSync(destExe, 0o755);

const sdcWasm = join(repoRoot, 'packages', 'sdc', 'src', 'sdc.wasm');
copyFileSync(sdcWasm, join(nativeDir, 'sdc.wasm'));
console.log(`Staged ${destExe} and ${join(nativeDir, 'sdc.wasm')}`);
