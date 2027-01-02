import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  affineDeterminant3,
  affineToQuaternion,
  asClosestCanonical,
  checkOrthonormalNifti,
  clearNiftiText,
  computeQformAffine,
  computeVoxelVolumeMm3,
  createFloat32Nifti,
  createNiftiHeaderFromVolume,
  decodeNiftiBuffer,
  gzipBytes,
  inspectAndHarmonizeNifti,
  invertAffine4x4,
  isGzipped,
  isOrthonormalAffine,
  matchAxisReorientation,
  multiplyAffine4x4,
  orientationCode,
  parseNiftiHeader,
  quaternionToAffine,
  readNifti,
  readNiftiVolume,
  sameNiftiGrid,
  undoCanonical,
  writeNiftiVolume,
} from '../src/index.js';
import {
  assertAlignedCompanion,
  assertAlignedInPlaneCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
  writeNifti3dUint8Gz,
} from '../src/node.js';

function makeAffine3d(dx = 1.5, dy = 2.0, dz = 2.5, ox = -10, oy = 5, oz = 12) {
  return [
    [dx, 0, 0, ox],
    [0, dy, 0, oy],
    [0, 0, dz, oz],
    [0, 0, 0, 1],
  ];
}

test('affine quaternion round-trip recovers both right-handed and left-handed orthogonal transforms', () => {
  const angle = 0.43;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const rightHanded = [
    [2 * c, -1.5 * s, 0, 12.5],
    [2 * s, 1.5 * c, 0, -7.25],
    [0, 0, 3, 4.0],
    [0, 0, 0, 1],
  ];
  const leftHanded = [
    [-2 * c, -1.5 * s, 0, 12.5],
    [-2 * s, 1.5 * c, 0, -7.25],
    [0, 0, 3, 4.0],
    [0, 0, 0, 1],
  ];
  for (const affine of [rightHanded, leftHanded]) {
    const q = affineToQuaternion(affine);
    const rebuilt = quaternionToAffine(q.quatern, q.qoffset, [q.qfac, ...q.pixdim]);
    for (let r = 0; r < 4; r += 1) {
      for (let col = 0; col < 4; col += 1) {
        assert.ok(Math.abs(rebuilt[r][col] - affine[r][col]) < 1e-12, `mismatch at [${r}][${col}]`);
      }
    }
    const inv = invertAffine4x4(affine);
    const prod = multiplyAffine4x4(affine, inv);
    for (let r = 0; r < 4; r += 1) {
      for (let col = 0; col < 4; col += 1) {
        assert.ok(Math.abs(prod[r][col] - (r === col ? 1 : 0)) < 1e-12);
      }
    }
  }
  assert.ok(Math.abs(computeVoxelVolumeMm3(rightHanded, 2) - 9) < 1e-12);
  assert.ok(Math.abs(computeVoxelVolumeMm3(rightHanded, 3) - 9e-9) < 1e-20);
});

test('canonical RAS reorientation and undoCanonical preserve voxel values and world coordinates', () => {
  const dims = [3, 4, 2];
  // LPS-like rotated permutation: x->-A, y->-R, z->+S
  const affine = [
    [0, -2, 0, 6],
    [-1.5, 0, 0, 3],
    [0, 0, 2.5, -5],
    [0, 0, 0, 1],
  ];
  const data = Float32Array.from({ length: 24 }, (_, i) => i + 1);
  assert.equal(orientationCode(affine), 'PLS');

  const { volume: can, orientation } = asClosestCanonical({ data, dims, affine });
  assert.equal(orientation.identity, false);
  assert.equal(orientationCode(can.affine), 'RAS');
  assert.deepEqual(can.dims, [4, 3, 2]);

  const match = matchAxisReorientation(dims, affine, can.dims, can.affine);
  assert.ok(match && !match.identity);

  const restored = undoCanonical(can.data, can.dims, dims, orientation);
  assert.deepEqual(restored, data);
});

test('NIfTI-1 and NIfTI-2 volume round-trip preserves affine precedence and gzip streaming', async () => {
  const dims = [3, 3, 2];
  const affine = makeAffine3d(1, 2, 3, -5, 4, 2);
  const data = Float32Array.from({ length: 18 }, (_, i) => i * 0.5 - 3);
  const nii1 = writeNiftiVolume({ data, dims, affine }, 'test v1');
  const nii2 = writeNiftiVolume({ data, dims, affine, version: 2 }, 'test v2');

  const read1 = readNiftiVolume(nii1);
  const read2 = readNiftiVolume(nii2);
  assert.equal(read1.version, 1);
  assert.equal(read2.version, 2);
  assert.deepEqual(read1.data, data);
  assert.deepEqual(read2.data, data);
  assert.deepEqual(read1.affine, affine);
  assert.deepEqual(read2.affine, affine);

  const gz = await gzipBytes(nii1);
  assert.equal(isGzipped(gz), true);
  const decoded = await decodeNiftiBuffer(gz);
  assert.equal(sameNiftiGrid(nii1, decoded), true);
  const parsed = await readNifti(gz);
  assert.deepEqual(parsed.data, data);
  assert.deepEqual(parsed.dims, dims);

  const cleared = clearNiftiText(nii1);
  assert.equal(cleared[148], 0);
  assert.equal(sameNiftiGrid(nii1, cleared), true);
});

test('sform/qform harmonization detects shear and synchronizes disagreeing qform to sform', () => {
  const dims = [2, 2, 2];
  const affine = makeAffine3d(1, 1, 1, 10, 20, 30);
  const hdr = createNiftiHeaderFromVolume({ hdr: { dims, affine, qform_code: 1, sform_code: 1 } });
  const nii = createFloat32Nifti(new Float32Array(8), hdr, dims);
  // Corrupt qoffset so qform disagrees with sform
  const dv = new DataView(nii);
  dv.setFloat32(268, 999, true);

  const res = inspectAndHarmonizeNifti(nii, 'T1');
  assert.equal(res.harmonized, true);
  assert.equal(res.shearedWithQform, false);
  const dvOut = new DataView(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength);
  assert.equal(dvOut.getFloat32(268, true), 10);
  assert.equal(inspectAndHarmonizeNifti(res.bytes, 'T1').harmonized, false);

  // Sheared sform with no qform throws
  const sheared = new Uint8Array(nii);
  const dvShear = new DataView(sheared.buffer);
  dvShear.setInt16(252, 0, true);
  dvShear.setFloat32(284, 0.5, true);
  assert.equal(isOrthonormalAffine(parseNiftiHeader(sheared).affine), false);
  assert.throws(() => checkOrthonormalNifti(sheared), /not orthonormal/);
});

test('Node 4D reader, 3D gz writers, companion checks, and safe report paths enforce invariants', async (t) => {
  const dims = [2, 3, 2];
  const affine = makeAffine3d(2, 2, 2, 0, 0, 0);
  const raw = writeNiftiVolume({
    data: Float32Array.from({ length: 12 }, (_, i) => i + 1),
    dims,
    affine,
  });
  const vol = readNifti4d(gzipSync(Buffer.from(raw)), { strictMagic: true, strictBitpix: true });
  assert.deepEqual(vol.dims, dims);
  assert.equal(vol.frames, 1);
  assert.equal(vol.voxelVolumeMm3, 8);
  assert.equal(affineDeterminant3(vol.affine), 8);

  const f32Gz = writeNifti3dFloat32Gz(vol.data, dims, vol.headerTemplate, 'f32');
  const u8Gz = writeNifti3dUint8Gz(Uint8Array.from(vol.data), dims, vol.headerTemplate, 'u8');
  const lblGz = writeNifti3dLabelGz(Uint16Array.from({ length: 12 }, (_, i) => i * 50), dims, vol.headerTemplate, 'lbl');
  const roundF32 = readNifti4d(f32Gz);
  const roundU8 = readNifti4d(u8Gz);
  const roundLbl = readNifti4d(lblGz);
  assert.deepEqual(roundF32.data, vol.data);
  assert.deepEqual(Array.from(roundU8.data), Array.from(vol.data));
  assert.equal(roundLbl.data[11], 550);

  assert.doesNotThrow(() => assertAlignedCompanion(vol, roundU8, 'Mask'));
  assert.doesNotThrow(() => assertAlignedInPlaneCompanion(vol, roundU8, 'Slice'));
  const shifted = { ...roundU8, affine: makeAffine3d(2, 2, 2, 5, 0, 0) };
  assert.throws(() => assertAlignedCompanion(vol, shifted, 'Mask'), /misaligned/);
  assert.throws(() => assertAlignedInPlaneCompanion(vol, shifted, 'Slice'), /misaligned/);

  assert.deepEqual(Array.from(validateIntegerLabels([0, 1, 300])), [0, 1, 300]);
  assert.throws(() => validateIntegerLabels([0, 1.5]), /integer labels/);
  assert.equal(parseStrictDecimal(' -3.25e1 ', 'TR'), -32.5);
  assert.throws(() => parseStrictDecimal('12ms', 'TR'), /finite decimal/);

  const dir = await mkdtemp(join(tmpdir(), 'nifti-io-safe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inp = join(dir, 'scan.nii.gz');
  const link = join(dir, 'alias.json');
  await writeFile(inp, f32Gz);
  await symlink(join(dir, 'scan.json'), link);
  await assert.rejects(assertSafeReportPath(link, [inp], []), /cannot overwrite input or sidecar/);
  await assert.rejects(assertSafeReportPath(dir, [inp], []), /existing directory/);
  await assert.doesNotReject(assertSafeReportPath(join(dir, 'report.json'), [inp], [join(dir, 'out.nii.gz')]));
});
