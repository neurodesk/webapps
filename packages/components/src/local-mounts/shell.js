// Shell entry point for Local Folder Mounts, loaded lazily by `site/app-shell.js`.
// Keeps all mount dialog and storage modules out of app startup bundles until needed.

import { openLocalFoldersDialog } from './browser-dialog.js';
import { getSharedLocalMounts } from './manager.js';
import { localMountsPolicy } from './schema.js';

export function openShellLocalFolders(options = {}) {
  const doc = options.document ?? globalThis.document;
  if (localMountsPolicy(doc) === 'disabled') return Promise.resolve();
  return openLocalFoldersDialog({ ...options, document: doc });
}

export function prewarmShellLocalMounts(doc = globalThis.document) {
  if (localMountsPolicy(doc) === 'disabled') return Promise.resolve([]);
  const manager = getSharedLocalMounts(doc.defaultView ?? globalThis.window);
  return manager.restore().catch(() => []);
}
