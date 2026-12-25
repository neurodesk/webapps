#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeCestVolume } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: cest-mri CEST_4D.nii[.gz] OUTPUT_DIR [options]
       cest-mri self-check

B0-corrected CEST-MRI Z-spectrum, MTRasym/MTRrex, and multi-pool Lorentzian mapping.

Options:
  --b0map FILE               Optional 3D external B0 shift map in ppm (NIfTI)
  --mask FILE                Optional 3D integer ROI mask (NIfTI)
  --analysis-mode MODE       asymmetry (default) or lorentzian
  --offsets-ppm LIST         Comma/space-separated saturation offsets in ppm (or auto from sidecar)
  --b0-method MODE           auto (external if --b0map else smoothing_spline), smoothing_spline,
                             lorentzian_water, external, or none
  --target-offset-ppm N      Positive target offset in ppm for MTRasym/MTRrex (default 3.5)
  --lorentzian-model MODE    4pool (default) or 3pool
  --m0-offset-min-ppm N      Minimum |offset| ppm for M0 reference frames (default 200)
  --smoothing-param N        Reinsch cubic smoothing spline p in (0, 1] (default 0.95)
  --b0-search-range-ppm N    Max |Delta B0| search range in ppm (default 1.0)
  --mask-threshold-pct N     Auto M0 foreground threshold % (default 20)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set(['--offsets-ppm']);

function normalizeNegativeValueFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (NEGATIVE_VALUE_FLAGS.has(tok) && i + 1 < argv.length && /^-(\d|\.)/.test(argv[i + 1])) {
      out.push(`${tok}=${argv[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(tok);
  }
  return out;
}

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

function optPath(raw, name) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} path must not be empty.`);
  return resolve(trimmed);
}

async function readSidecarOffsets(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const raw = meta.OffsetsPpm ?? meta.SaturationOffsetsPpm ?? meta.CESTFrequencyOffsets ?? meta.offsetsPpm;
  if (Array.isArray(raw) && raw.length > 0) {
    for (let i = 0; i < raw.length; i += 1) {
      if (typeof raw[i] !== 'number' || !Number.isFinite(raw[i])) {
        throw new Error(`Invalid BIDS JSON sidecar ${cand}: OffsetsPpm[${i}] must be a finite number (got ${JSON.stringify(raw[i])}).`);
      }
    }
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function makeSyntheticZ(offsets, b0Ppm, amideAmp) {
  const out = new Float32Array(offsets.length);
  for (let t = 0; t < offsets.length; t += 1) {
    const w = offsets[t];
    if (Math.abs(w) >= 200) {
      out[t] = 1000;
      continue;
    }
    const dw = w - b0Ppm;
    const water = 0.85 / (1 + (dw / 0.7) ** 2);
    const amide = amideAmp / (1 + ((dw - 3.5) / 0.8) ** 2);
    out[t] = 1000 * Math.max(0.05, 1 - water - amide);
  }
  return out;
}

function runSelfCheck() {
  const offsets = [300, -5, -4, -3.5, -3, -2, -1, -0.5, 0, 0.5, 1, 2, 3, 3.5, 4, 5];
  const nVox = 8;
  const nt = offsets.length;
  const data = new Float32Array(nVox * nt);
  const sig = makeSyntheticZ(offsets, 0.2, 0.08);
  for (let t = 0; t < nt; t += 1) {
    for (let i = 0; i < nVox; i += 1) data[t * nVox + i] = sig[t];
  }
  const res = analyzeCestVolume(
    { data, dims: [2, 2, 2, nt] },
    { analysisMode: 'asymmetry', offsetsPpm: offsets, b0Method: 'smoothing_spline', smoothingParam: 1.0, targetOffsetPpm: 3.5 },
  );
  const row = res.roiSummary[0];
  if (!(Math.abs(row.b0MedianPpm - 0.2) < 0.05 && Math.abs(row.mtrAsymMedianPct - 8.0) < 1.0)) {
    throw new Error(
      `CEST-MRI self-check failed (got B0=${row.b0MedianPpm} ppm, MTRasym=${row.mtrAsymMedianPct}%)`,
    );
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckB0Ppm: Number(row.b0MedianPpm.toFixed(4)),
    selfCheckMtrAsymPct: Number(row.mtrAsymMedianPct.toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(process.argv.slice(2)),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      b0map: { type: 'string' },
      mask: { type: 'string' },
      'analysis-mode': { type: 'string' },
      'offsets-ppm': { type: 'string' },
      'b0-method': { type: 'string' },
      'target-offset-ppm': { type: 'string' },
      'lorentzian-model': { type: 'string' },
      'm0-offset-min-ppm': { type: 'string' },
      'smoothing-param': { type: 'string' },
      'b0-search-range-ppm': { type: 'string' },
      'mask-threshold-pct': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(0);
  }
  if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    console.log(JSON.stringify(runSelfCheck(), null, 2));
    process.exit(0);
  }
  if (positionals.length !== 2) {
    console.error('Error: expected CEST_4D.nii[.gz] OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const imagePath = resolve(positionals[0]);
  const outputDir = resolve(positionals[1]);
  const b0MapPath = optPath(values.b0map, '--b0map');
  const maskPath = optPath(values.mask, '--mask');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const analysisMode = values['analysis-mode'] ?? 'asymmetry';
  if (!['asymmetry', 'lorentzian'].includes(analysisMode)) {
    throw new Error(`Unsupported --analysis-mode "${analysisMode}". Choose: asymmetry, lorentzian.`);
  }
  const requestedB0Method = values['b0-method'] ?? 'auto';
  if (!['auto', 'smoothing_spline', 'lorentzian_water', 'external', 'none'].includes(requestedB0Method)) {
    throw new Error(`Unsupported --b0-method "${requestedB0Method}".`);
  }
  const b0Method = requestedB0Method === 'auto' ? (b0MapPath ? 'external' : 'smoothing_spline') : requestedB0Method;
  if (b0MapPath && b0Method !== 'external') {
    throw new Error(`--b0map was provided, which conflicts with --b0-method "${b0Method}". Use --b0-method external or auto.`);
  }

  const targetOffsetPpm = numOpt(values['target-offset-ppm'], 3.5, '--target-offset-ppm');
  const lorentzianModel = values['lorentzian-model'] ?? '4pool';
  if (!['4pool', '3pool'].includes(lorentzianModel)) {
    throw new Error(`Unsupported --lorentzian-model "${lorentzianModel}". Choose: 4pool, 3pool.`);
  }
  const m0OffsetMinPpm = numOpt(values['m0-offset-min-ppm'], 200, '--m0-offset-min-ppm');
  const smoothingParam = numOpt(values['smoothing-param'], 0.95, '--smoothing-param');
  const b0SearchRangePpm = numOpt(values['b0-search-range-ppm'], 1.0, '--b0-search-range-ppm');
  const maskThresholdPct = numOpt(values['mask-threshold-pct'], 20, '--mask-threshold-pct');

  let offsetsPpm = values['offsets-ppm'];
  if (offsetsPpm === undefined || String(offsetsPpm).trim() === '' || String(offsetsPpm).trim().toLowerCase() === 'auto') {
    const sidecarOffsets = await readSidecarOffsets(imagePath);
    if (!sidecarOffsets) {
      throw new Error('Saturation offsets (ppm) are required via --offsets-ppm or a BIDS JSON sidecar (OffsetsPpm / SaturationOffsetsPpm).');
    }
    offsetsPpm = sidecarOffsets;
  }

  const cestVol = readNifti4d(await readFile(imagePath));
  if (cestVol.frames < 6) {
    throw new Error(`Expected a 4D CEST volume with at least 6 frames (got ${cestVol.frames}).`);
  }

  let b0Data = null;
  if (b0MapPath) {
    const b0Vol = readNifti4d(await readFile(b0MapPath));
    assertAlignedCompanion(cestVol, b0Vol, 'External B0 map', { allowFrames: '3d' });
    b0Data = b0Vol.data;
  }

  let maskData = null;
  if (maskPath) {
    const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
    assertAlignedCompanion(cestVol, maskVol, 'ROI mask', { allowFrames: '3d' });
    maskData = validateIntegerLabels(maskVol.data, 'ROI mask');
  }

  const stem = stripNiftiExt(basename(imagePath));
  const planned = [
    join(outputDir, `${stem}_mtr_asym_pct.nii.gz`),
    join(outputDir, `${stem}_b0_ppm.nii.gz`),
    join(outputDir, `${stem}_m0.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_spectra.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  if (analysisMode === 'asymmetry') {
    planned.push(join(outputDir, `${stem}_mtr_rex_pct.nii.gz`), join(outputDir, `${stem}_z_target.nii.gz`));
  } else {
    planned.push(
      join(outputDir, `${stem}_amide_amp_pct.nii.gz`),
      join(outputDir, `${stem}_noe_amp_pct.nii.gz`),
      join(outputDir, `${stem}_mtr_rex_amide_pct.nii.gz`),
      join(outputDir, `${stem}_water_fwhm_ppm.nii.gz`),
      join(outputDir, `${stem}_fit_rmse.nii.gz`),
    );
    if (lorentzianModel === '4pool') {
      planned.push(join(outputDir, `${stem}_mt_amp_pct.nii.gz`));
    }
  }
  await assertSafeReportPath(reportPath, [imagePath, b0MapPath, maskPath], planned);

  const res = analyzeCestVolume(
    {
      data: cestVol.data,
      dims: [cestVol.dims[0], cestVol.dims[1], cestVol.dims[2], cestVol.frames],
      b0Map: b0Data,
      mask: maskData,
    },
    {
      analysisMode,
      offsetsPpm,
      b0Method,
      targetOffsetPpm,
      lorentzianModel,
      m0OffsetMinPpm,
      smoothingParam,
      b0SearchRangePpm,
      maskThresholdPct,
    },
  );

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];
  const addNifti = async (role, suffix, arr, descrip) => {
    const outPath = join(outputDir, `${stem}_${suffix}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, cestVol.dims, cestVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };

  await addNifti('mtr_asym_pct', 'mtr_asym_pct', res.maps.mtrAsymPct, 'CEST MTRasym (%)');
  await addNifti('b0_ppm', 'b0_ppm', res.maps.b0Ppm, 'CEST B0 shift (ppm)');
  await addNifti('m0', 'm0', res.maps.m0, 'CEST M0 reference');
  if (res.maps.mtrRexPct) await addNifti('mtr_rex_pct', 'mtr_rex_pct', res.maps.mtrRexPct, 'CEST MTRrex (%)');
  if (res.maps.zTarget) await addNifti('z_target', 'z_target', res.maps.zTarget, 'CEST Z(target)');
  if (res.maps.amideAmpPct) await addNifti('amide_amp_pct', 'amide_amp_pct', res.maps.amideAmpPct, 'CEST Amide amplitude (%)');
  if (res.maps.noeAmpPct) await addNifti('noe_amp_pct', 'noe_amp_pct', res.maps.noeAmpPct, 'CEST rNOE amplitude (%)');
  if (res.maps.mtAmpPct) await addNifti('mt_amp_pct', 'mt_amp_pct', res.maps.mtAmpPct, 'CEST Semisolid MT amplitude (%)');
  if (res.maps.mtrRexAmidePct) await addNifti('mtr_rex_amide_pct', 'mtr_rex_amide_pct', res.maps.mtrRexAmidePct, 'CEST MTRrex Amide (%)');
  if (res.maps.waterFwhmPpm) await addNifti('water_fwhm_ppm', 'water_fwhm_ppm', res.maps.waterFwhmPpm, 'CEST Water FWHM (ppm)');
  if (res.maps.fitRmse) await addNifti('fit_rmse', 'fit_rmse', res.maps.fitRmse, 'CEST Lorentzian Fit RMSE');

  const isAsym = res.analysisMode === 'asymmetry';
  const metricHeader = isAsym
    ? 'region,mask_voxels,valid_voxels,rex_valid_voxels,b0_median_ppm,b0_mean_ppm,b0_iqr_ppm,mtr_asym_median_pct,mtr_asym_mean_pct,mtr_asym_sd_pct,mtr_asym_iqr_pct,mtr_rex_median_pct,mtr_rex_mean_pct,z_target_median'
    : 'region,mask_voxels,valid_voxels,rex_valid_voxels,b0_median_ppm,mtr_asym_median_pct,amide_median_pct,noe_median_pct,mt_median_pct,mtr_rex_amide_median_pct,water_fwhm_median_ppm,fit_rmse_median';
  const metricRows = [metricHeader];
  for (const r of res.roiSummary) {
    if (isAsym) {
      metricRows.push([
        `"${String(r.region).replace(/"/g, '""')}"`,
        r.maskVoxels,
        r.validVoxels,
        r.rexValidVoxels ?? '',
        fmt(r.b0MedianPpm),
        fmt(r.b0MeanPpm),
        fmt(r.b0IqrPpm),
        fmt(r.mtrAsymMedianPct),
        fmt(r.mtrAsymMeanPct),
        fmt(r.mtrAsymSdPct),
        fmt(r.mtrAsymIqrPct),
        fmt(r.mtrRexMedianPct),
        fmt(r.mtrRexMeanPct),
        fmt(r.zTargetMedian),
      ].join(','));
    } else {
      metricRows.push([
        `"${String(r.region).replace(/"/g, '""')}"`,
        r.maskVoxels,
        r.validVoxels,
        r.rexValidVoxels ?? '',
        fmt(r.b0MedianPpm),
        fmt(r.mtrAsymMedianPct),
        fmt(r.amideMedianPct),
        fmt(r.noeMedianPct),
        fmt(r.mtMedianPct),
        fmt(r.mtrRexAmideMedianPct),
        fmt(r.waterFwhmMedianPpm),
        fmt(r.fitRmseMedian),
      ].join(','));
    }
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const specRows = ['series,offset_ppm,mean_value,mean_fit_z,valid_voxels'];
  for (let i = 0; i < res.zSpectrum.offsetsPpm.length; i += 1) {
    specRows.push([
      'z_spectrum',
      fmt(res.zSpectrum.offsetsPpm[i], 4),
      fmt(res.zSpectrum.meanZ[i]),
      res.zSpectrum.meanFitZ ? fmt(res.zSpectrum.meanFitZ[i]) : '',
      res.zSpectrum.validCounts[i],
    ].join(','));
  }
  for (let i = 0; i < res.mtrAsymSpectrum.offsetsPpm.length; i += 1) {
    specRows.push([
      'mtr_asym_pct',
      fmt(res.mtrAsymSpectrum.offsetsPpm[i], 4),
      fmt(res.mtrAsymSpectrum.meanMtrAsymPct[i]),
      '',
      res.mtrAsymSpectrum.validCounts[i],
    ].join(','));
  }
  const spectraPath = join(outputDir, `${stem}_spectra.csv`);
  await writeFile(spectraPath, `${specRows.join('\n')}\n`, 'utf8');
  files.push(spectraPath);
  artifacts.push({ role: 'spectra', path: spectraPath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'cest-mri',
    analysisMode: res.analysisMode,
    b0Method: res.b0Method,
    lorentzianModel: res.lorentzianModel,
    targetOffsetPpm: res.targetOffsetPpm,
    dims: res.dims,
    inputs: {
      image: basename(imagePath),
      b0map: b0MapPath ? basename(b0MapPath) : null,
      mask: maskPath ? basename(maskPath) : null,
    },
    diagnostics: res.diagnostics,
    roiSummary: res.roiSummary,
    warnings: res.warnings,
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = {
    schemaVersion: 1,
    app: 'cest-mri',
    operation: 'analyze',
    ok: true,
    output: outputDir,
    files,
    artifacts,
    provenance,
  };
  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
