import { unzip } from 'fflate';

// Largest total unpacked size accepted (2 GB). The zip and everything unpacked from it are held
// in the browser tab's memory at the same time, so this keeps a huge zip (or a small zip that
// unpacks to something huge) from freezing or crashing the tab, while still fitting a long
// recording plus a few MRI volumes. A rough practical bound, not a browser limit.
export const MAX_ZIP_BYTES = 2 * 1024 ** 3;

// Folder names/files zip tools add that are never data (macOS and windows junk files).
const JUNK_NAMES = ['__MACOSX', '.DS_Store', 'Thumbs.db', 'desktop.ini'];
export const isJunkEntry = (path) => path.split('/').some((part) => JUNK_NAMES.includes(part));

/**
 * Unzips an archive (e.g. a Shanoir dataset download, or a zip the user dropped) into File
 * objects, so they can be fed to the same entry points as a local file drop.
 *
 * Each File is named by its base file name only, since VIDEPE's format detection works on
 * file names/extensions alone (and BrainVision's .vhdr finds its .eeg by name). The folder
 * structure inside the zip is kept separately, as each file's `path`.
 *
 * Uses fflate's async unzip, which decompresses off the main thread where possible, so a
 * large recording doesn't freeze the UI.
 *
 * @param {Blob} zipBlob - the zip archive.
 * @param {Object} [options]
 * @param {number} [options.maxBytes=MAX_ZIP_BYTES] - largest total unpacked size accepted, in
 *   bytes. Checked before unpacking, so a too-large zip is never fully unpacked.
 * @returns {Promise<{ file: File, path: string }[]>} one item per file in the zip (directories
 *   and junk entries skipped):
 *   - `file`: the File, named by its base file name (e.g. 'rec.vhdr').
 *   - `path`: where it is inside the zip (e.g. 'sub-01/eeg/rec.vhdr').
 * @throws {Error} when the data isn't a valid zip archive, is larger than MAX_ZIP_BYTES, or
 *   unpacks to more than `maxBytes`.
 */
export async function extractZip(zipBlob, { maxBytes = MAX_ZIP_BYTES } = {}) {
  // Chrome can't read a larger file in one go, and reports that as a permission problem
  if (zipBlob.size > MAX_ZIP_BYTES) {
    throw new Error(`Zip is too large to open: it's more than ${MAX_ZIP_BYTES / 1024 ** 3} GB.`);
  }
  const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());

  let totalBytes = 0; // unpacked size of the entries kept so far
  let isTooLarge = false;

  // Only job of this promise: turn unzip's callback into something awaitable
  const unzipped = await new Promise((resolve, reject) => {
    // unzip is parallelized and often much faster than unzipSync
    unzip(
      zipBytes,
      {
        filter: (entry) => {
          // directories and junk aren't unpacked, so they don't count
          if (entry.name.endsWith('/') || isJunkEntry(entry.name)) return false;
          totalBytes += entry.originalSize; // unpacked size, known before unpacking
          if (totalBytes > maxBytes) isTooLarge = true;
          return !isTooLarge; // once too large, unpack nothing more
        },
      },
      (err, files) => {
        // too large wins over other errors: it's the actual reason
        if (isTooLarge) {
          reject(
            new Error(
              `Zip is too large to open: it unpacks to more than ${maxBytes / 1024 ** 3} GB.`
            )
          );
        } else if (err) {
          reject(err);
        } else {
          resolve(files);
        }
      }
    );
  });

  // unzipped = { 'path/in/zip.ext': Uint8Array, ... }
  // => convert to { file, path } items: a File VIDEPE can handle, plus where it was in the zip
  // new File(fileBits, fileName), note that for fileName we take the last section in the filepath
  return Object.entries(unzipped).map(([path, data]) => {
    const basePath = path.split('/').pop();
    return {
      file: new File([data], basePath),
      path: path,
    };
  });
}
