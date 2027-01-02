import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { FileIOController } from '../src/file-io/index.js';

test('a crafted file name is shown as text and its remove button clears the input', async (t) => {
  const { window } = new JSDOM('<div id="inputDropZone"></div><div id="fileList"></div><input id="fileInput" type="file">');
  const previous = globalThis.document;
  globalThis.document = window.document;
  t.after(() => { globalThis.document = previous; });
  const controller = new FileIOController({ mode: 'simple', dicomController: {} });
  const name = '<img src=x onerror=alert(1)>.nii';

  await controller.handleFiles([{ name }]);

  const list = window.document.getElementById('fileList');
  assert.equal(list.querySelector('img'), null);
  assert.equal(list.querySelector('.file-item span').textContent, name);
  assert.equal(controller.hasValidData(), true);

  list.querySelector('.file-remove').click();
  assert.equal(controller.hasValidData(), false);
  assert.equal(list.childElementCount, 0);
});
