#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeT2Mapping, parseEchoTimes } from '../src/index.js';
import { readNifti4d, writeNifti3dFloat32Gz, writeNifti3dUint8Gz } from '../src/nifti-node.js';

const HELP = `Usage: t2-mapping ECHOES.nii[.gz] OUTPUT_DIR [options]
       t2-mapping self-check

Quantitative multi-echo spin-echo T2 relaxometry (unweighted log-linear least squares).

Options:
  --times LIST    Comma/space-separated echo times in ms (or BIDS sidecar EchoTimes)
  --floor N       Minimum voxel signal floor (default: 0)
  --min-r2 N      Minimum log-linear fit R^2 threshold in [0, 1] (default: 0)
  --report FILE   Write structured JSON artifact report
  -h, --help      Show this help`;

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

async function readEchoTimesSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const raw = Array.isArray(meta.EchoTimes) ? meta.EchoTimes : Array.isArray(meta.EchoTime) ? meta.EchoTime : null;
  if (!raw || raw.length < 2) return null;
  const nums = raw.map(Number);
  if (nums.some((v) => !Number.isFinite(v) || v <= 0)) return null;
  // BIDS EchoTime is in seconds; convert values <= 2 s to milliseconds.
  return Math.max(...nums) <= 2 ? nums.map((v) => v * 1000) : nums;
}

function runSelfCheck() {
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const timesMs = [10, 30, 50, 70];
  const trueT2 = 60;
  const data = new Float32Array(n * timesMs.length);
  for (let k = 0; k < timesMs.length; k += 1) {
    data.fill(1000 * Math.exp(-timesMs[k] / trueT2), k * n, (k + 1) * n);
  }
  const res = analyzeT2Mapping({ data, dims, frames: timesMs.length, timesMs, floor: 0, minR2: 0.99 });
  const gotT2 = res.maps.t2[0];
  if (!(Math.abs(gotT2 - trueT2) < 0.05)) {
    throw new Error(`T2 self-check failed (got ${gotT2} ms, expected ${trueT2} ms)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckT2Ms: Number(gotT2.toFixed(3)),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      times: { type: 'string' },
      floor: { type: 'string' },
      'min-r2': { type: 'string' },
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

  if (positionals.length !== 2) {
    throw new Error('Expected ECHOES.nii[.gz] OUTPUT_DIR (or "self-check"). Run with --help for usage.');
  }

  const [echoesPath, outDirRaw] = positionals;
  const outDir = resolve(outDirRaw);
  const floor = numOpt(values.floor, 0, '--floor');
  const minR2 = numOpt(values['min-r2'], 0, '--min-r2');
  if (floor < 0) throw new Error('--floor must be >= 0.');
  if (minR2 < 0 || minR2 > 1) throw new Error('--min-r2 must be between 0 and 1.');

  const vol = readNifti4d(await readFile(echoesPath), { asFloat64: false });
  if (vol.frames < 2) {
    throw new Error(`T2 mapping requires a 4D multi-echo volume with >= 2 echoes (got ${vol.frames}).`);
  }

  let timesMs;
  if (values.times !== undefined && values.times.trim() !== '') {
    timesMs = parseEchoTimes(values.times);
  } else {
    const sidecarTimes = await readEchoTimesSidecar(echoesPath);
    if (sidecarTimes && sidecarTimes.length === vol.frames) {
      timesMs = sidecarTimes;
    } else {
      throw new Error(
        `No --times provided and BIDS sidecar did not contain ${vol.frames} EchoTimes; pass --times "TE1,TE2,..." in ms.`,
      );
    }
  }

  const result = analyzeT2Mapping({
    data: vol.data,
    dims: vol.dims,
    frames: vol.frames,
    timesMs,
    floor,
    minR2,
  });

  await mkdir(outDir, { recursive: true });
  const stem = stripNiftiExt(basename(echoesPath));
  const t2Path = join(outDir, `${stem}_t2.nii.gz`);
  const s0Path = join(outDir, `${stem}_s0.nii.gz`);
  const fitPath = join(outDir, `${stem}_fit.nii.gz`);
  const validPath = join(outDir, `${stem}_valid.nii.gz`);
  const metricsPath = join(outDir, `${stem}_metrics.csv`);

  await Promise.all([
    writeFile(t2Path, writeNifti3dFloat32Gz(result.maps.t2, vol.dims, vol.headerTemplate, 'T2 (ms)')),
    writeFile(s0Path, writeNifti3dFloat32Gz(result.maps.s0, vol.dims, vol.headerTemplate, 'S0 at TE=0')),
    writeFile(fitPath, writeNifti3dFloat32Gz(result.maps.fit, vol.dims, vol.headerTemplate, 'Log-linear fit R2')),
    writeFile(validPath, writeNifti3dUint8Gz(result.maps.valid, vol.dims, vol.headerTemplate, 'Valid T2 voxels')),
  ]);

  const s = result.summary;
  const csv = [
    'valid_voxels,excluded,median_ms,iqr_ms,mean_ms,sd_ms,min_ms,max_ms',
    `${s.validVoxels},${s.excludedVoxels},${s.medianT2Ms.toFixed(6)},${s.iqrT2Ms.toFixed(6)},${s.meanT2Ms.toFixed(6)},${s.sdT2Ms.toFixed(6)},${s.minT2Ms.toFixed(6)},${s.maxT2Ms.toFixed(6)}`,
  ].join('\n') + '\n';
  await writeFile(metricsPath, csv, 'utf8');

  const reportObj = {
    schemaVersion: 1,
    app: 't2-mapping',
    operation: 'analyze',
    parameters: { timesMs: result.timesMs, floor, minR2 },
    summary: {
      valid_voxels: s.validVoxels,
      excluded_voxels: s.excludedVoxels,
      median_t2_ms: Number(s.medianT2Ms.toFixed(3)),
      iqr_t2_ms: Number(s.iqrT2Ms.toFixed(3)),
      mean_t2_ms: Number(s.meanT2Ms.toFixed(3)),
      sd_t2_ms: Number(s.sdT2Ms.toFixed(3)),
      min_t2_ms: Number(s.minT2Ms.toFixed(3)),
      max_t2_ms: Number(s.maxT2Ms.toFixed(3)),
    },
    artifacts: [
      { role: 't2', path: t2Path, mediaType: 'application/gzip' },
      { role: 's0', path: s0Path, mediaType: 'application/gzip' },
      { role: 'fit', path: fitPath, mediaType: 'application/gzip' },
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
