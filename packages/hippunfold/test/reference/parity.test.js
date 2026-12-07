import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createLayniiRunner } from '@neurodesk/laynii';
import { loadNodeAnts2D } from '../../src/node.js';
import { indexManifestAssets } from '../../src/assets.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const MANIFEST_PATH = join(REPO_ROOT, 'models/hippunfold.manifest.json');
const REF_DIR = process.env.HIPPUNFOLD_UPSTREAM_REF_DIR || '';
const ASSET_STAGE_DIR = process.env.HIPPUNFOLD_ASSET_STAGE_DIR || '';
const CLI_PATH = join(REPO_ROOT, 'exes/hippunfold/target/release/hippunfold-cli');

function parseNiftiFloat32(bytes) {
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nx = dv.getInt16(42, true);
  const ny = dv.getInt16(44, true);
  const nz = dv.getInt16(46, true);
  const dt = dv.getInt16(70, true);
  const offset = Math.max(348, Math.round(dv.getFloat32(108, true)));
  let slope = dv.getFloat32(112, true);
  const inter = dv.getFloat32(116, true);
  if (!Number.isFinite(slope) || slope === 0) slope = 1;
  const n = nx * ny * nz;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v;
    if (dt === 2) v = raw[offset + i];
    else if (dt === 4) v = dv.getInt16(offset + i * 2, true);
    else if (dt === 8) v = dv.getInt32(offset + i * 4, true);
    else if (dt === 16) v = dv.getFloat32(offset + i * 4, true);
    else if (dt === 64) v = dv.getFloat64(offset + i * 8, true);
    else throw new Error(`Unsupported NIfTI datatype ${dt}`);
    out[i] = v * slope + inter;
  }
  return { dims: [nx, ny, nz], data: out };
}

function binaryDice(a, b, predFn) {
  let inter = 0;
  let ca = 0;
  let cb = 0;
  for (let i = 0; i < a.length; i++) {
    const pa = predFn(a[i]);
    const pb = predFn(b[i]);
    if (pa) ca++;
    if (pb) cb++;
    if (pa && pb) inter++;
  }
  return ca + cb === 0 ? 1 : (2 * inter) / (ca + cb);
}

test('hippunfold manifest pins all 15 ONNX folds (T1w, T2w, SynthSeg) and atlas/template assets with immutable SHAs', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const byKey = indexManifestAssets(manifest);
  for (const model of ['t1w', 't2w', 'synthseg']) {
    for (let fold = 0; fold < 5; fold++) {
      const entry = byKey[`model:${model}:fold${fold}`];
      assert.ok(entry, `Missing manifest entry for model:${model}:fold${fold}`);
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.ok(entry.bytes > 50_000_000, `Unexpectedly small ONNX fold ${entry.filename}`);
      assert.match(entry.url, /\/resolve\/[0-9a-f]{40}\//, 'URL must pin an immutable Hugging Face commit');
    }
  }
  for (const hemi of ['L', 'R']) {
    assert.ok(byKey[`template:CITI168:corobl_ref_${hemi}`]);
    assert.ok(byKey[`template:upenn:hipp_${hemi}`]);
    assert.ok(byKey[`template:upenn:dentate_${hemi}`]);
    for (const den of ['512', '2k', '8k', '18k']) {
      assert.ok(byKey[`atlas:multihist7sgi:unfold_${den}_hipp_${hemi}`]);
      assert.ok(byKey[`atlas:multihist7sgi:subfields_${den}_hipp_${hemi}`]);
    }
  }
});

test(
  'teacher-forced stages 5-9 match upstream HippUnfold v2.4.1 reference outputs within parity gates',
  { skip: !REF_DIR || !ASSET_STAGE_DIR || !existsSync(CLI_PATH) },
  async () => {
    const workDir = join(tmpdir(), `hippunfold-ref-parity-${Date.now()}`);
    mkdirSync(workDir, { recursive: true });

    const lnWasm = readFileSync(join(REPO_ROOT, 'packages/laynii/wasm/laynii.wasm'));
    const { default: createLnMod } = await import(join(REPO_ROOT, 'packages/laynii/wasm/laynii.mjs'));
    const laynii = await createLayniiRunner({ createModule: createLnMod, wasmBinary: lnWasm, onLog: () => {} });
    const ants2d = await loadNodeAnts2D({ onLog: () => {} });

    const hemis = ['L', 'R'].filter((h) =>
      existsSync(join(REF_DIR, `anat/sub-1425_hemi-${h}_space-corobl_desc-pred_dseg.nii.gz`)),
    );
    assert.ok(hemis.length > 0, `No reference hemisphere predictions found in ${REF_DIR}`);
    const warpFile = readdirSync(join(REF_DIR, 'warps')).find((f) =>
      /_to-corobl_type-ras_xfm\.txt$/.test(f),
    );
    assert.ok(warpFile, `No *_to-corobl_type-ras_xfm.txt found in ${REF_DIR}/warps`);

    for (const hemi of hemis) {
      const hDir = join(workDir, hemi);
      const surfDir = join(hDir, 'surf');
      const outDir = join(hDir, 'den8k');
      mkdirSync(surfDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const pred = join(REF_DIR, `anat/sub-1425_hemi-${hemi}_space-corobl_desc-pred_dseg.nii.gz`);
      const upPost = join(REF_DIR, `anat/sub-1425_hemi-${hemi}_space-corobl_label-hipp_desc-postproc_dseg.nii.gz`);
      const upIo = join(REF_DIR, `coords/sub-1425_dir-IO_hemi-${hemi}_space-corobl_label-hipp_desc-equidist_coords.nii.gz`);
      const upSf = join(REF_DIR, `anat/sub-1425_hemi-${hemi}_space-corobl_label-hipp_desc-subfields_atlas-multihist7sgi_dseg.nii.gz`);
      const xfmRas = join(REF_DIR, 'warps', warpFile);

      // Stage 5: shape injection
      const siHipp = join(hDir, 'hipp_inject.nii.gz');
      const siDg = join(hDir, 'dg_inject.nii.gz');
      execFileSync(CLI_PATH, [
        'shape-inject',
        pred,
        join(ASSET_STAGE_DIR, `templates/upenn/tpl-upenn_hemi-${hemi}_desc-hipptissue_dseg.nii.gz`),
        join(ASSET_STAGE_DIR, `templates/upenn/tpl-upenn_hemi-${hemi}_desc-dentatetissue_dseg.nii.gz`),
        siHipp,
        siDg,
        join(hDir, 'si.json'),
      ]);
      const ourInj = parseNiftiFloat32(readFileSync(siHipp));
      const refInj = parseNiftiFloat32(readFileSync(upPost));
      const fgDice = binaryDice(ourInj.data, refInj.data, (v) => Math.round(v) > 0);
      assert.ok(fgDice >= 0.98, `${hemi}: shape-inject foreground Dice ${fgDice.toFixed(4)} < 0.98`);

      // Stage 6: LayNii rim + equidistant IO coordinates
      const rimPath = join(hDir, 'rim.nii.gz');
      execFileSync(CLI_PATH, ['prep-laynii', upPost, 'hipp', rimPath]);
      const lnRes = await laynii.runLayersAndProfile({ rim: readFileSync(rimPath) });
      const ourIo = parseNiftiFloat32(lnRes.metricEquidist);
      const refIo = parseNiftiFloat32(readFileSync(upIo));
      let ioAbsSum = 0;
      let ioCount = 0;
      for (let i = 0; i < refInj.data.length; i++) {
        if (Math.round(refInj.data[i]) === 1 && Number.isFinite(refIo.data[i])) {
          ioAbsSum += Math.abs(ourIo.data[i] - refIo.data[i]);
          ioCount++;
        }
      }
      assert.ok(ioAbsSum / ioCount < 1e-4, `${hemi}: LayNii IO MAE ${(ioAbsSum / ioCount).toFixed(6)} >= 1e-4`);

      // Stages 7-9: native surfaces -> 2D SyN -> den-8k resampling + volumetric subfields
      execFileSync(CLI_PATH, ['native-surfaces', upPost, upIo, hemi, 'hipp', surfDir]);
      const reg2d = await ants2d.runUnfoldReg2D({
        fixedImages: [
          readFileSync(join(surfDir, 'unfold2d_curvature.nii.gz')),
          readFileSync(join(surfDir, 'unfold2d_thickness.nii.gz')),
          readFileSync(join(surfDir, 'unfold2d_gyrification.nii.gz')),
        ],
        movingImages: [
          readFileSync(join(ASSET_STAGE_DIR, `atlases/multihist7sgi/tpl-multihist7sgi_hemi-${hemi}_space-unfold2d_label-hipp_curvature.nii.gz`)),
          readFileSync(join(ASSET_STAGE_DIR, `atlases/multihist7sgi/tpl-multihist7sgi_hemi-${hemi}_space-unfold2d_label-hipp_thickness.nii.gz`)),
          readFileSync(join(ASSET_STAGE_DIR, `atlases/multihist7sgi/tpl-multihist7sgi_hemi-${hemi}_space-unfold2d_label-hipp_gyrification.nii.gz`)),
        ],
      });
      const warpPath = join(surfDir, 'warp2d.nii.gz');
      writeFileSync(warpPath, reg2d.warp);

      execFileSync(CLI_PATH, [
        'resample-subfields',
        surfDir,
        join(ASSET_STAGE_DIR, `atlases/multihist7sgi/tpl-multihist7sgi_hemi-${hemi}_space-unfold_den-8k_label-hipp_midthickness.surf.gii`),
        join(ASSET_STAGE_DIR, `atlases/multihist7sgi/tpl-multihist7sgi_hemi-${hemi}_den-8k_label-hipp_dseg.label.gii`),
        upPost,
        hemi,
        outDir,
        warpPath,
        xfmRas,
      ]);

      const ourSf = parseNiftiFloat32(readFileSync(join(outDir, 'subfields_corobl.nii.gz')));
      const refSf = parseNiftiFloat32(readFileSync(upSf));
      for (const lbl of [1, 2, 5, 6, 7]) {
        const d = binaryDice(ourSf.data, refSf.data, (v) => Math.round(v) === lbl);
        assert.ok(d >= 0.95, `${hemi}: subfield label ${lbl} Dice ${d.toFixed(4)} < 0.95`);
      }

      // Verify GIFTI AnatomicalStructurePrimary matches upstream HippocampusLeft/Right
      const midXml = readFileSync(join(outDir, 'midthickness.surf.gii'), 'utf8');
      const expectedStruct = hemi === 'L' ? 'HippocampusLeft' : 'HippocampusRight';
      assert.ok(
        midXml.includes(`<![CDATA[${expectedStruct}]]>`),
        `${hemi}: expected AnatomicalStructurePrimary ${expectedStruct} in midthickness.surf.gii`,
      );

      // Verify space-crop subfield volume computation matches upstream volumes.tsv to < 0.01 mm³
      const cropSfFile = readdirSync(join(REF_DIR, 'anat')).find((f) =>
        new RegExp(`hemi-${hemi}_space-crop.*desc-subfields_atlas-multihist7sgi_dseg\\.nii\\.gz$`).test(f),
      );
      const volsTsvFile = readdirSync(join(REF_DIR, 'anat')).find((f) =>
        /_desc-subfields_atlas-multihist7sgi_volumes\.tsv$/.test(f),
      );
      assert.ok(cropSfFile, `${hemi}: missing upstream space-crop subfields dseg in ${REF_DIR}/anat`);
      assert.ok(volsTsvFile, `${hemi}: missing upstream volumes.tsv in ${REF_DIR}/anat`);
      const volJson = execFileSync(CLI_PATH, ['volumes', join(REF_DIR, 'anat', cropSfFile)], {
        encoding: 'utf8',
      });
      const ourVols = new Map(JSON.parse(volJson).map((r) => [r.name, r.volume_mm3]));
      const tsvLines = readFileSync(join(REF_DIR, 'anat', volsTsvFile), 'utf8').trim().split('\n');
      const cols = tsvLines[0].split('\t');
      const hemiRow = tsvLines.slice(1).map((l) => l.split('\t')).find((r) => r[1] === hemi);
      assert.ok(hemiRow, `${hemi}: missing row in upstream volumes.tsv`);
      for (let ci = 2; ci < cols.length; ci++) {
        const name = cols[ci];
        const expectedMm3 = Number(hemiRow[ci]);
        const gotMm3 = ourVols.get(name) ?? 0;
        assert.ok(
          Math.abs(gotMm3 - expectedMm3) < 0.01,
          `${hemi} ${name}: volume mismatch got=${gotMm3} expected=${expectedMm3}`,
        );
      }
    }
  },
);
