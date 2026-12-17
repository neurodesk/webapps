export const MOUNT_HANDLES_DB_NAME: string;
export const MOUNT_HANDLES_DB_VERSION: number;
export const MOUNT_HANDLES_STORE_NAME: string;
export const MOUNT_HANDLES_CHANNEL_NAME: string;
export const ORIGIN_EXPORT_LOCK_NAME: string;

export type LocalMountsPolicy = 'enabled' | 'disabled';
export type MountCapability = 'fsa' | 'file-list' | 'none';
export type MountKind = 'fsa' | 'file-list';
export type LocalFolderEntryState = 'mounted' | 'unmounted' | 'needs-permission' | 'unavailable';

export interface SavedMountRecord {
  id: string;
  alias: string;
  label: string;
  handle: FileSystemDirectoryHandle;
  savedAt: number;
  lastMountedAt: number;
  unmounted: boolean;
}

export interface LocalFolderEntry {
  state: LocalFolderEntryState;
  alias: string;
  label: string;
  kind: MountKind;
  remembered: boolean;
  savedId?: string;
  mountId?: number;
  hasGitAnnex?: boolean;
  skippedEntries?: number;
  reason?: string;
}

export interface LocalDirectoryListingEntry {
  name: string;
  kind: 'directory' | 'file';
  path: string;
  size?: number;
  lastModified?: number;
}

export interface MountHandleStore {
  readonly persistent: boolean;
  list(): Promise<SavedMountRecord[]>;
  get(id: string): Promise<SavedMountRecord | undefined>;
  upsert(input: {
    alias: string;
    label: string;
    handle: FileSystemDirectoryHandle;
    existingId?: string;
    requireExisting?: boolean;
    unmounted?: boolean;
  }): Promise<SavedMountRecord>;
  setUnmounted(id: string, unmounted: boolean): Promise<SavedMountRecord | undefined>;
  remove(id: string): Promise<void>;
  onExternalChange(listener: () => void): () => void;
  close(): void;
}

export interface ExportLease {
  handle: FileSystemDirectoryHandle;
  release: () => void;
}

export interface SaveFileEntry {
  name: string;
  blob?: Blob | Uint8Array;
  file?: File;
  resolve?: () => Promise<Blob | File | Uint8Array>;
}

export interface SaveFilesResult {
  saved: string[];
  subdir: string;
}

export function upgradeMountHandleDb(db: IDBDatabase): void;
export function localMountsPolicy(doc?: Document): LocalMountsPolicy;
export function hasSavedMountHandles(dbName?: string): Promise<boolean>;

export function validateBrowseSegment(segment: string, label?: string): string;
export function parseBrowseSubpath(raw?: string): string[];
export function validatePathSegment(segment: string, label?: string): string;
export function parseRelativeSubpath(raw?: string): string[];
export function sanitizeMountAlias(raw: string, existingAliases?: Set<string>): string;
export function splitFilename(name: string): [string, string];
export function uniqueFilename(desiredName: string, existingLowerNames: Set<string>): string;
export function sanitizeOutputFilename(rawName: string, fallback?: string): string;
export function formatFileSize(bytes: number): string;

export function isPermissionError(error: unknown): boolean;
export function isNotFoundError(error: unknown): boolean;
export function isUserActivationSecurityError(error: unknown): boolean;
export function queryHandlePermission(handle: FileSystemDirectoryHandle, mode?: 'read' | 'readwrite'): Promise<PermissionState>;
export function requestHandlePermission(handle: FileSystemDirectoryHandle, mode?: 'read' | 'readwrite', label?: string): Promise<PermissionState>;
export function probeDirectoryExists(handle: FileSystemDirectoryHandle): Promise<{ ok: boolean; state?: LocalFolderEntryState; reason?: string }>;
export function detectGitAnnex(source: FileSystemDirectoryHandle | FileListTree): Promise<boolean>;
export function withOriginExportLock<T>(fn: () => Promise<T>, options?: { lockName?: string; signal?: AbortSignal }): Promise<T>;
export function acquireOriginExportLock(options?: { lockName?: string; signal?: AbortSignal }): Promise<() => void>;

export function createBrowserFolderPicker(view?: Window): {
  readonly capability: MountCapability;
  pick(mode?: 'read' | 'readwrite'): Promise<
    | { kind: 'fsa'; name: string; handle: FileSystemDirectoryHandle }
    | { kind: 'file-list'; name: string; files: File[] }
    | undefined
  >;
};

export class FileListTree {
  readonly rootName: string;
  readonly skippedCount: number;
  constructor(files: readonly File[], fallbackName?: string);
  hasPath(relPath: string): boolean;
  listDir(relPath?: string, options?: { maxEntries?: number }): LocalDirectoryListingEntry[] & { truncated?: boolean };
  getFile(relPath: string, options?: { subtreePrefix?: string }): File;
  collectFiles(relPath?: string, options?: { maxFiles?: number; maxDepth?: number; signal?: AbortSignal }): File[] & { truncated?: boolean };
}

export function handlesMatch(a: FileSystemHandle | undefined, b: FileSystemHandle | undefined): Promise<boolean>;
export class MemoryMountHandleStore implements MountHandleStore {
  readonly persistent: boolean;
  list(): Promise<SavedMountRecord[]>;
  get(id: string): Promise<SavedMountRecord | undefined>;
  upsert(input: Parameters<MountHandleStore['upsert']>[0]): Promise<SavedMountRecord>;
  setUnmounted(id: string, unmounted: boolean): Promise<SavedMountRecord | undefined>;
  remove(id: string): Promise<void>;
  onExternalChange(listener: () => void): () => void;
  close(): void;
}
export class IdbMountHandleStore implements MountHandleStore {
  readonly persistent: boolean;
  constructor(dbName?: string);
  list(): Promise<SavedMountRecord[]>;
  get(id: string): Promise<SavedMountRecord | undefined>;
  upsert(input: Parameters<MountHandleStore['upsert']>[0]): Promise<SavedMountRecord>;
  setUnmounted(id: string, unmounted: boolean): Promise<SavedMountRecord | undefined>;
  remove(id: string): Promise<void>;
  onExternalChange(listener: () => void): () => void;
  close(): void;
}
export function createDefaultMountHandleStore(dbName?: string): MountHandleStore;

export function saveFilesToDirectory(
  dirHandle: FileSystemDirectoryHandle,
  entries: SaveFileEntry[],
  options?: {
    subPath?: string;
    overwrite?: boolean;
    createUniqueSubdir?: string;
    signal?: AbortSignal;
    onProgress?: (info: { index: number; total: number; name: string }) => void;
    refuseInputNames?: Set<string>;
  },
): Promise<SaveFilesResult>;

export class LocalMountsManager {
  readonly capability: MountCapability;
  readonly persistentHandles: boolean;
  constructor(options?: { view?: Window; picker?: ReturnType<typeof createBrowserFolderPicker>; store?: MountHandleStore; dbName?: string });
  onChange(listener: (event: { type: string; alias?: string; savedId?: string }, entries: LocalFolderEntry[]) => void): () => void;
  entries(): LocalFolderEntry[];
  getActive(alias: string): { info: { alias: string; label: string; kind: MountKind; mountId: number; savedId?: string; hasGitAnnex?: boolean }; handle?: FileSystemDirectoryHandle; tree?: FileListTree } | undefined;
  getHandle(aliasOrSavedId: string): FileSystemDirectoryHandle | undefined;
  mount(options?: { remember?: boolean }): Promise<{ alias: string; label: string; kind: MountKind; mountId: number; savedId?: string } | undefined>;
  mountHandle(handle: FileSystemDirectoryHandle, options?: { remember?: boolean; preferredAlias?: string; savedId?: string }): Promise<{ alias: string; label: string; kind: MountKind; mountId: number; savedId?: string }>;
  mountFileList(files: readonly File[], fallbackName?: string): Promise<{ alias: string; label: string; kind: MountKind; mountId: number }>;
  restore(): Promise<LocalFolderEntry[]>;
  syncFromStore(): Promise<void>;
  reconnect(savedId: string): Promise<{ alias: string; label: string; kind: MountKind; mountId: number; savedId?: string }>;
  unmount(alias: string): Promise<void>;
  forget(savedId: string): Promise<void>;
  rememberActive(alias: string): Promise<{ alias: string; label: string; kind: MountKind; mountId: number; savedId?: string }>;
  listDirectory(alias: string, subPath?: string, options?: { maxEntries?: number }): Promise<LocalDirectoryListingEntry[] & { truncated?: boolean }>;
  readFile(alias: string, relPath: string): Promise<File>;
  getDirectoryHandle(alias: string, subPath?: string): Promise<FileSystemDirectoryHandle | undefined>;
  collectSubtreeFiles(alias: string, subPath?: string, options?: { maxFiles?: number; maxDepth?: number; signal?: AbortSignal; onProgress?: (count: number) => void }): Promise<File[] & { truncated?: boolean }>;
  acquireExportLease(handle: FileSystemDirectoryHandle, options?: { alias?: string; expectedMountId?: number; savedId?: string; signal?: AbortSignal; onWait?: () => void }): Promise<ExportLease>;
  requestWriteHandle(aliasOrSavedId: string): Promise<{ handle: FileSystemDirectoryHandle; label: string; alias?: string; mountId?: number; savedId?: string }>;
  dispose(): void;
}

export function getSharedLocalMounts(view?: Window): LocalMountsManager;

export function createLocalFoldersDialog(options?: { document?: Document; manager?: LocalMountsManager }): {
  open(opts?: { title?: string; target?: HTMLInputElement | null; trigger?: Element | null; onOpen?: (files: File[], meta: Record<string, unknown>) => unknown }): Promise<void>;
  close(): void;
  destroy(): void;
};

export function openLocalFoldersDialog(options?: {
  document?: Document;
  manager?: LocalMountsManager;
  title?: string;
  target?: HTMLInputElement | null;
  trigger?: Element | null;
  onOpen?: (files: File[], meta: Record<string, unknown>) => unknown;
}): Promise<void>;

export function openShellLocalFolders(options?: {
  document?: Document;
  title?: string;
  target?: HTMLInputElement | null;
  trigger?: Element | null;
  onOpen?: (files: File[], meta: Record<string, unknown>) => unknown;
}): Promise<void>;

export function prewarmShellLocalMounts(doc?: Document): Promise<LocalFolderEntry[]>;
