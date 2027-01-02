import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { METHODS } from '../packages/deface/src/pipeline.js';
import { loadAppContract } from '../scripts/lib/app-automation.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  buildScannerDescriptor,
  canonicalJsonBytes,
  descriptorSha256,
  expandScannerCommand,
  resolveScannerOperation,
  validateScannerDescriptor,
} from '../scripts/lib/scanner-descriptor.mjs';
import {
  buildScannerCatalog,
  extractScannerJsonFromArchive,
  generateEd25519Keypair,
  signScannerCatalog,
  verifyScannerCatalog,
} from '../scripts/scanner-catalog.mjs';

const SCANNER_APPS = [
  'ants',
  'ants-denoise',
  'aria-report',
  'asl-perfusion',
  'aurora',
  'b1-b0-mapping',
  'bison',
  'brain-extraction',
  'brain2print',
  'brainchomp',
  'brainchop',
  'brainqcnet',
  'browserqc',
  'calmar',
  'cardiac-cine',
  'carotid-flow',
  'cartilage-t1rho',
  'cest-mri',
  'dce-mri',
  'deface',
  'degibbs',
  'dixon-fat',
  'dsc-mri',
  'dwi2trx',
  'dwicorrect',
  'dwidenoise',
  'easy-mp2rage',
  'edgereg',
  'elastix',
  'fireants',
  'gliomoda',
  'greedy',
  'hippunfold',
  'hmc',
  'ivim-dki',
  'laynii',
  'limbstack',
  'lst-ai',
  'mt-mri',
  'musclemap',
  'myelin-water',
  'n4',
  'niimath',
  'noddi',
  'openads',
  'pc-flow',
  'r2star-iron',
  'sdc',
  'seedseg',
  'spinalcordtoolbox',
  'syncro',
  'synthseg',
  'synthsr',
  't1-mapping',
  't2-mapping',
  'topofit',
  'totalsegmentator',
  'tumour-report',
  'vesselboost',
  'vesselcharter',
  'white-matter-lesions',
];

test('all 61 scanner apps parse through automation.json and produce valid scanner.json descriptors', async () => {
  for (const appId of SCANNER_APPS) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    assert.ok(resolveScannerOperation(contract)?.op?.scanner, `${appId}: missing scanner binding`);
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
      if (descriptor.invocation.capabilities.includes('input.4d-dwi')) {
        const volumeInputs = descriptor.inputs.filter((i) => i.kind === 'volume');
        assert.equal(volumeInputs.length, 1, `${appId}: input.4d-dwi requires exactly 1 volume series input for PRIDE`);
      }
      for (const inp of descriptor.inputs) {
        if (inp.kind === 'volume') {
          assert.equal(inp.type, 'neuro:volume', `${appId}: volume input "${inp.role}" must normalize to type neuro:volume`);
        }
      }
    }
  }
});

const gridChangingOptions = [
  ['deface', 'method', Object.keys(METHODS).filter((name) => METHODS[name].robustfov)],
  ['brainchop', 'saveConform', [true], '--save-conform'],
  ['vesselboost', 'downsample', [2, 3, 4], '--downsample'],
];

for (const [app, name, excluded, omittedFlag] of gridChangingOptions) {
  test(`${app} scanner builders exclude grid-changing ${name} values`, async () => {
    const { version } = JSON.parse(await readFile(join(repoRoot, 'apps', app, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: app }, version);
    const parameter = resolveScannerOperation(contract).op.parameters[name];
    const descriptor = buildScannerDescriptor({ contract, version, target: 'linux-x64', executable: app });
    const option = descriptor.options.find((entry) => entry.name === name);
    const run = { inputs: { image: '/in/head.nii' }, outputDir: '/out', reportPath: '/out/report.json' };
    const argv = expandScannerCommand(descriptor, run);
    assert.equal(descriptor.outputs[0].gridCheck, 'exact-input');
    if (app === 'deface') {
      assert.deepEqual(parameter.enum, Object.keys(METHODS));
      assert.deepEqual(option.enum, parameter.enum.filter((value) => !excluded.includes(value)));
      assert.equal(option.default, 'allineate');
      assert.ok(argv.includes(option.default));
    } else {
      const values = parameter.type === 'boolean' ? [false, true] : parameter.enum;
      assert.deepEqual(values, [parameter.default, ...excluded]);
      assert.equal(option, undefined);
      assert.ok(!argv.includes(omittedFlag));
    }
    const python = execFileSync('python3', ['-c', `
import json, pathlib, sys
sys.path.insert(0, 'scripts/lib')
from scanner_descriptor import build_scanner_descriptor_from_repo
print(json.dumps(build_scanner_descriptor_from_repo(
    pathlib.Path('.'), app_id=sys.argv[1], version=sys.argv[2], target='linux-x64', executable=sys.argv[1])))
`, app, version], { cwd: repoRoot, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(python), descriptor);
  });
}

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

  // NODDI (4D DWI) declares exactly one volume series input so PRIDE max_series==1 holds
  const noddi = await load('noddi', 'noddi');
  assert.deepEqual(
    noddi.inputs.filter((i) => i.kind === 'volume').map((i) => i.role),
    ['image'],
  );

  // VesselCharter diameter map is quantitative (mm) and rejects empty masks
  const vc = await load('vesselcharter', 'vesselcharter');
  assert.equal(vc.outputs[0].encoding, 'quantitative-map');
  assert.equal(vc.outputs[0].ucumUnit, 'mm');
  assert.equal(vc.outputs[0].seriesDescription, 'VesselCharter diameter (mm)');
  assert.equal(vc.outputs[0].allowEmptyMask, false);
  assert.deepEqual(vc.inputs.map((i) => i.role), ['vessels']);

  // DWI2TRX and NODDI expose quantitative diffusion maps with exact UCUM units
  const dwi2trx = await load('dwi2trx', 'dwi2trx');
  assert.equal(dwi2trx.outputs.find((o) => o.role === 'fa').encoding, 'quantitative-map');
  assert.equal(dwi2trx.outputs.find((o) => o.role === 'md').ucumUnit, 'mm2/s');
  assert.equal(noddi.outputs.find((o) => o.role === 'tensor-md').ucumUnit, 'mm2/s');
  assert.equal(noddi.outputs.find((o) => o.role === 'noddi-icvf').encoding, 'quantitative-map');

  // SDC PyHySCO uses _ap/_pa hints, --single-volume, peDir enum, and optional Hz fieldmap
  const sdc = await load('sdc', 'sdc');
  assert.equal(sdc.inputs[0].modalityHint, '_ap');
  assert.equal(sdc.inputs[1].modalityHint, '_pa');
  const fieldOut = sdc.outputs.find((o) => o.role === 'field');
  assert.equal(fieldOut.encoding, 'quantitative-map');
  assert.equal(fieldOut.ucumUnit, 'Hz');
  assert.equal(fieldOut.required, false);
  const sdcArgv = expandScannerCommand(sdc, {
    inputs: { image1: '/in/ap.nii.gz', image2: '/in/pa.nii.gz' },
    outputDir: '/out',
    reportPath: '/out/report.json',
  });
  assert.ok(sdcArgv.includes('--single-volume'));
  assert.ok(sdcArgv.includes('--pe-dir'));

  // IVIM-DKI uses 10*-3.mm2/s for diffusivity and % for IVIM perfusion fraction f
  const ivimDki = await load('ivim-dki', 'ivim-dki');
  assert.equal(ivimDki.outputs.find((o) => o.role === 'md').ucumUnit, '10*-3.mm2/s');
  assert.equal(ivimDki.outputs.find((o) => o.role === 'ivim_f').ucumUnit, '%');

  // ANTs DenoiseImage single-volume 3D workflow
  const antsDenoise = await load('ants-denoise', 'ants-denoise');
  assert.equal(antsDenoise.outputs[0].encoding, 'intensity-image');
  const antsArgv = expandScannerCommand(antsDenoise, {
    inputs: { image: '/in/t1.nii.gz' },
    outputDir: '/out',
    reportPath: '/out/report.json',
  });
  assert.ok(antsArgv.includes('--patch-radius'));
  assert.ok(antsArgv.includes('1'));

  // TopoFit QC output is a burned-in INT16 anatomical overlay (intensity-image) and always conforms
  const tf = await load('topofit', 'topofit');
  assert.equal(tf.outputs[0].encoding, 'intensity-image');
  assert.equal(tf.options.length, 0);
});

test('scanner-catalog.json binds all published scanner apps and verifies Ed25519 signatures (rejecting tampering)', async () => {
  const standalone = JSON.parse(await readFile(join(repoRoot, 'registry/standalone.json'), 'utf8'));
  const expectedPublished = SCANNER_APPS.filter((id) => {
    const dls = (standalone.apps?.[id] ?? standalone[id])?.downloads ?? [];
    return dls.some((d) => d.kind === 'cli' && d.platform === 'linux-x64')
      && dls.some((d) => d.kind === 'cli' && d.platform === 'windows-x64');
  });
  assert.ok(expectedPublished.length >= 31, `expected at least 31 published scanner apps, got ${expectedPublished.length}`);
  const catalog = await buildScannerCatalog();
  assert.deepEqual(Object.keys(catalog.apps).sort(), expectedPublished);
  for (const appId of expectedPublished) {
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

function makeTarGz(entries) {
  const blocks = [];
  for (const [name, content] of entries) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(name.length, 100), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    hdr.write('00000000000\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30; // '0' regular file
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(hdr, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('buildScannerCatalog --verify-archives reads embedded scanner.json and skips archives without one', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'scanner-catalog-verify-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const n4Contract = await loadAppContract({ id: 'n4' }, '0.7.20261219');
  const linuxDesc = buildScannerDescriptor({
    contract: n4Contract,
    version: '0.7.20261219',
    target: 'linux-x64',
    executable: 'n4',
    archiveLayout: 'single-top-dir',
  });
  const winDesc = buildScannerDescriptor({
    contract: n4Contract,
    version: '0.7.20261219',
    target: 'windows-x64',
    executable: 'n4.exe',
    archiveLayout: 'single-top-dir',
  });

  const tarPath = join(scratch, 'n4-linux-x64.tar.gz');
  const zipPath = join(scratch, 'n4-windows-x64.zip');
  const legacyZipPath = join(scratch, 'bison-windows-x64.zip');
  const crlfZipPath = join(scratch, 'n4-crlf-windows-x64.zip');
  await writeFile(tarPath, makeTarGz([['n4-0.7.20261219/scanner.json', canonicalJsonBytes(linuxDesc)]]));
  await writeFile(zipPath, makeZip([['n4-0.7.20261219/scanner.json', canonicalJsonBytes(winDesc)]]));
  await writeFile(legacyZipPath, makeZip([['bison/README.md', 'no descriptor here\n']]));
  await writeFile(
    crlfZipPath,
    makeZip([['n4-0.7.20261219/scanner.json', canonicalJsonBytes(winDesc).toString('utf8').replace(/\n/g, '\r\n')]]),
  );

  const sha = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
  const extractedTar = await extractScannerJsonFromArchive(tarPath, 'single-top-dir');
  assert.deepEqual(extractedTar, canonicalJsonBytes(linuxDesc));
  const extractedZip = await extractScannerJsonFromArchive(zipPath, 'single-top-dir');
  assert.deepEqual(extractedZip, canonicalJsonBytes(winDesc));

  const standalone = {
    repository: 'neurodesk/webapps',
    apps: {
      n4: {
        downloads: [
          { kind: 'cli', platform: 'linux-x64', version: '0.7.20261219', url: pathToFileURL(tarPath).href, sha256: await sha(tarPath), bytes: 10 },
          { kind: 'cli', platform: 'windows-x64', version: '0.7.20261219', url: pathToFileURL(zipPath).href, sha256: await sha(zipPath), bytes: 10 },
        ],
      },
      bison: {
        downloads: [
          { kind: 'cli', platform: 'windows-x64', version: '0.2.20261119', url: pathToFileURL(legacyZipPath).href, sha256: await sha(legacyZipPath), bytes: 10 },
        ],
      },
    },
  };

  const warnings = [];
  const verified = await buildScannerCatalog({
    standalone,
    verifyArchives: true,
    strict: false,
    generatedAt: '2026-12-19T00:00:00Z',
    logger: { warn: (msg) => warnings.push(msg) },
  });
  assert.deepEqual(Object.keys(verified.apps), ['n4']);
  assert.equal(verified.apps.n4.archives.length, 2);
  assert.equal(verified.generatedAt, '2026-12-19T00:00:00Z');
  assert.equal(warnings.length, 1);

  await assert.rejects(
    () => buildScannerCatalog({ standalone, verifyArchives: true, strict: true, logger: { warn: () => {} } }),
    /Strict archive verification failed/,
  );

  const crlfStandalone = {
    repository: 'neurodesk/webapps',
    apps: {
      n4: {
        downloads: [
          { kind: 'cli', platform: 'windows-x64', version: '0.7.20261219', url: pathToFileURL(crlfZipPath).href, sha256: await sha(crlfZipPath), bytes: 10 },
        ],
      },
    },
  };
  await assert.rejects(
    () => buildScannerCatalog({ standalone: crlfStandalone, verifyArchives: true, logger: { warn: () => {} } }),
    /not canonical UTF-8 LF JSON/,
  );

  // Committed production signing public key parses cleanly as Ed25519 SPKI PEM.
  const pubPem = await readFile(join(repoRoot, 'registry/scanner-catalog.pub.pem'), 'utf8');
  const pubKey = createPublicKey(pubPem);
  assert.equal(pubKey.asymmetricKeyType, 'ed25519');
});

test('Wave 6 MRI descriptors use auto-detect defaults, emit no empty argv tokens, and match Python builder', async () => {
  const wave6Cases = [
    ['r2star-iron', [['--echo-times', 'auto']]],
    ['t1-mapping', [['--tr', '0'], ['--flip-angles', 'auto'], ['--inversion-times', 'auto']]],
    ['cartilage-t1rho', [['--times', 'auto']]],
    ['myelin-water', [['--echo-spacing', '0'], ['--flip-angle-mode', 'auto']]],
    ['dsc-mri', [['--te-ms', '0'], ['--tr-sec', '0']]],
  ];
  for (const [appId, expectedPairs] of wave6Cases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
    });
    const argv = expandScannerCommand(desc, {
      inputs: { image: '/in/scan.nii.gz' },
      outputDir: '/out',
      reportPath: '/out/report.json',
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const [flag, expectedVal] of expectedPairs) {
      const idx = argv.indexOf(flag);
      assert.ok(idx >= 0 && argv[idx + 1] === expectedVal, `${appId}: expected ${flag} ${expectedVal} in ${argv.join(' ')}`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${appId}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('Wave 7A MRI descriptors use auto-detect defaults, emit no empty argv tokens, and match Python builder', async () => {
  const wave7aCases = [
    ['b1-b0-mapping', { primary: '/in/b1.nii.gz' }, [['--nominal-flip-deg', '0'], ['--tr1-ms', '0'], ['--tr2-ms', '0'], ['--delta-te-ms', '0'], ['--field-strength-t', '0']]],
    ['mt-mri', { mtw: '/in/mtw.nii.gz', pdw: '/in/pdw.nii.gz' }, [['--mode', 'auto'], ['--mt-flip-deg', '0'], ['--pd-flip-deg', '0'], ['--t1-flip-deg', '0']]],
    ['cest-mri', { image: '/in/cest.nii.gz' }, [['--offsets-ppm', 'auto'], ['--b0-method', 'auto']]],
    ['dixon-fat', { image: '/in/dixon.nii.gz' }, [['--mode', 'auto'], ['--echo-times', 'auto'], ['--imaging-frequency', '0']]],
    ['pc-flow', { phase: '/in/phase.nii.gz', magnitude: '/in/mag.nii.gz' }, [['--phase-encoding', 'auto'], ['--background-order', 'auto'], ['--venc', 'auto'], ['--rr-interval-ms', '0']]],
  ];
  for (const [appId, inputs, expectedPairs] of wave7aCases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
    });
    const argv = expandScannerCommand(desc, {
      inputs,
      outputDir: '/out',
      reportPath: '/out/report.json',
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const [flag, expectedVal] of expectedPairs) {
      const idx = argv.indexOf(flag);
      assert.ok(idx >= 0 && argv[idx + 1] === expectedVal, `${appId}: expected ${flag} ${expectedVal} in ${argv.join(' ')}`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${appId}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('Wave 8 MRI descriptors (dce-mri, cardiac-cine, carotid-flow) omit empty defaults and match Python builder', async () => {
  const wave8Cases = [
    ['dce-mri', { dce: '/in/dce.nii.gz' }, [['--model', 'ExtendedTofts'], ['--dt-s', '5']], ['--frame-times-s']],
    ['cardiac-cine', { cine: '/in/cine.nii.gz', mask: '/in/mask.nii.gz' }, [['--label-convention', 'standard_lv'], ['--ed-frame', 'auto']], ['--heart-rate-bpm', '--septal-angle-deg']],
    ['carotid-flow', { amplitude: '/in/amp.nii.gz', phase: '/in/phase.nii.gz' }, [['--candidate-percentile', '99.9']], ['--venc']],
  ];
  for (const [appId, inputs, expectedPairs, omittedFlags] of wave8Cases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
    });
    const argv = expandScannerCommand(desc, {
      inputs,
      outputDir: '/out',
      reportPath: '/out/report.json',
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const [flag, expectedVal] of expectedPairs) {
      const idx = argv.indexOf(flag);
      assert.ok(idx >= 0 && argv[idx + 1] === expectedVal, `${appId}: expected ${flag} ${expectedVal} in ${argv.join(' ')}`);
    }
    for (const flag of omittedFlags) {
      assert.equal(argv.includes(flag), false, `${appId}: empty-default option flag ${flag} must be omitted`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${appId}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('Wave 9 MRI descriptors (t2-mapping, asl-perfusion, laynii, brainqcnet) expand cleanly and match Python builder byte-for-byte', async () => {
  const wave9Cases = [
    ['t2-mapping', { echoes: '/in/echoes.nii.gz' }, [['--floor', '0'], ['--min-r2', '0']], ['--times']],
    ['asl-perfusion', { control: '/in/ctrl.nii.gz', label: '/in/lbl.nii.gz', m0: '/in/m0.nii.gz' }, [['--delay', '1800'], ['--duration', '1800']], []],
    ['laynii', { image: '/in/rim.nii.gz' }, [['--nr-layers', '3'], ['--iter-smooth', '100']], ['--equivol', '--thickness']],
    ['brainqcnet', { image: '/in/t1w.nii.gz' }, [['--method', 'percentage'], ['--areas', '3'], ['--threads', '1']], []],
  ];
  for (const [appId, inputs, expectedPairs, omittedFlags] of wave9Cases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
    });
    const argv = expandScannerCommand(desc, {
      inputs,
      outputDir: '/out',
      reportPath: '/out/report.json',
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const [flag, expectedVal] of expectedPairs) {
      const idx = argv.indexOf(flag);
      assert.ok(idx >= 0 && argv[idx + 1] === expectedVal, `${appId}: expected ${flag} ${expectedVal} in ${argv.join(' ')}`);
    }
    for (const flag of omittedFlags) {
      assert.equal(argv.includes(flag), false, `${appId}: default option flag ${flag} must be omitted`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${appId}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('Wave 10 MRI descriptors (syncro, aria-report, dwicorrect, hippunfold) expand cleanly and match Python builder byte-for-byte', async () => {
  const wave10Cases = [
    ['syncro', { primary: '/in/t1w.nii.gz' }, [['--device', 'cpu'], ['--threads', '1']], ['--ct', '--keep-synth']],
    ['aria-report', { hemo: '/in/t2star.nii.gz' }, [['--hemo', '/in/t2star.nii.gz'], ['--reference-label', 'leqembi'], ['--cmb-folds', '1']], ['--use-flames-wmh', '--no-mni']],
    ['dwicorrect', { dwi: '/in/dwi.nii.gz' }, [['--threads', '1']], ['--no-replace-outliers', '--slice-to-volume']],
    ['hippunfold', { image: '/in/t1w.nii.gz' }, [['--model', 't1w'], ['--hemispheres', 'both'], ['--density', '8k']], ['--no-n4', '--no-shape-injection', '--no-unfold-reg', '--include-dentate']],
  ];
  for (const [appId, inputs, expectedPairs, omittedFlags] of wave10Cases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
    });
    const argv = expandScannerCommand(desc, {
      inputs,
      outputDir: '/out',
      reportPath: '/out/report.json',
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const [flag, expectedVal] of expectedPairs) {
      const idx = argv.indexOf(flag);
      assert.ok(idx >= 0 && argv[idx + 1] === expectedVal, `${appId}: expected ${flag} ${expectedVal} in ${argv.join(' ')}`);
    }
    for (const flag of omittedFlags) {
      assert.equal(argv.includes(flag), false, `${appId}: default option flag ${flag} must be omitted`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${appId}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('Wave 11 MRI descriptors (greedy, aurora, gliomoda, openads, limbstack) expand cleanly and match Python builder byte-for-byte', async () => {
  const wave11Cases = [
    ['greedy', 'greedy-rs', { fixed: '/in/fixed.nii.gz', moving: '/in/moving.nii.gz' }, [['--method', 'deformable'], ['--threads', '1']], []],
    ['aurora', 'aurora', { t1c: '/in/t1c.nii.gz' }, [['--offline'], ['--threads', '1']], []],
    ['gliomoda', 'gliomoda', { t1c: '/in/t1c.nii.gz' }, [['--offline'], ['--threads', '1']], ['--mirror']],
    ['openads', 'openads', { dwi: '/in/dwi.nii.gz' }, [['--offline'], ['--threads', '1']], ['--no-atlas', '--no-shap', '--no-cohort']],
    ['limbstack', 'limbstack', { slab1: '/in/slab1.nii.gz' }, [['--body-part', 'leg'], ['--blend-mode', 'linear'], ['--body-mask-mode', 'auto']], ['--slab2', '--ute-e1']],
  ];
  for (const [appId, exe, inputs, expectedPairs, omittedFlags] of wave11Cases) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: exe,
    });
    const argv = expandScannerCommand(desc, {
      inputs,
      outputDir: '/out',
      reportPath: '/out/report.json',
      threads: 1,
    });
    assert.equal(argv.includes(''), false, `${appId}: default scanner expansion must not emit empty argv tokens`);
    for (const pair of expectedPairs) {
      const idx = argv.indexOf(pair[0]);
      assert.ok(idx >= 0, `${appId}: expected ${pair[0]} in ${argv.join(' ')}`);
      if (pair.length > 1) {
        assert.equal(argv[idx + 1], pair[1], `${appId}: expected ${pair[0]} ${pair[1]} in ${argv.join(' ')}`);
      }
    }
    for (const flag of omittedFlags) {
      assert.equal(argv.includes(flag), false, `${appId}: default option flag ${flag} must be omitted`);
    }
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        `import json, pathlib, sys; sys.path.insert(0, 'scripts/lib'); import scanner_descriptor as sd; d = sd.build_scanner_descriptor_from_repo(pathlib.Path('.'), app_id='${appId}', version='${pkg.version}', target='linux-x64', executable='${exe}'); print(json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False))`,
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(
      pyOut,
      canonicalJsonBytes(desc).toString('utf8'),
      `${appId}: JS and Python scanner descriptors must be byte-for-byte identical`,
    );
  }
});

test('openads scanner descriptor expands optional bValue and b0Value flags cleanly without defaults', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', 'openads', 'package.json'), 'utf8'));
  const contract = await loadAppContract({ id: 'openads' }, pkg.version);
  const desc = buildScannerDescriptor({
    contract,
    version: pkg.version,
    target: 'linux-x64',
    executable: 'openads',
  });
  const bValOpt = desc.options.find((o) => o.name === 'bValue');
  const b0ValOpt = desc.options.find((o) => o.name === 'b0Value');
  assert.ok(bValOpt, 'openads descriptor must expose bValue option');
  assert.ok(b0ValOpt, 'openads descriptor must expose b0Value option');
  assert.equal('default' in bValOpt, false, 'bValue must not declare a default');
  assert.equal('default' in b0ValOpt, false, 'b0Value must not declare a default');

  const defaultArgv = expandScannerCommand(desc, {
    inputs: { dwi: '/in/dwi.nii.gz', b0: '/in/b0.nii.gz' },
    outputDir: '/out',
    reportPath: '/out/report.json',
    threads: 1,
  });
  assert.equal(defaultArgv.includes('--b-value'), false);
  assert.equal(defaultArgv.includes('--b0-value'), false);

  const withBArgv = expandScannerCommand(desc, {
    inputs: { dwi: '/in/dwi.nii.gz', b0: '/in/b0.nii.gz' },
    outputDir: '/out',
    reportPath: '/out/report.json',
    options: { bValue: 800, b0Value: 50 },
    threads: 1,
  });
  const bIdx = withBArgv.indexOf('--b-value');
  const b0Idx = withBArgv.indexOf('--b0-value');
  assert.ok(bIdx >= 0 && withBArgv[bIdx + 1] === '800', `expected --b-value 800 in ${withBArgv.join(' ')}`);
  assert.ok(b0Idx >= 0 && withBArgv[b0Idx + 1] === '50', `expected --b0-value 50 in ${withBArgv.join(' ')}`);
});

test('JS and Python scanner descriptor builders and validators stay byte-for-byte identical across all 61 scanner apps', async () => {
  const specs = [];
  for (const appId of SCANNER_APPS) {
    const pkg = JSON.parse(await readFile(join(repoRoot, 'apps', appId, 'package.json'), 'utf8'));
    const contract = await loadAppContract({ id: appId }, pkg.version);
    const desc = buildScannerDescriptor({
      contract,
      version: pkg.version,
      target: 'linux-x64',
      executable: appId,
      archiveLayout: appId === 'synthsr' ? 'flat' : 'single-top-dir',
    });
    specs.push({
      appId,
      version: pkg.version,
      archiveLayout: appId === 'synthsr' ? 'flat' : 'single-top-dir',
      jsCanonical: canonicalJsonBytes(desc).toString('utf8'),
    });
  }
  const pyJson = execFileSync(
    'python3',
    [
      '-c',
      `
import json, pathlib, sys
sys.path.insert(0, 'scripts/lib')
import scanner_descriptor as sd
specs = json.loads(sys.argv[1])
out = {}
for item in specs:
    d = sd.build_scanner_descriptor_from_repo(
        pathlib.Path('.'),
        app_id=item['appId'],
        version=item['version'],
        target='linux-x64',
        executable=item['appId'],
        archive_layout=item['archiveLayout'],
    )
    out[item['appId']] = json.dumps(d, sort_keys=True, indent=2, ensure_ascii=False) + '\\n'
fixture_dir = pathlib.Path('test/fixtures/scanner-descriptor')
rejected = []
for bad in ('invalid-traversal.json', 'invalid-placeholder.json', 'invalid-quant-no-ucum.json'):
    try:
        sd.validate_scanner_descriptor(json.loads((fixture_dir / bad).read_text(encoding='utf-8')))
    except ValueError:
        rejected.append(bad)
print(json.dumps({'descriptors': out, 'rejected': rejected}))
`,
      JSON.stringify(specs.map(({ appId, version, archiveLayout }) => ({ appId, version, archiveLayout }))),
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const pyResult = JSON.parse(pyJson);
  for (const spec of specs) {
    assert.equal(
      pyResult.descriptors[spec.appId],
      spec.jsCanonical,
      `${spec.appId}: Python and JS scanner descriptors drifted`,
    );
  }
  assert.deepEqual(pyResult.rejected, [
    'invalid-traversal.json',
    'invalid-placeholder.json',
    'invalid-quant-no-ucum.json',
  ]);
});
