#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { loadLaynii } from '../src/node.js';

const HELP = `Usage: laynii RIM.nii[.gz] OUTPUT_DIR [options]
       laynii self-check

LayNii v2.10.0 cortical layering (LN2_LAYERS) and optional laminar profiling (LN2_PROFILE).

Options:
  --signal FILE      Optional aligned 3D signal volume for LN2_PROFILE
  --nr-layers N      Number of cortical depth layers (2..100, default: 3)
  --equivol          Also compute equivolume cortical layers
  --iter-smooth N    Smoothing iterations (1..2000, default: 100)
  --thickness        Export cortical thickness map (mm)
  --curvature        Export cortical curvature map (mm^-1)
  --incl-borders     Include inner and outer borders in layering
  --equal-counts     Also compute equal-voxel-count layers
  --no-smooth        Disable smoothing on depth metric
  --report FILE      Write structured JSON artifact report
  -h, --help         Show this help`;

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function intOpt(raw, def, min, max, flag) {
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`${flag} must be an integer between ${min} and ${max}.`);
  const v = Number(trimmed);
  if (!Number.isSafeInteger(v) || v < min || v > max) {
    throw new Error(`${flag} must be between ${min} and ${max} (got ${raw}).`);
  }
  return v;
}

function makeSyntheticRimNifti() {
  const nx = 16;
  const ny = 16;
  const nz = 12;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(2, 70); // UINT8
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\0', 344, 'latin1');
  // Cortical ribbon slab along z: z=2 outer CSF border (1), z=3..8 GM (3), z=9 inner WM border (2)
  for (let z = 2; z <= 9; z += 1) {
    const label = z === 2 ? 1 : z === 9 ? 2 : 3;
    for (let y = 2; y < ny - 2; y += 1) {
      for (let x = 2; x < nx - 2; x += 1) {
        buf[352 + x + nx * (y + ny * z)] = label;
      }
    }
  }
  return buf;
}

async function runSelfCheck() {
  const runner = await loadLaynii();
  const res = await runner.runLayersAndProfile({
    rim: makeSyntheticRimNifti(),
    nrLayers: 3,
    equivol: false,
    iterSmooth: 5,
  });
  if (!res.layersEquidist || res.layersEquidist.byteLength < 352) {
    throw new Error('LayNii self-check failed to produce equidistant layers volume.');
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    layersBytes: res.layersEquidist.byteLength,
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      signal: { type: 'string' },
      'nr-layers': { type: 'string' },
      equivol: { type: 'boolean', default: false },
      'iter-smooth': { type: 'string' },
      thickness: { type: 'boolean', default: false },
      curvature: { type: 'boolean', default: false },
      'incl-borders': { type: 'boolean', default: false },
      'equal-counts': { type: 'boolean', default: false },
      'no-smooth': { type: 'boolean', default: false },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check takes no extra arguments.');
    console.log(JSON.stringify(await runSelfCheck(), null, 2));
    return;
  }

  if (positionals[0] === 'download-models') {
    console.log(JSON.stringify({ ok: true, models: [] }, null, 2));
    return;
  }

  if (positionals.length !== 2) {
    throw new Error('Expected RIM.nii[.gz] OUTPUT_DIR (or "self-check"). Run with --help for usage.');
  }

  const [rimPath, outDirRaw] = positionals;
  const outDir = resolve(outDirRaw);
  const nrLayers = intOpt(values['nr-layers'], 3, 2, 100, '--nr-layers');
  const iterSmooth = intOpt(values['iter-smooth'], 100, 1, 2000, '--iter-smooth');

  const rimBytes = await readFile(rimPath);
  const signalBytes = values.signal ? await readFile(values.signal) : null;

  const runner = await loadLaynii({ onLog: (line) => console.error(line) });
  const res = await runner.runLayersAndProfile({
    rim: rimBytes,
    signal: signalBytes,
    nrLayers,
    equivol: Boolean(values.equivol),
    iterSmooth,
    thickness: Boolean(values.thickness),
    curvature: Boolean(values.curvature),
    inclBorders: Boolean(values['incl-borders']),
    equalCounts: Boolean(values['equal-counts']),
    noSmooth: Boolean(values['no-smooth']),
  });

  await mkdir(outDir, { recursive: true });
  const stem = stripNiftiExt(basename(rimPath));
  const artifacts = [];

  const volumeSpecs = [
    ['layers_equidist', res.layersEquidist],
    ['metric_equidist', res.metricEquidist],
    ['midgm_equidist', res.midGmEquidist],
    ['layers_equivol', res.layersEquivol],
    ['metric_equivol', res.metricEquivol],
    ['midgm_equivol', res.midGmEquivol],
    ['layers_equicount', res.layersEquicount],
    ['thickness', res.thickness],
    ['curvature', res.curvature],
  ];

  for (const [role, bytes] of volumeSpecs) {
    if (!bytes) continue;
    const outPath = join(outDir, `${stem}_${role}.nii.gz`);
    await writeFile(outPath, gzipSync(bytes));
    artifacts.push({ role, path: outPath, mediaType: 'application/gzip' });
  }

  const summary = {
    nr_layers: nrLayers,
    equivol: Boolean(values.equivol),
    thickness: Boolean(values.thickness),
    curvature: Boolean(values.curvature),
    output_volumes: artifacts.length,
  };

  if (res.profile) {
    const profPath = join(outDir, `${stem}_profile.csv`);
    await writeFile(profPath, res.profile.csv, 'utf8');
    artifacts.push({ role: 'profile', path: profPath, mediaType: 'text/csv' });
    summary.profile_layer_source = res.profile.layerSource;
    summary.profile_layers = res.profile.rows.length;
  }

  const reportObj = {
    schemaVersion: 1,
    app: 'laynii',
    operation: 'layers',
    parameters: {
      nrLayers,
      equivol: Boolean(values.equivol),
      iterSmooth,
      thickness: Boolean(values.thickness),
      curvature: Boolean(values.curvature),
      inclBorders: Boolean(values['incl-borders']),
      equalCounts: Boolean(values['equal-counts']),
      noSmooth: Boolean(values['no-smooth']),
    },
    summary,
    artifacts,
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
