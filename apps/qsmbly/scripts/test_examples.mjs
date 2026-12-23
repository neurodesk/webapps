import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../js/qsm-app-romeo.js', import.meta.url), 'utf8');
const setStatusBody = source.split('  setStatus(text, { error = false } = {}) {')[1].split('\n  setProgress(')[0];
const makeSetStatus = new Function('document', `return function(text, { error = false } = {}) {${setStatusBody}`);
const body = source.split('  async setupExamples() {')[1].split('\n  setupEventListeners() {')[0];
const setup = new Function('createExampleSelector', 'fetch', 'document', `return async function() {${body}`);
const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));

async function loadAdapter() {
  let options;
  const loaded = [];
  const logs = [];
  const statusClasses = new Set();
  const statusText = {
    textContent: 'Drag and drop files',
    classList: {
      toggle(name, force) {
        if (force) statusClasses.add(name);
        else statusClasses.delete(name);
      },
    },
  };
  const selector = {};
  const scope = {};
  const input = { closest: () => ({ prepend(element) { assert.equal(element, selector); } }), classList: { remove() {} } };
  const document = {
    baseURI: 'https://example.org/qsmbly/',
    getElementById: (id) => (id === 'statusText' ? statusText : input),
    querySelector: selector => { assert.equal(selector, '.app-container'); return scope; },
  };
  const app = {
    updateOutput(message) { logs.push(message); },
    setStatus: makeSetStatus(document),
    fileIOController: { clearAllFiles() {} },
    async _handleUnifiedFiles(files) { loaded.push(...files); },
  };
  await setup(value => { options = value; assert.equal(value.scope, scope); return selector; },
    async () => ({ ok: true, json: async () => examples }), document).call(app);
  return { app, options, loaded, logs, statusText, statusClasses };
}

test('selecting the example imports its complete scientific inputs without running processing', async () => {
  const { options, loaded } = await loadAdapter();
  const files = examples[0].files.map(file => new File(['example'], file.name));
  await options.onLoad(examples[0], { fetchFiles: async () => files, assertCurrent() {} });
  assert.equal(loaded.length, examples[0].files.length);
  assert.deepEqual(loaded.map(file => file.name), examples[0].files.map(file => file.name));
});

test('cancelled download never replaces the current inputs', async () => {
  const { options, loaded } = await loadAdapter();
  await assert.rejects(options.onLoad(examples[0], {
    fetchFiles: async () => [],
    assertCurrent() { throw new DOMException('Cancelled', 'AbortError'); },
  }), { name: 'AbortError' });
  assert.deepEqual(loaded, []);
});

test('failed download leaves inputs untouched and can be retried', async () => {
  const { options, loaded } = await loadAdapter();
  await assert.rejects(options.onLoad(examples[0], {
    fetchFiles: async () => { throw new Error('Download failed'); }, assertCurrent() {},
  }), /Download failed/);
  assert.deepEqual(loaded, []);
  const files = examples[0].files.map(file => new File(['example'], file.name));
  await options.onLoad(examples[0], { fetchFiles: async () => files, assertCurrent() {} });
  assert.equal(loaded.length, examples[0].files.length);
});

test('example status updates both the footer status text and the technical log', async () => {
  const { options, logs, statusText, statusClasses } = await loadAdapter();
  options.onStatus('Loading Real brain QSM…', false);
  assert.equal(statusText.textContent, 'Loading Real brain QSM…');
  assert.equal(statusClasses.has('error'), false);
  options.onStatus('Download failed. Load the example again to retry.', true);
  assert.equal(statusText.textContent, 'Download failed. Load the example again to retry.');
  assert.equal(statusClasses.has('error'), true);
  options.onStatus('Real brain QSM loaded.', false);
  assert.equal(statusText.textContent, 'Real brain QSM loaded.');
  assert.equal(statusClasses.has('error'), false);
  assert.equal(logs.length, 3);
});

test('runT2starR2star surfaces <3 echoes visibly in the status bar as an error', async () => {
  const methodBody = source.split('  async runT2starR2star() {')[1].split('\n  // BET Settings Modal')[0];
  const runT2starR2star = new Function(`return async function() {${methodBody}`)();
  const logs = [];
  const statuses = [];
  let started = false;
  const app = {
    maskAlignmentActive: false,
    fileIOController: {
      hasMask: () => false,
      getInputMode: () => 'raw',
      buckets: { magnitude: [{ name: 'echo1.nii' }] },
    },
    maskController: { currentMaskData: null },
    updateOutput(msg) { logs.push(msg); },
    setStatus(msg, opts) { statuses.push({ msg, opts }); },
    async _startRawRun() { started = true; },
  };
  await runT2starR2star.call(app);
  assert.equal(started, false);
  assert.deepEqual(logs, ['T2*/R2* mapping requires 3+ echo magnitudes (found 1)']);
  assert.deepEqual(statuses, [{
    msg: 'T2*/R2* mapping requires 3+ echo magnitudes (found 1)',
    opts: { error: true },
  }]);
});
