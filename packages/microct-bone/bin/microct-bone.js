#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeMicroCtBone } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: microct-bone IMAGE_3D.nii[.gz] OUTPUT_DIR [options]
       microct-bone self-check

3D Micro-CT trabecular and cortical bone morphometry (Bouxsein 2010, Hildebrand-Ruegsegger 1997, Odgaard-Gundersen 1993).

Options:
  --mask FILE                     Optional 3D VOI mask NIfTI
  --analysis-mode MODE            trabecular (default) or cortical
  --threshold-mode MODE           auto (default), otsu, or manual
  --threshold-value N             Manual intensity threshold (default 0)
  --remove-floating-islands MODE  off (default) or on
  --slice-axis AXIS               z (default), y, or x (cortical mode)
  --report FILE                   Write structured JSON artifact report
  -h, --help                      Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set(['--threshold-value']);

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

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function makeSlabVolume([nx, ny, nz], thickZ) {
  const data = new Uint8Array(nx * ny * nz);
  const z0 = Math.floor((nz - thickZ) / 2);
  for (let z = z0; z < z0 + thickZ; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) data[z * nx * ny + y * nx + x] = 1;
    }
  }
  return data;
}

function runSelfCheck() {
  const dims = [16, 16, 16];
  const data = makeSlabVolume(dims, 4); // 4-voxel slab at 0.02 mm/vox = 0.08 mm thick, BV/TV = 25%
  const affine = [
    [0.02, 0, 0, 0],
    [0, 0.02, 0, 0],
    [0, 0, 0.02, 0],
    [0, 0, 0, 1],
  ];
  const res = analyzeMicroCtBone({
    data,
    dims,
    affine,
    analysisMode: 'trabecular',
    thresholdMode: 'auto',
  });
  const bvTv = res.summary.bvTvPct;
  const tbTh = res.summary.tbThMm.mean;
  if (!(Math.abs(bvTv - 25.0) < 1e-4 && Math.abs(tbTh - 0.08) < 0.01)) {
    throw new Error(`Micro-CT Bone self-check failed (BV/TV=${bvTv}%, Tb.Th=${tbTh} mm)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckBvTvPct: Number(bvTv.toFixed(4)),
    selfCheckTbThMm: Number(tbTh.toFixed(5)),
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
      mask: { type: 'string' },
      'analysis-mode': { type: 'string' },
      'threshold-mode': { type: 'string' },
      'threshold-value': { type: 'string' },
      'remove-floating-islands': { type: 'string' },
      'slice-axis': { type: 'string' },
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
  if (positionals.length !== 2) {
    console.error('Error: expected IMAGE_3D.nii[.gz] OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const imagePath = resolve(positionals[0]);
  const outputDir = resolve(positionals[1]);
  const maskPath = optPath(values.mask, '--mask');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const analysisMode = values['analysis-mode'] ?? 'trabecular';
  if (!['trabecular', 'cortical'].includes(analysisMode)) {
    throw new Error(`Unsupported --analysis-mode "${analysisMode}". Choose: trabecular, cortical.`);
  }
  const thresholdMode = values['threshold-mode'] ?? 'auto';
  if (!['auto', 'otsu', 'manual'].includes(thresholdMode)) {
    throw new Error(`Unsupported --threshold-mode "${thresholdMode}". Choose: auto, otsu, manual.`);
  }
  const thresholdValue = numOpt(values['threshold-value'], 0, '--threshold-value');
  const removeFloatingIslands = values['remove-floating-islands'] ?? 'off';
  if (!['off', 'on'].includes(removeFloatingIslands)) {
    throw new Error(`--remove-floating-islands must be "off" or "on" (got "${removeFloatingIslands}").`);
  }
  const sliceAxis = values['slice-axis'] ?? 'z';
  if (!['z', 'y', 'x'].includes(sliceAxis)) {
    throw new Error(`--slice-axis must be "z", "y", or "x" (got "${sliceAxis}").`);
  }

  const imgVol = readNifti4d(await readFile(imagePath));
  if (imgVol.frames !== 1) {
    throw new Error(`Micro-CT Bone requires a 3D volume (got ${imgVol.frames} frames).`);
  }

  let voiMask = null;
  if (maskPath) {
    const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
    assertAlignedCompanion(imgVol, maskVol, 'VOI mask', { allowFrames: '3d' });
    voiMask = validateIntegerLabels(maskVol.data, 'VOI mask');
  }

  const stem = stripNiftiExt(basename(imagePath));
  const planned = [
    join(outputDir, `${stem}_bone_mask.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  if (analysisMode === 'trabecular') {
    planned.push(join(outputDir, `${stem}_tb_th_mm.nii.gz`), join(outputDir, `${stem}_tb_sp_mm.nii.gz`));
  } else {
    planned.push(join(outputDir, `${stem}_ct_th_mm.nii.gz`), join(outputDir, `${stem}_slices.csv`));
  }
  await assertSafeReportPath(reportPath, [imagePath, maskPath], planned);

  const res = analyzeMicroCtBone({
    data: imgVol.data,
    dims: imgVol.dims,
    affine: imgVol.affine,
    voiMask,
    analysisMode,
    thresholdMode,
    thresholdValue,
    removeFloatingIslands,
    sliceAxis,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];

  const boneMaskPath = join(outputDir, `${stem}_bone_mask.nii.gz`);
  await writeFile(boneMaskPath, writeNifti3dUint8Gz(res.maps.boneMask, imgVol.dims, imgVol.headerTemplate, 'Micro-CT Bone mask'));
  files.push(boneMaskPath);
  artifacts.push({ role: 'bone_mask', path: boneMaskPath, mediaType: 'application/x-nifti' });

  const addFloat = async (role, arr, descrip) => {
    if (!arr) return;
    const outPath = join(outputDir, `${stem}_${role}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, imgVol.dims, imgVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };
  await addFloat('tb_th_mm', res.maps.tbThMm, 'Trabecular thickness Tb.Th (mm)');
  await addFloat('tb_sp_mm', res.maps.tbSpMm, 'Trabecular separation Tb.Sp (mm)');
  await addFloat('ct_th_mm', res.maps.ctThMm, 'Cortical thickness Ct.Th (mm)');

  const s = res.summary;
  const metricRows = ['metric,value,unit'];
  if (res.analysisMode === 'trabecular') {
    metricRows.push(
      `tv_mm3,${fmt(s.tvMm3)},mm^3`,
      `bv_mm3,${fmt(s.bvMm3)},mm^3`,
      `bv_tv_pct,${fmt(s.bvTvPct, 4)},%`,
      `bs_mm2,${fmt(s.bsMm2)},mm^2`,
      `bs_bv_mm_inv,${fmt(s.bsBvMmInv)},1/mm`,
      `bs_tv_mm_inv,${fmt(s.bsTvMmInv)},1/mm`,
      `tb_th_mean_mm,${fmt(s.tbThMm?.mean)},mm`,
      `tb_th_sd_mm,${fmt(s.tbThMm?.sd)},mm`,
      `tb_th_median_mm,${fmt(s.tbThMm?.median)},mm`,
      `tb_sp_mean_mm,${fmt(s.tbSpMm?.mean)},mm`,
      `tb_sp_sd_mm,${fmt(s.tbSpMm?.sd)},mm`,
      `tb_sp_median_mm,${fmt(s.tbSpMm?.median)},mm`,
      `tb_n_spacing_mm_inv,${fmt(s.tbNSpacingMmInv)},1/mm`,
      `tb_n_plate_mm_inv,${fmt(s.tbNPlateMmInv)},1/mm`,
      `conn_d_bonej_mm_inv3,${fmt(s.connectivity?.connDBoneJ)},1/mm^3`,
      `conn_d_odgaard_mm_inv3,${fmt(s.connectivity?.connDOdgaard)},1/mm^3`,
      `euler_chi_raw,${fmt(s.connectivity?.chiRaw, 2)},count`,
      `euler_chi_edge,${fmt(s.connectivity?.chiEdgeCorrected, 4)},count`,
      `betti_0,${fmt(s.connectivity?.beta0, 0)},count`,
      `betti_1_raw,${fmt(s.connectivity?.beta1Raw, 0)},count`,
      `betti_2,${fmt(s.connectivity?.beta2, 0)},count`,
    );
  } else {
    metricRows.push(
      `tv_mm3,${fmt(s.tvMm3)},mm^3`,
      `bv_mm3,${fmt(s.bvMm3)},mm^3`,
      `bv_tv_pct,${fmt(s.bvTvPct, 4)},%`,
      `ct_th_mean_mm,${fmt(s.ctThMm?.mean)},mm`,
      `ct_th_sd_mm,${fmt(s.ctThMm?.sd)},mm`,
      `ct_th_median_mm,${fmt(s.ctThMm?.median)},mm`,
      `ct_ar_mean_mm2,${fmt(s.ctArMeanMm2)},mm^2`,
      `tt_ar_mean_mm2,${fmt(s.ttArMeanMm2)},mm^2`,
      `ma_ar_mean_mm2,${fmt(s.maArMeanMm2)},mm^2`,
      `ct_ar_tt_ar_pct,${fmt(s.ctArOverTtArMeanPct, 4)},%`,
      `closed_ct_po_pct,${fmt(s.closedCtPoMeanPct, 4)},%`,
      `imax_mean_mm4,${fmt(s.imaxMeanMm4)},mm^4`,
      `imin_mean_mm4,${fmt(s.iminMeanMm4)},mm^4`,
      `j_mean_mm4,${fmt(s.jMeanMm4)},mm^4`,
    );
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  if (Array.isArray(res.sliceRecords)) {
    const sliceRows = ['slice,ct_ar_mm2,tt_ar_mm2,ma_ar_mm2,ct_ar_tt_ar_pct,closed_ct_po_pct,imax_mm4,imin_mm4,j_mm4,intact_ring'];
    for (const r of res.sliceRecords) {
      sliceRows.push([
        r.slice,
        fmt(r.ctArMm2),
        fmt(r.ttArMm2),
        fmt(r.maArMm2),
        fmt(r.ctArOverTtArPct, 4),
        fmt(r.closedCtPoPct, 4),
        fmt(r.imaxMm4),
        fmt(r.iminMm4),
        fmt(r.jMm4),
        Boolean(r.intactRing),
      ].join(','));
    }
    const slicesPath = join(outputDir, `${stem}_slices.csv`);
    await writeFile(slicesPath, `${sliceRows.join('\n')}\n`, 'utf8');
    files.push(slicesPath);
    artifacts.push({ role: 'slices', path: slicesPath, mediaType: 'text/csv' });
  }

  const provenance = {
    tool: 'microct-bone',
    analysisMode: res.analysisMode,
    dims: res.dims,
    spacing: res.spacing,
    inputs: {
      image: basename(imagePath),
      mask: maskPath ? basename(maskPath) : null,
    },
    segmentation: res.segmentation,
    summary: res.summary,
    warnings: res.diagnostics?.warnings ?? [],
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
