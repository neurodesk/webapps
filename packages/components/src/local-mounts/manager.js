// Shared local folder mount lifecycle manager for Neurodesk Webapps.
//
// Invariants:
// - Read-only by default. Writes happen ONLY through operation-scoped export
//   leases coordinated by the origin-wide exclusive export lock.
// - Session-only by default; persisting a handle to IndexedDB requires explicit
//   opt-in (`remember: true`).
// - Startup `restore()` calls ONLY `queryPermission({ mode: 'read' })`, never
//   prompting in the background, and respects explicit `unmounted` flags.
// - `reconnect()` and write permission elevation call `requestPermission()`
//   synchronously as the first await inside the user click gesture.

import { FileListTree } from './file-list-tree.js';
import { createBrowserFolderPicker } from './folder-picker.js';
import { createDefaultMountHandleStore, handlesMatch } from './handle-store.js';
import {
  parseBrowseSubpath,
  parseRelativeSubpath,
  sanitizeMountAlias,
  sanitizeOutputFilename,
  splitFilename,
  uniqueFilename,
  validatePathSegment,
} from './paths.js';
import {
  acquireOriginExportLock,
  detectGitAnnex,
  isNotFoundError,
  isPermissionError,
  probeDirectoryExists,
  queryHandlePermission,
  requestHandlePermission,
} from './permissions.js';

const SHARED_MANAGER_KEY = Symbol.for('neurodesk.localMounts');
const DEFAULT_MAX_DIR_ENTRIES = 10000;
const DEFAULT_MAX_COLLECT_FILES = 20000;
const DEFAULT_MAX_COLLECT_DEPTH = 32;
const SKIPPED_WALK_DIRS = new Set(['.git', '.datalad']);
const LOCK_WAIT_NOTICE_MS = 250;

function stampFileRelativePath(file, relativePath) {
  file._webkitRelativePath = relativePath;
  try {
    Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  } catch {
    // Non-configurable property on synthetic/browser File; _webkitRelativePath covers it.
  }
  return file;
}

async function resolveDirectoryHandle(rootHandle, segments, { create = false, createdDirs } = {}) {
  let dir = rootHandle;
  const created = createdDirs ?? [];
  for (const seg of segments) {
    let existed = false;
    if (create) {
      try {
        await dir.getDirectoryHandle(seg, { create: false });
        existed = true;
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    const parent = dir;
    dir = await dir.getDirectoryHandle(seg, { create });
    if (create && !existed) created.push({ parent, name: seg });
  }
  return { dir, createdDirs: created };
}

async function listExistingNamesLower(dirHandle) {
  const names = new Set();
  for await (const entry of dirHandle.values()) {
    names.add(entry.name.toLowerCase());
  }
  return names;
}

/**
 * Plans output filenames while keeping companion files sharing the same stem
 * (for example `scan.nii.gz` and `scan.json`) aligned under a single collision
 * suffix when `overwrite` is false.
 */
function planOutputFiles(entries, existingLower, { overwrite, refuseInputNames, signal }) {
  const groups = [];
  const activeGroupByStem = new Map();

  for (let idx = 0; idx < entries.length; idx++) {
    signal?.throwIfAborted?.();
    const item = entries[idx];
    const safeName = validatePathSegment(sanitizeOutputFilename(item.name, 'output'), 'Filename');
    const [stem, ext] = splitFilename(safeName);
    const stemKey = stem.toLowerCase();
    const extKey = ext.toLowerCase();

    let group = activeGroupByStem.get(stemKey);
    if (!group || group.exts.has(extKey)) {
      group = { exts: new Set(), members: [] };
      groups.push(group);
      if (!activeGroupByStem.has(stemKey)) {
        activeGroupByStem.set(stemKey, group);
      }
    }
    group.exts.add(extKey);
    group.members.push({ idx, item, safeName, stem, ext });
  }

  const reservedLower = new Set();
  const plan = new Array(entries.length);

  for (const group of groups) {
    signal?.throwIfAborted?.();
    const hasReservedCollision = group.members.some((m) => reservedLower.has(m.safeName.toLowerCase()));
    const hasExistingCollision = group.members.some((m) => existingLower.has(m.safeName.toLowerCase()));
    const needsSuffix = hasReservedCollision || (!overwrite && hasExistingCollision);

    let chosenNames;
    if (!needsSuffix) {
      chosenNames = group.members.map((m) => m.safeName);
    } else {
      const taken = overwrite ? reservedLower : new Set([...existingLower, ...reservedLower]);
      let suffix = '';
      for (let n = 1; n < 10000; n++) {
        const candidateSuffix = `_${n}`;
        const ok = group.members.every((m) => !taken.has(`${m.stem}${candidateSuffix}${m.ext}`.toLowerCase()));
        if (ok) {
          suffix = candidateSuffix;
          break;
        }
      }
      if (!suffix) suffix = `_${Date.now().toString(36)}`;
      chosenNames = group.members.map((m) => `${m.stem}${suffix}${m.ext}`);
    }

    for (let i = 0; i < group.members.length; i++) {
      const member = group.members[i];
      const finalName = chosenNames[i];
      const lower = finalName.toLowerCase();
      const existedBefore = existingLower.has(lower);
      if (overwrite && existedBefore && refuseInputNames?.has(lower)) {
        throw new Error(`Refused to overwrite loaded input "${finalName}". Choose another folder or subfolder.`);
      }
      reservedLower.add(lower);
      plan[member.idx] = { item: member.item, finalName, existedBefore };
    }
  }

  return plan;
}

/**
 * Saves one or more `{ name, blob | file | resolve }` entries into `dirHandle`
 * (optionally inside `subPath` or a fresh collision-resistant subdirectory).
 * Must be called while holding the origin-wide export lock and after write
 * permission is granted.
 *
 * Cleans up ONLY files/directories newly created by this operation on error/abort.
 * If earlier existing files were overwritten before failure/abort, or if cleanup
 * fails, details are attached to `error.partialWrite`.
 */
export async function saveFilesToDirectory(dirHandle, entries, options = {}) {
  const {
    subPath = '',
    overwrite = false,
    createUniqueSubdir = '',
    signal,
    onProgress,
    refuseInputNames,
  } = options;
  signal?.throwIfAborted?.();
  if (!dirHandle) throw new Error('No destination folder selected.');
  if (!Array.isArray(entries) || !entries.length) throw new Error('No files to save.');

  const baseSegments = parseRelativeSubpath(subPath);
  const createdDirs = [];
  const createdFiles = [];
  const overwritten = [];
  const saved = [];

  try {
    const { dir: baseDir } = await resolveDirectoryHandle(dirHandle, baseSegments, {
      create: true,
      createdDirs,
    });

    let targetDir = baseDir;
    let subdirName = '';
    if (createUniqueSubdir) {
      const existing = await listExistingNamesLower(baseDir);
      subdirName = uniqueFilename(sanitizeOutputFilename(createUniqueSubdir, 'export'), existing);
      targetDir = await baseDir.getDirectoryHandle(subdirName, { create: true });
      createdDirs.push({ parent: baseDir, name: subdirName });
    }

    const existingLower = await listExistingNamesLower(targetDir);
    const plan = planOutputFiles(entries, existingLower, { overwrite, refuseInputNames, signal });

    for (let i = 0; i < plan.length; i++) {
      signal?.throwIfAborted?.();
      const { item, finalName, existedBefore } = plan[i];
      onProgress?.({ index: i, total: plan.length, name: finalName });
      const blob = typeof item.resolve === 'function' ? await item.resolve() : (item.blob ?? item.file);
      signal?.throwIfAborted?.();
      if (!blob) throw new Error(`File "${finalName}" is unavailable.`);

      const fileHandle = await targetDir.getFileHandle(finalName, { create: true });
      // Journal newly created entries immediately so a failure in createWritable()
      // or during streaming never leaves a 0-byte orphan behind.
      if (!existedBefore) createdFiles.push({ dir: targetDir, name: finalName });
      const writable = await fileHandle.createWritable();
      try {
        if (typeof blob.stream === 'function' && typeof writable.getWriter === 'function') {
          await blob.stream().pipeTo(writable, { signal });
        } else {
          const data = typeof blob.arrayBuffer === 'function' ? new Uint8Array(await blob.arrayBuffer()) : blob;
          signal?.throwIfAborted?.();
          await writable.write(data);
          await writable.close();
        }
      } catch (error) {
        await writable.abort?.().catch(() => {});
        throw error;
      }
      if (existedBefore) overwritten.push(finalName);
      saved.push(finalName);
    }
    const relSubdir = [...baseSegments, ...(subdirName ? [subdirName] : [])].join('/');
    return { saved, subdir: relSubdir };
  } catch (error) {
    const cleanupFailed = [];
    // Clean up only files/directories newly created by this failed or aborted operation.
    for (const created of [...createdFiles].reverse()) {
      try {
        await created.dir.removeEntry(created.name);
      } catch (cleanupErr) {
        if (!isNotFoundError(cleanupErr)) cleanupFailed.push(created.name);
      }
    }
    for (const created of [...createdDirs].reverse()) {
      try {
        await created.parent.removeEntry(created.name, { recursive: false });
      } catch (cleanupErr) {
        if (!isNotFoundError(cleanupErr)) cleanupFailed.push(created.name);
      }
    }
    if ((overwritten.length || cleanupFailed.length) && error && typeof error === 'object') {
      try {
        error.partialWrite = {
          overwritten: [...overwritten],
          cleanupFailed,
        };
      } catch {
        // Non-extensible error object.
      }
    }
    throw error;
  }
}

export class LocalMountsManager {
  #mountQueue = Promise.resolve();
  #syncQueue = Promise.resolve();
  #forgetEpochs = new Map();

  constructor(options = {}) {
    this.view = options.view ?? globalThis.window;
    this.picker = options.picker ?? createBrowserFolderPicker(this.view);
    this.store = options.store ?? createDefaultMountHandleStore(options.dbName);
    this.ownsStore = !options.store;
    this.active = new Map(); // alias -> InternalMount
    this.remembered = new Map(); // savedId -> RememberedEntry
    this.listeners = new Set();
    this.nextMountId = 1;
    this.restorePromise = undefined;
    this.disposed = false;
    this.unsubscribeExternal = this.store.onExternalChange(() => {
      void this.syncFromStore();
    });
  }

  get capability() {
    return this.picker.capability;
  }

  get persistentHandles() {
    return this.store.persistent;
  }

  #enqueueMount(fn) {
    const run = this.#mountQueue.then(fn, fn);
    this.#mountQueue = run.then(() => {}, () => {});
    return run;
  }

  #enqueueSync(fn) {
    const run = this.#syncQueue.then(fn, fn);
    this.#syncQueue = run.then(() => {}, () => {});
    return run;
  }

  #forgetEpoch(savedId) {
    return this.#forgetEpochs.get(savedId) || 0;
  }

  #bumpForgetEpoch(savedId) {
    const next = this.#forgetEpoch(savedId) + 1;
    this.#forgetEpochs.set(savedId, next);
    return next;
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #emit(event) {
    const entries = this.entries();
    for (const listener of [...this.listeners]) {
      try {
        listener(event, entries);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  #findActiveBySavedId(savedId) {
    if (!savedId) return undefined;
    for (const rec of this.active.values()) {
      if (rec.info.savedId === savedId) return rec;
    }
    return undefined;
  }

  async #findActiveByHandle(handle) {
    for (const rec of this.active.values()) {
      if (rec.handle && await handlesMatch(rec.handle, handle)) return rec;
    }
    return undefined;
  }

  /**
   * Unified list of active mounted folders AND remembered (unmounted / needs-permission /
   * unavailable) folders, suitable for rendering directly in the browser dialog or selects.
   */
  entries() {
    const out = [];
    for (const rec of this.active.values()) {
      out.push({
        state: 'mounted',
        alias: rec.info.alias,
        label: rec.info.label,
        kind: rec.info.kind,
        remembered: Boolean(rec.info.savedId),
        savedId: rec.info.savedId,
        mountId: rec.info.mountId,
        hasGitAnnex: Boolean(rec.info.hasGitAnnex),
        skippedEntries: rec.info.skippedEntries || 0,
      });
    }
    for (const rem of this.remembered.values()) {
      if (this.#findActiveBySavedId(rem.record.id)) continue;
      out.push({
        state: rem.state,
        alias: rem.record.alias,
        label: rem.record.label,
        kind: 'fsa',
        remembered: true,
        savedId: rem.record.id,
        reason: rem.reason,
      });
    }
    return out;
  }

  getActive(alias) {
    return this.active.get(alias);
  }

  getHandle(aliasOrSavedId) {
    const active = this.active.get(aliasOrSavedId) ?? this.#findActiveBySavedId(aliasOrSavedId);
    if (active?.handle) return active.handle;
    return this.remembered.get(aliasOrSavedId)?.record?.handle;
  }

  /**
   * Opens the browser folder picker synchronously in the user click gesture.
   * Mounts read-only. Persists to IndexedDB ONLY when `remember === true`.
   */
  async mount({ remember = false } = {}) {
    if (this.picker.capability === 'none') {
      throw new Error('This browser does not support selecting local folders.');
    }
    const picked = await this.picker.pick('read');
    if (!picked) return undefined;
    if (picked.kind === 'fsa') {
      return await this.mountHandle(picked.handle, { remember });
    }
    return await this.mountFileList(picked.files, picked.name);
  }

  mountHandle(handle, options = {}) {
    if (!handle) return Promise.reject(new Error('A folder handle is required.'));
    return this.#enqueueMount(() => this.#mountHandleSerialized(handle, options));
  }

  async #mountHandleSerialized(handle, { remember = false, preferredAlias, savedId, expectedForgetEpoch } = {}) {
    if (savedId && expectedForgetEpoch !== undefined && this.#forgetEpoch(savedId) !== expectedForgetEpoch) {
      return undefined;
    }
    const existingActive = await this.#findActiveByHandle(handle);
    if (existingActive) {
      let changed = false;
      if (savedId && !existingActive.info.savedId) {
        if (expectedForgetEpoch !== undefined && this.#forgetEpoch(savedId) !== expectedForgetEpoch) {
          return { ...existingActive.info };
        }
        existingActive.info = { ...existingActive.info, savedId };
        this.remembered.delete(savedId);
        changed = true;
      }
      if (remember && !existingActive.info.savedId) {
        const stored = await this.store.upsert({
          alias: existingActive.info.alias,
          label: existingActive.info.label,
          handle,
          unmounted: false,
        });
        existingActive.info = { ...existingActive.info, savedId: stored.id };
        this.remembered.delete(stored.id);
        changed = true;
      }
      if (changed) this.#emit({ type: 'update', alias: existingActive.info.alias });
      return { ...existingActive.info };
    }

    const label = handle.name || 'folder';
    const hasGitAnnex = await detectGitAnnex(handle);
    if (savedId && expectedForgetEpoch !== undefined && this.#forgetEpoch(savedId) !== expectedForgetEpoch) {
      return undefined;
    }
    const taken = new Set(this.active.keys());
    const alias = sanitizeMountAlias(preferredAlias || label, taken);

    let persistedId = savedId;
    if (remember) {
      const stored = await this.store.upsert({
        alias,
        label,
        handle,
        existingId: savedId,
        unmounted: false,
      });
      persistedId = stored.id;
      this.remembered.delete(stored.id);
    }

    if (persistedId && expectedForgetEpoch !== undefined && this.#forgetEpoch(persistedId) !== expectedForgetEpoch) {
      return undefined;
    }

    const info = {
      alias,
      label,
      kind: 'fsa',
      mountId: this.nextMountId++,
      savedId: persistedId,
      hasGitAnnex: hasGitAnnex || undefined,
    };
    this.active.set(alias, { info, handle });
    this.#emit({ type: 'attach', alias });
    return { ...info };
  }

  mountFileList(files, fallbackName = 'local_folder') {
    return this.#enqueueMount(async () => {
      const tree = new FileListTree(files, fallbackName);
      const label = tree.rootName || fallbackName;
      const hasGitAnnex = await detectGitAnnex(tree);
      const alias = sanitizeMountAlias(label, new Set(this.active.keys()));
      const info = {
        alias,
        label,
        kind: 'file-list',
        mountId: this.nextMountId++,
        hasGitAnnex: hasGitAnnex || undefined,
        skippedEntries: tree.skippedCount || undefined,
      };
      this.active.set(alias, { info, tree });
      this.#emit({ type: 'attach', alias });
      return { ...info };
    });
  }

  async #reconcileSavedRecord(rec) {
    if (this.disposed) return;
    const startEpoch = this.#forgetEpoch(rec.id);
    if (this.#findActiveBySavedId(rec.id)) return;
    if (rec.unmounted) {
      this.remembered.set(rec.id, {
        record: rec,
        state: 'unmounted',
        reason: 'Unmounted. Click Reconnect to browse read-only.',
      });
      return;
    }
    const perm = await queryHandlePermission(rec.handle, 'read');
    if (this.disposed || this.#forgetEpoch(rec.id) !== startEpoch) return;
    if (perm !== 'granted') {
      const stillStored = await this.store.get(rec.id).catch(() => rec);
      if (!stillStored || this.disposed || this.#forgetEpoch(rec.id) !== startEpoch) return;
      this.remembered.set(rec.id, {
        record: stillStored,
        state: stillStored.unmounted ? 'unmounted' : 'needs-permission',
        reason: stillStored.unmounted
          ? 'Unmounted. Click Reconnect to browse read-only.'
          : 'Click Reconnect to re-authorize read access.',
      });
      return;
    }
    const exists = await probeDirectoryExists(rec.handle);
    if (this.disposed || this.#forgetEpoch(rec.id) !== startEpoch) return;
    const stillStored = await this.store.get(rec.id).catch(() => undefined);
    if (!stillStored || this.disposed || this.#forgetEpoch(rec.id) !== startEpoch) return;
    if (stillStored.unmounted) {
      this.remembered.set(rec.id, {
        record: stillStored,
        state: 'unmounted',
        reason: 'Unmounted. Click Reconnect to browse read-only.',
      });
      return;
    }
    if (!exists.ok) {
      this.remembered.set(rec.id, {
        record: stillStored,
        state: exists.state || 'unavailable',
        reason: exists.reason,
      });
      return;
    }
    const mounted = await this.mountHandle(stillStored.handle, {
      remember: false,
      preferredAlias: stillStored.alias,
      savedId: stillStored.id,
      expectedForgetEpoch: startEpoch,
    });
    if (mounted) this.remembered.delete(stillStored.id);
  }

  /**
   * Startup query-only restore of remembered FSAA handles.
   * Never prompts the user in the background and never auto-mounts explicitly
   * unmounted folders.
   */
  restore() {
    if (this.restorePromise) return this.restorePromise;
    this.restorePromise = this.#enqueueSync(() => this.#doRestore()).finally(() => {
      this.restorePromise = undefined;
    });
    return this.restorePromise;
  }

  async #doRestore() {
    if (this.disposed) return [];
    const saved = await this.store.list();
    for (const rec of saved) {
      if (this.disposed) break;
      await this.#reconcileSavedRecord(rec);
    }
    this.#emit({ type: 'restore' });
    return this.entries();
  }

  syncFromStore() {
    return this.#enqueueSync(() => this.#doSyncFromStore());
  }

  async #doSyncFromStore() {
    if (this.disposed) return;
    let saved;
    try {
      saved = await this.store.list();
    } catch {
      // Preserve current in-memory mounts on transient IndexedDB read errors.
      return;
    }
    const savedById = new Map(saved.map((rec) => [rec.id, rec]));

    // Remove remembered entries forgotten in another tab; unmount active ones if forgotten.
    for (const id of [...this.remembered.keys()]) {
      if (!savedById.has(id)) this.remembered.delete(id);
    }
    for (const [alias, rec] of [...this.active.entries()]) {
      if (rec.info.savedId && !savedById.has(rec.info.savedId)) {
        this.active.delete(alias);
      }
    }
    // Add newly remembered entries from sibling tabs without prompting.
    for (const rec of saved) {
      if (this.disposed) break;
      await this.#reconcileSavedRecord(rec);
    }
    this.#emit({ type: 'sync' });
  }

  /**
   * Reconnects a remembered folder synchronously inside a user click gesture.
   * Calls `requestPermission({ mode: 'read' })` as the first await so Chromium
   * transient user activation is preserved.
   */
  async reconnect(savedId) {
    const existing = this.#findActiveBySavedId(savedId);
    if (existing) return { ...existing.info };
    const startEpoch = this.#forgetEpoch(savedId);
    const cached = this.remembered.get(savedId)?.record;
    const record = cached ?? await this.store.get(savedId);
    if (!record) throw new Error('Remembered folder was not found.');

    // First await inside click gesture: request read permission immediately.
    await requestHandlePermission(record.handle, 'read', record.label);
    if (this.disposed || this.#forgetEpoch(savedId) !== startEpoch) {
      throw new Error('Remembered folder was forgotten.');
    }
    const exists = await probeDirectoryExists(record.handle);
    if (this.disposed || this.#forgetEpoch(savedId) !== startEpoch) {
      throw new Error('Remembered folder was forgotten.');
    }
    if (!exists.ok) {
      const stillStored = await this.store.get(record.id).catch(() => undefined);
      if (stillStored && this.#forgetEpoch(savedId) === startEpoch) {
        this.remembered.set(record.id, {
          record: stillStored,
          state: exists.state || 'unavailable',
          reason: exists.reason,
        });
        this.#emit({ type: 'unavailable', savedId: record.id });
      }
      throw new Error(exists.reason);
    }
    const updated = await this.store.setUnmounted(record.id, false);
    if (!updated || this.#forgetEpoch(savedId) !== startEpoch) {
      throw new Error('Remembered folder was forgotten.');
    }
    this.remembered.delete(record.id);
    const mounted = await this.mountHandle(updated.handle, {
      remember: false,
      preferredAlias: updated.alias,
      savedId: updated.id,
      expectedForgetEpoch: startEpoch,
    });
    if (!mounted) throw new Error('Remembered folder was forgotten.');
    return mounted;
  }

  async unmount(alias) {
    const rec = this.active.get(alias);
    if (!rec) return;
    this.active.delete(alias);
    if (rec.info.savedId && rec.handle) {
      let updated;
      try {
        updated = await this.store.setUnmounted(rec.info.savedId, true);
      } catch (error) {
        this.#emit({ type: 'detach', alias });
        const wrapped = new Error('Detached for this session, but could not persist unmount state to browser storage.');
        wrapped.cause = error;
        wrapped.sessionDetached = true;
        throw wrapped;
      }
      if (updated) {
        this.remembered.set(rec.info.savedId, {
          record: updated,
          state: 'unmounted',
          reason: 'Unmounted. Click Reconnect to browse read-only.',
        });
      }
    }
    this.#emit({ type: 'detach', alias });
  }

  async forget(savedId) {
    this.#bumpForgetEpoch(savedId);
    // Delete from persistent storage first without waiting on long-running exports;
    // active writers already hold their handles and export leases revalidate against the store.
    await this.store.remove(savedId);
    const active = this.#findActiveBySavedId(savedId);
    if (active) this.active.delete(active.info.alias);
    this.remembered.delete(savedId);
    this.#emit({ type: 'forget', savedId });
  }

  async rememberActive(alias) {
    return await this.#enqueueMount(async () => {
      const rec = this.active.get(alias);
      if (!rec || !rec.handle) throw new Error('Only browser-mounted folders can be remembered.');
      const stored = await this.store.upsert({
        alias: rec.info.alias,
        label: rec.info.label,
        handle: rec.handle,
        existingId: rec.info.savedId,
        unmounted: false,
      });
      rec.info = { ...rec.info, savedId: stored.id };
      this.remembered.delete(stored.id);
      this.#emit({ type: 'update', alias });
      return { ...rec.info };
    });
  }

  #markRevoked(alias, reason) {
    const rec = this.active.get(alias);
    if (!rec) return;
    this.active.delete(alias);
    if (rec.info.savedId && rec.handle) {
      this.remembered.set(rec.info.savedId, {
        record: {
          id: rec.info.savedId,
          alias: rec.info.alias,
          label: rec.info.label,
          handle: rec.handle,
          savedAt: Date.now(),
          lastMountedAt: Date.now(),
          unmounted: false,
        },
        state: 'needs-permission',
        reason,
      });
    }
    this.#emit({ type: 'unavailable', alias });
  }

  /**
   * Lists one directory level lazily. Does not read file bytes.
   */
  async listDirectory(alias, subPath = '', { maxEntries = DEFAULT_MAX_DIR_ENTRIES } = {}) {
    const rec = this.active.get(alias);
    if (!rec) throw new Error(`Folder "${alias}" is not mounted.`);
    if (rec.tree) {
      return rec.tree.listDir(subPath, { maxEntries });
    }
    const segs = parseBrowseSubpath(subPath);
    try {
      const { dir } = await resolveDirectoryHandle(rec.handle, segs);
      const prefix = segs.length ? `${segs.join('/')}/` : '';
      const dirs = [];
      const files = [];
      let count = 0;
      let truncated = false;
      for await (const entry of dir.values()) {
        if (count >= maxEntries) {
          truncated = true;
          break;
        }
        count++;
        if (entry.kind === 'directory') {
          dirs.push({ name: entry.name, kind: 'directory', path: `${prefix}${entry.name}` });
        } else {
          let size;
          let lastModified;
          try {
            const file = await entry.getFile();
            size = file.size;
            lastModified = file.lastModified;
          } catch {
            // Keep entry listable even if individual stat fails.
          }
          files.push({
            name: entry.name,
            kind: 'file',
            path: `${prefix}${entry.name}`,
            size,
            lastModified,
          });
        }
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      return Object.assign([...dirs, ...files], { truncated });
    } catch (error) {
      if (isPermissionError(error)) {
        this.#markRevoked(alias, 'Permission was revoked. Click Reconnect.');
      }
      throw error;
    }
  }

  /**
   * Returns a single disk-backed File without copying ancestor folder names into its path.
   */
  async readFile(alias, relPath) {
    const rec = this.active.get(alias);
    if (!rec) throw new Error(`Folder "${alias}" is not mounted.`);
    if (rec.tree) {
      return rec.tree.getFile(relPath);
    }
    const segs = parseBrowseSubpath(relPath);
    if (!segs.length) throw new Error('File path cannot be empty.');
    const fileName = segs.pop();
    try {
      const { dir } = await resolveDirectoryHandle(rec.handle, segs);
      const handle = await dir.getFileHandle(fileName);
      const file = await handle.getFile();
      return stampFileRelativePath(file, fileName);
    } catch (error) {
      if (isPermissionError(error)) {
        this.#markRevoked(alias, 'Permission was revoked. Click Reconnect.');
      }
      throw error;
    }
  }

  /**
   * Resolves a subdirectory handle for direct Phase 3 consumers (e.g. ZARRo).
   */
  async getDirectoryHandle(alias, subPath = '') {
    const rec = this.active.get(alias);
    if (!rec) throw new Error(`Folder "${alias}" is not mounted.`);
    if (!rec.handle) return undefined;
    const segs = parseBrowseSubpath(subPath);
    try {
      const { dir } = await resolveDirectoryHandle(rec.handle, segs);
      return dir;
    } catch (error) {
      if (isPermissionError(error)) {
        this.#markRevoked(alias, 'Permission was revoked. Click Reconnect.');
      }
      throw error;
    }
  }

  /**
   * Recursively collects disk-backed File objects under `subPath` with bounded
   * traversal, cycle protection, cancellation, and subtree-relative paths.
   */
  async collectSubtreeFiles(alias, subPath = '', options = {}) {
    const {
      maxFiles = DEFAULT_MAX_COLLECT_FILES,
      maxDepth = DEFAULT_MAX_COLLECT_DEPTH,
      signal,
      onProgress,
    } = options;
    signal?.throwIfAborted?.();
    const rec = this.active.get(alias);
    if (!rec) throw new Error(`Folder "${alias}" is not mounted.`);
    if (rec.tree) {
      return rec.tree.collectFiles(subPath, { maxFiles, maxDepth, signal });
    }
    const segs = parseBrowseSubpath(subPath);
    const rootLabel = segs.length ? segs.at(-1) : rec.info.label;
    try {
      const { dir: startDir } = await resolveDirectoryHandle(rec.handle, segs);
      const files = [];
      let truncated = false;
      const walk = async (dir, prefix, depth, ancestors) => {
        signal?.throwIfAborted?.();
        if (depth > maxDepth) {
          truncated = true;
          return;
        }
        const entries = [];
        for await (const entry of dir.values()) {
          signal?.throwIfAborted?.();
          entries.push(entry);
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        for (const entry of entries) {
          signal?.throwIfAborted?.();
          if (entry.kind === 'directory' && SKIPPED_WALK_DIRS.has(entry.name)) continue;
          if (files.length >= maxFiles) {
            truncated = true;
            return;
          }
          if (entry.kind === 'file') {
            const file = await entry.getFile();
            stampFileRelativePath(file, `${prefix}${entry.name}`);
            files.push(file);
            onProgress?.(files.length);
          } else if (entry.kind === 'directory') {
            let cycle = false;
            for (const ancestor of ancestors) {
              if (await handlesMatch(ancestor, entry)) {
                cycle = true;
                break;
              }
            }
            if (cycle) continue;
            await walk(entry, `${prefix}${entry.name}/`, depth + 1, [...ancestors, entry]);
          }
        }
      };
      await walk(startDir, `${rootLabel}/`, 0, [startDir]);
      return Object.assign(files, { truncated });
    } catch (error) {
      if (isPermissionError(error)) {
        this.#markRevoked(alias, 'Permission was revoked. Click Reconnect.');
      }
      throw error;
    }
  }

  /**
   * Acquires an operation-scoped export lease over an already write-authorized
   * directory handle. Caller MUST have obtained `readwrite` permission synchronously
   * in the click gesture BEFORE calling this method.
   *
   * Acquires the origin-wide exclusive export lock and revalidates mount/remembered
   * identity, permission, and directory existence under the lock. Always call
   * `lease.release()` in `finally`.
   */
  async acquireExportLease(handle, { alias, expectedMountId, savedId, signal, onWait } = {}) {
    if (!handle) throw new Error('No destination folder handle.');
    let waitTimer;
    if (typeof onWait === 'function') {
      waitTimer = setTimeout(() => {
        if (!signal?.aborted) {
          try {
            onWait();
          } catch {
            // Ignore status callback errors.
          }
        }
      }, LOCK_WAIT_NOTICE_MS);
    }
    let release;
    try {
      release = await acquireOriginExportLock({ signal });
    } finally {
      if (waitTimer !== undefined) clearTimeout(waitTimer);
    }
    try {
      signal?.throwIfAborted?.();
      if (alias && expectedMountId !== undefined) {
        const current = this.active.get(alias);
        if (!current || current.info.mountId !== expectedMountId) {
          throw new Error(`Folder "${alias}" changed before export started; please retry.`);
        }
      }
      if (savedId) {
        const stored = await this.store.get(savedId);
        if (!stored || !(await handlesMatch(stored.handle, handle))) {
          throw new Error('Remembered destination folder was forgotten before export started.');
        }
      }
      const perm = await queryHandlePermission(handle, 'readwrite');
      if (perm !== 'granted') {
        throw new DOMException('Write permission is no longer granted for the destination folder.', 'NotAllowedError');
      }
      const exists = await probeDirectoryExists(handle);
      if (!exists.ok) {
        throw new Error(exists.reason || 'Destination folder is no longer available.');
      }
      return { handle, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Convenience helper for single-click write permission on a known mount alias or
   * savedId: MUST be invoked synchronously as the first await of a click handler.
   */
  async requestWriteHandle(aliasOrSavedId) {
    const active = this.active.get(aliasOrSavedId) ?? this.#findActiveBySavedId(aliasOrSavedId);
    const remembered = this.remembered.get(aliasOrSavedId)?.record;
    const handle = active?.handle ?? remembered?.handle;
    if (!handle) throw new Error('Selected folder is no longer available.');
    const label = active?.info?.label ?? remembered?.label ?? 'folder';
    const savedId = active?.info?.savedId ?? remembered?.id;
    await requestHandlePermission(handle, 'readwrite', label);
    return {
      handle,
      label,
      alias: active?.info?.alias,
      mountId: active?.info?.mountId,
      savedId,
    };
  }

  dispose() {
    this.disposed = true;
    this.unsubscribeExternal?.();
    this.listeners.clear();
    if (this.ownsStore) this.store.close();
  }
}

export function getSharedLocalMounts(view = globalThis.window) {
  if (!view) return new LocalMountsManager({ view: undefined });
  if (!view[SHARED_MANAGER_KEY]) {
    view[SHARED_MANAGER_KEY] = new LocalMountsManager({ view });
  }
  return view[SHARED_MANAGER_KEY];
}
