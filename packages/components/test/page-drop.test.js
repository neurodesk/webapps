import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { bindFileDrop, bindFileInputDrop } from '../src/ui/bindFileDrop.js';
import { bindPageDrop, primaryInput, routeFiles } from '../src/ui/pageDrop.js';

const file = name => ({ name });

test('the primary input skips auxiliary kinds and disabled or folder inputs', () => {
  const { document } = new JSDOM(`<body>
    <input type="file" data-neurodesk-input="dataset" id="neurodesk-input-transfer" hidden>
    <input type="file" data-neurodesk-input="model" id="model">
    <input type="file" data-neurodesk-input="image" id="off" disabled>
    <input type="file" data-neurodesk-input="image" id="folder" webkitdirectory>
    <input type="file" data-neurodesk-input="dataset" id="spectra">
    <input type="file" data-neurodesk-input="image" id="t1"></body>`).window;
  assert.equal(primaryInput(document).id, 'spectra', 'LCModel: spectra, not the tissue T1 nor the automation input');
  document.getElementById('spectra').remove();
  assert.equal(primaryInput(document).id, 't1');
});

test('auxiliary files go to their own input and a scan fills each empty image slot', () => {
  const scan = { dataset: { neurodeskInput: 'image' } };
  const mask = { dataset: { neurodeskInput: 'image' } };
  const gradients = { dataset: { neurodeskInput: 'gradients' } };
  const plan = routeFiles([file('a.nii'), file('b.nii'), file('dwi.bval'), file('dwi.bvec')], [scan, mask, gradients], scan);
  assert.deepEqual(plan.map(([input, files]) => [input, files.map(f => f.name)]), [[scan, ['a.nii']], [mask, ['b.nii']], [gradients, ['dwi.bval', 'dwi.bvec']]]);
  const noGradientInput = routeFiles([file('a.nii'), file('dwi.bval')], [scan, mask], scan);
  assert.deepEqual(noGradientInput.map(([input, files]) => [input, files.length]), [[scan, 2]]);
  // FSL names its gradient files bvals and bvecs, with no stem.
  const fsl = routeFiles([file('data.nii.gz'), file('bvals'), file('bvecs')], [scan, mask, gradients], scan);
  assert.deepEqual(fsl.map(([input, files]) => [input, files.map(f => f.name)]), [[scan, ['data.nii.gz']], [gradients, ['bvals', 'bvecs']]]);
  // Tabular metadata (.tsv/.csv) routes to a metadata input whose accept allows it, not a JSON-only schema input.
  const events = { dataset: { neurodeskInput: 'metadata' }, accept: '.tsv,.csv,.txt' };
  const schema = { dataset: { neurodeskInput: 'metadata' }, accept: '.json' };
  const withEvents = routeFiles([file('scan.dat'), file('task_events.tsv')], [scan, events], scan);
  assert.deepEqual(withEvents.map(([input, files]) => [input, files.map(f => f.name)]), [[scan, ['scan.dat']], [events, ['task_events.tsv']]]);
  const withJsonOnly = routeFiles([file('scan.dcm'), file('notes.csv')], [scan, schema], scan);
  assert.deepEqual(withJsonOnly.map(([input, files]) => [input, files.map(f => f.name)]), [[scan, ['scan.dcm', 'notes.csv']]]);
});

test('a mask input never takes dropped scans, so a DWI and its T1w stay together', () => {
  const { document } = new JSDOM(`<body>
    <input type="file" data-neurodesk-input="mask" id="dwiMask">
    <input type="file" data-neurodesk-input="image" id="images" multiple>
    <input type="file" data-neurodesk-input="mask" id="t1wMask"></body>`).window;
  const scan = primaryInput(document);
  assert.equal(scan.id, 'images', 'a mask input never leads, even when it comes first');
  const masks = [document.getElementById('dwiMask'), document.getElementById('t1wMask')];
  const files = ['sub-01_dwi.nii.gz', 'sub-01_dwi.bval', 'sub-01_dwi.bvec', 'sub-01_dwi.json', 'sub-01_T1w.nii.gz'].map(file);
  assert.deepEqual(routeFiles(files, [masks[0], scan, masks[1]], scan), [[scan, files]]);
});

test('a dropped BIDS diffusion dataset stays together at the primary input', () => {
  const scan = { dataset: { neurodeskInput: 'image' } };
  const mask = { dataset: { neurodeskInput: 'image' } };
  const gradients = { dataset: { neurodeskInput: 'gradients' } };
  const paths = ['ds/dwi.json', 'ds/sub-01/dwi/sub-01_run-1_dwi.nii.gz', 'ds/sub-01/dwi/sub-01_run-1_dwi.bval', 'ds/sub-01/dwi/sub-01_run-2_dwi.nii.gz'];
  const files = paths.map(path => ({ name: path.replace(/^.*\//, ''), _webkitRelativePath: path }));
  assert.deepEqual(routeFiles(files, [scan, mask, gradients], scan), [[scan, files]]);
  // A folder that is not a BIDS dataset still fills the image slots.
  const loose = ['scans/a.nii', 'scans/b.nii'].map(path => ({ name: path.replace(/^.*\//, ''), _webkitRelativePath: path }));
  assert.deepEqual(routeFiles(loose, [scan, mask], scan).map(([input, group]) => [input, group.length]), [[scan, 1], [mask, 1]]);
  // A BIDS folder without a DWI image, such as an anatomical pair, still fills the image slots.
  const anat = ['ds/sub-01/anat/sub-01_T1w.nii.gz', 'ds/sub-01/anat/sub-01_T2w.nii.gz'].map(path => ({ name: path.replace(/^.*\//, ''), _webkitRelativePath: path }));
  assert.deepEqual(routeFiles(anat, [scan, mask], scan).map(([input, group]) => [input, group.map(f => f.name)]), [[scan, ['sub-01_T1w.nii.gz']], [mask, ['sub-01_T2w.nii.gz']]]);
  // A session folder holds the DWI images of a longitudinal dataset.
  const session = ['ds/sub-01/ses-1/dwi/sub-01_ses-1_dwi.nii.gz', 'ds/sub-01/ses-2/dwi/sub-01_ses-2_dwi.nii.gz'].map(path => ({ name: path.replace(/^.*\//, ''), _webkitRelativePath: path }));
  assert.deepEqual(routeFiles(session, [scan, mask], scan), [[scan, session]]);
  // Dropping a naming CSV alongside a BIDS dataset routes only the naming CSV to metadata,
  // keeping BIDS tables (participants.tsv, sub-01_sessions.tsv) with the primary input.
  const metadata = { dataset: { neurodeskInput: 'metadata' }, accept: '.csv,.tsv,.txt' };
  const csv = { name: 'names.csv', _webkitRelativePath: '' };
  const participants = { name: 'participants.tsv', _webkitRelativePath: 'ds/participants.tsv' };
  const sessionsTsv = { name: 'sub-01_sessions.tsv', _webkitRelativePath: 'ds/sub-01/sub-01_sessions.tsv' };
  const phenotypeTsv = { name: 'scores.tsv', _webkitRelativePath: 'ds/phenotype/scores.tsv' };
  assert.deepEqual(
    routeFiles([...files, participants, sessionsTsv, phenotypeTsv, csv], [scan, metadata], scan),
    [[scan, [...files, participants, sessionsTsv, phenotypeTsv]], [metadata, [csv]]],
  );
  assert.deepEqual(
    routeFiles([...anat, participants, phenotypeTsv, csv], [scan, metadata], scan),
    [[scan, [...anat, participants, phenotypeTsv]], [metadata, [csv]]],
  );
});

// jsdom has no DataTransfer; a drop carries file items and the input keeps whatever files it is given.
function dropSession(markup, t) {
  const { window } = new JSDOM(`<body>${markup}<footer id="status"></footer></body>`);
  // deliverFiles builds its events from the page's globals.
  Object.assign(globalThis, {
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    DataTransfer: class {
      items = { list: [], add: file => this.items.list.push(file) };
      get files() { return this.items.list; }
    },
  });
  const inputs = [...window.document.querySelectorAll('input')];
  const input = inputs[0];
  for (const field of inputs) Object.defineProperty(field, 'files', { get: () => field._files ?? [], set: files => { field._files = files; } });
  const pick = (...names) => {
    input.files = names.map(name => new window.File([], name));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const dispatchDrop = items => {
    const event = new window.Event('drop', { bubbles: true, cancelable: true });
    event.dataTransfer = { types: ['Files'], items };
    (window.document.querySelector('[data-test-drop]') ?? window.document.body).dispatchEvent(event);
  };
  const settle = () => new Promise(resolve => setTimeout(resolve));
  const drop = async (...names) => {
    dispatchDrop(names.map(name => ({ getAsFile: () => new window.File([], name) })));
    await settle();
  };
  const deferredDrop = name => {
    let finish;
    dispatchDrop([{ webkitGetAsEntry: () => ({ isFile: true, file: callback => { finish = callback; } }) }]);
    return async () => {
      finish(new window.File([], name));
      await settle();
    };
  };
  const undo = () => window.document.querySelector('.nd-status-undo');
  const binding = bindPageDrop(window.document);
  t?.after(() => {
    binding.destroy();
    window.close();
  });
  return { window, input, inputs, pick, drop, dispatchDrop, deferredDrop, undo, binding };
}

for (const owned of [false, true]) {
  test(`unreadable files reach the status bar on a ${owned ? 'field' : 'page'} drop`, async t => {
    const { window, input, dispatchDrop } = dropSession('<input type="file" data-test-drop data-neurodesk-input="image">', t);
    const message = window.document.createElement('span');
    message.className = 'nd-status-text';
    window.document.querySelector('#status').append(message);
    if (owned) {
      const binding = bindFileDrop(input, async files => (await files).length, window.document);
      t.after(() => binding.destroy());
    }
    dispatchDrop([{ webkitGetAsEntry: () => ({ isFile: true, file: (_, fail) => fail(new Error('Access denied')) }) }]);
    await new Promise(resolve => setTimeout(resolve));
    assert.match(message.textContent, /Access denied/);
  });
}

test('a field drop uses the input change handler and a later pick or example supersedes a folder read', async t => {
  const { window, input, pick, drop, deferredDrop } = dropSession(
    '<label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label>', t,
  );
  const seen = [];
  input.addEventListener('change', () => seen.push([...input.files].map(file => file.name)));
  const binding = bindFileInputDrop(input, assert.fail);
  await drop('a.dcm', 'b.dcm');
  const stale = deferredDrop('stale.dcm');
  pick('chosen.nii');
  await stale();
  const earlier = deferredDrop('earlier.dcm');
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'loading' } }));
  await earlier();
  const cleared = deferredDrop('cleared.dcm');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  await cleared();
  const stopped = deferredDrop('stopped.dcm');
  binding.destroy();
  await stopped();
  assert.deepEqual(seen, [['a.dcm', 'b.dcm'], ['chosen.nii']]);
});

test('loading an example withdraws a pending Undo', async t => {
  const { window, input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  pick('a.nii');
  await drop('b.nii');
  assert.ok(undo());
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'ready' } }));
  assert.equal(undo(), null);
});

test('Undo stays available through a slow import, then gives the user a fresh interval', async t => {
  const { window, input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  let expire;
  window.setTimeout = callback => { expire = callback; };
  window.document[Symbol.for('neurodesk.progressManager')] = { isRunActive: () => input.disabled };
  pick('original.nii');
  await drop('replacement.nii');
  input.disabled = true;
  expire();
  assert.ok(undo(), 'the new viewer is still rendering');
  const duringImport = expire;
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: input.files } }));
  input.disabled = false;
  assert.notEqual(expire, duringImport, 'committing the replacement restarts the timer');
  assert.ok(undo());
  expire();
  assert.equal(undo(), null);
});

test('an app can tell Undo from the drop it takes back', async t => {
  const { input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const undone = [];
  input.addEventListener('nd-replace', event => undone.push(event.detail.undo));
  pick('original.nii');
  await drop('replacement.nii');
  undo().click();
  assert.deepEqual(undone, [false, true]);
});

test('Undo stays available through a slow import whose input keeps taking files', async t => {
  const { window, input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image" data-queues>', t);
  let expire;
  let loading = true;
  window.setTimeout = callback => { expire = callback; };
  window.document[Symbol.for('neurodesk.progressManager')] = { isRunActive: () => loading };
  pick('original.nii');
  await drop('replacement.nii');
  expire();
  assert.equal(input.disabled, false);
  assert.ok(undo(), 'the replacement is still loading');
  loading = false;
  expire();
  assert.equal(undo(), null);
});

test('Undo restores an appending input as its app last reported it', async t => {
  const { window, input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image" data-appends>', t);
  pick('a.nii');
  pick('b.nii');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [new window.File([], 'b.nii')] } }));
  await drop('c.nii');
  undo().click();
  assert.deepEqual([...input.files].map(f => f.name), ['b.nii']);
});

test('a loaded scan fills the next slot even when the app clears the picker', async t => {
  const { input, inputs, pick, drop } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="image">', t);
  const loaded = new Map();
  for (const field of inputs) field.addEventListener('change', () => {
    loaded.set(field, [...field.files].map(f => f.name));
    field.files = [];
  });
  pick('moving.nii.gz');
  await drop('stationary.nii.gz');
  assert.deepEqual(loaded.get(input), ['moving.nii.gz']);
  assert.deepEqual(loaded.get(inputs[1]), ['stationary.nii.gz']);
});

test('an input owner reports a loaded example and releases an empty slot', async t => {
  const { window, input, inputs, drop } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="image">', t);
  const report = files => input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files } }));
  report([new window.File([], 'example-moving.nii.gz')]);
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'ready' } }));
  await drop('stationary.nii.gz');
  assert.deepEqual([...inputs[1].files].map(f => f.name), ['stationary.nii.gz']);
  report([]);
  await drop('new-moving.nii.gz');
  assert.deepEqual([...input.files].map(f => f.name), ['new-moving.nii.gz']);
});

test('Undo restores the loaded files reported by a completed example', async t => {
  const { window, input, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'loading' } }));
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [new window.File([], 'example.nii.gz')] } }));
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'ready' } }));
  await drop('replacement.nii.gz');
  assert.ok(undo(), 'replacing a loaded example offers Undo');
  undo().click();
  assert.deepEqual([...input.files].map(f => f.name), ['example.nii.gz']);
});

for (const state of ['cancelled', 'error']) {
  test(`Undo keeps the original scan after an example ends in ${state}`, async t => {
    const { window, input, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
    pick('original.nii');
    for (const step of ['loading', 'loading', state]) {
      input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: step } }));
    }
    await drop('replacement.nii');
    undo().click();
    assert.deepEqual([...input.files].map(f => f.name), ['original.nii']);
  });
}

test('an example replaces only the prior files of its own workflow on success', async t => {
  const { window, inputs, pick, drop, undo } = dropSession(
    '<input type="file" data-neurodesk-input="image"><section><input type="file" data-neurodesk-input="image"></section>', t,
  );
  pick('first.nii');
  await drop('second.nii');
  const selector = window.document.createElement('nd-example-selector');
  selector.uploadScope = inputs[1].parentElement;
  selector.uploadScope.append(selector);
  for (const state of ['loading', 'ready']) {
    selector.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state } }));
  }
  await drop('a.nii', 'b.nii');
  undo().click();
  assert.deepEqual(inputs.map(input => [...input.files].map(f => f.name)), [['first.nii'], []]);
});

test('DICOM slices and their sidecars remain one batch at the primary input', async t => {
  const { inputs, drop } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="image">', t);
  await drop('slice1.dcm', 'slice2.dcm', 'series.json');
  assert.deepEqual([...inputs[0].files].map(f => f.name), ['slice1.dcm', 'slice2.dcm', 'series.json']);
  assert.deepEqual([...inputs[1].files], []);
});

test('a newer drop wins over an earlier traversal that finishes later', async t => {
  const { input, drop, deferredDrop } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const finishEarlier = deferredDrop('earlier.nii');
  await drop('newer.nii');
  await finishEarlier();
  assert.deepEqual([...input.files].map(f => f.name), ['newer.nii']);
});

test('choosing files withdraws Undo and supersedes a pending traversal', async t => {
  const { input, pick, drop, deferredDrop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  pick('original.nii');
  await drop('replacement.nii');
  assert.ok(undo());
  const finishEarlier = deferredDrop('earlier.nii');
  pick('chosen.nii');
  await finishEarlier();
  assert.deepEqual([...input.files].map(f => f.name), ['chosen.nii']);
  assert.equal(undo(), null);
});

test('an example supersedes a pending traversal before it can commit', async t => {
  const { window, input, deferredDrop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const finishEarlier = deferredDrop('earlier.nii');
  input.dispatchEvent(new window.CustomEvent('nd-example-status', { bubbles: true, detail: { state: 'ready' } }));
  await finishEarlier();
  assert.deepEqual([...input.files], []);
  assert.equal(undo(), null);
});

test('ordinary empty auxiliary reports preserve Undo and pending traversal', async t => {
  const { window, input, inputs, pick, drop, deferredDrop, undo } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="mask">', t);
  const reportEmptyMask = () => inputs[1].dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
  pick('original.nii');
  await drop('replacement.nii');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [...input.files] } }));
  reportEmptyMask();
  assert.ok(undo());
  undo().click();
  assert.deepEqual([...input.files].map(f => f.name), ['original.nii']);
  const finishEarlier = deferredDrop('earlier.nii');
  reportEmptyMask();
  await finishEarlier();
  assert.deepEqual([...input.files].map(f => f.name), ['earlier.nii']);
});

test('explicitly clearing inputs supersedes pending traversal and withdraws Undo', async t => {
  const { window, input, pick, drop, deferredDrop, undo } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const clear = () => {
    input.files = [];
    input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  };
  pick('original.nii');
  await drop('replacement.nii');
  assert.ok(undo());
  clear();
  assert.equal(undo(), null);
  const finishEarlier = deferredDrop('earlier.nii');
  clear();
  await finishEarlier();
  assert.deepEqual([...input.files], []);
  assert.equal(undo(), null);
});

test('destroying the drop binding prevents a pending traversal from committing', async t => {
  const { input, deferredDrop, binding } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const finishEarlier = deferredDrop('earlier.nii');
  binding.destroy();
  await finishEarlier();
  assert.deepEqual([...input.files], []);
});

test('a drop cannot populate an input disabled by its fieldset during traversal', async t => {
  const { input, deferredDrop } = dropSession('<fieldset><input type="file" data-neurodesk-input="image"></fieldset>', t);
  const finish = deferredDrop('stale.nii');
  input.parentElement.disabled = true;
  await finish();
  assert.deepEqual([...input.files], []);
});

test('a synchronous cancellation during delivery withdraws Undo and stops the remaining files', async t => {
  const { window, inputs, pick, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image">'.repeat(2), t);
  pick('original.nii');
  inputs[1].addEventListener('change', () => {
    inputs[1].dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  });
  await drop('rejected.nii', 'stale.nii');
  assert.deepEqual([...inputs[0].files].map(file => file.name), ['original.nii']);
  assert.equal(undo(), null);
});

test('promise-valued nd-file-field events do not become appending-input snapshots', async t => {
  const { window, input, pick, drop, undo } = dropSession('<nd-file-field><input type="file" data-neurodesk-input="image"></nd-file-field>', t);
  const errors = [];
  window.addEventListener('error', event => {
    errors.push(event.error.message);
    event.preventDefault();
  });
  pick('original.nii');
  input.parentElement.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: Promise.resolve([new window.File([], 'original.nii')]) } }));
  await drop('replacement.nii');
  undo().click();
  assert.deepEqual([...input.files].map(f => f.name), ['original.nii']);
  assert.deepEqual(errors, []);
});

test('a drop on a canvas inside a shadow root, as FreeBrowse renders NiiVue, opens through the inputs', async t => {
  const { window, input } = dropSession('<input type="file" data-neurodesk-input="image"><div id="viewer"></div>', t);
  const canvas = window.document.createElement('canvas');
  window.document.getElementById('viewer').attachShadow({ mode: 'open' }).append(canvas);
  // NiiVue takes canvas drops itself, even with its own loading switched off.
  let reachedCanvas = false;
  canvas.addEventListener('drop', event => {
    reachedCanvas = true;
    event.preventDefault();
  });
  const event = new window.Event('drop', { bubbles: true, cancelable: true, composed: true });
  event.dataTransfer = { types: ['Files'], items: [{ getAsFile: () => new window.File([], 'scan.dcm') }] };
  canvas.dispatchEvent(event);
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(reachedCanvas, false, 'the page drop takes it in the capture phase');
  assert.deepEqual([...input.files].map(f => f.name), ['scan.dcm']);
});

test('dropping two raster images fills both image slots and Undo clears a newly filled slot when another slot is occupied', async t => {
  const { inputs, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="image">', t);
  await drop('baseline.png', 'followup.jpg');
  assert.deepEqual([...inputs[0].files].map(f => f.name), ['baseline.png']);
  assert.deepEqual([...inputs[1].files].map(f => f.name), ['followup.jpg']);

  // Empty the first slot via nd-files while the second stays occupied, then drop a file onto slot 1 -> Undo clears slot 1.
  const { window } = { window: inputs[0].ownerDocument.defaultView };
  inputs[0].files = [];
  inputs[0].dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
  await drop('replacement.png');
  assert.deepEqual([...inputs[0].files].map(f => f.name), ['replacement.png']);
  assert.ok(undo(), 'Undo appears when dropping into an empty slot alongside an occupied slot');
  undo().click();
  assert.deepEqual([...inputs[0].files], []);
  assert.deepEqual([...inputs[1].files].map(f => f.name), ['followup.jpg']);

  // Dropping two raster images when ONLY slot 2 is occupied routes image 1 to empty slot 1 and image 2 to slot 2.
  await drop('new_base.png', 'new_foll.png');
  assert.deepEqual([...inputs[0].files].map(f => f.name), ['new_base.png']);
  assert.deepEqual([...inputs[1].files].map(f => f.name), ['new_foll.png']);
});

test('fresh page drop on a two-image-slot page offers Undo to clear the slot', async t => {
  const { inputs, drop, undo } = dropSession('<input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="image">', t);
  await drop('first.png');
  assert.deepEqual([...inputs[0].files].map(f => f.name), ['first.png']);
  assert.ok(undo(), 'fresh drop on a two-slot page offers Undo');
  undo().click();
  assert.deepEqual([...inputs[0].files], []);
  await drop('next.png');
  assert.deepEqual(inputs.map(input => [...input.files].map(file => file.name)), [['next.png'], []]);
  undo().click();
  assert.deepEqual(inputs.map(input => [...input.files]), [[], []]);
});

test('Undo restores a paired auxiliary input cleared when a drop replaces the primary input', async t => {
  const { window, inputs, drop, undo } = dropSession(
    '<input type="file" data-neurodesk-input="dataset"><input type="file" data-neurodesk-input="metadata" accept=".tsv,.csv">',
    t,
  );
  const [spectra, events] = inputs;
  spectra.files = [new window.File([], 'scan_a.dat')];
  spectra.dispatchEvent(new window.Event('change', { bubbles: true }));
  events.files = [new window.File([], 'events_a.tsv')];
  events.dispatchEvent(new window.Event('change', { bubbles: true }));

  // Dropping scan_b replaces spectra, and the app clears the paired events input asynchronously.
  await drop('scan_b.dat');
  events.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], restoreWithUndo: true } }));
  assert.ok(undo());

  undo().click();
  assert.deepEqual([...spectra.files].map(f => f.name), ['scan_a.dat']);
  assert.deepEqual([...events.files].map(f => f.name), ['events_a.tsv']);
});

test('Undo restores to empty after a rejected pick unless withdrawn, and only replays opted-in auxiliaries', async t => {
  const { window, inputs, drop, undo } = dropSession(
    '<input type="file" data-neurodesk-input="dataset"><input type="file" data-neurodesk-input="image"><input type="file" data-neurodesk-input="mask">',
    t,
  );
  const [spectra, t1, mask] = inputs;

  // Simulate a failed first pick that resets inputs to empty via nd-files.
  spectra.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  mask.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));

  // Replacing an empty primary input still offers Undo to clear back to empty unless the app withdraws it.
  await drop('scan_a.dat');
  assert.ok(undo());
  undo().click();
  assert.deepEqual([...spectra.files], []);

  await drop('scan_a.dat');

  // Load T1 A (opts into restoreWithUndo) and mask A (does NOT opt in, like N4).
  const t1A = new window.File([], 't1_a.nii');
  const t1B = new window.File([], 't1_b.nii');
  const maskA = new window.File([], 'mask_a.nii');
  t1.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [t1A] } }));
  mask.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [maskA] } }));
  let maskReplayed = false;
  mask.addEventListener('change', () => { maskReplayed = true; });

  await drop('scan_b.dat');
  t1.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [t1B], restoreWithUndo: true } }));
  mask.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
  assert.ok(undo());

  undo().click();
  assert.deepEqual([...spectra.files].map(f => f.name), ['scan_a.dat']);
  assert.deepEqual([...t1.files].map(f => f.name), ['t1_a.nii']);
  assert.equal(maskReplayed, false, 'non-opted-in mask input must not be replayed on Undo');
});

test('synchronous restoreWithUndo capture preserves prior auxiliary files on immediate Undo', async t => {
  const { window, inputs, drop, undo } = dropSession(
    '<input type="file" data-neurodesk-input="dataset"><input type="file" data-neurodesk-input="dataset" id="water">',
    t,
  );
  const [spectra, water] = inputs;
  const specA = new window.File(['a'], 'scan_a.raw');
  const waterA = new window.File(['w'], 'acquisition_002.raw');
  spectra.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [specA] } }));
  water.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [waterA] } }));

  // App snapshots its resident water synchronously during the replacement drop's change event,
  // before any async file read completes.
  spectra.addEventListener('change', () => {
    water.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [waterA], restoreWithUndo: true } }));
  }, { once: true });

  await drop('scan_b.raw');
  assert.ok(undo());

  // Click Undo immediately without waiting for async completion.
  undo().click();
  assert.deepEqual([...spectra.files].map(f => f.name), ['scan_a.raw']);
  assert.deepEqual([...water.files].map(f => f.name), ['acquisition_002.raw']);
});

test('multi-contrast drops match BIDS and clinical contrast filenames to data-contrast slots regardless of order', async t => {
  const { detectScanContrast } = await import('../src/ui/pageDrop.js');
  assert.equal(detectScanContrast('sub-00001_FLAIR.nii.gz'), 'flair');
  assert.equal(detectScanContrast('sub-00001_T1w.nii.gz'), 't1');
  assert.equal(detectScanContrast('P01_T2flair_1mm.nii.gz'), 'flair');
  assert.equal(detectScanContrast('P01_T1_1mm.nii.gz'), 't1');
  assert.equal(detectScanContrast('sub-01_ce-gadolinium_T1w.nii.gz'), 't1c');
  assert.equal(detectScanContrast('scan_a.nii.gz'), null);

  // BISON layout (T1 first, FLAIR second): alphabetical BIDS drop FLAIR + T1w must not swap them.
  const bison = dropSession(
    '<input type="file" data-neurodesk-input="image" data-contrast="t1"><input type="file" data-neurodesk-input="image" data-contrast="flair">',
    t,
  );
  await bison.drop('sub-00001_FLAIR.nii.gz', 'sub-00001_T1w.nii.gz');
  assert.deepEqual([...bison.inputs[0].files].map(f => f.name), ['sub-00001_T1w.nii.gz']);
  assert.deepEqual([...bison.inputs[1].files].map(f => f.name), ['sub-00001_FLAIR.nii.gz']);

  // LST-AI layout (FLAIR first, T1 second): T1 + T2flair drop routes each to its matching contrast.
  const lst = dropSession(
    '<input type="file" data-neurodesk-input="image" data-contrast="flair"><input type="file" data-neurodesk-input="image" data-contrast="t1">',
    t,
  );
  await lst.drop('P01_T1_1mm.nii.gz', 'P01_T2flair_1mm.nii.gz');
  assert.deepEqual([...lst.inputs[0].files].map(f => f.name), ['P01_T2flair_1mm.nii.gz']);
  assert.deepEqual([...lst.inputs[1].files].map(f => f.name), ['P01_T1_1mm.nii.gz']);

  // Unnamed files still fall back to slot order.
  const unnamed = dropSession(
    '<input type="file" data-neurodesk-input="image" data-contrast="t1"><input type="file" data-neurodesk-input="image" data-contrast="flair">',
    t,
  );
  await unnamed.drop('first.nii.gz', 'second.nii.gz');
  assert.deepEqual([...unnamed.inputs[0].files].map(f => f.name), ['first.nii.gz']);
  assert.deepEqual([...unnamed.inputs[1].files].map(f => f.name), ['second.nii.gz']);
});

test('contrast routing ignores registration targets and space-<X>, and routes ambiguous names by elimination in both drop orders', async () => {
  const { detectScanContrast } = await import('../src/ui/pageDrop.js');
  assert.equal(detectScanContrast('FLAIR_to_T1.nii.gz'), 'flair');
  assert.equal(detectScanContrast('FLAIR_2_T1.nii.gz'), 'flair');
  assert.equal(detectScanContrast('flair_reg_t1.nii.gz'), 'flair');
  assert.equal(detectScanContrast('FLAIR_registered_to_T1w.nii.gz'), 'flair');
  assert.equal(detectScanContrast('FLAIR_in_T1space.nii.gz'), 'flair');
  assert.equal(detectScanContrast('sub-01_FLAIR_space-T1w.nii.gz'), 'flair');
  assert.equal(detectScanContrast('sub-01_space-T1w_FLAIR.nii.gz'), 'flair');
  assert.equal(detectScanContrast('T1_to_FLAIR.nii.gz'), 't1');
  assert.equal(detectScanContrast('T1_2_FLAIR.nii.gz'), 't1');
  assert.equal(detectScanContrast('sub-2_T1w.nii.gz'), 't1');
  assert.equal(detectScanContrast('MS_2_FLAIR.nii'), 'flair');
  assert.equal(detectScanContrast('1_2_FLAIR.nii'), 'flair');
  assert.equal(detectScanContrast('brain_in_flair.nii'), 'flair');
  assert.equal(detectScanContrast('T2_FLAIR.nii'), 'flair');
  assert.equal(detectScanContrast('3DT1.nii'), 't1');
  assert.equal(detectScanContrast('3DFLAIR.nii'), 'flair');
  // Two different contrasts remaining in one filename are ambiguous (null), never a false mismatch.
  assert.equal(detectScanContrast('T1_FLAIR.nii'), null);

  const mkInputs = order => order.map(c => ({ id: c, dataset: { neurodeskInput: 'image', contrast: c }, accept: '', files: [] }));
  const routePair = (order, pair) => {
    const inputs = mkInputs(order);
    const plan = routeFiles(pair.map(name => ({ name })), inputs, inputs[0]);
    return Object.fromEntries(plan.map(([input, list]) => [input.id, list.map(f => f.name)]));
  };

  // Every registered/space-tagged pair and elimination pair must land in the same slots for both
  // BISON (t1, flair) and LST-AI (flair, t1) regardless of drop order.
  const pairs = [
    ['FLAIR_to_T1.nii.gz', 'T1.nii.gz', 'T1.nii.gz', 'FLAIR_to_T1.nii.gz'],
    ['flair_reg_t1.nii.gz', 't1.nii.gz', 't1.nii.gz', 'flair_reg_t1.nii.gz'],
    ['sub-01_FLAIR_space-T1w.nii.gz', 'sub-01_T1w.nii.gz', 'sub-01_T1w.nii.gz', 'sub-01_FLAIR_space-T1w.nii.gz'],
    ['FLAIR_in_T1space.nii.gz', 'T1.nii.gz', 'T1.nii.gz', 'FLAIR_in_T1space.nii.gz'],
    ['T1_to_FLAIR.nii.gz', 'aFLAIR.nii.gz', 'T1_to_FLAIR.nii.gz', 'aFLAIR.nii.gz'],
    ['T1_2_FLAIR.nii.gz', 'FLAIR.nii.gz', 'T1_2_FLAIR.nii.gz', 'FLAIR.nii.gz'],
    ['T1_FLAIR.nii', 'T2_FLAIR.nii', 'T1_FLAIR.nii', 'T2_FLAIR.nii'],
    ['T1_FLAIR.nii', 'T1.nii', 'T1.nii', 'T1_FLAIR.nii'],
  ];
  for (const [a, b, expectedT1, expectedFlair] of pairs) {
    for (const order of [['t1', 'flair'], ['flair', 't1']]) {
      for (const dropOrder of [[a, b], [b, a]]) {
        const routed = routePair(order, dropOrder);
        assert.deepEqual(routed.t1, [expectedT1], `${order.join('/')} dropping ${dropOrder.join(' + ')}`);
        assert.deepEqual(routed.flair, [expectedFlair], `${order.join('/')} dropping ${dropOrder.join(' + ')}`);
      }
    }
  }

  // Two ambiguous/unlabelled files fall back to drop order (main behaviour).
  assert.deepEqual(routePair(['t1', 'flair'], ['T1_FLAIR.nii', 'other.nii']), {
    t1: ['T1_FLAIR.nii'],
    flair: ['other.nii'],
  });
  assert.deepEqual(routePair(['flair', 't1'], ['T1_FLAIR.nii', 'other.nii']), {
    flair: ['T1_FLAIR.nii'],
    t1: ['other.nii'],
  });
});
