import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  applyOverlayAppearance,
  classifyCommand,
  clearProcessedViewerState,
  createProcessedOutput,
  createStagedInputFile,
  ensureSourceVolumeForProcessing,
  formatNiimathError,
  replaceSourceVolume,
  saveProcessedOutput,
  syncInitialCommand,
} from '../processing.js';

function createMockViewer(initialVolumes = [], initialMeshes = []) {
  const actions = [];
  const nv = {
    volumes: [...initialVolumes],
    meshes: [...initialMeshes],
    actions,
    addVolume(volume) {
      nv.volumes.push(volume);
      actions.push(['addVolume', volume.id]);
    },
    removeVolume(volume) {
      const idx = nv.volumes.indexOf(volume);
      if (idx >= 0) nv.volumes.splice(idx, 1);
      actions.push(['removeVolume', volume.id]);
    },
    removeMesh(mesh) {
      const idx = nv.meshes.indexOf(mesh);
      if (idx >= 0) nv.meshes.splice(idx, 1);
      actions.push(['removeMesh', mesh.id]);
    },
    setOpacity(index, opacity) {
      actions.push(['setOpacity', index, opacity]);
    },
    setColormap(id, colormap) {
      actions.push(['setColormap', id, colormap]);
    },
    setMeshProperty(id, key, value) {
      actions.push(['setMeshProperty', id, key, value]);
    },
  };
  return nv;
}

test('classifyCommand resolves volume, mesh, and bitmap output names and artifact types', () => {
  const volume = classifyCommand('  -fmedian -sobel  ');
  assert.deepEqual(volume, {
    commands: ['-fmedian', '-sobel'],
    kind: 'volume',
    isMesh: false,
    isBitmap: false,
    outName: 'image.nii.gz',
    saveName: 'niimath.nii.gz',
    artifactType: 'neuro:volume',
  });

  const mesh = classifyCommand('-mesh -i m -b');
  assert.deepEqual(mesh, {
    commands: ['-mesh', '-i', 'm', '-b'],
    kind: 'mesh',
    isMesh: true,
    isBitmap: false,
    outName: 'mesh.mz3',
    saveName: 'mesh.mz3',
    artifactType: 'neuro:surface',
  });

  const namedBitmap = classifyCommand('-bitmap -x 0.33 0.66 -r -y 0.33 0.66 -r -z 0.33 0.66 basic.png');
  assert.equal(namedBitmap.kind, 'bitmap');
  assert.equal(namedBitmap.outName, 'bitmap.png');
  assert.equal(namedBitmap.saveName, 'basic.png');
  assert.equal(namedBitmap.artifactType, 'file:image');

  const pathBitmap = classifyCommand('-bitmap -o 0.5 /tmp/dir/optimal.png');
  assert.equal(pathBitmap.saveName, 'optimal.png');

  const unnamedBitmap = classifyCommand('-bitmap -o 0.5 -c inferno');
  assert.equal(unnamedBitmap.saveName, 'bitmap.png');
});

test('saveProcessedOutput exports exact processed bytes and filenames for volume, mesh, and bitmap', async () => {
  const downloads = [];
  const recordDownload = (blob, filename) => downloads.push({ blob, filename });

  for (const [command, payload, expectedName, expectedType] of [
    ['-fmedian', new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), 'niimath.nii.gz', 'application/gzip'],
    ['-mesh -i m -b', new Uint8Array([0x4d, 0x5a, 0x33, 0x01]), 'mesh.mz3', 'application/octet-stream'],
    ['-bitmap -o 0.5 -c inferno optimal.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'optimal.png', 'image/png'],
  ]) {
    const spec = classifyCommand(command);
    const output = createProcessedOutput({
      blob: new Blob([payload], { type: 'application/sla' }),
      kind: spec.kind,
      saveName: spec.saveName,
      outName: spec.outName,
      commands: spec.commands,
    });
    const savedName = saveProcessedOutput(output, recordDownload);
    assert.equal(savedName, expectedName);
    const latest = downloads.at(-1);
    assert.equal(latest.filename, expectedName);
    assert.equal(latest.blob.type, expectedType);
    assert.deepEqual(new Uint8Array(await latest.blob.arrayBuffer()), payload);
  }

  assert.equal(saveProcessedOutput(null, recordDownload), null);
  assert.equal(downloads.length, 3);
});

test('repeated overlay runs replace stale overlays and meshes instead of stacking them', () => {
  const base = { id: 'base' };
  const fmedian = { id: 'fmedian' };
  const sobel = { id: 'sobel' };
  const mesh1 = { id: 'mesh-1' };
  const mesh2 = { id: 'mesh-2' };
  const nv = createMockViewer([base]);

  // Run 1: volume overlay
  clearProcessedViewerState(nv, { keepBaseVolume: true });
  nv.addVolume(fmedian);
  assert.deepEqual(nv.volumes.map((v) => v.id), ['base', 'fmedian']);

  // Run 2: second volume overlay replaces fmedian rather than stacking a 3rd volume
  clearProcessedViewerState(nv, { keepBaseVolume: true });
  nv.addVolume(sobel);
  assert.deepEqual(nv.volumes.map((v) => v.id), ['base', 'sobel']);
  applyOverlayAppearance(nv, { opacity: 0.4, colormap: 'viridis' });
  assert.deepEqual(nv.actions.slice(-2), [
    ['setOpacity', 1, 0.4],
    ['setColormap', 'sobel', 'viridis'],
  ]);

  // Run 3: mesh overlay removes stale volume overlay before loading mesh
  clearProcessedViewerState(nv, { keepBaseVolume: true });
  nv.meshes.push(mesh1);
  assert.deepEqual(nv.volumes.map((v) => v.id), ['base']);
  assert.deepEqual(nv.meshes.map((m) => m.id), ['mesh-1']);

  // Run 4: second mesh replaces first mesh and receives appearance updates
  clearProcessedViewerState(nv, { keepBaseVolume: true });
  nv.meshes.push(mesh2);
  assert.deepEqual(nv.meshes.map((m) => m.id), ['mesh-2']);
  applyOverlayAppearance(nv, { opacity: 0.75, colormap: 'hot' });
  assert.deepEqual(nv.actions.slice(-2), [
    ['setMeshProperty', 'mesh-2', 'opacity', 0.75],
    ['setMeshProperty', 'mesh-2', 'colormap', 'hot'],
  ]);

  // Run 5: non-overlay run clears both base and any remaining mesh
  clearProcessedViewerState(nv, { keepBaseVolume: false });
  assert.deepEqual(nv.volumes, []);
  assert.deepEqual(nv.meshes, []);
});

test('ensureSourceVolumeForProcessing always restores the unedited volume before processing', () => {
  const unedited = { id: 'unedited' };
  const bitmapVol = { id: 'bitmap-png' };
  const meshOnly = { id: 'mesh-only' };

  const afterBitmap = createMockViewer([bitmapVol]);
  assert.equal(ensureSourceVolumeForProcessing(afterBitmap, unedited, { kind: 'bitmap' }), true);
  assert.deepEqual(afterBitmap.volumes.map((v) => v.id), ['unedited']);

  const afterNonOverlayMesh = createMockViewer([], [meshOnly]);
  assert.equal(ensureSourceVolumeForProcessing(afterNonOverlayMesh, unedited, { kind: 'mesh' }), true);
  assert.deepEqual(afterNonOverlayMesh.volumes.map((v) => v.id), ['unedited']);
  assert.deepEqual(afterNonOverlayMesh.meshes, []);

  // Non-overlay volume run replaced volume 0 with the previous result: restore unedited so commands do not silently chain.
  const afterNonOverlayVolume = createMockViewer([{ id: 'processed-vol' }]);
  assert.equal(ensureSourceVolumeForProcessing(afterNonOverlayVolume, unedited, { kind: 'volume' }), true);
  assert.deepEqual(afterNonOverlayVolume.volumes.map((v) => v.id), ['unedited']);

  // Overlay volume run kept unedited at volume 0: no restore needed.
  const afterOverlayVolume = createMockViewer([unedited, { id: 'overlay-vol' }]);
  assert.equal(ensureSourceVolumeForProcessing(afterOverlayVolume, unedited, { kind: 'volume' }), true);
  assert.deepEqual(afterOverlayVolume.volumes.map((v) => v.id), ['unedited', 'overlay-vol']);
});

test('staged input filename cannot collide with volume output stem and missing operands report clearly', () => {
  const stem = (name) => name.replace(/\.nii(\.gz)?$/i, '');
  const spec = classifyCommand('-add');
  const staged = createStagedInputFile(new Uint8Array([1, 2, 3]));
  assert.equal(staged.name, 'input.nii');
  assert.notEqual(stem(staged.name), stem(spec.outName));

  const missingOperand = formatNiimathError(
    new Error("niimath exited with code 134: ** failed to find header file for 'image.nii.gz'"),
    spec,
  );
  assert.equal(missingOperand, "Command '-add' is missing an operand.");

  const unrelated = formatNiimathError(
    new Error("niimath exited with code 134: ** failed to find header file for 'otherimage.nii.gz'"),
    classifyCommand('-add otherimage.nii.gz -mul -2'),
  );
  assert.match(unrelated, /otherimage\.nii\.gz/);
  assert.doesNotMatch(unrelated, /Command '-2'/);

  const missingAfterNegative = formatNiimathError(
    new Error("niimath exited with code 134: ** failed to find header file for 'image.nii.gz'"),
    classifyCommand('-mul -2 -add'),
  );
  assert.equal(missingAfterNegative, "Command '-add' is missing an operand.");
});

test('populateMoreCommands aligns the initial command input with dropdown option 0', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const menuMatch = /function populateMoreCommands\(\) \{[\s\S]*?const commands = \[([\s\S]*?)\];/.exec(mainSource);
  assert.ok(menuMatch, 'populateMoreCommands declares the example command list');
  const firstMenuCommand = [...menuMatch[1].matchAll(/'([^']+)'/g)][0]?.[1];
  assert.equal(firstMenuCommand, '-dehaze -5 -dog 2 3.2');

  const commandInput = { value: '-dehaze 5 -dog 2 3.2' };
  const moreCommandsSelect = {
    selectedIndex: 0,
    options: [{ text: firstMenuCommand }],
  };
  syncInitialCommand(commandInput, moreCommandsSelect);
  assert.equal(commandInput.value, firstMenuCommand);
  assert.match(mainSource, /syncInitialCommand\(\$\('command'\),\s*moreCommands\)/);
});

test('failed or aborted replacement image load clears cached uneditedImage so processing never reuses the previous scan', async () => {
  const scanA = { id: 'scan-a' };
  const nv = createMockViewer([scanA], [{ id: 'stale-mesh' }]);
  let uneditedImage = scanA;
  let processedOutput = { kind: 'volume', filename: 'niimath.nii.gz' };
  const clearCalls = [];
  const onClear = () => {
    uneditedImage = null;
    processedOutput = null;
    clearCalls.push('clear');
  };

  // 1. Replacement fails inside nv.loadFromArrayBuffer (e.g. corrupt NIfTI).
  nv.loadFromArrayBuffer = async () => {
    throw new Error('Corrupt NIfTI header');
  };
  const corruptFile = new File([new Uint8Array([1, 2, 3, 4])], 'corrupt.nii.gz');
  await assert.rejects(
    () => replaceSourceVolume({ nv, file: corruptFile, onClear }),
    /Corrupt NIfTI header/,
  );
  assert.equal(uneditedImage, null);
  assert.equal(processedOutput, null);
  assert.deepEqual(nv.volumes, []);
  assert.deepEqual(nv.meshes, []);
  assert.ok(clearCalls.length >= 1);
  assert.equal(ensureSourceVolumeForProcessing(nv, uneditedImage, processedOutput), false);
  assert.deepEqual(nv.volumes, []);

  // 2. Replacement resolves without populating nv.volumes[0] (e.g. non-volume file).
  nv.volumes.push(scanA);
  uneditedImage = scanA;
  nv.loadFromArrayBuffer = async () => {
    nv.meshes.push({ id: 'mesh-only' });
  };
  const meshFile = new File([new Uint8Array([1, 2, 3, 4])], 'surface.mz3');
  await assert.rejects(
    () => replaceSourceVolume({ nv, file: meshFile, onClear }),
    /No volume was loaded/,
  );
  assert.equal(uneditedImage, null);
  assert.deepEqual(nv.volumes, []);
  assert.deepEqual(nv.meshes, []);
  assert.equal(ensureSourceVolumeForProcessing(nv, uneditedImage, processedOutput), false);

  // 3. Replacement aborts after nv.loadFromArrayBuffer resolves -> clears partial volume and cached state.
  nv.volumes.push(scanA);
  uneditedImage = scanA;
  const ac = new AbortController();
  nv.loadFromArrayBuffer = async () => {
    nv.volumes.push({ id: 'partial-scan-b' });
    ac.abort(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  };
  const abortedFile = new File([new Uint8Array([5, 6, 7, 8])], 'scan-b.nii');
  await assert.rejects(
    () => replaceSourceVolume({ nv, file: abortedFile, signal: ac.signal, onClear }),
    { name: 'AbortError' },
  );
  assert.equal(uneditedImage, null);
  assert.deepEqual(nv.volumes, []);
  assert.equal(ensureSourceVolumeForProcessing(nv, uneditedImage, processedOutput), false);

  // Verify main.js routes loadFile through replaceSourceVolume and guards processImage.
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  assert.match(mainSource, /uneditedImage\s*=\s*await\s+replaceSourceVolume\(/);
  assert.match(mainSource, /if\s*\(!ensureSourceVolumeForProcessing\(nv,\s*uneditedImage,\s*processedOutput\)\)/);
});
