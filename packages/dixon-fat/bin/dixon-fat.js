#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { GYROMAGNETIC_RATIO_MHZ_PER_T, analyzeDixonFat } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: dixon-fat PRIMARY.nii[.gz] OUTPUT_DIR [options]
       dixon-fat self-check

Multi-echo Dixon fat fraction, water/fat separation, R2*, and off-resonance mapping.

Options:
  --phase FILE               4D multi-echo phase NIfTI (multi-echo-complex mode)
  --fat FILE                 3D fat NIfTI (dixon-pair mode)
  --mask FILE                Optional 3D integer ROI mask NIfTI
  --mode NAME                auto (default), multi-echo-complex, multi-echo-mag, or dixon-pair
  --echo-times LIST          Comma/space-separated echo times in ms (or auto from sidecar)
  --imaging-frequency N      Larmor frequency in MHz (0 = sidecar or 123.251 MHz)
  --fat-spectrum NAME        ismrm-6peak (default) or single-peak
  --phase-sign MODE          auto (default), +1, or -1
  --phase-units MODE         auto (default), radians, siemens-signed, siemens-unsigned,
                             milliradians, or degrees
  --complex-estimator MODE   signed-unbiased (default) or non-negative
  --fat-dominance MODE       water-dominant (default), full-range, or fat-dominant
  --max-off-resonance-hz N   Max |B0| bound in Hz (default 300)
  --max-r2star N             Max R2* bound in s^-1 (default 300)
  --spatial-smoothness N     Spatial ICM smoothness weight lambda (default 0.005)
  --mask-threshold-pct N     Auto tissue mask threshold % of p99 RSS (default 5)
  --min-explained-energy N   Minimum explained signal energy (default 0.9)
  --min-snr N                Minimum residual-referenced SNR (default 5)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set(['--phase-sign']);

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

function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function parsePhaseUnitsHint(raw) {
  if (typeof raw !== 'string') return null;
  const u = raw.trim().toLowerCase();
  if (u === 'rad' || u === 'radian' || u === 'radians') return 'radians';
  if (u === 'mrad' || u === 'milliradian' || u === 'milliradians') return 'milliradians';
  if (u === 'deg' || u === 'degree' || u === 'degrees') return 'degrees';
  return null;
}

async function readSidecarMeta(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  const checkNumArr = (arr, field) => {
    for (let i = 0; i < arr.length; i += 1) {
      if (typeof arr[i] !== 'number' || !Number.isFinite(arr[i]) || arr[i] <= 0) {
        throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${field}[${i}] must be a positive number.`);
      }
    }
    return arr;
  };
  if (Array.isArray(meta.EchoTimesMs) && meta.EchoTimesMs.length > 0) {
    out.echoTimesMs = checkNumArr(meta.EchoTimesMs, 'EchoTimesMs').join(',');
  } else if (Array.isArray(meta.EchoTimes) && meta.EchoTimes.length > 0) {
    const vals = checkNumArr(meta.EchoTimes, 'EchoTimes');
    if (vals.some((v) => v > 0.5)) {
      throw new Error(`Invalid BIDS JSON sidecar ${cand}: EchoTimes must be in seconds (<= 0.5 s); use EchoTimesMs or --echo-times for milliseconds.`);
    }
    out.echoTimesMs = vals.map((v) => v * 1000).join(',');
  } else if (Array.isArray(meta.EchoTime) && meta.EchoTime.length > 0) {
    const vals = checkNumArr(meta.EchoTime, 'EchoTime');
    if (vals.some((v) => v > 0.5)) {
      throw new Error(`Invalid BIDS JSON sidecar ${cand}: EchoTime must be in seconds (<= 0.5 s); use EchoTimesMs or --echo-times for milliseconds.`);
    }
    out.echoTimesMs = vals.map((v) => v * 1000).join(',');
  }
  if (posNum(meta.ImagingFrequency)) {
    out.imagingFrequencyMHz = meta.ImagingFrequency;
  } else if (posNum(meta.MagneticFieldStrength)) {
    out.imagingFrequencyMHz = meta.MagneticFieldStrength * GYROMAGNETIC_RATIO_MHZ_PER_T;
  }
  const unitHint = parsePhaseUnitsHint(meta.Units);
  if (unitHint) out.phaseUnits = unitHint;
  return out;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function runSelfCheck() {
  const n = 16;
  const water = new Float32Array(n).fill(800);
  const fat = new Float32Array(n).fill(200);
  const res = analyzeDixonFat({
    mode: 'dixon-pair',
    primaryData: water,
    secondaryData: fat,
    dims: [2, 2, 4],
    expectedFrames: 1,
    voxelVolumeMm3: 1,
  });
  const gotFf = res.wholeSummary.fatFraction.median;
  if (!(Math.abs(gotFf - 20.0) < 1e-4)) {
    throw new Error(`Dixon Fat self-check failed (got FF=${gotFf}%, expected 20%)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckFatFractionPct: Number(gotFf.toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(process.argv.slice(2)),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      phase: { type: 'string' },
      fat: { type: 'string' },
      mask: { type: 'string' },
      mode: { type: 'string' },
      'echo-times': { type: 'string' },
      'imaging-frequency': { type: 'string' },
      'fat-spectrum': { type: 'string' },
      'phase-sign': { type: 'string' },
      'phase-units': { type: 'string' },
      'complex-estimator': { type: 'string' },
      'fat-dominance': { type: 'string' },
      'max-off-resonance-hz': { type: 'string' },
      'max-r2star': { type: 'string' },
      'spatial-smoothness': { type: 'string' },
      'mask-threshold-pct': { type: 'string' },
      'min-explained-energy': { type: 'string' },
      'min-snr': { type: 'string' },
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
    console.error('Error: expected PRIMARY.nii[.gz] OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const primaryPath = resolve(positionals[0]);
  const outputDir = resolve(positionals[1]);
  const phasePath = optPath(values.phase, '--phase');
  const fatPath = optPath(values.fat, '--fat');
  const maskPath = optPath(values.mask, '--mask');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  if (phasePath && fatPath) {
    throw new Error('Cannot supply both --phase and --fat at the same time.');
  }

  const reqMode = values.mode ?? 'auto';
  if (!['auto', 'multi-echo-complex', 'multi-echo-mag', 'dixon-pair'].includes(reqMode)) {
    throw new Error(`Unsupported --mode "${reqMode}". Choose: auto, multi-echo-complex, multi-echo-mag, dixon-pair.`);
  }

  const rawFreq = numOpt(values['imaging-frequency'], 0, '--imaging-frequency');
  if (rawFreq < 0) throw new Error(`--imaging-frequency must be >= 0 (got ${rawFreq}).`);
  const maxOffResonanceHz = numOpt(values['max-off-resonance-hz'], 300, '--max-off-resonance-hz');
  const maxR2Star = numOpt(values['max-r2star'], 300, '--max-r2star');
  const spatialSmoothness = numOpt(values['spatial-smoothness'], 0.005, '--spatial-smoothness');
  const maskThresholdPct = numOpt(values['mask-threshold-pct'], 5, '--mask-threshold-pct');
  const minExplainedEnergy = numOpt(values['min-explained-energy'], 0.9, '--min-explained-energy');
  const minSnr = numOpt(values['min-snr'], 5, '--min-snr');

  const fatSpectrum = values['fat-spectrum'] ?? 'ismrm-6peak';
  if (!['ismrm-6peak', 'single-peak'].includes(fatSpectrum)) {
    throw new Error(`Unsupported --fat-spectrum "${fatSpectrum}".`);
  }
  const phaseSign = values['phase-sign'] ?? 'auto';
  if (!['auto', '+1', '-1'].includes(phaseSign)) {
    throw new Error(`Unsupported --phase-sign "${phaseSign}".`);
  }
  let phaseUnits = values['phase-units'] ?? 'auto';
  if (!['auto', 'radians', 'siemens-signed', 'siemens-unsigned', 'milliradians', 'degrees'].includes(phaseUnits)) {
    throw new Error(`Unsupported --phase-units "${phaseUnits}".`);
  }
  const complexEstimator = values['complex-estimator'] ?? 'signed-unbiased';
  if (!['signed-unbiased', 'non-negative'].includes(complexEstimator)) {
    throw new Error(`Unsupported --complex-estimator "${complexEstimator}".`);
  }
  const fatDominance = values['fat-dominance'] ?? 'water-dominant';
  if (!['water-dominant', 'full-range', 'fat-dominant'].includes(fatDominance)) {
    throw new Error(`Unsupported --fat-dominance "${fatDominance}".`);
  }

  const primaryVol = readNifti4d(await readFile(primaryPath));
  let mode = reqMode;
  if (mode === 'auto') {
    if (phasePath) mode = 'multi-echo-complex';
    else if (fatPath) mode = 'dixon-pair';
    else if (primaryVol.frames >= 4) mode = 'multi-echo-mag';
    else {
      throw new Error(
        `Cannot infer Dixon mode for 3D primary input (${primaryVol.frames} frame) without --fat. Supply a 4D multi-echo volume or pass --fat.`,
      );
    }
  }
  if (phasePath && mode !== 'multi-echo-complex') {
    throw new Error(`--phase was provided, which conflicts with --mode "${mode}".`);
  }
  if (fatPath && mode !== 'dixon-pair') {
    throw new Error(`--fat was provided, which conflicts with --mode "${mode}".`);
  }

  let secondaryData = null;
  if (phasePath) {
    const phaseVol = readNifti4d(await readFile(phasePath));
    assertAlignedCompanion(primaryVol, phaseVol, 'Phase volume', { allowFrames: 'match' });
    secondaryData = phaseVol.data;
  } else if (fatPath) {
    const fatVol = readNifti4d(await readFile(fatPath));
    assertAlignedCompanion(primaryVol, fatVol, 'Fat volume', { allowFrames: '3d' });
    secondaryData = fatVol.data;
  }

  let labels = null;
  if (maskPath) {
    const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
    assertAlignedCompanion(primaryVol, maskVol, 'ROI mask', { allowFrames: '3d' });
    labels = validateIntegerLabels(maskVol.data, 'ROI mask');
  }

  let echoTimesMs = values['echo-times'];
  let imagingFrequencyMHz = rawFreq;
  let sidecar = null;
  const needEchoAuto =
    mode !== 'dixon-pair' &&
    (echoTimesMs === undefined || String(echoTimesMs).trim() === '' || String(echoTimesMs).trim().toLowerCase() === 'auto');
  const needFreqAuto = mode !== 'dixon-pair' && imagingFrequencyMHz === 0;
  if (needEchoAuto || needFreqAuto) {
    sidecar = await readSidecarMeta(primaryPath);
  }
  if (phasePath && phaseUnits === 'auto') {
    const phaseSidecar = await readSidecarMeta(phasePath);
    if (phaseSidecar?.phaseUnits) phaseUnits = phaseSidecar.phaseUnits;
  }
  if (needEchoAuto) {
    if (!sidecar?.echoTimesMs) {
      throw new Error('Echo times (ms) are required for multi-echo modes via --echo-times or a BIDS JSON sidecar (EchoTimes).');
    }
    echoTimesMs = sidecar.echoTimesMs;
  }
  if (imagingFrequencyMHz === 0) {
    imagingFrequencyMHz = sidecar?.imagingFrequencyMHz ?? 123.251;
  }

  const stem = stripNiftiExt(basename(primaryPath));
  const planned = [
    join(outputDir, `${stem}_fat_fraction.nii.gz`),
    join(outputDir, `${stem}_valid_mask.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  if (mode === 'dixon-pair') {
    planned.push(join(outputDir, `${stem}_total_signal.nii.gz`));
  } else {
    planned.push(
      join(outputDir, `${stem}_water.nii.gz`),
      join(outputDir, `${stem}_fat.nii.gz`),
      join(outputDir, `${stem}_r2star.nii.gz`),
      join(outputDir, `${stem}_explained_energy.nii.gz`),
      join(outputDir, `${stem}_curves.csv`),
    );
    if (mode === 'multi-echo-complex') {
      planned.push(join(outputDir, `${stem}_off_resonance_hz.nii.gz`));
    }
  }
  await assertSafeReportPath(reportPath, [primaryPath, phasePath, fatPath, maskPath], planned);

  const voxelVolumeMm3 = primaryVol.voxelVolumeMm3;
  const res = analyzeDixonFat({
    mode,
    primaryData: primaryVol.data,
    secondaryData,
    dims: primaryVol.dims,
    expectedFrames: primaryVol.frames,
    voxelVolumeMm3,
    labels,
    echoTimesMs: mode === 'dixon-pair' ? '' : echoTimesMs,
    imagingFrequencyMHz,
    fatSpectrum,
    phaseSign,
    phaseUnits,
    complexEstimator,
    fatDominance,
    maxOffResonanceHz,
    maxR2Star,
    spatialSmoothness,
    maskThresholdPct,
    minExplainedEnergy,
    minSnr,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];
  const addFloat = async (role, suffix, arr, descrip) => {
    const outPath = join(outputDir, `${stem}_${suffix}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, primaryVol.dims, primaryVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };
  const addUint8 = async (role, suffix, arr, descrip) => {
    const outPath = join(outputDir, `${stem}_${suffix}.nii.gz`);
    await writeFile(outPath, writeNifti3dUint8Gz(arr, primaryVol.dims, primaryVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };

  await addFloat('fat_fraction', 'fat_fraction', res.maps.fatFractionMap, 'Dixon Fat Fraction (%)');
  if (res.maps.waterMap) await addFloat('water', 'water', res.maps.waterMap, 'Dixon Water signal');
  if (res.maps.fatMap) await addFloat('fat', 'fat', res.maps.fatMap, 'Dixon Fat signal');
  if (res.maps.r2StarMap) await addFloat('r2star', 'r2star', res.maps.r2StarMap, 'Dixon R2* (s^-1)');
  if (res.maps.offResonanceMap) await addFloat('off_resonance_hz', 'off_resonance_hz', res.maps.offResonanceMap, 'Dixon Off-resonance (Hz)');
  if (res.maps.explainedEnergyMap) await addFloat('explained_energy', 'explained_energy', res.maps.explainedEnergyMap, 'Dixon Explained energy');
  if (res.maps.totalSignalMap) await addFloat('total_signal', 'total_signal', res.maps.totalSignalMap, 'Dixon Total signal');
  await addUint8('valid_mask', 'valid_mask', res.maps.validMask, 'Dixon Valid voxel mask');

  const metricRows = [
    'region,total_voxels,valid_voxels,volume_ml,valid_fraction_pct,ff_median_pct,ff_mean_pct,ff_sd_pct,ff_iqr_pct,r2star_median_s1,r2star_mean_s1,b0_median_hz,explained_energy_median',
    [
      'Whole Mask',
      res.wholeSummary.maskedVoxels,
      res.wholeSummary.validVoxels,
      fmt(res.wholeSummary.validVolumeMl, 4),
      fmt(res.wholeSummary.validFractionPct, 2),
      fmt(res.wholeSummary.fatFraction.median),
      fmt(res.wholeSummary.fatFraction.mean),
      fmt(res.wholeSummary.fatFraction.sd),
      fmt(res.wholeSummary.fatFraction.iqr),
      fmt(res.wholeSummary.r2Star.median),
      fmt(res.wholeSummary.r2Star.mean),
      fmt(res.wholeSummary.offResonanceHz.median),
      fmt(res.wholeSummary.explainedEnergy.median),
    ].join(','),
  ];
  for (const r of res.roiSummaries) {
    metricRows.push([
      `ROI ${r.label}`,
      r.totalVoxels,
      r.validVoxels,
      fmt(r.volumeMl, 4),
      fmt(r.validFractionPct, 2),
      fmt(r.fatFraction.median),
      fmt(r.fatFraction.mean),
      fmt(r.fatFraction.sd),
      fmt(r.fatFraction.iqr),
      fmt(r.r2Star.median),
      fmt(r.r2Star.mean),
      fmt(r.offResonanceHz.median),
      fmt(r.explainedEnergy.median),
    ].join(','));
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  if (res.echoCurves) {
    const curveRows = ['compartment,echo_index,te_ms,observed_norm,predicted_norm'];
    for (const [name, c] of [
      ['water_dominant', res.echoCurves.waterDominant],
      ['fat_dominant', res.echoCurves.fatDominant],
    ]) {
      if (!c) continue;
      for (let e = 0; e < res.echoCurves.teMs.length; e += 1) {
        curveRows.push([
          name,
          e + 1,
          fmt(res.echoCurves.teMs[e], 4),
          fmt(c.observed[e]),
          fmt(c.predicted[e]),
        ].join(','));
      }
    }
    const curvesPath = join(outputDir, `${stem}_curves.csv`);
    await writeFile(curvesPath, `${curveRows.join('\n')}\n`, 'utf8');
    files.push(curvesPath);
    artifacts.push({ role: 'curves', path: curvesPath, mediaType: 'text/csv' });
  }

  const provenance = {
    tool: 'dixon-fat',
    mode: res.mode,
    dims: res.dims,
    imagingFrequencyMHz,
    fatSpectrum,
    inputs: {
      image: basename(primaryPath),
      phase: phasePath ? basename(phasePath) : null,
      fat: fatPath ? basename(fatPath) : null,
      mask: maskPath ? basename(maskPath) : null,
    },
    timing: res.timing,
    phaseScaling: res.phaseScaling,
    phaseSign: res.phaseSign,
    wholeSummary: res.wholeSummary,
    roiSummaries: res.roiSummaries,
    notes: res.diagnostics?.notes ?? [],
    warnings: res.diagnostics?.warnings ?? [],
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = {
    schemaVersion: 1,
    app: 'dixon-fat',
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
