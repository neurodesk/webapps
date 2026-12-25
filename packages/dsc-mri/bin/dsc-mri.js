#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeDscVolume } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: dsc-mri DSC_4D.nii[.gz] OUTPUT_DIR [options]
       dsc-mri self-check

Quantitative 4D DSC-MRI brain perfusion mapping (rCBV, rCBF, MTT, Tmax, TTP, K2).

Options:
  --deconvolution METHOD    oSVD (default), cSVD, sSVD
  --leakage-correction MODE bsw (default), none
  --te-ms N                 Echo time TE in ms (or sidecar EchoTime; fallback 45)
  --tr-sec N                Repetition time TR in s (or sidecar RepetitionTime / NIfTI pixdim[4]; fallback 2)
  --oi-threshold N          oSVD oscillation index threshold (default 0.065)
  --svd-threshold N         cSVD/sSVD relative singular-value cutoff (default 0.15)
  --baseline-mode MODE      auto (default) or manual
  --baseline-start N        Manual baseline start frame (0-based, default 1)
  --baseline-end N          Manual baseline inclusive end frame (0-based, default 10)
  --mask FILE               Optional 3D ROI label mask NIfTI for per-ROI summary metrics
  --aif-mask FILE           Optional 3D AIF ROI mask NIfTI
  --mask-threshold-pct N    Auto brain mask % of 95th percentile S0 (default 20)
  --aif-voxel-count N       Number of automatic AIF voxels (default 8)
  --report FILE             Write structured JSON artifact report
  -h, --help                Show this help`;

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

async function readDscSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const out = {};
  if (meta.EchoTime !== undefined && meta.EchoTime !== null) {
    const te = Number(meta.EchoTime);
    if (Number.isFinite(te) && te > 0) {
      out.teMs = te < 1 ? te * 1000 : te;
    }
  }
  if (meta.RepetitionTime !== undefined && meta.RepetitionTime !== null) {
    const tr = Number(meta.RepetitionTime);
    if (Number.isFinite(tr) && tr > 0) {
      out.trSec = tr > 50 ? tr / 1000 : tr;
    }
  }
  return out;
}

function summarizeRegion(arr, maskData, validMask, targetLabel) {
  const vals = [];
  for (let i = 0; i < arr.length; i += 1) {
    if (!validMask[i]) continue;
    if (Math.round(maskData[i]) !== targetLabel) continue;
    const v = arr[i];
    if (Number.isFinite(v)) vals.push(v);
  }
  if (!vals.length) return { count: 0, median: Number.NaN };
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  const median = vals.length % 2 === 1 ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
  return { count: vals.length, median };
}

function buildSyntheticDsc(nx = 6, ny = 6, nz = 2, nt = 36, trSec = 1.5, teMs = 35) {
  const nVox = nx * ny * nz;
  const data = new Float32Array(nVox * nt);
  const teSec = teMs / 1000;
  const aifDr2 = new Float64Array(nt);
  const tisDr2 = new Float64Array(nt);
  for (let t = 0; t < nt; t += 1) {
    const time = t * trSec;
    const dtA = Math.max(0, time - 12);
    aifDr2[t] = dtA > 0 ? 45 * Math.pow(dtA / 4, 3) * Math.exp(3 * (1 - dtA / 4)) : 0;
    const dtT = Math.max(0, time - 14);
    tisDr2[t] = dtT > 0 ? 12 * Math.pow(dtT / 6, 3) * Math.exp(3 * (1 - dtT / 6)) : 0;
  }
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const v = x + nx * (y + ny * z);
        const isArt = z === 0 && x === 2 && y === 2;
        const isBrain = x >= 1 && x <= nx - 2 && y >= 1 && y <= ny - 2;
        for (let t = 0; t < nt; t += 1) {
          if (!isBrain) {
            data[t * nVox + v] = 0;
          } else {
            const dr2 = isArt ? aifDr2[t] : tisDr2[t];
            data[t * nVox + v] = 1000 * Math.exp(-teSec * dr2);
          }
        }
      }
    }
  }
  return { data, dims: [nx, ny, nz, nt], trSec, teMs };
}

function runSelfCheck() {
  const synth = buildSyntheticDsc();
  const res = analyzeDscVolume(synth.data, synth.dims, {
    teMs: synth.teMs,
    trSec: synth.trSec,
    deconvolutionMethod: 'oSVD',
    leakageCorrection: 'bsw',
    aifVoxelCount: 1,
  });
  if (!(res.summary.validVoxelCount > 0 && res.summary.rcbv.median > 0 && res.summary.mtt.median > 0)) {
    throw new Error(`DSC-MRI self-check failed (valid=${res.summary.validVoxelCount}, rCBV=${res.summary.rcbv.median})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckValidVoxels: res.summary.validVoxelCount,
    selfCheckMedianRcbv: Number(res.summary.rcbv.median.toFixed(4)),
    selfCheckMedianMttSec: Number(res.summary.mtt.median.toFixed(4)),
  };
}

function fmt(v, digits = 6) {
  return Number.isFinite(v) ? v.toFixed(digits) : '';
}

function formatMetricsCsv(summary, maps, roiMaskData) {
  const rows = [
    ['region', 'valid_voxels', 'rcbv_median', 'rcbv_norm_median', 'rcbf_median', 'mtt_median_s', 'tmax_median_s', 'ttp_median_s', 'k2_median_s1'],
    [
      'whole_brain',
      summary.validVoxelCount,
      fmt(summary.rcbv.median),
      fmt(summary.rcbvNorm.median),
      fmt(summary.rcbf.median),
      fmt(summary.mtt.median),
      fmt(summary.tmax.median),
      fmt(summary.ttp.median),
      summary.k2 ? fmt(summary.k2.median) : '',
    ],
  ];
  if (roiMaskData) {
    const labelSet = new Set();
    for (let i = 0; i < roiMaskData.length; i += 1) {
      const raw = roiMaskData[i];
      if (!Number.isFinite(raw)) continue;
      const lbl = Math.round(raw);
      if (lbl > 0) labelSet.add(lbl);
    }
    const sortedLabels = Array.from(labelSet).sort((a, b) => a - b);
    for (const lbl of sortedLabels) {
      const rcbv = summarizeRegion(maps.rcbv, roiMaskData, maps.validMask, lbl);
      const rcbvNorm = summarizeRegion(maps.rcbvNorm, roiMaskData, maps.validMask, lbl);
      const rcbf = summarizeRegion(maps.rcbf, roiMaskData, maps.validMask, lbl);
      const mtt = summarizeRegion(maps.mtt, roiMaskData, maps.validMask, lbl);
      const tmax = summarizeRegion(maps.tmax, roiMaskData, maps.validMask, lbl);
      const ttp = summarizeRegion(maps.ttp, roiMaskData, maps.validMask, lbl);
      const k2 = maps.k2 ? summarizeRegion(maps.k2, roiMaskData, maps.validMask, lbl) : null;
      rows.push([
        `ROI ${lbl}`,
        rcbv.count,
        fmt(rcbv.median),
        fmt(rcbvNorm.median),
        fmt(rcbf.median),
        fmt(mtt.median),
        fmt(tmax.median),
        fmt(ttp.median),
        k2 ? fmt(k2.median) : '',
      ]);
    }
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}

function formatCurvesCsv(curves) {
  const rows = [['time_sec', 'aif_dr2_s1', 'wbne_dr2_s1', 'whole_brain_dr2_s1', 'whole_brain_signal']];
  for (let i = 0; i < curves.timeSec.length; i += 1) {
    rows.push([
      curves.timeSec[i].toFixed(4),
      curves.aif[i].toFixed(6),
      curves.wbne[i].toFixed(6),
      curves.wholeBrainDr2[i].toFixed(6),
      curves.wholeBrainSignal[i].toFixed(4),
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      deconvolution: { type: 'string' },
      'leakage-correction': { type: 'string' },
      'te-ms': { type: 'string' },
      'tr-sec': { type: 'string' },
      'oi-threshold': { type: 'string' },
      'svd-threshold': { type: 'string' },
      'baseline-mode': { type: 'string' },
      'baseline-start': { type: 'string' },
      'baseline-end': { type: 'string' },
      mask: { type: 'string' },
      'aif-mask': { type: 'string' },
      'mask-threshold-pct': { type: 'string' },
      'aif-voxel-count': { type: 'string' },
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
      throw new Error('Give one 4D DSC-MRI NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const explicitTeMsRaw = values['te-ms'] !== undefined ? numOpt(values['te-ms'], 45, '--te-ms') : null;
    if (explicitTeMsRaw !== null && explicitTeMsRaw < 0) {
      throw new Error(`--te-ms must be >= 0 (0 = auto from sidecar; got ${explicitTeMsRaw}).`);
    }
    const explicitTeMs = explicitTeMsRaw !== null && explicitTeMsRaw > 0 ? explicitTeMsRaw : null;
    const explicitTrSecRaw = values['tr-sec'] !== undefined ? numOpt(values['tr-sec'], 2.0, '--tr-sec') : null;
    if (explicitTrSecRaw !== null && explicitTrSecRaw < 0) {
      throw new Error(`--tr-sec must be >= 0 (0 = auto from sidecar/header; got ${explicitTrSecRaw}).`);
    }
    const explicitTrSec = explicitTrSecRaw !== null && explicitTrSecRaw > 0 ? explicitTrSecRaw : null;
    const oiThreshold = numOpt(values['oi-threshold'], 0.065, '--oi-threshold');
    const svdThreshold = numOpt(values['svd-threshold'], 0.15, '--svd-threshold');
    const baselineStart = numOpt(values['baseline-start'], 1, '--baseline-start');
    const baselineEnd = numOpt(values['baseline-end'], 10, '--baseline-end');
    const maskThresholdPct = numOpt(values['mask-threshold-pct'], 20, '--mask-threshold-pct');
    const aifVoxelCount = numOpt(values['aif-voxel-count'], 8, '--aif-voxel-count');

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames < 12) {
      throw new Error(`Expected 4D DSC-MRI NIfTI with >= 12 frames, got ${vol.frames}.`);
    }

    const sidecar = await readDscSidecar(imgPath);
    const teAssumed = explicitTeMs === null && !sidecar?.teMs;
    const trAssumed = explicitTrSec === null && !sidecar?.trSec && !vol.headerTrSec;
    const teMs = explicitTeMs ?? sidecar?.teMs ?? 45;
    const trSec = explicitTrSec ?? sidecar?.trSec ?? vol.headerTrSec ?? 2.0;
    const cliWarnings = [];
    if (teAssumed) {
      const msg = 'No --te-ms or BIDS sidecar EchoTime found; assumed default 45 ms. Confirm this matches your acquisition.';
      cliWarnings.push(msg);
      console.error(`Warning: ${msg}`);
    }
    if (trAssumed) {
      const msg = 'No --tr-sec, BIDS sidecar RepetitionTime, or NIfTI header TR found; assumed default 2.0 s. Confirm this matches your acquisition.';
      cliWarnings.push(msg);
      console.error(`Warning: ${msg}`);
    }
    const deconvolutionMethod = values.deconvolution ?? 'oSVD';
    const leakageCorrection = values['leakage-correction'] ?? 'bsw';
    const baselineMode = values['baseline-mode'] ?? 'auto';

    let roiMaskData = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'ROI mask');
      roiMaskData = mVol.data;
    }
    let aifMaskData = null;
    if (values['aif-mask']) {
      const aVol = readNifti4d(await readFile(values['aif-mask']), { asFloat64: true });
      assertAlignedCompanion(vol, aVol, 'AIF mask');
      aifMaskData = aVol.data;
    }

    // Per apps/dsc-mri/AGENTS.md: always run full-brain calibration (mask: null) so an ROI mask
    // never distorts brain foreground, auto-AIF, or WBNE rCBV_norm scaling.
    const res = analyzeDscVolume(vol.data, [...vol.dims, vol.frames], {
      deconvolutionMethod,
      leakageCorrection,
      teMs,
      trSec,
      oiThreshold,
      svdThreshold,
      baselineMode,
      baselineStart,
      baselineEnd,
      maskThresholdPct,
      aifVoxelCount,
      mask: null,
      aifMask: aifMaskData,
    });

    const outAbs = resolve(outputDir);
    const maps = [
      ['rcbv', `${stem}_rcbv.nii.gz`, res.maps.rcbv, 'float32', 'DSC-MRI rCBV (mL/100g nominal)'],
      ['rcbv_norm', `${stem}_rcbv_norm.nii.gz`, res.maps.rcbvNorm, 'float32', 'DSC-MRI slab-normalized rCBV'],
      ['rcbf', `${stem}_rcbf.nii.gz`, res.maps.rcbf, 'float32', 'DSC-MRI rCBF (mL/100g/min nominal)'],
      ['mtt', `${stem}_mtt.nii.gz`, res.maps.mtt, 'float32', 'DSC-MRI Mean Transit Time (s)'],
      ['tmax', `${stem}_tmax.nii.gz`, res.maps.tmax, 'float32', 'DSC-MRI Tmax delay (s)'],
      ['ttp', `${stem}_ttp.nii.gz`, res.maps.ttp, 'float32', 'DSC-MRI Time-to-Peak (s)'],
      ['svd_threshold', `${stem}_svd_threshold.nii.gz`, res.maps.svdThreshold, 'float32', 'DSC-MRI SVD truncation threshold'],
      ['aif_mask', `${stem}_aif_mask.nii.gz`, res.maps.aifMask, 'uint8', 'DSC-MRI AIF voxel mask'],
      ['valid_mask', `${stem}_valid_mask.nii.gz`, res.maps.validMask, 'uint8', 'DSC-MRI valid perfusion mask'],
    ];
    if (res.maps.k2) {
      maps.splice(6, 0, ['k2', `${stem}_k2.nii.gz`, res.maps.k2, 'float32', 'DSC-MRI BSW BBB leakage K2 (s^-1)']);
    }

    const plannedPaths = [
      ...maps.map(([, fname]) => join(outAbs, fname)),
      join(outAbs, `${stem}_metrics.csv`),
      join(outAbs, `${stem}_curves.csv`),
      join(outAbs, `${stem}_provenance.json`),
    ];
    if (reportPath && plannedPaths.includes(reportPath)) {
      throw new Error(`--report path ${reportPath} collides with an output artifact path.`);
    }

    await mkdir(outAbs, { recursive: true });
    const artifacts = [];
    for (const [role, filename, arr, kind, desc] of maps) {
      const outPath = join(outAbs, filename);
      const gz = kind === 'uint8'
        ? writeNifti3dUint8Gz(arr, vol.dims, vol.headerTemplate, desc)
        : writeNifti3dFloat32Gz(arr, vol.dims, vol.headerTemplate, desc);
      await writeFile(outPath, gz);
      artifacts.push({ role, path: outPath });
    }

    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, formatMetricsCsv(res.summary, res.maps, roiMaskData), 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const curvesPath = join(outAbs, `${stem}_curves.csv`);
    await writeFile(curvesPath, formatCurvesCsv(res.curves), 'utf8');
    artifacts.push({ role: 'curves', path: curvesPath });

    const provenance = {
      algorithm: `Neurodesk DSC-MRI (${deconvolutionMethod}, ${leakageCorrection})`,
      input: basename(imgPath),
      dims: [...vol.dims, vol.frames],
      parameters: {
        deconvolutionMethod,
        leakageCorrection,
        teMs,
        trSec,
        oiThreshold,
        svdThreshold,
        baselineMode,
        baselineStart,
        baselineEnd,
        maskThresholdPct,
        aifVoxelCount,
      },
      summary: res.summary,
      ...(cliWarnings.length ? { warnings: cliWarnings } : {}),
    };
    const provPath = join(outAbs, `${stem}_provenance.json`);
    await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
    artifacts.push({ role: 'provenance', path: provPath });

    const report = {
      schemaVersion: 1,
      app: 'dsc-mri',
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
