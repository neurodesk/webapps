#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeIvimDki, parseBvals, parseBvecs } from '../src/index.js';
import { readNifti4d, writeNifti3dFloat32Gz } from '../src/nifti-node.js';

const HELP = `Usage: ivim-dki DWI.nii[.gz] OUTPUT_DIR [options]
       ivim-dki self-check

Voxelwise Diffusion Kurtosis Imaging (DKI) and IVIM perfusion-diffusion fitting.

Options:
  --mode MODE             dki (default) or ivim
  --bval FILE             b-values file (default: <stem>.bval beside DWI)
  --bvec FILE             b-vectors file (default: <stem>.bvec beside DWI; required for dki)
  --mask FILE             Optional 3D ROI/brain mask NIfTI
  --dki-estimator NAME    wls (default) or ols
  --ivim-estimator NAME   segmented-nlls (default) or segmented
  --b-split N             IVIM b-value split in s/mm^2 (default 200)
  --report FILE           Write structured JSON artifact report
  -h, --help              Show this help`;

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function runSelfCheck() {
  // Analytic IVIM check: S(b) = 1000 * (0.20 * exp(-bt * 20) + 0.80 * exp(-bt * 1.0))
  const bvals = [0, 10, 20, 40, 80, 150, 300, 500, 800, 1000];
  const frames = bvals.length;
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const data = new Float32Array(n * frames);
  for (let f = 0; f < frames; f++) {
    const bt = bvals[f] / 1000;
    const sig = 1000 * (0.2 * Math.exp(-bt * 20) + 0.8 * Math.exp(-bt * 1.0));
    data.fill(sig, f * n, (f + 1) * n);
  }
  const res = analyzeIvimDki({
    mode: 'ivim',
    data,
    dims,
    frames,
    voxelVolumeMm3: 8,
    bvals,
    ivimEstimator: 'segmented-nlls',
    bSplit: 200,
  });
  const dMed = res.maps.ivimD[0];
  const fMed = res.maps.ivimF[0];
  if (!(Math.abs(dMed - 1.0) < 0.05) || !(Math.abs(fMed - 20.0) < 1.0)) {
    throw new Error(`IVIM self-check accuracy failed (D=${dMed}, f=${fMed}%)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckIvimD: Number(dMed.toFixed(4)),
    selfCheckIvimFPct: Number(fMed.toFixed(2)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      mode: { type: 'string' },
      bval: { type: 'string' },
      bvec: { type: 'string' },
      mask: { type: 'string' },
      'dki-estimator': { type: 'string' },
      'ivim-estimator': { type: 'string' },
      'b-split': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
  } else if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    console.log(JSON.stringify(runSelfCheck()));
  } else {
    if (positionals.length !== 2) {
      throw new Error('Give one 4D DWI NIfTI and an output directory. Use --help for options.');
    }
    const [dwiPath, outputDir] = positionals;
    const mode = (values.mode ?? 'dki').toLowerCase();
    const stem = stripNiftiExt(basename(dwiPath));
    const dir = dirname(resolve(dwiPath));

    let bvalPath = values.bval;
    if (!bvalPath) {
      const cand = join(dir, `${stem}.bval`);
      if (await exists(cand)) bvalPath = cand;
    }
    if (!bvalPath) {
      throw new Error(`No .bval sidecar found beside ${dwiPath}. Pass --bval FILE.`);
    }

    let bvecPath = values.bvec;
    if (!bvecPath) {
      const cand = join(dir, `${stem}.bvec`);
      if (await exists(cand)) bvecPath = cand;
    }

    const dwi = readNifti4d(await readFile(dwiPath));
    if (dwi.frames < 2) {
      throw new Error(`Expected 4D DWI NIfTI with >= 2 volumes, got ${dwi.frames}.`);
    }
    const bvals = parseBvals(await readFile(bvalPath, 'utf8'));
    const bvecs = bvecPath ? parseBvecs(await readFile(bvecPath, 'utf8'), bvals) : null;

    let labels = null;
    if (values.mask) {
      const maskVol = readNifti4d(await readFile(values.mask));
      if (maskVol.dims.some((d, i) => d !== dwi.dims[i])) {
        throw new Error(`Mask grid ${maskVol.dims.join('x')} does not match DWI ${dwi.dims.join('x')}.`);
      }
      labels = maskVol.data;
    }

    const bSplit = values['b-split'] !== undefined ? Number(values['b-split']) : 200;
    if (!Number.isFinite(bSplit) || bSplit <= 0) throw new Error('--b-split must be a positive number.');

    const res = analyzeIvimDki({
      mode,
      data: dwi.data,
      dims: dwi.dims,
      frames: dwi.frames,
      voxelVolumeMm3: dwi.voxelVolumeMm3,
      bvals,
      bvecs,
      labels,
      dkiEstimator: values['dki-estimator'] ?? 'wls',
      ivimEstimator: values['ivim-estimator'] ?? 'segmented-nlls',
      bSplit,
    });

    const outAbs = resolve(outputDir);
    await mkdir(outAbs, { recursive: true });
    const artifacts = [];
    const writeMap = async (role, suffix, arr, desc) => {
      if (!arr) return;
      const fname = `${stem}_${suffix}.nii.gz`;
      const fpath = join(outAbs, fname);
      await writeFile(fpath, writeNifti3dFloat32Gz(arr, dwi.dims, dwi.headerTemplate, desc));
      artifacts.push({ role, path: fpath });
    };

    await writeMap('s0', 'desc-s0', res.maps.s0, `IVIM-DKI (${mode}) S0`);
    if (mode === 'dki') {
      await writeMap('md', 'desc-md', res.maps.md, 'DKI Mean Diffusivity (10^-3 mm^2/s)');
      await writeMap('ad', 'desc-ad', res.maps.ad, 'DKI Axial Diffusivity (10^-3 mm^2/s)');
      await writeMap('rd', 'desc-rd', res.maps.rd, 'DKI Radial Diffusivity (10^-3 mm^2/s)');
      await writeMap('fa', 'desc-fa', res.maps.fa, 'DKI Fractional Anisotropy');
      await writeMap('mk', 'desc-mk', res.maps.mk, 'DKI Mean Kurtosis');
    } else {
      await writeMap('ivim_d', 'desc-ivimD', res.maps.ivimD, 'IVIM True Diffusion D (10^-3 mm^2/s)');
      await writeMap('ivim_f', 'desc-ivimF', res.maps.ivimF, 'IVIM Perfusion Fraction f (%)');
      await writeMap('ivim_dstar', 'desc-ivimDstar', res.maps.ivimDStar, 'IVIM Pseudo-Diffusion D* (10^-3 mm^2/s)');
    }

    const report = {
      schemaVersion: 1,
      app: 'ivim-dki',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `Neurodesk IVIM-DKI (${mode})`,
        mode,
        estimator: res.estimator,
        acquisition: res.acquisition,
        diagnostics: res.diagnostics,
      },
    };
    if (values.report) {
      await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(report));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
