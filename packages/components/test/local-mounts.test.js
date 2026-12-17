import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  FileListTree,
  LocalMountsManager,
  MemoryMountHandleStore,
  createLocalFoldersDialog,
  localMountsPolicy,
  parseBrowseSubpath,
  parseRelativeSubpath,
  sanitizeOutputFilename,
  saveFilesToDirectory,
  splitFilename,
  uniqueFilename,
  validatePathSegment,
} from '../src/local-mounts/index.js';
import { bindPageDrop, openFilesInPage } from '../src/ui/pageDrop.js';

// In-memory FileSystemDirectoryHandle / FileSystemFileHandle double for unit testing
// permission flows, lazy directory traversal, write collisions, and abort cleanup.
function createMemoryFileHandle(name, initialBytes = new Uint8Array(0)) {
  let bytes = initialBytes instanceof Uint8Array ? initialBytes : new TextEncoder().encode(String(initialBytes));
  return {
    kind: 'file',
    name,
    async isSameEntry(other) {
      return other === this;
    },
    async getFile() {
      return new File([bytes], name, { type: 'application/octet-stream', lastModified: 1700000000000 });
    },
    async createWritable() {
      let staged = new Uint8Array(0);
      let aborted = false;
      return {
        async write(data) {
          if (aborted) throw new Error('Writable aborted');
          const chunk = data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : typeof data?.arrayBuffer === 'function'
                ? new Uint8Array(await data.arrayBuffer())
                : new TextEncoder().encode(String(data));
          const merged = new Uint8Array(staged.length + chunk.length);
          merged.set(staged, 0);
          merged.set(chunk, staged.length);
          staged = merged;
        },
        async close() {
          if (!aborted) bytes = staged;
        },
        async abort() {
          aborted = true;
        },
      };
    },
    readBytes() {
      return bytes;
    },
  };
}

function createMemoryDirHandle(name, initialEntries = {}, options = {}) {
  const entries = new Map();
  let readPerm = options.readPerm ?? 'granted';
  let writePerm = options.writePerm ?? 'prompt';
  let removed = false;
  let requestCalls = [];

  for (const [key, value] of Object.entries(initialEntries)) {
    if (value && typeof value === 'object' && value.kind) {
      entries.set(key, value);
    } else if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
      entries.set(key, createMemoryDirHandle(key, value, options));
    } else {
      entries.set(key, createMemoryFileHandle(key, value));
    }
  }

  const assertReadable = () => {
    if (removed) throw new DOMException('Not found', 'NotFoundError');
    if (readPerm !== 'granted') throw new DOMException('Permission denied', 'NotAllowedError');
  };

  const handle = {
    kind: 'directory',
    name,
    setPermissions({ read, write }) {
      if (read !== undefined) readPerm = read;
      if (write !== undefined) writePerm = write;
    },
    setRemoved(value) {
      removed = value;
    },
    get requestCalls() {
      return requestCalls;
    },
    async isSameEntry(other) {
      return other === handle;
    },
    async queryPermission({ mode = 'read' } = {}) {
      return mode === 'readwrite' ? writePerm : readPerm;
    },
    async requestPermission({ mode = 'read' } = {}) {
      requestCalls.push(mode);
      if (options.denyRequest?.includes(mode)) return 'denied';
      if (mode === 'readwrite') {
        readPerm = 'granted';
        writePerm = 'granted';
      } else {
        readPerm = 'granted';
      }
      return 'granted';
    },
    async *values() {
      assertReadable();
      for (const entry of entries.values()) yield entry;
    },
    async *keys() {
      assertReadable();
      for (const key of entries.keys()) yield key;
    },
    async getDirectoryHandle(childName, { create = false } = {}) {
      assertReadable();
      const existing = entries.get(childName);
      if (existing) {
        if (existing.kind !== 'directory') throw new DOMException('Type mismatch', 'TypeMismatchError');
        return existing;
      }
      if (!create) throw new DOMException('Not found', 'NotFoundError');
      if (writePerm !== 'granted') throw new DOMException('Write denied', 'NotAllowedError');
      const created = createMemoryDirHandle(childName, {}, { readPerm: 'granted', writePerm: 'granted' });
      entries.set(childName, created);
      return created;
    },
    async getFileHandle(childName, { create = false } = {}) {
      assertReadable();
      const existing = entries.get(childName);
      if (existing) {
        if (existing.kind !== 'file') throw new DOMException('Type mismatch', 'TypeMismatchError');
        return existing;
      }
      if (!create) throw new DOMException('Not found', 'NotFoundError');
      if (writePerm !== 'granted') throw new DOMException('Write denied', 'NotAllowedError');
      const created = createMemoryFileHandle(childName);
      entries.set(childName, created);
      return created;
    },
    async removeEntry(childName, { recursive = false } = {}) {
      assertReadable();
      if (writePerm !== 'granted') throw new DOMException('Write denied', 'NotAllowedError');
      const existing = entries.get(childName);
      if (!existing) throw new DOMException('Not found', 'NotFoundError');
      if (existing.kind === 'directory' && !recursive) {
        for await (const _ of existing.values()) {
          throw new DOMException('Not empty', 'InvalidModificationError');
        }
      }
      entries.delete(childName);
    },
    entriesMap: entries,
  };
  return handle;
}

test('path validation rejects traversal, separators, drive prefixes, and reserved Windows names', () => {
  assert.deepEqual(parseRelativeSubpath(''), []);
  assert.deepEqual(parseRelativeSubpath('derivatives/neurodesk/sub-01/'), ['derivatives', 'neurodesk', 'sub-01']);
  for (const bad of ['../secret', 'a/../b', '/abs', 'a\\b', 'C:foo', 'a//b', 'foo\0bar', 'CON', 'aux.txt', 'bad:name', 'trailing.']) {
    assert.throws(() => parseRelativeSubpath(bad), bad);
  }
  assert.throws(() => validatePathSegment('..'), /cannot be/);
  assert.equal(sanitizeOutputFilename('path/to/brain_mask.nii.gz'), 'brain_mask.nii.gz');
  assert.deepEqual(splitFilename('sub-01_T1w.nii.gz'), ['sub-01_T1w', '.nii.gz']);
  assert.equal(uniqueFilename('sub-01_T1w.nii.gz', new Set(['sub-01_t1w.nii.gz'])), 'sub-01_T1w_1.nii.gz');
});

test('FileListTree strips shared root prefix, lists lazily, detects git-annex, and scopes subtree relative paths', () => {
  const makeFile = (rel, body = 'x') => {
    const f = new File([body], rel.split('/').at(-1));
    Object.defineProperty(f, 'webkitRelativePath', { value: rel });
    return f;
  };
  const tree = new FileListTree([
    makeFile('secret_patient_root/sub-01/anat/T1w.nii.gz', 'scan'),
    makeFile('secret_patient_root/sub-01/anat/T1w.json', '{}'),
    makeFile('secret_patient_root/.git/annex/objects/abc', 'ptr'),
  ]);
  assert.equal(tree.rootName, 'secret_patient_root');
  assert.equal(tree.hasPath('.git/annex'), true);
  assert.deepEqual(tree.listDir('sub-01/anat').map((e) => e.name), ['T1w.json', 'T1w.nii.gz']);
  const collected = tree.collectFiles('sub-01/anat');
  assert.deepEqual(collected.map((f) => f.webkitRelativePath), ['anat/T1w.json', 'anat/T1w.nii.gz']);
  assert.equal(collected.some((f) => f.webkitRelativePath.includes('secret_patient_root')), false);
});

test('LocalMountsManager defaults to session-only RO, supports opt-in remember, query-only restore, unmount persistence, reconnect, and forget', async () => {
  const store = new MemoryMountHandleStore();
  const dirA = createMemoryDirHandle('studyA', {
    'sub-01': { 'T1w.nii.gz': 'nifti-bytes' },
    '.git': { annex: {} },
  });
  let pickResult = { kind: 'fsa', name: 'studyA', handle: dirA };
  const picker = { capability: 'fsa', async pick() { return pickResult; } };

  const mgr = new LocalMountsManager({ picker, store });
  // Session-only by default: nothing written to store.
  const sessionMount = await mgr.mount({ remember: false });
  assert.equal(sessionMount.alias, 'studyA');
  assert.equal(sessionMount.hasGitAnnex, true);
  assert.equal((await store.list()).length, 0);

  // Explicit remember persists handle.
  await mgr.rememberActive('studyA');
  const saved = await store.list();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].unmounted, false);

  // Lazy directory browse & readFile.
  const rootEntries = await mgr.listDirectory('studyA', '');
  assert.ok(rootEntries.some((e) => e.name === 'sub-01' && e.kind === 'directory'));
  const file = await mgr.readFile('studyA', 'sub-01/T1w.nii.gz');
  assert.equal(await file.text(), 'nifti-bytes');
  assert.equal(file.webkitRelativePath, 'T1w.nii.gz');

  // Unmount marks record unmounted so reload restore does NOT silently auto-remount.
  await mgr.unmount('studyA');
  assert.equal(mgr.entries()[0].state, 'unmounted');

  const reloaded = new LocalMountsManager({ picker, store });
  await reloaded.restore();
  assert.equal(dirA.requestCalls.length, 0, 'restore never prompts');
  assert.equal(reloaded.entries()[0].state, 'unmounted');

  // Reconnect requests read permission synchronously and re-attaches read-only.
  dirA.setPermissions({ read: 'prompt' });
  const reconnected = await reloaded.reconnect(saved[0].id);
  assert.equal(reconnected.alias, 'studyA');
  assert.deepEqual(dirA.requestCalls, ['read']);

  // Mid-session permission revocation flips active mount to needs-permission.
  dirA.setPermissions({ read: 'denied' });
  await assert.rejects(() => reloaded.listDirectory('studyA', ''), /Permission denied/);
  assert.equal(reloaded.entries()[0].state, 'needs-permission');

  // Forget removes record durably.
  await reloaded.forget(saved[0].id);
  assert.equal((await store.list()).length, 0);
  assert.equal(reloaded.entries().length, 0);
  mgr.dispose();
  reloaded.dispose();
});

test('saveFilesToDirectory enforces collision safety, input overwrite refusal, and cleans up only newly created files on abort', async () => {
  const existing = createMemoryFileHandle('existing.nii.gz', 'keep-me');
  const dir = createMemoryDirHandle('out', { 'existing.nii.gz': existing }, { readPerm: 'granted', writePerm: 'granted' });

  // Case-insensitive collision produces unique compound extension when overwrite is false.
  const first = await saveFilesToDirectory(dir, [
    { name: 'EXISTING.nii.gz', blob: new Blob(['new-bytes']) },
  ], { overwrite: false });
  assert.deepEqual(first.saved, ['EXISTING_1.nii.gz']);
  assert.equal(new TextDecoder().decode(existing.readBytes()), 'keep-me');

  // Refuses overwriting an existing file matching a loaded input name.
  const inputFile = createMemoryFileHandle('input_scan.nii.gz', 'original-input');
  dir.entriesMap.set('input_scan.nii.gz', inputFile);
  await assert.rejects(() => saveFilesToDirectory(dir, [
    { name: 'input_scan.nii.gz', blob: new Blob(['bad']) },
  ], { overwrite: true, refuseInputNames: new Set(['input_scan.nii.gz']) }), /Refused to overwrite loaded input/);

  // Allows saving a same-named result into an unrelated/empty folder or via safe non-overwrite rename.
  const unrelatedDir = createMemoryDirHandle('unrelated', {}, { readPerm: 'granted', writePerm: 'granted' });
  const unrelatedSave = await saveFilesToDirectory(unrelatedDir, [
    { name: 'input_scan.nii.gz', blob: new Blob(['safe']) },
  ], { overwrite: true, refuseInputNames: new Set(['input_scan.nii.gz']) });
  assert.deepEqual(unrelatedSave.saved, ['input_scan.nii.gz']);

  // Companion stem collision pairing keeps NIfTI + JSON sidecars aligned.
  const pairDir = createMemoryDirHandle('pairs', { 'scan.nii.gz': 'old-img' }, { readPerm: 'granted', writePerm: 'granted' });
  const pairSave = await saveFilesToDirectory(pairDir, [
    { name: 'scan.nii.gz', blob: new Blob(['new-img']) },
    { name: 'scan.json', blob: new Blob(['{"Series":2}']) },
  ], { overwrite: false });
  assert.deepEqual(pairSave.saved, ['scan_1.nii.gz', 'scan_1.json']);

  // Failure in createWritable() removes the newly created handle so no 0-byte orphan remains.
  const orphanDir = createMemoryDirHandle('orphan', {}, { readPerm: 'granted', writePerm: 'granted' });
  const origGetFileHandle = orphanDir.getFileHandle.bind(orphanDir);
  orphanDir.getFileHandle = async (childName, opts) => {
    const fh = await origGetFileHandle(childName, opts);
    fh.createWritable = async () => { throw new Error('quota exceeded'); };
    return fh;
  };
  await assert.rejects(() => saveFilesToDirectory(orphanDir, [
    { name: 'orphan.nii.gz', blob: new Blob(['x']) },
  ]), /quota exceeded/);
  assert.equal(orphanDir.entriesMap.has('orphan.nii.gz'), false, 'failed createWritable leaves no 0-byte orphan');

  // Mid-batch failure after an overwrite reports completed overwrites in error.partialWrite.
  const partialDir = createMemoryDirHandle('partial', { 'a.nii.gz': 'v1' }, { readPerm: 'granted', writePerm: 'granted' });
  let partialErr;
  try {
    await saveFilesToDirectory(partialDir, [
      { name: 'a.nii.gz', blob: new Blob(['v2']) },
      { name: 'b.nii.gz', resolve: async () => { throw new Error('write failed'); } },
    ], { overwrite: true });
  } catch (err) {
    partialErr = err;
  }
  assert.match(partialErr?.message || '', /write failed/);
  assert.deepEqual(partialErr?.partialWrite?.overwritten, ['a.nii.gz']);

  // Mid-batch failure cleans up only newly created files & dirs, preserving pre-existing files.
  await assert.rejects(() => saveFilesToDirectory(dir, [
    { name: 'part1.nii.gz', blob: new Blob(['1']) },
    { name: 'part2.nii.gz', resolve: async () => { throw new Error('disk full'); } },
  ], { subPath: 'new_sub' }), /disk full/);
  assert.equal(dir.entriesMap.has('new_sub'), false, 'newly created empty subdir cleaned up');
  assert.equal(dir.entriesMap.has('existing.nii.gz'), true, 'pre-existing file preserved');
});

test('LocalMountsManager prevents restore/forget races, preserves savedId on reconnect, allocates unique concurrent aliases, and enforces lease revalidation', async () => {
  const store = new MemoryMountHandleStore();
  let releaseQuery;
  const pausedQuery = new Promise((resolve) => { releaseQuery = resolve; });
  const dirA = createMemoryDirHandle('study', { 'scan.nii.gz': 'bytes' }, { readPerm: 'granted', writePerm: 'granted' });
  const origQuery = dirA.queryPermission.bind(dirA);
  let pauseNextQuery = false;
  dirA.queryPermission = async (opts) => {
    if (pauseNextQuery) {
      pauseNextQuery = false;
      await pausedQuery;
    }
    return origQuery(opts);
  };

  const picker = { capability: 'fsa', async pick() { return undefined; } };
  const mgr1 = new LocalMountsManager({ picker, store });
  const mounted = await mgr1.mountHandle(dirA, { remember: true });
  const savedId = mounted.savedId;
  mgr1.dispose();

  // Race 1: restore pauses on queryPermission while forget() deletes the record.
  pauseNextQuery = true;
  const mgr2 = new LocalMountsManager({ picker, store });
  const restoreTask = mgr2.restore();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await mgr2.forget(savedId);
  releaseQuery();
  await restoreTask;
  assert.equal(mgr2.entries().length, 0, 'forgotten mount must not be resurrected by in-flight restore');

  // Race 2: remembered folder -> unmount -> session mount -> reconnect preserves savedId & Forget.
  const first = await mgr2.mountHandle(dirA, { remember: true });
  await mgr2.unmount(first.alias);
  const sessionMounted = await mgr2.mountHandle(dirA, { remember: false });
  assert.equal(sessionMounted.savedId, undefined);
  const reconnected = await mgr2.reconnect(first.savedId);
  assert.equal(reconnected.savedId, first.savedId, 'reconnect attaches savedId to existing active mount');

  // Race 3: forgotten remembered folder is rejected by acquireExportLease under lock.
  await mgr2.unmount(reconnected.alias);
  const writeReq = await mgr2.requestWriteHandle(first.savedId);
  assert.equal(writeReq.savedId, first.savedId);
  await mgr2.forget(first.savedId);
  await assert.rejects(
    () => mgr2.acquireExportLease(writeReq.handle, { savedId: writeReq.savedId }),
    /forgotten before export started/,
  );

  // Race 4: forget() does not block while an export lease holds the origin export lock.
  const dirLease = createMemoryDirHandle('exportDir', {}, { readPerm: 'granted', writePerm: 'granted' });
  const leaseMount = await mgr2.mountHandle(dirLease, { remember: true });
  const lease = await mgr2.acquireExportLease(dirLease, { savedId: leaseMount.savedId });
  try {
    const forgetStatus = await Promise.race([
      mgr2.forget(leaseMount.savedId).then(() => 'done'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ]);
    assert.equal(forgetStatus, 'done', 'forget() completes without waiting for an active export lock');
  } finally {
    lease.release();
  }

  // Race 5: concurrent remembered mounts of two distinct same-named folders receive unique aliases.
  const same1 = createMemoryDirHandle('same', {}, { readPerm: 'granted' });
  const same2 = createMemoryDirHandle('same', {}, { readPerm: 'granted' });
  const [m1, m2] = await Promise.all([
    mgr2.mountHandle(same1, { remember: true }),
    mgr2.mountHandle(same2, { remember: true }),
  ]);
  assert.notEqual(m1.alias, m2.alias);
  assert.equal(mgr2.entries().filter((e) => e.state === 'mounted').length, 2);

  // Unmount propagates storage persistence failures with sessionDetached: true.
  const failingStore = new MemoryMountHandleStore();
  const mgr3 = new LocalMountsManager({ picker, store: failingStore });
  const m3 = await mgr3.mountHandle(createMemoryDirHandle('failUnmount', {}, { readPerm: 'granted' }), { remember: true });
  failingStore.setUnmounted = async () => { throw new Error('idb quota'); };
  let unmountErr;
  try {
    await mgr3.unmount(m3.alias);
  } catch (err) {
    unmountErr = err;
  }
  assert.equal(unmountErr?.sessionDetached, true);
  assert.match(unmountErr?.message || '', /could not persist unmount/i);
  mgr2.dispose();
  mgr3.dispose();
});

test('browse paths allow POSIX/macOS names, subtree walks skip .git/.datalad, and dialog enforces cancellation and truncation safety', async () => {
  assert.deepEqual(parseBrowseSubpath('T1 12:30/aux/what?.nii'), ['T1 12:30', 'aux', 'what?.nii']);
  assert.throws(() => parseBrowseSubpath('../escape'), /cannot be/);

  const gitEntries = {};
  for (let i = 0; i < 30; i++) gitEntries[`obj_${i}`] = 'git-obj';
  const dir = createMemoryDirHandle('datalad_study', {
    '.git': gitEntries,
    '.datalad': { config: 'cfg' },
    'T1 12:30': { 'aux': { 'what?.nii': 'nifti-scan' } },
  });
  const mgr = new LocalMountsManager({
    picker: { capability: 'fsa', async pick() { return undefined; } },
    store: new MemoryMountHandleStore(),
  });
  await mgr.mountHandle(dir);

  const f = await mgr.readFile('datalad_study', 'T1 12:30/aux/what?.nii');
  assert.equal(await f.text(), 'nifti-scan');

  const collected = await mgr.collectSubtreeFiles('datalad_study', '', { maxFiles: 5 });
  assert.equal(collected.truncated, false, '.git and .datalad are skipped during subtree collection');
  assert.deepEqual(collected.map((item) => item.name), ['what?.nii']);

  const listed = await mgr.listDirectory('datalad_study', '', { maxEntries: 1 });
  assert.equal(listed.truncated, true);

  // Dialog refuses incomplete truncated subtree delivery and keeps dialog open with error.
  const dom = new JSDOM('<!doctype html><html><body><input id="scan" type="file" data-neurodesk-input="image"></body></html>');
  const { window } = dom;
  let delivered = 0;
  const dlg = createLocalFoldersDialog({ document: window.document, manager: mgr });
  // Trigger truncation by opening with a low maxFiles stub on manager.
  const origCollect = mgr.collectSubtreeFiles.bind(mgr);
  mgr.collectSubtreeFiles = async (alias, subPath, opts) => {
    const out = await origCollect(alias, subPath, opts);
    return Object.assign(out, { truncated: true });
  };
  await dlg.open({ onOpen: () => { delivered += 1; } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const openFolderBtn = [...window.document.querySelectorAll('button')].find((b) => b.textContent === 'Open current folder');
  openFolderBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(delivered, 0, 'truncated folder must not be silently delivered');
  assert.equal(dlg.dialog.root.open, true, 'dialog stays open when refusing truncated folder');
  assert.match(window.document.querySelector('.nd-lm-status').textContent, /20,000-file or depth limit/);

  // Closing dialog while final file read is pending cancels delivery.
  let finishRead;
  const pendingRead = new Promise((resolve) => { finishRead = resolve; });
  mgr.readFile = async () => await pendingRead;
  const openBtn = [...window.document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Open what?.nii');
  if (openBtn) {
    openBtn.click();
    dlg.close();
    finishRead(new File(['late'], 'what?.nii'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(delivered, 0, 'closing dialog during read prevents late delivery');
  }
  dlg.destroy();
  mgr.dispose();
  window.close();
});

test('openFilesInPage shares the bindPageDrop Undo transaction and localMountsPolicy honors disabled pages', () => {
  const dom = new JSDOM(`<!doctype html><html data-neurodesk-local-mounts="disabled"><body>
    <input id="scan" type="file" data-neurodesk-input="image" multiple>
    <footer id="status"><span class="nd-status-text"></span><progress></progress></footer>
  </body></html>`);
  const { window } = dom;
  // jsdom lacks DataTransfer; provide minimal polyfill for deliverFiles.
  window.DataTransfer = class {
    constructor() { this._files = []; this.items = { add: (f) => this._files.push(f) }; }
    get files() { return this._files; }
  };
  globalThis.DataTransfer = window.DataTransfer;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.Event = window.Event;

  assert.equal(localMountsPolicy(window.document), 'disabled');

  const changes = [];
  const input = window.document.getElementById('scan');
  let currentFiles = [];
  Object.defineProperty(input, 'files', {
    get: () => currentFiles,
    set: (value) => { currentFiles = [...value]; },
    configurable: true,
  });
  input.addEventListener('change', () => changes.push([...input.files].map((f) => f.name)));

  const dropCtrl = bindPageDrop(window.document);
  const f1 = new File(['a'], 'first.nii.gz');
  const f2 = new File(['b'], 'second.nii.gz');
  assert.equal(openFilesInPage(window.document, [f1]), true);
  assert.equal(openFilesInPage(window.document, [f2]), true);
  assert.deepEqual(changes, [['first.nii.gz'], ['second.nii.gz']]);

  const undoBtn = window.document.querySelector('.nd-status-undo');
  assert.ok(undoBtn, 'page-wide open offers Undo in footer#status');
  undoBtn.click();
  assert.deepEqual(changes.at(-1), ['first.nii.gz']);
  dropCtrl.destroy();
  window.close();
});
