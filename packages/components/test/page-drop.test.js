import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createConsole } from '../src/elements/console.js';
import { createFileField } from '../src/elements/file-field.js';
import { bindFileDrop, bindFileInputDrop } from '../src/ui/bindFileDrop.js';
import { bindPageDrop, primaryInput, routeFiles } from '../src/ui/pageDrop.js';
import { ProgressManager } from '../src/ui/ProgressManager.js';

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

test('a page drop replaces the moving scan under a locked template without filling optional fields', async t => {
  const { inputs, drop, undo } = dropSession(`
    <nd-image-pair><input type="file" data-neurodesk-input="image" id="movingInput"></nd-image-pair>
    <input type="file" data-neurodesk-input="image" id="lesion">
    <input type="file" data-neurodesk-input="image" id="pathological">`, t);
  const names = () => inputs.map(input => input.files[0]?.name);
  await drop('first.nii');
  await drop('second.nii');
  assert.deepEqual(names(), ['second.nii', undefined, undefined]);
  undo().click();
  assert.deepEqual(names(), ['first.nii', undefined, undefined]);
});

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

function withStatusAndLog(window) {
  const footer = window.document.querySelector('#status');
  footer.innerHTML = '<span id="statusText" class="nd-status-text">Ready</span><span id="elapsed"></span><progress id="progress" max="1" value="0"></progress><button id="cancelButton" hidden>×</button>';
  const statusText = footer.querySelector('#statusText');
  const progressBar = footer.querySelector('#progress');
  const elapsed = footer.querySelector('#elapsed');
  const cancelButton = footer.querySelector('#cancelButton');
  const progress = new ProgressManager({ barElement: progressBar, textElement: statusText, elapsedElement: elapsed, cancelElement: cancelButton });
  const consoleEl = createConsole({ id: 'technicalLog' }, window.document);
  window.document.body.append(consoleEl);
  return { statusText, progressBar, elapsed, cancelButton, progress, consoleEl };
}

test('a page drop while all inputs are disabled reports the file name in status and log without breaking an active run', async t => {
  const { window, input, dispatchDrop } = dropSession('<input type="file" data-neurodesk-input="image" disabled>', t);
  const { statusText, progressBar, elapsed, cancelButton, progress, consoleEl } = withStatusAndLog(window);
  progress.begin('Registering…');
  progress.setProgress(0.25, 'Stage 1');

  // dragover still accepts the drag (without showing the open overlay) so the browser fires drop instead of navigating away.
  const over = new window.Event('dragover', { bubbles: true, cancelable: true });
  over.dataTransfer = { types: ['Files'], dropEffect: '' };
  window.document.body.dispatchEvent(over);
  assert.equal(over.defaultPrevented, true);
  assert.equal(window.document.querySelector('.nd-drop-overlay').hidden, true);

  dispatchDrop([{ getAsFile: () => new window.File([], 'slide.tif') }]);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(statusText.textContent, 'slide.tif was not loaded: another task is in progress');
  assert.equal(statusText.classList.contains('error'), true);
  assert.match(consoleEl.getText(), /slide\.tif was not loaded: another task is in progress/);
  assert.equal(cancelButton.hidden, false);
  assert.notEqual(elapsed.textContent, '');
  assert.equal(progress.isRunActive(), true);

  // Subsequent progress updates move the bar without erasing the ignored-drop notice.
  progress.setProgress(0.6, 'Stage 2');
  assert.equal(progressBar.value, 0.6);
  assert.equal(statusText.textContent, 'slide.tif was not loaded: another task is in progress');
  assert.deepEqual([...input.files], []);

  progress.end('Done');
  assert.equal(statusText.textContent, 'Done');
});

test('a page drop while all inputs are disabled outside a run reports unavailability accurately', async t => {
  const { window, dispatchDrop } = dropSession('<input type="file" data-neurodesk-input="image" disabled>', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  dispatchDrop([
    { getAsFile: () => new window.File([], 'a.tif') },
    { getAsFile: () => new window.File([], 'b.tif') },
  ]);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(statusText.textContent, 'a.tif and 1 more were not loaded: inputs are currently unavailable');
  assert.equal(statusText.classList.contains('error'), true);
  assert.match(consoleEl.getText(), /a\.tif and 1 more were not loaded: inputs are currently unavailable/);
});

test('a drop directly on a disabled field reports the file name once without double-reporting', async t => {
  const { window } = dropSession('', t);
  const { statusText, progress, consoleEl } = withStatusAndLog(window);
  const field = createFileField({ id: 'slideInput', kind: 'image', disabled: true }, window.document);
  window.document.body.append(field);
  progress.begin('Exporting…');

  const event = new window.Event('drop', { bubbles: true, cancelable: true });
  event.dataTransfer = { types: ['Files'], items: [{ getAsFile: () => new window.File([], 'section.tif') }] };
  field.querySelector('label').dispatchEvent(event);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(statusText.textContent, 'section.tif was not loaded: another task is in progress');
  assert.equal(consoleEl.getText().split('\n').filter(line => line.includes('section.tif was not loaded')).length, 1);
  progress.end('Exported');
});

test('cancelling a pending folder drop via cancelPending reports the folder name in status and log', async t => {
  const { window, input, dispatchDrop } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  let finish;
  dispatchDrop([{
    webkitGetAsEntry: () => ({
      isFile: false,
      isDirectory: true,
      name: 'study-folder',
      createReader: () => {
        let done = false;
        return {
          readEntries(resolve) {
            if (done) return resolve([]);
            done = true;
            finish = () => resolve([{ isFile: true, name: 'slide.tif', file: cb => cb(new window.File([], 'slide.tif')) }]);
          },
        };
      },
    }),
  }]);
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  finish();
  await new Promise(resolve => setTimeout(resolve));

  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'study-folder was not loaded: cancelled before reading finished');
  assert.equal(statusText.classList.contains('error'), true);
  assert.match(consoleEl.getText(), /study-folder was not loaded: cancelled before reading finished/);
});

test('a drop rejected because its input was disabled during traversal reports the file name', async t => {
  const { window, input, deferredDrop } = dropSession('<fieldset><input type="file" data-neurodesk-input="image"></fieldset>', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  const finish = deferredDrop('late.nii');
  input.parentElement.disabled = true;
  await finish();

  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'late.nii was not loaded: inputs are currently unavailable');
  assert.match(consoleEl.getText(), /late\.nii was not loaded: inputs are currently unavailable/);
});

test('unreadable dropped files are also logged to the technical console and stay pinned during an active load', async t => {
  const { window, dispatchDrop } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const { statusText, progress, consoleEl } = withStatusAndLog(window);
  progress.begin('Loading MRI…');

  dispatchDrop([{ webkitGetAsEntry: () => ({ isFile: true, name: 'broken.tif', file: (_, fail) => fail(new Error('Access denied')) }) }]);
  await new Promise(resolve => setTimeout(resolve));

  assert.match(statusText.textContent, /Could not read the dropped files: Access denied/);
  assert.match(consoleEl.getText(), /Could not read the dropped files: Access denied/);
  progress.setText('Queued: next.tif');
  assert.match(statusText.textContent, /Could not read the dropped files: Access denied/);
  progress.end('Done');
});

test('bindFileInputDrop reports drops cancelled by cancelPending or disabled during traversal', async t => {
  const { window, input, deferredDrop } = dropSession(
    '<label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label>', t,
  );
  const { statusText, consoleEl } = withStatusAndLog(window);
  const binding = bindFileInputDrop(input, assert.fail);
  t.after(() => binding.destroy());

  const cancelled = deferredDrop('cancelled.dcm');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  await cancelled();
  assert.equal(statusText.textContent, 'cancelled.dcm was not loaded: cancelled before reading finished');
  assert.match(consoleEl.getText(), /cancelled\.dcm was not loaded: cancelled before reading finished/);

  const locked = deferredDrop('locked.dcm');
  input.disabled = true;
  await locked();
  assert.equal(statusText.textContent, 'locked.dcm was not loaded: this input is currently unavailable');
  assert.match(consoleEl.getText(), /locked\.dcm was not loaded: this input is currently unavailable/);
});

test('superseded page drops do not emit stale cancellation notices after a pick or clear in either order', async t => {
  const { window, input, pick, dispatchDrop, deferredDrop } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  // Order 1: drop -> Clear (cancelPending) -> Pick newer file -> old drop settles.
  const first = deferredDrop('old-a.nii');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  pick('new-a.nii');
  statusText.textContent = 'new-a.nii loaded';
  await first();
  assert.equal(statusText.textContent, 'new-a.nii loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-a\.nii/);

  // Order 2: drop -> Pick newer file -> Clear (cancelPending) -> old drop settles.
  const second = deferredDrop('old-b.nii');
  pick('new-b.nii');
  statusText.textContent = 'new-b.nii loaded';
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  await second();
  assert.equal(statusText.textContent, 'new-b.nii loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-b\.nii/);

  // Rejected traversal promise after Clear -> Pick stays silent too.
  let failThird;
  dispatchDrop([{ webkitGetAsEntry: () => ({ isFile: true, name: 'old-c.nii', file: (_, fail) => { failThird = fail; } }) }]);
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  pick('new-c.nii');
  statusText.textContent = 'new-c.nii loaded';
  failThird(new Error('Read failed'));
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(statusText.textContent, 'new-c.nii loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-c\.nii/);
});

test('superseded bindFileInputDrop drops stay silent after a pick and Clear in either order', async t => {
  const { window, input, pick, deferredDrop } = dropSession(
    '<label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label>', t,
  );
  const { statusText, consoleEl } = withStatusAndLog(window);
  const binding = bindFileInputDrop(input, assert.fail);
  t.after(() => binding.destroy());

  const first = deferredDrop('old-field-a.dcm');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  pick('new-field-a.dcm');
  statusText.textContent = 'new-field-a.dcm loaded';
  await first();
  assert.equal(statusText.textContent, 'new-field-a.dcm loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-field-a\.dcm/);

  const second = deferredDrop('old-field-b.dcm');
  pick('new-field-b.dcm');
  statusText.textContent = 'new-field-b.dcm loaded';
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  await second();
  assert.equal(statusText.textContent, 'new-field-b.dcm loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-field-b\.dcm/);
});

test('non-file drags onto a disabled bindFileDrop target do not report a file error', async t => {
  const { window } = dropSession('', t);
  const { statusText, consoleEl } = withStatusAndLog(window);
  const field = createFileField({ id: 'disabledField', kind: 'image', disabled: true }, window.document);
  window.document.body.append(field);

  const event = new window.Event('drop', { bubbles: true, cancelable: true });
  event.dataTransfer = {
    types: ['text/plain'],
    items: [{ kind: 'string', type: 'text/plain' }],
    files: [],
  };
  field.querySelector('label').dispatchEvent(event);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(statusText.textContent, 'Ready');
  assert.equal(statusText.classList.contains('error'), false);
  assert.equal(consoleEl.getText(), '');
});

test('bindFileDrop without an explicit isDisabled predicate respects a disabled native file input', async t => {
  const { window } = dropSession('<label class="nd-file" id="maskDrop"><input id="maskInput" type="file" data-neurodesk-input="mask" disabled /></label>', t);
  const { statusText, progress, consoleEl } = withStatusAndLog(window);
  progress.begin('Correcting…');
  let called = 0;
  const binding = bindFileDrop(window.document.getElementById('maskDrop'), () => { called += 1; }, window.document);
  t.after(() => binding.destroy());

  const event = new window.Event('drop', { bubbles: true, cancelable: true });
  event.dataTransfer = {
    types: ['Files'],
    items: [{ kind: 'file', getAsFile: () => new window.File([], 'mask.nii.gz') }],
    files: [new window.File([], 'mask.nii.gz')],
  };
  window.document.getElementById('maskDrop').dispatchEvent(event);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(called, 0);
  assert.equal(statusText.textContent, 'mask.nii.gz was not loaded: another task is in progress');
  assert.match(consoleEl.getText(), /mask\.nii\.gz was not loaded: another task is in progress/);
  progress.end('Done');
});

test('a page with only a directory input does not falsely report inputs unavailable on page drop', async t => {
  const { window, dispatchDrop } = dropSession('<input type="file" data-neurodesk-input="dataset" webkitdirectory>', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  dispatchDrop([{ getAsFile: () => new window.File([], 'scan.nii') }]);
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(statusText.textContent, 'Ready');
  assert.equal(consoleEl.getText(), '');
});

test('temporarily disabling and re-enabling an input mid-traversal still rejects stale page and field drops', async t => {
  const { window, input, deferredDrop } = dropSession('<fieldset><input type="file" data-neurodesk-input="image"></fieldset>', t);
  const { statusText, consoleEl } = withStatusAndLog(window);
  const finishPage = deferredDrop('late-page.nii');
  input.parentElement.disabled = true;
  input.parentElement.disabled = false;
  await finishPage();
  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'late-page.nii was not loaded: inputs are currently unavailable');
  assert.match(consoleEl.getText(), /late-page\.nii was not loaded/);

  const fieldSession = dropSession('<label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label>', t);
  const fieldUi = withStatusAndLog(fieldSession.window);
  const fieldBinding = bindFileInputDrop(fieldSession.input, assert.fail);
  t.after(() => fieldBinding.destroy());
  const finishField = fieldSession.deferredDrop('late-field.dcm');
  fieldSession.input.disabled = true;
  fieldSession.input.disabled = false;
  await finishField();
  assert.deepEqual([...fieldSession.input.files], []);
  assert.equal(fieldUi.statusText.textContent, 'late-field.dcm was not loaded: this input is currently unavailable');
  assert.match(fieldUi.consoleEl.getText(), /late-field\.dcm was not loaded/);
});

test('untargeted openFiles clears pendingDrop so a later Clear does not emit a stale notice', async t => {
  const { window, input, deferredDrop, binding } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const { statusText, consoleEl } = withStatusAndLog(window);

  const finishOld = deferredDrop('old-folder.nii');
  binding.openFiles([new window.File([], 'mounted.nii')]);
  statusText.textContent = 'mounted.nii loaded';
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  await finishOld();

  assert.equal(statusText.textContent, 'mounted.nii loaded');
  assert.doesNotMatch(consoleEl.getText(), /old-folder\.nii/);
});

test('nd-file-field rejects drops when disabled by an ancestor fieldset or inert container', async t => {
  const { window } = dropSession('<fieldset disabled></fieldset><div inert></div>', t);
  const { statusText, consoleEl } = withStatusAndLog(window);
  const field = createFileField({ id: 'fieldsetSlide', kind: 'image' }, window.document);
  window.document.querySelector('fieldset').append(field);
  let called = 0;
  field.onFiles(() => { called += 1; });

  const makeDrop = name => {
    const event = new window.Event('drop', { bubbles: true, cancelable: true });
    event.dataTransfer = {
      types: ['Files'],
      items: [{ kind: 'file', getAsFile: () => new window.File([], name) }],
      files: [new window.File([], name)],
    };
    return event;
  };

  field.querySelector('label').dispatchEvent(makeDrop('oops.png'));
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(called, 0);
  assert.equal(statusText.textContent, 'oops.png was not loaded: this input is currently unavailable');
  assert.match(consoleEl.getText(), /oops\.png was not loaded: this input is currently unavailable/);

  const inertField = createFileField({ id: 'inertSlide', kind: 'image' }, window.document);
  window.document.querySelector('div[inert]').append(inertField);
  inertField.onFiles(() => { called += 1; });
  inertField.querySelector('label').dispatchEvent(makeDrop('inert.png'));
  await new Promise(resolve => setTimeout(resolve));

  assert.equal(called, 0);
  assert.equal(statusText.textContent, 'inert.png was not loaded: this input is currently unavailable');
  assert.match(consoleEl.getText(), /inert\.png was not loaded: this input is currently unavailable/);
});

test('synchronous removal/reinsertion or transient body inert rejects stale drops, while reassigning dialog open keeps valid drops', async t => {
  const { window, input, deferredDrop } = dropSession('<dialog open><input type="file" data-neurodesk-input="image"></dialog>', t);
  const { statusText } = withStatusAndLog(window);
  const dialog = window.document.querySelector('dialog');

  // Reassigning open on an already-open dialog does not cancel a valid drop.
  const finishValid = deferredDrop('valid.nii');
  dialog.setAttribute('open', '');
  await finishValid();
  assert.deepEqual([...input.files].map(f => f.name), ['valid.nii']);

  // Closing and reopening a dialog mid-traversal rejects the stale drop.
  input.files = [];
  const finishClosed = deferredDrop('closed-dialog.nii');
  dialog.removeAttribute('open');
  dialog.setAttribute('open', '');
  await finishClosed();
  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'closed-dialog.nii was not loaded: inputs are currently unavailable');

  // Transient body inert mid-traversal rejects the stale drop.
  statusText.textContent = 'Ready';
  const finishInert = deferredDrop('body-inert.nii');
  window.document.body.setAttribute('inert', '');
  window.document.body.removeAttribute('inert');
  await finishInert();
  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'body-inert.nii was not loaded: inputs are currently unavailable');

  // Synchronous removal and reinsertion mid-traversal rejects the stale drop.
  statusText.textContent = 'Ready';
  const finishRemoved = deferredDrop('removed.nii');
  input.remove();
  dialog.append(input);
  await finishRemoved();
  assert.deepEqual([...input.files], []);
  assert.equal(statusText.textContent, 'removed.nii was not loaded: inputs are currently unavailable');
});

test('overlapping bindFileInputDrop drops disconnect the earlier MutationObserver immediately', async t => {
  const { window, input, deferredDrop } = dropSession(
    '<label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label>', t,
  );
  let activeObservers = 0;
  const OrigObserver = window.MutationObserver;
  window.MutationObserver = class extends OrigObserver {
    #active = false;
    observe(...args) {
      if (!this.#active) {
        this.#active = true;
        activeObservers += 1;
      }
      return super.observe(...args);
    }
    disconnect() {
      if (this.#active) {
        this.#active = false;
        activeObservers -= 1;
      }
      return super.disconnect();
    }
  };
  const binding = bindFileInputDrop(input, assert.fail);
  const finishFirst = deferredDrop('first.dcm');
  assert.equal(activeObservers, 1);
  const finishSecond = deferredDrop('second.dcm');
  assert.equal(activeObservers, 1, 'earlier observer disconnected when superseded');
  binding.destroy();
  assert.equal(activeObservers, 0, 'all observers disconnected on destroy');
  await finishFirst();
  await finishSecond();
});

test('unrelated attribute mutations do not cancel pending drops, and closing a dialog cancels field drops', async t => {
  const { window, input, deferredDrop } = dropSession(
    '<input type="file" data-neurodesk-input="image"><fieldset id="other"></fieldset><div id="sibling"></div><dialog id="unrelated"></dialog>', t,
  );
  const { statusText } = withStatusAndLog(window);

  const finishPage = deferredDrop('still-valid.nii');
  window.document.getElementById('other').disabled = true;
  window.document.getElementById('sibling').setAttribute('inert', '');
  window.document.getElementById('unrelated').setAttribute('open', '');
  await finishPage();
  assert.deepEqual([...input.files].map(f => f.name), ['still-valid.nii']);
  assert.equal(statusText.textContent, 'Ready');

  const fieldSession = dropSession(
    '<dialog open><label class="nd-file" data-test-drop><input type="file" data-neurodesk-input="image" /></label></dialog>', t,
  );
  const fieldUi = withStatusAndLog(fieldSession.window);
  const fieldBinding = bindFileInputDrop(fieldSession.input, assert.fail);
  t.after(() => fieldBinding.destroy());
  const finishField = fieldSession.deferredDrop('closed-field.dcm');
  fieldSession.window.document.querySelector('dialog').removeAttribute('open');
  await finishField();
  assert.deepEqual([...fieldSession.input.files], []);
  assert.equal(fieldUi.statusText.textContent, 'closed-field.dcm was not loaded: this input is currently unavailable');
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

test('exposes pending page-drop state on documentElement and via nd-page-drop-pending until delivery settles', async t => {
  const { window, input, deferredDrop } = dropSession('<input type="file" data-neurodesk-input="image">', t);
  const events = [];
  let pendingDuringChange = null;
  window.document.addEventListener('nd-page-drop-pending', e => events.push(e.detail.pending));
  input.addEventListener('change', () => {
    pendingDuringChange = window.document.documentElement.hasAttribute('data-nd-page-drop-pending');
  });

  assert.equal(window.document.documentElement.hasAttribute('data-nd-page-drop-pending'), false);
  const release = deferredDrop('delayed.nii');
  assert.equal(window.document.documentElement.hasAttribute('data-nd-page-drop-pending'), true);
  assert.deepEqual(events, [true]);

  await release();
  assert.equal(pendingDuringChange, true);
  assert.equal(window.document.documentElement.hasAttribute('data-nd-page-drop-pending'), false);
  assert.deepEqual(events, [true, false]);
});
