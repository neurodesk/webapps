#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { epgDecayCurve, runMyelinWaterAnalysis } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: myelin-water MET2.nii[.gz] OUTPUT_DIR [--echo-spacing MS] [options]
       myelin-water self-check

Multi-echo T2 Myelin Water Fraction (MWF) via regularized NNLS and Extended Phase Graph (EPG).

Options:
  --echo-spacing MS       Inter-echo spacing in ms (default 6, or BIDS sidecar EchoTimes/EchoTime)
  --model NAME            epg (default) or exponential
  --flip-angle-mode NAME  optimize (default, or b1map when --b1map is supplied), fixed, or b1map
  --fixed-flip-angle DEG  Fixed refocusing flip angle deg (default 180)
  --min-ref-angle DEG     Min refocusing angle search bound deg (default 90)
  --ref-con-angle DEG     Refocusing control angle beta deg (default 180)
  --regularization NAME   chi2 (default), lcurve, or none
  --chi2-factor N         Chi-squared regularization factor (default 1.02)
  --t1-ms MS              T1 relaxation time in ms for EPG (default 1000)
  --b1map FILE            Optional 3D B1+ map NIfTI (auto-selects flip-angle-mode b1map)
  --b1-units NAME         relative (default), degrees, or percent
  --mask FILE             Optional 3D ROI mask NIfTI
  --mask-threshold PCT    Auto foreground threshold % (default 10)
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

async function readMwiSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  if (Array.isArray(meta.EchoTimes) && meta.EchoTimes.length >= 2) {
    const nums = meta.EchoTimes.map(Number);
    if (nums.every((v) => Number.isFinite(v) && v > 0)) {
      const ms = Math.max(...nums) < 1 ? nums.map((v) => v * 1000) : nums;
      const dte = ms[1] - ms[0];
      if (dte > 0) out.echoSpacingMs = dte;
    }
  } else if (meta.EchoTime !== undefined && meta.EchoTime !== null) {
    const te = Number(meta.EchoTime);
    if (Number.isFinite(te) && te > 0) {
      out.echoSpacingMs = te < 0.5 ? te * 1000 : te;
    }
  }
  return out;
}

function runSelfCheck() {
  const nTE = 32;
  const te = 10;
  const n = 4;
  const cMw = epgDecayCurve(nTE, 180, te, 20, 1000);
  const cIe = epgDecayCurve(nTE, 180, te, 80, 1000);
  const volumes = Array.from({ length: nTE }, (_, e) => {
    const arr = new Float32Array(n);
    arr.fill(1000 * (0.15 * cMw[e] + 0.85 * cIe[e]));
    return arr;
  });
  const res = runMyelinWaterAnalysis({
    volumes,
    nVoxels: n,
    params: { echoSpacingMs: te, model: 'epg', flipAngleMode: 'fixed', fixedFlipAngleDeg: 180, regularization: 'chi2' },
  });
  const gotMwf = res.maps.mwf_pct[0];
  if (!(Math.abs(gotMwf - 15.0) < 3.0)) {
    throw new Error(`MWI self-check failed (got MWF=${gotMwf}%, expected ~15%)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckMwfPct: Number(gotMwf.toFixed(2)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'echo-spacing': { type: 'string' },
      model: { type: 'string' },
      'flip-angle-mode': { type: 'string' },
      'fixed-flip-angle': { type: 'string' },
      'min-ref-angle': { type: 'string' },
      'ref-con-angle': { type: 'string' },
      regularization: { type: 'string' },
      'chi2-factor': { type: 'string' },
      't1-ms': { type: 'string' },
      b1map: { type: 'string' },
      'b1-units': { type: 'string' },
      mask: { type: 'string' },
      'mask-threshold': { type: 'string' },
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
      throw new Error('Give one 4D multi-echo T2 NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const explicitEchoSpacingRaw = values['echo-spacing'] !== undefined
      ? numOpt(values['echo-spacing'], 6, '--echo-spacing')
      : null;
    if (explicitEchoSpacingRaw !== null && explicitEchoSpacingRaw < 0) {
      throw new Error(`--echo-spacing must be >= 0 (0 = auto from sidecar; got ${explicitEchoSpacingRaw}).`);
    }
    const explicitEchoSpacing = explicitEchoSpacingRaw !== null && explicitEchoSpacingRaw > 0
      ? explicitEchoSpacingRaw
      : null;
    const fixedFlipAngleDeg = numOpt(values['fixed-flip-angle'], 180, '--fixed-flip-angle');
    const minRefAngleDeg = numOpt(values['min-ref-angle'], 90, '--min-ref-angle');
    const refConAngleDeg = numOpt(values['ref-con-angle'], 180, '--ref-con-angle');
    const chi2Factor = numOpt(values['chi2-factor'], 1.02, '--chi2-factor');
    const t1Ms = numOpt(values['t1-ms'], 1000, '--t1-ms');
    const maskThresholdPct = numOpt(values['mask-threshold'], 10, '--mask-threshold');

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames < 4) {
      throw new Error(`Expected 4D multi-echo T2 NIfTI with >= 4 echoes, got ${vol.frames}.`);
    }
    const sidecar = await readMwiSidecar(imgPath);
    const echoSpacingAssumed = explicitEchoSpacing === null && !sidecar?.echoSpacingMs;
    const echoSpacingMs = explicitEchoSpacing ?? sidecar?.echoSpacingMs ?? 6;
    const cliWarnings = [];
    if (echoSpacingAssumed) {
      const msg = 'No --echo-spacing or BIDS sidecar EchoTime found; assumed default 6 ms. Confirm this matches your acquisition.';
      cliWarnings.push(msg);
      console.error(`Warning: ${msg}`);
    }

    const nVoxels = vol.dims[0] * vol.dims[1] * vol.dims[2];
    const volumes = Array.from({ length: vol.frames }, (_, e) =>
      vol.data.subarray(e * nVoxels, (e + 1) * nVoxels),
    );

    let mask = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'ROI mask');
      mask = mVol.data;
    }

    let b1Map = null;
    if (values.b1map) {
      const bVol = readNifti4d(await readFile(values.b1map));
      assertAlignedCompanion(vol, bVol, 'B1+ map');
      b1Map = bVol.data;
    }

    const rawFlipAngleMode = values['flip-angle-mode'];
    const flipAngleMode = !rawFlipAngleMode || rawFlipAngleMode === 'auto'
      ? (b1Map ? 'b1map' : 'optimize')
      : rawFlipAngleMode;
    const params = {
      echoSpacingMs,
      model: values.model ?? 'epg',
      flipAngleMode,
      fixedFlipAngleDeg,
      minRefAngleDeg,
      refConAngleDeg,
      regularization: values.regularization ?? 'chi2',
      chi2Factor,
      t1Ms,
      b1Units: values['b1-units'] ?? 'relative',
      maskThresholdPct,
    };

    const res = runMyelinWaterAnalysis({ volumes, nVoxels, mask, b1Map, params });

    const outAbs = resolve(outputDir);
    const plannedPaths = [
      join(outAbs, `${stem}_desc-mwf.nii.gz`),
      join(outAbs, `${stem}_desc-ief.nii.gz`),
      join(outAbs, `${stem}_desc-mwGmT2.nii.gz`),
      join(outAbs, `${stem}_desc-ieGmT2.nii.gz`),
      join(outAbs, `${stem}_desc-alpha.nii.gz`),
      join(outAbs, `${stem}_desc-snr.nii.gz`),
      join(outAbs, `${stem}_desc-fnr.nii.gz`),
      join(outAbs, `${stem}_desc-chi2Ratio.nii.gz`),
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

    await writeF32('mwf_pct', 'desc-mwf', res.maps.mwf_pct, 'Myelin Water Fraction (%)');
    await writeF32('ie_fraction_pct', 'desc-ief', res.maps.ie_fraction_pct, 'Intra/Extracellular Water Fraction (%)');
    await writeF32('mw_gmt2_ms', 'desc-mwGmT2', res.maps.mw_gmt2_ms, 'Myelin Water gmT2 (ms)');
    await writeF32('ie_gmt2_ms', 'desc-ieGmT2', res.maps.ie_gmt2_ms, 'IE Water gmT2 (ms)');
    if (res.maps.alpha_deg) {
      await writeF32('alpha_deg', 'desc-alpha', res.maps.alpha_deg, 'Refocusing flip angle (deg)');
    }
    await writeF32('snr', 'desc-snr', res.maps.snr, 'Multi-echo fit SNR');
    await writeF32('fnr', 'desc-fnr', res.maps.fnr, 'Multi-echo fit-to-noise ratio');
    await writeF32('chi2_ratio', 'desc-chi2Ratio', res.maps.chi2_ratio, 'Regularized chi^2 inflation ratio');
    await writeU8('valid_mask', 'desc-validMask', res.maps.valid_mask, 'Valid MWI fit mask');

    const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '');
    const s = res.summary;
    const metricsCsv = [
      'region,valid_voxels,mwf_median_pct,ie_fraction_median_pct,mw_gmt2_median_ms,ie_gmt2_median_ms',
      ['whole_mask', res.counts.validVoxels, fmt(s.mwf_pct?.median), fmt(s.ie_fraction_pct?.median), fmt(s.mw_gmt2_ms?.median), fmt(s.ie_gmt2_ms?.median)].join(','),
    ].join('\n');
    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, `${metricsCsv}\n`, 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const report = {
      schemaVersion: 1,
      app: 'myelin-water',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `Neurodesk Myelin Water Imaging (${params.model}/${params.regularization})`,
        params,
        counts: res.counts,
        ...(cliWarnings.length ? { warnings: cliWarnings } : {}),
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
