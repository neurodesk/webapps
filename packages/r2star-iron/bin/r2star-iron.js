#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeR2Star, parseEchoTimesMs } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: r2star-iron MULTIECHO.nii[.gz] OUTPUT_DIR [--echo-times TE_LIST] [options]
       r2star-iron self-check

Multi-echo GRE R2*, T2*, and Liver Iron Concentration (LIC) relaxometry.

Options:
  --echo-times LIST       Comma/space-separated echo times in ms (or auto from <stem>.json EchoTimes)
  --model NAME            mono_exp (default), sqexp, offset, truncation, wls_loglin
  --lic-calibration NAME  none (default), hernando_2023_15t, hernando_2023_289t, hernando_2023_30t, wood_2005_15t, hankins_2009_15t, garbowski_2014_15t
  --mask FILE             Optional 3D ROI label mask NIfTI
  --mask-threshold PCT    Auto foreground threshold % (default 8)
  --r2-max N              Maximum R2* bound in s^-1 (default 2000)
  --min-r2 N              Minimum signal-space R^2 filter (default 0)
  --truncation-r2 N       Target R^2 for automated tail truncation (default 0.995)
  --min-echoes N          Minimum echoes retained for truncation (default 3)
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

function numOpt(raw, def, name) {
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} must be a finite number (got empty string).`);
  const v = Number(trimmed);
  if (!Number.isFinite(v)) throw new Error(`${name} must be finite (got "${raw}").`);
  return v;
}

async function readEchoTimesFromSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const raw = meta.EchoTimes ?? meta.EchoTime;
  if (Array.isArray(raw) && raw.length >= 3) {
    const nums = raw.map(Number);
    if (nums.every((v) => Number.isFinite(v) && v > 0)) {
      return Math.max(...nums) < 0.5 ? nums.map((v) => v * 1000) : nums;
    }
  }
  return null;
}

function runSelfCheck() {
  const tes = [2, 4, 6, 8, 10, 12];
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const trueR2Star = 120;
  const data = new Float32Array(n * tes.length);
  for (let e = 0; e < tes.length; e += 1) {
    const sig = 1000 * Math.exp(-trueR2Star * (tes[e] / 1000));
    data.fill(sig, e * n, (e + 1) * n);
  }
  const res = analyzeR2Star({
    data,
    dims,
    frames: tes.length,
    voxelVolumeMm3: 8,
    echoTimesMs: tes,
    model: 'mono_exp',
    licCalibration: 'hernando_2023_15t',
  });
  const gotR2 = res.maps.r2star[0];
  if (!(Math.abs(gotR2 - trueR2Star) < 0.5)) {
    throw new Error(`R2* self-check failed (got ${gotR2} s^-1, expected ${trueR2Star})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckR2StarS1: Number(gotR2.toFixed(4)),
    selfCheckLicMgPerG: Number(res.maps.lic[0].toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'echo-times': { type: 'string' },
      model: { type: 'string' },
      'lic-calibration': { type: 'string' },
      mask: { type: 'string' },
      'mask-threshold': { type: 'string' },
      'r2-max': { type: 'string' },
      'min-r2': { type: 'string' },
      'truncation-r2': { type: 'string' },
      'min-echoes': { type: 'string' },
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
      throw new Error('Give one 4D multi-echo GRE NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const maskThresholdPct = numOpt(values['mask-threshold'], 8, '--mask-threshold');
    const r2MaxS1 = numOpt(values['r2-max'], 2000, '--r2-max');
    const minR2 = numOpt(values['min-r2'], 0, '--min-r2');
    const truncationR2Target = numOpt(values['truncation-r2'], 0.995, '--truncation-r2');
    const minEchoes = numOpt(values['min-echoes'], 3, '--min-echoes');

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames < 3) {
      throw new Error(`Expected 4D multi-echo GRE NIfTI with >= 3 echoes, got ${vol.frames}.`);
    }

    let echoTimesMs;
    const rawEchoTimes = values['echo-times']?.trim() ?? '';
    if (rawEchoTimes && rawEchoTimes.toLowerCase() !== 'auto') {
      echoTimesMs = parseEchoTimesMs(rawEchoTimes);
    } else {
      echoTimesMs = await readEchoTimesFromSidecar(imgPath);
    }
    if (!echoTimesMs || echoTimesMs.length !== vol.frames) {
      throw new Error(
        `Provide --echo-times with ${vol.frames} echo times in ms (or a BIDS JSON sidecar with EchoTimes).`,
      );
    }

    let labels = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'ROI mask');
      labels = mVol.data;
    }

    const model = values.model ?? 'mono_exp';
    const licCalibration = values['lic-calibration'] ?? 'none';
    const res = analyzeR2Star({
      data: vol.data,
      dims: vol.dims,
      frames: vol.frames,
      voxelVolumeMm3: vol.voxelVolumeMm3,
      echoTimesMs,
      model,
      licCalibration,
      labels,
      maskThresholdPct,
      r2MaxS1,
      minR2,
      truncationR2Target,
      minEchoes,
    });

    const outAbs = resolve(outputDir);
    const plannedPaths = [
      join(outAbs, `${stem}_desc-r2star.nii.gz`),
      join(outAbs, `${stem}_desc-t2star.nii.gz`),
      join(outAbs, `${stem}_desc-s0.nii.gz`),
      join(outAbs, `${stem}_desc-fitR2.nii.gz`),
      join(outAbs, `${stem}_desc-noiseFloor.nii.gz`),
      join(outAbs, `${stem}_desc-echoesUsed.nii.gz`),
      join(outAbs, `${stem}_desc-lic.nii.gz`),
      join(outAbs, `${stem}_desc-usableMask.nii.gz`),
      join(outAbs, `${stem}_desc-validityMask.nii.gz`),
      join(outAbs, `${stem}_metrics.csv`),
    ];
    if (reportPath && plannedPaths.includes(reportPath)) {
      throw new Error(`--report path ${reportPath} collides with an output artifact path.`);
    }

    await mkdir(outAbs, { recursive: true });
    const artifacts = [];
    const writeF32 = async (role, suffix, arr, desc) => {
      if (!arr) return;
      const fpath = join(outAbs, `${stem}_${suffix}.nii.gz`);
      await writeFile(fpath, writeNifti3dFloat32Gz(arr, vol.dims, vol.headerTemplate, desc));
      artifacts.push({ role, path: fpath });
    };
    const writeU8 = async (role, suffix, arr, desc) => {
      if (!arr) return;
      const fpath = join(outAbs, `${stem}_${suffix}.nii.gz`);
      await writeFile(fpath, writeNifti3dUint8Gz(arr, vol.dims, vol.headerTemplate, desc));
      artifacts.push({ role, path: fpath });
    };

    await writeF32('r2star_s1', 'desc-r2star', res.maps.r2star, `R2* map (s^-1, ${model})`);
    await writeF32('t2star_ms', 'desc-t2star', res.maps.t2star, `T2* map (ms, ${model})`);
    await writeF32('s0', 'desc-s0', res.maps.s0, `Multi-echo S0 amplitude (${model})`);
    await writeF32('fit_r2', 'desc-fitR2', res.maps.fitR2, `Signal-space fit R^2 (${model})`);
    if (res.maps.noiseFloor) {
      await writeF32('noise_floor', 'desc-noiseFloor', res.maps.noiseFloor, `Noise floor / offset (${model})`);
    }
    if (res.maps.echoesUsed) {
      await writeU8('echoes_used', 'desc-echoesUsed', res.maps.echoesUsed, `Retained echoes count (${model})`);
    }
    if (res.maps.lic && licCalibration !== 'none') {
      await writeF32('lic_mg_g', 'desc-lic', res.maps.lic, `Liver Iron Concentration (mg/g, ${licCalibration})`);
    }
    await writeU8('usable_mask', 'desc-usableMask', res.maps.usableMask, 'Usable fit mask');
    await writeU8('validity_mask', 'desc-validityMask', res.maps.validityMask, 'Fit validity code mask');

    const csvHeader = 'region,voxels,r2star_median_s1,t2star_median_ms,fit_r2_median,lic_median_mg_g';
    const csvRows = [csvHeader];
    const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '');
    const pushRow = (name, s) => {
      csvRows.push(
        [name, s.validVoxels ?? 0, fmt(s.r2starS1?.median), fmt(s.t2starMs?.median), fmt(s.fitR2?.median), fmt(s.licMgG?.median)].join(','),
      );
    };
    pushRow('whole_mask', res.wholeSummary);
    for (const roi of res.roiSummaries ?? []) {
      pushRow(`ROI ${roi.label}`, roi);
    }
    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, `${csvRows.join('\n')}\n`, 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const report = {
      schemaVersion: 1,
      app: 'r2star-iron',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `Neurodesk R2* & Iron (${model})`,
        model,
        licCalibration,
        echoTimesMs: res.echoTimesMs,
        counts: res.counts,
        warnings: res.warnings,
      },
    };
    if (reportPath) {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(report));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
