import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createNiftiFromVolume, readNiftiImageData } from '@neurodesk/webapp-components/file-io/nifti';
import {
  alignMovingCenterIfNeeded,
  computeRegistrationOverlap,
  MIN_PLAUSIBLE_NMI,
  MIN_REGISTRATION_OVERLAP,
  prepareEdgeregImage,
  selectBetterRegistration,
  validateEdgeregImage,
} from '../src/registration.js';
import { register } from '../src/node.js';

function phantomIntensity(wx, wy, wz) {
  const r = Math.hypot(wx / 24, wy / 21, wz / 28);
  if (r >= 1) return 0;
  // Asymmetric anatomical-like features (ventricle cavity in upper half, brainstem lobe in lower half)
  // so partial top/bottom slabs have distinct structures that cannot align to the wrong half.
  const upperVentricle = Math.hypot((wx - 5) / 7, (wy - 3) / 6, (wz - 10) / 8) < 1 ? -65 : 0;
  const lowerLobe = Math.hypot((wx + 6) / 8, (wy + 4) / 7, (wz + 12) / 9) < 1 ? 55 : 0;
  return 110 + 1.4 * wz + 0.8 * wy + 18 * Math.sin(wx / 5) + upperVentricle + lowerLobe;
}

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
          img[idx] = phantomIntensity(wx, wy, wz);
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

function makeTypedNifti(datatype, size = 24) {
  const bytesPerVoxel = datatype === 1024 ? 8 : 4;
  const voxels = size ** 3;
  const bytes = new Uint8Array(352 + voxels * bytesPerVoxel);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  for (const [i, d] of [3, size, size, size, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, d, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
  for (const [i, p] of [1, 3, 3, 3].entries()) view.setFloat32(76 + 4 * i, p, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 3, true);
  view.setFloat32(292, -36, true);
  view.setFloat32(300, 3, true);
  view.setFloat32(308, -36, true);
  view.setFloat32(320, 3, true);
  view.setFloat32(324, -36, true);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  let off = 352;
  for (let z = 0; z < size; z += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const val = Math.max(0, Math.round(phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3)));
        if (datatype === 1024) view.setBigInt64(off, BigInt(val), true);
        else view.setUint32(off, val, true);
        off += bytesPerVoxel;
      }
    }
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
  // Corner-origin header far enough off (analogous to [0,0,0] vs [-83,-125,-136] on a whole brain)
  // that the original header cannot converge without pre-centring.
  const cornerBytes = makePhantom({ origin: [150, 150, 150], contentOrigin: [-36, -36, -36] });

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

  // Opposite-contrast (T2-like inverted) partial-overlap pair: NMI must keep the original header
  // instead of flipping to a wrong centred start.
  const botInverted = makePhantom({
    dims: [24, 24, 12],
    origin: [-36, -36, -36],
    value: (x, y, z) => {
      const t1 = phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3);
      return t1 > 0 ? Math.max(1, 300 - t1) : 0;
    },
  });
  const botInvPath = join(root, 'bot-inv.nii');
  const invOut = join(root, 'out-inv');
  await writeFile(botInvPath, botInverted);
  const invRes = await register({ moving: botInvPath, fixed: topPath, output: invOut });
  assert.ok(!invRes.provenance.centeredInit, 'inverted-contrast partial-overlap pair must keep original header');
  const invReg = await readFile(join(invOut, invRes.files[0]));
  const invData = readNiftiImageData(invReg).data;
  const truthInv = Float32Array.from(topData, (v) => (v > 0 ? Math.max(1, 300 - v) : 0));
  const rInv = pearsonInMask(truthInv, invData, (i) => invData[i] !== 0 && topData[i] > 0);
  assert.ok(rInv > 0.85, `expected r > 0.85 against inverted truth, got ${rInv.toFixed(4)}`);

  // When both candidates have weak alignment (uncorrelated noise), selectBetterRegistration flags a warning.
  const noiseA = makePhantom({ value: (x, y, z) => 50 + ((x * 73 + y * 151 + z * 283) % 97) });
  const noiseB = makePhantom({ value: (x, y, z) => 50 + ((x * 197 + y * 41 + z * 89) % 97) });
  const weakPick = await selectBetterRegistration(fixedBytes, noiseA, noiseB, fixedBytes);
  assert.equal(weakPick.poorAlignment, true);
  assert.ok(weakPick.originalScore.nmi < MIN_PLAUSIBLE_NMI);
  assert.match(weakPick.warning, /weak image alignment.*NMI/i);
});

test('non-finite voxels use CT air or 0 fill, int64/uint32 convert to float32, and constant/all-NaN fail fast', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-nan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const normal = makePhantom();
  const empty = makePhantom({ value: () => 0 });
  const allNan = makePhantom({ value: () => Number.NaN });
  const nineNan = makePhantom({
    value: (x, y, z) => {
      if (z === 12 && y === 12 && x >= 8 && x < 17) return Number.NaN;
      return phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3);
    },
  });
  const ctNan = makePhantom({
    value: (x, y, z) => {
      if (x === 0 && y === 0) return Number.NaN;
      return Math.hypot(x - 12, y - 12, z - 12) < 6 ? 1200 : -1000;
    },
  });

  await assert.rejects(validateEdgeregImage(empty, 'empty.nii'), /no finite intensity variation/i);
  await assert.rejects(validateEdgeregImage(allNan, 'allnan.nii'), /no finite intensity variation/i);

  // CT with finite minimum < -500 replaces NaN with -1000 (not 0 HU water) and names it in the notice.
  const ctPrep = await prepareEdgeregImage(ctNan, 'ct-nan.nii');
  assert.equal(ctPrep.nonFiniteCount, 24);
  assert.match(ctPrep.notice, /Replaced 24 non-finite voxels with -1000/);
  assert.equal(readNiftiImageData(ctPrep.decoded).data[0], -1000);

  // int64 (1024) and uint32 (768) promote to float32 so niimath -odt input registers them end to end.
  const int64Bytes = makeTypedNifti(1024);
  const uint32Bytes = makeTypedNifti(768);
  const int64Prep = await prepareEdgeregImage(int64Bytes, 'int64.nii');
  assert.equal(int64Prep.sanitized, true);
  assert.match(int64Prep.notice, /Converted int64 to float32/);
  const uint32Prep = await prepareEdgeregImage(uint32Bytes, 'uint32.nii');
  assert.equal(uint32Prep.sanitized, true);
  assert.match(uint32Prep.notice, /Converted uint32 to float32/);

  // Image with 9 NaN voxels is sanitized with a notice and registers accurately.
  const nanPrep = await prepareEdgeregImage(nineNan, 'nine-nan.nii');
  assert.equal(nanPrep.nonFiniteCount, 9);
  assert.match(nanPrep.notice, /Replaced 9 non-finite voxels with 0/);

  const normalPath = join(root, 'normal.nii');
  const emptyPath = join(root, 'empty.nii');
  const nanPath = join(root, 'nine-nan.nii');
  const int64Path = join(root, 'int64.nii');
  await writeFile(normalPath, normal);
  await writeFile(emptyPath, empty);
  await writeFile(nanPath, nineNan);
  await writeFile(int64Path, int64Bytes);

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
  assert.ok(nanRes.provenance.notices?.some((n) => /Replaced 9 non-finite voxels with 0/.test(n)));
  const nanReg = await readFile(join(nanOut, nanRes.files[0]));
  const rNan = pearsonInMask(readNiftiImageData(normal).data, readNiftiImageData(nanReg).data, () => true);
  assert.ok(rNan > 0.98, `expected r > 0.98 after sanitizing 9 NaN voxels, got ${rNan.toFixed(4)}`);

  const int64Out = join(root, 'out-int64');
  const int64Res = await register({ moving: int64Path, fixed: normalPath, output: int64Out });
  assert.ok(int64Res.provenance.notices?.some((n) => /Converted int64 to float32/.test(n)));
  const int64Reg = await readFile(join(int64Out, int64Res.files[0]));
  const rInt64 = pearsonInMask(readNiftiImageData(normal).data, readNiftiImageData(int64Reg).data, () => true);
  assert.ok(rInt64 > 0.98, `expected r > 0.98 for int64 registration, got ${rInt64.toFixed(4)}`);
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

  // CT padding (-1024, -2000, -3024), air noise (-950), and metal (3071, 30000):
  // fixed -500 HU threshold keeps air-only failures at 0 while good CT-CT and CT-MR pass without warning.
  for (const pad of [-1024, -2000, -3024]) {
    for (const metal of [3071, 30000]) {
      const ctPadded = makePhantom({
        value: (x, y, z) => {
          if (x < 3 || x > 20) return pad;
          const r = Math.hypot(x - 12, y - 12, z - 12);
          if (r < 2) return metal;
          if (r < 7) return 40;
          return (x + y + z) % 2 === 0 ? -950 : -1000;
        },
      });
      const airNoiseFail = makePhantom({
        value: (x, y, z) => (z > 4 && z < 20 ? ((x + y) % 2 === 0 ? -950 : -1000) : 0),
      });
      const failOverlap = await computeRegistrationOverlap(ctPadded, airNoiseFail, ctPadded);
      assert.equal(failOverlap.outputConstant, true, `pad=${pad} metal=${metal} air-only must be constant/empty`);
      assert.ok(failOverlap.overlapFraction < MIN_REGISTRATION_OVERLAP);

      const goodCtCt = await computeRegistrationOverlap(ctPadded, ctPadded, ctPadded);
      assert.equal(goodCtCt.outputConstant, false);
      assert.ok(goodCtCt.overlapFraction > 0.9, `CT-CT pad=${pad} metal=${metal} got ${goodCtCt.overlapFraction}`);

      const goodCtMr = await computeRegistrationOverlap(full, ctPadded, ctPadded);
      assert.equal(goodCtMr.outputConstant, false);
      assert.ok(goodCtMr.overlapFraction > 0.9, `MR-CT pad=${pad} metal=${metal} got ${goodCtMr.overlapFraction}`);

      const goodMrOnCt = await computeRegistrationOverlap(ctPadded, full, full);
      assert.equal(goodMrOnCt.outputConstant, false);
      assert.ok(goodMrOnCt.overlapFraction > 0.9, `CT-MR pad=${pad} metal=${metal} got ${goodMrOnCt.overlapFraction}`);
    }
  }
});

function makeNifti2({
  dims = [24, 24, 24],
  origin = [-36, -36, -36],
  datatype = 2,
  value = (x, y, z) => Math.max(0, Math.min(255, Math.round(phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3)))),
} = {}) {
  const [nx, ny, nz] = dims;
  const bytesPerVoxel = datatype === 16 ? 4 : 1;
  const bytes = new Uint8Array(544 + nx * ny * nz * bytesPerVoxel);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 540, true);
  bytes.set([0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a], 4);
  view.setInt16(12, datatype, true);
  view.setInt16(14, bytesPerVoxel * 8, true);
  for (const [i, d] of [3, nx, ny, nz, 1, 1, 1, 1].entries()) view.setBigInt64(16 + 8 * i, BigInt(d), true);
  for (const [i, p] of [1, 3, 3, 3, 1, 1, 1, 1].entries()) view.setFloat64(104 + 8 * i, p, true);
  view.setBigInt64(168, 544n, true);
  view.setFloat64(176, 1, true);
  view.setFloat64(184, 0, true);
  view.setInt32(344, 1, true);
  view.setInt32(348, 1, true);
  view.setFloat64(376, origin[0], true);
  view.setFloat64(384, origin[1], true);
  view.setFloat64(392, origin[2], true);
  view.setFloat64(400, 3, true);
  view.setFloat64(424, origin[0], true);
  view.setFloat64(440, 3, true);
  view.setFloat64(456, origin[1], true);
  view.setFloat64(480, 3, true);
  view.setFloat64(488, origin[2], true);
  view.setInt32(500, 2, true);
  let off = 544;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const v = value(x, y, z);
        if (datatype === 16) view.setFloat32(off, v, true);
        else view.setUint8(off, v);
        off += bytesPerVoxel;
      }
    }
  }
  return bytes;
}

test('EdgeReg warns when a better mask alignment falls inside the original-header margin', async () => {
  const radius = (x, y, z, shift = 0) => Math.hypot(x - 12 - shift, y - 12, z - 12);
  const ct = makePhantom({ value: (x, y, z) => {
    const r = radius(x, y, z);
    return r > 10 ? -1000 : r < 4 ? 800 : 40;
  } });
  const mask = (shift) => makePhantom({ value: (x, y, z) => Number(radius(x, y, z, shift) < 4) });
  const aligned = mask(0);
  const offset = mask(1);
  const pick = await selectBetterRegistration(ct, offset, aligned, aligned);
  assert.ok(pick.centeredScore.nmi > pick.originalScore.nmi);
  assert.equal(pick.winner, 'original');
  assert.match(pick.warning, /mask.*centre-aligned.*check/i);
  // Linear interpolation of a 0.1-voxel shift can change NMI even on the same grid.
  const near = makePhantom({ value: (x, y, z) =>
    0.9 * Number(radius(x, y, z) < 4) + 0.1 * Number(radius(x, y, z, 1) < 4) });
  const close = await selectBetterRegistration(ct, aligned, near, aligned);
  assert.ok(close.centeredScore.nmi > close.originalScore.nmi);
  assert.equal(close.winner, 'original');
  assert.equal(close.warning, null);
  const control = await selectBetterRegistration(ct, aligned, offset, aligned);
  assert.equal(control.winner, 'original');
  assert.equal(control.warning, null);
});

test('binary mask scoring handles empty vs perfect, half-shifted, 0/255 masks, multi-label atlases, and invalid ties', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-mask-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ellipsoid = (x, y, z, dx = 0, scale = 1) => (
    Math.hypot((x - 12 - dx) / 7, (y - 12) / 6, (z - 12) / 5) < 1 ? scale : 0
  );
  const mask1 = makePhantom({ value: (x, y, z) => ellipsoid(x, y, z, 0, 1) });
  const mask1Shifted = makePhantom({ value: (x, y, z) => ellipsoid(x, y, z, 5, 1) });
  const empty = makePhantom({ value: () => 0 });

  // Empty vs perfect in both candidate orders.
  const emptyFirst = await selectBetterRegistration(mask1, empty, mask1, mask1);
  assert.equal(emptyFirst.winner, 'centered');
  assert.equal(emptyFirst.poorAlignment, false);
  const perfectFirst = await selectBetterRegistration(mask1, mask1, empty, mask1);
  assert.equal(perfectFirst.winner, 'original');
  assert.equal(perfectFirst.poorAlignment, false);

  // Shifted by half vs perfect in both orders.
  const shiftedVsPerfect = await selectBetterRegistration(mask1, mask1Shifted, mask1, mask1);
  assert.equal(shiftedVsPerfect.winner, 'centered');
  const perfectVsShifted = await selectBetterRegistration(mask1, mask1, mask1Shifted, mask1);
  assert.equal(perfectVsShifted.winner, 'original');

  // 0/255 binary mask selects perfect over empty and shifted.
  const mask255 = makePhantom({ value: (x, y, z) => ellipsoid(x, y, z, 0, 255) });
  const mask255Shifted = makePhantom({ value: (x, y, z) => ellipsoid(x, y, z, 5, 255) });
  const pick255 = await selectBetterRegistration(mask255, mask255Shifted, mask255, mask255);
  assert.equal(pick255.winner, 'centered');
  assert.equal(pick255.poorAlignment, false);

  // Multi-label atlas {0, 1, 2, 3} keeps nonzero-overlap NMI and selects perfect over empty or shifted.
  const atlas = makePhantom({
    value: (x, y, z) => {
      if (Math.hypot((x - 12) / 8, (y - 12) / 7, (z - 12) / 6) >= 1) return 0;
      if (z < 10) return 1;
      return x < 12 ? 2 : 3;
    },
  });
  const atlasShifted = makePhantom({
    value: (x, y, z) => {
      if (Math.hypot((x - 17) / 8, (y - 12) / 7, (z - 12) / 6) >= 1) return 0;
      if (z < 10) return 1;
      return x < 17 ? 2 : 3;
    },
  });
  const atlasPick = await selectBetterRegistration(atlas, atlasShifted, atlas, atlas);
  assert.equal(atlasPick.winner, 'centered');
  assert.equal(atlasPick.poorAlignment, false);

  // Ties between two invalid candidates go to the larger overlap.
  const tiny5 = makePhantom({ value: (x, y, z) => (x >= 10 && x < 15 && y === 12 && z === 12 ? 1 : 0) });
  const tiePick = await selectBetterRegistration(mask1, empty, tiny5, mask1);
  assert.equal(tiePick.originalScore.valid, false);
  assert.equal(tiePick.centeredScore.valid, false);
  assert.equal(tiePick.winner, 'centered');
  assert.equal(tiePick.poorAlignment, true);

  // End-to-end binary mask registration with far-apart origins recovers all foreground voxels.
  const fixedMask = makePhantom({ origin: [-36, -36, -36], value: (x, y, z) => ellipsoid(x, y, z, 0, 1) });
  const farMask = makePhantom({ origin: [150, 150, 150], value: (x, y, z) => ellipsoid(x, y, z, 0, 1) });
  const fixedPath = join(root, 'fixed-mask.nii');
  const movingPath = join(root, 'moving-mask.nii');
  const outDir = join(root, 'out-mask');
  await writeFile(fixedPath, fixedMask);
  await writeFile(movingPath, farMask);
  const res = await register({ moving: movingPath, fixed: fixedPath, output: outDir });
  assert.equal(res.provenance.centeredInit, true);
  const regData = readNiftiImageData(await readFile(join(outDir, res.files[0]))).data;
  const fgCount = regData.reduce((acc, v) => acc + (v > 0.5 ? 1 : 0), 0);
  const fixedFgCount = readNiftiImageData(fixedMask).data.reduce((acc, v) => acc + (v > 0.5 ? 1 : 0), 0);
  assert.ok(fgCount > fixedFgCount * 0.9, `expected binary mask foreground recovery, got ${fgCount}/${fixedFgCount}`);
});

test('NIfTI-2 plain, gzipped, and float-with-NaN register identically to NIfTI-1 without mutating Node Buffers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edgereg-nifti2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const n1Fixed = makePhantom({
    value: (x, y, z) => Math.max(0, Math.min(255, Math.round(phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3)))),
  });
  const n2Plain = makeNifti2({ datatype: 2 });
  const n2Gz = gzipSync(n2Plain);
  const n2FloatNan = makeNifti2({
    datatype: 16,
    value: (x, y, z) => (x === 12 && y === 12 && z === 12
      ? Number.NaN
      : phantomIntensity(-36 + x * 3, -36 + y * 3, -36 + z * 3)),
  });

  // Node Buffer immutability on NaN sanitization and centre alignment.
  const nanBuf = Buffer.from(n2FloatNan);
  const nanSnap = Uint8Array.from(nanBuf);
  const prep = await prepareEdgeregImage(nanBuf, 'n2-nan.nii');
  assert.equal(prep.sanitized, true);
  assert.match(prep.notice, /Replaced 1 non-finite voxel with 0/);
  assert.deepEqual(new Uint8Array(nanBuf), nanSnap, 'prepareEdgeregImage must not mutate caller Buffer');

  const farBuf = Buffer.from(makeNifti2({ origin: [150, 150, 150], datatype: 2 }));
  const farSnap = Uint8Array.from(farBuf);
  const shifted = await alignMovingCenterIfNeeded(farBuf, n2Plain);
  assert.equal(shifted.shifted, true);
  assert.deepEqual(new Uint8Array(farBuf), farSnap, 'alignMovingCenterIfNeeded must not mutate caller Buffer');

  // Uncompressed ArrayBuffer inputs must also remain unchanged after a centre shift (NIfTI-1 and NIfTI-2).
  const farN1Ab = makePhantom({ origin: [150, 150, 150] }).buffer.slice(0);
  const farN1AbSnap = new Uint8Array(farN1Ab.slice(0));
  const shiftedN1Ab = await alignMovingCenterIfNeeded(farN1Ab, n1Fixed.buffer.slice(0));
  assert.equal(shiftedN1Ab.shifted, true);
  assert.deepEqual(new Uint8Array(farN1Ab), farN1AbSnap, 'alignMovingCenterIfNeeded must not mutate caller NIfTI-1 ArrayBuffer');

  const farN2Ab = makeNifti2({ origin: [150, 150, 150], datatype: 2 }).buffer.slice(0);
  const farN2AbSnap = new Uint8Array(farN2Ab.slice(0));
  const shiftedN2Ab = await alignMovingCenterIfNeeded(farN2Ab, n2Plain.buffer.slice(0));
  assert.equal(shiftedN2Ab.shifted, true);
  assert.deepEqual(new Uint8Array(farN2Ab), farN2AbSnap, 'alignMovingCenterIfNeeded must not mutate caller NIfTI-2 ArrayBuffer');

  const n1Path = join(root, 'n1.nii');
  const n2Path = join(root, 'n2.nii');
  const n2GzPath = join(root, 'n2.nii.gz');
  const n2NanPath = join(root, 'n2-nan.nii');
  await writeFile(n1Path, n1Fixed);
  await writeFile(n2Path, n2Plain);
  await writeFile(n2GzPath, n2Gz);
  await writeFile(n2NanPath, n2FloatNan);

  const [res1, res2, res2Gz, res2Nan] = await Promise.all([
    register({ moving: n1Path, fixed: n1Path, output: join(root, 'out-n1') }),
    register({ moving: n2Path, fixed: n2Path, output: join(root, 'out-n2') }),
    register({ moving: n2GzPath, fixed: n2GzPath, output: join(root, 'out-n2gz') }),
    register({ moving: n2NanPath, fixed: n1Path, output: join(root, 'out-n2nan') }),
  ]);
  assert.ok(res2Nan.provenance.notices?.some((n) => /Replaced 1 non-finite voxel with 0/.test(n)));
  const d1 = readNiftiImageData(await readFile(join(root, 'out-n1', res1.files[0]))).data;
  const d2 = readNiftiImageData(await readFile(join(root, 'out-n2', res2.files[0]))).data;
  const d2Gz = readNiftiImageData(await readFile(join(root, 'out-n2gz', res2Gz.files[0]))).data;
  assert.ok(pearsonInMask(d1, d2, () => true) > 0.9999);
  assert.ok(pearsonInMask(d1, d2Gz, () => true) > 0.9999);
});
