import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { VOLUME_COLUMNS, looksLikeCt, parseVolumesCsv, volumesCsv } from '../src/results.js';

// FreeSurfer 8.2.0 mri_synthseg --fast --vol on T1_head (Hugging Face neurodeskorg/webapps 87db4f02).
const freesurfer = await readFile(new URL('fixtures/T1_head_fast_vol.csv', import.meta.url), 'utf8');

test('the volume table has mri_synthseg\'s columns in its order', () => {
  assert.equal(freesurfer.split('\r\n')[0], ['subject', ...VOLUME_COLUMNS].join(','));
});

test('the volume table rewrites FreeSurfer\'s own table byte for byte', () => {
  const { subject, volumes } = parseVolumesCsv(freesurfer);
  assert.equal(subject, 'T1_head');
  assert.equal(volumes['left hippocampus'], 4892.462);
  assert.equal(volumesCsv(subject, volumes), freesurfer);
});

test('whole volumes print with a decimal point, as Python does', () => {
  const volumes = Object.fromEntries(VOLUME_COLUMNS.map((name, index) => [name, index === 0 ? 1500000 : 0.25]));
  const [, row] = volumesCsv('scan', volumes).trim().split('\r\n');
  assert.match(row, /^scan,1500000\.0,0\.25,/);
  assert.equal(row.split(',').length, VOLUME_COLUMNS.length + 1);
});

test('a table without exactly one subject row is refused', () => {
  assert.throws(() => parseVolumesCsv(freesurfer.split('\r\n')[0]), /one header and one subject row/);
  assert.throws(() => parseVolumesCsv(`${freesurfer}${freesurfer.split('\r\n')[1]}\r\n`), /one header and one subject row/);
});

test('looksLikeCt detects Hounsfield CTs (including padded, cropped, clipped) and rejects signed MRIs', () => {
  const fill = (spec) => {
    const out = [];
    for (const [value, count] of spec) {
      for (let i = 0; i < count; i++) out.push(value);
    }
    return Float32Array.from(out);
  };
  // Spline-resampled / fMRIPrep T1w MRI with negative undershoot must stay MRI
  assert.equal(looksLikeCt(Float32Array.of(-42, -12, -0.5, 0, 120, 450, 980)), false);
  // Raw positive MRI
  assert.equal(looksLikeCt(Float32Array.of(0, 115, 944, 1980)), false);
  // Signed phase MRI spanning [-4096, 4096] and [-1000, 1000]
  assert.equal(looksLikeCt(Float32Array.from({ length: 100 }, (_, i) => -4096 + i * 82)), false);
  assert.equal(looksLikeCt(Float32Array.from({ length: 201 }, (_, i) => -1000 + i * 10)), false);
  // A phase ramp in milliradians must give the same answer after masking the background.
  const maskedPhase = new Float32Array(500);
  maskedPhase.set(Float32Array.from({ length: 201 }, (_, i) => -1000 + i * 10));
  assert.equal(looksLikeCt(maskedPhase), false);
  // A constant padding value alone is ambiguous, unlike a clipped CT that also contains fat.
  assert.equal(looksLikeCt(fill([[-200, 40], [35, 35], [150, 5], [800, 20]])), false);
  assert.equal(looksLikeCt(fill([[-200, 2], [35, 50], [150, 5], [800, 43]])), false);
  assert.equal(looksLikeCt(fill([[-850, 40], [35, 35], [150, 5], [800, 20]])), true);
  assert.equal(looksLikeCt(fill([[-200, 40], [-80, 5], [35, 30], [150, 5], [800, 20]])), true);
  // Z-scored MR (bg -900, brain ~1300) and PSIR (symmetric zero-centered background)
  assert.equal(looksLikeCt(fill([[-900, 70], [1300, 30]])), false);
  assert.equal(looksLikeCt(fill([[-1000, 5], [-15, 25], [15, 25], [700, 45]])), false);
  // Non-finite or all-negative values
  assert.equal(looksLikeCt(Float32Array.of(NaN, Infinity, -Infinity)), false);
  assert.equal(looksLikeCt(Float32Array.of(-1000, -500, -10)), false);
  // Standard and gantry-padded Hounsfield head CTs (-1500, -2048, -3024 padding)
  assert.equal(looksLikeCt(fill([[-1024, 50], [-80, 5], [35, 35], [850, 10]])), true);
  assert.equal(looksLikeCt(fill([[-1500, 35], [-1000, 35], [35, 22], [900, 8]])), true);
  assert.equal(looksLikeCt(fill([[-3024, 30], [-1000, 40], [35, 20], [1000, 10]])), true);
  // Resampled or defaced CT padded with >=40% exact zeros while retaining air near -1000 HU
  assert.equal(looksLikeCt(fill([[0, 40], [-1024, 25], [35, 25], [850, 10]])), true);
  assert.equal(looksLikeCt(Float32Array.of(-1024, 0, 40)), true);
  // Cropped CT with <1% air, clipped CT [-500, 1300] and [-100, 300], and skull-stripped CT (-1024 outside)
  assert.equal(looksLikeCt(fill([[-1000, 1], [-80, 10], [35, 160], [1000, 29]])), true);
  assert.equal(looksLikeCt(fill([[-500, 50], [-80, 5], [35, 35], [1300, 10]])), true);
  assert.equal(looksLikeCt(fill([[-100, 50], [35, 40], [300, 10]])), true);
  assert.equal(looksLikeCt(fill([[-1024, 80], [35, 20]])), true);
  // Zero-padded clipped CTs (40% zero background + clipped negative floor at -500 or -200 HU)
  assert.equal(looksLikeCt(fill([[-500, 200], [-80, 50], [35, 250], [900, 100], [0, 400]])), true);
  assert.equal(looksLikeCt(fill([[-200, 150], [-80, 50], [35, 300], [800, 100], [0, 400]])), true);
  // Zero-background QSM (ppb), signed SWI/phase, z-scored T1x100, and negative-ringing resampled MR stay MR
  let seed = 123;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const randn = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
  const zeroBg = (gen) => Float32Array.from({ length: 4000 }, (_, i) => (i < 2000 ? gen() : 0));
  assert.equal(looksLikeCt(zeroBg(() => (rnd() < 0.05 ? 100 + rnd() * 250 : 15 + randn() * 50))), false);
  assert.equal(looksLikeCt(zeroBg(() => (rnd() * 2 - 1) * 500)), false);
  assert.equal(looksLikeCt(zeroBg(() => 50 + randn() * 100)), false);
  assert.equal(looksLikeCt(zeroBg(() => { const u = rnd(); if (u < 0.08) return -180 * rnd() - 10; if (u < 0.65) return 15 + rnd() * 80; if (u < 0.85) return 100 + rnd() * 190; return 300 + rnd() * 500; })), false);
});
