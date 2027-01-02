#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { soumpasisPhi } from '../src/bessel.js';
import { readTiffStackNode, writeTiffStackNode } from '@neurodesk/microscopy-core/tiff-node';

const here = dirname(fileURLToPath(import.meta.url));
const defaultBin = resolve(here, '..', 'bin', 'frap-kinetics.js');

const { values } = parseArgs({
  options: {
    executable: { type: 'string' },
  },
  strict: true,
});

function runCli(args) {
  if (values.executable) {
    return execFileSync(values.executable, args, { encoding: 'utf8' });
  }
  return execFileSync(process.execPath, [defaultBin, ...args], { encoding: 'utf8' });
}

const workDir = mkdtempSync(join(tmpdir(), 'frap-kinetics-cli-check-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(typeof sc.executable === 'string' && sc.executable.length > 0);
  assert.ok(typeof sc.node === 'string' && sc.node.startsWith('v'));

  // 1) Analytic Soumpasis CSV test: w = 2.0 um, D = 0.5 um^2/s -> tauD = w^2 / (4*D) = 2.0 s, Mf = 0.80
  const wUm = 2.0;
  const dTrue = 0.5;
  const tauDTrue = (wUm * wUm) / (4 * dTrue);
  const csvRows = ['time_s,bleach,reference,background'];
  for (let i = 0; i < 65; i += 1) {
    const t = i * 0.5;
    const bg = 20;
    const ref = 2000 * Math.exp(-0.003 * t) + bg;
    const norm = i < 5 ? 1.0 : 0.2 + 0.64 * soumpasisPhi(t - 2.5, tauDTrue);
    const bleach = norm * (ref - bg) + bg;
    csvRows.push(`${t.toFixed(3)},${bleach.toFixed(4)},${ref.toFixed(4)},${bg.toFixed(2)}`);
  }
  const csvPath = join(workDir, 'soumpasis.csv');
  writeFileSync(csvPath, `${csvRows.join('\n')}\n`, 'utf8');

  const csvOutDir = join(workDir, 'out_csv');
  const csvReportPath = join(workDir, 'report_csv.json');
  runCli([
    csvPath,
    '-o',
    csvOutDir,
    '--model',
    'soumpasis',
    '--bleach-radius-um',
    String(wUm),
    '--report',
    csvReportPath,
  ]);

  const csvReport = JSON.parse(readFileSync(csvReportPath, 'utf8'));
  assert.equal(csvReport.ok, true);
  assert.equal(csvReport.summary.selectedModel, 'soumpasis');
  const soup = csvReport.summary.models.soumpasis;
  assert.ok(Math.abs(soup.diffusionUm2PerSec - dTrue) < 0.01, `Expected D~0.5, got ${soup.diffusionUm2PerSec}`);
  assert.ok(Math.abs(soup.mobileFraction - 0.8) < 0.01, `Expected Mf~0.8, got ${soup.mobileFraction}`);

  // Verify metrics.csv has non-blank model names and numeric diffusion coefficient
  const csvLines = readFileSync(csvReport.outputs.metricsCsv, 'utf8').trim().split('\n');
  assert.equal(csvLines.length, 4);
  const soupRow = csvLines[3].split(',');
  assert.equal(soupRow[0], 'soumpasis');
  assert.equal(soupRow[1], 'true');
  assert.ok(Math.abs(Number(soupRow[18]) - dTrue) < 0.01);

  // Verify --normalization fullscale works cleanly
  const fsOutDir = join(workDir, 'out_fullscale');
  const fsReportPath = join(workDir, 'report_fullscale.json');
  runCli([csvPath, '-o', fsOutDir, '--normalization', 'fullscale', '--report', fsReportPath]);
  const fsReport = JSON.parse(readFileSync(fsReportPath, 'utf8'));
  assert.equal(fsReport.summary.normalization.effectiveMode, 'fullscale');

  // 2) Synthetic 2D+T TIFF movie with ImageJ finterval + pixelSize + explicit circle ROI
  const W = 48;
  const H = 48;
  const F = 35;
  const kTrue = 0.25;
  const movieData = new Uint16Array(F * W * H);
  for (let f = 0; f < F; f += 1) {
    const t = f * 0.5;
    const rec = f < 5 ? 1.0 : 0.25 + 0.6 * (1 - Math.exp(-kTrue * (t - 2.5)));
    const photobleach = Math.exp(-0.002 * t);
    const off = f * W * H;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const dCell = Math.hypot(x - 24, y - 24);
        const dSpot = Math.hypot(x - 24, y - 24);
        let val = 100; // dark background
        if (dCell <= 16) {
          val = 100 + 2000 * photobleach * (dSpot <= 4 ? rec : 1.0);
        }
        movieData[off + y * W + x] = Math.round(val);
      }
    }
  }
  const movieTiff = writeTiffStackNode({
    width: W,
    height: H,
    data: movieData,
    description: `ImageJ=1.11a\nimages=${F}\nframes=${F}\nfinterval=0.5\nunit=micron\n`,
    pixelSize: { x: 0.5, y: 0.5 },
  });
  const moviePath = join(workDir, 'synthetic_movie.tif');
  writeFileSync(moviePath, movieTiff);

  const movieOutDir = join(workDir, 'out_movie');
  const movieReportPath = join(workDir, 'report_movie.json');
  runCli([
    moviePath,
    '-o',
    movieOutDir,
    '--roi-mode',
    'circle',
    '--bleach-x',
    '24',
    '--bleach-y',
    '24',
    '--bleach-radius-px',
    '4',
    '--model',
    'single_exp',
    '--report',
    movieReportPath,
  ]);

  const movieReport = JSON.parse(readFileSync(movieReportPath, 'utf8'));
  assert.equal(movieReport.ok, true);
  assert.equal(movieReport.summary.sourceKind, 'movie');
  assert.equal(movieReport.summary.bleachFrame, 5);
  const expTHalf = Math.LN2 / kTrue;
  const movieTHalf = movieReport.summary.models.single_exp.halfTimeSec;
  assert.ok(Math.abs(movieTHalf - expTHalf) < 0.15, `Expected movie t1/2~${expTHalf.toFixed(2)}, got ${movieTHalf}`);
  assert.ok(existsSync(movieReport.outputs.roiMaskTif), 'roi_mask.tif must exist for movie input');
  const maskCheck = readTiffStackNode(readFileSync(movieReport.outputs.roiMaskTif));
  assert.equal(maskCheck.width, W);
  assert.equal(maskCheck.height, H);
  assert.equal(maskCheck.pages, 1);

  process.stdout.write('frap-kinetics CLI validation passed\n');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
