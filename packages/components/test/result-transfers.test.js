import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createResultTransfers, createTrackingFrames } from '../src/ui/resultTransfers.js';

const source = { app: 'cellpose', title: 'Cellpose' };

test('tracking requires distinct 2D frames of the same size, in explicit collection order', t => {
  const { window } = new JSDOM('<div id="results"></div>');
  t.after(() => window.close());
  const { document } = window;
  const messages = [];
  const frames = createTrackingFrames(document.querySelector('#results'), source, message => messages.push(message));
  const [add, clear] = document.querySelectorAll('button');
  const open = () => document.querySelector('[data-transfer-target="cell-tracker"]');
  const show = (name, width = 64, depth = 1) => frames.show(new window.File([], name), width, 64, depth);
  show('stack.tif', 64, 3);
  assert.equal(add.hidden, true);
  show('late-name.tif');
  add.click();
  assert.equal(add.disabled, true);
  frames.show();
  assert.equal(open(), null);
  show('late-name.tif');
  add.click();
  assert.match(messages.at(-1), /already/);
  show('small.tif', 32);
  add.click();
  assert.match(messages.at(-1), /dimensions/);
  assert.equal(open(), null);
  show('early-name.tif');
  add.click();
  assert.match(messages.at(-1), /early-name.tif as frame 2/);
  assert.equal(open().disabled, false);
  frames.setBusy(true);
  assert.equal(open().disabled, true);
  frames.setBusy(false);
  clear.click();
  assert.equal(open(), null);
  assert.equal(clear.hidden, true);
});

test('replacing a result aborts a pending transfer before it can navigate', async t => {
  const { window } = new JSDOM('<div id="results"></div>', { url: 'https://example.org/cellpose/' });
  t.after(() => window.close());
  let request;
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    request = signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const errors = [];
  const transfers = createResultTransfers(window.document.querySelector('#results'), source, message => errors.push(message));
  transfers.render([{ target: 'cell-tracker', title: 'Cell Tracker', files: [] }]);
  const control = window.document.querySelector('button');
  const pending = control.onclick();
  assert.equal(control.disabled, true);
  transfers.render();
  await pending;
  assert.equal(request.aborted, true);
  assert.equal(control.isConnected, false);
  assert.deepEqual(errors, []);
});
