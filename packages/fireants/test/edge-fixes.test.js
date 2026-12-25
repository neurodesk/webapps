import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  describeFireantsFailure,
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
  const bytesPerVoxel = datatype === 128 ? 3 : datatype === 2 ? 1 : 4;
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
  if (datatype === 16) {
    let off = 352;
    for (let t = 0; t < frames; t += 1) {
      for (let z = 0; z < size; z += 1) {
        for (let y = 0; y < size; y += 1) {
          for (let x = 0; x < size; x += 1) {
            view.setFloat32(off, value(x, y, z, t), true);
            off += 4;
          }
        }
      }
    }
  }
  return bytes;
}

test('n-reg-01: FireANTs refuses 4D images while accepting 3D controls', async () => {
  const ok = makeNifti();
  await validateFireantsInput(ok, 't1.nii');
  const bold4d = makeNifti({ frames: 4 });
  await assert.rejects(validateFireantsInput(bold4d, 'bold.nii'), /4 volumes \(4D\)/);
});

test('n-reg-04: FireANTs refuses RGB24 datatype and surfaces engine log lines on exit failures', async () => {
  const rgb = makeNifti({ datatype: 128 });
  await assert.rejects(validateFireantsInput(rgb, 'rgb.nii'), /RGB24.*scalar/i);

  const msg = describeFireantsFailure(
    new Error('the cfireants mt module exited with status 1'),
    ['Loading fixed image', 'Error: unsupported datatype 128'],
  );
  assert.match(msg, /unsupported datatype 128/);
});

test('n-reg-13: FireANTs refuses NaN or constant inputs immediately and flags non-finite outputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fireants-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const valid = makeNifti();
  const withNan = makeNifti({ value: (x, y, z) => (x === 4 && y === 4 && z === 4 ? Number.NaN : x + y + z) });
  const constant = makeNifti({ value: () => 0 });

  await assert.rejects(validateFireantsInput(withNan, 'nan.nii'), /non-finite voxels/i);
  await assert.rejects(validateFireantsInput(constant, 'empty.nii'), /no intensity variation/i);
  await assert.rejects(validateFireantsOutput(withNan), /produced non-finite voxels/i);

  const fixedPath = join(root, 'fixed.nii');
  const nanPath = join(root, 'nan.nii');
  await writeFile(fixedPath, valid);
  await writeFile(nanPath, withNan);
  await assert.rejects(
    registerImages({ moving: nanPath, fixed: fixedPath, output: join(root, 'out'), threads: 1 }),
    /non-finite voxels/i,
  );
});

test('n-reg-14: FireANTs CLI passes --try-identity and completes cleanly on a 3D pair', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fireants-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixedPath = join(root, 'fixed.nii');
  const movingPath = join(root, 'moving.nii');
  await writeFile(fixedPath, makeNifti({ size: 24 }));
  await writeFile(movingPath, makeNifti({
    size: 24,
    value: (x, y, z) => (z >= 6 && z <= 18 ? 100 * Math.exp(-((x - 9) ** 2 + (y - 8) ** 2 + (z - 8) ** 2) / 16) : 0),
  }));
  const logs = [];
  const result = await registerImages({
    moving: movingPath,
    fixed: fixedPath,
    output: join(root, 'out'),
    threads: 2,
    verbose: 1,
    onLog: (line) => logs.push(line),
  });
  assert.equal(result.files.length, 1);
  assert.ok(result.ncc !== null && result.ncc < -0.5, `expected strong NCC, got ${result.ncc}`);
});
