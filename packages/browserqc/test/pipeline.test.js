import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { qcCommand } from '../src/node.js';
import {
  AIR_TEMPLATE,
  MODELS,
  checkAirTemplate,
  finishReport,
  formatNonFiniteWarning,
  parseModel,
  qcTissues,
  sanitizeNiftiNonFinite,
  segmentForQc,
} from '../src/pipeline.js';

const json = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

test('the model catalog is the web app\'s, which upstream BrowserQC owns', async () => {
  assert.deepEqual(MODELS, await json('../../../apps/browserqc/src/models.json'));
});

test('the command line pins the web app\'s MindGrab and niimath builds', async () => {
  const app = await json('../../../apps/browserqc/package.json');
  const cli = await json('../package.json');
  for (const name of ['@brainchop/core', '@niivue/niimath']) assert.equal(cli.dependencies[name], app.dependencies[name], name);
});

test('the air template pin is the BrowserQC asset manifest\'s', async () => {
  const manifest = await json('../../../models/browserqc.manifest.json');
  const asset = manifest.assets.find((entry) => entry.filename === AIR_TEMPLATE.name);
  assert.equal(AIR_TEMPLATE.url, asset.url ?? `${manifest.base_url}${asset.filename}`);
  assert.equal(AIR_TEMPLATE.sha256, asset.sha256);
  await assert.rejects(checkAirTemplate(new TextEncoder().encode('other bytes')), /has SHA-256 [0-9a-f]{64}, not the pinned/);
});

test('only catalog models parse, not inherited object keys', () => {
  assert.equal(parseModel('16chan18cls'), '16chan18cls');
  for (const value of ['mindgrab', 'toString', '__proto__', undefined, 3]) assert.throws(() => parseModel(value), /Choose a supported/);
});

function recordingSegmenter() {
  const calls = [];
  const buffer = (name) => new TextEncoder().encode(name).buffer;
  return {
    calls,
    segment: async (input, options) => {
      calls.push(['segment', input, options]);
      return { image: buffer(`${options.model}-image`), mask: options.mask ? buffer('mask') : undefined, backend: 'cpu', elapsedMs: 2 };
    },
    segmentTissues: async (input, options) => {
      calls.push(['segmentTissues', input, options]);
      return { tissues: { csf: buffer('csf'), gm: buffer('gm'), wm: buffer('wm'), brain: buffer('brain') }, backend: 'cpu', elapsedMs: 3 };
    },
  };
}

const text = (buffer) => new TextDecoder().decode(buffer);

test('PVE runs the MindGrab mask, then MindMap tissue fractions, both uncompressed', async () => {
  const segmenter = recordingSegmenter();
  const input = new Uint8Array([1, 2]);
  const result = await segmentForQc(segmenter, input, 'mindmap-pve', { backend: 'cpu' });
  assert.deepEqual(segmenter.calls.map(([call, given, options]) => [call, given === input, options]), [
    ['segment', true, { backend: 'cpu', gzipOutput: false, model: 'mindgrab', mask: true }],
    ['segmentTissues', true, { backend: 'cpu', gzipOutput: false, model: 'mindmap' }],
  ]);
  assert.equal(result.kind, 'pve');
  assert.deepEqual(Object.keys(result.tissues), ['csf', 'gm', 'wm']);
  assert.equal(text(result.mask), 'mask');
  assert.equal(result.elapsedMs, 5);
  const tissues = qcTissues(result, 'mindmap-pve');
  assert.deepEqual(tissues.pve.map(text), ['csf', 'gm', 'wm']);
  assert.equal(text(tissues.mask), 'mask');
});

test('a label model runs the MindGrab mask, then the model, with its CSF and WM labels for niimath', async () => {
  const segmenter = recordingSegmenter();
  const result = await segmentForQc(segmenter, new Uint8Array([1]), 'mindsnap');
  assert.deepEqual(segmenter.calls.map(([call, , options]) => [call, options.model]), [['segment', 'mindgrab'], ['segment', 'mindsnap']]);
  assert.equal(result.kind, 'labels');
  assert.equal(text(result.image), 'mindsnap-image');
  const tissues = qcTissues(result, 'mindsnap');
  assert.deepEqual([tissues.csf, tissues.wm], [MODELS.mindsnap.csf, MODELS.mindsnap.wm]);
  assert.equal(text(tissues.seg), 'mindsnap-image');
});

test('a mask model that returns no mask stops the pipeline', async () => {
  const segmenter = recordingSegmenter();
  segmenter.segment = async () => ({ image: new ArrayBuffer(1), backend: 'cpu', elapsedMs: 1 });
  await assert.rejects(segmentForQc(segmenter, new Uint8Array([1]), 'mindmap-pve'), /Brain extraction returned no mask/);
});

test('the report gains the segmentation label and, when given, the sidecar', () => {
  const report = finishReport({ cjv: 1, provenance: { software: 'niimath --qc' } }, { model: '16chan18cls', bids: { EchoTime: 0.003 } });
  assert.deepEqual(report, {
    cjv: 1,
    provenance: { software: 'niimath --qc', segmentation: 'brainchop 16chan18cls (Subcortical + GWM, 16ch)' },
    bids_meta: { EchoTime: 0.003 },
  });
  assert.equal('bids_meta' in finishReport({ provenance: {} }, { model: 'mindmap-pve', bids: null }), false);
});

// @niivue/niimath 1.4.20260928's qc() stages the input as __nimi_<name> and each operand as
// __nimx<n>_<name>, naming bytes input.nii or input.nii.gz by their gzip magic.
test('the niimath command stages files as the web app\'s niimath wrapper does', () => {
  const gz = new Uint8Array([0x1f, 0x8b, 8]);
  const nii = new Uint8Array([92, 1]);
  const air = new Uint8Array([0x1f, 0x8b, 9]);
  const pve = qcCommand(gz, { pve: [nii, nii, nii], mask: nii }, air);
  assert.deepEqual(pve.args, ['--qc', '__nimi_input.nii.gz', '--pve', '__nimx0_input.nii', '__nimx1_input.nii', '__nimx2_input.nii', '--mask', '__nimx3_input.nii', '--air', '__nimx4_avg152T1.nii.gz', '--json', 'qc.json']);
  assert.equal(pve.inputs['__nimi_input.nii.gz'], gz);
  assert.equal(pve.inputs['__nimx4_avg152T1.nii.gz'], air);
  const labels = qcCommand(nii, { seg: nii, csf: [3, 4], wm: [1, 5], mask: nii }, air);
  assert.deepEqual(labels.args, ['--qc', '__nimi_input.nii', '--seg', '__nimx0_input.nii', '--csf', '3,4', '--wm', '1,5', '--mask', '__nimx1_input.nii', '--air', '__nimx2_avg152T1.nii.gz', '--json', 'qc.json']);
});

function makeNifti1({ dims = [3, 2, 2, 2, 1, 1, 1, 1], datatype = 16, values, sclSlope = 1, sclInter = 0, littleEndian = true }) {
  const elemBytes = datatype === 64 ? 8 : datatype === 16 ? 4 : 2;
  const voxOffset = 352;
  const buf = new Uint8Array(voxOffset + values.length * elemBytes);
  const view = new DataView(buf.buffer);
  view.setInt32(0, 348, littleEndian);
  dims.forEach((d, i) => view.setInt16(40 + i * 2, d, littleEndian));
  view.setInt16(70, datatype, littleEndian);
  view.setInt16(72, elemBytes * 8, littleEndian);
  view.setFloat32(108, voxOffset, littleEndian);
  view.setFloat32(112, sclSlope, littleEndian);
  view.setFloat32(116, sclInter, littleEndian);
  values.forEach((value, i) => {
    const off = voxOffset + i * elemBytes;
    if (datatype === 64) view.setFloat64(off, value, littleEndian);
    else if (datatype === 16) view.setFloat32(off, value, littleEndian);
    else view.setInt16(off, value, littleEndian);
  });
  return buf;
}

function makeNifti2Float32(values) {
  const voxOffset = 544;
  const buf = new Uint8Array(voxOffset + values.length * 4);
  const view = new DataView(buf.buffer);
  view.setInt32(0, 540, true);
  view.setInt16(12, 16, true);
  view.setInt16(14, 32, true);
  [3n, 2n, 2n, 2n, 1n, 1n, 1n, 1n].forEach((d, i) => view.setBigInt64(16 + i * 8, d, true));
  view.setBigInt64(168, BigInt(voxOffset), true);
  view.setFloat64(176, 1, true);
  view.setFloat64(184, 0, true);
  values.forEach((value, i) => view.setFloat32(voxOffset + i * 4, value, true));
  return buf;
}

test('sanitizeNiftiNonFinite replaces NaN and Inf voxels with 0 in a copy while keeping clean and integer images byte-identical', async () => {
  // Gzipped float32 with NaN and +/-Infinity: replaced with 0 in a new uncompressed buffer.
  const srcValues = [NaN, 12.5, Infinity, -Infinity, 40, 80, NaN, 100];
  const rawFloat = makeNifti1({ datatype: 16, values: srcValues });
  const gzFloat = new Uint8Array(gzipSync(rawFloat));
  const cleaned = await sanitizeNiftiNonFinite(gzFloat);
  assert.equal(cleaned.nonFiniteCount, 4);
  assert.equal(formatNonFiniteWarning(cleaned.nonFiniteCount), 'replaced 4 non-finite (NaN/Inf) voxels with 0');
  const outFloats = Array.from(new Float32Array(cleaned.bytes.buffer, cleaned.bytes.byteOffset + 352, 8));
  assert.deepEqual(outFloats, [0, 12.5, 0, 0, 40, 80, 0, 100]);
  // Original uncompressed buffer (both Uint8Array and Node Buffer) is never mutated in place.
  const cleanedRaw = await sanitizeNiftiNonFinite(rawFloat);
  assert.notEqual(cleanedRaw.bytes, rawFloat);
  assert.ok(Number.isNaN(new DataView(rawFloat.buffer).getFloat32(352, true)));
  const nodeBuf = Buffer.from(rawFloat);
  const cleanedNodeBuf = await sanitizeNiftiNonFinite(nodeBuf);
  assert.equal(cleanedNodeBuf.nonFiniteCount, 4);
  assert.equal(new DataView(cleanedNodeBuf.bytes.buffer, cleanedNodeBuf.bytes.byteOffset).getFloat32(352, true), 0);
  assert.ok(Number.isNaN(nodeBuf.readFloatLE(352)));

  // Float64 and scaled NIfTI-1 replace non-finite voxels with physical 0 (-inter / slope).
  const scaled = makeNifti1({ datatype: 64, values: [NaN, 10, 20, 30, 40, 50, 60, Infinity], sclSlope: 2, sclInter: 10 });
  const cleanedScaled = await sanitizeNiftiNonFinite(scaled);
  assert.equal(cleanedScaled.nonFiniteCount, 2);
  const outScaled = Array.from(new Float64Array(cleanedScaled.bytes.buffer, cleanedScaled.bytes.byteOffset + 352, 8));
  assert.equal(outScaled[0] * 2 + 10, 0);
  assert.equal(outScaled[7] * 2 + 10, 0);
  assert.equal(outScaled[1], 10);

  // NIfTI-2 float32 also replaces non-finite voxels cleanly.
  const n2 = makeNifti2Float32([NaN, 1, 2, 3, 4, 5, 6, 7]);
  const cleanedN2 = await sanitizeNiftiNonFinite(n2);
  assert.equal(cleanedN2.nonFiniteCount, 1);
  assert.equal(new DataView(cleanedN2.bytes.buffer, cleanedN2.bytes.byteOffset).getFloat32(544, true), 0);

  // Clean float32 (gzipped) returns the exact original bytes untouched.
  const cleanGz = new Uint8Array(gzipSync(makeNifti1({ datatype: 16, values: [0, 10, 20, 30, 40, 50, 60, 70] })));
  const cleanRes = await sanitizeNiftiNonFinite(cleanGz);
  assert.equal(cleanRes.nonFiniteCount, 0);
  assert.equal(cleanRes.bytes, cleanGz);

  // Integer (INT16) skips the voxel scan completely, even when constant.
  const int16Gz = new Uint8Array(gzipSync(makeNifti1({ datatype: 4, values: [0, 0, 0, 0, 0, 0, 0, 0] })));
  const intRes = await sanitizeNiftiNonFinite(int16Gz);
  assert.equal(intRes.nonFiniteCount, 0);
  assert.equal(intRes.bytes, int16Gz);
});

test('sanitizeNiftiNonFinite refuses all-non-finite images, truncated float images and images without contrast after replacement', async () => {
  const allNan = makeNifti1({ datatype: 16, values: [NaN, NaN, Infinity, -Infinity, NaN, NaN, NaN, NaN] });
  await assert.rejects(sanitizeNiftiNonFinite(allNan), /no finite voxels/i);

  const zeroAfterReplace = makeNifti1({ datatype: 16, values: [NaN, 0, 0, NaN, 0, Infinity, 0, 0] });
  await assert.rejects(sanitizeNiftiNonFinite(zeroAfterReplace), /no intensity contrast/i);

  const truncatedUncompressed = makeNifti1({ datatype: 16, values: [1, 2, 3, 4, 5, 6, 7, 8] }).subarray(0, 352 + 16);
  await assert.rejects(sanitizeNiftiNonFinite(truncatedUncompressed), /ends before the last voxel/i);
});

test('sanitizeNiftiNonFinite supports multi-member and zero-padded gzip with gunzipSync and surfaces compressed-input errors on truncated gzip', async () => {
  const raw = makeNifti1({ datatype: 16, values: [NaN, 10, 20, Infinity, 30, 40, 50, 60] });
  const single = new Uint8Array(gzipSync(raw));
  const twoMembers = new Uint8Array(Buffer.concat([gzipSync(raw.subarray(0, 200)), gzipSync(raw.subarray(200))]));
  const zeroPadded = new Uint8Array(Buffer.concat([single, Buffer.alloc(16)]));

  const fromSingle = await sanitizeNiftiNonFinite(single, { gunzip: gunzipSync });
  const fromTwo = await sanitizeNiftiNonFinite(twoMembers, { gunzip: gunzipSync });
  const fromPadded = await sanitizeNiftiNonFinite(zeroPadded, { gunzip: gunzipSync });
  assert.equal(fromTwo.nonFiniteCount, fromSingle.nonFiniteCount);
  assert.deepEqual(fromTwo.bytes, fromSingle.bytes);
  assert.equal(fromPadded.nonFiniteCount, fromSingle.nonFiniteCount);
  assert.deepEqual(fromPadded.bytes, fromSingle.bytes);

  const truncatedGz = single.subarray(0, single.byteLength - 10);
  for (const options of [undefined, { gunzip: gunzipSync }]) {
    await assert.rejects(
      sanitizeNiftiNonFinite(truncatedGz, options),
      (err) => err instanceof Error && !/failed to fetch/i.test(err.message) && /compress|gzip/i.test(err.message),
    );
  }
});
