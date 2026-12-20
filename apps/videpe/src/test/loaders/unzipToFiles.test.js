import { describe, it, expect, vi } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { extractZip } from '@/loaders/unzipToFiles';

// Builds an in-memory zip Blob from { 'path/in/zip': 'text content' }.
const makeZip = (entries) =>
  new Blob([zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])))]);

describe('extractZip', () => {
  it('returns each file with its path inside the zip, the File named by its base name', async () => {
    const zip = makeZip({
      'sub-01/eeg/rec.vhdr': 'header',
      'sub-01/anat/T1w.nii.gz': 'volume',
    });
    const items = await extractZip(zip);
    expect(items.map((item) => item.path).sort()).toEqual([
      'sub-01/anat/T1w.nii.gz',
      'sub-01/eeg/rec.vhdr',
    ]);
    const vhdr = items.find((item) => item.path === 'sub-01/eeg/rec.vhdr').file;
    expect(vhdr).toBeInstanceOf(File);
    expect(vhdr.name).toBe('rec.vhdr');
    expect(await vhdr.text()).toBe('header');
  });

  it('skips directory entries and junk from macOS and Windows', async () => {
    // { path in zip: file content }; the contents ('junk', 'header') are only labels for the reader
    const zip = makeZip({
      'folder/': '',
      '__MACOSX/folder/._rec.vhdr': 'junk',
      'folder/.DS_Store': 'junk',
      'folder/Thumbs.db': 'junk',
      'folder/desktop.ini': 'junk',
      'folder/rec.vhdr': 'header',
    });
    const items = await extractZip(zip);
    expect(items.map((item) => item.path)).toEqual(['folder/rec.vhdr']);
  });

  it('returns an empty list for an empty zip', async () => {
    expect(await extractZip(makeZip({}))).toEqual([]);
  });

  it('rejects when the data is not a zip', async () => {
    await expect(extractZip(new Blob(['not a zip']))).rejects.toThrow();
  });

  it('rejects a zip of more than 2 GB without reading it', async () => {
    const zip = { size: 2 * 1024 ** 3 + 1, arrayBuffer: vi.fn() };
    await expect(extractZip(zip)).rejects.toThrow(/too large/i);
    expect(zip.arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects a zip that unpacks to more than maxBytes', async () => {
    // 100 bytes unpacked: the limit counts the unpacked size, not the (smaller) zip itself
    const zip = makeZip({ 'a.txt': 'x'.repeat(60), 'b.txt': 'x'.repeat(40) });
    await expect(extractZip(zip, { maxBytes: 99 })).rejects.toThrow(/too large/i);
  });

  it('accepts a zip that unpacks to exactly maxBytes', async () => {
    const zip = makeZip({ 'a.txt': 'x'.repeat(60), 'b.txt': 'x'.repeat(40) });
    const items = await extractZip(zip, { maxBytes: 100 });
    expect(items).toHaveLength(2);
  });

  it('does not count junk files towards the size limit', async () => {
    const zip = makeZip({ '__MACOSX/._a.txt': 'x'.repeat(500), 'a.txt': 'x'.repeat(10) });
    const items = await extractZip(zip, { maxBytes: 100 });
    expect(items.map((item) => item.path)).toEqual(['a.txt']);
  });
});
