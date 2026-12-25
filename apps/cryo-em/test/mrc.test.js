import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeMrc } from '../../../test-utils/relion-simulator.mjs';
import { displayRange, imagePixels, localMrcFeedback, mrcImage, mrcStatusLabel, pickMrcFile, readMrc } from '../src/mrc.js';

const bytes = buffer => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

/** A file of zeros with the header fields given. */
function mrcFile({ size: [nx, ny, nz], mode, mz, cell, ispg }) {
  const buffer = new ArrayBuffer(1024 + nx * ny * nz * (mode === 12 ? 2 : 4));
  const view = new DataView(buffer);
  for (const [offset, value] of [[0, nx], [4, ny], [8, nz], [12, mode], [28, nx], [32, ny], [36, mz], [88, ispg]]) view.setInt32(offset, value, true);
  cell.forEach((length, axis) => view.setFloat32(40 + 4 * axis, length, true));
  view.setUint8(212, 0x44);
  return buffer;
}

test('reads a float32 volume with its pixel size', () => {
  const data = Float32Array.from({ length: 4 * 3 * 2 }, (_, index) => index - 5);
  const mrc = readMrc(bytes(writeMrc({ nx: 4, ny: 3, nz: 2, data, angpix: 1.77 })));
  assert.deepEqual([mrc.nx, mrc.ny, mrc.nz, mrc.mode, mrc.stack], [4, 3, 2, 2, false]);
  assert.ok(Math.abs(mrc.angpix - 1.77) < 1e-6);
  assert.deepEqual([...mrc.data], [...data]);
});

test('an .mrcs stack is a stack and its images are addressed by index', () => {
  const data = Float32Array.from({ length: 2 * 2 * 3 }, (_, index) => index);
  for (const stack of ['whole', 'appended']) {
    const mrc = readMrc(bytes(writeMrc({ nx: 2, ny: 2, nz: 3, data, stack })), 'images.mrcs');
    assert.equal(mrc.stack, true, stack);
    assert.deepEqual([...mrcImage(mrc, 2)], [8, 9, 10, 11]);
  }
});

// Headers RELION 5.1.1 wrote for the EMPIAR-10204 tutorial.
test('RELION class averages (MZ = NZ) and extracted particles (MZ 1) are stacks', () => {
  const averages = mrcFile({ size: [64, 64, 10], mode: 2, mz: 10, cell: [226.56, 226.56, 10], ispg: 0 });
  const particles = mrcFile({ size: [64, 64, 243], mode: 12, mz: 1, cell: [226.56, 226.56, 1], ispg: 0 });
  for (const [buffer, name, images] of [
    [averages, 'Class2D/job006/run_it040_classes.mrcs', 10],
    [averages, 'RUN_IT040_CLASSES.MRCS', 10],
    [particles, 'Extract/job005/Movies/20170629_00021_frameImage.mrcs', 243],
  ]) {
    const mrc = readMrc(buffer, name);
    assert.deepEqual([mrc.stack, mrc.nz], [true, images], name);
    assert.ok(Math.abs(mrc.angpix - 3.54) < 1e-5, name);
  }
});

test('a 3D map is a volume, also from RELION 5.0 and older, which leave ISPG 0', () => {
  for (const ispg of [0, 1]) {
    const map = mrcFile({ size: [64, 64, 64], mode: 2, mz: 64, cell: [226.56, 226.56, 226.56], ispg });
    for (const name of ['run_class001.mrc', 'run_half1_class001_unfil.mrc', 'mask.mrc', 'initial_model.mrc', 'emd_2984.map']) {
      assert.equal(readMrc(map, name).stack, false, `${name} with ISPG ${ispg}`);
    }
  }
});

test('ISPG 0 with MZ 1 is a stack under any name; one image is never a stack', () => {
  const movie = mrcFile({ size: [4, 4, 24], mode: 2, mz: 1, cell: [4, 4, 1], ispg: 0 });
  assert.equal(readMrc(movie, 'movie.mrc').stack, true);
  const image = mrcFile({ size: [4, 4, 1], mode: 2, mz: 1, cell: [4, 4, 1], ispg: 0 });
  assert.equal(readMrc(image, 'single.mrcs').stack, false);
});

test('reads float16, int16 and big-endian files', () => {
  const header = (mode, little = true) => {
    const buffer = new ArrayBuffer(1024 + 4);
    const view = new DataView(buffer);
    for (const [offset, value] of [[0, 2], [4, 1], [8, 1], [12, mode]]) view.setInt32(offset, value, little);
    view.setUint8(212, little ? 0x44 : 0x11);
    return { buffer, view };
  };
  const half = header(12);
  half.view.setUint16(1024, 0x3c00, true);
  half.view.setUint16(1026, 0xc000, true);
  assert.deepEqual([...readMrc(half.buffer).data], [1, -2]);
  const big = header(1, false);
  big.view.setInt16(1024, -300, false);
  big.view.setInt16(1026, 7, false);
  assert.deepEqual([...readMrc(big.buffer).data], [-300, 7]);
});

test('refuses truncated files and unsupported modes', () => {
  assert.throws(() => readMrc(new ArrayBuffer(100)), /1024-byte header/);
  const short = bytes(writeMrc({ nx: 4, ny: 4, data: new Float32Array(16) })).slice(0, 1030);
  assert.throws(() => readMrc(short), /shorter than its dimensions/);
  const odd = bytes(writeMrc({ nx: 1, ny: 1, data: new Float32Array(1) }));
  new DataView(odd).setInt32(12, 4, true);
  assert.throws(() => readMrc(odd), /mode 4/);
});

test('display pixels put the first file row at the bottom', () => {
  const image = Float32Array.from([0, 0, 10, 10]);
  const pixels = imagePixels(image, 2, 2, [0, 10]);
  assert.deepEqual([pixels[0], pixels[8]], [255, 0]);
  assert.deepEqual(displayRange(Float32Array.from({ length: 101 }, (_, index) => index)), [1, 99]);
});

test('pickMrcFile prefers .mrc and .mrcs files and formats status summaries for maps, micrographs and stacks', () => {
  const note = { name: 'notes.txt' };
  const map = { name: 'emd_2788.mrc' };
  const stack = { name: 'classes.mrcs' };
  assert.equal(pickMrcFile([note, map]), map);
  assert.equal(pickMrcFile([note, stack]), stack);
  assert.equal(pickMrcFile([note]), note);
  assert.equal(pickMrcFile([]), null);

  assert.equal(
    mrcStatusLabel('emd_2788.mrc', { nx: 64, ny: 64, nz: 64, angpix: 1.5, stack: false }),
    'Opened emd_2788.mrc · 64 × 64 × 64 · 1.500 Å/px',
  );
  assert.equal(
    mrcStatusLabel('micrograph.mrc', { nx: 128, ny: 96, nz: 1, angpix: 2.25, stack: false }),
    'Opened micrograph.mrc · 128 × 96 · 2.250 Å/px',
  );
  assert.equal(
    mrcStatusLabel('classes.mrcs', { nx: 32, ny: 32, nz: 10, angpix: 3.54, stack: true }),
    'Opened classes.mrcs · 10 images of 32 × 32',
  );

  // While a job runs, local MRC opens log quietly instead of replacing the running job status.
  const mapMrc = { nx: 64, ny: 64, nz: 64, angpix: 1.5, stack: false };
  assert.deepEqual(
    localMrcFeedback({ name: 'gain.mrc', mrc: mapMrc, connected: true, busy: true }),
    { target: 'log', level: 'info', message: 'Opened gain.mrc · 64 × 64 × 64 · 1.500 Å/px' },
  );
  assert.deepEqual(
    localMrcFeedback({ name: 'emd_2788.mrc', mrc: mapMrc, connected: false, busy: false }),
    { target: 'status', level: 'info', message: 'Opened emd_2788.mrc · 64 × 64 × 64 · 1.500 Å/px' },
  );
  // With a server connected, an unpreviewable MRC mode logs a warning instead of a red status error.
  const modeErr = new Error('MRC mode 4 is not supported');
  assert.deepEqual(
    localMrcFeedback({ name: 'gain.mrc', error: modeErr, connected: true, busy: false }),
    { target: 'log', level: 'warning', message: 'Could not preview gain.mrc: MRC mode 4 is not supported' },
  );
  assert.deepEqual(
    localMrcFeedback({ name: 'gain.mrc', error: modeErr, connected: false, busy: false }),
    { target: 'status', level: 'error', message: 'Could not open gain.mrc: MRC mode 4 is not supported' },
  );
  // A slow local preview that finishes after a newer status notice logs instead of overwriting it.
  assert.deepEqual(
    localMrcFeedback({ name: 'gain.mrc', mrc: mapMrc, connected: true, busy: false, stale: true }),
    { target: 'log', level: 'info', message: 'Opened gain.mrc · 64 × 64 × 64 · 1.500 Å/px' },
  );
  assert.deepEqual(
    localMrcFeedback({ name: 'gain.mrc', error: modeErr, connected: false, busy: false, stale: true }),
    { target: 'log', level: 'warning', message: 'Could not preview gain.mrc: MRC mode 4 is not supported' },
  );
});
