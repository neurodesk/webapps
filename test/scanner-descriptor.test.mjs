import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAppContract } from '../scripts/lib/app-automation.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  buildScannerDescriptor,
  descriptorSha256,
  expandScannerCommand,
  validateScannerDescriptor,
} from '../scripts/lib/scanner-descriptor.mjs';
import {
  buildScannerCatalog,
  generateEd25519Keypair,
  signScannerCatalog,
  verifyScannerCatalog,
} from '../scripts/scanner-catalog.mjs';

const SCANNER_APPS = [
  'bison',
  'brain-extraction',
  'brainchop',
  'degibbs',
  'dwidenoise',
  'musclemap',
  'n4',
  'synthseg',
  'synthsr',
  'totalsegmentator',
  'tumour-report',
  'white-matter-lesions',
];

test('all 12 scanner apps parse through automation.json and produce valid scanner.json descriptors', async () => {
  for (const appId of SCANNER_APPS) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    assert.ok(contract.operations[contract.defaultOperation].scanner, `${appId}: missing scanner binding`);
    for (const target of ['linux-x64', 'windows-x64']) {
      const exe = target === 'windows-x64' ? `${appId}.exe` : appId;
      const descriptor = buildScannerDescriptor({
        contract,
        version: pkg.version,
        target,
        executable: exe,
        archiveLayout: appId === 'synthsr' ? 'flat' : 'single-top-dir',
      });
      validateScannerDescriptor(descriptor);
      assert.equal(descriptor.app, appId);
      assert.equal(descriptor.target, target);
      assert.match(descriptorSha256(descriptor), /^[a-f0-9]{64}$/);
    }
  }
});

test('scanner descriptor validator enforces closed placeholder grammar and safe paths', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'apps/n4/package.json'), 'utf8'));
  const contract = await loadAppContract({ id: 'n4' }, pkg.version);
  const valid = buildScannerDescriptor({ contract, version: pkg.version, target: 'linux-x64', executable: 'n4' });

  // Disallowed executable paths
  for (const badExe of ['../n4', '/usr/bin/n4', 'bin\\n4.exe', '']) {
    assert.throws(() => validateScannerDescriptor({ ...valid, executable: badExe }), /unsafe executable/);
  }
  // Disallowed placeholders / unbalanced braces
  assert.throws(
    () => validateScannerDescriptor({ ...valid, invocation: { ...valid.invocation, args: ['{shell:rm}', '{output_dir}'] } }),
    /disallowed placeholder/,
  );
  assert.throws(
    () => validateScannerDescriptor({ ...valid, invocation: { ...valid.invocation, args: ['{input:unknown}', '{output_dir}'] } }),
    /unknown input placeholder/,
  );
  assert.throws(
    () => validateScannerDescriptor({ ...valid, invocation: { ...valid.invocation, args: ['{input:image', '{output_dir}'] } }),
    /unbalanced braces/,
  );
  // Unknown option / quantitative output without UCUM unit / unexpected top-level field
  assert.throws(
    () => validateScannerDescriptor({ ...valid, outputs: [{ ...valid.outputs[0], encoding: 'quantitative-map' }] }),
    /ucumUnit/,
  );
  assert.throws(
    () => validateScannerDescriptor({ ...valid, unexpectedExtraKey: true }),
    /unexpected top-level field/,
  );
  // Non-volume inputs carry kind="sidecar", volume inputs carry kind="volume"
  assert.equal(valid.inputs.find((i) => i.role === 'image').kind, 'volume');
  assert.equal(valid.inputs.find((i) => i.role === 'bval').kind, 'sidecar');
  assert.equal(valid.inputs.find((i) => i.role === 'sidecar').kind, 'sidecar');
});

test('expandScannerCommand drives all 4 pilot descriptors into exact literal argv vectors', async () => {
  const load = async (id, exe) => {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', id, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id }, pkg.version);
    return buildScannerDescriptor({ contract, version: pkg.version, target: 'linux-x64', executable: exe });
  };
  const n4 = await load('n4', 'n4');
  assert.deepEqual(
    expandScannerCommand(n4, { inputs: { image: '/in/t1.nii.gz' }, outputDir: '/out', reportPath: '/out/report.json' }),
    ['/in/t1.nii.gz', '/out', '--report', '/out/report.json'],
  );

  const bison = await load('bison', 'bison');
  assert.deepEqual(
    expandScannerCommand(bison, {
      inputs: { t1: '/in/t1.nii.gz', flair: '/in/flair.nii.gz' },
      outputDir: '/out',
      reportPath: '/out/report.json',
    }),
    ['--t1', '/in/t1.nii.gz', '--output', '/out', '--offline', '--report', '/out/report.json', '--flair', '/in/flair.nii.gz'],
  );

  const synthsr = await load('synthsr', 'synthsr');
  assert.deepEqual(
    expandScannerCommand(synthsr, {
      inputs: { image: '/in/t1.nii.gz' },
      outputFile: '/out/synth.nii.gz',
      reportPath: '/out/report.json',
      options: { ct: true, flip: false, sharpen: true },
    }),
    ['/in/t1.nii.gz', '/out/synth.nii.gz', '--device', 'cpu', '--quiet', '--report', '/out/report.json', '--ct', '--no-flip'],
  );

  const dwi = await load('dwidenoise', 'dwidenoise');
  assert.deepEqual(
    expandScannerCommand(dwi, {
      inputs: { image: '/in/dwi.nii.gz', bval: '/in/dwi.bval' },
      outputDir: '/out',
      reportPath: '/out/report.json',
    }),
    ['/in/dwi.nii.gz', '/out', '--report', '/out/report.json', '--bval', '/in/dwi.bval'],
  );

  // TotalSegmentator defaults to MRI task total_mr (never CT total)
  const ts = await load('totalsegmentator', 'totalsegmentator');
  const tsTaskOpt = ts.options.find((o) => o.name === 'task');
  assert.equal(tsTaskOpt.default, 'total_mr');
  assert.ok(!tsTaskOpt.enum.includes('total'), 'CT task must not be offered on MRI scanners');
  const tsArgv = expandScannerCommand(ts, { inputs: { image: '/in/mr.nii.gz' }, outputDir: '/out', reportPath: '/out/report.json' });
  assert.ok(tsArgv.includes('total_mr'));
  assert.ok(!tsArgv.includes('total'));

  // Brain extraction default expansion never passes BET-only --fractional-intensity to mindgrab
  const be = await load('brain-extraction', 'brain-extraction');
  const beArgv = expandScannerCommand(be, { inputs: { image: '/in/t1.nii.gz' }, outputDir: '/out', reportPath: '/out/report.json' });
  assert.ok(!beArgv.includes('--fractional-intensity'));
  assert.ok(!beArgv.includes('--no-csf'));
});

test('scanner-catalog.json binds all 12 apps and verifies Ed25519 signatures (rejecting tampering)', async () => {
  const catalog = await buildScannerCatalog();
  assert.deepEqual(Object.keys(catalog.apps).sort(), SCANNER_APPS);
  for (const appId of SCANNER_APPS) {
    const targets = catalog.apps[appId].archives.map((a) => a.target).sort();
    assert.deepEqual(targets, ['linux-x64', 'windows-x64'], `${appId}: expected linux-x64 and windows-x64 archives`);
  }
  const { privateKeyPem, publicKeyPem } = generateEd25519Keypair();
  const sig = signScannerCatalog(catalog, privateKeyPem);
  assert.equal(verifyScannerCatalog(catalog, sig, publicKeyPem), true);

  // Tampering with an archive SHA-256 or mismatched keyId must fail signature verification.
  const tampered = structuredClone(catalog);
  tampered.apps.n4.archives[0].sha256 = '0'.repeat(64);
  assert.throws(() => verifyScannerCatalog(tampered, sig, publicKeyPem), /signature verification failed/);
  assert.throws(() => verifyScannerCatalog(catalog, { ...sig, keyId: 'other-key' }, publicKeyPem), /does not match catalog keyId/);
});

test('n4 CLI driven via scanner.json writes a valid --report JSON on a real NIfTI phantom', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'scanner-n4-report-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const { createNiftiFromData, createNiftiHeaderFromVolume } = await import('../packages/components/src/file-io/NiftiUtils.js');
  const n = 16;
  const data = new Float32Array(n ** 3);
  const mask = new Uint8Array(n ** 3);
  for (let z = 3; z < n - 3; z++) {
    for (let y = 3; y < n - 3; y++) {
      for (let x = 3; x < n - 3; x++) {
        const idx = x + n * (y + n * z);
        data[idx] = 100 * (0.7 + (0.6 * x) / (n - 1));
        mask[idx] = 1;
      }
    }
  }
  const header = createNiftiHeaderFromVolume({ hdr: { dims: [3, n, n, n, 1, 1, 1, 1], pixDims: [1, 4, 4, 4, 1, 1, 1, 1] } });
  const inputPath = join(scratch, 'phantom.nii');
  const maskPath = join(scratch, 'mask.nii');
  await writeFile(inputPath, new Uint8Array(createNiftiFromData(data, header, { dims: [n, n, n] })));
  await writeFile(maskPath, new Uint8Array(createNiftiFromData(mask, header, { dims: [n, n, n] })));
  const outDir = join(scratch, 'out');
  const reportPath = join(scratch, 'report.json');
  const pkg = JSON.parse(await readFile(join(repoRoot, 'apps/n4/package.json'), 'utf8'));
  const contract = await loadAppContract({ id: 'n4' }, pkg.version);
  const descriptor = buildScannerDescriptor({ contract, version: pkg.version, target: 'linux-x64', executable: 'n4' });
  const argv = expandScannerCommand(descriptor, { inputs: { image: inputPath }, outputDir: outDir, reportPath });
  // Pass --mask so the fast unit test does not load MindGrab weights.
  execFileSync(process.execPath, [join(repoRoot, 'packages/n4/bin/n4.js'), ...argv, '--mask', maskPath], { stdio: 'pipe' });
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.app, 'n4');
  assert.equal(report.operation, 'correct');
  const imageArt = report.artifacts.find((a) => a.role === 'image');
  assert.ok(imageArt && imageArt.path.endsWith('.nii.gz'), 'report names the corrected image by role');
});

test('shared scanner.json conformance fixtures pass/fail identically', async () => {
  const fixtureDir = join(repoRoot, 'test/fixtures/scanner-descriptor');
  const valid = JSON.parse(await readFile(join(fixtureDir, 'valid-n4.json'), 'utf8'));
  assert.equal(validateScannerDescriptor(valid).app, 'n4');
  for (const badFile of ['invalid-traversal.json', 'invalid-placeholder.json', 'invalid-quant-no-ucum.json']) {
    const bad = JSON.parse(await readFile(join(fixtureDir, badFile), 'utf8'));
    assert.throws(() => validateScannerDescriptor(bad), `${badFile} must be rejected`);
  }
});
