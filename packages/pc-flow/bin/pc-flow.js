#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzePcFlow } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertAlignedInPlaneCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
} from '../src/nifti-node.js';

const HELP = `Usage: pc-flow PHASE_4D.nii[.gz] OUTPUT_DIR [options]
       pc-flow self-check

2D cine phase-contrast MRI blood and CSF flow quantification.

Options:
  --magnitude FILE           Optional 4D modulus/magnitude cine NIfTI
  --mask FILE                Optional 3D static or 4D dynamic integer vessel ROI mask NIfTI
  --phase-encoding MODE      auto (default), cm_s, radians, siemens_signed_4096,
                             siemens_signed_2048, or siemens_unsigned_4096
  --venc N                   Velocity encoding limit (VENC) in cm/s (or auto / 0 from sidecar)
  --background-order MODE    auto (default: linear if --magnitude else none), none, constant,
                             linear, or quadratic
  --unwrap-aliasing MODE     off (default) or on
  --rr-interval-ms N         Cardiac RR interval in ms (default 1000; 0 = sidecar/1000)
  --vessel-threshold-pct N   Auto-detection RMS velocity threshold % of VENC (default 15)
  --min-vessel-area-mm2 N    Minimum connected vessel lumen area in mm^2 (default 4)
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

function inPlanePixelAreaMm2(affine) {
  const a0 = [affine[0][0], affine[1][0], affine[2][0]];
  const a1 = [affine[0][1], affine[1][1], affine[2][1]];
  const cx = a0[1] * a1[2] - a0[2] * a1[1];
  const cy = a0[2] * a1[0] - a0[0] * a1[2];
  const cz = a0[0] * a1[1] - a0[1] * a1[0];
  return Math.hypot(cx, cy, cz);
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
  const rawVenc = posNum(meta.VelocityEncoding) ?? posNum(meta.VENC) ?? posNum(meta.vencCmS);
  if (rawVenc) out.vencCmS = rawVenc;
  if (posNum(meta.rrIntervalMs)) {
    out.rrIntervalMs = meta.rrIntervalMs;
  } else {
    const rawRr = posNum(meta.RRInterval) ?? posNum(meta.NominalInterval);
    if (rawRr) out.rrIntervalMs = rawRr <= 10 ? rawRr * 1000 : rawRr;
  }
  if (typeof meta.Units === 'string') {
    const u = meta.Units.trim().toLowerCase();
    if (u === 'rad' || u === 'radian' || u === 'radians') out.phaseEncoding = 'radians';
    else if (u === 'cm/s' || u === 'cm_s') out.phaseEncoding = 'cm_s';
  }
  return out;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function runSelfCheck() {
  const nx = 16;
  const ny = 16;
  const nt = 12;
  const nPix = nx * ny;
  const rawPhase = new Float64Array(nPix * nt);
  const magnitude = new Float64Array(nPix * nt).fill(500);
  const roiMask = new Uint16Array(nPix);
  // 4x4 vessel ROI = 16 pixels * 1 mm^2 = 16 mm^2, constant 50 cm/s -> flow = 50 * 16 * 0.6 = 480 mL/min
  for (let y = 6; y < 10; y += 1) {
    for (let x = 6; x < 10; x += 1) {
      const idx = y * nx + x;
      roiMask[idx] = 1;
      for (let t = 0; t < nt; t += 1) rawPhase[t * nPix + idx] = 50;
    }
  }
  const res = analyzePcFlow({
    rawPhase,
    magnitude,
    roiMask,
    isDynamicRoi: false,
    nx,
    ny,
    nt,
    pixelAreaMm2: 1.0,
    phaseEncoding: 'cm_s',
    vencCmS: 100,
    backgroundOrder: 'none',
    unwrapAliasing: false,
    rrIntervalMs: 1000,
  });
  const gotFlow = res.vessels[0]?.meanFlowMlMin;
  if (!(Math.abs(gotFlow - 480.0) < 1e-4)) {
    throw new Error(`PC-MRI Flow self-check failed (got meanFlow=${gotFlow} mL/min, expected 480)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckMeanFlowMlMin: Number(gotFlow.toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      magnitude: { type: 'string' },
      mask: { type: 'string' },
      'phase-encoding': { type: 'string' },
      venc: { type: 'string' },
      'background-order': { type: 'string' },
      'unwrap-aliasing': { type: 'string' },
      'rr-interval-ms': { type: 'string' },
      'vessel-threshold-pct': { type: 'string' },
      'min-vessel-area-mm2': { type: 'string' },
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
    console.error('Error: expected PHASE_4D.nii[.gz] OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const phasePath = resolve(positionals[0]);
  const outputDir = resolve(positionals[1]);
  const magPath = optPath(values.magnitude, '--magnitude');
  const maskPath = optPath(values.mask, '--mask');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const reqPhaseEncoding = values['phase-encoding'] ?? 'auto';
  if (!['auto', 'cm_s', 'radians', 'siemens_signed_4096', 'siemens_signed_2048', 'siemens_unsigned_4096'].includes(reqPhaseEncoding)) {
    throw new Error(`Unsupported --phase-encoding "${reqPhaseEncoding}".`);
  }
  const reqBgOrder = values['background-order'] ?? 'auto';
  if (!['auto', 'none', 'constant', 'linear', 'quadratic'].includes(reqBgOrder)) {
    throw new Error(`Unsupported --background-order "${reqBgOrder}".`);
  }
  const backgroundOrder = reqBgOrder === 'auto' ? (magPath ? 'linear' : 'none') : reqBgOrder;
  const unwrapStr = values['unwrap-aliasing'] ?? 'off';
  if (unwrapStr !== 'off' && unwrapStr !== 'on') {
    throw new Error(`--unwrap-aliasing must be "off" or "on" (got "${unwrapStr}").`);
  }
  const unwrapAliasing = unwrapStr === 'on';

  const rawRr = numOpt(values['rr-interval-ms'], 0, '--rr-interval-ms');
  if (rawRr < 0) throw new Error(`--rr-interval-ms must be >= 0 (got ${rawRr}).`);
  const vesselThresholdPct = numOpt(values['vessel-threshold-pct'], 15, '--vessel-threshold-pct');
  const minVesselAreaMm2 = numOpt(values['min-vessel-area-mm2'], 4, '--min-vessel-area-mm2');

  let vencCmS = null;
  let needVencAuto = false;
  if (values.venc === undefined || String(values.venc).trim().toLowerCase() === 'auto') {
    needVencAuto = true;
  } else {
    const trimmed = String(values.venc).trim();
    if (!trimmed) throw new Error('--venc must be a positive number or "auto" (got empty string).');
    const v = Number(trimmed);
    if (!Number.isFinite(v) || v < 0) throw new Error(`--venc must be a non-negative number (got "${values.venc}").`);
    if (v === 0) needVencAuto = true;
    else vencCmS = v;
  }

  let sidecar = null;
  if (needVencAuto || rawRr === 0 || reqPhaseEncoding === 'auto') {
    sidecar = await readSidecarMeta(phasePath);
  }
  if (needVencAuto && sidecar?.vencCmS) vencCmS = sidecar.vencCmS;
  const rrIntervalMs = rawRr > 0 ? rawRr : (sidecar?.rrIntervalMs ?? 1000);
  const phaseEncoding = reqPhaseEncoding === 'auto' ? (sidecar?.phaseEncoding ?? 'cm_s') : reqPhaseEncoding;

  const phaseVol = readNifti4d(await readFile(phasePath), { asFloat64: true });
  const [nx, ny, nz] = phaseVol.dims;
  const nt = phaseVol.frames;
  if (nz !== 1) {
    throw new Error(`Phase series must be a single-slice 2D cine volume (dim[3]=1, got ${nz}).`);
  }
  if (nt < 4) {
    throw new Error(`2D cine PC-MRI requires at least 4 cardiac frames (got ${nt}).`);
  }
  const pixelAreaMm2 = inPlanePixelAreaMm2(phaseVol.affine);
  if (!Number.isFinite(pixelAreaMm2) || pixelAreaMm2 <= 0) {
    throw new Error(`Invalid in-plane pixel area derived from NIfTI affine (${pixelAreaMm2}).`);
  }

  let magnitude = null;
  if (magPath) {
    const magVol = readNifti4d(await readFile(magPath), { asFloat64: true });
    assertAlignedCompanion(phaseVol, magVol, 'Magnitude series', { allowFrames: 'match' });
    magnitude = magVol.data;
  }

  let roiMask = null;
  let isDynamicRoi = false;
  if (maskPath) {
    const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
    if (maskVol.frames === 1 && maskVol.dims[2] > 1) {
      if (maskVol.dims[2] === nt) {
        assertAlignedInPlaneCompanion(phaseVol, maskVol, 'ROI mask');
        isDynamicRoi = true;
      } else {
        throw new Error(
          `ROI mask has ${maskVol.dims[2]} slices/frames on dim[3] (with dim[4]=1), which neither is a single-slice static ROI (dim[3]=1) nor matches the phase series frame count (${nt}).`,
        );
      }
    } else {
      assertAlignedCompanion(phaseVol, maskVol, 'ROI mask', { allowFrames: '3d-or-match' });
      isDynamicRoi = maskVol.frames === nt;
    }
    roiMask = validateIntegerLabels(maskVol.data, 'ROI mask');
  }

  const stem = stripNiftiExt(basename(phasePath));
  const planned = [
    join(outputDir, `${stem}_mean_velocity.nii.gz`),
    join(outputDir, `${stem}_peak_speed.nii.gz`),
    join(outputDir, `${stem}_background_offset.nii.gz`),
    join(outputDir, `${stem}_lumen_mask.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_waveforms.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  await assertSafeReportPath(reportPath, [phasePath, magPath, maskPath], planned);

  const res = analyzePcFlow({
    rawPhase: phaseVol.data,
    magnitude,
    roiMask,
    isDynamicRoi,
    nx,
    ny,
    nt,
    pixelAreaMm2,
    phaseEncoding,
    vencCmS,
    backgroundOrder,
    unwrapAliasing,
    rrIntervalMs,
    vesselThresholdPct,
    minVesselAreaMm2,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];

  const writeFloat = async (role, arr, descrip) => {
    const outPath = join(outputDir, `${stem}_${role}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, phaseVol.dims, phaseVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };
  await writeFloat('mean_velocity', res.maps.meanVelocityMap, 'PC-MRI Mean velocity (cm/s)');
  await writeFloat('peak_speed', res.maps.peakSpeedMap, 'PC-MRI Peak speed (cm/s)');
  await writeFloat('background_offset', res.maps.backgroundOffsetMap, 'PC-MRI Background offset (cm/s)');

  const maskOutPath = join(outputDir, `${stem}_lumen_mask.nii.gz`);
  await writeFile(maskOutPath, writeNifti3dLabelGz(res.maps.lumenMaskMap, phaseVol.dims, phaseVol.headerTemplate, 'PC-MRI Vessel lumen mask'));
  files.push(maskOutPath);
  artifacts.push({ role: 'lumen_mask', path: maskOutPath, mediaType: 'application/x-nifti' });

  const metricRows = [
    'label_id,vessel,direction,union_pixels,mean_area_mm2,mean_flow_ml_min,net_stroke_vol_ml,pos_stroke_vol_ml,neg_stroke_vol_ml,bidirectional_pct,mean_vel_cm_s,flow_weighted_vel_cm_s,peak_pos_vel_cm_s,peak_neg_vel_cm_s,peak_speed_cm_s,pulsatility_index,resistive_index,mean_bg_offset_cm_s',
  ];
  const waveRows = ['label_id,vessel,frame,time_ms,flow_ml_min,area_mm2,mean_vel_cm_s,peak_pos_vel_cm_s,peak_neg_vel_cm_s,peak_speed_cm_s,pixel_count'];
  for (const v of res.vessels) {
    metricRows.push([
      v.labelId,
      `"${String(v.labelName).replace(/"/g, '""')}"`,
      v.dominantDirection,
      v.unionPixelCount,
      fmt(v.meanAreaMm2, 4),
      fmt(v.meanFlowMlMin),
      fmt(v.netStrokeVolumeMl),
      fmt(v.positiveStrokeVolumeMl),
      fmt(v.negativeStrokeVolumeMl),
      fmt(v.bidirectionalFractionPct, 3),
      fmt(v.timeAvgSpatialMeanVelCmS),
      fmt(v.flowWeightedMeanVelCmS),
      fmt(v.peakPositiveVelocityCmS),
      fmt(v.peakNegativeVelocityCmS),
      fmt(v.peakSpeedCmS),
      fmt(v.flowPulsatilityIndex),
      fmt(v.flowResistiveIndex),
      fmt(v.meanBackgroundOffsetCmS),
    ].join(','));
    for (let t = 0; t < v.waveform.frame.length; t += 1) {
      waveRows.push([
        v.labelId,
        `"${String(v.labelName).replace(/"/g, '""')}"`,
        v.waveform.frame[t],
        fmt(v.waveform.timeMs[t], 3),
        fmt(v.waveform.flowMlMin[t]),
        fmt(v.waveform.areaMm2[t], 4),
        fmt(v.waveform.meanVelocityCmS[t]),
        fmt(v.waveform.peakPositiveVelocityCmS[t]),
        fmt(v.waveform.peakNegativeVelocityCmS[t]),
        fmt(v.waveform.peakSpeedCmS[t]),
        v.waveform.pixelCount[t],
      ].join(','));
    }
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const wavePath = join(outputDir, `${stem}_waveforms.csv`);
  await writeFile(wavePath, `${waveRows.join('\n')}\n`, 'utf8');
  files.push(wavePath);
  artifacts.push({ role: 'waveforms', path: wavePath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'pc-flow',
    dims: [res.nx, res.ny, 1, res.nt],
    pixelAreaMm2: res.pixelAreaMm2,
    phaseEncoding: res.phaseEncoding,
    vencCmS: res.vencCmS,
    rrIntervalMs: res.rrIntervalMs,
    maskSource: res.maskSource,
    inputs: {
      phase: basename(phasePath),
      magnitude: magPath ? basename(magPath) : null,
      mask: maskPath ? basename(maskPath) : null,
    },
    background: res.background,
    unwrap: res.unwrap,
    detection: res.detection,
    vessels: res.vessels.map(({ waveform, ...summary }) => summary),
    warnings: res.warnings,
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = {
    schemaVersion: 1,
    app: 'pc-flow',
    operation: 'analyze',
    ok: true,
    output: outputDir,
    files,
    artifacts,
    metrics: {
      summary: `Mean flow ${res.vessels.map((v) => `${v.labelId}: ${fmt(v.meanFlowMlMin, 1)} mL/min`).join(', ')}`,
      vessels: provenance.vessels,
    },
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
