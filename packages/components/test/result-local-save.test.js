import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createResultList } from '../src/elements/result-list.js';

async function saveAndWait(button) {
  const { MutationObserver } = button.ownerDocument.defaultView;
  const done = new Promise(resolve => {
    const observer = new MutationObserver(() => {
      if (button.disabled) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(button, { attributes: true, attributeFilter: ['disabled'] });
  });
  button.click();
  assert.ok(button.disabled);
  await done;
}

function createStubDir(name) {
  const written = new Map();
  return {
    kind: 'directory',
    name,
    written,
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async *values() {
      for (const key of written.keys()) yield { kind: 'file', name: key };
    },
    async *keys() {
      for (const key of written.keys()) yield key;
    },
    async getFileHandle(fileName) {
      return {
        kind: 'file',
        name: fileName,
        async createWritable() {
          let buf = '';
          return {
            async write(chunk) {
              if (chunk instanceof Uint8Array) buf += new TextDecoder().decode(chunk);
              else if (typeof chunk?.text === 'function') buf += await chunk.text();
              else buf += String(chunk);
            },
            async close() { written.set(fileName, buf); },
            async abort() {},
          };
        },
      };
    },
    async getDirectoryHandle(dirName) {
      const sub = createStubDir(dirName);
      written.set(`${dirName}/`, sub.written);
      return sub;
    },
    async removeEntry(entryName) {
      written.delete(entryName);
    },
  };
}

test('resultLocalSave saves protected downloadable file bytes rather than unprotected handoffFile, and defers lazy getters until click', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="results"></div><footer id="status"><span class="nd-status-text"></span><progress></progress></footer></body></html>');
  const { window } = dom;
  const stubDir = createStubDir('exports');
  const pickerCalls = [];
  window.showDirectoryPicker = async (opts) => {
    pickerCalls.push(opts);
    return stubDir;
  };

  let getterCalls = 0;
  let handoffGetterCalls = 0;
  const protectedCsv = "formula\n'=SUM(A1:A2)\n";
  const unprotectedCsv = 'formula\n=SUM(A1:A2)\n';

  const resultObj = {
    description: 'Summary table',
    get file() {
      getterCalls += 1;
      return new File([protectedCsv], 'summary.csv', { type: 'text/csv' });
    },
    get handoffFile() {
      handoffGetterCalls += 1;
      return new File([unprotectedCsv], 'summary.csv', { type: 'text/csv' });
    },
  };

  const list = createResultList({ element: 'results' }, window.document);
  list.render({ summary: resultObj });
  await list.actionsReady;

  // Lazy getters must NOT have been evaluated during render.
  assert.equal(getterCalls, 0);
  assert.equal(handoffGetterCalls, 0);

  const disclosure = list.querySelector('.nd-result-local-save');
  assert.ok(disclosure, 'Save to local folder disclosure renders when showDirectoryPicker exists');
  assert.equal(disclosure.open, false, 'starts collapsed');

  await saveAndWait(disclosure.querySelector('button'));

  assert.deepEqual(pickerCalls, [{ mode: 'readwrite' }]);
  assert.equal(getterCalls, 1, 'downloadable file getter evaluated once on Save');
  assert.equal(handoffGetterCalls, 0, 'handoffFile getter never touched by local save');
  assert.equal(stubDir.written.get('summary.csv'), protectedCsv, 'saved bytes preserve CSV formula protection');
  window.close();
});

test('resultLocalSave stays available when handoffFile is explicitly null, and stays hidden when disabled by app policy or opt-out', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="r1"></div><div id="r2"></div></body></html>');
  const { window } = dom;
  window.showDirectoryPicker = async () => createStubDir('out');

  const list1 = createResultList({ element: 'r1' }, window.document);
  list1.render({
    a: { description: 'Private report', file: new File(['ok'], 'report.txt'), handoffFile: null },
  });
  await list1.actionsReady;
  assert.ok(list1.querySelector('.nd-result-local-save'), 'handoffFile: null does not disable local save');

  const list2 = createResultList({ element: 'r2' }, window.document);
  list2.localSave = false;
  list2.render({
    a: { description: 'Series row', file: new File(['ok'], 'series.nii.gz') },
  });
  await list2.actionsReady;
  assert.equal(list2.querySelector('.nd-result-local-save'), null, 'localSave = false opts out cleanly');

  window.document.documentElement.setAttribute('data-neurodesk-local-mounts', 'disabled');
  list1.render({
    a: { description: 'De-identified scan', file: new File(['ok'], 'scan.nii.gz') },
  });
  await list1.actionsReady;
  assert.equal(list1.querySelector('.nd-result-local-save'), null, 'disabled mount policy hides local save');
  window.close();
});

test('resultLocalSave evaluates lazy All results one at a time when filename metadata is present', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="results"></div><footer id="status"><span class="nd-status-text"></span><progress></progress></footer></body></html>');
  const { window } = dom;
  const events = [];
  const stubDir = createStubDir('exports');
  const origGetDir = stubDir.getDirectoryHandle.bind(stubDir);
  stubDir.getDirectoryHandle = async (name) => {
    const sub = await origGetDir(name);
    const origGetFile = sub.getFileHandle.bind(sub);
    sub.getFileHandle = async (fileName) => {
      const fh = await origGetFile(fileName);
      const origCreate = fh.createWritable.bind(fh);
      fh.createWritable = async () => {
        const w = await origCreate();
        const origClose = w.close.bind(w);
        w.close = async () => {
          events.push(`close:${fileName}`);
          return origClose();
        };
        return w;
      };
      return fh;
    };
    return sub;
  };
  window.showDirectoryPicker = async () => stubDir;

  const list = createResultList({ element: 'results' }, window.document);
  list.render({
    first: {
      description: 'First',
      filename: 'first.nii.gz',
      get file() {
        events.push('eval:first.nii.gz');
        return new File(['1'], 'first.nii.gz');
      },
    },
    second: {
      description: 'Second',
      filename: 'second.nii.gz',
      get file() {
        events.push('eval:second.nii.gz');
        return new File(['2'], 'second.nii.gz');
      },
    },
  });
  await list.actionsReady;

  const disclosure = list.querySelector('.nd-result-local-save');
  await saveAndWait(disclosure.querySelector('button'));

  assert.deepEqual(events, [
    'eval:first.nii.gz',
    'close:first.nii.gz',
    'eval:second.nii.gz',
    'close:second.nii.gz',
  ]);
  window.close();
});

test('resultLocalSave opens showDirectoryPicker immediately when Choose folder… is selected and reuses the chosen handle on Save', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="results"></div><footer id="status"><span class="nd-status-text"></span><progress></progress></footer></body></html>');
  const { window } = dom;
  const firstDir = createStubDir('tractseg_out');
  const secondDir = createStubDir('tractseg_out_v2');
  const pickerCalls = [];
  const queue = [
    async (opts) => { pickerCalls.push(opts); return firstDir; },
    async (opts) => { pickerCalls.push(opts); throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); },
    async (opts) => { pickerCalls.push(opts); return secondDir; },
    async (opts) => { pickerCalls.push(opts); throw new Error('Permission denied'); },
  ];
  window.showDirectoryPicker = async (opts) => {
    const next = queue.shift();
    assert.ok(next, 'unexpected extra showDirectoryPicker call');
    return await next(opts);
  };

  const list = createResultList({ element: 'results' }, window.document);
  list.render({
    atlas: { description: 'Bundle atlas', file: new File(['atlas-bytes'], 'atlas.nii.gz') },
  });
  await list.actionsReady;

  const disclosure = list.querySelector('.nd-result-local-save');
  const folderSelect = disclosure.querySelector('select[id$="-folder"]');
  const saveButton = disclosure.querySelector('button');

  // Starts on placeholder so "Choose folder…" is selectable and fires change.
  assert.notEqual(folderSelect.value, '__pick_new__');
  assert.ok([...folderSelect.options].some((opt) => opt.value === '__pick_new__' && opt.textContent === 'Choose folder…'));

  const pickOption = async () => {
    const done = new Promise((resolve) => {
      const obs = new window.MutationObserver(() => {
        if (folderSelect.disabled) return;
        obs.disconnect();
        resolve();
      });
      obs.observe(folderSelect, { attributes: true, attributeFilter: ['disabled'] });
    });
    folderSelect.value = '__pick_new__';
    folderSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.ok(folderSelect.disabled, 'controls disable while OS folder picker is open');
    await done;
  };

  // 1. Selecting "Choose folder…" opens the picker immediately and selects the chosen folder.
  await pickOption();
  assert.equal(pickerCalls.length, 1);
  assert.deepEqual(pickerCalls[0], { mode: 'readwrite' });
  assert.equal(folderSelect.selectedOptions[0]?.textContent, 'tractseg_out');

  // 2. Cancelling a subsequent pick reverts cleanly back to the previously chosen folder with no error.
  await pickOption();
  assert.equal(pickerCalls.length, 2);
  assert.equal(folderSelect.selectedOptions[0]?.textContent, 'tractseg_out');
  assert.equal(disclosure.querySelector('.nd-field-error'), null);

  // 3. Picking a different folder replaces the selection.
  await pickOption();
  assert.equal(pickerCalls.length, 3);
  assert.equal(folderSelect.selectedOptions[0]?.textContent, 'tractseg_out_v2');

  // 4. A non-abort error reverts selection and reports a field error.
  await pickOption();
  assert.equal(pickerCalls.length, 4);
  assert.equal(folderSelect.selectedOptions[0]?.textContent, 'tractseg_out_v2');
  assert.match(disclosure.querySelector('.nd-field-error')?.textContent || '', /Permission denied/);

  // 5. Clicking Save writes to the chosen folder without reopening showDirectoryPicker.
  await saveAndWait(saveButton);
  assert.equal(pickerCalls.length, 4, 'Save reuses already-picked directory handle without re-prompting');
  assert.equal(secondDir.written.get('atlas.nii.gz'), 'atlas-bytes');
  assert.equal(firstDir.written.size, 0);
  window.close();
});
