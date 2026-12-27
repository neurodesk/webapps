import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { writeNiftiVolume } from '../src/file-io/nifti-volume.js';
import {
  FileIOController,
  allocateNifti,
  categorizeNeuroFile,
  classifyImageComponent,
  createFloat64Nifti,
  createNiftiFromData,
  createRgb24Nifti,
  createNiftiHeaderFromVolume,
  createNiftiFromVolume,
  decodeNiftiBuffer,
  filesFromDataTransferItems,
  inflateGzip,
  isNiftiFile,
  parseNiftiHeader,
  readNiftiFrames,
  readNiftiHeader,
  readNiftiImageData,
  sameNiftiGrid
} from '../src/file-io/index.js';

function fakeFile(name) {
  return { name };
}

test('a drop keeps transfer order across entry and plain files and across folder batches', async () => {
  const item = entry => ({ webkitGetAsEntry: () => entry });
  const file = (name, delayed = false) => ({
    isFile: true,
    file: resolve => delayed ? setImmediate(() => resolve(fakeFile(name))) : resolve(fakeFile(name)),
  });
  const batches = [[file('first', true), file('second')], [file('third')], []];
  const folder = { name: 'series', isDirectory: true, createReader: () => ({ readEntries: resolve => resolve(batches.shift()) }) };
  const files = await filesFromDataTransferItems([item(file('fixed.nii')), { getAsFile: () => fakeFile('moving.nii') }, item(folder)]);
  assert.deepEqual(files.map(f => f._webkitRelativePath || f.name), ['fixed.nii', 'moving.nii', 'series/first', 'series/second', 'series/third']);
});

test('unreadable files and directories reject the entire drop, including nested entries', { timeout: 2000 }, async () => {
  const denied = new Error('Could not open scan');
  const fail = (_success, reject) => reject?.(denied);
  const file = { isFile: true, file: fail };
  const directory = readEntries => ({ isDirectory: true, name: 'series', createReader: () => ({ readEntries }) });
  for (const entry of [file, directory(fail), directory(resolve => resolve([file]))]) {
    await assert.rejects(filesFromDataTransferItems([{ webkitGetAsEntry: () => entry }]), denied);
  }
});

test('detects NIfTI files', () => {
  assert.equal(isNiftiFile('image.nii'), true);
  assert.equal(isNiftiFile('image.nii.gz'), true);
  assert.equal(isNiftiFile('image.json'), false);
});

test('categorizes QSM bucket files', () => {
  assert.equal(categorizeNeuroFile(fakeFile('sub_mag_e1.nii.gz')), 'magnitude');
  assert.equal(categorizeNeuroFile(fakeFile('sub_phase_e1.nii.gz')), 'phase');
  assert.equal(categorizeNeuroFile(fakeFile('sub_total_fieldmap.nii.gz')), 'totalField');
  assert.equal(categorizeNeuroFile(fakeFile('sub_local_chi.nii.gz')), 'localField');
  assert.equal(categorizeNeuroFile(fakeFile('sub.json')), 'json');
});

test('bucketed FileIOController enforces exclusive field inputs', () => {
  const io = new FileIOController({ mode: 'bucketed' });
  io.addFiles([fakeFile('a_phase.nii.gz'), fakeFile('b_phase.nii.gz')]);
  assert.equal(io.getBucket('phase').length, 2);
  io.addFiles([fakeFile('fieldmap_total.nii.gz')]);
  assert.equal(io.getBucket('phase').length, 0);
  assert.equal(io.getBucket('totalField').length, 1);
  assert.equal(io.getBucket('extra').length, 2);
  assert.equal(io.getInputMode(), 'totalField');
});

test('creates NIfTI output from NiiVue-style volume metadata', () => {
  const header = createNiftiHeaderFromVolume({
    dims: [2, 2, 1],
    pixDims: [0.7, 0.8, 1.5],
    img: new Float32Array([1, 2, 3, 4])
  });
  const output = createFloat64Nifti(new Float64Array([1.25, 2.5, 3.75, 5]), header);
  const parsed = parseNiftiHeader(output);
  assert.deepEqual([parsed.nx, parsed.ny, parsed.nz], [2, 2, 1]);
  assert.deepEqual(parsed.voxelSize.map(value => Number(value.toFixed(2))), [0.7, 0.8, 1.5]);
  const { data } = readNiftiImageData(output, Float64Array);
  assert.deepEqual(Array.from(data), [1.25, 2.5, 3.75, 5]);
});

test('preserves a NiiVue volume scalar datatype when creating NIfTI output', () => {
  const cases = [
    [Int8Array, 256, 8],
    [Uint8Array, 2, 8],
    [Int16Array, 4, 16],
    [Uint16Array, 512, 16],
    [Int32Array, 8, 32],
    [Uint32Array, 768, 32],
    [Float32Array, 16, 32],
    [Float64Array, 64, 64],
  ];

  for (const [TypedArray, datatype, bitpix] of cases) {
    const values = new TypedArray([1, 2, 3, 4]);
    const output = createNiftiFromVolume({ dims: [2, 2, 1], img: values });
    const parsed = parseNiftiHeader(output);
    assert.equal(parsed.datatype, datatype, TypedArray.name);
    assert.equal(parsed.bitpix, bitpix, TypedArray.name);
    assert.deepEqual(Array.from(readNiftiImageData(output, Float64Array).data), [1, 2, 3, 4], TypedArray.name);
  }
});

test('preserves NIfTI intensity scaling when exporting an existing volume', () => {
  const output = createNiftiFromVolume({
    hdr: {
      dims: [3, 1, 1, 1, 1, 1, 1, 1],
      scl_slope: 2,
      scl_inter: 10,
    },
    img: new Uint8Array([3]),
  });

  const parsed = parseNiftiHeader(output);
  assert.equal(parsed.sclSlope, 2);
  assert.equal(parsed.sclInter, 10);
  assert.deepEqual(Array.from(readNiftiImageData(output, Float64Array).data), [16]);
});

test('reads every frame of a 4D NIfTI with its scaling', () => {
  const header = createNiftiHeaderFromVolume({
    hdr: { dims: [4, 2, 1, 1, 3, 1, 1, 1], scl_slope: 2, scl_inter: 1 },
  });
  const view = new DataView(header);
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  const output = new Uint8Array(header.byteLength + 12);
  output.set(new Uint8Array(header));
  output.set(new Uint8Array(new Int16Array([0, 1, 2, 3, 4, 5]).buffer), header.byteLength);
  const { data, dims, frames } = readNiftiFrames(output, Float64Array);
  assert.deepEqual(dims, [2, 1, 1]);
  assert.equal(frames, 3);
  assert.deepEqual(Array.from(data), [1, 3, 5, 7, 9, 11]);
  assert.deepEqual(Array.from(readNiftiImageData(output, Float64Array).data), [1, 3]);
});

test('writes a 4D map when dims name a frame count, and a 3D one from a 4D source otherwise', () => {
  const source = createNiftiHeaderFromVolume({ hdr: { dims: [4, 2, 1, 1, 5, 1, 1, 1] } });
  const vectors = createNiftiFromData(new Float32Array([1, 0, 0, 1, 0, 0]), source, { dims: [2, 1, 1, 3] });
  const parsed = parseNiftiHeader(vectors);
  assert.deepEqual(parsed.dims.slice(0, 5), [4, 2, 1, 1, 3]);
  const { data, frames } = readNiftiFrames(vectors);
  assert.equal(frames, 3);
  assert.deepEqual(Array.from(data), [1, 0, 0, 1, 0, 0]);
  const scalar = parseNiftiHeader(createNiftiFromData(new Float32Array([1, 2]), source));
  assert.deepEqual(scalar.dims.slice(0, 5), [3, 2, 1, 1, 1]);
});

test('writes RGB24 colour images as one byte triplet per voxel', () => {
  const source = createNiftiHeaderFromVolume({ hdr: { dims: [3, 2, 1, 1], scl_slope: 2 } });
  const output = createRgb24Nifti(new Uint8Array([255, 0, 0, 0, 128, 255]), source, [2, 1, 1]);
  const parsed = parseNiftiHeader(output);
  assert.equal(new DataView(output).getInt16(70, true), 128);
  assert.equal(new DataView(output).getInt16(72, true), 24);
  assert.deepEqual(parsed.dims.slice(0, 4), [3, 2, 1, 1]);
  assert.equal(output.byteLength, 352 + 6);
  assert.deepEqual(Array.from(new Uint8Array(output, 352)), [255, 0, 0, 0, 128, 255]);
  assert.throws(() => createRgb24Nifti(new Uint8Array(4), source), /byte triplets/);
});

test('resets source scaling when writing newly derived voxel data', () => {
  const sourceHeader = createNiftiHeaderFromVolume({
    hdr: { dims: [3, 1, 1, 1], scl_slope: 2, scl_inter: 10 },
  });
  const output = createNiftiFromData(new Uint8Array([3]), sourceHeader);
  const parsed = parseNiftiHeader(output);

  assert.equal(parsed.sclSlope, 1);
  assert.equal(parsed.sclInter, 0);
  assert.deepEqual(Array.from(readNiftiImageData(output, Float64Array).data), [3]);
});

test('single-image conversion rejects ambiguous series', async () => {
  const { DicomController, readSingleImage } = await import('../src/file-io/index.js');
  await assert.rejects(readSingleImage([fakeFile('one.nii'), fakeFile('two.nii')]), /one NIfTI/);
  const moduleUrl = `data:text/javascript,${encodeURIComponent(
    "export const runDcm2niix = async () => [new File([''], 'series1.nii'), new File([''], 'series2.nii')];")}`;
  const controller = new DicomController({ requireSingle: true, moduleUrl });
  await assert.rejects(controller.convertFiles([fakeFile('slice.IMA')]), /one series at a time/);
  assert.equal(controller.converting, false);
});

test('classifies image components from sidecars before names', () => {
  const bruker = (phase) => ({ Manufacturer: 'Bruker', ImageType: ['ORIGINAL', 'PRIMARY', 'MULTIECHO', 'NONE', ...(phase ? ['PHASE'] : [])] });
  assert.equal(classifyImageComponent('_MGE_phaseimage_lowres_90001_e1.nii', bruker(false)), 'magnitude');
  assert.equal(classifyImageComponent('_MGE_phaseimage_lowres_90002_e1_ph.nii', bruker(true)), 'phase');
  assert.equal(classifyImageComponent('phase.nii.gz', { ImageType: ['ORIGINAL', 'PRIMARY', 'M'] }), 'magnitude');
  assert.equal(classifyImageComponent('localizer.nii', { ImageType: ['ORIGINAL', 'PRIMARY', 'LOCALIZER'] }), 'extra');
  assert.equal(classifyImageComponent('scan.nii', { ComplexImageComponent: 'REAL' }), 'extra');
  assert.equal(classifyImageComponent('sub-1_echo-01_part-mag_MEGRE.nii', { ImageType: ['ORIGINAL', 'PRIMARY', 'OTHER'] }), 'magnitude');
  assert.equal(classifyImageComponent('sub-1_echo-01_part-phase_MEGRE.nii', { ImageType: ['ORIGINAL', 'PRIMARY', 'OTHER'] }), 'phase');
  assert.equal(classifyImageComponent('sub-1_part-imag_MEGRE.nii'), 'extra');
  assert.equal(classifyImageComponent('scan_e2.nii'), 'magnitude');
  assert.equal(classifyImageComponent('scan_e2_ph.nii'), 'phase');
  assert.equal(classifyImageComponent('scan.nii'), null);
});

test('a phase token is not hidden by an echo suffix or a protocol name', () => {
  assert.equal(categorizeNeuroFile(fakeFile('sub_phase_e1.nii.gz')), 'phase');
  assert.equal(categorizeNeuroFile(fakeFile('_MGE_phaseimage_lowres_90001_e1.nii')), 'magnitude');
  assert.notEqual(categorizeNeuroFile(fakeFile('swi_phaseimage.nii')), 'phase');
});

function gridHeader() {
  const buffer = new ArrayBuffer(352);
  const view = new DataView(buffer);
  view.setInt32(0, 348, true);
  [96, 82, 18].forEach((dim, i) => view.setInt16(42 + i * 2, dim, true));
  [1, 0.167, 0.195, 0.8].forEach((value, i) => view.setFloat32(76 + i * 4, value, true));
  view.setInt16(254, 1, true);
  view.setUint8(123, 2);
  [0.167, 0, 0, -8, 0, 0.195, 0, -1, 0, 0, 0.8, -8].forEach((value, i) => view.setFloat32(280 + i * 4, value, true));
  return buffer;
}

test('sameNiftiGrid allows float32 rounding but rejects translated and flipped grids', () => {
  const a = gridHeader();
  const b = gridHeader();
  const view = new DataView(b);
  view.setFloat32(292, -8.000002, true);
  assert.equal(sameNiftiGrid(a, b), true);
  view.setFloat32(292, -7, true);
  assert.equal(sameNiftiGrid(a, b), false);
  view.setFloat32(292, -8, true);
  view.setFloat32(280, -0.167, true);
  assert.equal(sameNiftiGrid(a, b), false);
});

test('sameNiftiGrid matches qform-only and sform headers of one grid', () => {
  const a = gridHeader();
  const b = gridHeader();
  const view = new DataView(b);
  view.setInt16(254, 0, true);
  view.setInt16(252, 1, true);
  [-8, -1, -8].forEach((value, i) => view.setFloat32(268 + i * 4, value, true));
  assert.equal(sameNiftiGrid(a, b), true);
  view.setFloat32(76, -1, true);
  assert.equal(sameNiftiGrid(a, b), false);
});

test('sameNiftiGrid honours spatial units and rejects non-finite transforms', () => {
  const a = gridHeader();
  const b = gridHeader();
  const view = new DataView(b);
  view.setUint8(123, 1);
  for (let offset = 280; offset < 328; offset += 4) view.setFloat32(offset, view.getFloat32(offset, true) / 1000, true);
  assert.equal(sameNiftiGrid(a, b), true);
  view.setFloat32(280, NaN, true);
  assert.equal(sameNiftiGrid(a, b), false);
});

test('sameNiftiGrid rejects different dimensions', () => {
  const b = gridHeader();
  new DataView(b).setInt16(46, 19, true);
  assert.equal(sameNiftiGrid(gridHeader(), b), false);
});

test('gzip size limits reject excess output without confusing a complete read with a header prefix', async () => {
  const raw = new Uint8Array(65536).fill(42);
  const gzip = gzipSync(raw);
  assert.deepEqual(await inflateGzip(gzip, { maxOutputBytes: raw.length }), raw);
  await assert.rejects(inflateGzip(gzip, { maxOutputBytes: raw.length - 1 }), /maximum allowed size.*65535/);
  await assert.rejects(decodeNiftiBuffer(gzip, { maxOutputBytes: 1024 }), /maximum allowed size.*1024/);
  const damaged = Uint8Array.from(gzip);
  damaged[damaged.length - 8] ^= 1;
  await assert.rejects(inflateGzip(damaged), /damaged/);
  await assert.rejects(inflateGzip(gzip.subarray(0, -1)), /truncated|damaged/);
});

test('gzip uses the declared series size across frames and still limits trailing data', async () => {
  const offset = 2048;
  const dims = [32, 32, 4, 6];
  const size = offset + 32 * 32 * 4 * 6 * Float32Array.BYTES_PER_ELEMENT;
  const options = { fallbackMaxBytes: 1024 };
  for (const little of [true, false]) {
    const raw = new Uint8Array(size + 16);
    const view = new DataView(raw.buffer);
    view.setInt32(0, 348, little);
    [dims.length, ...dims].forEach((n, i) => view.setInt16(40 + 2 * i, n, little));
    view.setInt16(70, 16, little);
    view.setInt16(72, 32, little);
    view.setFloat32(108, offset, little);
    raw.set([110, 43, 49, 0], 344);
    view.setFloat32(size - 4, 42, little);
    const gzip = gzipSync(raw);
    assert.deepEqual(await inflateGzip(gzip, options), raw);
    await assert.rejects(inflateGzip(gzip, { maxOutputBytes: size - 1 }), /maximum allowed size/);
    view.setInt16(48, 1, little);
    await assert.rejects(inflateGzip(gzipSync(raw)), /NIfTI.*declared/);
    view.setInt16(40, 8, little);
    await assert.rejects(inflateGzip(gzipSync(raw), options), /maximum allowed size.*1024/);
  }
  const v2 = new Uint8Array(writeNiftiVolume({
    version: 2,
    dims: [8, 8, 8],
    data: new Uint16Array(512).fill(1234),
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  }));
  assert.deepEqual(await inflateGzip(gzipSync(v2), options), v2);
  await assert.rejects(inflateGzip(gzipSync(new Uint8Array(1025)), options), /maximum allowed size.*1024/);
});

test('decodeNiftiBuffer decodes gzip whole or only the first maxBytes', async () => {
  const { gzipSync } = await import('node:zlib');
  const { decodeNiftiBuffer } = await import('../src/file-io/index.js');
  // Large and varied enough that the decompressor emits several chunks.
  const original = new Uint8Array(1 << 20).map((_, i) => (i * 2654435761) >>> 24);
  const gz = gzipSync(original);
  assert.equal(await decodeNiftiBuffer(original.buffer), original.buffer);
  const whole = new Uint8Array(await decodeNiftiBuffer(gz));
  assert.deepEqual(whole, original);
  const head = new Uint8Array(await decodeNiftiBuffer(gz, { maxBytes: 352 }));
  assert.ok(head.length >= 352);
  assert.ok(head.length < original.length);
  assert.deepEqual(head.slice(0, 352), original.slice(0, 352));
});


test('readNiftiHeader reads the dims of a plain or gzipped file without loading the image', async () => {
  const { gzipSync } = await import('node:zlib');
  const [nx, ny, nz] = [256, 256, 64];
  const bytes = new Uint8Array(352 + nx * ny * nz * 2);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  [3, nx, ny, nz, 1, 1, 1, 1].forEach((size, axis) => view.setInt16(40 + 2 * axis, size, true));
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  const reads = [];
  const { arrayBuffer } = Blob.prototype;
  Blob.prototype.arrayBuffer = function () {
    reads.push(this.size);
    return arrayBuffer.call(this);
  };
  try {
    for (const file of [new File([bytes], 'scan.nii'), new File([gzipSync(bytes)], 'scan.nii.gz')]) {
      const header = await readNiftiHeader(file);
      assert.deepEqual([header.nx, header.ny, header.nz], [nx, ny, nz], file.name);
      assert.ok(reads.every(size => size <= 352), `${file.name} read ${Math.max(...reads)} bytes at once`);
      reads.length = 0;
    }
  } finally {
    Blob.prototype.arrayBuffer = arrayBuffer;
  }
});

test('reads orientation codes in both byte orders without changing affine or scaling', () => {
  for (const littleEndian of [true, false]) {
    const bytes = new ArrayBuffer(352);
    const view = new DataView(bytes);
    view.setInt32(0, 348, littleEndian);
    view.setInt16(40, 3, littleEndian);
    for (let axis = 1; axis <= 3; axis++) {
      view.setInt16(40 + axis * 2, 2, littleEndian);
      view.setFloat32(76 + axis * 4, axis, littleEndian);
    }
    view.setFloat32(112, 2, littleEndian);
    view.setFloat32(116, 10, littleEndian);
    view.setInt16(252, 1, littleEndian);
    view.setInt16(254, 4, littleEndian);
    const affine = [[2, 0, 0, 12], [0, 3, 0, 13], [0, 0, 4, 14], [0, 0, 0, 1]];
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 4; col++) view.setFloat32(280 + row * 16 + col * 4, affine[row][col], littleEndian);
    }
    const header = parseNiftiHeader(bytes);
    assert.equal(header.qformCode, 1);
    assert.equal(header.sformCode, 4);
    assert.equal(header.littleEndian, littleEndian);
    assert.equal(header.sclSlope, 2);
    assert.equal(header.sclInter, 10);
    assert.deepEqual(header.affine.map(row => Array.from(row)), affine);
  }
});

test('allocateNifti writes the bytes createNiftiFromData writes, filled in place', () => {
  const source = createNiftiHeaderFromVolume({ hdr: { dims: [4, 3, 2, 2, 2, 1, 1, 1], pixDims: [1, 2, 2, 2, 1, 1, 1, 1] } });
  const header = new Uint8Array(source.slice(0, 352));
  new DataView(header.buffer).setInt16(70, 4, true);
  new DataView(header.buffer).setFloat32(112, 2, true);
  const values = Float32Array.from({ length: 24 }, (_, i) => (i % 5) * 3.25 - 2);
  for (const options of [{ dims: [3, 2, 2, 2] }, { dims: [3, 2, 2, 2], range: 'auto' }, { spacing: [1, 1, 3], calMax: 4 }]) {
    const expected = new Uint8Array(createNiftiFromData(values, header, options));
    const output = allocateNifti(header, Float32Array, values.length, options);
    assert.equal(output.data.buffer, output.buffer);
    output.data.set(values);
    assert.deepEqual(new Uint8Array(output.finish()), expected);
  }
  // A calMax found while the voxels were written gives the bytes of the scan over them.
  const found = allocateNifti(header, Float32Array, values.length, { dims: [3, 2, 2, 2] });
  found.data.set(values);
  const max = values.reduce((a, b) => Math.max(a, b));
  assert.deepEqual(new Uint8Array(found.finish({ dims: [3, 2, 2, 2], calMax: max })), new Uint8Array(createNiftiFromData(values, header, { dims: [3, 2, 2, 2] })));
  const big = new Uint8Array(header);
  const bigView = new DataView(big.buffer);
  bigView.setInt32(0, 348, false);
  bigView.setFloat32(108, 352, false);
  assert.equal(allocateNifti(big, Float32Array, 24), null);
  assert.throws(() => allocateNifti(header, Array, 24), /Unsupported volume datatype/);
});

test('createNiftiFromData keeps exact raw max by default and supports opt-in robust cal_max without clipping masked volumes or labels', () => {
  const header = createNiftiHeaderFromVolume({ dims: [32, 32, 1] });
  const calMaxOf = (buffer) => new DataView(buffer).getFloat32(124, true);

  // Brain intensity band [100..1000] plus a 65535 ringing spike:
  // default preserves exact raw max for byte-reproducible reference baselines, while opt-in 'robust' rejects the spike.
  const spiked = new Float32Array(1024);
  for (let i = 0; i < 1023; i++) spiked[i] = 100 + (i % 901);
  spiked[1023] = 65535;
  assert.equal(calMaxOf(createNiftiFromData(spiked, header)), 65535);
  const robustOut = createNiftiFromData(spiked, header, { calMax: 'robust' });
  const robustMax = calMaxOf(robustOut);
  assert.ok(robustMax >= 950 && robustMax <= 1000, `expected robust cal_max near 1000, got ${robustMax}`);

  // allocateNifti matches createNiftiFromData bit-for-bit with calMax: 'robust'.
  const allocated = allocateNifti(header, Float32Array, spiked.length, { calMax: 'robust' });
  allocated.data.set(spiked);
  assert.deepEqual(new Uint8Array(allocated.finish()), new Uint8Array(robustOut));

  // Skull-stripped volume (92% zeros + 8% foreground uniform 100..1000 + one 65535 spike) ignores zeros and preserves ~982, not ~785.
  const skullStripped = new Float32Array(10000);
  for (let i = 0; i < 780; i++) skullStripped[i] = 100 + (900 * i) / 779;
  skullStripped[780] = 65535;
  const strippedMax = calMaxOf(createNiftiFromData(skullStripped, createNiftiHeaderFromVolume({ dims: [100, 100, 1] }), { calMax: 'robust' }));
  assert.ok(strippedMax >= 960 && strippedMax <= 1000, `expected skull-stripped robust cal_max near 982, got ${strippedMax}`);

  // Sparse foreground (>98% zeros + foreground 100..199 + one 65535 hot pixel) stays visible and excludes the spike.
  const sparse = new Float32Array(10000);
  for (let i = 0; i < 100; i++) sparse[9899 + i] = 100 + i;
  sparse[9999] = 65535;
  const sparseMax = calMaxOf(createNiftiFromData(sparse, createNiftiHeaderFromVolume({ dims: [100, 100, 1] }), { calMax: 'robust' }));
  assert.ok(sparseMax >= 190 && sparseMax <= 199, `expected sparse foreground cal_max ~198, got ${sparseMax}`);

  // 8-bit and 16-bit integer label volumes preserve their highest discrete label ID by default.
  const labels8 = new Uint8Array(1024);
  labels8[500] = 200;
  assert.equal(calMaxOf(createNiftiFromData(labels8, header)), 200);
  assert.equal(calMaxOf(createNiftiFromData(labels8, header, { calMax: 'robust' })), 200);
  const labels16 = new Uint16Array(1024);
  for (let i = 0; i < 140; i++) labels16[i] = 1 + (i % 50);
  labels16[140] = 2035;
  assert.equal(calMaxOf(createNiftiFromData(labels16, header)), 2035);
});

test('decodeNiftiBuffer reports truncated gzip cleanly instead of Failed to fetch and readNiftiImageData reports truncated payloads', async () => {
  const valid = createNiftiFromVolume({ dims: [4, 4, 4], img: new Float32Array(64) });
  const gz = gzipSync(new Uint8Array(valid));
  const truncatedGz = gz.subarray(0, Math.floor(gz.length / 2));
  await assert.rejects(
    decodeNiftiBuffer(truncatedGz),
    (err) => /truncated|damaged/i.test(err.message) && !/Failed to fetch/i.test(err.message),
  );
  // Valid gzip still decodes completely.
  const full = await decodeNiftiBuffer(gz);
  assert.equal(full.byteLength, valid.byteLength);

  // Uncompressed NIfTI cut short in its voxel payload reports truncation, not "Invalid image size."
  const truncatedRaw = valid.slice(0, valid.byteLength - 16);
  assert.throws(() => readNiftiImageData(truncatedRaw), /truncated/i);

  // Multi-member gzip (bgzip) and trailing zero padding either decode completely (on runtimes whose
  // DecompressionStream supports them) or explain the browser decoder limit rather than calling a
  // valid stream damaged.
  const half = Math.floor(valid.byteLength / 2);
  const member1 = gzipSync(new Uint8Array(valid, 0, half));
  const member2 = gzipSync(new Uint8Array(valid, half));
  const multiMember = new Uint8Array(member1.length + member2.length);
  multiMember.set(member1, 0);
  multiMember.set(member2, member1.length);
  const padded = new Uint8Array(gz.length + 64);
  padded.set(gz, 0);
  for (const input of [multiMember, padded]) {
    try {
      const decoded = await decodeNiftiBuffer(input);
      assert.equal(decoded.byteLength, valid.byteLength);
    } catch (err) {
      assert.match(err.message, /multiple compressed members|trailing padding/i);
      assert.doesNotMatch(err.message, /damaged/i);
    }
  }

  // Deterministically verify Chromium's trailing-data DecompressionStream error across Node versions.
  const OriginalDecompressionStream = globalThis.DecompressionStream;
  globalThis.DecompressionStream = class {
    constructor() {
      const writable = new WritableStream();
      const readable = new ReadableStream({
        pull() {
          throw new TypeError('Junk found after end of compressed data');
        },
      });
      return { writable, readable };
    }
  };
  try {
    await assert.rejects(
      decodeNiftiBuffer(multiMember),
      (err) => /multiple compressed members|trailing padding/i.test(err.message) && !/damaged/i.test(err.message),
    );
  } finally {
    globalThis.DecompressionStream = OriginalDecompressionStream;
  }
});
