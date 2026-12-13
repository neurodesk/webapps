import { downloadFile } from '../file-io/download.js';
import { createElement } from '../core/dom.js';
import { materializedResultFile } from '../core/resultFile.js';

// Outputs are typically already compressed. Store their bytes unchanged and
// stream one file at a time, avoiding a contiguous copy of the whole run.
export async function archiveResults(files, name) {
  const limit = 'Results exceed the ZIP size limit. Download files individually.';
  if (files.length > 65535 || files.reduce((size, file) => size + file.size, 0) >= 2 ** 32) throw new Error(limit);
  const { Zip, ZipPassThrough } = await import('fflate');
  const parts = [];
  let chunks = [];
  let buffered = 0;
  const names = new Set();
  let size = 0;
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    size += chunk.byteLength;
    // fflate writes ZIP32 offsets.
    if (size >= 2 ** 32) throw new Error(limit);
    chunks.push(chunk);
    // Release the stream's typed arrays in batches. The final File can
    // reference immutable Blob parts without copying the whole archive.
    buffered += chunk.byteLength;
    if (buffered >= 4 * 1024 * 1024) {
      parts.push(new Blob(chunks));
      chunks = [];
      buffered = 0;
    }
  });
  for (const file of files) {
    const filename = file.name.split(/[/\\]/).pop();
    if (!filename || /^\.{1,2}$/.test(filename) || names.has(filename)) {
      throw new Error('Results need distinct file names. Download files individually.');
    }
    names.add(filename);
    const entry = new ZipPassThrough(filename);
    zip.add(entry);
    const reader = file.stream().getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        entry.push(value);
      }
      entry.push(new Uint8Array(), true);
    } finally {
      reader.releaseLock();
    }
  }
  zip.end();
  return new File([...parts, ...chunks], name, { type: 'application/zip' });
}

/** Opt in only for lists of materialized result files. Inputs are never included. */
export function createResultArchive(name, onError) {
  return (list, results) => {
    const files = results.filter(result => !result?.isInput).map(materializedResultFile);
    const previous = list.querySelector('.nd-result-archive');
    if (files.length < 2 || !files.every(file => file?.stream && file.name)) {
      previous?.remove();
      return;
    }
    const button = previous ?? createElement('button', {
      type: 'button',
      className: 'nd-btn nd-btn-secondary nd-result-archive',
      text: 'Download results (ZIP)',
      ownerDocument: list.ownerDocument,
    });
    button.onclick = async () => {
      button.disabled = true;
      try {
        downloadFile(await archiveResults(files, name));
      } catch (error) {
        onError(error);
      } finally {
        button.disabled = false;
      }
    };
    if (!previous) list.append(button);
  };
}
