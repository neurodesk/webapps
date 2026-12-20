#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeTumorKinetics } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: tumor-kinetics MASK_1.nii[.gz] MASK_2.nii[.gz] [MASK_N.nii[.gz] ...] OUTPUT_DIR --timepoints LIST [options]
       tumor-kinetics MASK_4D.nii[.gz] OUTPUT_DIR --timepoints LIST [options]
       tumor-kinetics self-check

Longitudinal tumor volumetry, threshold-derived RECIST 1.1 / RANO-BM / RANO 2.0 tracking, nonlinear growth kinetics, and spatial change mapping.

Options:
  --timepoints LIST          Strictly increasing comma/space-separated visit times (required)
  --time-unit UNIT           days (default) or weeks
  --target-labels LIST       all (default) or comma-separated positive integer label IDs
  --min-measurable-mm N      Minimum measurable lesion diameter in mm (default 10)
  --max-targets N            Maximum number of tracked target lesions (default 5)
  --reference FILE           Optional aligned 3D anatomical reference NIfTI (provenance)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set(['--timepoints', '--min-measurable-mm', '--max-targets']);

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

function optPath(raw, name) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} path must not be empty.`);
  return resolve(trimmed);
}

function numOpt(raw, def, name) {
  if (raw === undefined) return def;
  return parseStrictDecimal(raw, name);
}

function intOpt(raw, def, name) {
  const v = numOpt(raw, def, name);
  if (!Number.isInteger(v)) throw new Error(`${name} must be an integer (got "${raw}").`);
  return v;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function makeSphereMask([nx, ny, nz], radius) {
  const out = new Uint16Array(nx * ny * nz);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const cz = (nz - 1) / 2;
  const r2 = radius * radius;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2;
        if (d2 <= r2) out[z * nx * ny + y * nx + x] = 1;
      }
    }
  }
  return out;
}

function runSelfCheck() {
  const shape = [24, 24, 24];
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const frames = [makeSphereMask(shape, 6), makeSphereMask(shape, 7.5), makeSphereMask(shape, 9)];
  const res = analyzeTumorKinetics(frames, shape, affine, {
    timepoints: '0,60,120',
    timeUnit: 'days',
    targetLabels: '1',
    minMeasurableMm: 10,
    maxTargets: 5,
  });
  if (res.response.summary.recist1d.finalResponse !== 'PD' || !(res.kinetics.endpoint.sgrPctPerDay > 0)) {
    throw new Error(`Tumor Kinetics self-check failed (final=${res.response.summary.recist1d.finalResponse})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckFinalRecist: res.response.summary.recist1d.finalResponse,
    selfCheckSgrPctPerDay: Number(res.kinetics.endpoint.sgrPctPerDay.toFixed(4)),
  };
}

try {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === 'self-check') {
    if (rawArgv.length !== 1) throw new Error('self-check accepts no options or extra arguments.');
    console.log(JSON.stringify(runSelfCheck(), null, 2));
    process.exit(0);
  }
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(rawArgv),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      timepoints: { type: 'string' },
      'time-unit': { type: 'string' },
      'target-labels': { type: 'string' },
      'min-measurable-mm': { type: 'string' },
      'max-targets': { type: 'string' },
      reference: { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(0);
  }
  if (positionals[0] === 'self-check') {
    throw new Error('self-check accepts no options or extra arguments.');
  }
  if (positionals.length < 2) {
    console.error('Error: expected MASK_1.nii[.gz] [MASK_2.nii[.gz] ...] OUTPUT_DIR --timepoints LIST');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const outputDir = resolve(positionals[positionals.length - 1]);
  const maskPaths = positionals.slice(0, -1).map((p) => resolve(p));
  const refPath = optPath(values.reference, '--reference');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const timeUnit = values['time-unit'] ?? 'days';
  if (timeUnit !== 'days' && timeUnit !== 'weeks') {
    throw new Error(`--time-unit must be "days" or "weeks" (got "${timeUnit}").`);
  }
  const targetLabels = values['target-labels'] ?? 'all';
  const minMeasurableMm = numOpt(values['min-measurable-mm'], 10, '--min-measurable-mm');
  if (minMeasurableMm < 0) throw new Error(`--min-measurable-mm must be >= 0 (got ${minMeasurableMm}).`);
  const maxTargets = intOpt(values['max-targets'], 5, '--max-targets');
  if (maxTargets < 1 || maxTargets > 5) throw new Error(`--max-targets must be an integer in 1..5 (got ${maxTargets}).`);
  if (values.timepoints === undefined || !String(values.timepoints).trim()) {
    throw new Error('--timepoints is required (strictly increasing list matching mask frames).');
  }

  const firstVol = readNifti4d(await readFile(maskPaths[0]), { asFloat64: true });
  const maskFrames = [];
  if (maskPaths.length === 1) {
    if (firstVol.frames < 2) {
      throw new Error('Provide at least two 3D mask files or one 4D mask NIfTI with >= 2 frames.');
    }
    const nVol = firstVol.dims[0] * firstVol.dims[1] * firstVol.dims[2];
    const allLabels = validateIntegerLabels(firstVol.data, '4D tumor mask');
    for (let t = 0; t < firstVol.frames; t += 1) {
      maskFrames.push(allLabels.subarray(t * nVol, (t + 1) * nVol));
    }
  } else {
    if (firstVol.frames !== 1) {
      throw new Error(`Expected 3D masks when multiple mask files are provided (first file has ${firstVol.frames} frames).`);
    }
    maskFrames.push(validateIntegerLabels(firstVol.data, 'Mask 1'));
    for (let i = 1; i < maskPaths.length; i += 1) {
      const vol = readNifti4d(await readFile(maskPaths[i]), { asFloat64: true });
      assertAlignedCompanion(firstVol, vol, `Mask ${i + 1}`, { allowFrames: '3d' });
      maskFrames.push(validateIntegerLabels(vol.data, `Mask ${i + 1}`));
    }
  }

  if (refPath) {
    const refVol = readNifti4d(await readFile(refPath));
    assertAlignedCompanion(firstVol, refVol, 'Reference volume', { allowFrames: '3d' });
  }

  const stem = stripNiftiExt(basename(maskPaths[0]));
  const planned = [
    join(outputDir, `${stem}_change_map.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_visits.csv`),
    join(outputDir, `${stem}_compartments.csv`),
    join(outputDir, `${stem}_kinetics.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  await assertSafeReportPath(reportPath, [...maskPaths, refPath], planned);

  const res = analyzeTumorKinetics(maskFrames, firstVol.dims, firstVol.affine, {
    timepoints: values.timepoints,
    timeUnit,
    targetLabels,
    minMeasurableMm,
    maxTargets,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];

  const changeMapPath = join(outputDir, `${stem}_change_map.nii.gz`);
  await writeFile(changeMapPath, writeNifti3dUint8Gz(res.changeMap, firstVol.dims, firstVol.headerTemplate, 'Tumor change map (1=pers,2=exp,3=reg)'));
  files.push(changeMapPath);
  artifacts.push({ role: 'change_map', path: changeMapPath, mediaType: 'application/x-nifti' });

  const sum = res.response.summary;
  const kin = res.kinetics;
  const sp = res.spatial;
  const metricRows = [
    'metric,value,unit',
    `visits,${res.response.visits.length},count`,
    `total_days,${fmt(kin.endpoint.totalDays, 3)},days`,
    `baseline_volume_ml,${fmt(sp.baselineVolumeMl)},mL`,
    `final_volume_ml,${fmt(sp.finalVolumeMl)},mL`,
    `net_volume_change_ml,${fmt(sp.netVolumeChangeMl)},mL`,
    `net_volume_change_pct,${fmt(sp.netVolumeChangePct, 3)},%`,
    `recist_1d_final,${sum.recist1d.finalResponse},category`,
    `recist_1d_best,${sum.recist1d.bestResponseBeforePd},category`,
    `rano_2d_final,${sum.rano2d.finalResponse},category`,
    `volumetric_target_final,${sum.volumetricTarget.finalResponse},category`,
    `volumetric_total_final,${sum.volumetricTotal.finalResponse},category`,
    `endpoint_sgr_pct_per_day,${fmt(kin.endpoint.sgrPctPerDay)},%/day`,
    `endpoint_vdt_days,${fmt(kin.endpoint.vdtDays, 3)},days`,
    `endpoint_halving_days,${fmt(kin.endpoint.halvingTimeDays, 3)},days`,
    `selected_growth_model,${kin.modelSelection.selectedModel ?? ''},model`,
    `delta_bic,${fmt(kin.modelSelection.deltaBic, 4)},BIC`,
    `dice,${fmt(sp.dice)},ratio`,
    `jaccard,${fmt(sp.jaccard)},ratio`,
    `centroid_shift_mm,${fmt(sp.centroidShiftMm, 4)},mm`,
    `persistent_volume_ml,${fmt(sp.persistentVolumeMl)},mL`,
    `expanded_volume_ml,${fmt(sp.expandedVolumeMl)},mL`,
    `regressed_volume_ml,${fmt(sp.regressedVolumeMl)},mL`,
  ];
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const visitRows = [
    'visit_index,day,total_components,total_voxels,total_volume_ml,tracked_target_volume_ml,sum_1d_mm,sum_2d_mm2,pct_1d_base,pct_2d_base,pct_vol_total_base,recist_1d,rano_2d,vol_target,vol_total',
  ];
  for (const v of res.response.visits) {
    visitRows.push([
      v.visitIndex,
      fmt(v.day, 3),
      v.totalComponentCount,
      v.totalMaskVoxels,
      fmt(v.totalMaskVolumeMl),
      fmt(v.trackedTargetVolumeMl),
      fmt(v.sum1dMm, 4),
      fmt(v.sum2dMm2, 4),
      fmt(v.pctChange1dBase, 3),
      fmt(v.pctChange2dBase, 3),
      fmt(v.pctChangeVolTotalBase, 3),
      v.recistCategory,
      v.rano2dCategory,
      v.volTargetCategory,
      v.volTotalCategory,
    ].join(','));
  }
  const visitsPath = join(outputDir, `${stem}_visits.csv`);
  await writeFile(visitsPath, `${visitRows.join('\n')}\n`, 'utf8');
  files.push(visitsPath);
  artifacts.push({ role: 'visits', path: visitsPath, mediaType: 'text/csv' });

  const compRows = ['label,visit_index,day,voxels,volume_ml'];
  for (const c of res.compartments) {
    for (let t = 0; t < res.timepoints.days.length; t += 1) {
      compRows.push([c.label, t, fmt(res.timepoints.days[t], 3), c.voxelCounts[t], fmt(c.volumesMl[t])].join(','));
    }
  }
  const compPath = join(outputDir, `${stem}_compartments.csv`);
  await writeFile(compPath, `${compRows.join('\n')}\n`, 'utf8');
  files.push(compPath);
  artifacts.push({ role: 'compartments', path: compPath, mediaType: 'text/csv' });

  const kinRows = ['model,eligible,converged,identifiable,r2,rmse,bic,selected'];
  for (const name of ['exponential', 'gompertz', 'logistic']) {
    const m = kin.models[name];
    kinRows.push([
      name,
      Boolean(m?.eligible),
      Boolean(m?.converged),
      Boolean(m?.identifiable),
      fmt(m?.r2),
      fmt(m?.rmse),
      fmt(m?.bic, 4),
      kin.modelSelection.selectedModel === name,
    ].join(','));
  }
  const kinPath = join(outputDir, `${stem}_kinetics.csv`);
  await writeFile(kinPath, `${kinRows.join('\n')}\n`, 'utf8');
  files.push(kinPath);
  artifacts.push({ role: 'kinetics', path: kinPath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'tumor-kinetics',
    inputs: {
      masks: maskPaths.map((p) => basename(p)),
      reference: refPath ? basename(refPath) : null,
    },
    geometry: res.geometry,
    timepoints: res.timepoints,
    targetLabels: res.targetLabels,
    presentLabels: res.presentLabels,
    responseSummary: res.response.summary,
    kinetics: {
      endpoint: res.kinetics.endpoint,
      modelSelection: res.kinetics.modelSelection,
    },
    spatial: res.spatial,
    warnings: res.warnings,
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = { output: outputDir, files, artifacts, provenance };
  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
