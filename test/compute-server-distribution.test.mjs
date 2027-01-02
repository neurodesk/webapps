import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packageComputeServer, checkFrontend } from '../scripts/package-compute-server.mjs';
import { readComputeReleaseNotes, renderComputeReleaseNotes } from '../scripts/compute-release-notes.mjs';

async function fixture() {
  const directory = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'compute-distribution-'));
  const frontend = join(directory, 'frontend');
  await mkdir(join(frontend, 'assets'), { recursive: true });
  await writeFile(join(frontend, 'index.html'), '<script src="/nesvor/assets/app.js"></script><script src="./app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id="test"></script>');
  await writeFile(join(frontend, 'assets/app.js'), 'import "./dependency.js";');
  await writeFile(join(frontend, 'assets/dependency.js'), 'export const ready = true;');
  await writeFile(join(frontend, 'app-shell.js'), 'export {};');
  await writeFile(join(frontend, 'standalone.json'), JSON.stringify({ apps: { nesvor: { computeServer: { tool: 'nesvor', download: { sha256: 'obsolete' } } } } }));
  const binary = join(directory, 'binary');
  await writeFile(binary, '#!/bin/sh\nexit 0\n');
  const out = join(directory, 'out');
  await mkdir(out);
  return { directory, frontend, binary, out };
}

test('archive contains frontend at its production base and honest runtime manifest', async () => {
  const fixtureData = await fixture();
  try {
    const metadata = await packageComputeServer({ ...fixtureData, version: '0.1.20260921' });
    const archive = join(fixtureData.out, metadata.archive);
    const bytes = await readFile(archive);
    assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(metadata.bytes, bytes.length);
    const extract = join(fixtureData.directory, 'extracted');
    await mkdir(extract);
    const result = spawnSync('tar', ['-xz'], { cwd: extract, input: bytes, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const bundle = join(extract, 'neurodesk-compute-0.1.20260921-linux-x64');
    await checkFrontend(join(bundle, 'www'));
    assert.match(await readFile(join(bundle, 'www/index.html'), 'utf8'), /url=\/nesvor\//);
    assert.doesNotMatch(await readFile(join(bundle, 'www/nesvor/index.html'), 'utf8'), /data-ga4-measurement-id/);
    const catalog = JSON.parse(await readFile(join(bundle, 'www/nesvor/standalone.json'), 'utf8'));
    assert.deepEqual(catalog.apps.nesvor.computeServer, { tool: 'nesvor', bundled: true });
    const runtime = JSON.parse(await readFile(join(bundle, 'runtime.json'), 'utf8'));
    assert.equal(runtime.scientificRuntimeBundled, false);
    assert.match(runtime.image, /@sha256:[a-f0-9]{64}$/);
    // Windows keeps no execute permission on the extracted copy.
    if (process.platform !== 'win32') assert.ok((await stat(join(bundle, 'start.sh'))).mode & 0o100);
    assert.match(await readFile(join(bundle, 'start.sh'), 'utf8'), /--www/);
    const install = await readFile(join(bundle, 'INSTALL.md'), 'utf8');
    // Everything that changes the start command comes before the server is left running.
    const [setUp, connect] = install.split('\n## Connect\n');
    for (const flag of ['--tls-cert', '--allow-origin']) assert.ok(setUp.includes(flag) && !connect.split('\n## ')[0].includes(flag), `${flag} belongs to the start step`);
    assert.match(setUp, /cloud machine, allow incoming TCP port 8765 .*only from the public address of the computer with your browser/);
    assert.match(connect, /cloud machine's public address is often not printed/);
    assert.match(install, /Histology to MRI \| Optional: Turing generation \(2018\) or newer, driver 525\.60\.13 or newer \(tested with 535; Blackwell cards such as the RTX 50 series need 570\.26 or newer\)/);
    const { containers } = JSON.parse(await readFile(new URL('../registry/neurocontainers.json', import.meta.url), 'utf8'));
    for (const id of ['nesvor', 'spinalcordtoolbox', 'histo2mri']) assert.ok(install.includes(`docker pull ${containers[id].image}\n`), `INSTALL.md pulls ${id}`);
    assert.match(install, /--retain 24h/);
    assert.match(install, /clinical use, .*--tls-cert .*openssl x509 .*-fingerprint -sha256 .*Continue only if they match/s);
    assert.match(install, /Local network access/);
    assert.match(install, /microscopyapps\.sciget\.org/);
    assert.match(install, /--allow-origin/);
    assert.doesNotMatch(install, /Cryo-EM/, 'this archive has no cryo-EM page');
    assert.match(install, /"Process with" to the option that starts with "Remote"/);
    const nesvor = await readFile(new URL('../apps/nesvor/index.html', import.meta.url), 'utf8');
    const remote = [...nesvor.matchAll(/<option value="([^"]+)"[^>]*>Remote/g)].map(([, value]) => value);
    assert.deepEqual(remote, ['remote'], 'the guide names one option of the app');
  } finally { await rm(fixtureData.directory, { recursive: true, force: true }); }
});

test('packaging fails when a production asset or module dependency is missing', async () => {
  const fixtureData = await fixture();
  const nextOut = async name => {
    const dir = join(fixtureData.directory, name);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  try {
    await rm(join(fixtureData.frontend, 'assets/dependency.js'));
    await assert.rejects(
      packageComputeServer({ ...fixtureData, out: await nextOut('out-missing'), version: '0.1.20260921' }),
      /nesvor\/assets\/app\.js -> \.\/dependency\.js/,
    );

    const cases = [
      ['minified named import', 'import{a}from"./gone-named.js";', './gone-named.js'],
      ['minified side-effect import', 'import"./gone-side.js";', './gone-side.js'],
      ['minified re-export', 'export{a}from"./gone-reexport.js";', './gone-reexport.js'],
      ['worker self.location URL', 'new URL("./gone.wasm",self.location.href);', './gone.wasm'],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [label, snippet, expectedRef] = cases[i];
      await writeFile(join(fixtureData.frontend, 'assets/app.js'), `${snippet}\n`);
      await assert.rejects(
        packageComputeServer({ ...fixtureData, out: await nextOut(`out-case-${i}`), version: '0.1.20260921' }),
        new RegExp(`nesvor/assets/app\\.js -> ${expectedRef.replaceAll('.', '\\.')}`),
        `${label} must fail packaging when target is absent`,
      );
    }

    await writeFile(join(fixtureData.frontend, 'assets/app.js'), 'const dir = new URL("../assets/", import.meta.url);\nexport default dir;\n');
    const ok = await packageComputeServer({ ...fixtureData, out: await nextOut('out-dir-ok'), version: '0.1.20260921' });
    assert.ok(ok.archive);
  } finally { await rm(fixtureData.directory, { recursive: true, force: true }); }
});

test('archive serves the cryo-em app marked as the server’s own page, keeping its cluster setup', async () => {
  const fixtureData = await fixture();
  try {
    const cryoEm = join(fixtureData.directory, 'cryo-em');
    await mkdir(join(cryoEm, 'assets'), { recursive: true });
    await writeFile(join(cryoEm, 'index.html'), '<html><head><title>Cryo-EM</title></head><script src="/cryo-em/assets/app.js"></script><script src="./app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id="test"></script></html>');
    await writeFile(join(cryoEm, 'assets/app.js'), 'export {};');
    await writeFile(join(cryoEm, 'app-shell.js'), 'export {};');
    await writeFile(join(cryoEm, 'standalone.json'), JSON.stringify({ apps: { 'cryo-em': { computeServer: { runner: 'slurm', download: { sha256: 'obsolete' } } } } }));
    const metadata = await packageComputeServer({ ...fixtureData, cryoEmFrontend: cryoEm, version: '0.1.20260921' });
    const extract = join(fixtureData.directory, 'extracted');
    await mkdir(extract);
    assert.equal(spawnSync('tar', ['-xz'], { cwd: extract, input: await readFile(join(fixtureData.out, metadata.archive)) }).status, 0);
    const bundle = join(extract, 'neurodesk-compute-0.1.20260921-linux-x64');
    await checkFrontend(join(bundle, 'www'));
    const index = await readFile(join(bundle, 'www/cryo-em/index.html'), 'utf8');
    assert.match(index, /<meta name="neurodesk-compute" content="same-origin" \/>/);
    assert.doesNotMatch(index, /data-ga4-measurement-id/);
    assert.match(await readFile(join(bundle, 'www/index.html'), 'utf8'), /href="\/cryo-em\/"/);
    const catalog = JSON.parse(await readFile(join(bundle, 'www/cryo-em/standalone.json'), 'utf8'));
    assert.deepEqual(catalog.apps['cryo-em'].computeServer, { runner: 'slurm' });
    const install = await readFile(join(bundle, 'INSTALL.md'), 'utf8');
    assert.match(install, /neurodesk-compute cryo-em/);
    assert.match(install, /https:\/\/microscopyapps\.sciget\.org/);
  } finally { await rm(fixtureData.directory, { recursive: true, force: true }); }
});

test('compute-server release notes cover the current Cargo.toml version and reject stale or malformed entries', async () => {
  const cargoToml = await readFile(new URL('../exes/compute-server/Cargo.toml', import.meta.url), 'utf8');
  const cargoLock = await readFile(new URL('../exes/compute-server/Cargo.lock', import.meta.url), 'utf8');
  const versionMatch = /^version = "(\d+\.\d+\.\d{8})"\r?$/m.exec(cargoToml);
  assert.ok(versionMatch, 'exes/compute-server/Cargo.toml has a MAJOR.MINOR.YYYYMMDD version');
  const version = versionMatch[1];
  assert.match(cargoLock, new RegExp(`name = "compute-server"\\r?\\nversion = "${version.replaceAll('.', '\\.')}"`), 'Cargo.lock matches Cargo.toml');

  const rendered = await readComputeReleaseNotes(version);
  assert.ok(rendered.includes(version), 'rendered release notes contain the current version');
  assert.match(rendered, /result\.json/, 'rendered release notes include the result.json upgrade warning');

  const sample = 'Overview text.\n\n## Changes\n\n### 0.4.20261225\n\n- Second release.\n\n### 0.4.20261218\n\n- First release.\n';
  const latest = renderComputeReleaseNotes('0.4.20261225', sample);
  assert.equal(latest, 'Overview text.\n\n## What is new in 0.4.20261225\n\n- Second release.\n');
  assert.doesNotMatch(latest, /First release/);
  const earlier = renderComputeReleaseNotes('0.4.20261218', sample);
  assert.equal(earlier, 'Overview text.\n\n## What is new in 0.4.20261218\n\n- First release.\n');
  assert.doesNotMatch(earlier, /Second release/);

  assert.throws(() => renderComputeReleaseNotes('0.4.20261226', sample), /Missing release notes entry for 0\.4\.20261226/);
  assert.throws(() => renderComputeReleaseNotes('0.4.1', sample), /Expected MAJOR\.MINOR\.YYYYMMDD/);
  assert.throws(() => renderComputeReleaseNotes('0.4.20261225', 'Overview only.\n'), /missing a "## Changes" section/);
  assert.throws(() => renderComputeReleaseNotes('0.4.20261225', 'Overview.\n\n## Changes\n\n### 0.4.20261225\n\n'), /entry for 0\.4\.20261225 is empty/);
  assert.throws(
    () => renderComputeReleaseNotes('0.4.20261225', 'Overview.\n\n## Changes\n\n### 0.4.20261225\n\n- A\n\n### 0.4.20261225\n\n- B\n'),
    /Duplicate release notes entry for 0\.4\.20261225/,
  );

  const scratch = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'compute-release-notes-'));
  try {
    const outFile = join(scratch, 'release-notes.md');
    const script = fileURLToPath(new URL('../scripts/compute-release-notes.mjs', import.meta.url));
    const cli = spawnSync(process.execPath, [script, version, '--out', outFile], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(await readFile(outFile, 'utf8'), rendered);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
