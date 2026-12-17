export {
  MOUNT_HANDLES_CHANNEL_NAME,
  MOUNT_HANDLES_DB_NAME,
  MOUNT_HANDLES_DB_VERSION,
  MOUNT_HANDLES_STORE_NAME,
  ORIGIN_EXPORT_LOCK_NAME,
  hasSavedMountHandles,
  localMountsPolicy,
  upgradeMountHandleDb,
} from './schema.js';

export {
  formatFileSize,
  parseBrowseSubpath,
  parseRelativeSubpath,
  sanitizeMountAlias,
  sanitizeOutputFilename,
  splitFilename,
  uniqueFilename,
  validateBrowseSegment,
  validatePathSegment,
} from './paths.js';

export {
  acquireOriginExportLock,
  detectGitAnnex,
  isNotFoundError,
  isPermissionError,
  isUserActivationSecurityError,
  probeDirectoryExists,
  queryHandlePermission,
  requestHandlePermission,
  withOriginExportLock,
} from './permissions.js';

export { createBrowserFolderPicker } from './folder-picker.js';
export { FileListTree } from './file-list-tree.js';
export {
  IdbMountHandleStore,
  MemoryMountHandleStore,
  createDefaultMountHandleStore,
  handlesMatch,
} from './handle-store.js';
export {
  LocalMountsManager,
  getSharedLocalMounts,
  saveFilesToDirectory,
} from './manager.js';
export {
  createLocalFoldersDialog,
  openLocalFoldersDialog,
} from './browser-dialog.js';
export {
  openShellLocalFolders,
  prewarmShellLocalMounts,
} from './shell.js';
