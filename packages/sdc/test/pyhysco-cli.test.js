import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readNiftiVolume, writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { resolvePhaseEncoding } from '../src/pyhysco-node.js';

const CLI = fileURLToPath(new URL('../bin/sdc.js', import.meta.url));

function makeSyntheticPair(dims = [16, 16, 8]) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const img1 = new Float32Array(n);
  const img2 = new Float32Array(n);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const cz = (nz - 1) / 2;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + nx * (y + ny * z);
        const r1 = Math.hypot((x - cx) / 5, (y - (cy + 0.6)) / 5, (z - cz) / 3);
        const r2 = Math.hypot((x - cx) / 5, (y - (cy - 0.6)) / 5, (z - cz) / 3);
        img1[idx] = r1 < 1 ? 500 * (1 - r1 * r1) + 50 : 0;
        img2[idx] = r2 < 1 ? 500 * (1 - r2 * r2) + 50 : 0;
      }
    }
  }
  const affine = [
    [2, 0, 0, -16],
    [0, 2, 0, -16],
    [0, 0, 2, -8],
    [0, 0, 0, 1],
  ];
  return {
    nii1: gzipSync(writeNiftiVolume({ data: img1, dims, affine }, 'synthetic AP')),
    nii2: gzipSync(writeNiftiVolume({ data: img2, dims, affine }, 'synthetic PA')),
    dims,
  };
}

test('sdc pyhysco emits corrected1, corrected2, and Hz field with exact BIDS sidecars', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sdc-pyhysco-exact-'));
  try {
    const { nii1, nii2, dims } = makeSyntheticPair();
    const p1 = join(work, 'ep2d_AP.nii.gz');
    const p2 = join(work, 'ep2d_PA.nii.gz');
    await writeFile(p1, nii1);
    await writeFile(p2, nii2);
    await writeFile(join(work, 'ep2d_AP.json'), JSON.stringify({ PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.04 }));
    await writeFile(join(work, 'ep2d_PA.json'), JSON.stringify({ PhaseEncodingDirection: 'j', TotalReadoutTime: 0.04 }));

    const outDir = join(work, 'out');
    const reportPath = join(work, 'report.json');
    execFileSync(process.execPath, [CLI, 'pyhysco', p1, p2, outDir, '--single-volume', '--report', reportPath], {
      encoding: 'utf8',
    });

    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    const { schemaVersion, app, operation, ok } = report;
    assert.deepEqual({ schemaVersion, app, operation, ok }, { schemaVersion: 1, app: 'sdc', operation: 'pyhysco', ok: true });
    const roles = new Set(report.artifacts.map((a) => a.role));
    assert.equal(roles.has('corrected1'), true);
    assert.equal(roles.has('corrected2'), true);
    assert.equal(roles.has('field'), true);
    assert.equal(report.provenance.polarityAssumed, false);
    assert.equal(report.provenance.readoutAssumed, false);
    assert.equal(report.provenance.fieldPublished, true);

    const fieldArt = report.artifacts.find((a) => a.role === 'field');
    const fieldVol = readNiftiVolume(await readFile(fieldArt.path), { decompress: gunzipSync });
    assert.deepEqual(fieldVol.dims, dims);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('sdc pyhysco Philips PhaseEncodingAxis fallback omits ambiguous Hz field unless --pe-dir is explicit', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sdc-pyhysco-philips-'));
  try {
    const { nii1, nii2 } = makeSyntheticPair();
    const p1 = join(work, 'epi_AP.nii.gz');
    const p2 = join(work, 'epi_PA.nii.gz');
    await writeFile(p1, nii1);
    await writeFile(p2, nii2);
    await writeFile(join(work, 'epi_AP.json'), JSON.stringify({ PhaseEncodingAxis: 'j', TotalReadoutTime: 0.04 }));
    await writeFile(join(work, 'epi_PA.json'), JSON.stringify({ PhaseEncodingAxis: 'j', TotalReadoutTime: 0.04 }));

    const outAuto = join(work, 'out-auto');
    const repAuto = join(work, 'rep-auto.json');
    execFileSync(process.execPath, [CLI, 'pyhysco', p1, p2, outAuto, '--pe-dir', 'auto', '--single-volume', '--report', repAuto], {
      encoding: 'utf8',
    });
    const rAuto = JSON.parse(await readFile(repAuto, 'utf8'));
    const autoRoles = new Set(rAuto.artifacts.map((a) => a.role));
    assert.equal(autoRoles.has('corrected1'), true);
    assert.equal(autoRoles.has('corrected2'), true);
    assert.equal(autoRoles.has('field'), false);
    assert.equal(rAuto.provenance.polarityAssumed, true);
    assert.equal(rAuto.provenance.fieldPublished, false);

    const outExplicit = join(work, 'out-explicit');
    const repExplicit = join(work, 'rep-explicit.json');
    execFileSync(process.execPath, [CLI, 'pyhysco', p1, p2, outExplicit, '--pe-dir', 'j-', '--single-volume', '--report', repExplicit], {
      encoding: 'utf8',
    });
    const rExp = JSON.parse(await readFile(repExplicit, 'utf8'));
    const expRoles = new Set(rExp.artifacts.map((a) => a.role));
    assert.equal(expRoles.has('field'), true);
    assert.equal(rExp.provenance.polarityAssumed, false);
    assert.equal(rExp.provenance.fieldPublished, true);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('resolvePhaseEncoding enforces sidecar direction and axis checks even when --pe-dir is explicit', () => {
  // Same-direction pair must be refused even with explicit --pe-dir
  assert.throws(
    () => resolvePhaseEncoding({
      peDir: 'j',
      sidecar1: { PhaseEncodingDirection: 'j' },
      sidecar2: { PhaseEncodingDirection: 'j' },
    }),
    /do not have opposite PhaseEncodingDirection/,
  );

  // Axis conflict between explicit --pe-dir and sidecars must be refused
  assert.throws(
    () => resolvePhaseEncoding({
      peDir: 'i',
      sidecar1: { PhaseEncodingDirection: 'j-' },
      sidecar2: { PhaseEncodingDirection: 'j' },
    }),
    /conflicts with image1 sidecar axis/,
  );

  // Signed image1 with orthogonal image2 PhaseEncodingAxis must be refused
  assert.throws(
    () => resolvePhaseEncoding({
      peDir: 'auto',
      sidecar1: { PhaseEncodingDirection: 'j-' },
      sidecar2: { PhaseEncodingAxis: 'i' },
    }),
    /disagree on phase-encoding axis/,
  );

  // Explicit --pe-dir matching Philips PhaseEncodingAxis supplies polarity cleanly
  const ok = resolvePhaseEncoding({
    peDir: 'j-',
    sidecar1: { PhaseEncodingAxis: 'j' },
    sidecar2: { PhaseEncodingAxis: 'j' },
  });
  assert.deepEqual(ok, { direction: 'j-', polarityAssumed: false, source: 'cli' });
});
