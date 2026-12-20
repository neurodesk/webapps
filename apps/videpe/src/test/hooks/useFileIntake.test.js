import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import toast from 'react-hot-toast';
import { useFileIntake } from '@/hooks/useFileIntake';

vi.mock('react-hot-toast', () => {
  const toast = vi.fn();
  toast.success = vi.fn();
  toast.error = vi.fn();
  return { default: toast };
});

// A dropped file as the drop zones hand it on: the File plus its path in the drop
const item = (name, content = 'x', path = name) => ({ file: new File([content], name), path });
const names = (files) => files.map((f) => f.name);

// Renders the hook with spy handlers; `options` overrides the defaults (nothing loaded yet)
function setup(options = {}) {
  const handleEegFiles = vi.fn().mockResolvedValue(undefined);
  const loadImagingFiles = vi.fn().mockResolvedValue(undefined);
  const appendImagingFiles = vi.fn().mockResolvedValue(undefined);
  const appendImagingFilesRef = { current: appendImagingFiles };
  const handleMontageTemplate = vi.fn();
  const { result } = renderHook(() =>
    useFileIntake({
      isEegLoaded: false,
      isImagingLoaded: false,
      handleEegFiles,
      handleMontageTemplate,
      loadImagingFiles,
      appendImagingFilesRef,
      ...options,
    })
  );
  return {
    result, // for the state that changes after a drop (the selection screen's index)
    handleFiles: result.current.handleFiles,
    handleEegFiles,
    handleMontageTemplate,
    loadImagingFiles,
    appendImagingFiles,
  };
}

// The summary toast is the plain toast() call whose message starts with 'Files:'
const summaryToast = () => toast.mock.calls.find(([message]) => message.startsWith('Files:'))?.[0];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useFileIntake — routing', () => {
  it('sends EEG files to handleEegFiles and imaging files to loadImagingFiles', async () => {
    const { handleFiles, handleEegFiles, loadImagingFiles, appendImagingFiles } = setup();
    await handleFiles([item('rec.edf'), item('T1w.nii.gz')]);
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['rec.edf']);
    expect(names(loadImagingFiles.mock.calls[0][0])).toEqual(['T1w.nii.gz']);
    expect(appendImagingFiles).not.toHaveBeenCalled();
  });

  it('appends imaging files through the ref when imaging is already loaded', async () => {
    const { handleFiles, loadImagingFiles, appendImagingFiles } = setup({ isImagingLoaded: true });
    await handleFiles([item('T2w.nii.gz')]);
    expect(names(appendImagingFiles.mock.calls[0][0])).toEqual(['T2w.nii.gz']);
    expect(loadImagingFiles).not.toHaveBeenCalled();
  });

  it('sends an electrode .tsv with any name to handleEegFiles (recognised by its header)', async () => {
    const { handleFiles, handleEegFiles } = setup();
    await handleFiles([item('positions.tsv', 'name\tx\ty\tz\nFp1\t0\t0\t0\n')]);
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['positions.tsv']);
  });

  it('takes { file, path } items from the drop zones and hands the handlers plain Files', async () => {
    const { handleFiles, handleEegFiles, loadImagingFiles } = setup();
    const eeg = item('rec.edf', 'x', 'study/sub-01/eeg/rec.edf');
    const mri = item('T1w.nii.gz', 'x', 'study/sub-01/anat/T1w.nii.gz');
    await handleFiles([eeg, mri]);
    expect(handleEegFiles.mock.calls[0][0]).toEqual([eeg.file]);
    expect(loadImagingFiles.mock.calls[0][0]).toEqual([mri.file]);
  });

  it('does not call a handler for a group without files', async () => {
    const { handleFiles, handleEegFiles, loadImagingFiles } = setup();
    await handleFiles([item('notes.txt')]);
    expect(handleEegFiles).not.toHaveBeenCalled();
    expect(loadImagingFiles).not.toHaveBeenCalled();
  });
});

describe('useFileIntake — waiting for the handlers', () => {
  it('resolves only once the EEG and imaging handlers have finished', async () => {
    let finishEeg;
    let finishImaging;
    const handleEegFiles = vi.fn(() => new Promise((resolve) => (finishEeg = resolve)));
    const loadImagingFiles = vi.fn(() => new Promise((resolve) => (finishImaging = resolve)));
    const { handleFiles } = setup({ handleEegFiles, loadImagingFiles });

    let isDone = false;
    const done = handleFiles([item('rec.edf'), item('T1w.nii.gz')]).then(() => (isDone = true));
    await vi.waitFor(() => expect(handleEegFiles).toHaveBeenCalled());
    await vi.waitFor(() => expect(loadImagingFiles).toHaveBeenCalled());
    expect(isDone).toBe(false);

    finishEeg();
    finishImaging();
    await done;
    expect(isDone).toBe(true);
  });
});

describe('useFileIntake — a recording while one is loaded', () => {
  it('skips the recording with a toast, and still passes on its companion files', async () => {
    const { handleFiles, handleEegFiles } = setup({ isEegLoaded: true });
    await handleFiles([item('new.vhdr'), item('new.eeg'), item('cap.elc')]);
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['cap.elc']);
    const warning = toast.mock.calls.find(([message]) => message.includes('reset the EEG panel'));
    expect(warning[0]).toContain('new.vhdr');
    expect(warning[0]).toContain('new.eeg');
  });

  it('does not call handleEegFiles when only a recording was dropped', async () => {
    const { handleFiles, handleEegFiles } = setup({ isEegLoaded: true });
    await handleFiles([item('new.edf')]);
    expect(handleEegFiles).not.toHaveBeenCalled();
  });

  it('loads a recording normally while none is loaded', async () => {
    const { handleFiles, handleEegFiles } = setup({ isEegLoaded: false });
    await handleFiles([item('new.edf')]);
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['new.edf']);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('useFileIntake — BIDS selection screen', () => {
  // Two recordings of one subject: a choice, so the selection screen opens
  const TWO_RECORDINGS = [
    item('sub-01_task-rest_eeg.edf', 'x', 'study/sub-01/eeg/sub-01_task-rest_eeg.edf'),
    item('sub-01_task-sleep_eeg.edf', 'x', 'study/sub-01/eeg/sub-01_task-sleep_eeg.edf'),
    item('sub-01_T1w.nii.gz', 'x', 'study/sub-01/anat/sub-01_T1w.nii.gz'),
  ];

  it('holds a BIDS drop that offers a choice for the selection screen, loading nothing yet', async () => {
    const { result, handleEegFiles, loadImagingFiles } = setup();
    await act(() => result.current.handleFiles(TWO_RECORDINGS));
    expect(result.current.selectionScreen.index.recordings).toHaveLength(2);
    expect(handleEegFiles).not.toHaveBeenCalled();
    expect(loadImagingFiles).not.toHaveBeenCalled();
  });

  it('also opens it for loose files that compete, such as two recordings', async () => {
    const { result, handleEegFiles } = setup();
    await act(() => result.current.handleFiles([item('rest.edf'), item('sleep.edf')]));
    expect(result.current.selectionScreen.index.recordings).toHaveLength(2);
    expect(handleEegFiles).not.toHaveBeenCalled();
  });

  it('reads the scene files before the screen opens', async () => {
    const { result } = setup();
    const text = JSON.stringify({ videpe: 'scene', version: 1, name: 'Onset' });
    const path = 'study/derivatives/videpe/sub-01_desc-onset.videpe.json';
    await act(() =>
      result.current.handleFiles([
        ...TWO_RECORDINGS,
        item('sub-01_desc-onset.videpe.json', text, path),
      ])
    );
    expect(result.current.selectionScreen.index.scenes[0].content.name).toBe('Onset');
  });

  it('loads a BIDS drop without a choice straight away', async () => {
    const { result, handleEegFiles } = setup();
    await act(() => result.current.handleFiles(TWO_RECORDINGS.slice(1)));
    expect(result.current.selectionScreen).toBeNull();
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['sub-01_task-sleep_eeg.edf']);
  });

  it('loads the files picked in the screen through the usual routing, and closes it', async () => {
    const { result, handleEegFiles, loadImagingFiles } = setup();
    await act(() => result.current.handleFiles(TWO_RECORDINGS));
    await act(() => result.current.handleSelectionLoad([TWO_RECORDINGS[1], TWO_RECORDINGS[2]]));
    expect(result.current.selectionScreen).toBeNull();
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['sub-01_task-sleep_eeg.edf']);
    expect(names(loadImagingFiles.mock.calls[0][0])).toEqual(['sub-01_T1w.nii.gz']);
  });

  it("hands on the scene's imaging settings and montage template", async () => {
    const imaging = [
      { path: 'sub-01/anat/sub-01_T1w.nii.gz', settings: { opacity: 0.5 } },
      { path: 'sub-01/anat/sub-01_T2w.nii.gz', settings: {} }, // not picked
    ];
    const scene = { name: '', files: { imaging }, view: {} };
    const sceneImages = [{ files: [TWO_RECORDINGS[2].file], settings: { opacity: 0.5 } }];

    const fresh = setup();
    await act(() =>
      fresh.result.current.handleSelectionLoad(TWO_RECORDINGS.slice(1), scene, 'LongBipolar_10-20')
    );
    expect(fresh.handleMontageTemplate).toHaveBeenCalledWith('LongBipolar_10-20');
    expect(fresh.loadImagingFiles.mock.calls[0][1]).toEqual(sceneImages);

    const loaded = setup({ isImagingLoaded: true });
    await act(() =>
      loaded.result.current.handleSelectionLoad(TWO_RECORDINGS.slice(1), scene, null)
    );
    expect(loaded.handleMontageTemplate).not.toHaveBeenCalled();
    expect(loaded.appendImagingFiles.mock.calls[0][1]).toEqual(sceneImages);
  });

  describe("a scene's recording view", () => {
    const scene = {
      name: '',
      files: { recording: 'sub-01/eeg/sub-01_task-rest_eeg.edf', imaging: [] },
      view: { recording: { startTime: 40 } },
    };

    it('is kept for the recording it loads, until cleared', async () => {
      const { result, handleEegFiles } = setup();
      // set before the recording loads, so EegViewer starts with it
      handleEegFiles.mockImplementation(async () => true);
      await act(() => result.current.handleSelectionLoad(TWO_RECORDINGS.slice(0, 1), scene, null));
      expect(result.current.recordingView.startTime).toBe(40);
      act(() => result.current.clearRecordingView());
      expect(result.current.recordingView).toBeNull();
    });

    it('is dropped when the recording fails to load, or for a recording without a scene', async () => {
      const { result, handleEegFiles } = setup();
      handleEegFiles.mockResolvedValue(false);
      await act(() => result.current.handleSelectionLoad(TWO_RECORDINGS.slice(0, 1), scene, null));
      expect(result.current.recordingView).toBeNull();

      handleEegFiles.mockResolvedValue(true);
      await act(() => result.current.handleSelectionLoad(TWO_RECORDINGS.slice(0, 1), scene, null));
      await act(() => result.current.handleFiles([item('rec.edf')]));
      expect(result.current.recordingView).toBeNull();
    });

    it('is left alone by a recording that is skipped because one is loaded', async () => {
      const { result } = setup({ isEegLoaded: true });
      await act(() => result.current.handleSelectionLoad(TWO_RECORDINGS.slice(0, 1), scene, null));
      expect(result.current.recordingView).toBeNull();
    });
  });

  it("gives a scene's panel layout, a new one each time it's opened", async () => {
    const files = { recording: 'sub-01/eeg/sub-01_task-rest_eeg.edf', imaging: [] };
    const scene = { name: '', files, view: { maximizedPanel: 'eeg' } };
    const { result } = setup();
    expect(result.current.panelLayout).toBeNull();
    const loadScene = () => result.current.handleSelectionLoad(TWO_RECORDINGS, scene, null);
    await act(loadScene);
    const first = result.current.panelLayout;
    expect(first).toMatchObject({ maximized: 'left' });
    await act(loadScene);
    expect(result.current.panelLayout).not.toBe(first);
  });

  it("keeps a scene's imaging view, until other imaging files are loaded or it's cleared", async () => {
    const scene = { name: '', files: { imaging: [] }, view: { imaging: { sliceType: '3d' } } };
    const { result } = setup();
    const loadScene = () => result.current.handleSelectionLoad(TWO_RECORDINGS, scene, null);
    await act(loadScene);
    expect(result.current.imagingView).toEqual({ sliceType: '3d' });
    // An electrode file added later isn't imaging, so the view stays
    await act(() => result.current.handleFiles([item('positions.elc')]));
    expect(result.current.imagingView).toEqual({ sliceType: '3d' });
    await act(() => result.current.handleFiles([item('T2w.nii.gz')]));
    expect(result.current.imagingView).toBeNull();

    await act(loadScene);
    act(() => result.current.clearImagingView());
    expect(result.current.imagingView).toBeNull();
  });

  it('closes the screen without loading on cancel', async () => {
    const { result, handleEegFiles } = setup();
    await act(() => result.current.handleFiles(TWO_RECORDINGS));
    act(() => result.current.handleSelectionCancel());
    expect(result.current.selectionScreen).toBeNull();
    expect(handleEegFiles).not.toHaveBeenCalled();
  });
});

describe('useFileIntake — the last dropped folder', () => {
  const inStudy = (name, folder) => item(name, 'x', `study/sub-01/${folder}/${name}`);
  const FOLDER = [inStudy('rest.edf', 'eeg'), inStudy('sleep.edf', 'eeg')];
  // A selection as the screen hands it over; only passed back to the screen
  const SELECTION = { recording: 'rest' };

  it('can be opened again, with the selection that was loaded last', async () => {
    const { result } = setup();
    expect(result.current.hasFolder).toBe(false);
    await act(() => result.current.handleFiles(FOLDER));
    expect(result.current.hasFolder).toBe(true);
    expect(result.current.selectionScreen.initialSelection).toBeNull();
    const { index } = result.current.selectionScreen;

    await act(() => result.current.handleSelectionLoad(FOLDER.slice(0, 1), null, null, SELECTION));
    act(() => result.current.reopenFolder());
    expect(result.current.selectionScreen.index).toBe(index);
    expect(result.current.selectionScreen.initialSelection).toBe(SELECTION);
  });

  it('loads nothing on cancel, and can be opened again', async () => {
    const { result, handleEegFiles } = setup();
    await act(() => result.current.handleFiles(FOLDER));
    act(() => result.current.handleSelectionCancel());
    act(() => result.current.reopenFolder());
    act(() => result.current.handleSelectionCancel());
    expect(result.current.selectionScreen).toBeNull();
    expect(result.current.hasFolder).toBe(true);
    expect(handleEegFiles).not.toHaveBeenCalled();
  });

  it('loads from it once the reset by the caller has taken effect', async () => {
    const loaded = { isEegLoaded: false };
    const { result, handleEegFiles } = setup(loaded);
    await act(() => result.current.handleFiles(FOLDER));
    expect(result.current.selectionScreen.isReopened).toBe(false);
    loaded.isEegLoaded = true; // seen from the next render on
    act(() => result.current.reopenFolder());
    expect(result.current.selectionScreen.isReopened).toBe(true);

    await act(() => {
      loaded.isEegLoaded = false; // the reset
      return result.current.handleSelectionLoad(FOLDER.slice(1), null, null, SELECTION);
    });
    // Not skipped as "already loaded"
    await vi.waitFor(() => expect(handleEegFiles).toHaveBeenCalledOnce());
    expect(names(handleEegFiles.mock.calls[0][0])).toEqual(['sleep.edf']);
  });

  it('is replaced by another folder, and forgotten for one without a choice', async () => {
    const { result } = setup();
    const inOther = (name) => item(name, 'x', `other/${name}`);
    await act(() => result.current.handleFiles(FOLDER));
    await act(() => result.current.handleFiles([inOther('a.edf'), inOther('b.edf')]));
    act(() => result.current.handleSelectionCancel());
    act(() => result.current.reopenFolder());
    expect(result.current.selectionScreen.index.recordings[0].items[0].path).toBe('other/a.edf');
    act(() => result.current.handleSelectionCancel());

    await act(() => result.current.handleFiles([inOther('a.edf')]));
    expect(result.current.hasFolder).toBe(false);
  });

  it('is kept when loose files are dropped, also when those open the screen', async () => {
    const { result } = setup();
    await act(() => result.current.handleFiles(FOLDER));
    const { index } = result.current.selectionScreen;
    await act(() => result.current.handleFiles([item('T1w.nii')]));
    await act(() => result.current.handleFiles([item('a.edf'), item('b.edf')]));
    await act(() => result.current.handleSelectionLoad([item('a.edf')], null, null, SELECTION));
    act(() => result.current.reopenFolder());
    expect(result.current.selectionScreen.index).toBe(index);
    expect(result.current.selectionScreen.initialSelection).toBeNull();
  });
});

describe('useFileIntake — summary toast', () => {
  it('lists where the files went for a drop that goes to more than one place', async () => {
    const { handleFiles } = setup();
    await handleFiles([
      item('rec.vhdr'),
      item('rec.eeg'),
      item('T1w.nii.gz'),
      item('rec.vmrk'),
      item('README'),
    ]);
    const summary = summaryToast();
    expect(summary).toContain('EEG: 2');
    expect(summary).toContain('Neuroimaging: 1');
    expect(summary).toContain('Skipped: 2');
  });

  it('leaves out the groups without files', async () => {
    const { handleFiles } = setup();
    await handleFiles([item('T1w.nii.gz'), item('README')]);
    const summary = summaryToast();
    expect(summary).not.toContain('EEG');
    expect(summary).not.toMatch(/\n\n/); // no blank lines for the missing group
  });

  it('shows no summary when every file goes to one viewer (that viewer shows its own toast)', async () => {
    const { handleFiles } = setup();
    await handleFiles([item('T1w.nii.gz'), item('T2w.nii.gz')]);
    expect(summaryToast()).toBeUndefined();
  });

  it('shows a summary when nothing in the drop could be opened', async () => {
    const { handleFiles } = setup();
    await handleFiles([item('report.pdf')]);
    expect(summaryToast()).toContain('Skipped: 1');
  });
});

describe('useFileIntake — file paths (for saving a scene)', () => {
  it("gives a dropped file's path in its dataset, or its name when it isn't from a drop", async () => {
    const { result, handleFiles } = setup();
    const image = item('sub-01_T1w.nii', 'x', 'study/sub-01/anat/sub-01_T1w.nii');
    await act(() => handleFiles([image]));
    expect(result.current.getFilePath(image.file)).toBe('sub-01/anat/sub-01_T1w.nii');
    expect(result.current.getFilePath(new File(['x'], 'cap.elc'))).toBe('cap.elc');
  });
});

describe('useFileIntake — a scene file without its data', () => {
  it('tells to drop the folder with the data too, and loads nothing', async () => {
    const { result, handleEegFiles, loadImagingFiles } = setup();
    await act(() => result.current.handleFiles([item('onset.videpe.json', '{}')]));
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/folder/i),
      expect.anything()
    );
    expect(result.current.selectionScreen).toBeNull();
    expect(handleEegFiles).not.toHaveBeenCalled();
    expect(loadImagingFiles).not.toHaveBeenCalled();
  });
});
