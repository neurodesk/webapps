#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeT1Mapping, parseFlipAngles, parseInversionTimes } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: t1-mapping SERIES.nii[.gz] OUTPUT_DIR --mode MODE [options]
       t1-mapping self-check

Quantitative T1 and R1 relaxometry (VFA SPGR, IR Barral RD-NLS, MOLLI Look-Locker).

Options:
  --mode NAME             molli (default), vfa, or ir
  --tr MS                 VFA TR in ms (0 or omitted = sidecar RepetitionTimeExcitation or RepetitionTime in seconds)
  --flip-angles LIST      Comma/space-separated flip angles in deg for VFA (or sidecar FlipAngles)
  --inversion-times LIST  Comma/space-separated TIs in ms for IR/MOLLI (or sidecar InversionTimes)
  --vfa-estimator NAME    nlls (default) or linear
  --ir-data-type NAME     magnitude (default) or signed
  --b1map FILE            Optional 3D B1+ map NIfTI (VFA)
  --b1-units NAME         relative (default) or percent
  --mask FILE             Optional 3D ROI mask NIfTI
  --mask-threshold PCT    Auto foreground threshold % (default 10)
  --t1-min MS             Minimum T1 bound in ms (default 50)
  --t1-max MS             Maximum T1 bound in ms (default 6000)
  --min-r2 N              Minimum fit R^2 threshold (default 0)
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

async function readT1Sidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  const angles = meta.FlipAngles ?? meta.FlipAngle;
  if (Array.isArray(angles) && angles.length >= 2) {
    const nums = angles.map(Number);
    if (nums.every((v) => Number.isFinite(v) && v > 0)) out.flipAnglesDeg = nums;
  }
  if (Array.isArray(meta.InversionTimes) && meta.InversionTimes.length >= 3) {
    const nums = meta.InversionTimes.map(Number);
    if (nums.every((v) => Number.isFinite(v) && v >= 0)) {
      out.inversionTimesMs = Math.max(...nums) < 20 ? nums.map((v) => v * 1000) : nums;
    }
  }
  const seconds = meta.RepetitionTimeExcitation ?? meta.RepetitionTime;
  if (Number.isFinite(seconds)) out.trMs = seconds * 1000;
  else if (seconds == null && Number.isFinite(meta.RepetitionTimeMs)) out.trMs = meta.RepetitionTimeMs;
  return out;
}

function runSelfCheck() {
  const angles = [3, 12, 24];
  const trMs = 15;
  const trueT1 = 1000;
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const e1 = Math.exp(-trMs / trueT1);
  const data = new Float32Array(n * angles.length);
  for (let i = 0; i < angles.length; i += 1) {
    const a = (angles[i] * Math.PI) / 180;
    const sig = 1000 * ((1 - e1) * Math.sin(a)) / (1 - e1 * Math.cos(a));
    data.fill(sig, i * n, (i + 1) * n);
  }
  const res = analyzeT1Mapping({
    mode: 'vfa',
    data,
    dims,
    frames: angles.length,
    voxelVolumeMm3: 8,
    trMs,
    flipAnglesDeg: angles,
    vfaEstimator: 'nlls',
  });
  const gotT1 = res.maps.t1Ms[0];
  if (!(Math.abs(gotT1 - trueT1) < 2)) {
    throw new Error(`T1 self-check failed (got ${gotT1} ms, expected ${trueT1} ms)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckT1Ms: Number(gotT1.toFixed(2)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      mode: { type: 'string' },
      tr: { type: 'string' },
      'flip-angles': { type: 'string' },
      'inversion-times': { type: 'string' },
      'vfa-estimator': { type: 'string' },
      'ir-data-type': { type: 'string' },
      b1map: { type: 'string' },
      'b1-units': { type: 'string' },
      mask: { type: 'string' },
      'mask-threshold': { type: 'string' },
      't1-min': { type: 'string' },
      't1-max': { type: 'string' },
      'min-r2': { type: 'string' },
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
      throw new Error('Give one 4D T1 series NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const maskThresholdPct = numOpt(values['mask-threshold'], 10, '--mask-threshold');
    const t1MinMs = numOpt(values['t1-min'], 50, '--t1-min');
    const t1MaxMs = numOpt(values['t1-max'], 6000, '--t1-max');
    const minR2 = numOpt(values['min-r2'], 0, '--min-r2');
    const explicitTrMsRaw = numOpt(values.tr, 0, '--tr');
    if (explicitTrMsRaw < 0) {
      throw new Error(`--tr must be >= 0 (0 = auto from sidecar; got ${explicitTrMsRaw}).`);
    }
    const explicitTrMs = explicitTrMsRaw > 0 ? explicitTrMsRaw : null;

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames < 2) {
      throw new Error(`Expected 4D T1 series NIfTI with >= 2 frames, got ${vol.frames}.`);
    }

    const mode = (values.mode ?? 'molli').toLowerCase();
    const sidecar = await readT1Sidecar(imgPath);
    const rawFlipAngles = values['flip-angles']?.trim() ?? '';
    const rawInversionTimes = values['inversion-times']?.trim() ?? '';
    const flipAnglesDeg = rawFlipAngles && rawFlipAngles.toLowerCase() !== 'auto'
      ? parseFlipAngles(rawFlipAngles)
      : (sidecar?.flipAnglesDeg ?? null);
    const inversionTimesMs = rawInversionTimes && rawInversionTimes.toLowerCase() !== 'auto'
      ? parseInversionTimes(rawInversionTimes)
      : (sidecar?.inversionTimesMs ?? null);
    const trMs = mode === 'vfa' ? explicitTrMs ?? sidecar?.trMs : undefined;
    if (mode === 'vfa' && (!Number.isFinite(trMs) || trMs < 0.5 || trMs > 5000)) {
      throw new Error('VFA requires --tr in ms (0.5 to 5000) or a matching sidecar with RepetitionTimeExcitation or RepetitionTime in seconds.');
    }

    if (mode === 'vfa' && (!flipAnglesDeg || flipAnglesDeg.length !== vol.frames)) {
      throw new Error(`VFA mode requires --flip-angles with ${vol.frames} angles in degrees (or a BIDS sidecar with FlipAngles).`);
    }
    if ((mode === 'ir' || mode === 'molli') && (!inversionTimesMs || inversionTimesMs.length !== vol.frames)) {
      throw new Error(`${mode.toUpperCase()} mode requires --inversion-times with ${vol.frames} times in ms (or a BIDS sidecar with InversionTimes).`);
    }

    let b1Data = null;
    if (values.b1map) {
      const b1Vol = readNifti4d(await readFile(values.b1map));
      assertAlignedCompanion(vol, b1Vol, 'B1+ map');
      b1Data = b1Vol.data;
    }

    let labels = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'ROI mask');
      labels = mVol.data;
    }

    const res = analyzeT1Mapping({
      mode,
      data: vol.data,
      dims: vol.dims,
      frames: vol.frames,
      voxelVolumeMm3: vol.voxelVolumeMm3,
      b1Data,
      b1Units: values['b1-units'] ?? 'relative',
      labels,
      vfaEstimator: values['vfa-estimator'] ?? 'nlls',
      trMs,
      flipAnglesDeg,
      inversionTimesMs,
      irDataType: values['ir-data-type'] ?? 'magnitude',
      t1MinMs,
      t1MaxMs,
      maskThresholdPct,
      minR2,
    });

    const outAbs = resolve(outputDir);
    const plannedPaths = [
      join(outAbs, `${stem}_desc-t1.nii.gz`),
      join(outAbs, `${stem}_desc-r1.nii.gz`),
      join(outAbs, `${stem}_desc-m0.nii.gz`),
      join(outAbs, `${stem}_desc-amplitude.nii.gz`),
      join(outAbs, `${stem}_desc-invRatio.nii.gz`),
      join(outAbs, `${stem}_desc-t1star.nii.gz`),
      join(outAbs, `${stem}_desc-fitR2.nii.gz`),
      join(outAbs, `${stem}_desc-validMask.nii.gz`),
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

    await writeF32('t1_ms', 'desc-t1', res.maps.t1Ms, `T1 map (ms, ${mode})`);
    await writeF32('r1_s1', 'desc-r1', res.maps.r1S1, `R1 map (s^-1, ${mode})`);
    await writeF32('m0', 'desc-m0', res.maps.m0, `Proton density M0 (${mode})`);
    await writeF32('amplitude', 'desc-amplitude', res.maps.amplitude, `IR/MOLLI amplitude (${mode})`);
    await writeF32('inv_ratio', 'desc-invRatio', res.maps.invRatio, `Inversion ratio B/A (${mode})`);
    await writeF32('t1star_ms', 'desc-t1star', res.maps.t1StarMs, `Apparent T1* map (ms, ${mode})`);
    await writeF32('fit_r2', 'desc-fitR2', res.maps.fitR2, `Signal-space fit R^2 (${mode})`);
    await writeU8('valid_mask', 'desc-validMask', res.maps.validMask, 'Valid T1 fit mask');

    const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '');
    const csvRows = ['region,voxels,t1_median_ms,r1_median_s1,fit_r2_median'];
    const pushRow = (name, s) => {
      csvRows.push(
        [name, s.validVoxels ?? 0, fmt(s.t1Ms?.median), fmt(s.r1S1?.median), fmt(s.fitR2?.median)].join(','),
      );
    };
    pushRow('whole_mask', res.wholeSummary);
    for (const roi of res.roiSummaries ?? []) {
      pushRow(`ROI ${roi.label}`, roi);
    }
    const metricsCsv = csvRows.join('\n');
    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, `${metricsCsv}\n`, 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const report = {
      schemaVersion: 1,
      app: 't1-mapping',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `Neurodesk T1 Mapping (${mode})`,
        mode,
        trMs,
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
