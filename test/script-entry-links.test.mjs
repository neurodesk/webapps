import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// Each script refuses to run without its arguments or settings, so silence means it never started.
const scripts = {
  'scripts/desktop/scientific-evidence.mjs': /Unknown evidence command/,
  'scripts/dispatch-native-release.mjs': /Usage: dispatch-native-release\.mjs/,
  'scripts/package-compute-server.mjs': /Missing --binary/,
  'scripts/publish-app-release.mjs': /Usage: node scripts\/publish-app-release\.mjs/,
  'scripts/verify-compute-release.mjs': /Usage: node scripts\/verify-compute-release\.mjs/,
  'scripts/verify-nesvor-browser.mjs': /NESVOR_BROWSER_URL/,
  'scripts/verify-nesvor-real.mjs': /Set TMPDIR/,
  'packages/samsrf/validation/matlab/oci_identity.mjs': /Usage: node oci_identity\.mjs/,
};

function run(...args) {
  // Windows reads environment names in any case.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NESVOR_|TMPDIR$)/i.test(name)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });
}

test('release and validation scripts run from a checkout reached through a link', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'script-entry-'));
  try {
    const linked = join(directory, 'checkout');
    await symlink(root, linked, 'junction');
    await Promise.all(Object.entries(scripts).map(([script, message]) => t.test(script, async () => {
      const { status, stderr } = await run(join(linked, script));
      assert.equal(status, 1, stderr || 'the script exited without running');
      assert.match(stderr, message);
    })));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('importing a script does not run it when the first argument is not a file', async (t) => {
  await Promise.all(Object.keys(scripts).map(script => t.test(script, async () => {
    const source = `await import(${JSON.stringify(pathToFileURL(join(root, script)).href)}); console.error('imported');`;
    const { status, stderr } = await run('--input-type=module', '--eval', source, 'not-a-file');
    assert.equal(status, 0, stderr);
    assert.equal(stderr.trim(), 'imported');
  })));
});

test('every script that checks whether it was started directly compares real paths', () => {
  const pattern = String.raw`process\.argv\[1\].*import\.meta\.url|import\.meta\.url.*process\.argv\[1\]`;
  // Generated Emscripten loaders match too, with everything on one very long line.
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
  const checks = execFileSync('git', ['grep', '--no-color', '-nE', pattern, '--', '*.js', '*.mjs', '*.ts'], options)
    .split('\n')
    .filter(line => line && line.length < 500);
  assert.ok(checks.some(line => line.startsWith('scripts/lint.mjs:')), 'the search finds the known checks');
  // isEntry in packages/samsrf/validation/matlab/run_web_matrix.mjs compares real paths itself.
  const weak = checks.filter(line => !/realpathSync\(process\.argv\[1\]\)|isEntry\(/.test(line));
  assert.deepEqual(weak, [], 'through a link these do nothing and exit 0; copy the check in scripts/lint.mjs');
});
