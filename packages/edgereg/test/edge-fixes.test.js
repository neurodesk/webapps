import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
});
