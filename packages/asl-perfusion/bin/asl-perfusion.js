#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeAslPerfusion, collapseToMean3d } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: asl-perfusion CONTROL.nii[.gz] LABEL.nii[.gz] M0.nii[.gz] OUTPUT_DIR [options]
       asl-perfusion self-check

Single-delay pCASL cerebral blood flow (CBF, mL/100 g/min) quantification.

Options:
  --delay MS        Post-labeling delay in ms (default: 1800)
  --duration MS     Labeling duration in ms (default: 1800)
  --blood-t1 MS     Arterial blood T1 in ms (default: 1650)
  --efficiency N    Labeling efficiency in (0, 1] (default: 0.85)
  --partition N     Brain/blood partition coefficient in mL/g (default: 0.9)
  --floor N         Minimum M0 intensity floor (default: 0)
  --report FILE     Write structured JSON artifact report
  -h, --help        Show this help`;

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
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const control = new Float32Array(n).fill(1010);
  const label = new Float32Array(n).fill(1000);
  const m0 = new Float32Array(n).fill(1000);
  const res = analyzeAslPerfusion({
    controlData: control,
    labelData: label,
    m0Data: m0,
    dims,
    delay: 1800,
    duration: 1800,
    bloodT1: 1650,
    efficiency: 0.85,
    partition: 0.9,
    floor: 0,
  });
  const got = res.maps.cbf[0];
  if (!(got > 50 && got < 120)) {
    throw new Error(`ASL self-check CBF out of expected range: ${got}`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckCbf: Number(got.toFixed(3)),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      delay: { type: 'string' },
      duration: { type: 'string' },
      'blood-t1': { type: 'string' },
      efficiency: { type: 'string' },
      partition: { type: 'string' },
      floor: { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check takes no extra arguments.');
    console.log(JSON.stringify(runSelfCheck(), null, 2));
    return;
  }

  if (positionals[0] === 'download-models') {
    console.log(JSON.stringify({ ok: true, models: [] }, null, 2));
    return;
  }

  if (positionals.length !== 4) {
    throw new Error('Expected CONTROL.nii[.gz] LABEL.nii[.gz] M0.nii[.gz] OUTPUT_DIR (or "self-check").');
  }

  const [controlPath, labelPath, m0Path, outDirRaw] = positionals;
  const outDir = resolve(outDirRaw);
  const delay = numOpt(values.delay, 1800, '--delay');
  const duration = numOpt(values.duration, 1800, '--duration');
  const bloodT1 = numOpt(values['blood-t1'], 1650, '--blood-t1');
  const efficiency = numOpt(values.efficiency, 0.85, '--efficiency');
  const partition = numOpt(values.partition, 0.9, '--partition');
  const floor = numOpt(values.floor, 0, '--floor');

  if (delay < 0 || duration <= 0 || bloodT1 <= 0 || efficiency <= 0 || efficiency > 1 || partition <= 0 || floor < 0) {
    throw new Error('Invalid ASL quantification parameter bounds.');
  }

  const [ctrlVol, lblVol, m0Vol] = await Promise.all([
    readFile(controlPath).then((b) => readNifti4d(b)),
    readFile(labelPath).then((b) => readNifti4d(b)),
    readFile(m0Path).then((b) => readNifti4d(b)),
  ]);

  const primary3d = { ...ctrlVol, frames: 1 };
  assertAlignedCompanion(primary3d, { ...lblVol, frames: 1 }, 'Label image');
  assertAlignedCompanion(primary3d, { ...m0Vol, frames: 1 }, 'M0 image');

  const result = analyzeAslPerfusion({
    controlData: collapseToMean3d(ctrlVol.data, ctrlVol.dims, ctrlVol.frames),
    labelData: collapseToMean3d(lblVol.data, lblVol.dims, lblVol.frames),
    m0Data: collapseToMean3d(m0Vol.data, m0Vol.dims, m0Vol.frames),
    dims: ctrlVol.dims,
    voxelVolumeMm3: ctrlVol.voxelVolumeMm3,
    delay,
    duration,
    bloodT1,
    efficiency,
    partition,
    floor,
  });

  await mkdir(outDir, { recursive: true });
  const stem = stripNiftiExt(basename(controlPath));
  const cbfPath = join(outDir, `${stem}_cbf.nii.gz`);
  const validPath = join(outDir, `${stem}_valid.nii.gz`);
  const metricsPath = join(outDir, `${stem}_metrics.csv`);

  await Promise.all([
    writeFile(cbfPath, writeNifti3dFloat32Gz(result.maps.cbf, ctrlVol.dims, ctrlVol.headerTemplate, 'CBF (mL/100 g/min)')),
    writeFile(validPath, writeNifti3dUint8Gz(result.maps.valid, ctrlVol.dims, ctrlVol.headerTemplate, 'Valid ASL voxels')),
  ]);

  const s = result.summary;
  const csv = [
    'valid_voxels,excluded,negative,volume_mm3,mean,sd,min,max',
    `${s.validVoxels},${s.excludedVoxels},${s.negativeVoxels},${s.volumeMm3.toFixed(3)},${s.meanCbf.toFixed(6)},${s.sdCbf.toFixed(6)},${s.minCbf.toFixed(6)},${s.maxCbf.toFixed(6)}`,
  ].join('\n') + '\n';
  await writeFile(metricsPath, csv, 'utf8');

  const reportObj = {
    schemaVersion: 1,
    app: 'asl-perfusion',
    operation: 'analyze',
    parameters: { delay, duration, bloodT1, efficiency, partition, floor },
    summary: {
      valid_voxels: s.validVoxels,
      excluded_voxels: s.excludedVoxels,
      negative_voxels: s.negativeVoxels,
      volume_mm3: Number(s.volumeMm3.toFixed(2)),
      mean_cbf_ml_100g_min: Number(s.meanCbf.toFixed(3)),
      sd_cbf_ml_100g_min: Number(s.sdCbf.toFixed(3)),
    },
    artifacts: [
      { role: 'cbf', path: cbfPath, mediaType: 'application/gzip' },
      { role: 'valid', path: validPath, mediaType: 'application/gzip' },
      { role: 'metrics', path: metricsPath, mediaType: 'text/csv' },
    ],
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };

  if (values.report) {
    const repPath = resolve(values.report);
    await mkdir(dirname(repPath), { recursive: true });
    await writeFile(repPath, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(reportObj, null, 2));
}

main().catch((err) => {
  console.error(`Error: ${err?.message ?? err}`);
  process.exit(1);
});
