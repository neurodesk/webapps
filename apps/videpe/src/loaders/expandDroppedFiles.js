import { extractZip, isJunkEntry, MAX_ZIP_BYTES } from '@/loaders/unzipToFiles';
import { skipUnusedFiles } from '@/utils/indexBidsFiles';

// Turns whatever the user dropped or picked (files, folders, zips) into a flat list of Files, each
// with its path relative to the drop. How a drop flows through this file:
//
//   handleDrop(e)                                    in FileDropZone
//    │
//    ├─ 1. getDroppedEntries(e.dataTransfer)          sync: grab what was dropped before the
//    │                                                browser clears it → entries (or plain Files)
//    │   ── first await from here on ──
//    └─ expandDroppedFiles(entries, { maxZipBytes })  async: runs steps 2 and 3, combines errors
//         ├─ 2. readEntries(entries)                  walk folders → flat { file, path } items
//         └─ 3. expandZips(items, { maxZipBytes })    replace each .zip by its contents (extractZip)
//    │
//    └─ onFiles(items), toast.error for each error
//
// The file and folder inputs skip step 1: their e.target.files are already Files, and don't get
// cleared, so they go straight into expandDroppedFiles.

/**
 * Gets what was dropped, as file system entries (files and folders), from a drop event's
 * dataTransfer — or as plain Files when the browser can't give entries.
 *
 * Must be called synchronously in the drop handler, before any `await`: the browser empties
 * the dataTransfer once the handler returns. The entries themselves stay readable afterwards,
 * so expandDroppedFiles can walk folders and unpack zips later.
 *
 * @param {DataTransfer} dataTransfer - the drop event's `e.dataTransfer`.
 * @returns {Array<FileSystemEntry|File>} one entry per dropped file or folder (items that aren't
 *   files, e.g. dragged text, and items without an entry are left out); or, when the browser has
 *   no `webkitGetAsEntry` (e.g. jsdom in tests), the dropped Files, without folder contents.
 */
export function getDroppedEntries(dataTransfer) {
  // dataTransfer is the object holding what's being dragged
  const items = Array.from(dataTransfer.items ?? []);
  // items (unlike .files) can also hold folders: item.webkitGetAsEntry() gives an entry for a
  // file or folder, whose contents can be read later. Check whether this browser has it (all
  // current browsers do; jsdom in the tests doesn't).
  const supportsEntries = items.some((item) => typeof item.webkitGetAsEntry === 'function');

  // No entries: fall back to the plain dropped files (loose files only, no folder contents).
  // Array.from because a FileList is array-like (length + index), but has no .map/.filter.
  if (!supportsEntries) {
    return Array.from(dataTransfer.files ?? []);
  }
  return items
    .filter((item) => item.kind === 'file') // skip dragged text, links etc. (kind 'string')
    .map((item) => item.webkitGetAsEntry())
    .filter((entry) => entry !== null); // null for items the browser can't open as an entry
}

// The File of one dropped file entry (entry.file only takes callbacks; this makes it awaitable)
const getFile = (fileEntry) => new Promise((resolve, reject) => fileEntry.file(resolve, reject));

// All children of a dropped folder entry. The browser's reader hands them out in batches (about
// 100 per call), so it's called until it returns an empty batch.
async function getChildren(dirEntry) {
  const reader = dirEntry.createReader(); // one reader for all calls: it remembers where it is
  const children = [];
  let batch;
  do {
    batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    children.push(...batch);
  } while (batch.length > 0);
  return children;
}

// Files that are never opened: junk (e.g. __MACOSX), and hidden files and folders inside a folder
// (e.g. .git, which can hold thousands of files)
const isSkippedPath = (path) =>
  isJunkEntry(path) ||
  path
    .split('/')
    .slice(1)
    .some((part) => part.startsWith('.'));

// Folders in a FreeSurfer subject folder that hold no results to show, but often most of a dataset's
// files. Other pipelines can leave images in them (Connectome Mapper does), but only working files:
// it saves the final ones in its own derivatives folder
const UNUSED_FREESURFER_FOLDERS = ['label', 'scripts', 'stats', 'tmp', 'touch', 'trash'];

// Leaves those folders out of a folder's children. Only next to mri and surf, which make it a
// FreeSurfer subject folder: elsewhere a folder named e.g. label can hold anything
function skipFreeSurferFolders(children) {
  const folderNames = children.filter((child) => child.isDirectory).map((child) => child.name);
  if (!folderNames.includes('mri') || !folderNames.includes('surf')) return children;
  return children.filter(
    (child) => !child.isDirectory || !UNUSED_FREESURFER_FOLDERS.includes(child.name)
  );
}

/**
 * Reads the dropped files and folders (from getDroppedEntries, or the file/folder inputs) into
 * a flat list of Files, each with its path relative to the drop. Folders are read with all their
 * subfolders. Zips are returned as they are; expandZips unpacks them. Files of a large BIDS dataset
 * that are never used are left out (see skipUnusedFiles).
 *
 * A file or folder that can't be read is reported in `errors`, and the rest is still returned.
 *
 * @param {Array<FileSystemEntry|File>} entries - file system entries, or plain Files.
 * @param {Object} [options]
 * @param {(progress: Object) => void} [options.onProgress] - see expandDroppedFiles.
 * @returns {Promise<{ items: { file: File, path: string }[], errors: { name: string, message: string }[] }>}
 *   - `items`: the files found (junk and hidden files skipped), e.g. { file, path: 'sub-01/eeg/rec.vhdr' }.
 *   - `errors`: what couldn't be read, by path, with the reason.
 */
export async function readEntries(entries, { onProgress } = {}) {
  const listed = []; // { path, file } for a plain File, else { path, entry }
  const items = [];
  const errors = [];

  const addListed = (file) => {
    listed.push(file);
    onProgress?.({ step: 'finding', count: listed.length });
  };

  // Lists the files of one dropped file or folder; calls itself for each child of a folder
  const listFiles = async (entry) => {
    // A plain File (drop fallback or the file/folder inputs): the folder input sets
    // webkitRelativePath, otherwise it's just the name
    if (entry instanceof File) {
      const path = entry.webkitRelativePath || entry.name;
      if (!isSkippedPath(path)) addListed({ path, file: entry });
      return;
    }

    const path = entry.fullPath.replace(/^\//, ''); // fullPath starts with '/'
    // Checked before reading anything, so a junk folder (e.g. __MACOSX) is never opened
    if (isSkippedPath(path)) return;
    if (!entry.isDirectory) {
      addListed({ path, entry });
      return;
    }
    try {
      const children = skipFreeSurferFolders(await getChildren(entry));
      for (const child of children) await listFiles(child);
    } catch (err) {
      // e.g. a folder without read permission: report it, and carry on with the rest
      errors.push({ name: path, message: err.message });
    }
  };

  for (const entry of entries) await listFiles(entry);

  // Getting a File takes a request each, so only for the files that can be used. One by one: many
  // at the same time wasn't faster (measured on a network drive)
  const used = skipUnusedFiles(listed);
  for (const [i, { path, file, entry }] of used.entries()) {
    onProgress?.({ step: 'reading', count: i, total: used.length });
    try {
      items.push({ file: file ?? (await getFile(entry)), path });
    } catch (err) {
      errors.push({ name: path, message: err.message });
    }
  }
  return { items, errors };
}

// A zip, by its extension in any case (e.g. 'package.zip', 'PACKAGE.ZIP')
const isZip = (fileName) => fileName.toLowerCase().endsWith('.zip');

/**
 * Replaces every zip among the items by the files inside it, each with the zip's own path in
 * front of its path inside the zip (e.g. 'package.zip/eeg/rec.vhdr'). Other files are kept as
 * they are, in the same order.
 *
 * Only one level deep: a zip inside a zip is kept as a plain file, not opened. A zip that's
 * corrupt, or unpacks to more than `maxZipBytes`, is reported in `errors` and left out; the
 * other files are still returned.
 *
 * @param {{ file: File, path: string }[]} items - files with their paths (from readEntries).
 * @param {Object} [options]
 * @param {number} [options.maxZipBytes=MAX_ZIP_BYTES] - largest unpacked size accepted per zip,
 *   in bytes (see extractZip).
 * @param {(progress: Object) => void} [options.onProgress] - see expandDroppedFiles.
 * @returns {Promise<{ items: { file: File, path: string }[], errors: { name: string, message: string }[] }>}
 *   - `items`: the files, with each zip replaced by its contents.
 *   - `errors`: the zips that couldn't be opened, by path, with the reason.
 */
export async function expandZips(items, { maxZipBytes = MAX_ZIP_BYTES, onProgress } = {}) {
  const expanded = [];
  const errors = [];

  for (const item of items) {
    // Not a zip: keep it as it is
    if (!isZip(item.file.name)) {
      expanded.push(item);
      continue;
    }
    onProgress?.({ step: 'unpacking', name: item.file.name });
    try {
      const zipContents = await extractZip(item.file, { maxBytes: maxZipBytes });
      // Prefix each path with the zip's own path, so files from different zips (or a zip and a
      // folder with the same name) can't collide. Zips inside are not expanded again.
      for (const { file, path } of zipContents) {
        expanded.push({ file, path: `${item.path}/${path}` });
      }
    } catch (err) {
      // Corrupt or too large: report it, and carry on with the other files
      errors.push({ name: item.path, message: err.message });
    }
  }

  return { items: expanded, errors };
}

/**
 * Turns what the user dropped or picked into a flat list of Files with their paths: reads
 * folders (readEntries), then unpacks zips (expandZips). See the overview at the top of this file.
 *
 * @param {Array<FileSystemEntry|File>} sources - from getDroppedEntries, or the Files of the
 *   file/folder inputs.
 * @param {Object} [options]
 * @param {number} [options.maxZipBytes=MAX_ZIP_BYTES] - largest unpacked size accepted per zip.
 * @param {(progress: Object) => void} [options.onProgress] - called for every file, with one of
 *   { step: 'finding', count }: files found so far;
 *   { step: 'reading', count, total }: files read so far, of those found that can be used;
 *   { step: 'unpacking', name }: the zip being unpacked.
 * @returns {Promise<{ items: { file: File, path: string }[], errors: { name: string, message: string }[] }>}
 *   - `items`: every file found, junk skipped and zips replaced by their contents.
 *   - `errors`: the files, folders and zips that couldn't be read, by path, with the reason.
 */
export async function expandDroppedFiles(
  sources,
  { maxZipBytes = MAX_ZIP_BYTES, onProgress } = {}
) {
  const read = await readEntries(sources, { onProgress }); // folders → flat list of files
  const unzipped = await expandZips(read.items, { maxZipBytes, onProgress }); // zips → their contents
  return { items: unzipped.items, errors: [...read.errors, ...unzipped.errors] };
}
