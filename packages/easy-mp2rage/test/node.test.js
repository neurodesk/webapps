import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import automation from '../../../apps/easy-mp2rage/automation.json' with { type: 'json' };
import { readNifti, writeNiftiF32 } from '../src/nifti.js';
import {
  assertNonEmptyT1Map,
  extractSidecarParams,
  filterMatchingSidecars,
  formatSidecarSourceNote,
  normalizeUniForT1,
  outputFiles,
  validateMp2rageParams,
  validateSa2rageParams,
} from '../src/outputs.js';

const cli = fileURLToPath(new URL('../bin/easy-mp2rage.js', import.meta.url));
const phantom = fileURLToPath(new URL('../../../apps/easy-mp2rage/tools/phantom/', import.meta.url));
const golden = fileURLToPath(new URL('../../../apps/easy-mp2rage/tools/golden/', import.meta.url));
const MP2RAGE = '4.3,0.840,2.370,5,6,64,128,0.007,0.96';
const SA2RAGE = '2.4,0.150,1.500,6,6,24,24,0.005,1.5';
const UNI = join(phantom, 'phantom_UNI.nii.gz');
const INV2 = join(phantom, 'phantom_INV2.nii.gz');
const SA = join(phantom, 'phantom_SA2RAGE.nii.gz');
const B1 = join(phantom, 'phantom_B1map_tfl.nii.gz');

function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'easy-mp2rage-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function goldenT1() {
  return readFile(join(golden, 'v_corr_T1_ms.npy')).then((bytes) => {
    const headerLength = bytes.readUInt16LE(8);
    const [nx, ny, nz] = bytes.toString('latin1', 10, 10 + headerLength).match(/'shape':\s*\(([^)]*)\)/)[1].split(',').map(Number);
    const values = new Float64Array(nx * ny * nz);
    for (let i = 0; i < nx; i += 1) {
      for (let j = 0; j < ny; j += 1) {
        for (let k = 0; k < nz; k += 1) values[i + nx * (j + ny * k)] = bytes.readDoubleLE(10 + headerLength + 8 * ((i * ny + j) * nz + k));
      }
    }
    return values;
  });
}

test('every automation operation writes exactly its declared artifacts', () => {
  const declared = (operation) => Object.keys(automation.operations[operation].artifacts).filter((key) => key !== 'parameters').sort();
  for (const mode of ['b1map', 'sa2rage']) {
    assert.deepEqual(outputFiles('t1', mode).map(([key]) => key).sort(), declared('correct'));
  }
  assert.deepEqual(outputFiles('denoise').map(([key]) => key).sort(), declared('denoise'));
});

test('direct WASM correction rejects ambiguous UNI and invalid timing without trapping the next scan', async () => {
  const wasm = await import('../wasm/mp2rage_wasm.js');
  wasm.initSync({ module: await readFile(new URL('../wasm/mp2rage_wasm_bg.wasm', import.meta.url)) });
  const uni = await readNifti(await readFile(UNI));
  const inv2 = await readNifti(await readFile(INV2));
  const sa = await readNifti(await readFile(SA));
  const mp = Float64Array.from(MP2RAGE.split(','), Number);
  const params = Float64Array.from(SA2RAGE.split(','), Number);
  const correct = (data, sequence, acquisition = mp) => wasm.t1map_sa2rage(
    data, inv2.data, sa.data,
    Uint32Array.from(uni.dims.slice(0, 3)), uni.affine,
    Uint32Array.from(sa.dims.slice(0, 3)), sa.affine,
    acquisition, sequence, false,
  );
  assert.throws(() => correct(uni.data.map((v) => 0.5 + v / 1365), params), /Rescale UNI/);
  assert.throws(() => correct(uni.data, params.with(1, params[2])), /TD1 < TD2 < TR/);
  assert.throws(() => correct(uni.data, params.slice(0, 8)), /nine SA2RAGE/);
  assert.throws(() => correct(uni.data, params, mp.with(5, 128)), /NZ1 x TRFLASH/);
  assert.throws(() => correct(uni.data, params, mp.with(4, 60)), /no usable falling branch/);
  assert.throws(() => correct(uni.data, params, mp.with(7, 0.0074).with(8, 0.002)), /no usable falling branch/);
  const result = correct(uni.data.map((v) => v / 4095 - 0.5), params);
  const t1 = result.t1;
  result.free();
  const expected = await goldenT1();
  const worst = expected.reduce((max, value, i) => Math.max(max, Math.abs(t1[i] - value)), 0);
  assert.ok(worst < 0.1, 'signed UNI matches Python within 0.1 ms after rejected inputs');
});

test('SA2RAGE correction writes the web download files and matches the Python golden T1', async (t) => {
  const output = join(await workspace(t), 'results');
  const result = run(['correct', '--uni', UNI, '--inv2', INV2, '--sa2rage', SA, '--sa2rage-params', SA2RAGE, '--mp2rage', MP2RAGE, output]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(output)).sort(), ['B1map_from_SA2RAGE.nii.gz', 'T1map.nii.gz', 'T1map_uncorrected.nii.gz', 'UNI_b1corrected.nii.gz', 'parameters.json']);
  const bytes = await readFile(join(output, 'T1map.nii.gz'));
  const t1 = await readNifti(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const expected = await goldenT1();
  const worst = expected.reduce((largest, value, index) => Math.max(largest, Math.abs(t1.data[index] - value)), 0);
  assert.ok(worst < 0.1, `worst |diff| ${worst} ms`);
  const parameters = JSON.parse(await readFile(join(output, 'parameters.json'), 'utf8'));
  assert.equal(parameters.mode, 'sa2rage');
  assert.deepEqual(parameters.sa2rage, SA2RAGE.split(',').map(Number));
  assert.deepEqual(parameters.mp2rage, MP2RAGE.split(',').map(Number));
});

test('parameters.json records every setting that changes the result', async (t) => {
  const root = await workspace(t);
  const parameters = async (args) => {
    const output = join(root, `run-${args.join('-').replace(/[^\w]+/g, '_').slice(-60)}`);
    const result = run([...args, output]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(await readFile(join(output, 'parameters.json'), 'utf8'));
  };
  const b1Args = ['correct', '--uni', UNI, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE];
  const changed = await parameters([...b1Args, '--inv2', INV2, '--reference-angle', '60', '--extend-fov', '--fallback-uncorrected']);
  assert.equal(changed.b1_reference_angle_deg, 60);
  assert.equal(changed.extend_fov, true);
  assert.equal(changed.fallback_uncorrected, true);
  assert.equal(changed.mask_source, 'INV2');
  const defaults = await parameters(b1Args);
  assert.equal(defaults.b1_reference_angle_deg, 80);
  assert.equal(defaults.extend_fov, false);
  assert.equal(defaults.fallback_uncorrected, false);
  assert.equal(defaults.mask_source, 'UNI');
  const b1Tfl = await readNifti(await readFile(B1));
  const b1RelData = Float32Array.from(b1Tfl.data, (v) => v / 800);
  const b1RelPath = join(root, 'phantom_B1map_relative.nii');
  await writeFile(b1RelPath, Buffer.from(writeNiftiF32(b1RelData, b1Tfl.dims.slice(0, 3), b1Tfl.affine)));
  const relative = await parameters(['correct', '--uni', UNI, '--b1', b1RelPath, '--b1-type', 'relative', '--mp2rage', MP2RAGE]);
  assert.equal(Object.hasOwn(relative, 'b1_reference_angle_deg'), false, 'a relative map ignores the reference angle');
  const wrongB1Units = run(['correct', '--uni', UNI, '--b1', B1, '--b1-type', 'relative', '--mp2rage', MP2RAGE, join(root, 'run-wrong-b1-units')]);
  assert.equal(wrongB1Units.status, 1, 'TFL map mislabelled as relative produces an empty T1 map and must fail');
  assert.match(wrongB1Units.stderr, /no positive voxels/i);
  const sa2rage = await parameters(['correct', '--uni', UNI, '--inv2', INV2, '--sa2rage', SA, '--sa2rage-params', SA2RAGE, '--mp2rage', MP2RAGE, '--fallback-uncorrected']);
  assert.equal(sa2rage.fallback_uncorrected, true);
  assert.equal(Object.hasOwn(sa2rage, 'extend_fov'), false, 'SA2RAGE has no FOV extension');
  const denoise = await parameters(['denoise', '--uni', UNI, '--inv1', INV2, '--inv2', INV2, '--regularization', '2.5']);
  assert.equal(denoise.regularization, 2.5);
});

test("B1 goes to the MP2RAGE's reference voltage, from the sidecars or --b1-scale", async (t) => {
  const root = await workspace(t);
  const uni = join(root, 'uni.nii.gz');
  const b1 = join(root, 'b1.nii.gz');
  await cp(UNI, uni);
  await cp(B1, b1);
  await writeFile(join(root, 'uni.json'), JSON.stringify({ TxRefAmp: 200 }));
  let count = 0;
  const go = async (...extra) => {
    const output = join(root, `out${count += 1}`);
    const result = run(['correct', '--uni', uni, '--inv2', INV2, '--b1', b1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, ...extra, output]);
    assert.equal(result.status, 0, result.stderr);
    const read = async (name) => (await readNifti((await readFile(join(output, name))).buffer)).data;
    return { log: result.stderr, record: JSON.parse(await readFile(join(output, 'parameters.json'))), t1: await read('T1map.nii.gz'), b1: await read('B1map.nii.gz') };
  };
  const none = await go();
  assert.equal(none.record.b1_voltage_factor, 1);
  assert.match(none.log, /do not give the reference voltage/);
  await writeFile(join(root, 'b1.json'), JSON.stringify({ TxRefAmp: 250 }));
  const read = await go();
  assert.equal(read.record.b1_voltage_factor, 0.8);
  assert.match(read.log, /multiplied by 0\.800: .* 200 V and the B1 scan at 250 V/);
  assert.ok(read.b1.every((value, i) => Math.abs(value - 0.8 * none.b1[i]) < 1e-6));
  assert.notDeepEqual(read.t1, none.t1);
  const given = await go('--b1-scale', '0.8');
  assert.deepEqual(given.t1, read.t1);
  assert.deepEqual((await go('--b1-scale', '1')).t1, none.t1, 'a given factor goes before the sidecars');
  const refused = run(['correct', '--uni', uni, '--b1', b1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, '--b1-scale', '0', join(root, 'none')]);
  assert.match(refused.stderr, /must be above 0/);
  await writeFile(join(root, 'b1.json'), '{');
  assert.match(run(['correct', '--uni', uni, '--b1', b1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, join(root, 'none')]).stderr, /b1\.json/);
});

test('--t1-b1-slope takes 15 ms off T1 for each 0.1 of B1 and is recorded', async (t) => {
  const root = await workspace(t);
  const go = async (name, ...extra) => {
    const output = join(root, name);
    const result = run(['correct', '--uni', UNI, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, ...extra, output]);
    assert.equal(result.status, 0, result.stderr);
    const read = async (file) => (await readNifti((await readFile(join(output, file))).buffer)).data;
    return { record: JSON.parse(await readFile(join(output, 'parameters.json'))), t1: await read('T1map.nii.gz'), b1: await read('B1map.nii.gz') };
  };
  const off = await go('off');
  const on = await go('on', '--t1-b1-slope', '15');
  assert.deepEqual([off, on].map((result) => result.record.t1_b1_slope_ms_per_tenth), [0, 15]);
  let seen = 0;
  off.t1.forEach((t1, i) => {
    if (!(t1 > 700 && t1 < 2500)) return;
    assert.ok(Math.abs(on.t1[i] - (t1 - 150 * (off.b1[i] - 1))) < 0.01);
    if (Math.abs(off.b1[i] - 1) > 0.05) seen += 1;
  });
  assert.ok(seen > 100);
});

test('a non-empty output directory is refused and left untouched', async (t) => {
  const output = join(await workspace(t), 'results');
  await mkdir(output);
  await writeFile(join(output, 'keep.txt'), 'existing');
  const result = run(['correct', '--uni', UNI, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, output]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not empty/);
  assert.deepEqual(await readdir(output), ['keep.txt']);
});

test('correction requires exactly one B1 source with declared units and a full acquisition', async (t) => {
  const output = join(await workspace(t), 'results');
  const cases = [
    [['--b1', B1, '--b1-type', 'tfl', '--sa2rage', SA, '--sa2rage-params', SA2RAGE, '--mp2rage', MP2RAGE], /exactly one B1 source/],
    [['--mp2rage', MP2RAGE], /exactly one B1 source/],
    [['--b1', B1, '--mp2rage', MP2RAGE], /B1 map units/],
    [['--b1', B1, '--b1-type', 'degrees', '--mp2rage', MP2RAGE], /B1 map units/],
    [['--sa2rage', SA, '--mp2rage', MP2RAGE], /nine SA2RAGE/],
    [['--b1', B1, '--b1-type', 'tfl', '--mp2rage', '4.3,0.84,2.37'], /needs 9 comma-separated values/],
    [['--b1', B1, '--b1-type', 'tfl', '--mp2rage', '4.3,0.840,2.370,5,6,64,128,0.007,1.2'], /must not exceed 1/],
    [['--b1', B1, '--b1-type', 'tfl', '--mp2rage', '4.3,0.840,2.370,5,6,64,128,0,0.96'], /TRFLASH must be a positive number/],
  ];
  for (const [args, message] of cases) {
    const result = run(['correct', '--uni', UNI, ...args, output]);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
  await assert.rejects(readdir(output), { code: 'ENOENT' });
});

async function readVolume(path) {
  const bytes = await readFile(path);
  return readNifti(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

// INV2 with UNI's dimensions and voxels but a changed affine.
async function regriddedInv2(root, name, change) {
  const inv2 = await readVolume(INV2);
  const affine = Float32Array.from(inv2.affine);
  change(affine);
  const path = join(root, `${name}.nii`);
  await writeFile(path, Buffer.from(writeNiftiF32(inv2.data, inv2.dims.slice(0, 3), affine)));
  return path;
}

test('denoising refuses inversion images on a different grid', async (t) => {
  const output = join(await workspace(t), 'results');
  const result = run(['denoise', '--uni', UNI, '--inv1', B1, '--inv2', INV2, output]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INV1 \(9x8x7\) and UNI \(24x20x18\) are not on the same voxel grid/);
});

test('inversion images with UNI\'s dimensions but another orientation, spacing or origin are refused', async (t) => {
  const root = await workspace(t);
  const grids = {
    'left-right flip': (affine) => {
      affine[0] = -affine[0];
      affine[3] = -affine[3];
    },
    '2.1 mm voxels': (affine) => {
      affine[5] = 2.1;
    },
    'origin shifted 1 mm': (affine) => {
      affine[11] += 1;
    },
  };
  for (const [name, change] of Object.entries(grids)) {
    const inv2 = await regriddedInv2(root, name, change);
    const output = join(root, `results-${name}`);
    const commands = [
      ['correct', '--uni', UNI, '--inv2', inv2, '--sa2rage', SA, '--sa2rage-params', SA2RAGE, '--mp2rage', MP2RAGE, output],
      ['denoise', '--uni', UNI, '--inv1', INV2, '--inv2', inv2, output],
    ];
    for (const args of commands) {
      const result = run(args);
      assert.equal(result.status, 1, `${args[0]} accepted INV2 with a ${name}`);
      assert.match(result.stderr, /INV2 \(24x20x18\) and UNI \(24x20x18\) are not on the same voxel grid/);
      await assert.rejects(readdir(output), { code: 'ENOENT' });
    }
  }
});

test('an affine within float32 rounding of UNI\'s is the same grid', async (t) => {
  const root = await workspace(t);
  const inv2 = await regriddedInv2(root, 'rounded', (affine) => {
    affine[3] += 2e-6;
  });
  const output = join(root, 'results');
  const result = run(['denoise', '--uni', UNI, '--inv1', INV2, '--inv2', inv2, output]);
  assert.equal(result.status, 0, result.stderr);
});

test('each command rejects the other command\'s options', async (t) => {
  const output = join(await workspace(t), 'results');
  const denoise = run(['denoise', '--uni', UNI, '--inv1', INV2, '--inv2', INV2, '--b1', B1, output]);
  assert.equal(denoise.status, 1);
  assert.match(denoise.stderr, /denoise does not accept --b1/);
  const correct = run(['correct', '--uni', UNI, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, '--regularization', '6', output]);
  assert.equal(correct.status, 1);
  assert.match(correct.stderr, /correct does not accept --regularization/);
});

test('download-models installs nothing because the WASM core ships with the package', async (t) => {
  const cache = join(await workspace(t), 'models');
  const result = run(['download-models', '--cache-dir', cache]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /needs no model files/);
  await assert.rejects(readdir(cache), { code: 'ENOENT' });
});

test('self-check reports the Node runtime that ran it and the WASM core', () => {
  const result = run(['self-check']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.executable, process.execPath);
  assert.equal(report.node, process.version);
  assert.match(report.wasmCore, /^\d+\.\d+\.\d+$/);
});

test('extractSidecarParams reads standard BIDS MP2RAGE fields and marks remaining presets', () => {
  const bids = extractSidecarParams([
    {
      name: 'sub-010002_inv-1_MP2RAGE.json',
      json: {
        RepetitionTimePreparation: 5,
        RepetitionTimeExcitation: 0.0069,
        NumberShots: [88, 88],
        InversionTime: 0.7,
        FlipAngle: 4,
      },
    },
    {
      name: 'sub-010002_inv-2_MP2RAGE.json',
      json: {
        RepetitionTimePreparation: 5,
        RepetitionTimeExcitation: 0.0069,
        NumberShots: [88, 88],
        InversionTime: 2.5,
        FlipAngle: 5,
      },
    },
  ]);
  assert.deepEqual(bids.values, {
    tr: 5,
    ti1: 0.7,
    ti2: 2.5,
    fa1: 4,
    fa2: 5,
    nz1: 88,
    nz2: 88,
    trflash: 0.0069,
  });
  assert.deepEqual(bids.presetKeys, ['inveff']);
  assert.equal(formatSidecarSourceNote(bids.presetKeys, bids.fromSidecar.length), 'from sidecars (preset: invEff)');

  // Legacy dcm2niix sidecar with RepetitionTime and whole-volume scalar NumberShots (e.g. 14080)
  // leaves NZ1, NZ2, TRFLASH, invEff as presets.
  const d2n = extractSidecarParams([
    { name: 'sub-01_inv-1_MP2RAGE.json', json: { RepetitionTime: 5, InversionTime: 0.7, FlipAngle: 4, NumberShots: 14080 } },
    { name: 'sub-01_inv-2_MP2RAGE.json', json: { RepetitionTime: 5, InversionTime: 2.5, FlipAngle: 5, NumberShots: 14080 } },
  ]);
  assert.equal(d2n.values.tr, 5);
  assert.deepEqual(d2n.presetKeys, ['nz1', 'nz2', 'trflash', 'inveff']);
  assert.deepEqual(d2n.assumedKeys, []);
  assert.equal(
    formatSidecarSourceNote(d2n.presetKeys, d2n.fromSidecar.length),
    'from sidecars (preset: NZ1, NZ2, TRFLASH, invEff)',
  );

  // B1-mapping / SA2RAGE / fmap sidecars must not overwrite MP2RAGE parameters (by filename or content).
  const withTb1 = extractSidecarParams([
    { name: 'sub-1_inv-1_MP2RAGE.json', json: { RepetitionTime: 5, InversionTime: 0.7, FlipAngle: 4 } },
    { name: 'sub-1_inv-2_MP2RAGE.json', json: { RepetitionTime: 5, InversionTime: 2.5, FlipAngle: 5 } },
    {
      name: 'sub-1_flip-1_inv-1_TB1SRGE.json',
      json: { RepetitionTimePreparation: 2.4, RepetitionTimeExcitation: 0.0033, NumberShots: [22, 38], InversionTime: 0.115, FlipAngle: 4 },
    },
    {
      name: 'sub-1_flip-2_inv-2_TB1SRGE.json',
      json: { RepetitionTimePreparation: 2.4, RepetitionTimeExcitation: 0.0033, NumberShots: [22, 38], InversionTime: 1.8, FlipAngle: 11 },
    },
    {
      name: 'sub-1_inv-2_custom.json',
      json: { SeriesDescription: 'SA2RAGE_B1map', RepetitionTimePreparation: 2.4, InversionTime: 1.8, FlipAngle: 11 },
    },
  ]);
  assert.equal(withTb1.values.tr, 5);
  assert.equal(withTb1.values.ti1, 0.7);
  assert.equal(withTb1.values.ti2, 2.5);
  assert.equal(withTb1.values.fa1, 4);
  assert.equal(withTb1.values.fa2, 5);
  assert.equal(withTb1.values.nz1, undefined);
  assert.equal(withTb1.values.trflash, undefined);

  // Scalar NumberShots applies slice PartialFourier (44/88 for 176 at 6/8) and marks NZ1/NZ2 assumed when absent.
  const scalarPf = extractSidecarParams([
    {
      name: 'sub-1_inv-1_MP2RAGE.json',
      json: {
        RepetitionTimePreparation: 5,
        RepetitionTimeExcitation: 0.0069,
        InversionTime: 0.7,
        FlipAngle: 4,
        NumberShots: 176,
        PartialFourier: 0.75,
        PartialFourierDirection: 'SLICE_SELECT',
      },
    },
    {
      name: 'sub-1_inv-2_MP2RAGE.json',
      json: {
        RepetitionTimePreparation: 5,
        RepetitionTimeExcitation: 0.0069,
        InversionTime: 2.5,
        FlipAngle: 5,
        NumberShots: 176,
        PartialFourier: 0.75,
      },
    },
  ]);
  assert.equal(scalarPf.values.nz1, 44);
  assert.equal(scalarPf.values.nz2, 88);
  assert.deepEqual(scalarPf.assumedKeys, []);

  const scalarNoPf = extractSidecarParams([
    { name: 'sub-1_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4, NumberShots: 176 } },
    { name: 'sub-1_inv-2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 2.5, FlipAngle: 5, NumberShots: 176 } },
  ]);
  assert.equal(scalarNoPf.values.nz1, 88);
  assert.equal(scalarNoPf.values.nz2, 88);
  assert.deepEqual(scalarNoPf.assumedKeys, ['nz1', 'nz2']);
  assert.equal(
    formatSidecarSourceNote(scalarNoPf.presetKeys, scalarNoPf.fromSidecar.length, scalarNoPf.assumedKeys),
    'from sidecars (assumed: NZ1, NZ2; preset: TRFLASH, invEff)',
  );
});

test('float UNI (-0.5..0.5 and 0..1 with overshoot) and resampled 0..4095 UNI map cleanly while unclear ranges and empty T1 are refused', async (t) => {
  const root = await workspace(t);
  const orig = await readNifti(await readFile(UNI));
  const halfData = new Float32Array(orig.data.length);
  const unitSingleOvershoot = new Float32Array(orig.data.length);
  const unitPointOneOvershoot = new Float32Array(orig.data.length);
  const resampledData = Float32Array.from(orig.data);
  for (let i = 0; i < orig.data.length; i += 1) {
    const unitVal = orig.data[i] / 4095;
    halfData[i] = unitVal - 0.5;
    unitSingleOvershoot[i] = unitVal;
    unitPointOneOvershoot[i] = unitVal;
  }
  // Single overshoot voxel (1.02) and 0.1% overshoot voxels on 0..1 UNI must match the original T1 map.
  unitSingleOvershoot[0] = 1.02;
  const overshootCount = Math.max(2, Math.round(orig.data.length * 0.001));
  for (let i = 0; i < overshootCount; i += 1) {
    unitPointOneOvershoot[i] = i % 2 === 0 ? 1.08 : -0.08;
  }
  // Simulate cubic-resampling ringing (~0.25% of voxels outside 0..4095).
  resampledData[0] = -248;
  resampledData[1] = 4361;
  const halfUni = join(root, 'half_UNIT1.nii');
  const unitOneUni = join(root, 'unit_one_UNIT1.nii');
  const unitPctUni = join(root, 'unit_pct_UNIT1.nii');
  const resampledUni = join(root, 'resampled_UNIT1.nii');
  await writeFile(halfUni, Buffer.from(writeNiftiF32(halfData, orig.dims.slice(0, 3), orig.affine)));
  await writeFile(unitOneUni, Buffer.from(writeNiftiF32(unitSingleOvershoot, orig.dims.slice(0, 3), orig.affine)));
  await writeFile(unitPctUni, Buffer.from(writeNiftiF32(unitPointOneOvershoot, orig.dims.slice(0, 3), orig.affine)));
  await writeFile(resampledUni, Buffer.from(writeNiftiF32(resampledData, orig.dims.slice(0, 3), orig.affine)));

  const outOrig = join(root, 'out-orig');
  const outHalf = join(root, 'out-half');
  const outUnitOne = join(root, 'out-unit-one');
  const outUnitPct = join(root, 'out-unit-pct');
  const outResampled = join(root, 'out-resampled');
  const rOrig = run(['correct', '--uni', UNI, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, outOrig]);
  const rHalf = run(['correct', '--uni', halfUni, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, outHalf]);
  const rUnitOne = run(['correct', '--uni', unitOneUni, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, outUnitOne]);
  const rUnitPct = run(['correct', '--uni', unitPctUni, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, outUnitPct]);
  const rResampled = run(['correct', '--uni', resampledUni, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', MP2RAGE, outResampled]);
  assert.equal(rOrig.status, 0, rOrig.stderr);
  assert.equal(rHalf.status, 0, rHalf.stderr);
  assert.equal(rUnitOne.status, 0, rUnitOne.stderr);
  assert.equal(rUnitPct.status, 0, rUnitPct.stderr);
  assert.equal(rResampled.status, 0, rResampled.stderr);

  const t1Orig = await readNifti(await readFile(join(outOrig, 'T1map.nii.gz')));
  const t1Half = await readNifti(await readFile(join(outHalf, 'T1map.nii.gz')));
  const t1UnitOne = await readNifti(await readFile(join(outUnitOne, 'T1map.nii.gz')));
  const t1UnitPct = await readNifti(await readFile(join(outUnitPct, 'T1map.nii.gz')));
  let nonzero = 0;
  let maxDiffHalf = 0;
  let maxDiffUnitOne = 0;
  let maxDiffUnitPct = 0;
  for (let i = 0; i < t1Orig.data.length; i += 1) {
    if (t1Orig.data[i] > 0) nonzero += 1;
    maxDiffHalf = Math.max(maxDiffHalf, Math.abs(t1Orig.data[i] - t1Half.data[i]));
    maxDiffUnitOne = Math.max(maxDiffUnitOne, Math.abs(t1Orig.data[i] - t1UnitOne.data[i]));
    maxDiffUnitPct = Math.max(maxDiffUnitPct, Math.abs(t1Orig.data[i] - t1UnitPct.data[i]));
  }
  assert.ok(nonzero > 100, 'expected nonzero brain voxels in T1map');
  assert.ok(maxDiffHalf < 1e-2, `expected -0.5..0.5 UNI to match 0..4095 UNI T1map (maxDiff=${maxDiffHalf})`);
  assert.ok(maxDiffUnitOne < 1e-2, `expected 0..1 UNI with single 1.02 voxel to match original T1map (maxDiff=${maxDiffUnitOne})`);
  assert.ok(maxDiffUnitPct < 1e-2, `expected 0..1 UNI with 0.1% overshoot to match original T1map (maxDiff=${maxDiffUnitPct})`);

  // Single-voxel overshoot in half-scale is clamped and converted instead of refused.
  const halfOvershoot = new Float32Array(200);
  for (let i = 0; i < halfOvershoot.length; i += 1) halfOvershoot[i] = -0.4 + (i / 199) * 0.8;
  halfOvershoot[0] = 0.6;
  const normHalf = normalizeUniForT1(halfOvershoot);
  assert.equal(normHalf.scaledFromHalf, true);
  assert.equal(normHalf.clampedCount, 1);
  assert.equal(normHalf.data[0], 4095);

  // Unclear/out-of-range volumes (0.5..3.5 T1-in-seconds, -5..5, 0..10000, >5% outliers, all-zero) are refused.
  assert.throws(() => normalizeUniForT1(new Float32Array([0.5, 1.5, 2.5, 3.5])), /outside supported MP2RAGE UNI ranges/);
  assert.throws(() => normalizeUniForT1(new Float32Array([-5, 0, 5])), /outside supported MP2RAGE UNI ranges/);
  assert.throws(() => normalizeUniForT1(new Float32Array([0, 10000])), /outside supported MP2RAGE UNI ranges/);
  assert.throws(() => normalizeUniForT1(new Float32Array(16)), /no non-zero foreground/i);
  const tooManyOutliers = new Float32Array(100).fill(2000);
  for (let i = 0; i < 10; i += 1) tooManyOutliers[i] = 6000;
  assert.throws(() => normalizeUniForT1(tooManyOutliers), /outside supported MP2RAGE UNI ranges/);

  // Empty T1 map guard refuses all-zero outputs instead of reporting success.
  assert.throws(() => assertNonEmptyT1Map(new Float32Array(64)), /no positive voxels/i);
  assert.doesNotThrow(() => assertNonEmptyT1Map(new Float32Array([0, 1200, 0])));

  // Resampled volumes across all three scales with noise or zero background, 0 / 0.1 / 1 / 4 %
  // symmetric overshoot, and 3 % / 8 % negative resampling rings must all be accepted on the right scale.
  const scales = [
    { kind: '0..4095', lo: 0, hi: 4095, bgMin: 150, bgMax: 3900 },
    { kind: '-0.5..0.5', lo: -0.5, hi: 0.5, bgMin: -0.46, bgMax: 0.45 },
    { kind: '0..1', lo: 0, hi: 1, bgMin: 0.04, bgMax: 0.95 },
  ];
  for (const sc of scales) {
    const span = sc.hi - sc.lo;
    for (const masked of [false, true]) {
      const makeBase = () => {
        const arr = new Float32Array(10000);
        const fgStart = masked ? 5000 : 0;
        const fgLen = arr.length - fgStart;
        for (let i = 0; i < fgLen; i += 1) {
          arr[fgStart + i] = sc.bgMin + ((i % 997) / 996) * (sc.bgMax - sc.bgMin);
        }
        return { arr, fgStart, fgLen };
      };
      for (const pct of [0, 0.001, 0.01, 0.04]) {
        const { arr, fgStart, fgLen } = makeBase();
        const totalOut = Math.round(fgLen * pct);
        const halfOut = Math.floor(totalOut / 2);
        for (let i = 0; i < halfOut; i += 1) arr[fgStart + i] = sc.lo - 0.06 * span;
        for (let i = 0; i < totalOut - halfOut; i += 1) arr[fgStart + halfOut + i] = sc.hi + 0.06 * span;
        const res = normalizeUniForT1(arr);
        assert.equal(res.rangeKind, sc.kind, `${sc.kind} masked=${masked} overshoot=${pct * 100}%`);
      }
      for (const ringDepth of [0.03, 0.08]) {
        const { arr, fgStart, fgLen } = makeBase();
        const ringCount = Math.round(fgLen * 0.04);
        for (let i = 0; i < ringCount; i += 1) arr[fgStart + i] = sc.lo - ringDepth * span;
        const res = normalizeUniForT1(arr);
        assert.equal(res.rangeKind, sc.kind, `${sc.kind} masked=${masked} ring=${ringDepth * 100}%`);
      }
    }
  }

  // Exact cubic B-spline (order 3) separable 0.5-voxel shift on a masked 3D sphere reproduces
  // SPM / scipy / ANTs cubic B-spline negative rim voxels (~6-10% of non-zero foreground).
  const bsplinePrefilter1d = (line) => {
    const n = line.length;
    const z1 = Math.sqrt(3) - 2;
    const c = Float64Array.from(line, (v) => v * 6);
    let sum = c[0];
    let zk = z1;
    for (let k = 1; k < n && Math.abs(zk) > 1e-12; k += 1) {
      sum += zk * c[k];
      zk *= z1;
    }
    c[0] = sum;
    for (let k = 1; k < n; k += 1) c[k] += z1 * c[k - 1];
    c[n - 1] = (z1 / (z1 * z1 - 1)) * (c[n - 1] + z1 * c[n - 2]);
    for (let k = n - 2; k >= 0; k -= 1) c[k] = z1 * (c[k + 1] - c[k]);
    return c;
  };
  const shiftBsplineHalf1d = (line) => {
    const n = line.length;
    const c = bsplinePrefilter1d(line);
    const out = new Float64Array(n);
    const at = (idx) => c[Math.max(0, Math.min(n - 1, idx))];
    // Cubic B-spline basis at t = 0.5: [1/48, 23/48, 23/48, 1/48].
    for (let i = 0; i < n; i += 1) {
      out[i] = (at(i - 1) + 23 * at(i) + 23 * at(i + 1) + at(i + 2)) / 48;
    }
    return out;
  };
  const N = 48;
  const sphere = new Float64Array(N * N * N);
  for (let z = 0; z < N; z += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) {
        const d2 = (x - 24) ** 2 + (y - 24) ** 2 + (z - 24) ** 2;
        if (d2 <= 14 * 14) {
          sphere[x + y * N + z * N * N] = 1800 + ((x * 37 + y * 17 + z * 13) % 1900);
        }
      }
    }
  }
  const tmp1 = new Float64Array(sphere.length);
  const tmp2 = new Float64Array(sphere.length);
  const shifted = new Float64Array(sphere.length);
  const row = new Float64Array(N);
  for (let z = 0; z < N; z += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) row[x] = sphere[x + y * N + z * N * N];
      const s = shiftBsplineHalf1d(row);
      for (let x = 0; x < N; x += 1) tmp1[x + y * N + z * N * N] = s[x];
    }
  }
  for (let z = 0; z < N; z += 1) {
    for (let x = 0; x < N; x += 1) {
      for (let y = 0; y < N; y += 1) row[y] = tmp1[x + y * N + z * N * N];
      const s = shiftBsplineHalf1d(row);
      for (let y = 0; y < N; y += 1) tmp2[x + y * N + z * N * N] = s[y];
    }
  }
  for (let y = 0; y < N; y += 1) {
    for (let x = 0; x < N; x += 1) {
      for (let z = 0; z < N; z += 1) row[z] = tmp2[x + y * N + z * N * N];
      const s = shiftBsplineHalf1d(row);
      for (let z = 0; z < N; z += 1) shifted[x + y * N + z * N * N] = s[z];
    }
  }
  const shiftedInt4095 = new Float32Array(shifted.length);
  const shiftedCleanUnit = new Float32Array(shifted.length);
  for (let i = 0; i < shifted.length; i += 1) {
    shiftedInt4095[i] = Math.round(shifted[i]);
    const u = shifted[i] / 4095;
    shiftedCleanUnit[i] = Math.abs(u) < 0.005 ? 0 : u;
  }
  const normInt4095 = normalizeUniForT1(shiftedInt4095);
  assert.equal(normInt4095.rangeKind, '0..4095');
  assert.ok(normInt4095.clampedCount > 0, 'expected negative cubic B-spline rim voxels to be counted as clamped');
  const normCleanUnit = normalizeUniForT1(shiftedCleanUnit);
  assert.equal(normCleanUnit.rangeKind, '0..1');
  assert.equal(normCleanUnit.scaledFromUnit, true);
  assert.ok(normCleanUnit.clampedCount > 0);

  // A +-300 Hz field map must still be refused even though P0.5 >= -650 and P99.5 >= 50.
  const fieldMap = new Float32Array(4000);
  for (let i = 0; i < fieldMap.length; i += 1) {
    fieldMap[i] = -300 + (i / (fieldMap.length - 1)) * 600;
  }
  assert.throws(() => normalizeUniForT1(fieldMap), /outside supported MP2RAGE UNI ranges/);
});

test('filterMatchingSidecars isolates acq/run groups and never mixes parameters across acquisitions', () => {
  const jsons = [
    { name: 'sub-01_ses-01_acq-A_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, RepetitionTimeExcitation: 0.0069, NumberShots: [44, 88], InversionTime: 0.7, FlipAngle: 4 } },
    { name: 'sub-01_ses-01_acq-A_inv-2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, RepetitionTimeExcitation: 0.0069, NumberShots: [44, 88], InversionTime: 2.5, FlipAngle: 5 } },
    { name: 'sub-01_ses-01_acq-B_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 4.3, RepetitionTimeExcitation: 0.007, NumberShots: [64, 128], InversionTime: 0.84, FlipAngle: 5 } },
    { name: 'sub-01_ses-01_acq-B_inv-2_MP2RAGE.json', json: { RepetitionTimePreparation: 4.3, RepetitionTimeExcitation: 0.007, NumberShots: [64, 128], InversionTime: 2.37, FlipAngle: 6 } },
  ];
  const scopedA = filterMatchingSidecars(['sub-01_ses-01_acq-A_UNIT1.nii.gz'], jsons);
  const paramsA = extractSidecarParams(scopedA);
  assert.equal(paramsA.values.tr, 5);
  assert.equal(paramsA.values.trflash, 0.0069);
  assert.equal(paramsA.values.nz1, 44);
  assert.equal(paramsA.values.nz2, 88);

  // Missing parameter in acq-A must remain missing (preset), never filled from acq-B.
  const sparseA = [
    { name: 'sub-01_ses-01_acq-A_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4 } },
    jsons[2],
    jsons[3],
  ];
  const paramsSparseA = extractSidecarParams(filterMatchingSidecars(['sub-01_ses-01_acq-A_UNIT1.nii.gz'], sparseA));
  assert.equal(paramsSparseA.values.trflash, undefined);
  assert.equal(paramsSparseA.values.nz1, undefined);
  assert.ok(paramsSparseA.presetKeys.includes('trflash'));
  assert.ok(paramsSparseA.presetKeys.includes('nz1'));

  // Ungrouped active image with multiple distinct acquisition sidecars must not mix them.
  const mixedUngrouped = filterMatchingSidecars(['sub-01_ses-01_UNIT1.nii.gz'], jsons);
  assert.deepEqual(mixedUngrouped, []);

  // Inherited session-level sidecar applies even when multiple acquisition sidecars exist.
  const inherited = { name: 'sub-01_ses-01_MP2RAGE.json', json: { RepetitionTimePreparation: 5 } };
  assert.deepEqual(
    filterMatchingSidecars(['sub-01_ses-01_UNIT1.nii.gz'], [inherited, ...jsons]),
    [inherited],
  );

  // Role-only acq tags (acq-UNI / acq-INV1 / acq-INV2) and suffixed acq tags (acq-mp2rageUNI / INV1 / INV2)
  // keep all three images in one acquisition and retain TI/FA from both inversions.
  const roleAcqJsons = [
    { name: 'sub-01_acq-INV1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4 } },
    { name: 'sub-01_acq-INV2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 2.5, FlipAngle: 5 } },
  ];
  const roleAcqParams = extractSidecarParams(
    filterMatchingSidecars(['sub-01_acq-UNI_UNIT1.nii.gz', 'sub-01_acq-INV1_MP2RAGE.nii.gz', 'sub-01_acq-INV2_MP2RAGE.nii.gz'], roleAcqJsons),
  );
  assert.equal(roleAcqParams.values.ti1, 0.7);
  assert.equal(roleAcqParams.values.ti2, 2.5);
  assert.equal(roleAcqParams.values.fa1, 4);
  assert.equal(roleAcqParams.values.fa2, 5);

  const prefixedAcqJsons = [
    { name: 'sub-01_acq-mp2rageINV1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4 } },
    { name: 'sub-01_acq-mp2rageINV2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 2.5, FlipAngle: 5 } },
  ];
  const prefixedAcqParams = extractSidecarParams(
    filterMatchingSidecars(['sub-01_acq-mp2rageUNI_UNIT1.nii.gz'], prefixedAcqJsons),
  );
  assert.equal(prefixedAcqParams.values.ti1, 0.7);
  assert.equal(prefixedAcqParams.values.ti2, 2.5);

  // Sidecars with the exact file stem of any selected image always count, even across differing run numbers.
  const diffRunJsons = [
    { name: 'sub-01_run-01_inv-1_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 0.7, FlipAngle: 4 } },
    { name: 'sub-01_run-02_inv-2_MP2RAGE.json', json: { RepetitionTimePreparation: 5, InversionTime: 2.5, FlipAngle: 5 } },
  ];
  const diffRunParams = extractSidecarParams(
    filterMatchingSidecars(
      ['sub-01_run-03_UNIT1.nii.gz', 'sub-01_run-01_inv-1_MP2RAGE.nii.gz', 'sub-01_run-02_inv-2_MP2RAGE.nii.gz'],
      diffRunJsons,
    ),
  );
  assert.equal(diffRunParams.values.ti1, 0.7);
  assert.equal(diffRunParams.values.ti2, 2.5);
  assert.equal(diffRunParams.values.fa1, 4);
  assert.equal(diffRunParams.values.fa2, 5);
});

test('refuses millisecond MP2RAGE/SA2RAGE parameters and swapped inversion times before WASM runs', async (t) => {
  assert.match(validateMp2rageParams([5000, 700, 2500, 4, 5, 88, 88, 6.9, 0.96]), /in seconds/);
  assert.match(validateMp2rageParams([5, 2.5, 0.7, 4, 5, 88, 88, 0.0069, 0.96]), /0 < TI1 < TI2 < TR/);
  assert.equal(validateMp2rageParams([5, 0.7, 2.5, 4, 5, 88, 88, 0.0069, 0.96]), null);
  assert.match(validateSa2rageParams([2400, 150, 1500, 6, 6, 24, 24, 5, 1.5]), /in seconds/);
  assert.match(validateSa2rageParams([2.4, 1.5, 0.15, 6, 6, 24, 24, 0.005, 1.5]), /0 < TD1 < TD2 < TR/);

  const root = await workspace(t);
  const ms = run(['correct', '--uni', UNI, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', '5000,700,2500,4,5,88,88,6.9,0.96', join(root, 'out-ms')]);
  assert.equal(ms.status, 1);
  assert.match(ms.stderr, /in seconds/i);
  const swapped = run(['correct', '--uni', UNI, '--inv2', INV2, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', '5,2.5,0.7,4,5,88,88,0.0069,0.96', join(root, 'out-swap')]);
  assert.equal(swapped.status, 1);
  assert.match(swapped.stderr, /0 < TI1 < TI2 < TR/);
});

test('MP2RAGE readouts must fit before, between and after inversion times', async (t) => {
  const root = await workspace(t);
  for (const nz of [128, 240]) {
    const params = [4.3, 0.84, 2.37, 5, 6, nz, nz, 0.0074, 0.96];
    const message = validateMp2rageParams(params);
    assert.match(message, /NZ1 x TRFLASH.*TI1 = 0\.84/);
    assert.ok(message.includes((nz * 0.0074).toFixed(4)));
    const result = run(['correct', '--uni', UNI, '--b1', B1, '--b1-type', 'tfl', '--mp2rage', params.join(','), join(root, String(nz))]);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(message));
  }
  const mp = MP2RAGE.split(',').map(Number);
  assert.match(validateMp2rageParams(mp.with(2, 2)), /TI2 - TI1/);
  assert.match(validateMp2rageParams(mp.with(0, 3)), /NZ2 x TRFLASH/);
  // Exact fits at all three boundaries and the pinned 7 T protocol.
  assert.equal(validateMp2rageParams([3, 0.5, 2, 5, 6, 64, 128, 0.0078125, 0.96]), null);
  assert.equal(validateMp2rageParams([6, 0.8, 2.7, 4, 5, 35, 72, 0.0067, 0.96]), null);
  assert.equal(validateSa2rageParams([2.4, 0.15, 1.5, 6, 6, 24, 24, 0.005, 1.5]), null);
  assert.match(validateSa2rageParams([2.4, 0.15, 1.5, 6, 6, 32, 32, 0.005, 1.5]), /NZ1 x TRFLASH.*TD1 = 0\.15/);
});
