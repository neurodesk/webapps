import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  assessAffine,
  choosePlausibleRegistration,
  describeFireantsFailure,
  inflateNifti,
  MAX_PLAUSIBLE_ROTATION_DEG,
  parseAffineRotationDeg,
  prepareFireantsInput,
  rotationWarningMessage,
  validateFireantsInput,
  validateFireantsOutput,
} from '../src/nifti.js';
import { registerImages } from '../src/node.js';

function makeNifti({
  size = 16,
  frames = 1,
  datatype = 16,
  value = (x, y, z) => 100 * Math.exp(-((x - 8) ** 2 + (y - 8) ** 2 + (z - 8) ** 2) / 14),
} = {}) {
  const bytesPerVoxel = datatype === 128 ? 3 : datatype === 2 ? 1 : datatype === 1024 ? 8 : 4;
  const voxels = size ** 3 * frames;
  const bytes = new Uint8Array(352 + voxels * bytesPerVoxel);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, frames > 1 ? 4 : 3, true);
  view.setInt16(42, size, true);
  view.setInt16(44, size, true);
  view.setInt16(46, size, true);
  view.setInt16(48, frames, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
  for (const [i, p] of [1, 2, 2, 2].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 2, true);
  view.setFloat32(292, -16, true);
  view.setFloat32(300, 2, true);
  view.setFloat32(308, -16, true);
  view.setFloat32(320, 2, true);
  view.setFloat32(324, -16, true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  if (datatype === 16 || datatype === 1024) {
    let off = 352;
    for (let t = 0; t < frames; t += 1) {
      for (let z = 0; z < size; z += 1) {
        for (let y = 0; y < size; y += 1) {
          for (let x = 0; x < size; x += 1) {
            const v = value(x, y, z, t);
            if (datatype === 1024) view.setBigInt64(off, BigInt(Math.round(v)), true);
            else view.setFloat32(off, v, true);
            off += bytesPerVoxel;
          }
        }
      }
    }
  }
  return bytes;
}

test('FireANTs bounds gzip expansion and explains damaged input and output', async () => {
  const raw = makeNifti();
  const gzip = gzipSync(raw);
  assert.deepEqual(await inflateNifti(gzip, raw.length), raw);
  await assert.rejects(inflateNifti(gzip, 352), /exceeds.*bytes/i);
  await assert.rejects(prepareFireantsInput(gzip.subarray(0, -4)), /truncated|damaged/i);
  gzip[gzip.length - 8] ^= 1;
  await assert.rejects(validateFireantsOutput(gzip), /damaged/i);
});

test('FireANTs refuses 4D images while accepting 3D controls', async () => {
  const ok = makeNifti();
  await validateFireantsInput(ok, 't1.nii');
  const bold4d = makeNifti({ frames: 4 });
  await assert.rejects(validateFireantsInput(bold4d, 'bold.nii'), /4 volumes \(4D\)/);
});

test('FireANTs refuses RGB24 datatype and surfaces engine log lines on exit failures', async () => {
  const rgb = makeNifti({ datatype: 128 });
  await assert.rejects(validateFireantsInput(rgb, 'rgb.nii'), /RGB24.*scalar/i);

  const msg = describeFireantsFailure(
    new Error('the cfireants mt module exited with status 1'),
    ['Loading fixed image', 'Error: unsupported datatype 128'],
  );
  assert.match(msg, /unsupported datatype 128/);
});

test('FireANTs replaces finite-signal NaNs with 0 and a notice while refusing constant or all-NaN inputs and NaN outputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fireants-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const valid = makeNifti();
  const withNan = Buffer.from(makeNifti({ value: (x, y, z) => (x === 4 && y === 4 && z === 4 ? Number.NaN : x + y + z) }));
  const withNanSnapshot = Uint8Array.from(withNan);
  const allNan = makeNifti({ value: () => Number.NaN });
  const constant = makeNifti({ value: () => 0 });

  const prepared = await prepareFireantsInput(withNan, 'nan.nii');
  assert.equal(prepared.sanitized, true);
  assert.equal(prepared.nonFiniteCount, 1);
  assert.match(prepared.notice, /Replaced 1 non-finite voxel with 0/);
  assert.deepEqual(new Uint8Array(withNan), withNanSnapshot, 'sanitizing NaN Buffer must not mutate caller bytes');

  // CT image with finite minimum below -500 fills NaN with -1000 (not 0 HU water) and names it.
  const ctNan = makeNifti({ value: (x, y, z) => (x === 0 && y === 0 && z === 0 ? Number.NaN : (x > 6 ? 800 : -1000)) });
  const ctPrep = await prepareFireantsInput(ctNan, 'ct.nii');
  assert.match(ctPrep.notice, /Replaced 1 non-finite voxel with -1000/);
  assert.equal(new DataView(ctPrep.bytes.buffer, ctPrep.bytes.byteOffset).getFloat32(352, true), -1000);

  // int64 (datatype 1024) is promoted to float32 before cfireants runs.
  const int64Img = makeNifti({ datatype: 1024 });
  const int64Prep = await prepareFireantsInput(int64Img, 'int64.nii');
  assert.equal(int64Prep.sanitized, true);
  assert.match(int64Prep.notice, /Converted int64 to float32/);
  assert.equal(new DataView(int64Prep.bytes.buffer, int64Prep.bytes.byteOffset).getInt16(70, true), 16);

  await assert.rejects(validateFireantsInput(allNan, 'allnan.nii'), /no finite intensity variation/i);
  await assert.rejects(validateFireantsInput(constant, 'empty.nii'), /no finite intensity variation/i);
  await assert.rejects(validateFireantsOutput(withNan), /produced non-finite voxels/i);

  const fixedPath = join(root, 'fixed.nii');
  const emptyPath = join(root, 'empty.nii');
  await writeFile(fixedPath, valid);
  await writeFile(emptyPath, constant);
  await assert.rejects(
    registerImages({ moving: emptyPath, fixed: fixedPath, output: join(root, 'out'), threads: 1 }),
    /no finite intensity variation/i,
  );
});

test('FireANTs retries mirrored, collapsed and non-finite final affines and warns if the retry fails too', () => {
  const identity = 'Affine (physical space):\n1 0 0 0\n0 1 0 0\n0 0 1 0';
  const good = assessAffine(identity);
  assert.equal(good.warning, null);
  for (const [rows, issue] of [
    ['-1 0 0 0\n0 1 0 0\n0 0 1 0', /mirrored/i],
    ['-1.05 0.1 0 0\n0.02 0.97 0.03 0\n0 0 1.02 0', /mirrored/i],
    ['-1 0 0 0\n0 -1 0 0\n0 0 -1 0', /mirrored/i],
    ['1 0 0 0\n0 1 0 0\n0 0 0 0', /collapsed/i],
    ['nan nan nan nan\n0 1 0 0\n0 0 1 0', /non-finite/i],
    ['1 0 0 -inf\n0 1 0 0\n0 0 1 0', /non-finite/i],
  ]) {
    const log = identity + '\nAffine (physical space):\n' + rows;
    const bad = assessAffine(log);
    assert.equal(bad.rotationDeg, null);
    assert.match(bad.warning, issue);
    assert.match(choosePlausibleRegistration(bad, bad).selected.warning, issue);
    assert.equal(choosePlausibleRegistration(bad, good).winner, 'retry');
    assert.equal(choosePlausibleRegistration(good, bad).winner, 'primary');
    assert.equal(assessAffine(log + '\n' + identity).warning, null);
  }
});

test('FireANTs separates rotation from shear before deciding whether to retry', () => {
  // R times a symmetric positive stretch has polar rotation R, even with off-axis stretch.
  function angle(degrees) {
    const radians = degrees * Math.PI / 180;
    const c = Math.cos(radians);
    const s = Math.sin(radians);
    return parseAffineRotationDeg([
      'Affine (physical space):',
      `  ${c - 0.1 * s} ${0.1 * c - s} 0 10`,
      `  ${s + 0.1 * c} ${0.1 * s + c} 0 20`,
      '  0 0 1.25 -5',
    ].join('\n'));
  }
  const upright = angle(34.8);
  assert.ok(Math.abs(upright - 34.8) < 1e-6, `measured ${upright} degrees`);
  assert.equal(rotationWarningMessage(upright), null);
  assert.match(rotationWarningMessage(angle(35.2)), /35\.2°/);
  const shear = parseAffineRotationDeg('Affine (physical space):\n1 0.2 0 0\n0 1 0 0\n0 0 1 0');
  assert.ok(Math.abs(shear - Math.atan(0.1) * 180 / Math.PI) < 1e-6);
});

test('FireANTs parses affine rotation angle, selects plausible identity retries, and warns when turned', () => {
  const logIdentity = [
    '  Affine (physical space):',
    '    1.0000 0.0000 0.0000 1.2500',
    '    0.0000 1.0000 0.0000 -2.0000',
    '    0.0000 0.0000 1.0000 0.5000',
  ].join('\n');
  assert.ok(Math.abs(parseAffineRotationDeg(logIdentity) - 0) < 1e-3);

  const rad42 = (41.8 * Math.PI) / 180;
  const c = Math.cos(rad42).toFixed(6);
  const s = Math.sin(rad42).toFixed(6);
  const log42 = [
    '  Affine (physical space):',
    `    ${c} -${s} 0.0000 0.0000`,
    `    ${s} ${c} 0.0000 0.0000`,
    '    0.0000 0.0000 1.0000 0.0000',
  ].join('\n');
  assert.ok(Math.abs(parseAffineRotationDeg(log42) - 41.8) < 0.05);

  const log180 = [
    '  Affine (physical space):',
    '    -1.0000 0.0000 0.0000 0.0000',
    '    0.0000 -1.0000 0.0000 0.0000',
    '    0.0000 0.0000 1.0000 0.0000',
  ].join('\n');
  assert.ok(Math.abs(parseAffineRotationDeg(log180) - 180) < 0.05);
  assert.equal(parseAffineRotationDeg('no matrix here'), null);

  // Flipped 180° primary vs plausible 11° retry: picks retry.
  const flipChoice = choosePlausibleRegistration(
    { rotationDeg: 180, ncc: -0.35 },
    { rotationDeg: 11, ncc: -0.41 },
  );
  assert.equal(flipChoice.winner, 'retry');
  assert.equal(rotationWarningMessage(flipChoice.selected.rotationDeg), null);

  // Turned 41.8° primary vs worse 103.1° retry: keeps primary and warns clearly.
  const boldChoice = choosePlausibleRegistration(
    { rotationDeg: 41.8, ncc: -0.127 },
    { rotationDeg: 103.1, ncc: -0.086 },
  );
  assert.equal(boldChoice.winner, 'primary');
  assert.match(rotationWarningMessage(boldChoice.selected.rotationDeg), /41\.8°.*likely turned/i);

  // Genuine 60° rotated scan with strong NCC vs failed identity retry: keeps primary (does not ruin alignment).
  const rot60Choice = choosePlausibleRegistration(
    { rotationDeg: 60, ncc: -0.96 },
    { rotationDeg: 12, ncc: -0.15 },
  );
  assert.equal(rot60Choice.winner, 'primary');
  assert.match(rotationWarningMessage(rot60Choice.selected.rotationDeg), /60\.0°/);
});

test('FireANTs CLI measures affine rotation angle and keeps a plausible upright 3D pair within limit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fireants-angle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixedPath = join(root, 'fixed.nii');
  const movingPath = join(root, 'moving.nii');
  await writeFile(fixedPath, makeNifti({ size: 24, datatype: 1024 }));
  await writeFile(movingPath, makeNifti({
    size: 24,
    value: (x, y, z) => (x === 2 && y === 2 && z === 2
      ? Number.NaN
      : 100 * Math.exp(-((x - 9) ** 2 + (y - 8) ** 2 + (z - 8) ** 2) / 16)),
  }));
  const result = await registerImages({
    moving: movingPath,
    fixed: fixedPath,
    output: join(root, 'out'),
    threads: 2,
    verbose: 1,
  });
  assert.equal(result.files.length, 1);
  assert.equal(typeof result.rotationDeg, 'number');
  assert.ok(
    result.rotationDeg <= MAX_PLAUSIBLE_ROTATION_DEG,
    `expected upright pair rotation <= ${MAX_PLAUSIBLE_ROTATION_DEG}°, got ${result.rotationDeg}°`,
  );
  assert.equal(result.warning, undefined);
  assert.ok(result.notices?.some((n) => /Converted int64 to float32/.test(n)));
  assert.ok(result.notices?.some((n) => /Replaced 1 non-finite voxel with 0/.test(n)));
});
