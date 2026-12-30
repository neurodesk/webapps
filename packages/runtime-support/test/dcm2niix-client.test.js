import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import {
  extractDcm2niixWarnings,
  formatDcm2niixError,
  isEquidistantResampleName,
  normalizeBigEndian8BitOwFiles,
  parseSidecarJsonText,
  readDiffusionSeries,
  readImageFiles,
  readImageSeries,
  runDcm2niix,
  sanitizeJsonControlChars,
} from '../src/dcm2niix-client/index.ts';

function file(name, text = '') {
  return new File([text], name);
}

async function withFakeWorker(outputs, run) {
  const calls = [];
  const OriginalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
    }

    postMessage(message) {
      calls.push({ cmd: message.cmd, inputs: message.fileList.map((entry) => entry.file.name) });
      queueMicrotask(() => this.onmessage?.({ data: { type: 'result', convertedFiles: outputs, exitCode: 0, log: ['done'] } }));
    }

    terminate() {}
  };
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.Worker = OriginalWorker;
  }
}

test('readImageSeries pairs converted images with their sidecars by stem, without anonymisation', async () => {
  const outputs = [
    file('t1_mprage_2.nii.gz'),
    file('t1_mprage_2.json', JSON.stringify({ PatientName: 'Doe^Jane', SeriesNumber: 2 })),
    file('flair_3.nii'),
    file('dwi_4.nii'),
    file('dwi_4.json', '{not json'),
    file('dwi_4.bval'),
    file('localizer_1.json', JSON.stringify({ SeriesNumber: 1 })),
  ];
  const { result, calls } = await withFakeWorker(outputs, () => readImageSeries([file('IM0001'), file('IM0002.dcm')]));
  assert.deepEqual(
    result.map(({ image, sidecar }) => [image.name, sidecar]),
    [
      ['t1_mprage_2.nii.gz', { PatientName: 'Doe^Jane', SeriesNumber: 2 }],
      ['flair_3.nii', null],
      ['dwi_4.nii', null],
    ],
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].inputs, ['IM0001', 'IM0002.dcm']);
  assert.deepEqual(calls[0].cmd, ['-f', '%p_%t_%s', '-ba', 'n']);
});

test('readImageSeries keeps dcm2niix sidecar anonymisation when asked to', async () => {
  const outputs = [file('t1_2.nii'), file('t1_2.json', JSON.stringify({ SeriesNumber: 2 }))];
  const { result, calls } = await withFakeWorker(outputs, () => readImageSeries([file('IM0001')], { anonymizeSidecar: true }));
  assert.deepEqual(result.map(({ image, sidecar }) => [image.name, sidecar]), [['t1_2.nii', { SeriesNumber: 2 }]]);
  assert.deepEqual(calls[0].cmd, ['-f', '%p_%t_%s'], 'no -ba n: dcm2niix drops PatientName, PatientBirthDate and the other identifiers');
});

test('readImageSeries pairs direct volumes with supplied sidecars and ignores stray JSON', async () => {
  const { result, calls } = await withFakeWorker([], () => readImageSeries([
    file('sub-01_T1w.json', JSON.stringify({ RepetitionTime: 2.3 })),
    file('sub-01_T1w.nii.gz'),
    file('sub-01_FLAIR.nii'),
    file('sub-01_dwi.json', JSON.stringify({ EchoTime: 0.08 })),
    file('sub-01_bold.json', '[1, 2]'),
    file('sub-01_bold.nii'),
  ]));
  assert.deepEqual(
    result.map(({ image, sidecar }) => [image.name, sidecar]),
    [
      ['sub-01_T1w.nii.gz', { RepetitionTime: 2.3 }],
      ['sub-01_FLAIR.nii', null],
      ['sub-01_bold.nii', null],
    ],
  );
  assert.equal(calls.length, 0);
});

test('readImageSeries lists direct volumes before converted series and refuses a conversion without images', async () => {
  const { result } = await withFakeWorker([file('scan_5.nii'), file('scan_5.json', '{}')], () => readImageSeries([file('direct.nii'), file('IM0001')]));
  assert.deepEqual(result.map(({ image, sidecar }) => [image.name, sidecar]), [['direct.nii', null], ['scan_5.nii', {}]]);
  await assert.rejects(
    withFakeWorker([file('scan_5.json', '{}')], () => readImageSeries([file('IM0001')])),
    /No images produced\. Choose NIfTI files or a complete DICOM series\. \(dcm2niix: done\)/,
  );
});

test('readImageFiles keeps dcm2niix anonymisation and its niftiOnly contract', async () => {
  const outputs = [file('scan_5.nii'), file('scan_5.json', '{}')];
  const filtered = await withFakeWorker(outputs, () => readImageFiles([file('direct.nii.gz'), file('notes.json'), file('IM0001')]));
  assert.deepEqual(filtered.result.map((image) => image.name), ['direct.nii.gz', 'scan_5.nii']);
  assert.deepEqual(filtered.calls[0].cmd, ['-f', '%p_%t_%s']);
  assert.deepEqual(filtered.calls[0].inputs, ['IM0001']);
  const unfiltered = await withFakeWorker(outputs, () => readImageFiles([file('IM0001')], { niftiOnly: false }));
  assert.deepEqual(unfiltered.result.map((image) => image.name), ['scan_5.nii', 'scan_5.json']);
});

test('readImageSeries honours an aborted signal before starting dcm2niix', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stopped'));
  const { calls } = await withFakeWorker([], async () => {
    await assert.rejects(readImageSeries([file('IM0001')], { signal: controller.signal }), /stopped/);
  });
  assert.equal(calls.length, 0);
});

test('readDiffusionSeries pairs converted DWI with its bval, bvec and sidecar by stem', async () => {
  const outputs = [
    file('t1_2.nii'),
    file('dwi_4.nii'),
    file('dwi_4.json', JSON.stringify({ PhaseEncodingDirection: 'j-' })),
    file('dwi_4.bval', '0 1000'),
    file('dwi_4.bvec', '0 1\n0 0\n0 0'),
  ];
  const { result } = await withFakeWorker(outputs, () => readDiffusionSeries([file('IM0001')]));
  assert.deepEqual(
    result.map(({ image, bval, bvec, sidecar }) => [image.name, bval?.name ?? null, bvec?.name ?? null, sidecar]),
    [
      ['t1_2.nii', null, null, null],
      ['dwi_4.nii', 'dwi_4.bval', 'dwi_4.bvec', { PhaseEncodingDirection: 'j-' }],
    ],
  );
});

test('readDiffusionSeries pairs one direct volume with differently named gradients', async () => {
  const { result, calls } = await withFakeWorker([], () => readDiffusionSeries([
    file('data.nii.gz'),
    file('bvals.bval'),
    file('bvecs.bvec'),
  ]));
  assert.deepEqual(
    result.map(({ image, bval, bvec }) => [image.name, bval?.name, bvec?.name]),
    [['data.nii.gz', 'bvals.bval', 'bvecs.bvec']],
  );
  assert.equal(calls.length, 0);
});

test('readDiffusionSeries takes FSL bvals and bvecs files, with or without a stem', async () => {
  for (const [bval, bvec] of [['bvals', 'bvecs'], ['dwi.bvals', 'dwi.bvecs']]) {
    const { result, calls } = await withFakeWorker([], () => readDiffusionSeries([
      file('data.nii.gz'),
      file(bval),
      file(bvec),
    ]));
    assert.deepEqual(result.map(({ bval: b, bvec: v }) => [b?.name, v?.name]), [[bval, bvec]]);
    assert.equal(calls.length, 0, `${bval} must not go to dcm2niix`);
  }
});

test('readDiffusionSeries pairs a single optional gradient file independently', async () => {
  for (const name of ['bvals', 'bvecs', 'grad.bval', 'grad.bvec']) {
    const gradient = file(name, '0 1000');
    const { result, calls } = await withFakeWorker([], () => readDiffusionSeries([
      file('data.nii.gz'),
      gradient,
    ]));
    const [series] = result;
    const isBval = /bval/.test(name);
    assert.equal(series.bval, isBval ? gradient : null);
    assert.equal(series.bvec, isBval ? null : gradient);
    assert.equal(calls.length, 0);
  }
});

test('readDiffusionSeries leaves gradients unpaired when several volumes make the match ambiguous', async () => {
  const { result } = await withFakeWorker([], () => readDiffusionSeries([
    file('a.nii'),
    file('b.nii'),
    file('grad.bval'),
    file('grad.bvec'),
  ]));
  assert.deepEqual(result.map(({ bval, bvec }) => [bval, bvec]), [[null, null], [null, null]]);
});

test('a stalled worker times out at the caller deadline and is terminated', async () => {
  const OriginalWorker = globalThis.Worker;
  let terminated = false;
  globalThis.Worker = class {
    terminate() { terminated = true; }
  };
  try {
    await assert.rejects(readImageFiles([file('IM0001')], { timeoutMs: 10 }), /timed out after 10 ms/);
    assert.equal(terminated, true);
    terminated = false;
    await assert.rejects(runDcm2niix([file('IM0001')], { timeoutMs: 10 }), /timed out after 10 ms/);
    assert.equal(terminated, true);
  } finally {
    globalThis.Worker = OriginalWorker;
  }
});

test('runDcm2niix names outputs without the input folder unless the caller sets -f', async () => {
  const outputs = [file('t1_2.nii')];
  const named = await withFakeWorker(outputs, () => runDcm2niix([file('IM0001')], { args: ['-ba', 'n'] }));
  assert.deepEqual(named.calls[0].cmd, ['-f', '%p_%t_%s', '-ba', 'n']);
  assert.deepEqual(named.result.map((image) => image.name), ['t1_2.nii']);
});

test('runDcm2niix has a default deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const OriginalWorker = globalThis.Worker;
  let terminated = false;
  const started = Promise.withResolvers();
  globalThis.Worker = class {
    constructor() { started.resolve(); }
    terminate() { terminated = true; }
  };
  try {
    const pending = assert.rejects(runDcm2niix([file('IM0001')]), /timed out after 120000 ms/);
    // The converter loads on first use; its deadline starts with its worker.
    await started.promise;
    t.mock.timers.tick(120_000);
    await pending;
    assert.equal(terminated, true);
  } finally {
    globalThis.Worker = OriginalWorker;
  }
});

test('readDiffusionSeries pairs one converted series with loose FSL gradients and drops non-object sidecars', async () => {
  const outputs = [file('dwi_4.nii'), file('dwi_4.json', '[1, 2]')];
  const bvals = file('bvals', '0 1000');
  const bvecs = file('bvecs', '0 1\n0 0\n0 0');
  const { result } = await withFakeWorker(outputs, () => readDiffusionSeries([file('IM0001'), bvals, bvecs]));
  assert.deepEqual(result.map(({ image, sidecar, bval, bvec }) => [image.name, sidecar, bval, bvec]), [['dwi_4.nii', null, bvals, bvecs]]);
});

test('parseSidecarJsonText escapes ISO 2022 ESC control bytes inside JSON strings and readImageSeries recovers the sidecar', async () => {
  const raw = '{"PatientName":"Yamada^Tarou=\x1b$B;3ED\x1b(B","SeriesNumber":5}';
  assert.throws(() => JSON.parse(raw), /control character/i);
  assert.equal(sanitizeJsonControlChars('{"ok":"plain"}'), '{"ok":"plain"}');
  const parsed = parseSidecarJsonText(raw);
  assert.deepEqual(parsed, { PatientName: 'Yamada^Tarou=\x1b$B;3ED\x1b(B', SeriesNumber: 5 });

  const outputs = [file('t1_5.nii'), file('t1_5.json', raw)];
  const { result } = await withFakeWorker(outputs, () => readImageSeries([file('IM0001')]));
  assert.deepEqual(result[0].sidecar, { PatientName: 'Yamada^Tarou=\x1b$B;3ED\x1b(B', SeriesNumber: 5 });
});

test('extractDcm2niixWarnings surfaces missing-slice warnings and readImageSeries forwards them via onWarnings', async () => {
  const log = [
    'Found 127 DICOM file(s)',
    'Warning: Missing GE protocol data block (0025,101B)',
    'Warning: Interslice distance varies in this volume (incompatible with NIfTI format).',
    'Missing 3 slices: slices not equidistant: 1.19999 != 4.8',
    'Warning: File not large enough to store image data: /i/0001.dcm',
    'Error: Missing images. Found 127 images, expected 130 slices per volume',
    'Warning: Interslice distance varies in this volume (incompatible with NIfTI format).',
    'Conversion required 0.42s',
  ];
  assert.deepEqual(extractDcm2niixWarnings(log), [
    'Warning: Interslice distance varies in this volume (incompatible with NIfTI format).',
    'Missing 3 slices: slices not equidistant: 1.19999 != 4.8',
    'Warning: File not large enough to store image data: /i/0001.dcm',
    'Error: Missing images. Found 127 images, expected 130 slices per volume',
  ]);
  assert.equal(isEquidistantResampleName('t1_mprage_Eq_1.nii.gz'), true);
  assert.equal(isEquidistantResampleName('t1_mprage_Eq.nii'), true);
  assert.equal(isEquidistantResampleName('t1_mprage_e1.nii.gz'), false);

  const OriginalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
    }
    postMessage() {
      queueMicrotask(() => this.onmessage?.({
        data: { type: 'result', convertedFiles: [file('t1_5.nii'), file('t1_5_Eq_1.nii')], exitCode: 0, log },
      }));
    }
    terminate() {}
  };
  const seen = [];
  try {
    const series = await readImageSeries([file('IM0001')], { onWarnings: (w) => seen.push(...w) });
    assert.equal(series.length, 2);
  } finally {
    globalThis.Worker = OriginalWorker;
  }
  assert.equal(seen.length, 4);
  assert.match(seen[0], /Interslice distance varies/);
});

test('formatDcm2niixError maps WebAssembly trap errors to a readable message while preserving aborts', async () => {
  const trap = formatDcm2niixError(new Error('function signature mismatch'));
  assert.match(trap.message, /could not decode this DICOM file/i);
  assert.doesNotMatch(trap.message, /function signature mismatch/);

  const abort = new DOMException('cancelled', 'AbortError');
  assert.equal(formatDcm2niixError(abort), abort);

  const OriginalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
    }
    postMessage() {
      queueMicrotask(() => this.onmessage?.({ data: { type: 'error', message: 'RuntimeError: function signature mismatch' } }));
    }
    terminate() {}
  };
  try {
    await assert.rejects(runDcm2niix([file('GDCMJ2K_TextGBR.dcm')]), /could not decode this DICOM file/i);
    await assert.rejects(readImageSeries([file('GDCMJ2K_TextGBR.dcm')]), /could not decode this DICOM file/i);
  } finally {
    globalThis.Worker = OriginalWorker;
  }
});

function buildExplicitDicomSlice({
  z = 0,
  rows = 32,
  cols = 32,
  samplesPerPixel = 1,
  bitsAllocated = 8,
  bigEndian = false,
  pixelVr = 'OW',
} = {}) {
  const longVrs = new Set(['OB', 'OW', 'OF', 'SQ', 'UC', 'UN', 'UR', 'UT']);
  const el = (group, elem, vr, val, be = false) => {
    const buf = typeof val === 'string' ? Buffer.from(val, 'latin1') : Buffer.from(val);
    const padByte = vr === 'UI' || vr === 'OB' || vr === 'OW' || vr === 'UN' ? 0x00 : 0x20;
    const padded = buf.length % 2 === 1 ? Buffer.concat([buf, Buffer.from([padByte])]) : buf;
    const header = Buffer.alloc(longVrs.has(vr) ? 12 : 8);
    if (be) {
      header.writeUInt16BE(group, 0);
      header.writeUInt16BE(elem, 2);
    } else {
      header.writeUInt16LE(group, 0);
      header.writeUInt16LE(elem, 2);
    }
    header.write(vr, 4, 2, 'ascii');
    if (longVrs.has(vr)) {
      header.writeUInt16LE(0, 6);
      if (be) header.writeUInt32BE(padded.length, 8);
      else header.writeUInt32LE(padded.length, 8);
    } else {
      if (be) header.writeUInt16BE(padded.length, 6);
      else header.writeUInt16LE(padded.length, 6);
    }
    return Buffer.concat([header, padded]);
  };
  const us = (v, be) => {
    const b = Buffer.alloc(2);
    if (be) b.writeUInt16BE(v, 0);
    else b.writeUInt16LE(v, 0);
    return b;
  };

  const preamble = Buffer.alloc(132);
  preamble.write('DICM', 128, 4, 'ascii');
  const ts = bigEndian ? '1.2.840.10008.1.2.2' : '1.2.840.10008.1.2.1';
  const metaBody = Buffer.concat([
    el(0x0002, 0x0002, 'UI', '1.2.840.10008.5.1.4.1.1.4', false),
    el(0x0002, 0x0003, 'UI', `1.2.826.0.1.3680043.8.498.${bitsAllocated}.${samplesPerPixel}.${z + 1}`, false),
    el(0x0002, 0x0010, 'UI', ts, false),
  ]);
  const metaLen = Buffer.alloc(4);
  metaLen.writeUInt32LE(metaBody.length, 0);
  const meta = Buffer.concat([el(0x0002, 0x0000, 'UL', metaLen, false), metaBody]);

  const count = rows * cols * samplesPerPixel;
  let storedPixels;
  if (bitsAllocated === 16) {
    storedPixels = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i += 1) {
      const value = (i * 13 + z * 101 + 257) & 0x7fff;
      if (bigEndian) storedPixels.writeUInt16BE(value, i * 2);
      else storedPixels.writeUInt16LE(value, i * 2);
    }
  } else {
    const raw = Buffer.alloc(count % 2 === 1 ? count + 1 : count);
    for (let i = 0; i < count; i += 1) raw[i] = (i * 3 + z * 7 + 11) & 0xff;
    storedPixels = Buffer.from(raw);
    if (bigEndian && pixelVr === 'OW') {
      for (let i = 0; i + 1 < storedPixels.length; i += 2) {
        const tmp = storedPixels[i];
        storedPixels[i] = storedPixels[i + 1];
        storedPixels[i + 1] = tmp;
      }
    }
  }

  const tags = [
    el(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.4', bigEndian),
    el(0x0008, 0x0018, 'UI', `1.2.826.0.1.3680043.8.498.${bitsAllocated}.${samplesPerPixel}.${z + 1}`, bigEndian),
    el(0x0008, 0x0060, 'CS', 'MR', bigEndian),
    el(0x0008, 0x103e, 'LO', `ow_test_${bitsAllocated}_${samplesPerPixel}`, bigEndian),
    el(0x0010, 0x0020, 'LO', 'TEST1', bigEndian),
    el(0x0020, 0x000d, 'UI', '1.2.826.0.1.3680043.8.498.100', bigEndian),
    el(0x0020, 0x000e, 'UI', `1.2.826.0.1.3680043.8.498.200.${bitsAllocated}.${samplesPerPixel}`, bigEndian),
    el(0x0020, 0x0011, 'IS', '1', bigEndian),
    el(0x0020, 0x0013, 'IS', String(z + 1), bigEndian),
    el(0x0020, 0x0032, 'DS', `0\\0\\${z * 2}`, bigEndian),
    el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0', bigEndian),
    el(0x0028, 0x0002, 'US', us(samplesPerPixel, bigEndian), bigEndian),
    el(0x0028, 0x0004, 'CS', samplesPerPixel === 3 ? 'RGB' : 'MONOCHROME2', bigEndian),
  ];
  if (samplesPerPixel === 3) tags.push(el(0x0028, 0x0006, 'US', us(0, bigEndian), bigEndian));
  tags.push(
    el(0x0028, 0x0010, 'US', us(rows, bigEndian), bigEndian),
    el(0x0028, 0x0011, 'US', us(cols, bigEndian), bigEndian),
    el(0x0028, 0x0030, 'DS', '1\\1', bigEndian),
    el(0x0028, 0x0100, 'US', us(bitsAllocated, bigEndian), bigEndian),
    el(0x0028, 0x0101, 'US', us(bitsAllocated, bigEndian), bigEndian),
    el(0x0028, 0x0102, 'US', us(bitsAllocated - 1, bigEndian), bigEndian),
    el(0x0028, 0x0103, 'US', us(0, bigEndian), bigEndian),
    el(0x7fe0, 0x0010, pixelVr, storedPixels, bigEndian),
  );
  return Buffer.concat([preamble, meta, ...tags]);
}

async function convertViaBundledDcm2niixWasm(files) {
  const require = createRequire(import.meta.url);
  const distDir = join(dirname(require.resolve('@niivue/dcm2niix/package.json')), 'dist');
  const glueUrl = pathToFileURL(join(distDir, 'dcm2niix.jpeg.js')).href;
  const wasmBinary = await readFile(join(distDir, 'dcm2niix.jpeg.wasm'));
  const { default: factory } = await import(glueUrl);
  const mod = await factory({ noInitialRun: true, wasmBinary, print: () => {}, printErr: () => {} });
  mod.FS.mkdir('/input');
  mod.FS.mkdir('/output');
  for (let i = 0; i < files.length; i += 1) {
    mod.FS.writeFile(`/input/${i}_${files[i].name}`, new Uint8Array(await files[i].arrayBuffer()));
  }
  const prevExitCode = process.exitCode;
  try {
    mod.callMain(['-z', 'n', '-f', 'out', '-o', '/output', '/input']);
  } catch (error) {
    if (typeof error?.status !== 'number') throw error;
  } finally {
    process.exitCode = prevExitCode;
  }
  const niiName = mod.FS.readdir('/output').find((name) => /\.nii(\.gz)?$/i.test(name));
  assert.ok(niiName, 'dcm2niix WASM produced a NIfTI output');
  const rawBytes = mod.FS.readFile(`/output/${niiName}`).slice();
  const decoded = niiName.endsWith('.gz') ? gunzipSync(rawBytes) : rawBytes;
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  const voxOffset = view.getFloat32(108, true);
  return {
    datatype: view.getInt16(70, true),
    voxels: new Uint8Array(decoded.buffer, decoded.byteOffset + voxOffset),
  };
}

test('big-endian 8-bit OW DICOMs match little-endian voxels through bundled dcm2niix WASM without mutating inputs', async () => {
  // Multi-slice 8-bit grayscale OW series: LE vs normalized BE must produce identical voxels.
  const leGray = Array.from({ length: 5 }, (_, z) => new File([buildExplicitDicomSlice({ z, bitsAllocated: 8, samplesPerPixel: 1, bigEndian: false })], `gray_${z}.dcm`));
  const beGray = Array.from({ length: 5 }, (_, z) => new File([buildExplicitDicomSlice({ z, bitsAllocated: 8, samplesPerPixel: 1, bigEndian: true })], `gray_${z}.dcm`));
  const beGraySnapshot = new Uint8Array(await beGray[0].arrayBuffer());

  const leGrayNorm = await normalizeBigEndian8BitOwFiles(leGray);
  const beGrayNorm = await normalizeBigEndian8BitOwFiles(beGray);
  assert.equal(leGrayNorm[0], leGray[0], 'little-endian files return the original File untouched');
  assert.notEqual(beGrayNorm[0], beGray[0], 'big-endian 8-bit OW returns a cloned File');
  assert.deepEqual(new Uint8Array(await beGray[0].arrayBuffer()), beGraySnapshot, 'user File bytes are never mutated');

  const leGrayOut = await convertViaBundledDcm2niixWasm(leGrayNorm);
  const beGrayOut = await convertViaBundledDcm2niixWasm(beGrayNorm);
  assert.equal(beGrayOut.datatype, leGrayOut.datatype);
  assert.deepEqual([...beGrayOut.voxels], [...leGrayOut.voxels]);

  // RGB 8-bit OW series: LE vs normalized BE must produce identical RGB voxels.
  const leRgb = [new File([buildExplicitDicomSlice({ z: 0, rows: 16, cols: 16, bitsAllocated: 8, samplesPerPixel: 3, bigEndian: false })], 'rgb_0.dcm')];
  const beRgb = [new File([buildExplicitDicomSlice({ z: 0, rows: 16, cols: 16, bitsAllocated: 8, samplesPerPixel: 3, bigEndian: true })], 'rgb_0.dcm')];
  const leRgbOut = await convertViaBundledDcm2niixWasm(await normalizeBigEndian8BitOwFiles(leRgb));
  const beRgbOut = await convertViaBundledDcm2niixWasm(await normalizeBigEndian8BitOwFiles(beRgb));
  assert.equal(beRgbOut.datatype, leRgbOut.datatype);
  assert.deepEqual([...beRgbOut.voxels], [...leRgbOut.voxels]);

  // 16-bit Big Endian OW series stays untouched and matches LE 16-bit voxels.
  const le16 = Array.from({ length: 3 }, (_, z) => new File([buildExplicitDicomSlice({ z, bitsAllocated: 16, samplesPerPixel: 1, bigEndian: false })], `u16_${z}.dcm`));
  const be16 = Array.from({ length: 3 }, (_, z) => new File([buildExplicitDicomSlice({ z, bitsAllocated: 16, samplesPerPixel: 1, bigEndian: true })], `u16_${z}.dcm`));
  const be16Norm = await normalizeBigEndian8BitOwFiles(be16);
  assert.equal(be16Norm[0], be16[0], '16-bit big-endian OW stays untouched');
  const le16Out = await convertViaBundledDcm2niixWasm(le16);
  const be16Out = await convertViaBundledDcm2niixWasm(be16Norm);
  assert.deepEqual([...be16Out.voxels], [...le16Out.voxels]);

  // Both runDcm2niix and readImageSeries normalize BE 8-bit OW inputs before sending to the worker.
  const receivedVrs = [];
  const OriginalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
    }
    postMessage(message) {
      Promise.all(message.fileList.map(async ({ file: f }) => {
        const buf = Buffer.from(await f.arrayBuffer());
        const idx = buf.indexOf(Buffer.from([0x7f, 0xe0, 0x00, 0x10]));
        return idx >= 0 ? buf.subarray(idx + 4, idx + 6).toString('ascii') : '';
      })).then((vrs) => {
        receivedVrs.push(vrs);
        this.onmessage?.({ data: { type: 'result', convertedFiles: [file('out.nii')], exitCode: 0, log: ['done'] } });
      });
    }
    terminate() {}
  };
  try {
    await runDcm2niix([beGray[0]]);
    await readImageSeries([beGray[0]]);
  } finally {
    globalThis.Worker = OriginalWorker;
  }
  assert.deepEqual(receivedVrs, [['OB'], ['OB']]);
});
