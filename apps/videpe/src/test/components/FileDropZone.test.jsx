import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, createEvent, fireEvent, waitFor, within } from '@testing-library/react';
import { zipSync, strToU8 } from 'fflate';
import toast from 'react-hot-toast';
import { FileDropZone } from '@/components/FileDropZone';

vi.mock('react-hot-toast', () => {
  const toast = vi.fn();
  toast.error = vi.fn();
  return { default: toast };
});

const makeFile = (name) => new File([''], name);

// A zip File from { 'path/in/zip': 'text content' }
const makeZipFile = (name, entries) =>
  new File(
    [zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])))],
    name
  );

// Stand-ins for the browser's FileSystemEntry objects (see expandDroppedFiles.test.js)
const fileEntry = (path) => ({
  isFile: true,
  isDirectory: false,
  name: path.split('/').pop(),
  fullPath: `/${path}`,
  file: (resolve) => resolve(makeFile(path.split('/').pop())),
});
const dirEntry = (path, children) => ({
  isFile: false,
  isDirectory: true,
  name: path.split('/').pop(),
  fullPath: `/${path}`,
  createReader: () => {
    let done = false;
    return {
      readEntries: (resolve) => {
        resolve(done ? [] : children);
        done = true;
      },
    };
  },
});
// A drop's dataTransfer holding these entries, the way a browser with webkitGetAsEntry gives them
const dropOf = (...entries) => ({
  items: entries.map((entry) => ({ kind: 'file', webkitGetAsEntry: () => entry })),
  files: [],
});

// Expanding a drop is async: lets pending work settle, to check onFiles was NOT called
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// The names and the paths of the { file, path } items onFiles received in its (only) call
const receivedNames = () => onFiles.mock.calls[0][0].map((item) => item.file.name).sort();
const receivedPaths = () => onFiles.mock.calls[0][0].map((item) => item.path).sort();

const onFiles = vi.fn();

const defaultProps = {
  onFiles,
  accepted_formats: '.vhdr,.eeg',
  label: 'Drop EEG files',
  description: 'BrainVision: .vhdr + .eeg',
};

// Helper to render the component with default props, allowing overrides via the `props` argument
// renderZone();                          // uses all defaults
// renderZone({ label: "Drop test files" });        // overrides just `label`, keeps rest
const renderZone = (props = {}) => render(<FileDropZone {...defaultProps} {...props} />);

beforeEach(() => {
  onFiles.mockReset();
  vi.mocked(toast.error).mockReset();
});

describe('FileDropZone — rendering', () => {
  it('renders the label and description', () => {
    renderZone();
    expect(screen.getByText('Drop EEG files')).toBeInTheDocument();
    expect(screen.getByText('BrainVision: .vhdr + .eeg')).toBeInTheDocument();
  });

  it('renders description rows as label/value pairs, so they line up in two columns', () => {
    renderZone({
      description: [
        { label: 'BrainVision:', value: '.vhdr + .eeg' },
        { label: 'EDF:', value: '.edf' },
      ],
    });
    // a description list: labels as terms (<dt>), values as their descriptions (<dd>)
    expect(screen.getByText('BrainVision:').tagName).toBe('DT');
    expect(screen.getByText('.vhdr + .eeg').tagName).toBe('DD');
    expect(screen.getByText('EDF:').tagName).toBe('DT');
    expect(screen.getByText('.edf').tagName).toBe('DD');
  });

  it('renders the drag-and-drop instruction', () => {
    renderZone();
    expect(screen.getByText(/drag & drop/i)).toBeInTheDocument();
  });

  it('renders pending file names when pendingFiles are provided', () => {
    renderZone({ pendingFiles: [makeFile('sub01.vhdr'), makeFile('sub01.eeg')] });
    expect(screen.getByText('sub01.vhdr')).toBeInTheDocument();
    expect(screen.getByText('sub01.eeg')).toBeInTheDocument();
  });

  it('renders the hint text when provided', () => {
    renderZone({ hint: 'BrainVision also requires: .eeg' });
    expect(screen.getByText('BrainVision also requires: .eeg')).toBeInTheDocument();
  });

  it('does not render pending files or hint when neither prop is given', () => {
    renderZone();
    expect(screen.queryByText(/also requires/i)).not.toBeInTheDocument();
    expect(screen.queryByText('sub01.vhdr')).not.toBeInTheDocument();
  });

  it('applies alert border colour when pendingFiles are provided (partial load)', () => {
    const { container } = renderZone({ pendingFiles: [makeFile('sub01.vhdr')] });
    const zone = container.querySelector('div[class]');
    expect(zone.className).toContain('border-alert');
  });
});

describe('FileDropZone — drop interactions', () => {
  // Helper to get the outermost div of the drop zone (the element with drag handlers)
  const getZone = () => screen.getByText('Drop EEG files').closest('div[class]');

  it('calls onFiles with { file, path } items when files are dropped', async () => {
    renderZone();
    const file = makeFile('sub01.vhdr');
    fireEvent.drop(getZone(), { dataTransfer: { files: [file] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    // a loose file's path is its name
    expect(onFiles.mock.calls[0][0]).toEqual([{ file, path: 'sub01.vhdr' }]);
  });

  it('does not call onFiles when a drop has no files', async () => {
    renderZone();
    fireEvent.drop(getZone(), { dataTransfer: { files: [] } });
    await settle();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('applies solid primary border while dragging over', () => {
    renderZone();
    fireEvent.dragOver(getZone());
    expect(getZone().className).toContain('border-solid');
    expect(getZone().className).toContain('border-primary');
  });

  it('keeps the solid border while dragging over the text inside the zone', () => {
    const zone = renderZone().container.firstChild;
    const label = screen.getByText('Drop EEG files');
    fireEvent.dragOver(zone);
    // Moving onto a child: the browser sends a dragleave for the zone, naming the child
    const leave = createEvent.dragLeave(zone);
    Object.defineProperty(leave, 'relatedTarget', { value: label });
    fireEvent(zone, leave);
    expect(zone).toHaveClass('border-solid', 'border-primary');
  });

  it('restores dashed border and default colour when drag leaves', () => {
    renderZone();
    fireEvent.dragOver(getZone());
    fireEvent.dragLeave(getZone());
    expect(getZone().className).toContain('border-dashed');
    expect(getZone().className).toContain('border-border');
  });
});

describe('FileDropZone — compact mode', () => {
  it('renders only the icon and label, omitting description and drag instructions', () => {
    renderZone({ compact: true, label: 'Drop additional files', description: 'Should not show' });
    expect(screen.getByText('Drop additional files')).toBeInTheDocument();
    expect(screen.queryByText('Should not show')).not.toBeInTheDocument();
    expect(screen.queryByText(/drag & drop/i)).not.toBeInTheDocument();
  });

  it('still calls onFiles when files are dropped', async () => {
    renderZone({ compact: true, label: 'Drop additional files' });
    const file = makeFile('sub01.vhdr');
    const zone = screen.getByText('Drop additional files').closest('div[class]');
    fireEvent.drop(zone, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
  });

  it('expands a dropped folder in compact mode too', async () => {
    renderZone({ compact: true, label: 'Drop additional files' });
    const zone = screen.getByText('Drop additional files').closest('div[class]');
    fireEvent.drop(zone, {
      dataTransfer: dropOf(dirEntry('sub-01', [fileEntry('sub-01/sub-01_electrodes.tsv')])),
    });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['sub-01_electrodes.tsv']);
  });
});

describe('FileDropZone — file input', () => {
  // The file input, not the folder input (which also has type="file")
  const getFileInput = (container) =>
    container.querySelector('input[type="file"]:not([webkitdirectory])');

  it('calls onFiles when files are selected via the file input', async () => {
    const { container } = renderZone();
    const file = makeFile('sub01.vhdr');
    fireEvent.change(getFileInput(container), { target: { files: [file] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
  });

  it('does not call onFiles when the file input change has no files', async () => {
    const { container } = renderZone();
    fireEvent.change(getFileInput(container), { target: { files: [] } });
    await settle();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('expands a zip picked with the file input', async () => {
    const { container } = renderZone();
    const zip = makeZipFile('package.zip', { 'eeg/rec.vhdr': 'header', 'eeg/rec.eeg': 'data' });
    fireEvent.change(getFileInput(container), { target: { files: [zip] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['rec.eeg', 'rec.vhdr']);
  });

  it('clicking the zone triggers the hidden file input', () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    renderZone();
    fireEvent.click(screen.getByText('Drop EEG files').closest('div[class]'));
    expect(clickSpy).toHaveBeenCalledOnce();
    // the file input, not the folder input
    expect(clickSpy.mock.contexts[0].hasAttribute('webkitdirectory')).toBe(false);
    clickSpy.mockRestore();
  });
});

describe('FileDropZone — folders and zips', () => {
  const getZone = () => screen.getByText('Drop EEG files').closest('div[class]');

  it('reads the entries of a drop synchronously, before the browser clears them', () => {
    renderZone();
    const getAsEntry = vi.fn(() => fileEntry('rec.vhdr'));
    fireEvent.drop(getZone(), {
      dataTransfer: { items: [{ kind: 'file', webkitGetAsEntry: getAsEntry }], files: [] },
    });
    // checked right after the event, without awaiting anything
    expect(getAsEntry).toHaveBeenCalled();
  });

  it('passes the files of a dropped folder, including subfolders, to onFiles in one call', async () => {
    renderZone();
    const folder = dirEntry('sub-01', [
      dirEntry('sub-01/eeg', [fileEntry('sub-01/eeg/rec.vhdr'), fileEntry('sub-01/eeg/rec.eeg')]),
      dirEntry('sub-01/anat', [fileEntry('sub-01/anat/T1w.nii.gz')]),
    ]);
    fireEvent.drop(getZone(), { dataTransfer: dropOf(folder) });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['T1w.nii.gz', 'rec.eeg', 'rec.vhdr']);
    // each with its path in the drop, which the BIDS index needs
    expect(receivedPaths()).toEqual([
      'sub-01/anat/T1w.nii.gz',
      'sub-01/eeg/rec.eeg',
      'sub-01/eeg/rec.vhdr',
    ]);
  });

  it('passes folders and loose files dropped together in one call', async () => {
    renderZone();
    const folder = dirEntry('eeg', [fileEntry('eeg/rec.edf')]);
    fireEvent.drop(getZone(), { dataTransfer: dropOf(folder, fileEntry('montage.mtg')) });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['montage.mtg', 'rec.edf']);
  });

  it('does not call onFiles for a folder with nothing but junk', async () => {
    renderZone();
    fireEvent.drop(getZone(), {
      dataTransfer: dropOf(dirEntry('empty', [fileEntry('empty/.DS_Store')])),
    });
    await settle();
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('passes the contents of a dropped zip instead of the zip itself', async () => {
    renderZone();
    const zip = makeZipFile('package.zip', { 'eeg/rec.vhdr': 'header', 'eeg/rec.eeg': 'data' });
    fireEvent.drop(getZone(), { dataTransfer: { files: [zip] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['rec.eeg', 'rec.vhdr']);
    expect(receivedPaths()).toEqual(['package.zip/eeg/rec.eeg', 'package.zip/eeg/rec.vhdr']);
  });

  it('shows an error naming a corrupt zip, and still passes the other files', async () => {
    renderZone();
    const broken = new File(['not a zip'], 'broken.zip');
    const file = makeFile('rec.edf');
    fireEvent.drop(getZone(), { dataTransfer: { files: [broken, file] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['rec.edf']);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('broken.zip'));
  });

  it('shows the error and does not call onFiles when the only zip is corrupt', async () => {
    renderZone();
    fireEvent.drop(getZone(), { dataTransfer: { files: [new File(['x'], 'broken.zip')] } });
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onFiles).not.toHaveBeenCalled();
  });
});

describe('FileDropZone — reading a large drop', () => {
  // A folder with two files, of which the second is only read once finish() is called
  const makeSlowFolder = () => {
    let finish;
    const slow = {
      ...fileEntry('study/rec.eeg'),
      file: (resolve) => {
        finish = () => resolve(makeFile('rec.eeg'));
      },
    };
    const folder = dirEntry('study', [fileEntry('study/rec.vhdr'), slow]);
    return { folder, finish: () => finish() };
  };
  const getSpinner = () => screen.findByTestId('drop-loading-spinner');

  it('shows a spinner with the progress instead of the instructions, until it is done', async () => {
    const { folder, finish } = makeSlowFolder();
    renderZone();
    fireEvent.drop(screen.getByText('Drop EEG files').parentElement, {
      dataTransfer: dropOf(folder),
    });
    await getSpinner();
    expect(screen.getByText('Reading files: 1 of 2')).toBeInTheDocument();
    expect(screen.queryByText('Drop EEG files')).not.toBeInTheDocument();

    finish();
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(await screen.findByText('Drop EEG files')).toBeInTheDocument();
    expect(screen.queryByTestId('drop-loading-spinner')).not.toBeInTheDocument();
  });

  it('shows the number of files found while the folder is still being listed', async () => {
    // Lists one file, then only finishes the next folder once finish() is called
    let finish;
    const readEntries = (resolve) => {
      finish = () => resolve([]);
    };
    const stuck = { ...dirEntry('study/b', []), createReader: () => ({ readEntries }) };
    renderZone();
    fireEvent.drop(screen.getByText('Drop EEG files').parentElement, {
      dataTransfer: dropOf(dirEntry('study', [fileEntry('study/rec.edf'), stuck])),
    });
    await getSpinner();
    expect(screen.getByText('Looking for files: 1 found')).toBeInTheDocument();
    finish(); // an unfinished read would block the zones of the next tests
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
  });

  it('keeps the children (status LEDs) of the compact zone next to the spinner', async () => {
    const { folder, finish } = makeSlowFolder();
    renderZone({ compact: true, children: <span>LEDs</span> });
    fireEvent.drop(screen.getByText('LEDs').parentElement, { dataTransfer: dropOf(folder) });
    await getSpinner();
    expect(screen.getByText('LEDs')).toBeInTheDocument();
    expect(screen.getByText('Reading files: 1 of 2')).toBeInTheDocument();
    finish();
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
  });

  it('ignores another drop and clicks while reading', async () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click');
    const { folder, finish } = makeSlowFolder();
    const { container } = renderZone();
    const zone = container.firstChild;
    fireEvent.drop(zone, { dataTransfer: dropOf(folder) });
    fireEvent.drop(zone, { dataTransfer: dropOf(fileEntry('other.edf')) });
    fireEvent.click(zone);
    expect(clickSpy).not.toHaveBeenCalled();
    clickSpy.mockRestore();

    await getSpinner();
    finish();
    await waitFor(() => expect(onFiles).toHaveBeenCalled());
    await settle();
    expect(onFiles).toHaveBeenCalledOnce();
    expect(receivedNames()).toEqual(['rec.eeg', 'rec.vhdr']);
  });

  it('ignores drops and clicks on the other zones too, until it is done', async () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click');
    const { folder, finish } = makeSlowFolder();
    const zone = renderZone().container.firstChild;
    const onOtherFiles = vi.fn();
    const other = renderZone({ onFiles: onOtherFiles }).container.firstChild;
    const otherDrop = { dataTransfer: dropOf(fileEntry('other.edf')) };

    fireEvent.drop(zone, { dataTransfer: dropOf(folder) });
    fireEvent.dragOver(other, otherDrop);
    expect(other.className).not.toContain('border-solid'); // not shown as a place to drop
    fireEvent.drop(other, otherDrop);
    fireEvent.click(other);
    fireEvent.click(within(other).getByRole('button', { name: /choose a folder/i }));
    expect(clickSpy).not.toHaveBeenCalled();
    clickSpy.mockRestore();

    await getSpinner();
    finish();
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    await settle();
    expect(onOtherFiles).not.toHaveBeenCalled();

    fireEvent.drop(other, otherDrop);
    await waitFor(() => expect(onOtherFiles).toHaveBeenCalledOnce());
  });

  it('has a solid primary border and a busy pointer from the drop until it is done', async () => {
    const { folder, finish } = makeSlowFolder();
    const zone = renderZone().container.firstChild;
    fireEvent.drop(zone, { dataTransfer: dropOf(folder) });
    // right away, before the spinner shows, and without the fill of dragging over
    expect(zone).toHaveClass('border-solid', 'border-primary', 'cursor-progress');
    expect(zone).not.toHaveClass('bg-primary/10');
    await getSpinner();
    expect(zone).toHaveClass('border-solid', 'border-primary', 'cursor-progress');

    finish();
    await waitFor(() => expect(zone).toHaveClass('border-dashed', 'cursor-pointer'));
  });

  it('dims the other zones while the spinner shows, but not the zone with the spinner', async () => {
    const { folder, finish } = makeSlowFolder();
    const zone = renderZone().container.firstChild;
    const other = renderZone().container.firstChild;

    fireEvent.drop(zone, { dataTransfer: dropOf(folder) });
    expect(other).not.toHaveClass('opacity-40'); // not yet: a small drop doesn't make it flash
    await getSpinner();
    expect(other).toHaveClass('opacity-40', 'cursor-not-allowed');
    expect(zone).not.toHaveClass('opacity-40');

    finish();
    await waitFor(() => expect(other).not.toHaveClass('opacity-40'));
    expect(other).toHaveClass('cursor-pointer');
    expect(zone).not.toHaveClass('opacity-40');
  });

  it('keeps the children (status LEDs) of a dimmed compact zone at full strength', async () => {
    const { folder, finish } = makeSlowFolder();
    const zone = renderZone().container.firstChild;
    renderZone({ compact: true, label: 'Drop more', children: <span>LEDs</span> });

    fireEvent.drop(zone, { dataTransfer: dropOf(folder) });
    await getSpinner();
    expect(screen.getByText('Drop more').closest('.opacity-40')).not.toBeNull();
    expect(screen.getByText('LEDs').closest('.opacity-40')).toBeNull();
    finish();
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
  });
});

describe('FileDropZone — choose a folder', () => {
  it('has a "choose a folder" button that opens the folder input, not the file input', () => {
    // Not mocked: the real click() sends a click event, which bubbles up from the input to the
    // zone. That's what made the zone open the file input as well.
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click');
    renderZone();
    fireEvent.click(screen.getByRole('button', { name: /choose a folder/i }));
    // once: the zone's own click (which opens the file input) must not fire as well
    expect(clickSpy).toHaveBeenCalledOnce();
    expect(clickSpy.mock.contexts[0].hasAttribute('webkitdirectory')).toBe(true);
    clickSpy.mockRestore();
  });

  it('calls onFiles with the files of the chosen folder', async () => {
    const { container } = renderZone();
    const folderInput = container.querySelector('input[webkitdirectory]');
    const vhdr = makeFile('rec.vhdr');
    const eeg = makeFile('rec.eeg');
    // The folder input sets webkitRelativePath; jsdom doesn't, so it's set by hand
    Object.defineProperty(vhdr, 'webkitRelativePath', { value: 'sub-01/eeg/rec.vhdr' });
    Object.defineProperty(eeg, 'webkitRelativePath', { value: 'sub-01/eeg/rec.eeg' });
    fireEvent.change(folderInput, { target: { files: [vhdr, eeg] } });
    await waitFor(() => expect(onFiles).toHaveBeenCalledOnce());
    expect(receivedNames()).toEqual(['rec.eeg', 'rec.vhdr']);
    expect(receivedPaths()).toEqual(['sub-01/eeg/rec.eeg', 'sub-01/eeg/rec.vhdr']);
  });
});
