#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeCardiacCine } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
} from '../src/nifti-node.js';

const HELP = `Usage: cardiac-cine CINE_4D.nii[.gz] MASK_4D.nii[.gz] OUTPUT_DIR [options]
       cardiac-cine self-check

4D short-axis cardiac cine MRI ventricular function, myocardial mass, radial wall thickness, and regional sector analysis.

Options:
  --label-convention NAME    standard_lv (default), acdc, mnms, or custom
  --unit-scale MODE          clinical (default) or preclinical
  --heart-rate-bpm N         Optional measured heart rate in bpm for cardiac output
  --lv-label N               Custom LV blood-pool integer label ID (default 2)
  --myo-label N              Custom LV myocardium integer label ID (default 1; 0 if absent)
  --rv-label N               Custom RV blood-pool integer label ID (default 3; 0 if absent)
  --ed-frame VAL             End-diastolic frame index (0-based integer or auto)
  --es-frame VAL             End-systolic frame index (0-based integer or auto)
  --frame-duration-ms N      Optional explicit frame duration in ms for PER/PFR
  --bsa-m2 N                 Optional body surface area in m^2 for BSA indexing
  --myocardial-density N     Myocardial density in g/mL (default 1.05)
  --slice-order MODE         auto (default), apex_to_base, or base_to_apex
  --anatomical-aha MODE      off (default) or on
  --septal-angle-deg N       Optional septal angle in degrees (from +i toward +j)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set(['--septal-angle-deg']);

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

function numOpt(raw, def, name) {
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} must be a finite number (got empty string).`);
  const v = Number(trimmed);
  if (!Number.isFinite(v)) throw new Error(`${name} must be finite (got "${raw}").`);
  return v;
}

function intOpt(raw, def, name) {
  const v = numOpt(raw, def, name);
  if (!Number.isInteger(v)) throw new Error(`${name} must be an integer (got "${raw}").`);
  return v;
}

function frameOpt(raw, name) {
  if (raw === undefined) return 'auto';
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} must be "auto" or a non-negative integer (got empty string).`);
  if (trimmed === 'auto') return 'auto';
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be "auto" or a non-negative integer (got "${raw}").`);
  return String(n);
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function makeSyntheticMask4d(nx, ny, nz, nt) {
  const nSlice = nx * ny;
  const nVol = nSlice * nz;
  const mask = new Uint16Array(nVol * nt);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  for (let t = 0; t < nt; t += 1) {
    // Frame 0 = ED (rEndo=6, rEpi=9), Frame 1 = ES (rEndo=4, rEpi=8)
    const rEndo = t === 0 ? 6 : 4;
    const rEpi = t === 0 ? 9 : 8;
    for (let z = 0; z < nz; z += 1) {
      const off = t * nVol + z * nSlice;
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const r = Math.hypot(x - cx, y - cy);
          if (r <= rEndo) mask[off + y * nx + x] = 2; // standard_lv LV
          else if (r <= rEpi) mask[off + y * nx + x] = 1; // standard_lv MYO
        }
      }
    }
  }
  return mask;
}

function runSelfCheck() {
  const nx = 24;
  const ny = 24;
  const nz = 4;
  const nt = 2;
  const maskData = makeSyntheticMask4d(nx, ny, nz, nt);
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 8, 0],
    [0, 0, 0, 1],
  ];
  const res = analyzeCardiacCine({
    maskData,
    dims: [nx, ny, nz, nt],
    affine,
    labelConvention: 'standard_lv',
    unitScale: 'clinical',
  });
  const ef = res.global.efPct;
  // Approximate circular area ratio: 1 - (4/6)^2 ~ 55.6% (discrete grid ~ 50-62%)
  if (!(ef > 45 && ef < 65 && res.global.edFrame === 0 && res.global.esFrame === 1)) {
    throw new Error(`Cardiac Cine self-check failed (got EF=${ef}%, ED=${res.global.edFrame}, ES=${res.global.esFrame})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckEfPct: Number(ef.toFixed(4)),
    selfCheckEdWallMm: Number(res.mechanics.meanEdWallThicknessMm.toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(process.argv.slice(2)),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'label-convention': { type: 'string' },
      'unit-scale': { type: 'string' },
      'heart-rate-bpm': { type: 'string' },
      'lv-label': { type: 'string' },
      'myo-label': { type: 'string' },
      'rv-label': { type: 'string' },
      'ed-frame': { type: 'string' },
      'es-frame': { type: 'string' },
      'frame-duration-ms': { type: 'string' },
      'bsa-m2': { type: 'string' },
      'myocardial-density': { type: 'string' },
      'slice-order': { type: 'string' },
      'anatomical-aha': { type: 'string' },
      'septal-angle-deg': { type: 'string' },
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
  if (positionals.length !== 3) {
    console.error('Error: expected CINE_4D.nii[.gz] MASK_4D.nii[.gz] OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const cinePath = resolve(positionals[0]);
  const maskPath = resolve(positionals[1]);
  const outputDir = resolve(positionals[2]);
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const labelConvention = values['label-convention'] ?? 'standard_lv';
  if (!['standard_lv', 'acdc', 'mnms', 'custom'].includes(labelConvention)) {
    throw new Error(`Unsupported --label-convention "${labelConvention}".`);
  }
  const unitScale = values['unit-scale'] ?? 'clinical';
  if (unitScale !== 'clinical' && unitScale !== 'preclinical') {
    throw new Error(`--unit-scale must be "clinical" or "preclinical" (got "${unitScale}").`);
  }
  const heartRateBpm = values['heart-rate-bpm'] === undefined ? '' : String(numOpt(values['heart-rate-bpm'], 0, '--heart-rate-bpm'));
  const lvLabel = intOpt(values['lv-label'], 2, '--lv-label');
  const myoLabel = intOpt(values['myo-label'], 1, '--myo-label');
  const rvLabel = intOpt(values['rv-label'], 3, '--rv-label');
  const edFrame = frameOpt(values['ed-frame'], '--ed-frame');
  const esFrame = frameOpt(values['es-frame'], '--es-frame');
  const frameDurationMs = values['frame-duration-ms'] === undefined ? '' : String(numOpt(values['frame-duration-ms'], 0, '--frame-duration-ms'));
  const bsaM2 = values['bsa-m2'] === undefined ? '' : String(numOpt(values['bsa-m2'], 0, '--bsa-m2'));
  const myocardialDensity = numOpt(values['myocardial-density'], 1.05, '--myocardial-density');
  const sliceOrder = values['slice-order'] ?? 'auto';
  if (!['auto', 'apex_to_base', 'base_to_apex'].includes(sliceOrder)) {
    throw new Error(`Unsupported --slice-order "${sliceOrder}".`);
  }
  const anatomicalAhaStr = values['anatomical-aha'] ?? 'off';
  if (anatomicalAhaStr !== 'off' && anatomicalAhaStr !== 'on') {
    throw new Error(`--anatomical-aha must be "off" or "on" (got "${anatomicalAhaStr}").`);
  }
  const anatomicalAha = anatomicalAhaStr === 'on';
  const septalAngleDeg = values['septal-angle-deg'] === undefined ? '' : String(numOpt(values['septal-angle-deg'], 0, '--septal-angle-deg'));

  const cineVol = readNifti4d(await readFile(cinePath));
  if (cineVol.frames < 2) {
    throw new Error(`Expected a 4D cardiac cine volume with at least 2 frames (got ${cineVol.frames}).`);
  }
  const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true });
  assertAlignedCompanion(cineVol, maskVol, 'Segmentation mask', { allowFrames: 'match' });
  const maskData = validateIntegerLabels(maskVol.data, 'Segmentation mask');
  const ioWarnings = [];
  if (cineVol.assumedMillimetres) {
    ioWarnings.push('Cine header did not declare spatial units (xyzt_units=0); assumed millimetres.');
  }
  if (maskVol.assumedMillimetres) {
    ioWarnings.push('Mask header did not declare spatial units (xyzt_units=0); assumed millimetres.');
  }

  const stem = stripNiftiExt(basename(cinePath));
  const planned = [
    join(outputDir, `${stem}_ed_segmentation.nii.gz`),
    join(outputDir, `${stem}_wall_thickness_ed.nii.gz`),
    join(outputDir, `${stem}_wall_thickness_es.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_slices.csv`),
    join(outputDir, `${stem}_sectors.csv`),
    join(outputDir, `${stem}_time_volume.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  await assertSafeReportPath(reportPath, [cinePath, maskPath], planned);

  const dtSeconds = cineVol.headerTrSec ?? maskVol.headerTrSec ?? null;
  const res = analyzeCardiacCine({
    maskData,
    dims: [cineVol.dims[0], cineVol.dims[1], cineVol.dims[2], cineVol.frames],
    affine: cineVol.affine,
    dtSeconds,
    labelConvention,
    unitScale,
    heartRateBpm,
    lvLabel,
    myoLabel,
    rvLabel,
    edFrame,
    esFrame,
    frameDurationMs,
    bsaM2,
    myocardialDensity,
    sliceOrder,
    anatomicalAha,
    septalAngleDeg,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];

  const nVol = cineVol.dims[0] * cineVol.dims[1] * cineVol.dims[2];
  const edOffset = res.global.edFrame * nVol;
  const edSegSlice = maskData.subarray(edOffset, edOffset + nVol);
  const edSegPath = join(outputDir, `${stem}_ed_segmentation.nii.gz`);
  await writeFile(edSegPath, writeNifti3dLabelGz(edSegSlice, cineVol.dims, cineVol.headerTemplate, 'Cardiac Cine ED segmentation'));
  files.push(edSegPath);
  artifacts.push({ role: 'ed_segmentation', path: edSegPath, mediaType: 'application/x-nifti' });

  if (res.wallThicknessEdVolume) {
    const wtEdPath = join(outputDir, `${stem}_wall_thickness_ed.nii.gz`);
    await writeFile(wtEdPath, writeNifti3dFloat32Gz(res.wallThicknessEdVolume, cineVol.dims, cineVol.headerTemplate, 'Cardiac Cine ED wall thickness (mm)'));
    files.push(wtEdPath);
    artifacts.push({ role: 'wall_thickness_ed', path: wtEdPath, mediaType: 'application/x-nifti' });
  }
  if (res.wallThicknessEsVolume) {
    const wtEsPath = join(outputDir, `${stem}_wall_thickness_es.nii.gz`);
    await writeFile(wtEsPath, writeNifti3dFloat32Gz(res.wallThicknessEsVolume, cineVol.dims, cineVol.headerTemplate, 'Cardiac Cine ES wall thickness (mm)'));
    files.push(wtEsPath);
    artifacts.push({ role: 'wall_thickness_es', path: wtEsPath, mediaType: 'application/x-nifti' });
  }

  const g = res.global;
  const m = res.mechanics;
  const pre = unitScale === 'preclinical';
  const scale = pre ? 1000 : 1;
  const volUnit = pre ? 'uL' : 'mL';
  const volKey = pre ? 'ul' : 'ml';
  const massUnit = pre ? 'mg' : 'g';
  const massKey = pre ? 'mg' : 'g';
  const coUnit = pre ? 'mL/min' : 'L/min';
  const coKey = pre ? 'ml_min' : 'l_min';
  const sc = (v) => (typeof v === 'number' && Number.isFinite(v) ? v * scale : null);
  const metricRows = [
    'metric,value,unit',
    `ed_frame,${g.edFrame},index`,
    `es_frame,${g.esFrame},index`,
    `edv_${volKey},${fmt(sc(g.edvMl))},${volUnit}`,
    `esv_${volKey},${fmt(sc(g.esvMl))},${volUnit}`,
    `sv_${volKey},${fmt(sc(g.svMl))},${volUnit}`,
    `ef_pct,${fmt(g.efPct)},%`,
    `myo_mass_ed_${massKey},${fmt(sc(g.myoMassEdG))},${massUnit}`,
    `myo_mass_es_${massKey},${fmt(sc(g.myoMassEsG))},${massUnit}`,
    `myo_mass_diff_pct,${fmt(g.myoMassDiffPct)},%`,
    `mvr_g_ml,${fmt(g.mvrGMl)},g/mL`,
    `heart_rate_bpm,${fmt(g.heartRateBpm, 2)},bpm`,
    `cardiac_output_${coKey},${fmt(pre ? g.cardiacOutputMlMin : g.cardiacOutputLMin)},${coUnit}`,
    `mean_ed_wall_thickness_mm,${fmt(m.meanEdWallThicknessMm)},mm`,
    `mean_es_wall_thickness_mm,${fmt(m.meanEsWallThicknessMm)},mm`,
    `wall_thickening_pct,${fmt(m.wallThickeningPct)},%`,
    `endo_equiv_radius_change_pct,${fmt(m.endoEquivRadiusChangePct)},%`,
    `mid_equiv_radius_change_pct,${fmt(m.midEquivRadiusChangePct)},%`,
    `per_${volKey}_s,${fmt(sc(res.dynamics.perMlS))},${volUnit}/s`,
    `pfr_${volKey}_s,${fmt(sc(res.dynamics.pfrMlS))},${volUnit}/s`,
  ];
  if (res.rv) {
    metricRows.push(
      `rv_edv_${volKey},${fmt(sc(res.rv.edvMl))},${volUnit}`,
      `rv_esv_${volKey},${fmt(sc(res.rv.esvMl))},${volUnit}`,
      `rv_sv_${volKey},${fmt(sc(res.rv.svMl))},${volUnit}`,
      `rv_ef_pct,${fmt(res.rv.efPct)},%`,
    );
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const sliceRows = [
    'slice,level,ed_lv_voxels,es_lv_voxels,ed_lv_area_mm2,es_lv_area_mm2,ed_lv_vol_ml,es_lv_vol_ml,ed_wall_mm,es_wall_mm,wall_thickening_pct,endo_radius_change_pct,mid_radius_change_pct',
  ];
  for (const s of res.slices) {
    sliceRows.push([
      s.slice,
      `"${String(s.level).replace(/"/g, '""')}"`,
      s.edLvVoxels,
      s.esLvVoxels,
      fmt(s.edLvAreaMm2, 4),
      fmt(s.esLvAreaMm2, 4),
      fmt(s.edLvVolumeMl),
      fmt(s.esLvVolumeMl),
      fmt(s.edWallThicknessMm),
      fmt(s.esWallThicknessMm),
      fmt(s.wallThickeningPct),
      fmt(s.endoEquivRadiusChangePct),
      fmt(s.midEquivRadiusChangePct),
    ].join(','));
  }
  const slicesPath = join(outputDir, `${stem}_slices.csv`);
  await writeFile(slicesPath, `${sliceRows.join('\n')}\n`, 'utf8');
  files.push(slicesPath);
  artifacts.push({ role: 'slices', path: slicesPath, mediaType: 'text/csv' });

  const sectorRows = ['segment_id,level,label,angle_range_deg,ed_wall_mm,es_wall_mm,wall_thickening_pct,ed_ray_count,es_ray_count'];
  for (const sec of res.sectors) {
    sectorRows.push([
      sec.segmentId,
      `"${String(sec.level).replace(/"/g, '""')}"`,
      `"${String(sec.label).replace(/"/g, '""')}"`,
      `"${String(sec.angleRangeDeg).replace(/"/g, '""')}"`,
      fmt(sec.edWallThicknessMm),
      fmt(sec.esWallThicknessMm),
      fmt(sec.wallThickeningPct),
      sec.edRayCount ?? 0,
      sec.esRayCount ?? 0,
    ].join(','));
  }
  const sectorsPath = join(outputDir, `${stem}_sectors.csv`);
  await writeFile(sectorsPath, `${sectorRows.join('\n')}\n`, 'utf8');
  files.push(sectorsPath);
  artifacts.push({ role: 'sectors', path: sectorsPath, mediaType: 'text/csv' });

  const tvRows = ['frame,lv_voxels,myo_voxels,rv_voxels,lv_vol_ml,myo_vol_ml,myo_mass_g,rv_vol_ml'];
  for (const f of res.timeVolume) {
    tvRows.push([
      f.frame,
      f.lvVoxels,
      f.myoVoxels,
      f.rvVoxels,
      fmt(f.lvVolumeMl),
      fmt(f.myoVolumeMl),
      fmt(f.myoMassG),
      fmt(f.rvVolumeMl),
    ].join(','));
  }
  const tvPath = join(outputDir, `${stem}_time_volume.csv`);
  await writeFile(tvPath, `${tvRows.join('\n')}\n`, 'utf8');
  files.push(tvPath);
  artifacts.push({ role: 'time_volume', path: tvPath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'cardiac-cine',
    unitScale,
    inputs: {
      cine: basename(cinePath),
      mask: basename(maskPath),
    },
    geometry: {
      ...res.provenance,
      assumedMillimetres: ioWarnings.length > 0,
    },
    global: res.global,
    rv: res.rv,
    dynamics: res.dynamics,
    mechanics: res.mechanics,
    warnings: [...ioWarnings, ...res.warnings],
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = {
    schemaVersion: 1,
    app: 'cardiac-cine',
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
