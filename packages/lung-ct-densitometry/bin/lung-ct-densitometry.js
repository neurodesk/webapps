#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeLungCtVolume } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: lung-ct-densitometry CT.nii[.gz] OUTPUT_DIR [options]
       lung-ct-densitometry self-check

Quantitative lung CT and micro-CT HU densitometry (LAA-950, LAA-856, Perc15,
PD15, HAA-700/600/500/250, Schneider mass, and 4-compartment aeration).

Options:
  --mask FILE                    Optional 3D integer lung/lobe label mask NIfTI
  --aeration-preset NAME         clinical_gattinoni (default), preclinical_murine, custom
  --hyper-hu N                   Custom hyperinflated upper cutoff HU (default -900)
  --norm-upper-hu N              Custom normally aerated upper cutoff HU (default -500)
  --non-aerated-hu N             Custom non-aerated lower cutoff HU (default -100)
  --auto-upper-hu N              Auto segmentation upper HU cutoff (default -200)
  --auto-lower-hu N              Auto segmentation lower HU cutoff (default -1050)
  --fill-holes-2d yes|no         Fill enclosed 2D axial holes in auto mask (default yes)
  --min-second-component-ratio N Min second lung component ratio (default 0.35)
  --report FILE                  Write structured JSON artifact report
  -h, --help                     Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set([
  '--hyper-hu',
  '--norm-upper-hu',
  '--non-aerated-hu',
  '--auto-upper-hu',
  '--auto-lower-hu',
  '--min-second-component-ratio',
]);

const NEGATIVE_NUMBER_RE = /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function normalizeNegativeValueFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (NEGATIVE_VALUE_FLAGS.has(tok) && i + 1 < argv.length && NEGATIVE_NUMBER_RE.test(argv[i + 1])) {
      out.push(`${tok}=${argv[i + 1]}`);
      i += 1;
    } else {
      out.push(tok);
    }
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

function runSelfCheck() {
  const dims = [8, 8, 6];
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const data = new Float32Array(n);
  const mask = new Uint8Array(n);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const i = x + nx * (y + ny * z);
        const inLung = x >= 2 && x <= 5 && y >= 2 && y <= 5 && z >= 1 && z <= 4;
        if (inLung) {
          data[i] = x <= 3 ? -960 : -750;
          mask[i] = 1;
        } else {
          data[i] = 40;
        }
      }
    }
  }
  const res = analyzeLungCtVolume(
    { data, dims, spacingMm: [1, 1, 1], mask },
    { aerationPreset: 'clinical_gattinoni' },
  );
  const whole = res.roiSummary[0];
  if (!(whole.voxelCount === 64 && Math.abs(whole.laa950Pct - 50) < 1e-6)) {
    throw new Error(`Lung CT self-check failed (voxels=${whole.voxelCount}, LAA-950=${whole.laa950Pct}%)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckVoxels: whole.voxelCount,
    selfCheckMeanHu: Number(whole.meanHu.toFixed(4)),
    selfCheckLaa950Pct: Number(whole.laa950Pct.toFixed(4)),
  };
}

function fmt(v, digits = 6) {
  return Number.isFinite(v) ? v.toFixed(digits) : '';
}

function formatMetricsCsv(roiSummary) {
  const cols = [
    'region',
    'label_id',
    'voxel_count',
    'volume_ml',
    'mass_g',
    'air_volume_ml',
    'tissue_volume_ml',
    'gas_fraction_pct',
    'mean_hu',
    'sd_hu',
    'median_hu',
    'perc15_hu',
    'pd15_unadj_gl',
    'laa950_pct',
    'laa856_pct',
    'haa700_pct',
    'haa600_pct',
    'haa500_pct',
    'haa250_pct',
    'hyperinflated_pct',
    'normally_aerated_pct',
    'poorly_aerated_pct',
    'non_aerated_pct',
  ];
  const rows = [cols];
  for (const r of roiSummary) {
    rows.push([
      r.region,
      r.labelId ?? '',
      r.voxelCount,
      fmt(r.volumeMl, 4),
      fmt(r.massG, 4),
      fmt(r.airVolumeMl, 4),
      fmt(r.tissueVolumeMl, 4),
      fmt(r.gasFractionPct, 4),
      fmt(r.meanHu, 4),
      fmt(r.sdHu, 4),
      fmt(r.medianHu, 4),
      fmt(r.perc15Hu, 4),
      fmt(r.pd15UnadjGL, 4),
      fmt(r.laa950Pct, 4),
      fmt(r.laa856Pct, 4),
      fmt(r.haa700Pct, 4),
      fmt(r.haa600Pct, 4),
      fmt(r.haa500Pct, 4),
      fmt(r.haa250Pct, 4),
      fmt(r.hyperinflatedPct, 4),
      fmt(r.normallyAeratedPct, 4),
      fmt(r.poorlyAeratedPct, 4),
      fmt(r.nonAeratedPct, 4),
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}

function formatHistogramCsv(histogram) {
  const rows = [['label', 'hu_start', 'hu_end', 'hu_center', 'voxel_count', 'volume_ml', 'fraction_pct', 'cumulative_pct']];
  for (const b of histogram.bins) {
    rows.push([
      b.label,
      Number.isFinite(b.huStart) ? b.huStart : '-inf',
      Number.isFinite(b.huEnd) ? b.huEnd : 'inf',
      b.huCenter,
      b.voxelCount,
      fmt(b.volumeMl, 6),
      fmt(b.fractionPct, 6),
      fmt(b.cumulativePct, 6),
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}

try {
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(process.argv.slice(2)),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      mask: { type: 'string' },
      'aeration-preset': { type: 'string' },
      'hyper-hu': { type: 'string' },
      'norm-upper-hu': { type: 'string' },
      'non-aerated-hu': { type: 'string' },
      'auto-upper-hu': { type: 'string' },
      'auto-lower-hu': { type: 'string' },
      'fill-holes-2d': { type: 'string' },
      'min-second-component-ratio': { type: 'string' },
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
      throw new Error('Give one 3D lung CT NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const aerationPreset = values['aeration-preset'] ?? 'clinical_gattinoni';
    const hyperHu = numOpt(values['hyper-hu'], -900, '--hyper-hu');
    const normUpperHu = numOpt(values['norm-upper-hu'], -500, '--norm-upper-hu');
    const nonAeratedHu = numOpt(values['non-aerated-hu'], -100, '--non-aerated-hu');
    const autoUpperHu = numOpt(values['auto-upper-hu'], -200, '--auto-upper-hu');
    const autoLowerHu = numOpt(values['auto-lower-hu'], -1050, '--auto-lower-hu');
    const fillHoles2d = values['fill-holes-2d'] ?? 'yes';
    if (fillHoles2d !== 'yes' && fillHoles2d !== 'no') {
      throw new Error(`--fill-holes-2d must be "yes" or "no" (got "${fillHoles2d}").`);
    }
    const minSecondComponentRatio = numOpt(
      values['min-second-component-ratio'],
      0.35,
      '--min-second-component-ratio',
    );

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames !== 1) {
      throw new Error(`Expected 3D CT volume, got 4D volume with ${vol.frames} frames.`);
    }
    const ioWarnings = [];
    if ((vol.xyztUnits & 0x07) === 0) {
      ioWarnings.push('Lung CT volume header did not declare spatial units (xyzt_units=0); assumed millimetres.');
    }

    let maskData = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'Lung mask');
      if ((mVol.xyztUnits & 0x07) === 0) {
        ioWarnings.push('Lung label mask header did not declare spatial units (xyzt_units=0); assumed millimetres.');
      }
      for (let i = 0; i < mVol.data.length; i += 1) {
        const raw = mVol.data[i];
        if (!Number.isFinite(raw)) continue;
        const lbl = Math.round(raw);
        if (lbl > 2147483647) {
          throw new Error(`Lung mask label ${lbl} exceeds signed 32-bit integer maximum (2147483647).`);
        }
      }
      maskData = mVol.data;
    }

    const res = analyzeLungCtVolume(
      {
        data: vol.data,
        dims: vol.dims,
        affine: vol.affine,
        spacingMm: vol.pixDims,
        mask: maskData,
      },
      {
        aerationPreset,
        hyperHu,
        normUpperHu,
        nonAeratedHu,
        autoUpperHu,
        autoLowerHu,
        fillHoles2d,
        minSecondComponentRatio,
      },
    );

    const outAbs = resolve(outputDir);
    const plannedPaths = [
      join(outAbs, `${stem}_aeration_map.nii.gz`),
      join(outAbs, `${stem}_air_fraction_map.nii.gz`),
      join(outAbs, `${stem}_lung_mask.nii.gz`),
      join(outAbs, `${stem}_metrics.csv`),
      join(outAbs, `${stem}_histogram.csv`),
      join(outAbs, `${stem}_provenance.json`),
    ];
    if (reportPath && plannedPaths.includes(reportPath)) {
      throw new Error(`--report path ${reportPath} collides with an output artifact path.`);
    }

    await mkdir(outAbs, { recursive: true });
    const artifacts = [];

    const aerationPath = join(outAbs, `${stem}_aeration_map.nii.gz`);
    await writeFile(
      aerationPath,
      writeNifti3dUint8Gz(res.maps.aerationMap, vol.dims, vol.headerTemplate, 'Lung CT 4-compartment aeration (1=hyper..4=non)'),
    );
    artifacts.push({ role: 'aeration_map', path: aerationPath });

    const airFracPath = join(outAbs, `${stem}_air_fraction_map.nii.gz`);
    await writeFile(
      airFracPath,
      writeNifti3dFloat32Gz(res.maps.airFractionMap, vol.dims, vol.headerTemplate, 'Lung CT Gattinoni voxel air fraction (0..1)'),
    );
    artifacts.push({ role: 'air_fraction_map', path: airFracPath });

    const maskPath = join(outAbs, `${stem}_lung_mask.nii.gz`);
    await writeFile(
      maskPath,
      writeNifti3dLabelGz(res.maps.lungMask, vol.dims, vol.headerTemplate, 'Lung CT active ROI/lung mask'),
    );
    artifacts.push({ role: 'lung_mask', path: maskPath });

    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, formatMetricsCsv(res.roiSummary), 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const histPath = join(outAbs, `${stem}_histogram.csv`);
    await writeFile(histPath, formatHistogramCsv(res.histogram), 'utf8');
    artifacts.push({ role: 'histogram', path: histPath });

    const provenance = {
      algorithm: `Neurodesk Lung CT Densitometry (${aerationPreset})`,
      input: basename(imgPath),
      dims: vol.dims,
      thresholds: res.thresholds,
      parameters: {
        aerationPreset,
        hyperHu,
        normUpperHu,
        nonAeratedHu,
        autoUpperHu,
        autoLowerHu,
        fillHoles2d,
        minSecondComponentRatio,
      },
      roiSummary: res.roiSummary,
      diagnostics: {
        ...res.diagnostics,
        assumedMillimetres: ioWarnings.length > 0,
      },
      warnings: [...ioWarnings, ...res.warnings],
    };
    const provPath = join(outAbs, `${stem}_provenance.json`);
    await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
    artifacts.push({ role: 'provenance', path: provPath });

    const report = {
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
