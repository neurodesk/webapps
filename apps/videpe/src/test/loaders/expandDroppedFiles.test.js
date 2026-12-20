import { describe, it, expect, vi } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { getDroppedEntries, expandDroppedFiles } from '@/loaders/expandDroppedFiles';

// Stand-ins for the browser's FileSystemEntry objects (what DataTransferItem.webkitGetAsEntry()
// returns for a dropped file or folder). jsdom has no drag-and-drop file system, so these
// plain objects mimic just the parts expandDroppedFiles uses.

const baseName = (path) => path.split('/').pop();

// A dropped file: fullPath starts with '/', like in the browser
const fileEntry = (path, content = 'x') => ({
  isFile: true,
  isDirectory: false,
  name: baseName(path),
  fullPath: `/${path}`,
  file: (resolve) => resolve(new File([content], baseName(path))),
});

// A dropped folder. readEntries hands out its children in batches of `batchSize` and then an
// empty batch, like the browser (which uses batches of about 100).
const dirEntry = (path, children, batchSize = Infinity) => ({
  isFile: false,
  isDirectory: true,
  name: baseName(path),
  fullPath: `/${path}`,
  createReader: () => {
    let next = 0; // each reader keeps its own position, like the browser's
    return {
      readEntries: (resolve) => {
        const batch = children.slice(next, next + batchSize);
        next += batch.length;
        resolve(batch);
      },
    };
  },
});

// Builds a zip File from { 'path/in/zip': 'text content' }
const makeZipFile = (name, entries) =>
  new File(
    [zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])))],
    name
  );

// Sorted paths, since the order of a folder's entries depends on the browser
const sortedPaths = (items) => items.map((item) => item.path).sort();

describe('getDroppedEntries', () => {
  it('returns the file system entry of every dropped file or folder', () => {
    const file = fileEntry('rec.vhdr');
    const folder = dirEntry('sub-01', []);
    const dataTransfer = {
      items: [
        { kind: 'file', webkitGetAsEntry: () => file },
        { kind: 'file', webkitGetAsEntry: () => folder },
      ],
      files: [],
    };
    expect(getDroppedEntries(dataTransfer)).toEqual([file, folder]);
  });

  it('skips items that are not files (e.g. dragged text) and items without an entry', () => {
    const file = fileEntry('rec.vhdr');
    const dataTransfer = {
      items: [
        { kind: 'string', webkitGetAsEntry: () => null },
        { kind: 'file', webkitGetAsEntry: () => null },
        { kind: 'file', webkitGetAsEntry: () => file },
      ],
      files: [],
    };
    expect(getDroppedEntries(dataTransfer)).toEqual([file]);
  });

  it('falls back to the dropped files when the browser has no webkitGetAsEntry', () => {
    const file = new File(['x'], 'rec.edf');
    expect(getDroppedEntries({ items: [{ kind: 'file' }], files: [file] })).toEqual([file]);
    expect(getDroppedEntries({ files: [file] })).toEqual([file]);
  });
});

describe('expandDroppedFiles — files and folders', () => {
  it('returns a dropped file with its name as path', async () => {
    const { items, errors } = await expandDroppedFiles([fileEntry('rec.edf', 'data')]);
    expect(errors).toEqual([]);
    expect(items).toHaveLength(1);
    expect(items[0].path).toBe('rec.edf');
    expect(items[0].file).toBeInstanceOf(File);
    expect(items[0].file.name).toBe('rec.edf');
    expect(await items[0].file.text()).toBe('data');
  });

  it('reads nested folders, keeping each file path relative to the drop (no leading /)', async () => {
    const folder = dirEntry('sub-01', [
      dirEntry('sub-01/anat', [fileEntry('sub-01/anat/sub-01_T1w.nii.gz')]),
      dirEntry('sub-01/eeg', [
        fileEntry('sub-01/eeg/sub-01_eeg.vhdr'),
        fileEntry('sub-01/eeg/sub-01_eeg.eeg'),
      ]),
    ]);
    const { items } = await expandDroppedFiles([folder]);
    expect(sortedPaths(items)).toEqual([
      'sub-01/anat/sub-01_T1w.nii.gz',
      'sub-01/eeg/sub-01_eeg.eeg',
      'sub-01/eeg/sub-01_eeg.vhdr',
    ]);
    // Loaders only see plain file names (BrainVision's .vhdr finds its .eeg by name)
    expect(items.map((item) => item.file.name).sort()).toEqual([
      'sub-01_T1w.nii.gz',
      'sub-01_eeg.eeg',
      'sub-01_eeg.vhdr',
    ]);
  });

  it('keeps reading a folder until readEntries returns an empty batch', async () => {
    const children = Array.from({ length: 5 }, (_, i) => fileEntry(`big/file${i}.nii`));
    const { items } = await expandDroppedFiles([dirEntry('big', children, 2)]); // batches 2, 2, 1, 0
    expect(items).toHaveLength(5);
  });

  it('returns nothing for an empty folder', async () => {
    const { items, errors } = await expandDroppedFiles([dirEntry('empty', [])]);
    expect(items).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('skips junk files from macOS and Windows', async () => {
    const folder = dirEntry('sub-01', [
      fileEntry('sub-01/.DS_Store'),
      fileEntry('sub-01/Thumbs.db'),
      fileEntry('sub-01/desktop.ini'),
      dirEntry('sub-01/__MACOSX', [fileEntry('sub-01/__MACOSX/._rec.vhdr')]),
      fileEntry('sub-01/rec.vhdr'),
    ]);
    const { items } = await expandDroppedFiles([folder]);
    expect(sortedPaths(items)).toEqual(['sub-01/rec.vhdr']);
  });

  it('reports a file that cannot be read, and still returns the others', async () => {
    const unreadable = {
      ...fileEntry('sub-01/locked.edf'),
      file: (_resolve, reject) => reject(new Error('NotReadableError')),
    };
    const folder = dirEntry('sub-01', [unreadable, fileEntry('sub-01/rec.edf')]);
    const { items, errors } = await expandDroppedFiles([folder]);
    expect(sortedPaths(items)).toEqual(['sub-01/rec.edf']);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe('sub-01/locked.edf');
  });

  it('accepts plain Files (fallback drop, or the file and folder inputs)', async () => {
    const plain = new File(['x'], 'rec.edf');
    const fromFolderInput = new File(['x'], 'sub-01_T1w.nii.gz');
    // The folder input sets webkitRelativePath; jsdom doesn't, so it's set by hand
    Object.defineProperty(fromFolderInput, 'webkitRelativePath', {
      value: 'sub-01/anat/sub-01_T1w.nii.gz',
    });
    const { items } = await expandDroppedFiles([plain, fromFolderInput]);
    expect(sortedPaths(items)).toEqual(['rec.edf', 'sub-01/anat/sub-01_T1w.nii.gz']);
    expect(items.find((item) => item.path === 'rec.edf').file).toBe(plain);
  });
});

describe('expandDroppedFiles — zips', () => {
  it('replaces a zip with its contents, with paths prefixed by the zip path', async () => {
    const zip = makeZipFile('package.zip', {
      'eeg/rec.vhdr': 'header',
      'eeg/rec.eeg': 'data',
      'anat/T1w.nii.gz': 'volume',
    });
    const { items, errors } = await expandDroppedFiles([zip]);
    expect(errors).toEqual([]);
    expect(sortedPaths(items)).toEqual([
      'package.zip/anat/T1w.nii.gz',
      'package.zip/eeg/rec.eeg',
      'package.zip/eeg/rec.vhdr',
    ]);
    const vhdr = items.find((item) => item.path === 'package.zip/eeg/rec.vhdr').file;
    expect(vhdr.name).toBe('rec.vhdr');
    expect(await vhdr.text()).toBe('header');
  });

  it('expands a zip found inside a dropped folder', async () => {
    const zipFile = makeZipFile('data.zip', { 'rec.edf': 'data' });
    const zipEntry = { ...fileEntry('sub-01/data.zip'), file: (resolve) => resolve(zipFile) };
    const { items } = await expandDroppedFiles([dirEntry('sub-01', [zipEntry])]);
    expect(sortedPaths(items)).toEqual(['sub-01/data.zip/rec.edf']);
  });

  it('recognises a zip by its extension in any case', async () => {
    const zip = makeZipFile('PACKAGE.ZIP', { 'rec.edf': 'data' });
    const { items } = await expandDroppedFiles([zip]);
    expect(sortedPaths(items)).toEqual(['PACKAGE.ZIP/rec.edf']);
  });

  it('keeps a zip inside a zip as a plain file, without opening it', async () => {
    const inner = zipSync({ 'rec.edf': strToU8('data') });
    const outer = new File(
      [zipSync({ 'inner.zip': inner, 'T1w.nii': strToU8('volume') })],
      'outer.zip'
    );
    const { items } = await expandDroppedFiles([outer]);
    expect(sortedPaths(items)).toEqual(['outer.zip/T1w.nii', 'outer.zip/inner.zip']);
  });

  it('reports a corrupt zip by name, and still returns the other files', async () => {
    const broken = new File(['not a zip'], 'broken.zip');
    const { items, errors } = await expandDroppedFiles([broken, fileEntry('rec.edf')]);
    expect(sortedPaths(items)).toEqual(['rec.edf']);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe('broken.zip');
    expect(errors[0].message).toEqual(expect.any(String));
  });

  it('reports a zip that unpacks to more than maxZipBytes, without unpacking it', async () => {
    const big = makeZipFile('big.zip', { 'rec.edf': 'x'.repeat(100) });
    const { items, errors } = await expandDroppedFiles([big, fileEntry('T1w.nii')], {
      maxZipBytes: 50,
    });
    expect(sortedPaths(items)).toEqual(['T1w.nii']);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe('big.zip');
    expect(errors[0].message).toMatch(/too large/i);
  });

  it('uses a default size limit when none is given', async () => {
    // Only checks that a normal zip passes without options; the default itself (2 GB) is too
    // large to test with real data
    const zip = makeZipFile('package.zip', { 'rec.edf': 'data' });
    const { items, errors } = await expandDroppedFiles([zip]);
    expect(errors).toEqual([]);
    expect(items).toHaveLength(1);
  });
});

describe('expandDroppedFiles — large datasets', () => {
  it('keeps the order of the folders: each folder with its subfolders, then the next', async () => {
    const { items } = await expandDroppedFiles([
      dirEntry('a', [dirEntry('a/sub', [fileEntry('a/sub/1.nii')]), fileEntry('a/2.nii')]),
      fileEntry('3.nii'),
    ]);
    expect(items.map((item) => item.path)).toEqual(['a/sub/1.nii', 'a/2.nii', '3.nii']);
  });

  it('does not get the files of a BIDS dataset with several subjects that are never used', async () => {
    const getUnused = vi.fn((resolve) => resolve(new File(['x'], 'unused')));
    const unused = (path) => ({ ...fileEntry(path), file: getUnused });
    const { items, errors } = await expandDroppedFiles([
      dirEntry('study', [
        fileEntry('study/dataset_description.json'), // tells where the dataset starts
        unused('study/participants.tsv'),
        dirEntry('study/sub-01', [
          fileEntry('study/sub-01/rest.edf'),
          fileEntry('study/sub-01/T1w.nii.gz'),
          unused('study/sub-01/results.zip'), // usually archived results, slow to unpack
          fileEntry('study/sub-01/sub-01_desc-onset.videpe.json'),
          fileEntry('study/sub-01/IM0001'), // DICOM without extension
          unused('study/sub-01/rest.json'),
          unused('study/sub-01/lh.aparc.label'),
        ]),
        dirEntry('study/sub-02', [fileEntry('study/sub-02/rest.edf')]),
      ]),
    ]);
    expect(getUnused).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(items.map((item) => item.path)).toEqual([
      'study/dataset_description.json',
      'study/sub-01/rest.edf',
      'study/sub-01/T1w.nii.gz',
      'study/sub-01/sub-01_desc-onset.videpe.json',
      'study/sub-01/IM0001',
      'study/sub-02/rest.edf',
    ]);
  });

  it('unpacks a zip dropped next to a BIDS dataset with several subjects', async () => {
    const { items } = await expandDroppedFiles([
      dirEntry('study', [
        dirEntry('study/sub-01', [fileEntry('study/sub-01/rest.edf')]),
        dirEntry('study/sub-02', [fileEntry('study/sub-02/rest.edf')]),
      ]),
      makeZipFile('extra.zip', { 'sub-01/T1w.nii': 'data' }),
    ]);
    expect(items.map((item) => item.path)).toContain('extra.zip/sub-01/T1w.nii');
  });

  // Without a selection screen everything is loaded, e.g. a connectome .json
  it('gets every file of a folder that is not BIDS, or has only one subject', async () => {
    const { items } = await expandDroppedFiles([
      dirEntry('case', [fileEntry('case/network.json'), fileEntry('case/figure.png')]),
    ]);
    expect(sortedPaths(items)).toEqual(['case/figure.png', 'case/network.json']);

    const oneSubject = await expandDroppedFiles([
      dirEntry('sub-01', [fileEntry('sub-01/rest.edf'), fileEntry('sub-01/network.json')]),
    ]);
    expect(sortedPaths(oneSubject.items)).toEqual(['sub-01/network.json', 'sub-01/rest.edf']);
  });

  it('skips hidden files and folders inside a folder, without listing them', async () => {
    const git = { ...dirEntry('study/.git', []), createReader: vi.fn() };
    const { items } = await expandDroppedFiles([
      dirEntry('study', [git, fileEntry('study/._rest.edf'), fileEntry('study/rest.edf')]),
    ]);
    expect(git.createReader).not.toHaveBeenCalled();
    expect(sortedPaths(items)).toEqual(['study/rest.edf']);
  });

  it('does not open the FreeSurfer folders without images, only next to mri and surf', async () => {
    const label = { ...dirEntry('fs/sub-01/label', []), createReader: vi.fn() };
    const { items } = await expandDroppedFiles([
      dirEntry('fs', [
        dirEntry('fs/sub-01', [
          label,
          dirEntry('fs/sub-01/mri', [fileEntry('fs/sub-01/mri/T1.mgz')]),
          dirEntry('fs/sub-01/surf', [fileEntry('fs/sub-01/surf/lh.pial')]),
        ]),
        // Not a FreeSurfer folder: it just has the same name
        dirEntry('fs/label', [fileEntry('fs/label/atlas.nii')]),
      ]),
    ]);
    expect(label.createReader).not.toHaveBeenCalled();
    expect(sortedPaths(items)).toEqual([
      'fs/label/atlas.nii',
      'fs/sub-01/mri/T1.mgz',
      'fs/sub-01/surf/lh.pial',
    ]);
  });

  it('reports a folder that cannot be listed, and still returns the others', async () => {
    const locked = {
      ...dirEntry('study/locked', []),
      createReader: () => ({ readEntries: (_resolve, reject) => reject(new Error('denied')) }),
    };
    const { items, errors } = await expandDroppedFiles([
      dirEntry('study', [locked, fileEntry('study/rest.edf')]),
    ]);
    expect(errors).toEqual([{ name: 'study/locked', message: 'denied' }]);
    expect(sortedPaths(items)).toEqual(['study/rest.edf']);
  });
});

describe('expandDroppedFiles — progress', () => {
  it('reports the files found, then how many of them are read, then the unpacking', async () => {
    const onProgress = vi.fn();
    await expandDroppedFiles(
      [
        dirEntry('study', [fileEntry('study/rec.vhdr'), fileEntry('study/rec.eeg')]),
        makeZipFile('package.zip', { 'T1w.nii': 'data' }),
      ],
      { onProgress }
    );
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { step: 'finding', count: 1 },
      { step: 'finding', count: 2 },
      { step: 'finding', count: 3 },
      { step: 'reading', count: 0, total: 3 },
      { step: 'reading', count: 1, total: 3 },
      { step: 'reading', count: 2, total: 3 },
      { step: 'unpacking', name: 'package.zip' },
    ]);
  });
});

describe('expandDroppedFiles — reading order', () => {
  it('reads folder entries asynchronously, so a slow folder does not lose files', async () => {
    // readEntries answering after a delay, like a real (slow) disk
    const slowDir = {
      ...dirEntry('slow', []),
      createReader: () => {
        let done = false;
        return {
          readEntries: (resolve) =>
            setTimeout(() => {
              resolve(done ? [] : [fileEntry('slow/a.nii'), fileEntry('slow/b.nii')]);
              done = true;
            }, 5),
        };
      },
    };
    const { items } = await expandDroppedFiles([slowDir]);
    expect(sortedPaths(items)).toEqual(['slow/a.nii', 'slow/b.nii']);
  });
});
