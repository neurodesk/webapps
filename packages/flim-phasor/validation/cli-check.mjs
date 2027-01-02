#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { phasorFromLifetime } from '../src/phasor.js';
import { readTiffStackNode, writeTiffStackNode } from '@neurodesk/microscopy-core/tiff-node';

const here = dirname(fileURLToPath(import.meta.url));
const defaultBin = resolve(here, '..', 'bin', 'flim-phasor.js');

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

const workDir = mkdtempSync(join(tmpdir(), 'flim-phasor-cli-check-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(typeof sc.executable === 'string' && sc.executable.length > 0);
  assert.ok(typeof sc.node === 'string' && sc.node.startsWith('v'));

  // 1) Synthetic TCSPC multi-page TIFF stack (16x16 x 64 bins) + CSV IRF reference
  const freqMhz = 80;
  const periodNs = 1000 / freqMhz;
  const bins = 64;
  const dt = periodNs / bins;
  const shiftBins = 10;
  const W = 16;
  const H = 16;
  const tcspc = new Uint16Array(bins * W * H);
  const refLines = ['bin,counts'];
  for (let k = 0; k < bins; k += 1) {
    const idx = (k + shiftBins) % bins;
    const sampleVal = Math.round(5000 * Math.exp(-(k * dt) / 2.0));
    tcspc.fill(sampleVal, idx * W * H, (idx + 1) * W * H);
  }
  const refDecay = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) {
    const idx = (k + shiftBins) % bins;
    refDecay[idx] = 5000 * Math.exp(-(k * dt) / 4.0);
  }
  for (let k = 0; k < bins; k += 1) {
    refLines.push(`${k},${refDecay[k].toFixed(4)}`);
  }
  const sampleTifPath = join(workDir, 'tcspc_sample.tif');
  const refCsvPath = join(workDir, 'irf_ref.csv');
  writeFileSync(sampleTifPath, writeTiffStackNode({ width: W, height: H, data: tcspc }));
  writeFileSync(refCsvPath, `${refLines.join('\n')}\n`, 'utf8');

  const tcspcOutDir = join(workDir, 'out_tcspc');
  const tcspcReportPath = join(workDir, 'report_tcspc.json');
  runCli([
    sampleTifPath,
    '-o',
    tcspcOutDir,
    '--reference',
    refCsvPath,
    '--reference-lifetime-ns',
    '4.0',
    '--frequency-mhz',
    String(freqMhz),
    '--median-size',
    '1',
    '--median-repeat',
    '0',
    '--report',
    tcspcReportPath,
  ]);

  const tcspcReport = JSON.parse(readFileSync(tcspcReportPath, 'utf8'));
  assert.equal(tcspcReport.ok, true);
  assert.equal(tcspcReport.summary.calibrated, true);
  assert.equal(tcspcReport.summary.qc.validPixels, W * H);
  assert.ok(
    Math.abs(tcspcReport.summary.whole.tauPhiNs.median - 2.0) < 0.05,
    `Expected tau_phi ~2.0 ns, got ${tcspcReport.summary.whole.tauPhiNs.median}`,
  );
  const tauPhiRead = readTiffStackNode(readFileSync(tcspcReport.outputs.tauPhiTif));
  assert.equal(tauPhiRead.width, W);
  assert.equal(tauPhiRead.height, H);
  assert.equal(tauPhiRead.pages, 1);
  assert.ok(Math.abs(tauPhiRead.data[0] - tcspcReport.summary.whole.tauPhiNs.median) < 1e-4);

  const phasorStackRead = readTiffStackNode(readFileSync(tcspcReport.outputs.phasorGsTif));
  assert.equal(phasorStackRead.pages, 3);

  // 2) Synthetic SimFCS .ref file with FRET enabled (donor tau_D = 3.0 ns, quenched tau = 1.5 ns -> E = 0.50)
  const D = 8;
  const nPix = D * D;
  const refBuf = new ArrayBuffer(5 * nPix * 4);
  const refView = new DataView(refBuf);
  const quenched = phasorFromLifetime(1.5, freqMhz, 1);
  const phi1Deg = (Math.atan2(quenched.s, quenched.g) * 180) / Math.PI;
  const mod1 = Math.hypot(quenched.g, quenched.s);
  const stride = nPix * 4;
  for (let p = 0; p < nPix; p += 1) {
    const off = p * 4;
    refView.setFloat32(off, 500, true);
    refView.setFloat32(stride + off, phi1Deg, true);
    refView.setFloat32(2 * stride + off, mod1, true);
    refView.setFloat32(3 * stride + off, 0, true);
    refView.setFloat32(4 * stride + off, 0, true);
  }
  const simfcsPath = join(workDir, 'synthetic_fret.ref');
  writeFileSync(simfcsPath, new Uint8Array(refBuf));

  const fretOutDir = join(workDir, 'out_fret');
  const fretReportPath = join(workDir, 'report_fret.json');
  runCli([
    simfcsPath,
    '-o',
    fretOutDir,
    '--frequency-mhz',
    String(freqMhz),
    '--median-size',
    '1',
    '--median-repeat',
    '0',
    '--enable-fret',
    '--donor-lifetime-ns',
    '3.0',
    '--donor-background',
    '0',
    '--report',
    fretReportPath,
  ]);

  const fretReport = JSON.parse(readFileSync(fretReportPath, 'utf8'));
  assert.equal(fretReport.ok, true);
  assert.equal(fretReport.summary.fret.enabled, true);
  assert.ok(
    Math.abs(fretReport.summary.whole.fretEfficiency.median - 0.5) < 0.005,
    `Expected FRET E ~0.50, got ${fretReport.summary.whole.fretEfficiency.median}`,
  );
  assert.ok(existsSync(fretReport.outputs.fretEfficiencyTif), 'fret_efficiency.tif must exist');

  // Verify metrics.csv has non-blank region name and accurate median FRET E
  const csvLines = readFileSync(fretReport.outputs.metricsCsv, 'utf8').trim().split('\n');
  const wholeRow = csvLines[1].split(',');
  assert.equal(wholeRow[0], 'whole_valid');
  assert.ok(Math.abs(Number(wholeRow[14]) - 0.5) < 0.005);

  process.stdout.write('flim-phasor CLI validation passed\n');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
