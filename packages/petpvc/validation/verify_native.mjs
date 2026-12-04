#!/usr/bin/env node
// Pre-flight & reproducible parity gate comparing @neurodesk/petpvc against native
// UCL/PETPVC v1.2.12 inside vnmd/petpvc_1.2.12@sha256:e114030fa493d9fa14b10919bbc3f6fed9fe664510b7bf59439faa59fcf3131c
// (ITK 5.4.8, ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import {
  createGaussianConvolver,
  generateItkGaussianKernel,
  readPetNifti,
  runPetpvc,
} from '../src/index.js';

const ORACLE_IMAGE = 'vnmd/petpvc_1.2.12@sha256:e114030fa493d9fa14b10919bbc3f6fed9fe664510b7bf59439faa59fcf3131c';
const decompress = (bytes) => gunzipSync(bytes);
const writeVol = (opts) => new Uint8Array(writeNiftiVolume(opts));

function runDocker(workDir, cmdArgs) {
  return execFileSync(
    'docker',
    [
      'run', '--rm',
      '--user', `${process.getuid()}:${process.getgid()}`,
      '-e', 'ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1',
      '-v', `${workDir}:/work`,
      ORACLE_IMAGE,
      ...cmdArgs,
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
}

function makeAffine(spacing) {
  return [
    [spacing[0], 0, 0, 0],
    [0, spacing[1], 0, 0],
    [0, 0, spacing[2], 0],
    [0, 0, 0, 1],
  ];
}

/** Write a 4D Float32 NIfTI-1 file for native petpvc. */
function writeNifti4D(data, dims4, spacing) {
  const [nx, ny, nz, nt] = dims4;
  const total = nx * ny * nz * nt;
  assert.equal(data.length, total);
  const buf = new Uint8Array(352 + total * 4);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1.0, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(92, 1.0, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1.0, true);
  dv.setFloat32(116, 0.0, true);
  dv.setUint8(123, 2); // mm
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, spacing[0], true);
  dv.setFloat32(300, spacing[1], true);
  dv.setFloat32(320, spacing[2], true);
  buf.set([0x6e, 0x2b, 0x31, 0x00], 344);
  new Float32Array(buf.buffer, 352, total).set(data);
  return buf;
}

function compareArrays(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  let maxAbs = 0;
  let maxExp = 0;
  let sqErr = 0;
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i];
    const e = expected[i];
    assert.ok(Number.isFinite(a) && Number.isFinite(e), `${label}: non-finite at ${i} (${a} vs ${e})`);
    const diff = Math.abs(a - e);
    if (diff > maxAbs) maxAbs = diff;
    if (Math.abs(e) > maxExp) maxExp = Math.abs(e);
    sqErr += diff * diff;
  }
  const relMax = maxExp > 0 ? maxAbs / maxExp : maxAbs;
  const rmse = Math.sqrt(sqErr / actual.length);
  return { maxAbs, relMax, rmse, maxExp };
}

function parseNativeGtm(text) {
  return text
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => {
      const [reg, mean] = line.trim().split(/\s+/);
      return { region: Number(reg), mean: Number(mean) };
    });
}

const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'petpvc-parity-'));
try {
  // =========================================================================
  // Suite 1: Narrow anisotropic edge impulse (2 x 2 x 4 mm, FWHM 4 x 5 x 6 mm)
  // =========================================================================
  {
    const dims = [24, 24, 16];
    const spacing = [2.0, 2.0, 4.0];
    const fwhm = [4.0, 5.0, 6.0];
    const imp = new Float32Array(dims[0] * dims[1] * dims[2]);
    // Put impulses at boundary (0, 0, 0) AND interior (11, 12, 7)
    imp[0] = 100.0;
    imp[11 + 12 * dims[0] + 7 * dims[0] * dims[1]] = 200.0;
    writeFileSync(join(work, 's1_imp.nii'), writeVol({ data: imp, dims, affine: makeAffine(spacing) }));
    runDocker(work, ['pvc_simulate', '/work/s1_imp.nii', '/work/s1_native.nii', '-x', '4', '-y', '5', '-z', '6']);
    const nativeVol = await readPetNifti(readFileSync(join(work, 's1_native.nii')), { decompress });
    const conv = createGaussianConvolver(dims, spacing, fwhm);
    const jsOut = conv.blur(imp);
    const stats = compareArrays(jsOut, nativeVol.data, 'Suite1_aniso_impulse');
    assert.ok(stats.relMax < 1e-5, `Suite 1 relMax ${stats.relMax} >= 1e-5`);
    console.log(`PASS Suite 1 (anisotropic edge impulse): maxAbs=${stats.maxAbs.toExponential(2)} relMax=${stats.relMax.toExponential(2)}`);
  }

  // =========================================================================
  // Suite 2: Wide Gaussian kernel (FWHM=16 -> r=18, FWHM=30 -> r=32 / 65 taps)
  // =========================================================================
  {
    const dims = [81, 3, 3];
    const spacing = [1.0, 1.0, 1.0];
    const imp = new Float32Array(dims[0] * dims[1] * dims[2]);
    imp[40 + 1 * dims[0] + 1 * dims[0] * dims[1]] = 1.0;
    writeFileSync(join(work, 's2_imp.nii'), writeVol({ data: imp, dims, affine: makeAffine(spacing) }));

    // 2a: FWHM = 16 voxels (radius 18)
    runDocker(work, ['pvc_simulate', '/work/s2_imp.nii', '/work/s2_16.nii', '-x', '16', '-y', '0', '-z', '0']);
    const nat16 = await readPetNifti(readFileSync(join(work, 's2_16.nii')), { decompress });
    const js16 = createGaussianConvolver(dims, spacing, [16, 0, 0]).blur(imp);
    const st16 = compareArrays(js16, nat16.data, 'Suite2_fwhm16');
    assert.ok(st16.relMax < 1e-5, `Suite 2a relMax ${st16.relMax} >= 1e-5`);

    // 2b: FWHM = 30 voxels -> 65 nonzero taps (direct kernel check vs native)
    runDocker(work, ['pvc_simulate', '/work/s2_imp.nii', '/work/s2_30.nii', '-x', '30', '-y', '0', '-z', '0']);
    const nat30 = await readPetNifti(readFileSync(join(work, 's2_30.nii')), { decompress });
    const sigma30 = Math.fround(30.0 / (2 * Math.sqrt(2 * Math.log(2))));
    const var30 = Math.fround(sigma30 * sigma30);
    const k30 = generateItkGaussianKernel(var30);
    assert.equal(k30.length, 65, `expected 65 taps at FWHM=30, got ${k30.length}`);
    for (let dx = -32; dx <= 32; dx++) {
      const natVal = nat30.data[(40 + dx) + 1 * dims[0] + 1 * dims[0] * dims[1]];
      assert.ok(Math.abs(k30[dx + 32] - natVal) < 1e-6, `tap ${dx}: ${k30[dx + 32]} vs ${natVal}`);
    }
    console.log(`PASS Suite 2 (wide 16-vox & 65-tap 30-vox ITK kernel): fwhm16 relMax=${st16.relMax.toExponential(2)}, fwhm30 taps=${k30.length} exact`);
  }

  // =========================================================================
  // Suite 3: Edge-touching constant-PET GTM & RBV (D_i != sum(M_i))
  // =========================================================================
  {
    const dims = [16, 16, 16];
    const spacing = [2.0, 2.0, 2.0];
    const n = dims[0] * dims[1] * dims[2];
    const pet = new Float32Array(n).fill(2.0);
    const labels = new Int16Array(n);
    for (let z = 0; z < 16; z++) {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          // Region 1 touches x=0..2 edge; region 0 is rest
          labels[x + y * 16 + z * 256] = x < 3 && y < 6 && z < 6 ? 1 : 0;
        }
      }
    }
    const petBytes = writeVol({ data: pet, dims, affine: makeAffine(spacing) });
    const mask3dBytes = writeVol({ data: labels, dims, affine: makeAffine(spacing) });
    writeFileSync(join(work, 's3_pet.nii'), petBytes);
    writeFileSync(join(work, 's3_m3d.nii'), mask3dBytes);
    runDocker(work, ['pvc_make4d', '-i', '/work/s3_m3d.nii', '-o', '/work/s3_m4d.nii']);
    runDocker(work, ['petpvc', '-i', '/work/s3_pet.nii', '-m', '/work/s3_m4d.nii', '-o', '/work/s3_gtm.txt', '-p', 'GTM', '-x', '6', '-y', '6', '-z', '6']);
    runDocker(work, ['petpvc', '-i', '/work/s3_pet.nii', '-m', '/work/s3_m4d.nii', '-o', '/work/s3_rbv.nii', '-p', 'RBV', '-x', '6', '-y', '6', '-z', '6']);

    const natGtm = parseNativeGtm(readFileSync(join(work, 's3_gtm.txt'), 'utf8'));
    const jsGtm = await runPetpvc({ petBytes, maskBytes: mask3dBytes, method: 'GTM', fwhmMm: [6, 6, 6], decompress });
    for (let i = 0; i < natGtm.length; i++) {
      const rel = Math.abs(jsGtm.regionalRows[i].correctedMean - natGtm[i].mean) / Math.abs(natGtm[i].mean);
      assert.ok(rel < 1e-5, `Suite 3 GTM region ${i}: js=${jsGtm.regionalRows[i].correctedMean} nat=${natGtm[i].mean}`);
    }
    const natRbv = await readPetNifti(readFileSync(join(work, 's3_rbv.nii')), { decompress });
    const jsRbv = await runPetpvc({ petBytes, maskBytes: mask3dBytes, method: 'RBV', fwhmMm: [6, 6, 6], decompress });
    const jsRbvVol = await readPetNifti(jsRbv.correctedNiftiBytes, { decompress });
    const rbvSt = compareArrays(jsRbvVol.data, natRbv.data, 'Suite3_edge_RBV');
    assert.ok(rbvSt.relMax < 1e-5, `Suite 3 RBV relMax ${rbvSt.relMax}`);
    console.log(`PASS Suite 3 (edge-touching GTM & RBV): GTM=[${jsGtm.regionalRows.map((r) => r.correctedMean.toFixed(5)).join(', ')}], RBV relMax=${rbvSt.relMax.toExponential(2)}`);
  }

  // =========================================================================
  // Suite 4: Overlapping probabilistic 4D fuzzy mask + negative voxel (GTM, RBV, IY iter 1 & 2)
  // =========================================================================
  {
    const dims = [20, 20, 16];
    const spacing = [2.0, 2.0, 3.0];
    const n = dims[0] * dims[1] * dims[2];
    const R = 4;
    const m4d = new Float32Array(R * n);
    const truePet = new Float32Array(n);
    const trueAct = [1.0, 8.0, 4.0, 14.0];
    for (let z = 0; z < dims[2]; z++) {
      for (let y = 0; y < dims[1]; y++) {
        for (let x = 0; x < dims[0]; x++) {
          const idx = x + y * dims[0] + z * dims[0] * dims[1];
          // Smooth overlapping fuzzy tissue probabilities summing to 1 everywhere
          const r1 = Math.hypot((x - 10) / 5.0, (y - 10) / 5.0, (z - 8) / 4.0);
          let p3 = r1 < 0.55 ? 0.85 : r1 < 0.85 ? 0.35 : 0.0;
          let p2 = r1 >= 0.45 && r1 < 1.1 ? 0.45 : 0.0;
          let p1 = r1 >= 0.7 && r1 < 1.45 ? 0.55 : 0.0;
          const s = p1 + p2 + p3;
          if (s > 1.0) { p1 /= s; p2 /= s; p3 /= s; }
          const p0 = Math.max(0.0, 1.0 - (p1 + p2 + p3));
          m4d[0 * n + idx] = p0;
          m4d[1 * n + idx] = p1;
          m4d[2 * n + idx] = p2;
          m4d[3 * n + idx] = p3;
          truePet[idx] = p0 * trueAct[0] + p1 * trueAct[1] + p2 * trueAct[2] + p3 * trueAct[3];
        }
      }
    }
    const blurredPet = createGaussianConvolver(dims, spacing, [4.5, 4.5, 5.5]).blur(truePet);
    // Inject a negative noise voxel in background to exercise IY clamping
    blurredPet[0] = -0.25;

    const petBytes = writeVol({ data: blurredPet, dims, affine: makeAffine(spacing) });
    const mask4dBytes = writeNifti4D(m4d, [...dims, R], spacing);
    writeFileSync(join(work, 's4_pet.nii'), petBytes);
    writeFileSync(join(work, 's4_m4d.nii'), mask4dBytes);

    for (const [tag, extra, method, iters] of [
      ['gtm', ['-p', 'GTM'], 'GTM', 10],
      ['rbv', ['-p', 'RBV'], 'RBV', 10],
      ['iy1', ['-p', 'IY', '-n', '1'], 'IY', 1],
      ['iy2', ['-p', 'IY', '-n', '2'], 'IY', 2],
      ['iy10', ['-p', 'IY', '-n', '10'], 'IY', 10],
    ]) {
      const outName = method === 'GTM' ? `s4_${tag}.txt` : `s4_${tag}.nii`;
      runDocker(work, ['petpvc', '-i', '/work/s4_pet.nii', '-m', '/work/s4_m4d.nii', '-o', `/work/${outName}`, ...extra, '-x', '4.5', '-y', '4.5', '-z', '5.5']);
      const jsRes = await runPetpvc({ petBytes, maskBytes: mask4dBytes, method, fwhmMm: [4.5, 4.5, 5.5], iterations: iters, decompress });
      if (method === 'GTM') {
        const nat = parseNativeGtm(readFileSync(join(work, outName), 'utf8'));
        for (let i = 0; i < R; i++) {
          const rel = Math.abs(jsRes.regionalRows[i].correctedMean - nat[i].mean) / Math.abs(nat[i].mean);
          assert.ok(rel < 1e-4, `Suite 4 GTM r=${i}: js=${jsRes.regionalRows[i].correctedMean} nat=${nat[i].mean}`);
        }
        console.log(`PASS Suite 4 fuzzy GTM: exact (<1e-4), cond=${jsRes.conditionNumber.toFixed(2)}`);
      } else {
        const natVol = await readPetNifti(readFileSync(join(work, outName)), { decompress });
        const jsVol = await readPetNifti(jsRes.correctedNiftiBytes, { decompress });
        const st = compareArrays(jsVol.data, natVol.data, `Suite4_${tag}`);
        assert.ok(st.relMax < 1e-4, `Suite 4 ${tag} relMax ${st.relMax} >= 1e-4`);
        console.log(`PASS Suite 4 fuzzy ${tag}: maxAbs=${st.maxAbs.toExponential(2)} relMax=${st.relMax.toExponential(2)}`);
      }
    }
  }

  // =========================================================================
  // Suite 5: Known-truth 3D discrete phantom (pvc_make4d + pvc_diy + GTM/RBV/IY/RL)
  // =========================================================================
  {
    const dims = [32, 32, 24];
    const spacing = [2.0, 2.0, 2.5];
    const n = dims[0] * dims[1] * dims[2];
    const labels = new Int16Array(n);
    const truePet = new Float32Array(n);
    // Label 0 (bg=1.0), Label 1 (WM=3.0), Label 2 (GM=10.0), Label 3 (hot striatum=18.0)
    const truth = new Map([[0, 1.0], [1, 3.0], [2, 10.0], [3, 18.0]]);
    for (let z = 0; z < dims[2]; z++) {
      for (let y = 0; y < dims[1]; y++) {
        for (let x = 0; x < dims[0]; x++) {
          const idx = x + y * dims[0] + z * dims[0] * dims[1];
          const r = Math.hypot((x - 16) / 10, (y - 16) / 10, (z - 12) / 8);
          const hot = Math.hypot((x - 13) / 3.2, (y - 16) / 3.2, (z - 12) / 2.8);
          let lbl = 0;
          if (hot < 1.0) lbl = 3;
          else if (r < 0.72) lbl = 1;
          else if (r < 1.0) lbl = 2;
          labels[idx] = lbl;
          truePet[idx] = truth.get(lbl);
        }
      }
    }
    const petBlur = createGaussianConvolver(dims, spacing, [5.0, 5.0, 5.0]).blur(truePet);
    const petBytes = writeVol({ data: petBlur, dims, affine: makeAffine(spacing) });
    const mask3dBytes = writeVol({ data: labels, dims, affine: makeAffine(spacing) });
    writeFileSync(join(work, 's5_pet.nii'), petBytes);
    writeFileSync(join(work, 's5_m3d.nii'), mask3dBytes);
    runDocker(work, ['pvc_make4d', '-i', '/work/s5_m3d.nii', '-o', '/work/s5_m4d.nii']);

    // Compare GTM, RBV, IY (vs both petpvc IY and pvc_diy!), and RL
    runDocker(work, ['petpvc', '-i', '/work/s5_pet.nii', '-m', '/work/s5_m4d.nii', '-o', '/work/s5_gtm.txt', '-p', 'GTM', '-x', '5', '-y', '5', '-z', '5']);
    runDocker(work, ['petpvc', '-i', '/work/s5_pet.nii', '-m', '/work/s5_m4d.nii', '-o', '/work/s5_rbv.nii', '-p', 'RBV', '-x', '5', '-y', '5', '-z', '5']);
    runDocker(work, ['petpvc', '-i', '/work/s5_pet.nii', '-m', '/work/s5_m4d.nii', '-o', '/work/s5_iy.nii', '-p', 'IY', '-n', '10', '-x', '5', '-y', '5', '-z', '5']);
    runDocker(work, ['pvc_diy', '/work/s5_pet.nii', '/work/s5_m3d.nii', '/work/s5_diy.nii', '-n', '10', '-x', '5', '-y', '5', '-z', '5']);
    runDocker(work, ['petpvc', '-i', '/work/s5_pet.nii', '-o', '/work/s5_rl.nii', '-p', 'RL', '-k', '10', '-x', '5', '-y', '5', '-z', '5']);

    const jsGtm = await runPetpvc({ petBytes, maskBytes: mask3dBytes, method: 'GTM', fwhmMm: [5, 5, 5], decompress });
    const natGtm = parseNativeGtm(readFileSync(join(work, 's5_gtm.txt'), 'utf8'));
    for (let i = 0; i < 4; i++) {
      const trueVal = truth.get(i);
      const jsVal = jsGtm.regionalRows[i].correctedMean;
      assert.ok(Math.abs(jsVal - natGtm[i].mean) / trueVal < 1e-5, `Suite 5 GTM vs native label ${i}`);
      assert.ok(Math.abs(jsVal - trueVal) / trueVal < 1e-4, `Suite 5 GTM recovery vs truth label ${i}: ${jsVal} vs ${trueVal}`);
    }

    for (const [method, natFile] of [
      ['RBV', 's5_rbv.nii'],
      ['IY', 's5_iy.nii'],
      ['RL', 's5_rl.nii'],
    ]) {
      const jsRes = await runPetpvc({
        petBytes,
        maskBytes: method === 'RL' ? null : mask3dBytes,
        method,
        fwhmMm: [5, 5, 5],
        iterations: 10,
        decompress,
      });
      const natVol = await readPetNifti(readFileSync(join(work, natFile)), { decompress });
      const jsVol = await readPetNifti(jsRes.correctedNiftiBytes, { decompress });
      const st = compareArrays(jsVol.data, natVol.data, `Suite5_${method}`);
      assert.ok(st.relMax < 1e-4, `Suite 5 ${method} relMax ${st.relMax} >= 1e-4`);
      if (method === 'IY') {
        const diyVol = await readPetNifti(readFileSync(join(work, 's5_diy.nii')), { decompress });
        const diySt = compareArrays(jsVol.data, diyVol.data, 'Suite5_DIY');
        assert.ok(diySt.relMax < 1e-4, `Suite 5 DIY relMax ${diySt.relMax} >= 1e-4`);
        console.log(`PASS Suite 5 discrete IY: vs petpvc relMax=${st.relMax.toExponential(2)}, vs pvc_diy relMax=${diySt.relMax.toExponential(2)}`);
      } else {
        console.log(`PASS Suite 5 discrete ${method}: maxAbs=${st.maxAbs.toExponential(2)} relMax=${st.relMax.toExponential(2)}`);
      }
    }
    console.log(`PASS Suite 5 GTM analytical recovery: truth=[1,3,10,18] recovered=[${jsGtm.regionalRows.map((r) => r.correctedMean.toFixed(4)).join(', ')}]`);
  }

  // =========================================================================
  // Suite 6: CC0 human brain HRRT [11C]SB207145 PET example (78 x 94 x 85, 2.0 mm, FWHM 2.5 mm)
  // =========================================================================
  {
    const examples = JSON.parse(readFileSync(new URL('../../../apps/petpvc/examples.json', import.meta.url), 'utf8'));
    const hrrt = examples.find((e) => e.id === 'hrrt-brain-pet');
    assert.ok(hrrt, 'apps/petpvc/examples.json must define hrrt-brain-pet');
    const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

    async function loadPinnedAsset(spec) {
      const localPath = join(process.env.TMPDIR || tmpdir(), 'petpvc-example', 'prepared', spec.name);
      let bytes;
      if (existsSync(localPath)) {
        bytes = readFileSync(localPath);
      } else {
        const resp = await fetch(spec.url);
        if (!resp.ok) throw new Error(`Failed to fetch ${spec.url}: HTTP ${resp.status}`);
        bytes = new Uint8Array(await resp.arrayBuffer());
      }
      assert.equal(bytes.byteLength, spec.bytes, `Byte size mismatch for ${spec.name}`);
      assert.equal(sha256(bytes), spec.sha256, `SHA-256 mismatch for ${spec.name}`);
      return bytes;
    }

    const petSpec = hrrt.files.find((f) => f.role === 'image');
    const maskSpec = hrrt.files.find((f) => f.role === 'mask');
    const petBytes = await loadPinnedAsset(petSpec);
    const maskBytes = await loadPinnedAsset(maskSpec);

    writeFileSync(join(work, 's6_pet.nii.gz'), petBytes);
    writeFileSync(join(work, 's6_parc.nii.gz'), maskBytes);
    runDocker(work, ['pvc_make4d', '-i', '/work/s6_parc.nii.gz', '-o', '/work/s6_parc4d.nii.gz']);
    runDocker(work, ['petpvc', '-i', '/work/s6_pet.nii.gz', '-m', '/work/s6_parc4d.nii.gz', '-o', '/work/s6_gtm.txt', '-p', 'GTM', '-x', '2.5', '-y', '2.5', '-z', '2.5']);
    runDocker(work, ['petpvc', '-i', '/work/s6_pet.nii.gz', '-m', '/work/s6_parc4d.nii.gz', '-o', '/work/s6_rbv.nii.gz', '-p', 'RBV', '-x', '2.5', '-y', '2.5', '-z', '2.5']);
    runDocker(work, ['petpvc', '-i', '/work/s6_pet.nii.gz', '-m', '/work/s6_parc4d.nii.gz', '-o', '/work/s6_iy.nii.gz', '-p', 'IY', '-n', '10', '-x', '2.5', '-y', '2.5', '-z', '2.5']);
    runDocker(work, ['petpvc', '-i', '/work/s6_pet.nii.gz', '-o', '/work/s6_rl.nii.gz', '-p', 'RL', '-k', '10', '-x', '2.5', '-y', '2.5', '-z', '2.5']);

    const t0 = performance.now();
    const jsGtm = await runPetpvc({ petBytes, maskBytes, method: 'GTM', fwhmMm: [2.5, 2.5, 2.5], decompress });
    const gtmMs = performance.now() - t0;
    const natGtm = parseNativeGtm(readFileSync(join(work, 's6_gtm.txt'), 'utf8'));
    assert.equal(jsGtm.regionalRows.length, natGtm.length, 'Suite 6 GTM region count');
    let maxGtmRel = 0;
    for (let i = 0; i < natGtm.length; i++) {
      const jsVal = jsGtm.regionalRows[i].correctedMean;
      const natVal = natGtm[i].mean;
      const rel = Math.abs(jsVal - natVal) / Math.max(Math.abs(natVal), 1e-6);
      if (rel > maxGtmRel) maxGtmRel = rel;
      assert.ok(rel < 1e-4, `Suite 6 GTM region ${i}: js=${jsVal} nat=${natVal} rel=${rel}`);
    }
    console.log(`PASS Suite 6 HRRT GTM (${gtmMs.toFixed(0)} ms): maxRel=${maxGtmRel.toExponential(2)} cond=${jsGtm.conditionNumber.toFixed(2)}`);

    for (const [method, natFile] of [
      ['RBV', 's6_rbv.nii.gz'],
      ['IY', 's6_iy.nii.gz'],
      ['RL', 's6_rl.nii.gz'],
    ]) {
      const start = performance.now();
      const jsRes = await runPetpvc({
        petBytes,
        maskBytes: method === 'RL' ? null : maskBytes,
        method,
        fwhmMm: [2.5, 2.5, 2.5],
        iterations: 10,
        decompress,
      });
      const elapsed = performance.now() - start;
      const natVol = await readPetNifti(readFileSync(join(work, natFile)), { decompress });
      const jsVol = await readPetNifti(jsRes.correctedNiftiBytes, { decompress });
      const st = compareArrays(jsVol.data, natVol.data, `Suite6_${method}`);
      assert.ok(st.relMax < 1e-4, `Suite 6 ${method} relMax ${st.relMax} >= 1e-4`);
      console.log(`PASS Suite 6 HRRT ${method} (${elapsed.toFixed(0)} ms): maxAbs=${st.maxAbs.toExponential(2)} relMax=${st.relMax.toExponential(2)} sha256=${sha256(jsRes.correctedNiftiBytes).slice(0, 12)}`);
    }
  }

  console.log('\nALL 6 NATIVE PARITY SUITES PASSED AGAINST vnmd/petpvc_1.2.12 (ITK 5.4.8)!');
} finally {
  rmSync(work, { recursive: true, force: true });
}
