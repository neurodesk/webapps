import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEegFileIntake } from '@/hooks/useEegFileIntake';
import { detectAndLoadEEG } from '@/loaders/eegFormatRegistry';
import { EEG_LOADING_TOAST_ID } from '@/utils/eegViewerUtils';

// Covers what handleEegFiles resolves to — `true` only when an EEG recording was loaded
// (setEeg called) — which callers that wait for EegViewer to render rely on (see
// useShanoirData): when no recording is set, the viewer never appears, so they must not wait.

vi.mock('react-hot-toast', () => {
  const toast = vi.fn();
  toast.success = vi.fn();
  toast.error = vi.fn();
  toast.loading = vi.fn();
  return { default: toast };
});

// Format detection/validation stays real; only the actual file parsing is stubbed,
// so these tests don't need valid BrainVision file contents.
vi.mock('@/loaders/eegFormatRegistry', async (importOriginal) => ({
  ...(await importOriginal()),
  detectAndLoadEEG: vi.fn(),
}));

const PARSED_EEG = { channelNames: ['Fp1', 'Fp2'], fs: 250, tMax: 10, getChunk: vi.fn() };

const file = (name, content = 'x') => new File([content], name);

function setup() {
  const setEeg = vi.fn();
  const setIsLoading = vi.fn();
  const onInverseSolutionFile = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => useEegFileIntake({ setEeg, setIsLoading, onInverseSolutionFile }));
  // Runs handleEegFiles inside act() and returns what it resolved to
  const drop = async (...files) => {
    let result;
    await act(async () => {
      result = await hook.result.current.handleEegFiles(files);
    });
    return result;
  };
  return { hook, drop, setEeg, setIsLoading, onInverseSolutionFile };
}

describe('useEegFileIntake › handleEegFiles result', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    detectAndLoadEEG.mockResolvedValue(PARSED_EEG);
  });

  it('resolves to true and sets the recording when a complete BrainVision set is dropped', async () => {
    const { drop, setEeg } = setup();
    expect(await drop(file('rec.vhdr'), file('rec.eeg'))).toBe(true);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
  });

  it('resolves to true and sets the recording when a single EDF file is dropped', async () => {
    const { drop, setEeg } = setup();
    expect(await drop(file('rec.edf'))).toBe(true);
    expect(detectAndLoadEEG).toHaveBeenCalledWith([expect.objectContaining({ name: 'rec.edf' })]);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
  });

  it('clears pending files of another format when a new recording is dropped, and says so', async () => {
    const toast = (await import('react-hot-toast')).default;
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('rec.vhdr'))).toBe(false); // incomplete BrainVision: held as pending

    // the newest drop wins: the pending .vhdr can't be part of an EDF recording
    expect(await drop(file('rec.edf'))).toBe(true);
    expect(detectAndLoadEEG).toHaveBeenCalledWith([expect.objectContaining({ name: 'rec.edf' })]);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
    expect(hook.result.current.pendingEegFiles).toEqual([]);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('rec.vhdr'), expect.anything());
  });

  it('ignores the recording files of a drop that mixes formats, and says so', async () => {
    const toast = (await import('react-hot-toast')).default;
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('rec.vhdr'))).toBe(false); // held as pending

    // .eeg + .edf in one drop: it's unclear which recording is meant
    expect(await drop(file('rec.eeg'), file('other.edf'))).toBe(false);
    expect(detectAndLoadEEG).not.toHaveBeenCalled();
    expect(setEeg).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/one recording at a time/i));
    // the earlier pending file is left as it was
    expect(hook.result.current.pendingEegFiles.map((f) => f.name)).toEqual(['rec.vhdr']);
  });

  it('still handles electrode positions in a drop whose recording files mix formats', async () => {
    const { hook, drop } = setup();
    const tsv = 'name\tx\ty\tz\nFp1\t-29\t84\t-7\n';
    await drop(file('rec.vhdr'), file('rec.edf'), file('sub-01_electrodes.tsv', tsv));
    expect(hook.result.current.customElectrodes).toHaveLength(1);
  });

  it('resolves to true when the set is completed by a second drop', async () => {
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('rec.vhdr'))).toBe(false); // incomplete: held as pending
    expect(setEeg).not.toHaveBeenCalled();
    expect(hook.result.current.pendingEegFiles).toHaveLength(1);

    expect(await drop(file('rec.eeg'))).toBe(true);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
  });

  it('resolves to false when the files are incomplete, and leaves a hint', async () => {
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('rec.eeg'))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
    expect(hook.result.current.eegHint).toMatch(/\.vhdr/);
  });

  it('resolves to false when the header and data names do not match', async () => {
    const { drop, setEeg } = setup();
    expect(await drop(file('a.vhdr'), file('b.eeg'))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
    expect(detectAndLoadEEG).not.toHaveBeenCalled();
  });

  it('resolves to true when base names differ but the .vhdr DataFile names the .eeg file', async () => {
    const { drop, setEeg } = setup();
    const vhdr = file('test_units.vhdr', '[Common Infos]\nDataFile=test.eeg\n');
    const eeg = file('test.eeg');
    expect(await drop(vhdr, eeg)).toBe(true);
    expect(detectAndLoadEEG).toHaveBeenCalledWith([vhdr, eeg]);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
  });

  it('resolves to false, with an error toast, when parsing the recording fails', async () => {
    const toast = (await import('react-hot-toast')).default;
    detectAndLoadEEG.mockRejectedValue(new Error('corrupt header'));
    const { drop, setEeg, setIsLoading } = setup();

    expect(await drop(file('rec.vhdr'), file('rec.eeg'))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
    // the error replaces the loading toast, rather than appearing next to it
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('corrupt header'), {
      id: EEG_LOADING_TOAST_ID,
    });
    expect(setIsLoading).toHaveBeenLastCalledWith(false); // loading state is released
  });

  it('shows the EEG loading toast as soon as a complete recording starts loading, before the viewer mounts', async () => {
    // reading a large recording's header can take seconds (e.g. indexing an XDF file); the
    // viewer only shows its own loading toast after that, so the intake shows it from the drop,
    // under the same id, for the viewer to take over
    const toast = (await import('react-hot-toast')).default;
    let finishLoading;
    detectAndLoadEEG.mockReturnValue(new Promise((resolve) => (finishLoading = resolve)));
    const { hook } = setup();

    let dropped;
    act(() => {
      dropped = hook.result.current.handleEegFiles([file('rec.xdf')]);
    });
    expect(toast.loading).toHaveBeenCalledWith(expect.stringMatching(/loading eeg/i), {
      id: EEG_LOADING_TOAST_ID,
    });

    await act(async () => {
      finishLoading(PARSED_EEG);
      await dropped;
    });
  });

  it('shows no loading toast while a recording is still missing files', async () => {
    const toast = (await import('react-hot-toast')).default;
    const { drop } = setup();
    expect(await drop(file('rec.vhdr'))).toBe(false);
    expect(toast.loading).not.toHaveBeenCalled();
  });

  it('resolves to false when the recording has duplicate channel names', async () => {
    detectAndLoadEEG.mockResolvedValue({ ...PARSED_EEG, channelNames: ['Fp1', 'Fp1'] });
    const { drop, setEeg } = setup();
    expect(await drop(file('rec.vhdr'), file('rec.eeg'))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
  });

  it('resolves to false when only electrode positions are dropped', async () => {
    const { drop, setEeg } = setup();
    const tsv = 'name\tx\ty\tz\nFp1\t-29\t84\t-7\n';
    expect(await drop(file('sub-01_electrodes.tsv', tsv))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
    expect(detectAndLoadEEG).not.toHaveBeenCalled();
  });

  it('resolves to false when only an inverse solution is dropped', async () => {
    const { drop, setEeg, onInverseSolutionFile } = setup();
    expect(await drop(file('sub-01_inversefilters.mat'))).toBe(false);
    expect(onInverseSolutionFile).toHaveBeenCalledTimes(1); // still routed to its handler
    expect(setEeg).not.toHaveBeenCalled();
  });

  it('resolves to false for files that belong to no EEG format', async () => {
    const { drop, setEeg } = setup();
    expect(await drop(file('T1w.nii.gz'))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
  });

  it('resolves to true when a recording is dropped together with electrode positions', async () => {
    const { drop, setEeg } = setup();
    const tsv = 'name\tx\ty\tz\nFp1\t-29\t84\t-7\n';
    expect(await drop(file('rec.vhdr'), file('rec.eeg'), file('sub-01_electrodes.tsv', tsv))).toBe(
      true
    );
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
  });
});

describe('useEegFileIntake › montage files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    detectAndLoadEEG.mockResolvedValue(PARSED_EEG);
  });

  const MTG = `<!DOCTYPE AnyWaveMontage>
<Montage>
	<Channel name="Fp2">
		<type>EEG</type>
		<reference>Fp1</reference>
		<color></color>
	</Channel>
</Montage>`;

  it('parses a dropped .mtg file into droppedMontage, without treating it as a recording', async () => {
    const toast = (await import('react-hot-toast')).default;
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('my_montage.mtg', MTG))).toBe(false);
    expect(setEeg).not.toHaveBeenCalled();
    expect(detectAndLoadEEG).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled(); // not rejected as unsupported
    expect(hook.result.current.droppedMontage).toMatchObject({
      fileName: 'my_montage.mtg',
      rows: [expect.objectContaining({ channel: 'Fp2', reference: 'Fp1' })],
      channelTypes: { Fp2: 'eeg' },
    });
  });

  it('keeps the montage when dropped together with a recording', async () => {
    const { hook, drop, setEeg } = setup();
    expect(await drop(file('rec.edf'), file('my_montage.mtg', MTG))).toBe(true);
    expect(setEeg).toHaveBeenCalledWith(PARSED_EEG);
    expect(hook.result.current.droppedMontage?.fileName).toBe('my_montage.mtg');
  });

  it('shows an error toast and keeps the previous montage when the file is not a valid montage', async () => {
    const toast = (await import('react-hot-toast')).default;
    const { hook, drop } = setup();
    await drop(file('good.mtg', MTG));
    await drop(file('bad.mtg', 'not a montage'));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/montage/i));
    expect(hook.result.current.droppedMontage?.fileName).toBe('good.mtg');
  });

  it('takes a bundled montage template by its id, replacing a dropped montage', async () => {
    const { hook, drop } = setup();
    await drop(file('my_montage.mtg', MTG));
    act(() => hook.result.current.handleMontageTemplate('LongBipolar_10-20'));
    expect(hook.result.current.droppedMontage).toEqual({ templateId: 'LongBipolar_10-20' });
  });

  it('clears the montage on resetIntake', async () => {
    const { hook, drop } = setup();
    await drop(file('my_montage.mtg', MTG));
    act(() => hook.result.current.resetIntake());
    expect(hook.result.current.droppedMontage).toBeNull();
  });
});

describe('useEegFileIntake › loaded files (for saving a scene)', () => {
  it("keeps the recording's header file and the electrode file, until a reset", async () => {
    detectAndLoadEEG.mockResolvedValue(PARSED_EEG);
    const { hook, drop } = setup();
    const header = file('rec.vhdr');
    const electrodes = file('cap_electrodes.tsv', 'name\tx\ty\tz\nFp1\t1\t2\t3\n');
    await drop(file('rec.eeg'), header, electrodes);
    expect(hook.result.current.recordingFile).toBe(header);
    expect(hook.result.current.customElecPosFile).toBe(electrodes);
    expect(hook.result.current.customElecPosFileName).toBe('cap_electrodes');

    act(() => hook.result.current.resetIntake());
    expect(hook.result.current.recordingFile).toBeNull();
    expect(hook.result.current.customElecPosFile).toBeNull();
  });

  it('has no recording file when it failed to load', async () => {
    detectAndLoadEEG.mockRejectedValue(new Error('broken'));
    const { hook, drop } = setup();
    await drop(file('rec.edf'));
    expect(hook.result.current.recordingFile).toBeNull();
  });
});
