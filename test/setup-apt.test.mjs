import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPAIR_SCRIPT = join(REPO_ROOT, '.github/actions/setup-apt/repair-ubuntu-sources.sh');

function makeFakeRoot(t, {
  osRelease = 'ID=ubuntu\nVERSION_CODENAME=resolute\n',
  sourcesList = '# Ubuntu sources have moved to /etc/apt/sources.list.d/ubuntu.sources\n',
  ubuntuSources = '',
  mirrors = 'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\n',
  keyring = true,
  chromeLists = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'setup-apt-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'etc/apt/sources.list.d'), { recursive: true });
  mkdirSync(join(root, 'etc/apt/apt.conf.d'), { recursive: true });
  mkdirSync(join(root, 'usr/share/keyrings'), { recursive: true });
  if (osRelease !== null) writeFileSync(join(root, 'etc/os-release'), osRelease);
  if (sourcesList !== null) writeFileSync(join(root, 'etc/apt/sources.list'), sourcesList);
  if (ubuntuSources !== null) writeFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), ubuntuSources);
  if (mirrors !== null) writeFileSync(join(root, 'etc/apt/apt-mirrors.txt'), mirrors);
  if (keyring) writeFileSync(join(root, 'usr/share/keyrings/ubuntu-archive-keyring.gpg'), 'keyring');
  if (chromeLists) {
    writeFileSync(join(root, 'etc/apt/sources.list.d/google-chrome.list'), 'deb http://dl.google.com/linux/chrome/deb/ stable main\n');
    writeFileSync(join(root, 'etc/apt/sources.list.d/google-chrome.sources'), 'Types: deb\n');
  }
  return root;
}

function runRepair(root, extraEnv = {}) {
  return execFileSync('bash', [REPAIR_SCRIPT], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RUNNER_OS: 'Linux',
      NEURODESK_APT_ROOT: root,
      ImageOS: 'ubuntu26',
      ImageVersion: '20261207.23.1',
      ...extraEnv,
    },
  });
}

test('repairs 0-byte ubuntu.sources using mirror+file when apt-mirrors.txt is populated', (t) => {
  const root = makeFakeRoot(t, { ubuntuSources: '', chromeLists: true });
  const stdout = runRepair(root);

  assert.match(stdout, /::warning title=Repaired empty Ubuntu apt sources::/);
  assert.match(stdout, /actions\/runner-images#15501/);
  assert.equal(existsSync(join(root, 'etc/apt/sources.list.d/google-chrome.list')), false);
  assert.equal(existsSync(join(root, 'etc/apt/sources.list.d/google-chrome.sources')), false);
  assert.equal(readFileSync(join(root, 'etc/apt/apt.conf.d/99-ci-retries'), 'utf8'), 'Acquire::Retries "5";\n');

  const restored = readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8');
  assert.match(restored, /^URIs: mirror\+file:\/etc\/apt\/apt-mirrors\.txt$/m);
  assert.match(restored, /^Suites: resolute resolute-updates resolute-backports$/m);
  assert.match(restored, /^Suites: resolute-security$/m);
  assert.match(restored, /^Components: main universe restricted multiverse$/m);
  assert.match(restored, /^Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg$/m);
});

test('isolates the optional Microsoft feed only on hosted Ubuntu 26.04 runners', (t) => {
  const root = makeFakeRoot(t, { ubuntuSources: 'URIs: https://archive.ubuntu.com/ubuntu/\n' });
  const dir = join(root, 'etc/apt/sources.list.d');
  const url = 'https://packages.microsoft.com/ubuntu/26.04/prod';
  const feeds = {
    'microsoft-prod.list': `deb [arch=amd64] ${url} resolute main\n`,
    'microsoft-prod.sources': `Types: deb\nURIs: ${url}/\nSuites: resolute\nComponents: main\n`,
  };
  for (const [name, contents] of Object.entries(feeds)) writeFileSync(join(dir, name), contents);
  runRepair(root, { RUNNER_ENVIRONMENT: 'self-hosted' });
  for (const name of Object.keys(feeds)) assert.ok(existsSync(join(dir, name)));
  for (let attempt = 0; attempt < 2; attempt++) runRepair(root, { RUNNER_ENVIRONMENT: 'github-hosted' });
  for (const [name, contents] of Object.entries(feeds)) {
    assert.equal(existsSync(join(dir, name)), false);
    assert.equal(readFileSync(join(dir, name + '.disabled'), 'utf8'), contents);
  }
  const unrelated = join(dir, 'microsoft-prod.list');
  writeFileSync(unrelated, 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n');
  runRepair(root, { RUNNER_ENVIRONMENT: 'github-hosted' });
  assert.ok(existsSync(unrelated));
});

test('falls back to archive.ubuntu.com and security.ubuntu.com when apt-mirrors.txt is missing', (t) => {
  const root = makeFakeRoot(t, { ubuntuSources: '', mirrors: null });
  runRepair(root, { NEURODESK_DPKG_ARCH: 'amd64' });

  const restored = readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8');
  assert.match(restored, /^URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/$/m);
  assert.match(restored, /^URIs: https:\/\/security\.ubuntu\.com\/ubuntu\/$/m);
});

test('uses ports.ubuntu.com fallback for noble arm64 when apt-mirrors.txt is missing', (t) => {
  const root = makeFakeRoot(t, {
    osRelease: 'ID="ubuntu"\nVERSION_CODENAME="noble"',
    ubuntuSources: null,
    mirrors: null,
  });
  runRepair(root, { NEURODESK_DPKG_ARCH: 'arm64' });

  const restored = readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8');
  assert.match(restored, /^URIs: http:\/\/ports\.ubuntu\.com\/ubuntu-ports\/$/m);
  assert.match(restored, /^Suites: noble noble-updates noble-backports$/m);
});

test('repairs ubuntu.sources pointing at an empty apt-mirrors.txt', (t) => {
  const root = makeFakeRoot(t, {
    ubuntuSources: 'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute\n',
    mirrors: '',
  });
  runRepair(root, { NEURODESK_DPKG_ARCH: 'amd64' });

  const restored = readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8');
  assert.match(restored, /^URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/$/m);
});

test('leaves healthy DEB822 ubuntu.sources untouched', (t) => {
  const original = 'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute\n';
  const root = makeFakeRoot(t, { ubuntuSources: original });
  const stdout = runRepair(root);

  assert.equal(stdout, '');
  assert.equal(readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8'), original);
});

test('leaves Ubuntu 22.04 sources.list untouched', (t) => {
  const root = makeFakeRoot(t, {
    osRelease: 'ID=ubuntu\nVERSION_CODENAME=jammy\n',
    sourcesList: 'deb http://azure.archive.ubuntu.com/ubuntu/ jammy main universe\n',
    ubuntuSources: null,
  });
  const stdout = runRepair(root);

  assert.equal(stdout, '');
  assert.equal(existsSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources')), false);
});

test('is a no-op on non-Linux runners', (t) => {
  const root = makeFakeRoot(t, { ubuntuSources: '' });
  const stdout = runRepair(root, { RUNNER_OS: 'macOS' });

  assert.equal(stdout, '');
  assert.equal(readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8'), '');
});

test('is a no-op on non-Ubuntu Linux distributions', (t) => {
  const root = makeFakeRoot(t, { osRelease: 'ID=debian\nVERSION_CODENAME=trixie\n', ubuntuSources: '' });
  const stdout = runRepair(root);

  assert.equal(stdout, '');
  assert.equal(readFileSync(join(root, 'etc/apt/sources.list.d/ubuntu.sources'), 'utf8'), '');
});

test('fails loudly when ubuntu.sources is empty and VERSION_CODENAME or keyring is missing', (t) => {
  const noCodename = makeFakeRoot(t, { osRelease: 'ID=ubuntu\n', ubuntuSources: '' });
  assert.throws(() => runRepair(noCodename), /VERSION_CODENAME is unset/);

  const noKeyring = makeFakeRoot(t, { ubuntuSources: '', keyring: false });
  assert.throws(() => runRepair(noKeyring), /keyring .* was not found/);
});

test('Ubuntu browser jobs use the shared Chromium installer with apt repair', () => {
  for (const [workflow, job] of [
    ['ci', 'homepage-easter-egg'],
    ['hmc-registration', 'browser-worker'],
    ['musclemap-parity', 'parity'],
    ['node-drivers', 'browser'],
  ]) {
    const { jobs } = YAML.parse(readFileSync(join(REPO_ROOT, `.github/workflows/${workflow}.yml`), 'utf8'));
    const { steps } = jobs[job];
    const install = steps.findIndex(step => step.run === 'pnpm install --frozen-lockfile');
    const browser = steps.findIndex(step => step.uses === './.github/actions/setup-playwright');
    assert.ok(install >= 0 && browser > install, `${workflow}/${job}`);
  }
});

test('setup-playwright and ci.yml package-tests invoke setup-apt before installing packages', () => {
  const setupPlaywright = YAML.parse(readFileSync(join(REPO_ROOT, '.github/actions/setup-playwright/action.yml'), 'utf8'));
  const aptIndex = setupPlaywright.runs.steps.findIndex((step) => step.uses === './.github/actions/setup-apt');
  const installIndex = setupPlaywright.runs.steps.findIndex((step) => typeof step.run === 'string' && step.run.includes('@playwright/test/cli.js'));
  assert.ok(aptIndex >= 0 && installIndex > aptIndex, 'setup-playwright runs setup-apt before playwright install');

  const ci = YAML.parse(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  const pkgSteps = ci.jobs['package-tests'].steps;
  const pkgAptIndex = pkgSteps.findIndex((step) => step.uses === './.github/actions/setup-apt');
  const pkgInstallIndex = pkgSteps.findIndex((step) => typeof step.run === 'string' && step.run.includes('apt-get'));
  assert.ok(pkgAptIndex >= 0 && pkgInstallIndex > pkgAptIndex, 'ci.yml package-tests runs setup-apt before apt-get');
});
