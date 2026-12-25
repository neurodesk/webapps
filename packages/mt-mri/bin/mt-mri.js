#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeMtVolumes } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: mt-mri MTW.nii[.gz] PDW.nii[.gz] OUTPUT_DIR [options]
       mt-mri self-check

Magnetization Transfer Saturation (MTsat), T1/R1, and MTR quantitative MRI mapping.

Options:
  --t1w FILE                 3D T1-weighted FLASH NIfTI (required for mtsat mode)
  --b1map FILE               Optional 3D transmit B1+ map NIfTI
  --mask FILE                Optional 3D integer ROI mask NIfTI
  --mode NAME                auto (mtsat if --t1w else mtr), mtsat, or mtr
  --mt-flip-deg N            MTw flip angle deg (default 6; 0 = sidecar/6)
  --mt-tr-ms N               MTw TR in ms (default 28; 0 = sidecar/28)
  --pd-flip-deg N            PDw flip angle deg (default 6; 0 = sidecar/6)
  --pd-tr-ms N               PDw TR in ms (default 28; 0 = sidecar/28)
  --t1-flip-deg N            T1w flip angle deg (default 20; 0 = sidecar/20)
  --t1-tr-ms N               T1w TR in ms (default 18; 0 = sidecar/18)
  --angle-approx MODE        tangent (default) or small_angle
  --b1-units MODE            relative (default) or percent
  --b1-correction-model NAME helms (default) or lipp
  --b1-factor N              Empirical B1+ MTsat correction factor (default 0.4)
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

async function readFlashSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  if (posNum(meta.FlipAngle)) out.flipDeg = meta.FlipAngle;
  if (posNum(meta.RepetitionTimeMs)) out.trMs = meta.RepetitionTimeMs;
  else if (posNum(meta.RepetitionTime)) out.trMs = meta.RepetitionTime * 1000;
  return out;
}

function runSelfCheck() {
  const n = 32;
  const pdw = new Float32Array(n).fill(1000);
  const mtw = new Float32Array(n).fill(600);
  const res = analyzeMtVolumes({ mtw, pdw, params: { mode: 'mtr' } });
  const gotMtr = res.overall.mtr.median;
  if (!(Math.abs(gotMtr - 40.0) < 1e-4)) {
    throw new Error(`MT-MRI self-check failed (got MTR=${gotMtr}%, expected 40%)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckMtrPct: Number(gotMtr.toFixed(4)),
  };
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      t1w: { type: 'string' },
      b1map: { type: 'string' },
      mask: { type: 'string' },
      mode: { type: 'string' },
      'mt-flip-deg': { type: 'string' },
      'mt-tr-ms': { type: 'string' },
      'pd-flip-deg': { type: 'string' },
      'pd-tr-ms': { type: 'string' },
      't1-flip-deg': { type: 'string' },
      't1-tr-ms': { type: 'string' },
      'angle-approx': { type: 'string' },
      'b1-units': { type: 'string' },
      'b1-correction-model': { type: 'string' },
      'b1-factor': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
  } else if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    console.log(JSON.stringify(runSelfCheck()));
  } else {
    if (positionals.length !== 3) {
      throw new Error('Give MTW NIfTI, PDW NIfTI, and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const rawMtFlip = values['mt-flip-deg'] !== undefined ? numOpt(values['mt-flip-deg'], 6, '--mt-flip-deg') : null;
    const rawMtTr = values['mt-tr-ms'] !== undefined ? numOpt(values['mt-tr-ms'], 28, '--mt-tr-ms') : null;
    const rawPdFlip = values['pd-flip-deg'] !== undefined ? numOpt(values['pd-flip-deg'], 6, '--pd-flip-deg') : null;
    const rawPdTr = values['pd-tr-ms'] !== undefined ? numOpt(values['pd-tr-ms'], 28, '--pd-tr-ms') : null;
    const rawT1Flip = values['t1-flip-deg'] !== undefined ? numOpt(values['t1-flip-deg'], 20, '--t1-flip-deg') : null;
    const rawT1Tr = values['t1-tr-ms'] !== undefined ? numOpt(values['t1-tr-ms'], 18, '--t1-tr-ms') : null;
    const b1Factor = numOpt(values['b1-factor'], 0.4, '--b1-factor');
    for (const [k, v] of [['--mt-flip-deg', rawMtFlip], ['--mt-tr-ms', rawMtTr], ['--pd-flip-deg', rawPdFlip], ['--pd-tr-ms', rawPdTr], ['--t1-flip-deg', rawT1Flip], ['--t1-tr-ms', rawT1Tr]]) {
      if (v !== null && v < 0) throw new Error(`${k} must be >= 0 (0 = auto; got ${v}).`);
    }

    const rawMode = values.mode ?? 'auto';
    if (!['auto', 'mtsat', 'mtr'].includes(rawMode)) {
      throw new Error(`Unsupported --mode "${rawMode}". Choose: auto, mtsat, mtr.`);
    }
    const angleApprox = values['angle-approx'] ?? 'tangent';
    if (!['tangent', 'small_angle'].includes(angleApprox)) {
      throw new Error(`Unsupported --angle-approx "${angleApprox}". Choose: tangent, small_angle.`);
    }
    const b1Units = values['b1-units'] ?? 'relative';
    if (!['relative', 'percent'].includes(b1Units)) {
      throw new Error(`Unsupported --b1-units "${b1Units}". Choose: relative, percent.`);
    }
    const b1CorrectionModel = values['b1-correction-model'] ?? 'helms';
    if (!['helms', 'lipp'].includes(b1CorrectionModel)) {
      throw new Error(`Unsupported --b1-correction-model "${b1CorrectionModel}". Choose: helms, lipp.`);
    }

    const t1wPath = optPath(values.t1w, '--t1w');
    const b1Path = optPath(values.b1map, '--b1map');
    const maskPath = optPath(values.mask, '--mask');
    if (rawMode === 'mtr' && (t1wPath || b1Path)) {
      throw new Error('--t1w and --b1map cannot be supplied with --mode mtr; use --mode mtsat or --mode auto.');
    }

    const [mtwArg, pdwArg, outputDir] = positionals;
    const mtwPath = resolve(mtwArg);
    const pdwPath = resolve(pdwArg);
    const stem = stripNiftiExt(basename(mtwPath));
    const mtwVol = readNifti4d(await readFile(mtwPath));
    if (mtwVol.frames !== 1) throw new Error(`MTw input must be 3D (got ${mtwVol.frames} frames).`);
    const pdwVol = readNifti4d(await readFile(pdwPath));
    assertAlignedCompanion(mtwVol, pdwVol, 'PDw volume', { allowFrames: '3d' });

    const mode = rawMode === 'auto' ? (t1wPath ? 'mtsat' : 'mtr') : rawMode;
    const mtSidecar = mode === 'mtsat' && (!(rawMtFlip > 0) || !(rawMtTr > 0)) ? await readFlashSidecar(mtwPath) : null;
    const pdSidecar = mode === 'mtsat' && (!(rawPdFlip > 0) || !(rawPdTr > 0)) ? await readFlashSidecar(pdwPath) : null;

    let t1wData = null;
    let t1Sidecar = null;
    if (t1wPath) {
      const t1Vol = readNifti4d(await readFile(t1wPath));
      assertAlignedCompanion(mtwVol, t1Vol, 'T1w volume', { allowFrames: '3d' });
      t1wData = t1Vol.data;
      if (!(rawT1Flip > 0) || !(rawT1Tr > 0)) {
        t1Sidecar = await readFlashSidecar(t1wPath);
      }
    }

    let b1Data = null;
    if (b1Path) {
      const b1Vol = readNifti4d(await readFile(b1Path));
      assertAlignedCompanion(mtwVol, b1Vol, 'B1+ map', { allowFrames: '3d' });
      b1Data = b1Vol.data;
    }

    let maskData = null;
    if (maskPath) {
      const mVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
      assertAlignedCompanion(mtwVol, mVol, 'ROI mask', { allowFrames: '3d' });
      maskData = validateIntegerLabels(mVol.data, 'ROI mask');
    }

    const params = {
      mode,
      mtFlipDeg: (rawMtFlip && rawMtFlip > 0 ? rawMtFlip : null) ?? mtSidecar?.flipDeg ?? 6,
      mtTrMs: (rawMtTr && rawMtTr > 0 ? rawMtTr : null) ?? mtSidecar?.trMs ?? 28,
      pdFlipDeg: (rawPdFlip && rawPdFlip > 0 ? rawPdFlip : null) ?? pdSidecar?.flipDeg ?? 6,
      pdTrMs: (rawPdTr && rawPdTr > 0 ? rawPdTr : null) ?? pdSidecar?.trMs ?? 28,
      t1FlipDeg: (rawT1Flip && rawT1Flip > 0 ? rawT1Flip : null) ?? t1Sidecar?.flipDeg ?? 20,
      t1TrMs: (rawT1Tr && rawT1Tr > 0 ? rawT1Tr : null) ?? t1Sidecar?.trMs ?? 18,
      angleApprox,
      b1Units,
      b1CorrectionModel,
      b1Factor,
    };

    const res = analyzeMtVolumes({
      mtw: mtwVol.data,
      pdw: pdwVol.data,
      t1w: t1wData,
      b1map: b1Data,
      mask: maskData,
      params,
    });

    const outAbs = resolve(outputDir);
    const validMask = res.validMasks.mtsat ?? res.validMasks.mtr;
    const mapSpecs = [
      ['mtsat', `${stem}_desc-mtsat.nii.gz`, res.maps.mtsat, 'float32', 'Magnetization transfer saturation (p.u.)'],
      ['t1_s', `${stem}_desc-t1.nii.gz`, res.maps.t1, 'float32', 'Apparent longitudinal relaxation time T1 (s)'],
      ['r1_s1', `${stem}_desc-r1.nii.gz`, res.maps.r1, 'float32', 'Apparent longitudinal relaxation rate R1 (s^-1)'],
      ['mtr', `${stem}_desc-mtr.nii.gz`, res.maps.mtr, 'float32', 'Magnetization transfer ratio (%)'],
      ['valid_mask', `${stem}_desc-validMask.nii.gz`, validMask, 'uint8', 'Valid MT-MRI voxel mask'],
    ].filter(([, , arr]) => Boolean(arr));

    const plannedPaths = [
      ...mapSpecs.map(([, fname]) => join(outAbs, fname)),
      join(outAbs, `${stem}_metrics.csv`),
      join(outAbs, `${stem}_provenance.json`),
    ];
    await assertSafeReportPath(reportPath, [mtwPath, pdwPath, t1wPath, b1Path, maskPath], plannedPaths);

    await mkdir(outAbs, { recursive: true });
    const artifacts = [];
    for (const [role, fname, arr, kind, desc] of mapSpecs) {
      const fpath = join(outAbs, fname);
      const gz = kind === 'uint8'
        ? writeNifti3dUint8Gz(arr, mtwVol.dims, mtwVol.headerTemplate, desc)
        : writeNifti3dFloat32Gz(arr, mtwVol.dims, mtwVol.headerTemplate, desc);
      await writeFile(fpath, gz);
      artifacts.push({ role, path: fpath });
    }

    const csvRows = ['region,masked_voxels,mtsat_median_pu,t1_median_s,r1_median_s1,mtr_median_pct'];
    for (const row of [res.overall, ...res.regions]) {
      csvRows.push([
        row.region,
        row.maskedVoxels,
        fmt(row.mtsat?.median, 4),
        fmt(row.t1?.median, 4),
        fmt(row.r1?.median, 4),
        fmt(row.mtr?.median, 4),
      ].join(','));
    }
    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, `${csvRows.join('\n')}\n`, 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const provenance = {
      algorithm: `Neurodesk MT-MRI (${res.mode})`,
      mode: res.mode,
      parameters: res.parameters,
      b1Corrected: res.b1Corrected,
      maskedVoxels: res.maskedVoxels,
      exclusions: res.exclusions,
      overall: res.overall,
      warnings: res.warnings,
    };
    const provPath = join(outAbs, `${stem}_provenance.json`);
    await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
    artifacts.push({ role: 'provenance', path: provPath });

    const report = {
      schemaVersion: 1,
      app: 'mt-mri',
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
