// Unit tests that need no fixtures. Tests that need the built module skip without it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  ArrayRgbSlideSource, ArraySlideSource, HmmWasm, WorkerPool, bufferByteSource, cleanslideOptions, exportMetaOf,
  shardRanges, validateRequest,
} from '../src/index.js';
import { compileHmmModuleNode, createNodeEngine } from '../src/node.js';

const WASM = fileURLToPath(new URL('../wasm/histo2mri.wasm', import.meta.url));
const noWasm = existsSync(WASM) ? false : 'module not built (pnpm build:wasm)';

const src = new ArraySlideSource(4, 3, new Uint8Array(12));
const base = {
  histology: src,
  histologyMask: src,
  mri: new Uint8Array(1),
  mriMask: new Uint8Array(1),
  pixelSizeUm: [4, 4],
  mounting: { orientation: 'coronal', rotationDeg: 0, flip: 'x' },
};

test('pixel size and mounting are required, never defaulted', () => {
  assert.doesNotThrow(() => validateRequest(base));
  assert.throws(() => validateRequest({ ...base, pixelSizeUm: undefined }), /pixelSizeUm is required/);
  assert.throws(() => validateRequest({ ...base, pixelSizeUm: [4, 0] }), /pixelSizeUm/);
  assert.throws(() => validateRequest({ ...base, mounting: undefined }), /mounting is required/);
  assert.throws(() => validateRequest({ ...base, mounting: { orientation: 'coronal', rotationDeg: 0 } }), /flip is required/);
  assert.throws(() => validateRequest({ ...base, mounting: { orientation: 'coronal', flip: '' } }), /rotationDeg is required/);
  assert.throws(() => validateRequest({ ...base, mounting: { rotationDeg: 0, flip: '' } }), /orientation is required/);
  assert.equal(validateRequest({ ...base, mounting: { orientation: 'coronal', rotationDeg: 90, flip: '' } }).mounting.rotation_deg, 90);
  assert.equal(validateRequest({ ...base, mounting: { orientation: 'coronal', rotationDeg: -17.5, flip: 'x' } }).mounting.rotation_deg, -17.5);
  assert.throws(() => validateRequest({ ...base, mounting: { orientation: 'coronal', rotationDeg: NaN, flip: '' } }), /rotationDeg is required/);
  assert.equal(validateRequest({ ...base, mounting: { orientation: 'axial', rotationDeg: 0, flip: '' } }).mounting.flip, '');
});

test('profile, stopAfter and export labels are validated', () => {
  assert.equal(validateRequest(base).profile, 'default');
  assert.equal(validateRequest({ ...base, profile: 'he-cblock' }).profile, 'he-cblock');
  assert.throws(() => validateRequest({ ...base, profile: 'fast' }), /profile/);
  assert.throws(() => validateRequest({ ...base, stopAfter: '1B' }), /stopAfter/);
  assert.throws(() => validateRequest({ ...base, exportMeta: { cropOriginXy: [1] } }), /cropOriginXy/);
  const m = exportMetaOf({ subjectId: 'sub-01', cropOriginXy: [10, 20], sourceShapeHw: [300, 400] });
  assert.equal(m.section_id, 'section');
  assert.deepEqual(m.crop_origin_xy, [10, 20]);
  assert.equal(exportMetaOf().source_shape_hw, null);
});

test('a raw slide replaces histology + mask, needs square pixels and a valid threshold', () => {
  const rgb = new ArrayRgbSlideSource(4, 3, new Uint8Array(36));
  const raw = { ...base, histology: undefined, histologyMask: undefined, rawSlide: rgb, cleanslide: { backgroundThreshold: 235 } };
  assert.doesNotThrow(() => validateRequest(raw));
  assert.doesNotThrow(() => validateRequest({ ...raw, cleanslide: { backgroundThreshold: 'auto' } }));
  assert.throws(() => validateRequest({ ...raw, histology: src }), /either rawSlide/);
  assert.throws(() => validateRequest({ ...raw, rawSlide: src }), /readBandRgb/);
  assert.throws(() => validateRequest({ ...raw, pixelSizeUm: [4, 5] }), /square pixels/);
  assert.throws(() => validateRequest({ ...raw, cleanslide: { backgroundThreshold: 256 } }), /backgroundThreshold/);
  assert.throws(() => validateRequest({ ...raw, cleanslide: { backgroundThreshold: '240' } }), /backgroundThreshold/);
  assert.deepEqual(cleanslideOptions(undefined), { background_threshold: 240, max_working_um: 20 });
  assert.deepEqual(cleanslideOptions({ backgroundThreshold: 'auto', maxWorkingUm: 40 }), { background_threshold: 'auto', max_working_um: 40 });
});

test('ArrayRgbSlideSource reads RGB and grey (channel 0) bands', async () => {
  const s = new ArrayRgbSlideSource(2, 2, Uint8Array.from({ length: 12 }, (_, i) => i));
  assert.deepEqual([...(await s.readBandRgb(1, 1))], [6, 7, 8, 9, 10, 11]);
  assert.deepEqual([...(await s.readBand(0, 2))], [0, 3, 6, 9]);
});

test('shard ranges cover every slice once', () => {
  for (const [nz, w] of [[1, 1], [7, 3], [450, 16], [400, 1]]) {
    const r = shardRanges(nz, w, 4);
    assert.equal(r[0][0], 0);
    assert.equal(r.at(-1)[1], nz);
    for (let i = 1; i < r.length; i++) assert.equal(r[i][0], r[i - 1][1]);
  }
});

test('ArraySlideSource reads bands and honours AbortSignal', async () => {
  const s = new ArraySlideSource(3, 4, Uint8Array.from({ length: 12 }, (_, i) => i));
  assert.deepEqual([...(await s.readBand(1, 2))], [3, 4, 5, 6, 7, 8]);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(s.readBand(0, 1, { signal: ac.signal }), { name: 'AbortError' });
  await assert.rejects(s.readBand(3, 2), RangeError);
});

/** A little-endian TIFF, one-row strips, Deflate with horizontal predictor (grey or RGB). */
function makeTiff(w, h, pixels, samples = 1) {
  const strips = [];
  const rb = w * samples;
  for (let y = 0; y < h; y++) {
    const row = pixels.subarray(y * rb, (y + 1) * rb);
    const diff = new Uint8Array(rb);
    for (let x = 0; x < rb; x++) diff[x] = (row[x] - (x >= samples ? row[x - samples] : 0)) & 255;
    strips.push(deflateSync(diff));
  }
  const tags = [
    [256, 3, 1, w], [257, 3, 1, h], [258, 3, 1, 8], [259, 3, 1, 8], [262, 3, 1, samples === 3 ? 2 : 1],
    [273, 4, h, null], [277, 3, 1, samples], [278, 3, 1, 1], [279, 4, h, null], [317, 3, 1, 2],
  ];
  const ifdOff = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  const offArr = ifdOff + ifdSize;
  const cntArr = offArr + 4 * h;
  let dataOff = cntArr + 4 * h;
  const total = dataOff + strips.reduce((s, b) => s + b.length, 0);
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  buf.set([73, 73]);
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdOff, true);
  dv.setUint16(ifdOff, tags.length, true);
  tags.forEach(([tag, type, count, val], i) => {
    const o = ifdOff + 2 + i * 12;
    dv.setUint16(o, tag, true);
    dv.setUint16(o + 2, type, true);
    dv.setUint32(o + 4, count, true);
    if (tag === 273) dv.setUint32(o + 8, offArr, true);
    else if (tag === 279) dv.setUint32(o + 8, cntArr, true);
    else if (type === 3) dv.setUint16(o + 8, val, true);
    else dv.setUint32(o + 8, val, true);
  });
  strips.forEach((s, y) => {
    dv.setUint32(offArr + 4 * y, dataOff, true);
    dv.setUint32(cntArr + 4 * y, s.length, true);
    buf.set(s, dataOff);
    dataOff += s.length;
  });
  return buf;
}

test('TiffSlideSource decodes Deflate + predictor strips band by band', { skip: noWasm }, async () => {
  const engine = await createNodeEngine();
  const w = 37;
  const h = 23;
  const px = Uint8Array.from({ length: w * h }, (_, i) => (i * 7 + (i >> 3)) & 255);
  const t = await engine.openTiff(bufferByteSource(makeTiff(w, h, px)));
  assert.equal(t.width, w);
  assert.equal(t.height, h);
  assert.deepEqual(await t.readBand(5, 9), px.subarray(5 * w, 14 * w));
  assert.deepEqual(await t.readBand(0, h), px);
  assert.match(engine.version().reference, /^0\.2\.0$/);
});

test('TiffSlideSource reads RGB bands (and replicates a grey file)', { skip: noWasm }, async () => {
  const engine = await createNodeEngine();
  const w = 19;
  const h = 11;
  const rgb = Uint8Array.from({ length: w * h * 3 }, (_, i) => (i * 13 + (i >> 4)) & 255);
  const t = await engine.openTiff(bufferByteSource(makeTiff(w, h, rgb, 3)));
  assert.deepEqual(await t.readBandRgb(2, 5), rgb.subarray(2 * w * 3, 7 * w * 3));
  assert.deepEqual(await t.readBand(0, h), Uint8Array.from({ length: w * h }, (_, i) => rgb[3 * i]));
  const grey = Uint8Array.from({ length: w * h }, (_, i) => (i * 5) & 255);
  const g = await engine.openTiff(bufferByteSource(makeTiff(w, h, grey)));
  assert.deepEqual(await g.readBandRgb(0, h), Uint8Array.from({ length: w * h * 3 }, (_, i) => grey[Math.floor(i / 3)]));
});

test('the module cleans a raw RGB slide (synthetic tissue disc, 100 µm pixels)', { skip: noWasm }, async () => {
  const w = await HmmWasm.instantiate(await compileHmmModuleNode());
  const h = w.x.hmm_new();
  try {
    const config = { pixel_size_um: [100, 100], mounting: { orientation: 'coronal', rotation_deg: 0, flip: 'x' } };
    w.callWith('hmm_configure', [w.json(config)], ([c]) => [h, c.ptr, c.len]);
    const [W, H, cx, cy, r] = [300, 240, 160, 110, 80];
    w.callWith('hmm_raw_begin', [w.json({ background_threshold: 235 })], ([o]) => [h, W, H, o.ptr, o.len]);
    const plan = w.outJson();
    assert.equal(plan.factor, 1);
    assert.deepEqual(plan.working_size, [W, H]);
    const img = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const inside = (x - cx) ** 2 + (y - cy) ** 2 < r * r;
      img.set(inside ? [150 + (x % 7), 90 + (y % 5), 160] : [250, 248, 246], 3 * (y * W + x));
    }
    for (let y0 = 0; y0 < H; y0 += 50) {
      const n = Math.min(50, H - y0);
      w.callWith('hmm_raw_rows', [img.subarray(y0 * W * 3, (y0 + n) * W * 3)], ([b]) => [h, y0, n, b.ptr, b.len]);
    }
    w.call('hmm_raw_clean', h);
    const out = w.outJson();
    const area = (Math.PI * r * r * 100 * 100) / 1e6;
    assert.ok(Math.abs(out.info.mask_area_mm2 - area) / area < 0.03, `mask ${out.info.mask_area_mm2} mm² vs disc ${area}`);
    assert.deepEqual(out.raw_shape_hw, [H, W]);
    const [ch, cw] = out.clean_shape_hw;
    const [x0, y0] = out.raw_crop_origin_xy;
    // Crop to the tissue box plus 500 µm (5 px).
    assert.ok(Math.abs(x0 - (cx - r - 5)) <= 2 && Math.abs(y0 - (cy - r - 5)) <= 2, `crop ${x0}, ${y0}`);
    w.call('hmm_raw_output', h, 1);
    const mask = w.outBytes();
    assert.equal(mask.length, ch * cw);
    assert.equal(mask[0], 0);
    assert.equal(mask[(cy - y0) * cw + (cx - x0)], 255);
  } finally {
    w.x.hmm_free_engine(h);
  }
});

test('WorkerPool terminates started workers when startup fails or aborts', async () => {
  let terminated = 0;
  let count = 0;
  const factory = async () => {
    const id = ++count;
    if (id === 2) throw new Error('second worker failed');
    let onMsg = () => {};
    return {
      post(msg) {
        if (msg.type === 'init') queueMicrotask(() => onMsg({ type: 'ready' }));
      },
      onMessage(fn) { onMsg = fn; },
      onError() {},
      terminate() { terminated++; },
    };
  };
  await assert.rejects(WorkerPool.create({}, 2, factory), /second worker failed/);
  assert.equal(terminated, 1);

  // Abort during an in-flight shard rejects immediately without hanging.
  let shardTerminated = 0;
  const pool = await WorkerPool.create({}, 1, async () => {
    let onMsg = () => {};
    return {
      post(msg) {
        if (msg.type === 'init') queueMicrotask(() => onMsg({ type: 'ready' }));
      },
      onMessage(fn) { onMsg = fn; },
      onError() {},
      terminate() { shardTerminated++; },
    };
  });
  const ac = new AbortController();
  const running = pool.runShards(1, 1, () => ({ z0: 0, nz: 1, ny: 1, nx: 1, image: new ArrayBuffer(4), mask: new ArrayBuffer(1) }), { signal: ac.signal });
  ac.abort();
  await assert.rejects(running, (error) => error?.name === 'AbortError');
  pool.terminate();
  assert.equal(shardTerminated, 1);
});
