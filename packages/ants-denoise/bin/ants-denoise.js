#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { DENOISE_WASM_SHA256, loadDenoise } from '../src/node.js';

const HELP = `Usage: ants-denoise INPUT.nii[.gz] OUTPUT_DIR [options]
       ants-denoise self-check

Adaptive non-local means denoising (ANTs DenoiseImage, Manjon et al. 2010) in WebAssembly.

Options:
  --mask FILE            Optional 3D NIfTI mask (only nonzero voxels denoised)
  --noise-model MODEL    Gaussian (default) or Rician
  --shrink-factor N      Integer >= 1 (default 1)
  --patch-radius N       Integer >= 1 (default 1)
  --search-radius N      Integer >= 1 (default 2)
  --report FILE          Write structured JSON artifact report
  -h, --help             Show this help`;

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function parsePositiveInt(raw, flag) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer, got "${raw}".`);
  }
  return n;
}

function makeTinyPhantomNifti(n = 8) {
  const voxels = n * n * n;
  const buf = Buffer.alloc(352 + voxels * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(n, 42);
  buf.writeInt16LE(n, 44);
  buf.writeInt16LE(n, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(16, 70); // FLOAT32
  buf.writeInt16LE(32, 72);
  for (let i = 0; i < 4; i++) buf.writeFloatLE(1, 76 + 4 * i);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254); // sform_code = 1
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < voxels; i++) {
    const val = 100 + ((i % 2 === 0) ? 5 : -5);
    buf.writeFloatLE(val, 352 + i * 4);
  }
  return new Uint8Array(buf);
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      mask: { type: 'string' },
      'noise-model': { type: 'string' },
      'shrink-factor': { type: 'string' },
      'patch-radius': { type: 'string' },
      'search-radius': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
  } else if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    const denoiser = await loadDenoise();
    const out = await denoiser.denoise({
      image: makeTinyPhantomNifti(8),
      noiseModel: 'Gaussian',
      shrinkFactor: 1,
      patchRadius: 1,
      searchRadius: 1,
    });
    if (!(out?.byteLength > 352)) throw new Error('ANTs DenoiseImage self-check returned empty NIfTI.');
    console.log(JSON.stringify({
      ok: true,
      executable: process.execPath,
      wasmSha256: DENOISE_WASM_SHA256,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    }));
  } else {
    if (positionals.length !== 2) {
      throw new Error('Give one 3D NIfTI input and an output directory. Use --help for options.');
    }
    const [inputPath, outputDir] = positionals;
    const noiseModel = values['noise-model'] ?? 'Gaussian';
    const shrinkFactor = values['shrink-factor'] !== undefined ? parsePositiveInt(values['shrink-factor'], '--shrink-factor') : 1;
    const patchRadius = values['patch-radius'] !== undefined ? parsePositiveInt(values['patch-radius'], '--patch-radius') : 1;
    const searchRadius = values['search-radius'] !== undefined ? parsePositiveInt(values['search-radius'], '--search-radius') : 2;

    const image = await readFile(inputPath);
    const mask = values.mask ? await readFile(values.mask) : null;
    const denoiser = await loadDenoise({
      onLog: (line) => process.stderr.write(`${line}\n`),
    });
    const denoised = await denoiser.denoise({
      image,
      mask,
      noiseModel,
      shrinkFactor,
      patchRadius,
      searchRadius,
    });

    const outAbs = resolve(outputDir);
    await mkdir(outAbs, { recursive: true });
    const outName = `${stripNiftiExt(basename(inputPath))}_desc-denoised.nii.gz`;
    const outPath = join(outAbs, outName);
    await writeFile(outPath, gzipSync(denoised));

    const report = {
      schemaVersion: 1,
      app: 'ants-denoise',
      operation: 'denoise',
      ok: true,
      output: outAbs,
      files: [outName],
      artifacts: [{ role: 'image', path: outPath }],
      provenance: {
        algorithm: 'ANTs DenoiseImage (adaptive non-local means, WebAssembly)',
        noiseModel,
        shrinkFactor,
        patchRadius,
        searchRadius,
        masked: Boolean(mask),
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
