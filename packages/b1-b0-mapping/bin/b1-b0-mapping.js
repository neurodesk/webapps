#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeFieldMap, buildMetricsCsv } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: b1-b0-mapping PRIMARY.nii[.gz] OUTPUT_DIR [options]
       b1-b0-mapping self-check

Quantitative MRI B1+ (AFI, DAM, Bloch-Siegert) and Dual-Echo B0 field mapping.

Options:
  --secondary FILE           Optional 3D second contrast (TR2, 2alpha, -omega, or Echo 2)
  --magnitude FILE           Optional 3D/4D magnitude volume for masking / phase weighting
  --mask FILE                Optional 3D integer ROI mask NIfTI
  --mode NAME                b1_afi (default), b1_dam, b1_bloch_siegert, or b0_dual_echo
  --nominal-flip-deg N       Nominal flip angle in deg (default 60; 0 = sidecar/60)
  --tr1-ms N                 AFI TR1 in ms (default 20; 0 = sidecar/20)
  --tr2-ms N                 AFI TR2 in ms (default 100; 0 = sidecar/100)
  --bs-phase-input MODE      pair (default) or difference
  --bs-polarity MODE         positive (default) or negative
  --bs-constant N            Bloch-Siegert K_BS in rad/uT^2 (default 0.007401)
  --nominal-b1-ut N          Optional nominal peak B1 in uT (default 0 = none)
  --delta-te-ms N            Dual-echo Delta TE in ms (default 2.46; 0 = sidecar/2.46)
  --field-strength-t N       B0 field strength in Tesla (default 3; 0 = sidecar/3)
  --phase-units MODE         auto (default), radians, siemens_signed, siemens_unsigned
  --unwrap-method MODE       laplacian_congruent (default), sunwrap, laplacian, none
  --mask-threshold-frac N    Auto mask fraction of P99 (default 0.1)
  --smoothing-fwhm-mm N      Masked Gaussian smoothing FWHM in mm (default 6)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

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

async function readFieldMapSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  if (posNum(meta.FlipAngle)) out.nominalFlipDeg = meta.FlipAngle;
  if (posNum(meta.MagneticFieldStrength)) out.fieldStrengthT = meta.MagneticFieldStrength;
  if (posNum(meta.RepetitionTimeMs)) out.trMs = meta.RepetitionTimeMs;
  else if (posNum(meta.RepetitionTime)) out.trMs = meta.RepetitionTime * 1000;
  if (posNum(meta.RepetitionTime1Ms)) out.tr1Ms = meta.RepetitionTime1Ms;
  else if (posNum(meta.RepetitionTime1)) out.tr1Ms = meta.RepetitionTime1 * 1000;
  if (posNum(meta.RepetitionTime2Ms)) out.tr2Ms = meta.RepetitionTime2Ms;
  else if (posNum(meta.RepetitionTime2)) out.tr2Ms = meta.RepetitionTime2 * 1000;
  if (Array.isArray(meta.RepetitionTimeExcitation) && meta.RepetitionTimeExcitation.length >= 2) {
    const r1 = posNum(meta.RepetitionTimeExcitation[0]);
    const r2 = posNum(meta.RepetitionTimeExcitation[1]);
    if (r1 && r2) {
      out.tr1Ms = r1 * 1000;
      out.tr2Ms = r2 * 1000;
    }
  }
  if (posNum(meta.EchoTimeMs)) out.teMs = meta.EchoTimeMs;
  else if (posNum(meta.EchoTime)) out.teMs = meta.EchoTime * 1000;
  if (posNum(meta.DeltaTeMs)) out.deltaTeMs = meta.DeltaTeMs;
  else if (posNum(meta.EchoTime1) && posNum(meta.EchoTime2)) {
    const dt = Math.abs(meta.EchoTime2 - meta.EchoTime1);
    if (dt > 0) out.deltaTeMs = dt * 1000;
  }
  return out;
}

function splitFrames(vol) {
  const n = vol.dims[0] * vol.dims[1] * vol.dims[2];
  return Array.from({ length: vol.frames }, (_, f) => Float64Array.from(vol.data.subarray(f * n, (f + 1) * n)));
}

function runSelfCheck() {
  const dims = [6, 6, 4];
  const n = dims[0] * dims[1] * dims[2];
  const tr1 = 20;
  const tr2 = 100;
  const nom = 60;
  const trueScale = 0.9;
  const alpha = (nom * trueScale * Math.PI) / 180;
  const ratio = (1 + (tr2 / tr1) * Math.cos(alpha)) / ((tr2 / tr1) + Math.cos(alpha));
  const f1 = new Float64Array(n).fill(1000);
  const f2 = new Float64Array(n).fill(1000 * ratio);
  const affine = [
    [2, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  const res = analyzeFieldMap({
    primaryFrames: [f1, f2],
    dims,
    affine,
    options: { mode: 'b1_afi', nominalFlipDeg: nom, tr1Ms: tr1, tr2Ms: tr2, smoothingFwhmMm: 0 },
  });
  const med = res.summary.primaryMedian;
  if (!(Math.abs(med - trueScale) < 1e-3)) {
    throw new Error(`B1+ AFI self-check failed (got ${med}, expected ${trueScale})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckB1Relative: Number(med.toFixed(6)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      secondary: { type: 'string' },
      magnitude: { type: 'string' },
      mask: { type: 'string' },
      mode: { type: 'string' },
      'nominal-flip-deg': { type: 'string' },
      'tr1-ms': { type: 'string' },
      'tr2-ms': { type: 'string' },
      'bs-phase-input': { type: 'string' },
      'bs-polarity': { type: 'string' },
      'bs-constant': { type: 'string' },
      'nominal-b1-ut': { type: 'string' },
      'delta-te-ms': { type: 'string' },
      'field-strength-t': { type: 'string' },
      'phase-units': { type: 'string' },
      'unwrap-method': { type: 'string' },
      'mask-threshold-frac': { type: 'string' },
      'smoothing-fwhm-mm': { type: 'string' },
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
      throw new Error('Give one primary NIfTI volume and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const rawNomFlip = values['nominal-flip-deg'] !== undefined ? numOpt(values['nominal-flip-deg'], 60, '--nominal-flip-deg') : null;
    const rawTr1 = values['tr1-ms'] !== undefined ? numOpt(values['tr1-ms'], 20, '--tr1-ms') : null;
    const rawTr2 = values['tr2-ms'] !== undefined ? numOpt(values['tr2-ms'], 100, '--tr2-ms') : null;
    const rawDeltaTe = values['delta-te-ms'] !== undefined ? numOpt(values['delta-te-ms'], 2.46, '--delta-te-ms') : null;
    const rawFieldT = values['field-strength-t'] !== undefined ? numOpt(values['field-strength-t'], 3.0, '--field-strength-t') : null;
    const bsConstantRadPerUt2 = numOpt(values['bs-constant'], 0.007401, '--bs-constant');
    const nominalB1Ut = numOpt(values['nominal-b1-ut'], 0, '--nominal-b1-ut');
    const maskThresholdFraction = numOpt(values['mask-threshold-frac'], 0.1, '--mask-threshold-frac');
    const smoothingFwhmMm = numOpt(values['smoothing-fwhm-mm'], 6, '--smoothing-fwhm-mm');
    for (const [k, v] of [['--nominal-flip-deg', rawNomFlip], ['--tr1-ms', rawTr1], ['--tr2-ms', rawTr2], ['--delta-te-ms', rawDeltaTe], ['--field-strength-t', rawFieldT]]) {
      if (v !== null && v < 0) throw new Error(`${k} must be >= 0 (0 = auto; got ${v}).`);
    }

    const mode = values.mode ?? 'b1_afi';
    if (!['b1_afi', 'b1_dam', 'b1_bloch_siegert', 'b0_dual_echo'].includes(mode)) {
      throw new Error(`Unsupported --mode "${mode}".`);
    }
    const bsPhaseInput = values['bs-phase-input'] ?? 'pair';
    if (!['pair', 'difference'].includes(bsPhaseInput)) {
      throw new Error(`Unsupported --bs-phase-input "${bsPhaseInput}".`);
    }
    const bsPolarity = values['bs-polarity'] ?? 'positive';
    if (!['positive', 'negative'].includes(bsPolarity)) {
      throw new Error(`Unsupported --bs-polarity "${bsPolarity}".`);
    }
    const phaseUnits = values['phase-units'] ?? 'auto';
    if (!['auto', 'radians', 'siemens_signed', 'siemens_unsigned'].includes(phaseUnits)) {
      throw new Error(`Unsupported --phase-units "${phaseUnits}".`);
    }
    const unwrapMethod = values['unwrap-method'] ?? 'laplacian_congruent';
    if (!['laplacian_congruent', 'sunwrap', 'laplacian', 'none'].includes(unwrapMethod)) {
      throw new Error(`Unsupported --unwrap-method "${unwrapMethod}".`);
    }

    const secondaryPath = optPath(values.secondary, '--secondary');
    const magnitudePath = optPath(values.magnitude, '--magnitude');
    const maskPath = optPath(values.mask, '--mask');

    const [primaryArg, outputDir] = positionals;
    const primaryPath = resolve(primaryArg);
    const stem = stripNiftiExt(basename(primaryPath));
    const primVol = readNifti4d(await readFile(primaryPath), { asFloat64: true });

    const needPrimarySidecar =
      (mode === 'b1_afi' && (!(rawNomFlip > 0) || !(rawTr1 > 0) || !(rawTr2 > 0))) ||
      (mode === 'b1_dam' && !(rawNomFlip > 0)) ||
      (mode === 'b0_dual_echo' && (!(rawDeltaTe > 0) || !(rawFieldT > 0)));
    const sidecar = needPrimarySidecar ? await readFieldMapSidecar(primaryPath) : null;

    let secondaryFrames = null;
    let secSidecar = null;
    if (secondaryPath) {
      const secVol = readNifti4d(await readFile(secondaryPath), { asFloat64: true });
      assertAlignedCompanion(primVol, secVol, 'Secondary volume', { allowFrames: '3d' });
      secondaryFrames = splitFrames(secVol);
      const needSecSidecar =
        (mode === 'b1_afi' && !(rawTr2 > 0)) ||
        (mode === 'b0_dual_echo' && (!(rawDeltaTe > 0) || !(rawFieldT > 0)));
      if (needSecSidecar) {
        secSidecar = await readFieldMapSidecar(secondaryPath);
      }
    }
    let magnitudeFrames = null;
    if (magnitudePath) {
      const magVol = readNifti4d(await readFile(magnitudePath), { asFloat64: true });
      assertAlignedCompanion(primVol, magVol, 'Magnitude volume', { allowFrames: '3d-or-match' });
      magnitudeFrames = splitFrames(magVol);
    }
    let labelMask = null;
    if (maskPath) {
      const mVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
      assertAlignedCompanion(primVol, mVol, 'ROI mask', { allowFrames: '3d' });
      labelMask = validateIntegerLabels(mVol.data, 'ROI mask');
    }

    const pairedDeltaTe =
      sidecar?.teMs && secSidecar?.teMs && Math.abs(secSidecar.teMs - sidecar.teMs) > 0
        ? Math.abs(secSidecar.teMs - sidecar.teMs)
        : null;
    const options = {
      mode,
      nominalFlipDeg: (rawNomFlip && rawNomFlip > 0 ? rawNomFlip : null) ?? sidecar?.nominalFlipDeg ?? 60,
      tr1Ms: (rawTr1 && rawTr1 > 0 ? rawTr1 : null) ?? sidecar?.tr1Ms ?? sidecar?.trMs ?? 20,
      tr2Ms: (rawTr2 && rawTr2 > 0 ? rawTr2 : null) ?? sidecar?.tr2Ms ?? secSidecar?.trMs ?? 100,
      bsPhaseInput,
      bsPolarity,
      bsConstantRadPerUt2,
      nominalB1Ut,
      deltaTeMs: (rawDeltaTe && rawDeltaTe > 0 ? rawDeltaTe : null) ?? sidecar?.deltaTeMs ?? pairedDeltaTe ?? 2.46,
      fieldStrengthT:
        (rawFieldT && rawFieldT > 0 ? rawFieldT : null) ?? sidecar?.fieldStrengthT ?? secSidecar?.fieldStrengthT ?? 3.0,
      phaseUnits,
      unwrapMethod,
      maskThresholdFraction,
      smoothingFwhmMm,
    };

    const res = analyzeFieldMap({
      primaryFrames: splitFrames(primVol),
      secondaryFrames,
      magnitudeFrames,
      labelMask,
      dims: primVol.dims,
      affine: primVol.affine,
      options,
    });

    const outAbs = resolve(outputDir);
    const mapSpecs = [
      ['b1_relative', `${stem}_desc-b1Relative.nii.gz`, res.maps.b1Relative, 'float32', 'Relative transmit B1+ scale'],
      ['b1_raw', `${stem}_desc-b1Raw.nii.gz`, res.maps.b1Raw, 'float32', 'Unsmoothed relative B1+ scale'],
      ['b1_ut', `${stem}_desc-b1PeakUt.nii.gz`, res.maps.b1PeakUt, 'float32', 'Peak B1+ amplitude (uT)'],
      ['b0_hz', `${stem}_desc-b0Hz.nii.gz`, res.maps.b0Hz, 'float32', 'B0 off-resonance map (Hz)'],
      ['b0_ppm', `${stem}_desc-b0Ppm.nii.gz`, res.maps.b0Ppm, 'float32', 'B0 off-resonance map (ppm)'],
      ['unwrapped_phase_rad', `${stem}_desc-unwrappedPhase.nii.gz`, res.maps.unwrappedPhaseRad, 'float32', 'Unwrapped phase difference (rad)'],
      ['usable_mask', `${stem}_desc-usableMask.nii.gz`, res.maps.usableMask, 'uint8', 'Usable field map mask'],
      ['validity_mask', `${stem}_desc-validityMask.nii.gz`, res.maps.validityMask, 'uint8', 'Field map validity codes'],
    ].filter(([, , arr]) => Boolean(arr));

    const plannedPaths = [
      ...mapSpecs.map(([, fname]) => join(outAbs, fname)),
      join(outAbs, `${stem}_metrics.csv`),
      join(outAbs, `${stem}_provenance.json`),
    ];
    await assertSafeReportPath(reportPath, [primaryPath, secondaryPath, magnitudePath, maskPath], plannedPaths);

    await mkdir(outAbs, { recursive: true });
    const artifacts = [];
    for (const [role, fname, arr, kind, desc] of mapSpecs) {
      const fpath = join(outAbs, fname);
      const gz = kind === 'uint8'
        ? writeNifti3dUint8Gz(arr, primVol.dims, primVol.headerTemplate, desc)
        : writeNifti3dFloat32Gz(arr, primVol.dims, primVol.headerTemplate, desc);
      await writeFile(fpath, gz);
      artifacts.push({ role, path: fpath });
    }

    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, buildMetricsCsv(res), 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const provenance = {
      algorithm: `Neurodesk B1+ & B0 Field Mapping (${res.mode})`,
      mode: res.mode,
      options: res.options,
      summary: res.summary,
      warnings: res.warnings,
    };
    const provPath = join(outAbs, `${stem}_provenance.json`);
    await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
    artifacts.push({ role: 'provenance', path: provPath });

    const report = {
      schemaVersion: 1,
      app: 'b1-b0-mapping',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance,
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
