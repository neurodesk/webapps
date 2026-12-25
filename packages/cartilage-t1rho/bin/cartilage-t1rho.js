#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeCartilageVolume, parseRelaxationTimes } from '../src/index.js';
import {
  assertAlignedCompanion,
  readNifti4d,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: cartilage-t1rho SERIES.nii[.gz] OUTPUT_DIR [--times MS_LIST] [options]
       cartilage-t1rho self-check

Cartilage T1rho and T2 mono-exponential/offset relaxometry and laminar depth zoning.

Options:
  --contrast NAME          t1rho (default) or t2
  --times LIST             Comma/space-separated TSL or TE times in ms (or sidecar SpinLockTimes/EchoTimes)
  --model NAME             mono_nls (default), mono_offset_nls, or mono_loglinear
  --drop-first-echo MODE   no (default) or yes (exclude first echo)
  --mask FILE              Optional 3D cartilage label mask NIfTI
  --bone-mask FILE         Optional 3D subchondral bone mask NIfTI (enables laminar zoning)
  --r2-threshold N         Minimum R^2 validity threshold (default 0.7)
  --min-time MS            Lower relaxation time bound in ms (default 1)
  --max-time MS            Upper relaxation time bound in ms (default 250)
  --background-fraction N  Auto foreground fraction of P99 frame 0 (default 0.05)
  --report FILE            Write structured JSON artifact report
  -h, --help               Show this help`;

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

async function readTimesFromSidecar(niftiPath) {
  const cand = join(dirname(resolve(niftiPath)), `${stripNiftiExt(basename(niftiPath))}.json`);
  if (!(await exists(cand))) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(cand, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid BIDS JSON sidecar ${cand}: ${err.message}`);
  }
  const raw = meta.SpinLockTimes ?? meta.EchoTimes;
  if (Array.isArray(raw) && raw.length >= 2) {
    const nums = raw.map(Number);
    if (nums.every((v) => Number.isFinite(v) && v >= 0)) {
      return Math.max(...nums) < 1 ? nums.map((v) => v * 1000) : nums;
    }
  }
  return null;
}

function runSelfCheck() {
  const timesMs = [0, 10, 20, 40, 80];
  const dims = [4, 4, 2, timesMs.length];
  const n = 4 * 4 * 2;
  const trueT1rho = 45.0;
  const data = new Float32Array(n * timesMs.length);
  for (let i = 0; i < timesMs.length; i += 1) {
    data.fill(1000 * Math.exp(-timesMs[i] / trueT1rho), i * n, (i + 1) * n);
  }
  const res = analyzeCartilageVolume(
    { data, dims, spacingMm: [1, 1, 1] },
    { contrast: 't1rho', timesMs, model: 'mono_nls' },
  );
  const got = res.maps.timeMap[0];
  if (!(Math.abs(got - trueT1rho) < 0.5)) {
    throw new Error(`Cartilage T1rho self-check failed (got ${got} ms, expected ${trueT1rho} ms)`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckT1rhoMs: Number(got.toFixed(4)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      contrast: { type: 'string' },
      times: { type: 'string' },
      model: { type: 'string' },
      'drop-first-echo': { type: 'string' },
      mask: { type: 'string' },
      'bone-mask': { type: 'string' },
      'r2-threshold': { type: 'string' },
      'min-time': { type: 'string' },
      'max-time': { type: 'string' },
      'background-fraction': { type: 'string' },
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
      throw new Error('Give one 4D cartilage series NIfTI and an output directory. Use --help for options.');
    }
    let reportPath = null;
    if (values.report !== undefined) {
      if (!values.report.trim()) throw new Error('--report path must be non-empty.');
      reportPath = resolve(values.report);
    }

    const r2Threshold = numOpt(values['r2-threshold'], 0.7, '--r2-threshold');
    const minTimeMs = numOpt(values['min-time'], 1, '--min-time');
    const maxTimeMs = numOpt(values['max-time'], 250, '--max-time');
    const backgroundFraction = numOpt(values['background-fraction'], 0.05, '--background-fraction');

    const [imgPath, outputDir] = positionals;
    const stem = stripNiftiExt(basename(imgPath));
    const vol = readNifti4d(await readFile(imgPath));
    if (vol.frames < 2) {
      throw new Error(`Expected 4D relaxation series NIfTI with >= 2 frames, got ${vol.frames}.`);
    }
    let timesMs;
    const rawTimes = values.times?.trim() ?? '';
    if (rawTimes && rawTimes.toLowerCase() !== 'auto') {
      timesMs = parseRelaxationTimes(rawTimes).rawTimes;
    } else {
      timesMs = await readTimesFromSidecar(imgPath);
    }
    if (!timesMs) {
      throw new Error('Provide --times with comma/space-separated TSL or TE values in ms (or a BIDS JSON sidecar).');
    }
    if (timesMs.length !== vol.frames) {
      throw new Error(`--times count (${timesMs.length}) must match 4D frames (${vol.frames}).`);
    }

    let mask = null;
    if (values.mask) {
      const mVol = readNifti4d(await readFile(values.mask), { asFloat64: true });
      assertAlignedCompanion(vol, mVol, 'Cartilage mask');
      mask = mVol.data;
    }

    let boneMask = null;
    if (values['bone-mask']) {
      const bVol = readNifti4d(await readFile(values['bone-mask']), { asFloat64: true });
      assertAlignedCompanion(vol, bVol, 'Bone mask');
      boneMask = bVol.data;
    }

    const contrast = values.contrast ?? 't1rho';
    const model = values.model ?? 'mono_nls';
    const dropFirstEcho = values['drop-first-echo'] ?? 'no';
    if (dropFirstEcho !== 'yes' && dropFirstEcho !== 'no') {
      throw new Error(`--drop-first-echo must be "yes" or "no" (got "${dropFirstEcho}").`);
    }
    const res = analyzeCartilageVolume(
      {
        data: vol.data,
        dims: [...vol.dims, vol.frames],
        spacingMm: vol.pixDims,
        affine: vol.affine,
        mask,
        boneMask,
      },
      {
        contrast,
        timesMs,
        model,
        dropFirstEcho,
        r2Threshold,
        minTimeMs,
        maxTimeMs,
        backgroundFraction,
      },
    );

    const outAbs = resolve(outputDir);
    const plannedPaths = [
      join(outAbs, `${stem}_desc-${contrast}.nii.gz`),
      join(outAbs, `${stem}_desc-r${contrast}.nii.gz`),
      join(outAbs, `${stem}_desc-s0.nii.gz`),
      join(outAbs, `${stem}_desc-r2.nii.gz`),
      join(outAbs, `${stem}_desc-fitStatus.nii.gz`),
      join(outAbs, `${stem}_desc-offset.nii.gz`),
      join(outAbs, `${stem}_desc-laminarZone.nii.gz`),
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

    await writeF32('relaxation_time_ms', `desc-${contrast}`, res.maps.timeMap, `Cartilage ${contrast} time (ms)`);
    await writeF32('relaxation_rate_s', `desc-r${contrast}`, res.maps.rateMap, `Cartilage ${contrast} rate (s^-1)`);
    await writeF32('s0_amplitude', 'desc-s0', res.maps.s0Map, `Cartilage ${contrast} S0 amplitude`);
    await writeF32('r2_map', 'desc-r2', res.maps.r2Map, `Cartilage ${contrast} fit R^2`);
    await writeU8('fit_status_map', 'desc-fitStatus', res.maps.statusMap, 'Cartilage fit status code');
    if (res.maps.offsetMap) {
      await writeF32('offset_map', 'desc-offset', res.maps.offsetMap, `Cartilage ${contrast} noise offset`);
    }
    if (res.maps.laminarZoneMap) {
      await writeU8('laminar_zone_map', 'desc-laminarZone', res.maps.laminarZoneMap, 'Cartilage laminar zones');
    }

    const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '');
    const rows = ['compartment,valid_voxels,time_median_ms,time_mean_ms,r2_median'];
    for (const c of res.compartments ?? []) {
      rows.push([c.name ?? c.label, c.validVoxels ?? 0, fmt(c.medianTimeMs), fmt(c.meanTimeMs), fmt(c.medianR2)].join(','));
    }
    const metricsPath = join(outAbs, `${stem}_metrics.csv`);
    await writeFile(metricsPath, `${rows.join('\n')}\n`, 'utf8');
    artifacts.push({ role: 'metrics', path: metricsPath });

    const report = {
      schemaVersion: 1,
      app: 'cartilage-t1rho',
      operation: 'analyze',
      ok: true,
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `Neurodesk Cartilage ${contrast} (${model})`,
        contrast,
        model,
        fittedTimesMs: res.fittedTimes,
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
