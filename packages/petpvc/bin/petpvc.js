#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { PETPVC_UPSTREAM_VERSION, runPetpvc } from '../src/index.js';
import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';

const HELP = `Usage: petpvc INPUT.nii[.gz] OUTPUT_DIR [options]
       petpvc self-check

Partial volume correction for static 3D PET volumes (UCL/PETPVC v${PETPVC_UPSTREAM_VERSION} port).

Options:
  --method NAME       RL (default), IY, RBV, or GTM
  --mask FILE         Co-registered 3D label map or 4D probability mask (required for IY/RBV/GTM)
  --fwhm-x MM         PSF FWHM along X in mm (default 5)
  --fwhm-y MM         PSF FWHM along Y in mm (default 5)
  --fwhm-z MM         PSF FWHM along Z in mm (default 5)
  --iterations N      Iterations for RL (1-100) or IY (1-50), default 10
  --report FILE       Write structured JSON artifact report
  -h, --help          Show this help`;

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function parseFiniteNum(raw, flag) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative finite number, got "${raw}".`);
  }
  return n;
}

function parsePosInt(raw, flag) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer, got "${raw}".`);
  }
  return n;
}

function makeSelfCheckPhantom(n = 12) {
  const data = new Float32Array(n * n * n);
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const r = Math.hypot(x - n / 2, y - n / 2, z - n / 2);
        data[x + n * (y + n * z)] = r < 3 ? 10.0 : 1.0;
      }
    }
  }
  const affine = [
    [2, 0, 0, -n],
    [0, 2, 0, -n],
    [0, 0, 2, -n],
    [0, 0, 0, 1],
  ];
  return writeNiftiVolume({ data, dims: [n, n, n], affine }, 'PETPVC self-check phantom');
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      method: { type: 'string' },
      mask: { type: 'string' },
      'fwhm-x': { type: 'string' },
      'fwhm-y': { type: 'string' },
      'fwhm-z': { type: 'string' },
      iterations: { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
  } else if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    const res = await runPetpvc({
      petBytes: makeSelfCheckPhantom(12),
      method: 'RL',
      fwhmMm: [4, 4, 4],
      iterations: 5,
      decompress: gunzipSync,
    });
    if (!(res.correctedNiftiBytes?.byteLength > 352)) {
      throw new Error('PETPVC self-check returned empty NIfTI.');
    }
    console.log(JSON.stringify({
      ok: true,
      executable: process.execPath,
      upstream: `UCL/PETPVC v${PETPVC_UPSTREAM_VERSION}`,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    }));
  } else {
    if (positionals.length !== 2) {
      throw new Error('Give one 3D NIfTI input and an output directory. Use --help for options.');
    }
    const [inputPath, outputDir] = positionals;
    const method = (values.method ?? 'RL').toUpperCase();
    const fwhmMm = [
      values['fwhm-x'] !== undefined ? parseFiniteNum(values['fwhm-x'], '--fwhm-x') : 5,
      values['fwhm-y'] !== undefined ? parseFiniteNum(values['fwhm-y'], '--fwhm-y') : 5,
      values['fwhm-z'] !== undefined ? parseFiniteNum(values['fwhm-z'], '--fwhm-z') : 5,
    ];
    const iterations = values.iterations !== undefined ? parsePosInt(values.iterations, '--iterations') : 10;

    const petBytes = await readFile(inputPath);
    const maskBytes = values.mask ? await readFile(values.mask) : null;
    const res = await runPetpvc({
      petBytes,
      maskBytes,
      method,
      fwhmMm,
      iterations,
      decompress: gunzipSync,
      onProgress: (p, msg) => process.stderr.write(`[${Math.round(p * 100)}%] ${msg}\n`),
    });

    const outAbs = resolve(outputDir);
    await mkdir(outAbs, { recursive: true });
    const stem = stripNiftiExt(basename(inputPath));
    const artifacts = [];

    if (res.correctedNiftiBytes) {
      const outName = `${stem}_desc-pvc.nii.gz`;
      const outPath = join(outAbs, outName);
      await writeFile(outPath, gzipSync(res.correctedNiftiBytes));
      artifacts.push({ role: 'corrected_pet', path: outPath });
    }
    if (res.regionalCsv) {
      const csvPath = join(outAbs, `${stem}_desc-pvc_means.csv`);
      await writeFile(csvPath, res.regionalCsv, 'utf8');
      artifacts.push({ role: 'regional_means', path: csvPath });
    }
    if (res.nativeGtmTsv) {
      const tsvPath = join(outAbs, `${stem}_desc-gtm.tsv`);
      await writeFile(tsvPath, res.nativeGtmTsv, 'utf8');
      artifacts.push({ role: 'gtm_tsv', path: tsvPath });
    }
    if (res.gtmMatrixJson) {
      const matPath = join(outAbs, `${stem}_desc-gtm_matrix.json`);
      await writeFile(matPath, res.gtmMatrixJson, 'utf8');
      artifacts.push({ role: 'gtm_matrix', path: matPath });
    }

    const report = {
      output: outAbs,
      files: artifacts.map((a) => basename(a.path)),
      artifacts,
      provenance: {
        algorithm: `UCL/PETPVC v${PETPVC_UPSTREAM_VERSION} (${method})`,
        method,
        fwhmMm,
        iterations,
        warnings: res.warnings,
      },
    };
    if (values.report) {
      await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(report));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
