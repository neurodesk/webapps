import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { createNiftiFromVolume, createNiftiHeaderFromVolume } from '../packages/components/src/file-io/NiftiUtils.js';
import { ViewerController } from '../packages/components/src/viewer/ViewerController.js';
import { RESULT_STAGE_DISPLAY } from '../apps/vesselboost/web/js/modules/ui/result-display.js';

// Exercise the toolbar methods without booting WebGL, workers or staged vendor modules.
function scene(id, volume, file) {
  const source = readFileSync(new URL(`../apps/${id}/web/js/${id}-app.js`, import.meta.url), 'utf8');
  const methods = source.slice(source.indexOf('  downloadCurrentVolume() {'), source.indexOf('  saveScreenshot() {'));
  const saved = [];
  const messages = [];
  const save = (blob, name = blob.name) => saved.push({ blob, name });
  const document = {
    body: { appendChild() {}, removeChild() {} },
    createElement: () => ({ click() { save(this.href, this.download); } })
  };
  const url = { createObjectURL: blob => blob, revokeObjectURL() {} };
  const app = runInNewContext(`new class { ${methods} }`, {
    createNiftiFromVolume, downloadFile: save, downloadBlob: save,
    downloadArrayBuffer: (bytes, name) => save(new Blob([bytes]), name),
    document, URL: url, Blob, File, Float64Array
  });
  const nv = { volumes: [volume] };
  const viewerController = new ViewerController({ nv });
  if (file) viewerController.recordBaseVolume(file);
  Object.assign(app, {
    nv, viewerController,
    isViewerAvailable: () => true,
    getSegmentationSourceById: () => app.overlay,
    _inputVisible: true,
    updateOutput: message => messages.push(message)
  });
  return { app, saved, messages };
}

for (const id of ['seedseg', 'vesselboost', 'musclemap']) {
  test(`${id} downloads the exact signed int64 base even after an overlay and a scan change`, async () => {
    const hdr = { dims: [3, 2, 2, 1] };
    const values = new BigInt64Array([9007199254740993n, 5n, -7n, -4294967297n]);
    const header = createNiftiHeaderFromVolume({ hdr });
    const view = new DataView(header);
    view.setInt16(70, 1024, true);
    view.setInt16(72, 64, true);
    const file = new File([header, values], 'scan.nii');
    // NiiVue 0.68 converts to doubles and skips the last voxel.
    const volume = { hdr, img: new Float64Array([Number(values[0]), 5, -7, 0]), name: file.name };
    const { app, saved } = scene(id, volume, file);
    app.overlay = { file: new File(['mask'], 'mask.nii') };
    app.nv.volumes.push({});
    app.viewerController.recordOverlay(app.overlay.file, { colormap: 'red', opacity: 1 });
    app._segmentationVisible = true;
    app.downloadCurrentVolume();
    assert.equal(saved[0].name, file.name);
    assert.deepEqual(new BigInt64Array(await saved[0].blob.arrayBuffer(), 352), values);
    if (id === 'musclemap') assert.equal(saved[1].blob, app.overlay.file);
    const next = new File([gzipSync(await file.arrayBuffer())], 'next.nii.gz');
    app.nv.volumes = [{ ...volume, name: next.name }];
    app.viewerController.recordBaseVolume(next);
    app._segmentationVisible = false;
    app.downloadCurrentVolume();
    assert.equal(saved.at(-1).name, next.name);
    assert.equal(saved.at(-1).blob, next);
  });

  test(`${id} preserves scaled int16 values and refuses a lossy viewer-only double`, async () => {
    const volume = {
      hdr: { dims: [3, 2, 2, 1], scl_slope: 2, scl_inter: -3 },
      img: new Int16Array([-5, 0, 1, 7]), name: 'converted.nii.gz'
    };
    const { app, saved, messages } = scene(id, volume);
    app.downloadCurrentVolume();
    assert.equal(saved[0].name, 'converted.nii');
    const bytes = await saved[0].blob.arrayBuffer();
    const view = new DataView(bytes);
    assert.deepEqual(Array.from(new Int16Array(bytes, 352),
      n => n * view.getFloat32(112, true) + view.getFloat32(116, true)), [-13, -3, -1, 11]);
    volume.img = new Float64Array([1, 2, 3, 0]);
    app.downloadCurrentVolume();
    assert.equal(saved.length, 1);
    assert.match(messages.at(-1), /reload.*64-bit/i);
  });
}

test('VesselBoost downloads whichever result occupies volume zero', () => {
  const { app, saved } = scene('vesselboost', {});
  for (const stage of Object.keys(RESULT_STAGE_DISPLAY)) {
    const file = new File([stage], `${stage}.nii`);
    app.viewerController.recordBaseVolume(file, { stage });
    app.downloadCurrentVolume();
    assert.equal(saved.at(-1).blob, file);
  }
});
