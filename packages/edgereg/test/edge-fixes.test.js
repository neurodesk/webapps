import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNiftiFromVolume, readNiftiImageData } from '@neurodesk/webapp-components/file-io/nifti';
import {
  alignMovingCenterIfNeeded,
  computeRegistrationOverlap,
  MIN_REGISTRATION_OVERLAP,
  validateEdgeregImage,
} from '../src/registration.js';
import { register } from '../src/node.js';

function makePhantom({ origin = [-36, -36, -36], value } = {}) {
  const size = 24;
  const img = new Float32Array(size ** 3);
  for (let z = 0; z < size; z += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const idx = x + size * (y + size * z);
        if (value) {
          img[idx] = value(x, y, z);
        } else {
          const r = Math.hypot((x - 12) / 7, (y - 12) / 6, (z - 12) / 5);
          img[idx] = r < 1 ? 100 + 15 * Math.sin(x / 2) + 10 * Math.cos(y / 3) : 0;
        }
      }
    }
  }
  const affine = [
    [3, 0, 0, origin[0]],
    [0, 3, 0, origin[1]],
    [0, 0, 3, origin[2]],
  ];
  return new Uint8Array(createNiftiFromVolume({
    img,
    hdr: { dims: [3, size, size, size, 1, 1, 1, 1], pixDims: [1, 3, 3, 3, 1, 1, 1, 1], affine },
  }));
}

function pearson(a, b) {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i += 1) {
    ma += a[i];
    mb += b[i];
  }
  ma /= a.length;
  mb /= b.length;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / Math.sqrt(da * db);
}

test('n-reg-07: corner-origin moving image pre-centres and registers accurately without altering aligned pairs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-corner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixedBytes = makePhantom({ origin: [-36, -36, -36] });
  const cornerBytes = makePhantom({ origin: [0, 0, 0] });

  // Control: already aligned images are not shifted.
  const aligned = await alignMovingCenterIfNeeded(fixedBytes, fixedBytes);
  assert.equal(aligned.shifted, false);

  // Corner-origin image has small box overlap (<50%) and gets pre-centred.
  const centered = await alignMovingCenterIfNeeded(cornerBytes, fixedBytes);
  assert.equal(centered.shifted, true);
  assert.ok(centered.boxOverlap < 0.5);

  const fixedPath = join(root, 'fixed.nii');
  const movingPath = join(root, 'corner.nii');
  const outDir = join(root, 'out');
  await writeFile(fixedPath, fixedBytes);
  await writeFile(movingPath, cornerBytes);
  const res = await register({ moving: movingPath, fixed: fixedPath, output: outDir });
  assert.equal(res.provenance.centeredInit, true);
  const registered = await readFile(join(outDir, res.files[0]));
  const r = pearson(readNiftiImageData(fixedBytes).data, readNiftiImageData(registered).data);
  assert.ok(r > 0.98, `expected r > 0.98 for corner-origin self-registration, got ${r.toFixed(4)}`);
});

test('n-reg-08 and n-reg-06: all-zero fixed or moving images are refused immediately and low overlap is detected', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const normal = makePhantom();
  const empty = makePhantom({ value: () => 0 });

  await assert.rejects(validateEdgeregImage(empty, 'empty.nii'), /no intensity variation/i);

  const normalPath = join(root, 'normal.nii');
  const emptyPath = join(root, 'empty.nii');
  await writeFile(normalPath, normal);
  await writeFile(emptyPath, empty);

  // All-zero fixed image must fail fast rather than hanging inside niimath -allineate.
  const started = performance.now();
  await assert.rejects(
    register({ moving: normalPath, fixed: emptyPath, output: join(root, 'out-fixed') }),
    /no intensity variation/i,
  );
  await assert.rejects(
    register({ moving: emptyPath, fixed: normalPath, output: join(root, 'out-moving') }),
    /no intensity variation/i,
  );
  assert.ok(performance.now() - started < 5000, 'constant-image refusal should be immediate');

  const emptyOverlap = await computeRegistrationOverlap(normal, empty);
  assert.equal(emptyOverlap.outputConstant, true);
  assert.ok(emptyOverlap.overlapFraction < MIN_REGISTRATION_OVERLAP);
  const goodOverlap = await computeRegistrationOverlap(normal, normal);
  assert.equal(goodOverlap.overlapFraction, 1);
});
