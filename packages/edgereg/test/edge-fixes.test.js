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
  prepareEdgeregImage,
  validateEdgeregImage,
} from '../src/registration.js';
import { register } from '../src/node.js';

function makePhantom({ dims = [24, 24, 24], origin = [-36, -36, -36], contentOrigin = origin, value } = {}) {
  const [nx, ny, nz] = dims;
  const img = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z);
        if (value) {
          img[idx] = value(x, y, z);
        } else {
          const wx = contentOrigin[0] + x * 3;
          const wy = contentOrigin[1] + y * 3;
          const wz = contentOrigin[2] + z * 3;
          const r = Math.hypot(wx / 24, wy / 21, wz / 28);
          img[idx] = r < 1
            ? 100 + 25 * Math.sin(wx / 5) + 20 * Math.cos(wy / 6) + 15 * Math.sin(wz / 4)
            : 0;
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
    hdr: { dims: [3, nx, ny, nz, 1, 1, 1, 1], pixDims: [1, 3, 3, 3, 1, 1, 1, 1], affine },
  }));
}

function makeInt64Nifti() {
  const size = 8;
  const voxels = size ** 3;
  const bytes = new Uint8Array(352 + voxels * 8);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, d] of [3, size, size, size, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, d, true);
  view.setInt16(70, 1024, true);
  view.setInt16(72, 64, true);
  for (const [i, p] of [1, 2, 2, 2].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 2, true);
  view.setFloat32(300, 2, true);
  view.setFloat32(320, 2, true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  for (let i = 0; i < voxels; i += 1) {
    view.setBigInt64(352 + i * 8, BigInt((i % 13) * 10), true);
  }
  return bytes;
}

function pearsonInMask(a, b, keep) {
  let n = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!keep(i)) continue;
    n += 1;
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!keep(i)) continue;
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / Math.sqrt(da * db);
}

test('dual-start keeps true partial-overlap headers intact and pre-centres corner-origin headers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-dual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixedBytes = makePhantom({ origin: [-36, -36, -36] });
  const cornerBytes = makePhantom({ origin: [0, 0, 0], contentOrigin: [-36, -36, -36] });

  // Control: already aligned images are not shifted.
  const aligned = await alignMovingCenterIfNeeded(fixedBytes, fixedBytes);
  assert.equal(aligned.shifted, false);

  // Corner-origin image has small box overlap (<50%) and dual-start selects the centred run.
  const centered = await alignMovingCenterIfNeeded(cornerBytes, fixedBytes);
  assert.equal(centered.shifted, true);
  assert.ok(centered.boxOverlap < 0.5);

  const fixedPath = join(root, 'fixed.nii');
  const cornerPath = join(root, 'corner.nii');
  const cornerOut = join(root, 'out-corner');
  await writeFile(fixedPath, fixedBytes);
  await writeFile(cornerPath, cornerBytes);
  const cornerRes = await register({ moving: cornerPath, fixed: fixedPath, output: cornerOut });
  assert.equal(cornerRes.provenance.centeredInit, true);
  const cornerReg = await readFile(join(cornerOut, cornerRes.files[0]));
  const rCorner = pearsonInMask(
    readNiftiImageData(fixedBytes).data,
    readNiftiImageData(cornerReg).data,
    () => true,
  );
  assert.ok(rCorner > 0.98, `expected r > 0.98 for corner-origin self-registration, got ${rCorner.toFixed(4)}`);

  // Partial-overlap true-header pair (top 16 slices vs bottom 12 slices sharing 4 slices = 25% of fixed):
  // dual-start must keep the original header rather than shifting the bottom slab onto the top centre.
  const topFixed = makePhantom({ dims: [24, 24, 16], origin: [-36, -36, -12] });
  const botMoving = makePhantom({ dims: [24, 24, 12], origin: [-36, -36, -36] });
  const partialCheck = await alignMovingCenterIfNeeded(botMoving, topFixed);
  assert.equal(partialCheck.shifted, true);
  assert.ok(partialCheck.boxOverlap < 0.5);

  const topPath = join(root, 'top.nii');
  const botPath = join(root, 'bot.nii');
  const partialOut = join(root, 'out-partial');
  await writeFile(topPath, topFixed);
  await writeFile(botPath, botMoving);
  const partialRes = await register({ moving: botPath, fixed: topPath, output: partialOut });
  assert.ok(!partialRes.provenance.centeredInit);
  const partialReg = await readFile(join(partialOut, partialRes.files[0]));
  const topData = readNiftiImageData(topFixed).data;
  const partialData = readNiftiImageData(partialReg).data;
  const rPartial = pearsonInMask(topData, partialData, (i) => partialData[i] !== 0);
  assert.ok(rPartial > 0.95, `expected r > 0.95 in overlap for partial true-header pair, got ${rPartial.toFixed(4)}`);
});

test('non-finite voxels are replaced with 0 with a notice while constant, all-NaN, and int64 inputs behave cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-nan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const normal = makePhantom();
  const empty = makePhantom({ value: () => 0 });
  const allNan = makePhantom({ value: () => Number.NaN });
  const nineNan = makePhantom({
    value: (x, y, z) => {
      if (z === 12 && y === 12 && x >= 8 && x < 17) return Number.NaN;
      const wx = -36 + x * 3;
      const wy = -36 + y * 3;
      const wz = -36 + z * 3;
      const r = Math.hypot(wx / 24, wy / 21, wz / 28);
      return r < 1 ? 100 + 25 * Math.sin(wx / 5) + 20 * Math.cos(wy / 6) : 0;
    },
  });

  await assert.rejects(validateEdgeregImage(empty, 'empty.nii'), /no finite intensity variation/i);
  await assert.rejects(validateEdgeregImage(allNan, 'allnan.nii'), /no finite intensity variation/i);

  // int64 (datatype 1024) scalar image is accepted.
  const int64Prep = await prepareEdgeregImage(makeInt64Nifti(), 'int64.nii');
  assert.equal(int64Prep.nonFiniteCount, 0);

  // Image with 9 NaN voxels is sanitized with a notice and registers accurately.
  const nanPrep = await prepareEdgeregImage(nineNan, 'nine-nan.nii');
  assert.equal(nanPrep.nonFiniteCount, 9);
  assert.match(nanPrep.notice, /Replaced 9 non-finite voxels with 0/);

  const normalPath = join(root, 'normal.nii');
  const emptyPath = join(root, 'empty.nii');
  const nanPath = join(root, 'nine-nan.nii');
  await writeFile(normalPath, normal);
  await writeFile(emptyPath, empty);
  await writeFile(nanPath, nineNan);

  const started = performance.now();
  await assert.rejects(
    register({ moving: normalPath, fixed: emptyPath, output: join(root, 'out-fixed') }),
    /no finite intensity variation/i,
  );
  await assert.rejects(
    register({ moving: emptyPath, fixed: normalPath, output: join(root, 'out-moving') }),
    /no finite intensity variation/i,
  );
  assert.ok(performance.now() - started < 5000, 'constant-image refusal should be immediate');

  const nanOut = join(root, 'out-nan');
  const nanRes = await register({ moving: nanPath, fixed: normalPath, output: nanOut });
  assert.ok(nanRes.provenance.notices?.some((n) => /Replaced 9 non-finite voxels/.test(n)));
  const nanReg = await readFile(join(nanOut, nanRes.files[0]));
  const rNan = pearsonInMask(readNiftiImageData(normal).data, readNiftiImageData(nanReg).data, () => true);
  assert.ok(rNan > 0.98, `expected r > 0.98 after sanitizing 9 NaN voxels, got ${rNan.toFixed(4)}`);
});

test('overlap metric avoids false warnings on accurate small slabs and flags CT-air-only outputs', async () => {
  const full = makePhantom({ dims: [24, 24, 24], origin: [-36, -36, -36] });
  // Small 3-slice slab (~12% of full foreground) accurately placed inside full volume.
  const slabMoving = makePhantom({ dims: [24, 24, 3], origin: [-36, -36, -3] });
  const slabResliced = makePhantom({
    dims: [24, 24, 24],
    origin: [-36, -36, -36],
    value: (x, y, z) => {
      if (z < 11 || z > 13) return 0;
      const wx = -36 + x * 3;
      const wy = -36 + y * 3;
      const wz = -36 + z * 3;
      const r = Math.hypot(wx / 24, wy / 21, wz / 28);
      return r < 1 ? 100 + 25 * Math.sin(wx / 5) + 20 * Math.cos(wy / 6) : 0;
    },
  });
  const slabOverlap = await computeRegistrationOverlap(full, slabResliced, slabMoving);
  assert.equal(slabOverlap.outputConstant, false);
  assert.ok(slabOverlap.overlapFraction > 0.8, `expected > 0.8 Szymkiewicz-Simpson overlap for accurate slab, got ${slabOverlap.overlapFraction}`);

  // CT moving volume (-1000 air, +2000 bone) whose resliced output contains only CT air (-1000) and 0 fill.
  const ctMoving = makePhantom({
    value: (x, y, z) => (Math.hypot(x - 12, y - 12, z - 12) < 6 ? 1500 : -1000),
  });
  const ctAirOnly = makePhantom({
    value: (x, y, z) => (z > 4 && z < 20 ? -1000 : 0),
  });
  const ctAirOverlap = await computeRegistrationOverlap(full, ctAirOnly, ctMoving);
  assert.equal(ctAirOverlap.outputConstant, true);
  assert.ok(ctAirOverlap.overlapFraction < MIN_REGISTRATION_OVERLAP);
});
