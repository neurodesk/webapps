import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { PatientView } from '@/pages/PatientView';

const renderPatientView = () =>
  render(
    <MemoryRouter>
      <PatientView />
    </MemoryRouter>
  );
import toast from 'react-hot-toast';
import { Niivue, DRAG_MODE } from '@niivue/niivue';
import { dicomLoader } from '@niivue/dicom-loader';
import { checkEegFiles, detectAndLoadEEG } from '@/loaders/eegFormatRegistry';
import { parseInverseSolutionFieldtrip } from '@/loaders/parseInverseSolutionFieldtrip';
import { electricalSourceImaging } from '@/utils/electricalSourceImagingUtils';
import { FileDropZone } from '@/components/FileDropZone';
import { computeAzimuthElevation, NII_LOADING_TOAST_ID } from '@/utils/NiiViewer.utils';
import { NiiViewer } from '@/components/NiiViewer';
import { downloadTextFile } from '@/utils/fileDownload';
import { EegViewer } from '@/components/EegViewer';
import { ShanoirSessionContext } from '@/shanoir/ShanoirSessionContext';
import { HostAppSessionContext } from '@/hostApp/HostAppSessionContext';

// toast(...) itself must be callable (used for plain info toasts), with toast.promise
// just running and returning the promise, and toast.error a no-op.
vi.mock('react-hot-toast', () => {
  const toastFn = vi.fn();
  toastFn.promise = vi.fn().mockImplementation((p) => p);
  toastFn.error = vi.fn();
  toastFn.loading = vi.fn();
  toastFn.success = vi.fn();
  toastFn.dismiss = vi.fn();
  return { default: toastFn };
});

vi.mock('@/utils/fileDownload', () => ({ downloadTextFile: vi.fn() }));

vi.mock('@/loaders/eegFormatRegistry', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual, // preserves ELEC_POS_EXTENSIONS, INV_SOLUTIONS_EXTENSIONS, etc.
    checkEegFiles: vi.fn(),
    detectAndLoadEEG: vi.fn(),
  };
});

vi.mock('@/components/EegViewer', () => ({
  EegViewer: vi.fn(
    ({
      customElectrodes,
      customElecPosFileName,
      inverseSolutionFileName,
      onElectrodeSnapshotChange,
      onChannelSnapshotChange,
      onChannelTypesChange,
      onFiles,
      onTopoNvReady,
      onTopoHasContentChange,
      electrodeRenderEnabled,
      onElectrodeRenderChange,
      esiEnabled,
      onEsiEnabledChange,
      onChannelPositionClick,
    }) => (
      <div data-testid="eeg-viewer">
        <span data-testid="eeg-custom-electrodes-count">{customElectrodes?.length ?? 0}</span>
        <span data-testid="eeg-custom-filename">{customElecPosFileName ?? ''}</span>
        <span data-testid="eeg-inverse-solution-filename">{inverseSolutionFileName ?? ''}</span>
        <span data-testid="eeg-electrode-render-enabled">{String(electrodeRenderEnabled)}</span>
        <span data-testid="eeg-esi-enabled">{String(esiEnabled)}</span>
        {/* Simulates clicking the 3D electrode-render toggle button in EegViewer's panel */}
        <button
          type="button"
          data-testid="enable-electrode-render"
          onClick={() => onElectrodeRenderChange?.(true)}
        >
          enable-electrode-render
        </button>
        <button
          type="button"
          data-testid="disable-electrode-render"
          onClick={() => onElectrodeRenderChange?.(false)}
        >
          disable-electrode-render
        </button>
        {/* Simulates clicking the ESI toggle button in EegViewer's panel */}
        <button type="button" data-testid="enable-esi" onClick={() => onEsiEnabledChange?.(true)}>
          enable-esi
        </button>
        <button type="button" data-testid="disable-esi" onClick={() => onEsiEnabledChange?.(false)}>
          disable-esi
        </button>
        {/* Simulates EegViewer reporting live intracranial electrode/voltage state, the way it
          would after detecting an intracranial recording and matching a position file. */}
        <button
          type="button"
          data-testid="trigger-intracranial-change"
          onClick={() =>
            onElectrodeSnapshotChange?.({
              isIntracranial: true,
              matched: [
                { channelIdx: 0, name: 'B1', pos: { label: 'B1', x: 0, y: 0, z: 0 }, type: 'seeg' },
              ],
              voltages: [5],
            })
          }
        >
          trigger
        </button>
        {/* Simulates EegViewer reporting a per-click channel snapshot, the way it would
            after the user clicks a point on the EEG plot. */}
        <button
          type="button"
          data-testid="trigger-channel-snapshot"
          onClick={() =>
            onChannelSnapshotChange?.({
              isIntracranial: false,
              channelNames: ['1', '2'],
              voltages: [1, 2],
              timepoint: 42.5,
            })
          }
        >
          trigger-channel-snapshot
        </button>
        {/* Simulates EegViewer reporting channelTypes independent of any plot click (real
            EegViewer does this via its own onChannelTypesChange effect on every montage-
            editor edit) — channel "1" (one of the default parseInverseSolutionFieldtrip
            mock's inverseSolutionChannelNames, ['1','2']) is itself typed SEEG here, the
            scenario findNonEegChannelsAmongNeeded/the ESI toast and LED now check. */}
        <button
          type="button"
          data-testid="trigger-channel-types-seeg"
          onClick={() => onChannelTypesChange?.(['seeg', 'eeg'])}
        >
          trigger-channel-types-seeg
        </button>
        {/* Same as above, but channel "1" (one of the default parseInverseSolutionFieldtrip
            mock's inverseSolutionChannelNames, ['1','2']) is itself typed SEEG — the scenario
            findNonEegChannelsAmongNeeded/the ESI toast now checks, scoped to just the
            channels the model needs rather than the recording's overall majority type. */}
        <button
          type="button"
          data-testid="trigger-channel-snapshot-seeg"
          onClick={() =>
            onChannelSnapshotChange?.({
              isIntracranial: false,
              channelNames: ['1', '2'],
              channelTypes: ['seeg', 'eeg'],
              voltages: [5, 6],
            })
          }
        >
          trigger-channel-snapshot-seeg
        </button>
        {/* Simulates dropping a file on EegViewer's own persistent dropzone — unlike the
            initial "Drop EEG files" dropzone (which unmounts once EEG is loaded, freezing
            its onFiles closure), this prop is passed fresh on every PatientView re-render,
            so it's the only way to exercise channelSnapshot-dependent behaviour in the
            inverse-solution handling after the channel snapshot has changed post-load. */}
        <button
          type="button"
          data-testid="trigger-inverse-solution-file"
          onClick={() =>
            onFiles?.([
              {
                file: new File([''], 'sub-19_inversefilters.mat'),
                path: 'sub-19_inversefilters.mat',
              },
            ])
          }
        >
          trigger-inverse-solution-file
        </button>
        {/* Simulates EegViewer reporting the loss of intracranial data on switching to EEG
            mode (isIntracranial: false) — mirrors how real auto-detection would report it,
            as opposed to trigger-intracranial-change above which only ever reports true. */}
        <button
          type="button"
          data-testid="trigger-intracranial-clear"
          onClick={() =>
            onElectrodeSnapshotChange?.({ isIntracranial: false, matched: [], voltages: [] })
          }
        >
          trigger-intracranial-clear
        </button>
        {/* Simulates EegTopoViewer's NiiVue canvas attaching (real EegViewer forwards this
            from EegTopoViewer's onTopoNvReady prop once mounted) */}
        <button type="button" data-testid="trigger-topo-nv-ready" onClick={() => onTopoNvReady?.()}>
          trigger-topo-nv-ready
        </button>
        {/* Simulates the topography mesh appearing/disappearing — e.g. the topo window being
            opened/closed, or an electrode file being loaded/cleared. */}
        <button
          type="button"
          data-testid="trigger-topo-has-content"
          onClick={() => onTopoHasContentChange?.(true)}
        >
          trigger-topo-has-content
        </button>
        <button
          type="button"
          data-testid="trigger-topo-no-content"
          onClick={() => onTopoHasContentChange?.(false)}
        >
          trigger-topo-no-content
        </button>
        {/* Simulates clicking a channel label whose electrode has a matched position — real
            EegViewer sends that electrode's crosshair position plus a fresh clickId. */}
        <button
          type="button"
          data-testid="trigger-channel-position-click"
          onClick={() => onChannelPositionClick?.({ pos: { x: -50, y: -20, z: 20 }, clickId: 1 })}
        >
          trigger-channel-position-click
        </button>
      </div>
    )
  ),
}));
vi.mock('@/components/NiiViewer', () => ({
  NiiViewer: vi.fn(
    ({
      layers,
      onHasContentChange,
      onHas3DExtentChange,
      onNiiNvReady,
      onElectrodeLayerDismissed,
      onLoadError,
    }) => (
      <div data-testid="nii-viewer">
        {/* Simulates NiiViewer reporting that it holds layers loaded straight into its own
          internal dropzone — layers PatientView has no other visibility into (they never
          touch the `layers`/electrodeLayer/esiLayer props). */}
        <button
          type="button"
          data-testid="trigger-nii-has-content"
          onClick={() => onHasContentChange?.(true)}
        >
          trigger-nii-has-content
        </button>
        {/* Simulates real NiiViewer/useLayerLoader reporting that every layer passed via the
          `layers` prop failed to load (e.g. an unsupported/corrupt file) — PatientView uses
          this to drop the failed layers back out of its own `layers` state so the panel
          reverts to the dropzone instead of staying stuck on a broken, permanently-mounted
          NiiViewer. */}
        <button
          type="button"
          data-testid="trigger-nii-load-error"
          onClick={() => onLoadError?.(new Set((layers ?? []).map((l) => l.url)))}
        >
          trigger-nii-load-error
        </button>
        {/* Simulates the user deleting the electrode-connectome card from NiiViewer's layer
          list — real NiiViewer calls this from handleDeleteLayer so PatientView can flip
          the 3D electrode-render toggle back off. */}
        <button
          type="button"
          data-testid="trigger-electrode-layer-dismissed"
          onClick={() => onElectrodeLayerDismissed?.()}
        >
          trigger-electrode-layer-dismissed
        </button>
        {/* Simulates NiiViewer's NiiVue canvas attaching */}
        <button type="button" data-testid="trigger-nii-nv-ready" onClick={() => onNiiNvReady?.()}>
          trigger-nii-nv-ready
        </button>
        {/* Simulates NiiViewer reporting whether its 3D scene has a usable spatial extent —
          true once a volume/mesh is present, false when only connectome layers remain (e.g.
          after resetting the imaging panel down to just an ESI connectome). */}
        <button
          type="button"
          data-testid="trigger-nii-has-3d-extent"
          onClick={() => onHas3DExtentChange?.(true)}
        >
          trigger-nii-has-3d-extent
        </button>
        <button
          type="button"
          data-testid="trigger-nii-no-3d-extent"
          onClick={() => onHas3DExtentChange?.(false)}
        >
          trigger-nii-no-3d-extent
        </button>
      </div>
    )
  ),
}));
vi.mock('@/components/FileDropZone', () => ({ FileDropZone: vi.fn(() => null) }));

// PatientView constructs two real Niivue instances itself (nvRef_niiviewer/nvRef_eegtopo) to
// link their 3D rotation via broadcastTo — mock just the class so its calls can be inspected
// without a real WebGL context, while keeping every other export real: NiiViewer.utils'
// filesToLayers (used below) depends on the real isMeshExt, and other modules imported
// transitively depend on SLICE_TYPE/NVImage/etc.
vi.mock('@niivue/niivue', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Niivue: vi.fn().mockImplementation(function () {
      return { broadcastTo: vi.fn(), setRenderAzimuthElevation: vi.fn(), setScale: vi.fn() };
    }),
  };
});

// @niivue/dcm2niix (dicomLoader's WASM/worker dependency) doesn't load under jsdom, so it's
// mocked here too — dropping a .dcm file exercises this instead of the real dcm2niix.
vi.mock('@niivue/dicom-loader', () => ({
  dicomLoader: vi.fn(),
}));

vi.mock('@/loaders/parseInverseSolutionFieldtrip', () => ({
  parseInverseSolutionFieldtrip: vi.fn().mockResolvedValue({
    format: 'FieldTrip',
    flatSourceFilters: new Float64Array([1, 0, 0, 1, 0, 0]),
    insideSourcePositions: [[-5, 15, 10]],
    nInsideSources: 1,
    nChannels: 2,
    inverseSolutionChannelNames: ['1', '2'],
    sourcePositions: [[-5, 15, 10]],
    insideMask: [1],
    indicesInsideSources: [0],
  }),
}));
vi.mock('@/components/ThemeToggle', () => ({ ThemeToggle: () => null }));
// Stubbed with a marker so the header test below can see it rendered under the ThemeToggle
vi.mock('@/components/ColorBlindToggle', () => ({
  ColorBlindToggle: () => <div data-testid="colorblind-toggle" />,
}));

// electricalSourceImaging's own computation is covered by its dedicated unit tests
// (electricalSourceImagingUtils.test.js) — stub it here so PatientView's montage-gating
// logic can be tested in isolation from the fixture's grid/affine data.
// matchChannelsToInverseSolution/matchVoltagesToInverseSolution stay real (pure string
// matching, no heavy fixture needed) — only the fixture-heavy electricalSourceImaging is
// mocked.
vi.mock('@/utils/electricalSourceImagingUtils', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    electricalSourceImaging: vi.fn(),
  };
});

const makeFile = (name) => new File([''], name);

// A drop zone hands on { file, path } items; a loose file's path is its name
const asDropItems = (files) => files.map((file) => ({ file, path: file.name }));

// Returns the onFiles prop from the most recent render of the EEG drop zone, taking plain Files
// (wrapped as the zone would)
const getEegOnFiles = () => {
  const calls = FileDropZone.mock.calls.filter(([p]) => p.label === 'Drop EEG files');
  const onFiles = calls.at(-1)[0].onFiles;
  return (files) => onFiles(asDropItems(files));
};

// Returns the onFiles prop from the most recent render of the imaging drop zone, taking plain
// Files (wrapped as the zone would)
const getImagingOnFiles = () => {
  const calls = FileDropZone.mock.calls.filter(([p]) => p.label === 'Drop imaging files');
  const onFiles = calls.at(-1)[0].onFiles;
  return (files) => onFiles(asDropItems(files));
};

// Shared Neurodesk example/input selector and Reset button in the workspace banner.
const getExampleSelect = () => screen.getByRole('combobox', { name: 'Input' });
const getResetButton = () => screen.getByRole('button', { name: /^reset$/i });

describe('PatientView — NiiVue instances', () => {
  beforeEach(() => {
    Niivue.mockClear();
  });

  it('makes a right-drag zoom the slices (slicer3D) in the Neuroimaging viewer', () => {
    renderPatientView();
    // first instance: NiiViewer (created before the topography's, see PatientView)
    expect(Niivue.mock.calls[0][0]).toEqual(
      expect.objectContaining({ dragMode: DRAG_MODE.slicer3D })
    );
  });

  it("leaves the topography viewer's drag mode at NiiVue's default (3D render only, scroll zooms)", () => {
    renderPatientView();
    expect(Niivue.mock.calls[1][0]).not.toHaveProperty('dragMode');
  });
});

describe('PatientView — header', () => {
  it('renders the app-wide colorblind toggle in the header', () => {
    renderPatientView();
    expect(screen.getByTestId('colorblind-toggle')).toBeInTheDocument();
  });
});

describe('PatientView — collapsible banner', () => {
  // The slim strip's title, shown while the banner is collapsed
  const stripTitle = () => screen.getByTestId('banner-strip-title');

  it('starts expanded, with a collapse button', () => {
    renderPatientView();
    const button = screen.getByRole('button', { name: 'Collapse banner' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(getExampleSelect()).toBeInTheDocument();
    expect(stripTitle()).toHaveAttribute('aria-hidden', 'true');
  });

  it('collapses to a slim strip with the VIDEPE title', async () => {
    renderPatientView();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse banner' }));

    const button = screen.getByRole('button', { name: 'Expand banner' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    // the banner's content is hidden from screen readers and Tab while collapsed
    expect(screen.queryByRole('combobox', { name: 'Input' })).toBeNull();
    expect(
      screen.getByRole('combobox', { name: 'Input', hidden: true }).closest('[inert]')
    ).not.toBeNull();
    expect(stripTitle()).toHaveTextContent('VIDEPE');
    expect(stripTitle()).not.toHaveAttribute('aria-hidden', 'true');
  });

  it('expands again on a second click', async () => {
    renderPatientView();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse banner' }));
    await userEvent.click(screen.getByRole('button', { name: 'Expand banner' }));

    expect(screen.getByRole('button', { name: 'Collapse banner' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(getExampleSelect()).toBeInTheDocument();
  });

  it('mentions the double-click in the button tooltip', async () => {
    renderPatientView();
    expect(screen.getByRole('button', { name: 'Collapse banner' })).toHaveAttribute(
      'title',
      expect.stringMatching(/double-click/i)
    );
    await userEvent.click(screen.getByRole('button', { name: 'Collapse banner' }));
    expect(screen.getByRole('button', { name: 'Expand banner' })).toHaveAttribute(
      'title',
      expect.stringMatching(/double-click/i)
    );
  });

  it('collapses and expands on a double-click on empty banner space', () => {
    renderPatientView();
    fireEvent.doubleClick(screen.getByTestId('banner'));
    expect(screen.getByRole('button', { name: 'Expand banner' })).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByTestId('banner'));
    expect(screen.getByRole('button', { name: 'Collapse banner' })).toBeInTheDocument();
  });

  it('ignores a double-click on a button or control in the banner', () => {
    renderPatientView();
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Save Scene' }));
    fireEvent.doubleClick(getExampleSelect());
    expect(screen.getByRole('button', { name: 'Collapse banner' })).toBeInTheDocument();
  });

  it('ignores a double-click on the collapse button itself', () => {
    renderPatientView();
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Collapse banner' }));
    expect(screen.getByRole('button', { name: 'Collapse banner' })).toBeInTheDocument();
  });

  it('ignores a double-click on the RUO disclaimer text, so words can still be selected', () => {
    renderPatientView();
    const badge = screen.getByRole('button', { name: /for research use only/i });
    const card = document.getElementById(badge.getAttribute('aria-controls'));
    fireEvent.doubleClick(card.querySelector('p'));
    expect(screen.getByRole('button', { name: 'Collapse banner' })).toBeInTheDocument();
  });
});

describe('PatientView — button label', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['Ch1'],
      fs: 1,
      tMax: 1,
      getChunk: vi.fn(),
    });
  });

  it('shows the shared example selector, and no Reset, before any data is loaded', () => {
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
    renderPatientView();
    const select = getExampleSelect();
    expect(select).toBeInTheDocument();
    expect(select.querySelector('option[value="scalp-eeg-eloreta-mri"]')).not.toBeNull();
    expect(select.querySelector('option[value="ieeg-seeg-mri"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /^reset$/i })).not.toBeInTheDocument();
    expect(document.querySelector('footer#status #statusText')).toHaveTextContent('Drag and drop files');
    expect(document.querySelector('#technicalLog.nd-console-container')).toHaveClass('collapsed');
  });

  it('shows "Reset" when there are pending EEG files', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: false,
      missing: ['.eeg'],
      warning: null,
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr')]);
    });

    expect(getResetButton()).toBeInTheDocument();
  });

  it('shows "Reset" and renders EegViewer after EEG loads successfully', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    expect(getResetButton()).toBeInTheDocument();
    expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument();
  });
});

describe('PatientView — reset', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['Ch1'],
      fs: 1,
      tMax: 1,
      getChunk: vi.fn(),
    });
  });

  it('clicking Reset removes Reset and EegViewer and restores idle status', async () => {
    const user = userEvent.setup();
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    await user.click(getResetButton());

    expect(screen.queryByRole('button', { name: /^reset$/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('eeg-viewer')).not.toBeInTheDocument();
    expect(document.querySelector('footer#status #statusText')).toHaveTextContent('Drag and drop files');
  });
});

describe('PatientView — EEG file accumulation', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
  });

  it('accumulates files across two separate drops', async () => {
    checkEegFiles
      .mockReturnValueOnce({
        formatName: 'BrainVision',
        complete: false,
        missing: ['.eeg'],
        warning: null,
      })
      .mockReturnValue({ formatName: 'BrainVision', complete: true, missing: [], warning: null });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['Ch1'],
      fs: 1,
      tMax: 1,
      getChunk: vi.fn(),
    });
    renderPatientView();

    // First drop: header only
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr')]);
    });

    // Second drop: data file — onFiles now closes over pendingEegFiles=[sub01.vhdr]
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.eeg')]);
    });

    // checkEegFiles should have been called with both files on the second drop
    const secondCallFiles = checkEegFiles.mock.calls[1][0];
    const names = secondCallFiles.map((f) => f.name);
    expect(names).toContain('sub01.vhdr');
    expect(names).toContain('sub01.eeg');
  });

  it('a new drop of the same extension replaces the pending file of that type', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: false,
      missing: ['.eeg'],
      warning: null,
    });
    renderPatientView();

    // Drop sub01.vhdr, then sub02.vhdr — the second should replace the first
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr')]);
    });
    await act(async () => {
      await getEegOnFiles()([makeFile('sub02.vhdr')]);
    });

    const lastCallFiles = checkEegFiles.mock.lastCall[0];
    const vhdrFiles = lastCallFiles.filter((f) => f.name.endsWith('.vhdr'));
    expect(vhdrFiles).toHaveLength(1);
    expect(vhdrFiles[0].name).toBe('sub02.vhdr');
  });
});

describe('PatientView — EEG duplicate channel names', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
  });

  it('rejects a recording with a duplicate channel name instead of loading it', async () => {
    const { default: toast } = await import('react-hot-toast');
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '1', '2'],
      fs: 1,
      tMax: 1,
      getChunk: vi.fn(),
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    // the error replaces the EEG loading toast (same id) — see useEegFileIntake
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/duplicate channel name.*1/i),
      expect.objectContaining({ id: expect.any(String) })
    );
    expect(screen.queryByTestId('eeg-viewer')).not.toBeInTheDocument();
  });

  it('loads normally when every channel name is unique', async () => {
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2', '3'],
      fs: 1,
      tMax: 1,
      getChunk: vi.fn(),
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument();
  });
});

// Every drop zone routes every file through the shared intake (useFileIntake), so an imaging
// file dropped on the EEG zone ends up in the imaging viewer instead of being rejected
describe("PatientView — files dropped on the other panel's zone", () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    toast.error.mockClear();
    checkEegFiles.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
  });

  it('loads an imaging file dropped on the EEG zone in the imaging viewer, without checking it as EEG', async () => {
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub-01_T1w.nii')]);
    });

    expect(toast.error).not.toHaveBeenCalled();
    expect(checkEegFiles).not.toHaveBeenCalled();
    expect(NiiViewer.mock.lastCall[0].layers.map((layer) => layer.name)).toEqual([
      'sub-01_T1w.nii',
    ]);
  });

  it('sends an EEG file dropped on the imaging zone to the EEG intake', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub01.vhdr')]);
    });

    expect(checkEegFiles.mock.lastCall[0].map((f) => f.name)).toEqual(['sub01.vhdr']);
    expect(NiiViewer).not.toHaveBeenCalled();
  });

  it('does not hold an imaging file as a pending EEG file', async () => {
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub-01_T1w.nii')]);
    });

    const eegDropZoneProps = FileDropZone.mock.calls
      .filter(([p]) => p.label === 'Drop EEG files')
      .at(-1)[0];
    expect(eegDropZoneProps.pendingFiles).toEqual([]);
  });

  it('splits a mixed drop: the EEG file waits as pending, the imaging file loads', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: false,
      missing: ['.eeg'],
      warning: null,
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub-01_T1w.nii')]);
    });

    expect(toast.error).not.toHaveBeenCalled();
    const checkedFiles = checkEegFiles.mock.lastCall[0];
    expect(checkedFiles.map((f) => f.name)).toEqual(['sub01.vhdr']);
    expect(NiiViewer.mock.lastCall[0].layers.map((layer) => layer.name)).toEqual([
      'sub-01_T1w.nii',
    ]);
  });
});

describe('PatientView — BIDS selection screen', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
  });

  // Two subjects: a choice, so the selection screen opens
  const TWO_SUBJECTS = [
    { file: makeFile('sub-01_T1w.nii'), path: 'study/sub-01/anat/sub-01_T1w.nii' },
    { file: makeFile('sub-02_T1w.nii'), path: 'study/sub-02/anat/sub-02_T1w.nii' },
  ];
  const getRawImagingOnFiles = () =>
    FileDropZone.mock.calls.filter(([p]) => p.label === 'Drop imaging files').at(-1)[0].onFiles;

  it('opens the selection screen for a BIDS drop with a choice, and loads only what is picked', async () => {
    renderPatientView();

    await act(async () => {
      await getRawImagingOnFiles()(TWO_SUBJECTS);
    });
    expect(screen.getByRole('dialog', { name: /choose what to load/i })).toBeInTheDocument();
    expect(NiiViewer).not.toHaveBeenCalled();

    // sub-01 is selected first
    fireEvent.click(screen.getByRole('button', { name: /raw · anat/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /sub-01_T1w/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].layers.map((layer) => layer.name)).toEqual([
      'sub-01_T1w.nii',
    ]);
  });

  it("loads a scene's images with its settings", async () => {
    renderPatientView();
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'Onset',
      files: {
        imaging: [{ path: 'sub-02/anat/sub-02_T1w.nii', settings: { colormap: 'inferno' } }],
      },
    };
    const name = 'sub-02_desc-onset.videpe.json';
    const sceneItem = {
      file: new File([JSON.stringify(scene)], name),
      path: `study/derivatives/videpe/sub-02/${name}`,
    };
    await act(async () => {
      await getRawImagingOnFiles()([...TWO_SUBJECTS, sceneItem]);
    });
    fireEvent.click(screen.getByRole('radio', { name: /Onset/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });

    expect(
      NiiViewer.mock.lastCall[0].layers.map((layer) => [layer.name, layer.initialSettings])
    ).toEqual([['sub-02_T1w.nii', { colormap: 'inferno' }]]);
  });

  it("opens a scene's recording at its time position, until a reset", async () => {
    EegViewer.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'EDF',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    renderPatientView();
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'Onset',
      files: { recording: 'sub-01/eeg/sub-01_eeg.edf' },
      view: { recording: { startTime: 40 }, maximizedPanel: 'eeg' },
    };
    const dropItem = (path, content = 'x') => ({
      file: new File([content], path.split('/').pop()),
      path,
    });
    const recording = dropItem('study/sub-01/eeg/sub-01_eeg.edf');
    await act(async () => {
      await getRawImagingOnFiles()([
        recording,
        dropItem('study/derivatives/videpe/a.videpe.json', JSON.stringify(scene)),
      ]);
    });
    fireEvent.click(screen.getByRole('radio', { name: /Onset/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });
    // Already there on the first render, as EegViewer only reads it once
    expect(EegViewer.mock.calls[0][0].recordingView.startTime).toBe(40);
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument(); // the EEG panel is maximized

    fireEvent.click(getResetButton());
    EegViewer.mockClear();
    await act(async () => {
      await getRawImagingOnFiles()([recording]);
    });
    expect(EegViewer.mock.calls[0][0].recordingView).toBeNull();
  });

  it("turns on a scene's electrodes and ESI with their settings, until the user turns them off", async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'EDF',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    renderPatientView();
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'Layers',
      files: { recording: 'sub-01/eeg/sub-01_eeg.edf' },
      view: {
        electrodes: { enabled: true, nodeScale: 2, electrodeDisplayMode: 'no_such_metric' },
        esi: { enabled: true, isEsiVolume: false, opacity: 7, position: 2 },
      },
    };
    const dropItem = (path, content = 'x') => ({
      file: new File([content], path.split('/').pop()),
      path,
    });
    await act(async () => {
      await getRawImagingOnFiles()([
        dropItem('study/sub-01/eeg/sub-01_eeg.edf'),
        dropItem('study/derivatives/videpe/a.videpe.json', JSON.stringify(scene)),
      ]);
    });
    fireEvent.click(screen.getByRole('radio', { name: /Layers/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });
    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('true');
    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('true');

    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    const layerProps = NiiViewer.mock.lastCall[0];
    // without values the cards can't show: a metric the electrodes don't have, opacity above 1
    expect(layerProps.electrodeInitialSettings).toEqual({ nodeScale: 2 });
    expect(layerProps.esiInitialSettings).toEqual({ isEsiVolume: false });
    expect(layerProps.esiPosition).toBe(2);

    // Turned off and on again by the user, the electrodes start with their defaults as always
    await userEvent.click(screen.getByTestId('disable-electrode-render'));
    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    expect(NiiViewer.mock.lastCall[0].electrodeInitialSettings).toEqual({});

    fireEvent.click(getResetButton());
    await act(async () => {
      await getRawImagingOnFiles()([dropItem('study/sub-01/eeg/sub-01_eeg.edf')]);
    });
    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('false');
  });

  it("hands a scene's imaging view to NiiViewer, and turns the topography to its camera", async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'EDF',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    Niivue.mockClear();
    renderPatientView();
    const nvTopo = Niivue.mock.results[1].value; // PatientView makes the imaging viewer's first
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'View',
      files: {
        recording: 'sub-01/eeg/sub-01_eeg.edf',
        imaging: [{ path: 'sub-01/anat/sub-01_T1w.nii' }],
      },
      view: {
        recording: { snapshotTime: 42.5 },
        topography: { camera: { azimuth: 30, elevation: 60, zoom: 1.2 } },
        imaging: { sliceType: 'axial', camera: { azimuth: 200, elevation: -15, zoom: 1.4 } },
      },
    };
    const dropItem = (path, content = 'x') => ({
      file: new File([content], path.split('/').pop()),
      path,
    });
    await act(async () => {
      await getRawImagingOnFiles()([
        dropItem('study/sub-01/eeg/sub-01_eeg.edf'),
        dropItem('study/sub-01/anat/sub-01_T1w.nii'),
        dropItem('study/derivatives/videpe/a.videpe.json', JSON.stringify(scene)),
      ]);
    });
    fireEvent.click(screen.getByRole('radio', { name: /View/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });
    expect(NiiViewer.mock.lastCall[0].imagingView).toEqual(scene.view.imaging);
    expect(NiiViewer.mock.lastCall[0].isSceneMoment).toBe(false); // no snapshot reported yet
    expect(nvTopo.setRenderAzimuthElevation).toHaveBeenCalledWith(30, 60);
    expect(nvTopo.setScale).toHaveBeenCalledWith(1.2);

    // The mocked snapshot is of the scene's own time point
    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));
    expect(NiiViewer.mock.lastCall[0].isSceneMoment).toBe(true);
  });

  it("drops an earlier channel click when a scene opens, so it can't move the scene's crosshair", async () => {
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    checkEegFiles.mockReturnValue({
      formatName: 'EDF',
      complete: true,
      missing: [],
      warning: null,
    });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('rec.edf')]);
    });
    act(() =>
      EegViewer.mock.lastCall[0].onChannelPositionClick({ pos: { x: 1, y: 2, z: 3 }, clickId: 1 })
    );
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'Later',
      files: { imaging: [{ path: 'sub-02/anat/sub-02_T1w.nii' }] },
      view: { imaging: { crosshair: [4, 5, 6] } },
    };
    const name = 'later.videpe.json';
    const file = new File([JSON.stringify(scene)], name);
    await act(async () => {
      await getRawImagingOnFiles()([
        ...TWO_SUBJECTS,
        { file, path: `study/derivatives/videpe/${name}` },
      ]);
    });
    fireEvent.click(screen.getByRole('radio', { name: /Later/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });
    expect(NiiViewer.mock.lastCall[0].imagingView).toEqual({ crosshair: [4, 5, 6] });
    expect(NiiViewer.mock.lastCall[0].clickedEegChannelPos.pos).toBeNull();
  });

  it('forgets the clicked channel and turns the topography back on Reset', async () => {
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    checkEegFiles.mockReturnValue({ formatName: 'EDF', complete: true, missing: [] });
    Niivue.mockClear();
    renderPatientView();
    const nvTopo = Niivue.mock.results[1].value; // PatientView makes the imaging viewer's first
    await act(async () => {
      await getEegOnFiles()([makeFile('rec.edf')]);
    });
    act(() =>
      EegViewer.mock.lastCall[0].onChannelPositionClick({ pos: { x: 1, y: 2, z: 3 }, clickId: 1 })
    );
    fireEvent.click(getResetButton());
    expect(nvTopo.setRenderAzimuthElevation).toHaveBeenLastCalledWith(110, 10);

    // An image opened afterwards doesn't start at that channel
    await act(async () => {
      await getRawImagingOnFiles()([{ file: makeFile('T1w.nii'), path: 'T1w.nii' }]);
    });
    expect(NiiViewer.mock.lastCall[0].clickedEegChannelPos.pos).toBeNull();
  });

  it('closes the selection screen without loading on Cancel', async () => {
    renderPatientView();

    await act(async () => {
      await getRawImagingOnFiles()(TWO_SUBJECTS);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(NiiViewer).not.toHaveBeenCalled();
  });

  describe('Navigate folder button', () => {
    const queryButton = () => screen.queryByRole('button', { name: 'Navigate folder' });
    const load = () =>
      act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Load' }));
      });
    const shownLayers = () => NiiViewer.mock.lastCall[0].layers.map((layer) => layer.name);

    // Drops the folder and loads the image of sub-01
    const loadSub01 = async () => {
      renderPatientView();
      expect(queryButton()).not.toBeInTheDocument(); // no folder yet
      await act(async () => {
        await getRawImagingOnFiles()(TWO_SUBJECTS);
      });
      fireEvent.click(screen.getByRole('button', { name: /raw · anat/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: /sub-01_T1w/ }));
      await load();
    };

    it('replaces what is loaded by the new selection', async () => {
      await loadSub01();
      fireEvent.click(queryButton());
      expect(screen.getByRole('checkbox', { name: /sub-01_T1w/ })).toBeChecked();

      fireEvent.click(screen.getByRole('radio', { name: /sub-02/ }));
      fireEvent.click(screen.getByRole('button', { name: /raw · anat/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: /sub-02_T1w/ }));
      await load();
      await waitFor(() => expect(shownLayers()).toEqual(['sub-02_T1w.nii']));
    });

    it('also loads a recording while one is loaded', async () => {
      checkEegFiles.mockReturnValue({ formatName: 'EDF', complete: true, missing: [] });
      const provider = { fs: 1, tMax: 1, getChunk: vi.fn() };
      detectAndLoadEEG.mockClear();
      detectAndLoadEEG.mockResolvedValue({ ...provider, channelNames: ['Ch1'] });
      const inStudy = (name) => ({ file: makeFile(name), path: `study/sub-01/eeg/${name}` });
      renderPatientView();
      await act(async () => {
        await getRawImagingOnFiles()([inStudy('rest.edf'), inStudy('sleep.edf')]);
      });
      await load();
      expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument();

      fireEvent.click(queryButton());
      fireEvent.click(screen.getByRole('radio', { name: /sleep/ }));
      await load();
      await waitFor(() => expect(detectAndLoadEEG).toHaveBeenCalledTimes(2));
      expect(detectAndLoadEEG.mock.lastCall[0].map((file) => file.name)).toEqual(['sleep.edf']);
      expect(await screen.findByTestId('eeg-viewer')).toBeInTheDocument();
    });

    it('keeps what is loaded on Cancel', async () => {
      await loadSub01();
      fireEvent.click(queryButton());
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(shownLayers()).toEqual(['sub-01_T1w.nii']);
      expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    });

    it('stays after Reset', async () => {
      await loadSub01();
      fireEvent.click(getResetButton());
      expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
      expect(queryButton()).toBeInTheDocument();
    });
  });
});

describe('PatientView — Neurodesk example selector', () => {
  it('exposes both pinned VIDEPE demos in the shared Input selector', () => {
    renderPatientView();
    const select = getExampleSelect();
    const optionValues = [...select.querySelectorAll('option')].map((opt) => opt.value).filter(Boolean);
    expect(optionValues).toEqual(['scalp-eeg-eloreta-mri', 'ieeg-seeg-mri']);
    expect(document.querySelector('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'idle');
  });
});

describe('PatientView — imaging file-type detection', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
  });

  it('passes type ANAT to NiiViewer for a BIDS T1w file', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers).toHaveLength(1);
    expect(NiiViewer.mock.lastCall[0].layers[0].type).toBe('ANAT');
  });

  it('passes subtype as nameWithoutExtension to NiiViewer for a BIDS T1w file', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers[0].subtype).toBe('sub-01_T1w');
  });

  it('passes subtype as nameWithoutExtension to NiiViewer for a keyword-matched file', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('patT1.nii')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers[0].subtype).toBe('patT1');
  });

  it('passes type PET to NiiViewer for a BIDS pet file', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_pet.nii.gz')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers[0].type).toBe('PET');
  });

  it('passes type SPECT to NiiViewer for a siscom file', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('pat_siscom_17-13.nii')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers[0].type).toBe('SPECT');
  });

  it('converts a dropped DICOM series to a volume layer via dicomLoader', async () => {
    dicomLoader.mockResolvedValue([{ name: 'sub-01_T1w.nii', data: new ArrayBuffer(8) }]);
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('IM0001.dcm'), makeFile('IM0002.dcm')]);
    });

    expect(dicomLoader).toHaveBeenCalledTimes(1); // one call for the whole series, not per-file
    expect(NiiViewer.mock.lastCall[0].layers).toHaveLength(1);
    expect(NiiViewer.mock.lastCall[0].layers[0].type).toBe('ANAT');
  });

  it('shows the imaging loading toast as soon as a DICOM series starts converting, before NiiViewer mounts', async () => {
    dicomLoader.mockReturnValue(new Promise(() => {})); // conversion still running
    renderPatientView();
    toast.loading.mockClear();

    act(() => {
      getImagingOnFiles()([makeFile('IM0001.dcm'), makeFile('IM0002.dcm')]);
    });

    await waitFor(() =>
      expect(toast.loading).toHaveBeenCalledWith('Loading imaging data…', {
        id: NII_LOADING_TOAST_ID,
      })
    );
    expect(NiiViewer).not.toHaveBeenCalled();
  });

  it('replaces the imaging loading toast with the error when the DICOM conversion fails', async () => {
    dicomLoader.mockRejectedValue(new Error('dcm2niix failed'));
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('IM0001.dcm')]);
    });

    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/dcm2niix failed/), {
      id: NII_LOADING_TOAST_ID,
    });
  });

  it('dismisses the imaging loading toast when the DICOM conversion yields no volumes', async () => {
    dicomLoader.mockResolvedValue([]);
    renderPatientView();
    toast.dismiss.mockClear();

    await act(async () => {
      await getImagingOnFiles()([makeFile('IM0001.dcm')]);
    });

    expect(toast.dismiss).toHaveBeenCalledWith(NII_LOADING_TOAST_ID);
  });

  it('lists the imaging files by type in the initial dropzone: volumes, meshes, connectomes', () => {
    renderPatientView();
    const imagingDropZoneProps = FileDropZone.mock.calls.find(
      ([p]) => p.label === 'Drop imaging files'
    )[0];
    // label/value rows, like the EEG dropzone — one row per type, in this order, then a row
    // telling the user the list isn't exhaustive
    expect(imagingDropZoneProps.description.map((row) => row.label)).toEqual([
      'Volume:',
      'Mesh:',
      'Connectome:',
      'Other:',
    ]);
    expect(imagingDropZoneProps.description).toEqual([
      { label: 'Volume:', value: expect.stringContaining('.dcm') },
      { label: 'Mesh:', value: expect.stringContaining('.gii') },
      { label: 'Connectome:', value: expect.stringContaining('.jcon') },
      { label: 'Other:', value: expect.stringContaining('NiiVue') },
    ]);
  });

  it("doesn't restrict the initial dropzone's file picker to the listed extensions", () => {
    // NiiVue reads dozens of formats beyond the listed ones (e.g. .nrrd, .stl, FreeSurfer's
    // lh.pial); an accept list would hide those in the file picker, while a drop takes them.
    renderPatientView();
    const imagingDropZoneProps = FileDropZone.mock.calls.find(
      ([p]) => p.label === 'Drop imaging files'
    )[0];
    expect(imagingDropZoneProps.accepted_formats).toBeUndefined();
  });

  it('passes a dropped .jcon file to NiiViewer as a connectome layer', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('network.jcon')]);
    });

    expect(NiiViewer.mock.lastCall[0].layers).toHaveLength(1);
    expect(NiiViewer.mock.lastCall[0].layers[0]).toMatchObject({
      type: 'Connectome',
      kind: 'connectome',
    });
  });
});

describe('PatientView — imaging load-failure recovery', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
  });

  // NiiViewer optimistically mounts as soon as a file is dropped (before the real NiiVue
  // instance has actually loaded it — see the "shows a loading spinner" tests in
  // NiiViewer.test.jsx). NiiViewer/useLayerLoader should report a failed load back up via
  // onLoadError (simulated here by the mock's trigger-nii-load-error button — see the mock
  // above). Previously PatientView had no handler for this, so a failed load (an
  // unsupported filetype, a corrupt file, ...) left `layers` permanently non-empty and
  // NiiViewer stuck mounted in a broken state instead of reverting to the dropzone.
  it('reverts to the imaging dropzone once NiiViewer reports the dropped file failed to load', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii')]);
    });
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('trigger-nii-load-error'));

    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });

  it('keeps NiiViewer mounted with only the still-successful layers when one of several dropped files fails to load', async () => {
    renderPatientView();

    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii'), makeFile('sub-01_pet.nii.gz')]);
    });
    expect(NiiViewer.mock.lastCall[0].layers).toHaveLength(2);
    const failedUrl = NiiViewer.mock.lastCall[0].layers[0].url;

    await act(async () => {
      NiiViewer.mock.lastCall[0].onLoadError(new Set([failedUrl]));
    });

    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].layers).toHaveLength(1);
    expect(NiiViewer.mock.lastCall[0].layers[0].name).toBe('sub-01_pet.nii.gz');
  });
});

// Minimal BIDS-style electrodes.tsv — two real parseable positions (LPA/RPA/Nz fiducials
// are excluded by the parser, so just two electrode rows keeps this self-contained).
const MINIMAL_TSV = `name\tx\ty\tz\nB1\t0\t0\t0\nB2\t1\t1\t1\n`;

describe('PatientView — electrode position files', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockClear(); // checkEegFiles is shared across describe blocks in this file — clear its call history too
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
  });

  it('accepts .elc and .tsv at the initial EEG dropzone', () => {
    renderPatientView();
    const eegDropZoneProps = FileDropZone.mock.calls.find(([p]) => p.label === 'Drop EEG files')[0];
    expect(eegDropZoneProps.accepted_formats).toContain('.elc');
    expect(eegDropZoneProps.accepted_formats).toContain('.tsv');
  });

  it('lists every supported EEG recording format in the initial EEG dropzone, e.g. EDF', () => {
    renderPatientView();
    const eegDropZoneProps = FileDropZone.mock.calls.find(([p]) => p.label === 'Drop EEG files')[0];
    // one row per recording format (from the registry), then electrode positions and inverse solution
    expect(eegDropZoneProps.description).toEqual(
      expect.arrayContaining([
        { label: expect.stringMatching(/BrainVision/), value: '.vhdr + .eeg' },
        { label: expect.stringMatching(/EDF/), value: '.edf' },
        { label: 'Electrode Positions:', value: expect.stringContaining('.elc') },
        { label: 'Inverse Solution:', value: expect.stringContaining('.mat') },
      ])
    );
  });

  it('accepts every supported EEG recording format at the initial EEG dropzone, e.g. .edf', () => {
    // the file picker only shows accepted extensions, so a missing one can't be selected by clicking
    renderPatientView();
    const eegDropZoneProps = FileDropZone.mock.calls.find(([p]) => p.label === 'Drop EEG files')[0];
    for (const ext of ['.vhdr', '.eeg', '.edf']) {
      expect(eegDropZoneProps.accepted_formats.split(',')).toContain(ext);
    }
  });

  it('mentions electrode positions and inverse solution files in the initial dropzone description', () => {
    renderPatientView();
    const eegDropZoneProps = FileDropZone.mock.calls.find(([p]) => p.label === 'Drop EEG files')[0];
    const rowLabels = eegDropZoneProps.description.map((row) => row.label).join(' ');
    expect(rowLabels).toMatch(/electrode positions/i);
    expect(rowLabels).toMatch(/inverse solution/i);
  });

  it('routes a dropped .tsv file to electrode position parsing instead of EEG accumulation', async () => {
    renderPatientView();
    const file = new File([MINIMAL_TSV], 'positions.tsv');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(checkEegFiles).not.toHaveBeenCalled(); // pure position-file drop never reaches EEG accumulation
  });

  it('confirms a dropped electrode position file even before any EEG recording is loaded', async () => {
    renderPatientView();
    const file = new File([MINIMAL_TSV], 'positions.tsv');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    const eegDropZoneProps = FileDropZone.mock.calls
      .filter(([p]) => p.label === 'Drop EEG files')
      .at(-1)[0];
    expect(eegDropZoneProps.pendingFiles).toContainEqual({
      name: 'Electrode positions: positions',
    });
  });

  it('shows a success toast confirming a loaded electrode position file', async () => {
    toast.success.mockClear();
    renderPatientView();
    const file = new File([MINIMAL_TSV], 'positions.tsv');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/electrode position/i));
  });

  it('does not warn about multiple files when only one electrode position file is dropped', async () => {
    toast.mockClear();
    renderPatientView();
    const file = new File([MINIMAL_TSV], 'positions.tsv');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/multiple/i), expect.anything());
  });

  it('keeps only the latest electrode position file and warns when multiple are dropped together', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    toast.mockClear();

    const secondTsv = `name\tx\ty\tz\nT1\t2\t2\t2\n`;
    await act(async () => {
      await getEegOnFiles()([
        new File([MINIMAL_TSV], 'positions1.tsv'),
        new File([secondTsv], 'positions2.tsv'),
      ]);
    });

    expect(EegViewer.mock.lastCall[0].customElecPosFileName).toBe('positions2');
    expect(toast).toHaveBeenCalledWith(
      expect.stringMatching(/multiple/i),
      expect.objectContaining({ icon: '⚠️' })
    );
  });

  // EegViewer only mounts once an EEG recording is loaded, so these tests load one first —
  // otherwise there is no rendered component whose props could ever surface customElectrodes.
  it('passes parsed customElectrodes and the filename down to EegViewer', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    const file = new File([MINIMAL_TSV], 'positions.tsv');
    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(2);
    expect(EegViewer.mock.lastCall[0].customElecPosFileName).toBe('positions');
  });

  it('processes both an EEG file and an electrode position file dropped together', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([
        makeFile('sub01.vhdr'),
        makeFile('sub01.eeg'),
        new File([MINIMAL_TSV], 'positions.tsv'),
      ]);
    });

    expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument();
    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(2);
  });

  it('a later drop overwrites previously loaded electrode positions', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    await act(async () => {
      await getEegOnFiles()([new File([MINIMAL_TSV], 'positions.tsv')]);
    });
    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(2);

    const secondTsv = `name\tx\ty\tz\nT1\t2\t2\t2\n`;
    await act(async () => {
      await getEegOnFiles()([new File([secondTsv], 'other.tsv')]);
    });

    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(1);
    expect(EegViewer.mock.lastCall[0].customElecPosFileName).toBe('other');
  });

  it('clears customElectrodes on reset', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await act(async () => {
      await getEegOnFiles()([new File([MINIMAL_TSV], 'positions.tsv')]);
    });
    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(2);

    await userEvent.click(getResetButton());
    await act(async () => {
      await getEegOnFiles()([makeFile('sub02.vhdr'), makeFile('sub02.eeg')]);
    });

    expect(EegViewer.mock.lastCall[0].customElectrodes).toHaveLength(0);
  });
});

describe('PatientView — inverse solution files', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: null,
      complete: false,
      missing: null,
      warning: null,
    });
    parseInverseSolutionFieldtrip.mockClear();
  });

  it('accepts .mat at the initial EEG dropzone', () => {
    renderPatientView();
    const eegDropZoneProps = FileDropZone.mock.calls.find(([p]) => p.label === 'Drop EEG files')[0];
    expect(eegDropZoneProps.accepted_formats).toContain('.mat');
  });

  it('routes a dropped .mat file to parseInverseSolutionFieldtrip instead of EEG accumulation', async () => {
    renderPatientView();
    const file = makeFile('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(parseInverseSolutionFieldtrip).toHaveBeenCalledWith(file, {
      signal: expect.any(AbortSignal),
    });
    expect(checkEegFiles).not.toHaveBeenCalled();
  });

  it('confirms a dropped inverse solution file even before any EEG recording is loaded', async () => {
    renderPatientView();
    const file = makeFile('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    const eegDropZoneProps = FileDropZone.mock.calls
      .filter(([p]) => p.label === 'Drop EEG files')
      .at(-1)[0];
    expect(eegDropZoneProps.pendingFiles).toContainEqual({
      name: 'Inverse solution: sub-19_meth-eloreta_desc-nonorm_inversefilters',
    });
  });

  it('shows a success toast confirming a loaded inverse solution file', async () => {
    toast.success.mockClear();
    renderPatientView();
    const file = makeFile('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/inverse solution/i));
  });

  it('does not warn about multiple files when only one inverse solution file is dropped', async () => {
    toast.mockClear();
    renderPatientView();
    const file = makeFile('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat');

    await act(async () => {
      await getEegOnFiles()([file]);
    });

    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/multiple/i), expect.anything());
  });

  it('lets the user pick when multiple inverse solution files are dropped together', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2'],
      fs: 256,
      tMax: 10,
      getChunk: vi.fn(),
    });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    toast.mockClear();

    await act(async () => {
      await getEegOnFiles()([
        makeFile('sub-19_meth-eloreta_desc-nonorm_inversefilters.mat'),
        makeFile('sub-20_meth-eloreta_desc-nonorm_inversefilters.mat'),
      ]);
    });
    fireEvent.change(screen.getByRole('combobox', { name: /inverse solution/i }), {
      target: { value: 'sub-20_meth-eloreta_desc-nonorm_inversefilters.mat' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    });

    expect(screen.getByTestId('eeg-inverse-solution-filename')).toHaveTextContent(
      'sub-20_meth-eloreta_desc-nonorm_inversefilters'
    );
  });

  it('processes both an EEG file and an inverse solution file dropped together', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2'],
      fs: 256,
      tMax: 10,
      getChunk: vi.fn(),
    });
    renderPatientView();

    await act(async () => {
      await getEegOnFiles()([
        makeFile('sub01.vhdr'),
        makeFile('sub01.eeg'),
        makeFile('sub-19_inversefilters.mat'),
      ]);
    });

    expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument();
    expect(parseInverseSolutionFieldtrip).toHaveBeenCalled();
    expect(screen.getByTestId('eeg-inverse-solution-filename')).toHaveTextContent(
      'sub-19_inversefilters'
    );
  });
});

describe('PatientView — ESI SEEG warning', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockClear();
    parseInverseSolutionFieldtrip.mockClear();
    toast.mockClear();
    electricalSourceImaging.mockReset();
    electricalSourceImaging.mockReturnValue({
      sourcePowerConnectomes: { fake: 'connectome' },
      sourcePowerVolume: { fake: 'volume' },
    });
  });

  it('warns that ESI is not applicable when a channel the inverse solution needs is itself typed SEEG', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2'],
      fs: 256,
      tMax: 10,
      getChunk: vi.fn(),
    });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('trigger-channel-types-seeg'));
    toast.mockClear();

    // Routed through EegViewer's own persistent dropzone callback (not getEegOnFiles,
    // whose closure is frozen from before EEG loaded and would still see the stale
    // pre-snapshot channelSnapshot).
    await act(async () => {
      await userEvent.click(screen.getByTestId('trigger-inverse-solution-file'));
    });

    expect(toast).toHaveBeenCalledWith(
      expect.stringMatching(/required channels have type EEG/i),
      expect.objectContaining({ icon: '⚠️' })
    );
  });

  it('keeps the Inverse Solution LED/ESI toggle gated off when a fully name-matched channel is itself typed SEEG', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2'],
      fs: 256,
      tMax: 10,
      getChunk: vi.fn(),
    });
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    await act(async () => {
      await userEvent.click(screen.getByTestId('trigger-inverse-solution-file'));
    });
    // Names fully match (2/2) before the SEEG type is reported — the bug this guards
    // against: matchCount alone would say "fully matched", not accounting for type.
    expect(EegViewer.mock.lastCall[0].esiChannelMatchCount).toBe(2);
    expect(EegViewer.mock.lastCall[0].esiChannelTotalCount).toBe(2);
    expect(EegViewer.mock.lastCall[0].isEsiChannelMatchGoodForLed).toBe(true);

    await userEvent.click(screen.getByTestId('trigger-channel-types-seeg'));

    // Still a full name match, but no longer a "good" match — a needed channel is SEEG.
    expect(EegViewer.mock.lastCall[0].esiChannelMatchCount).toBe(2);
    expect(EegViewer.mock.lastCall[0].esiChannelTotalCount).toBe(2);
    expect(EegViewer.mock.lastCall[0].isEsiChannelMatchGoodForLed).toBe(false);
  });

  // A recording with a duplicate channel name is now rejected outright at intake time (see
  // "PatientView — EEG duplicate channel names" below) and never reaches EegViewer/the ESI
  // toast, so this scenario is no longer reachable through the real load flow — the
  // matchChannelsToInverseSolution/matchVoltagesToInverseSolution duplicate-name behavior
  // itself is still covered directly in electricalSourceImagingUtils.test.js.
});

describe('PatientView — intracranial connectome layer', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
  });

  it('shows NiiViewer with a connectome layer once EegViewer reports intracranial electrode data and the 3D toggle is on, even with no imaging volumes loaded', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument(); // no imaging volumes yet

    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));

    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].electrodeLayer).toMatchObject({ kind: 'connectome' });
  });

  it('keeps NiiViewer mounted (and its other layers intact) when the electrode snapshot clearing drops the connectome layer', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();

    // User drops a volume straight into NiiViewer's own dropzone — PatientView's `layers`
    // state never sees it, so electrodeLayer/esiLayer/layers.length are the only signal
    // it has, unless NiiViewer itself reports that it now holds content.
    await userEvent.click(screen.getByTestId('trigger-nii-has-content'));

    // Clearing the electrode snapshot (no more matched channels) drops the connectome
    // layer — this must not unmount NiiViewer and discard the volume dropped above, only
    // the connectome layer should go away.
    await userEvent.click(screen.getByTestId('trigger-intracranial-clear'));

    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].electrodeLayer).toBeNull();
  });

  it('clears the connectome layer on reset', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();

    await userEvent.click(getResetButton());

    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });
});

describe('PatientView — electrodeRenderEnabled toggle', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
  });

  it('defaults to off — no connectome layer even once intracranial data arrives', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });

    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('false');

    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));

    // Electrode data is present, but the toggle was never turned on — nothing should render.
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });

  it('turning the toggle on builds the connectome layer from already-reported electrode data', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument(); // still off

    await userEvent.click(screen.getByTestId('enable-electrode-render'));

    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('true');
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].electrodeLayer).toMatchObject({ kind: 'connectome' });
  });

  it('turning the toggle off removes the connectome layer without needing new electrode data', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('disable-electrode-render'));

    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('false');
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });

  it('deleting the electrode-connectome card in NiiViewer flips the toggle back off', async () => {
    renderPatientView();
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await userEvent.click(screen.getByTestId('enable-electrode-render'));
    await userEvent.click(screen.getByTestId('trigger-intracranial-change'));
    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('true');

    await userEvent.click(screen.getByTestId('trigger-electrode-layer-dismissed'));

    // Nothing else is loaded, so clearing the toggle drops NiiViewer's only reason to be
    // mounted at all — same as disabling the toggle directly.
    expect(screen.getByTestId('eeg-electrode-render-enabled')).toHaveTextContent('false');
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });
});

describe('PatientView — esiEnabled toggle', () => {
  const loadEegAndInverseSolution = async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({
      channelNames: ['1', '2'],
      fs: 256,
      tMax: 10,
      getChunk: vi.fn(),
    });
    await act(async () => {
      await getEegOnFiles()([
        makeFile('sub01.vhdr'),
        makeFile('sub01.eeg'),
        makeFile('sub-19_inversefilters.mat'),
      ]);
    });
  };

  beforeEach(() => {
    FileDropZone.mockClear();
    NiiViewer.mockClear();
    EegViewer.mockClear();
    checkEegFiles.mockClear();
    electricalSourceImaging.mockReset();
    electricalSourceImaging.mockReturnValue({
      sourcePowerConnectomes: { fake: 'connectome' },
      sourcePowerVolume: { fake: 'volume' },
    });
  });

  it('defaults to off — no ESI layer even once a channel snapshot arrives', async () => {
    renderPatientView();
    await loadEegAndInverseSolution();

    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('false');

    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));

    // Inverse solution + Average montage + a channel snapshot are all present, but the
    // toggle was never turned on — nothing should render.
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });

  it('turning the toggle on shows the ESI layer from already-reported channel data', async () => {
    renderPatientView();
    await loadEegAndInverseSolution();
    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument(); // still off

    await userEvent.click(screen.getByTestId('enable-esi'));

    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('true');
    expect(screen.getByTestId('nii-viewer')).toBeInTheDocument();
    expect(NiiViewer.mock.lastCall[0].esiLayer).toBeTruthy();
  });

  it('turning the toggle off removes the ESI layer without needing new channel data', async () => {
    renderPatientView();
    await loadEegAndInverseSolution();
    await userEvent.click(screen.getByTestId('enable-esi'));
    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));
    expect(NiiViewer.mock.lastCall[0].esiLayer).toBeTruthy();

    await userEvent.click(screen.getByTestId('disable-esi'));

    // Nothing else is loaded, so clearing the toggle drops NiiViewer's only reason to be
    // mounted at all — same as the electrodeRenderEnabled toggle-off case above.
    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('false');
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });

  it('closing the ESI card turns the toggle off, so the next click does not bring it back', async () => {
    renderPatientView();
    await loadEegAndInverseSolution();
    await userEvent.click(screen.getByTestId('enable-esi'));
    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));

    // what the real NiiViewer calls when its ESI card is closed
    act(() => NiiViewer.mock.lastCall[0].onEsiLayerDismissed());
    expect(screen.getByTestId('eeg-esi-enabled')).toHaveTextContent('false');

    await userEvent.click(screen.getByTestId('trigger-channel-snapshot'));
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
  });
});

// Regression tests for the "can't rotate 3D view after removing the linked 3D render" bug:
// NiiVue's sync() runs every frame while dragging and calls createOnLocationChange() on the
// broadcast-linked instance, which throws (toFixed(Infinity), aborting the still-focused
// panel's own repaint too) when that instance's 3D scene has zero spatial extent — an empty
// scene OR a connectome-only one (intracranial electrodes / ESI in connectome mode). So the
// cross-panel link must only be active while BOTH sides have a volume-or-mesh scene, and be
// re-evaluated whenever that changes on either side.
describe('PatientView — cross-panel 3D rotation sync', () => {
  beforeEach(() => {
    FileDropZone.mockClear();
    Niivue.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
  });

  // Mounts both NiiViewer (via an imaging volume) and EegViewer (via an EEG recording), and
  // returns the two real Niivue instances PatientView constructed for them — created in a
  // fixed order (nvRef_niiviewer, then nvRef_eegtopo) by the lazy-ref pattern at the top of
  // PatientView, so they're always the first two instances built on a fresh render.
  const setupBothPanelsWithContent = async () => {
    renderPatientView();
    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii')]);
    });
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    // The mocked NiiViewer/EegViewer panels mount asynchronously after the file-drop
    // handlers above resolve — wait for both before reading off their trigger buttons,
    // rather than assuming the two `act` calls alone leave the DOM already settled.
    await waitFor(() => expect(screen.getByTestId('nii-viewer')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument());

    const [nvNii, nvTopo] = Niivue.mock.results.map((r) => r.value);
    return { nvNii, nvTopo };
  };

  // Both canvases ready + both scenes report a usable extent — the fully-linked state the
  // other tests start from.
  const makeBothReadyAndLinked = async () => {
    const { nvNii, nvTopo } = await setupBothPanelsWithContent();
    await userEvent.click(screen.getByTestId('trigger-nii-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-topo-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-nii-has-3d-extent'));
    await userEvent.click(screen.getByTestId('trigger-topo-has-content'));
    return { nvNii, nvTopo };
  };

  it('does not link when both canvases are ready but the topo panel has no content yet', async () => {
    const { nvNii, nvTopo } = await setupBothPanelsWithContent();

    await userEvent.click(screen.getByTestId('trigger-nii-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-topo-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-nii-has-3d-extent'));
    // topoHasContent never triggered — e.g. the topo window is open but no electrode
    // position file has been loaded, so its NiiVue canvas is still a genuinely empty scene.
    // The effect still runs (both canvases are ready) but must leave both sides unlinked
    // rather than broadcasting to a scene with nothing to draw.

    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([]);
    expect(nvTopo.broadcastTo).toHaveBeenLastCalledWith([]);
  });

  it('does not link when the imaging panel holds only a connectome (zero-extent scene) even though the topo panel has content', async () => {
    const { nvNii, nvTopo } = await setupBothPanelsWithContent();

    await userEvent.click(screen.getByTestId('trigger-nii-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-topo-nv-ready'));
    await userEvent.click(screen.getByTestId('trigger-topo-has-content'));
    // niiHas3DExtent never triggered — the imaging scene is connectome-only (e.g. an ESI
    // connectome with no volume), whose zero extent would crash NiiVue's per-frame sync.

    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([]);
    expect(nvTopo.broadcastTo).toHaveBeenLastCalledWith([]);
  });

  it('links the two panels once both canvases are ready and both have a volume/mesh scene', async () => {
    const { nvNii, nvTopo } = await makeBothReadyAndLinked();

    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([nvTopo], { '2d': false, '3d': true });
    expect(nvTopo.broadcastTo).toHaveBeenLastCalledWith([nvNii], { '2d': false, '3d': true });
  });

  it('unlinks both panels when the topo window is closed, instead of leaving a stale link to a now-empty NiiVue instance', async () => {
    const { nvNii, nvTopo } = await makeBothReadyAndLinked();
    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([nvTopo], { '2d': false, '3d': true });

    // e.g. the user closes the floating topography window, or its electrode mesh is cleared
    await userEvent.click(screen.getByTestId('trigger-topo-no-content'));

    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([]);
    expect(nvTopo.broadcastTo).toHaveBeenLastCalledWith([]);
  });

  it('unlinks both panels when the imaging panel is reset down to a connectome-only (zero-extent) scene', async () => {
    const { nvNii, nvTopo } = await makeBothReadyAndLinked();
    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([nvTopo], { '2d': false, '3d': true });

    // Reproduces the reported crash: after resetting the imaging panel, only the ESI
    // connectome remains — a zero-extent scene whose sync() would otherwise crash the
    // still-focused (topo) panel mid-rotation.
    await userEvent.click(screen.getByTestId('trigger-nii-no-3d-extent'));

    expect(nvNii.broadcastTo).toHaveBeenLastCalledWith([]);
    expect(nvTopo.broadcastTo).toHaveBeenLastCalledWith([]);
  });
});

// Clicking a channel label rotates the imaging and topography 3D views so that electrode faces
// the viewer. PatientView does this itself, since it owns both NiiVue instances: NiiViewer is
// only mounted when there's imaging content, so the topography must still rotate without it.
// The broadcastTo link can't be relied on either — it only fires from the focused canvas, and
// is off unless both panels have a 3D scene.
describe('PatientView — rotating the 3D views to a clicked EEG channel', () => {
  const CLICKED_POSITION = [-50, -20, 20]; // matches the EegViewer mock's trigger-channel-position-click

  beforeEach(() => {
    FileDropZone.mockClear();
    Niivue.mockClear();
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['B1'], fs: 1, tMax: 1, getChunk: vi.fn() });
  });

  // The two Niivue instances PatientView builds, in its fixed order: imaging, then topography
  const getNiivueInstances = () => {
    const [nvNii, nvTopo] = Niivue.mock.results.map((r) => r.value);
    return { nvNii, nvTopo };
  };

  const loadEeg = async () => {
    await act(async () => {
      await getEegOnFiles()([makeFile('sub01.vhdr'), makeFile('sub01.eeg')]);
    });
    await waitFor(() => expect(screen.getByTestId('eeg-viewer')).toBeInTheDocument());
  };

  const loadImaging = async () => {
    await act(async () => {
      await getImagingOnFiles()([makeFile('sub-01_T1w.nii')]);
    });
    await waitFor(() => expect(screen.getByTestId('nii-viewer')).toBeInTheDocument());
  };

  it('rotates the topography view to face the clicked channel when no imaging is loaded', async () => {
    renderPatientView();
    await loadEeg();
    expect(screen.queryByTestId('nii-viewer')).not.toBeInTheDocument();
    const { nvTopo } = getNiivueInstances();
    nvTopo.pivot3D = [0, -20, 20]; // the topography mesh's centre

    await userEvent.click(screen.getByTestId('trigger-channel-position-click'));

    expect(nvTopo.setRenderAzimuthElevation).toHaveBeenCalledWith(
      ...computeAzimuthElevation(CLICKED_POSITION, [0, -20, 20])
    );
  });

  it('rotates both views to the same angles, around the imaging pivot, while the imaging panel has a 3D scene', async () => {
    renderPatientView();
    await loadImaging();
    await loadEeg();
    await userEvent.click(screen.getByTestId('trigger-nii-has-3d-extent'));
    const { nvNii, nvTopo } = getNiivueInstances();
    nvNii.pivot3D = [0, -20, 20];
    nvTopo.pivot3D = [10, 10, 10];

    await userEvent.click(screen.getByTestId('trigger-channel-position-click'));

    const [azi, elev] = computeAzimuthElevation(CLICKED_POSITION, [0, -20, 20]);
    expect(nvNii.setRenderAzimuthElevation).toHaveBeenCalledWith(azi, elev);
    expect(nvTopo.setRenderAzimuthElevation).toHaveBeenCalledWith(azi, elev);
  });

  it('uses the topography pivot while the imaging panel has no 3D scene, ignoring its stale one', async () => {
    renderPatientView();
    await loadEeg();
    const { nvNii, nvTopo } = getNiivueInstances();
    // The imaging instance is long-lived: it keeps the pivot of whatever it last drew, even
    // after its panel has been emptied and NiiViewer unmounted.
    nvNii.pivot3D = [100, 100, 100];
    nvTopo.pivot3D = [0, -20, 20];

    await userEvent.click(screen.getByTestId('trigger-channel-position-click'));

    const [azi, elev] = computeAzimuthElevation(CLICKED_POSITION, [0, -20, 20]);
    expect(nvTopo.setRenderAzimuthElevation).toHaveBeenCalledWith(azi, elev);
    expect(nvNii.setRenderAzimuthElevation).toHaveBeenCalledWith(azi, elev);
  });
});

describe('PatientView — top bar when opened from Shanoir', () => {
  // A Shanoir client whose requests never finish: these tests only look at the top bar,
  // not at the loading itself (see useShanoirData.test.js for that)
  const pendingClient = {
    getExamination: () => new Promise(() => {}),
    listExaminationDatasets: () => new Promise(() => {}),
    downloadDatasetZip: () => new Promise(() => {}),
    downloadExtraData: () => new Promise(() => {}),
  };

  const renderFromShanoir = () =>
    render(
      <MemoryRouter>
        <ShanoirSessionContext.Provider value={{ client: pendingClient, examinationId: 42 }}>
          <PatientView />
        </ShanoirSessionContext.Provider>
      </MemoryRouter>
    );

  it('shows the example selector in normal use', () => {
    renderPatientView();
    expect(getExampleSelect()).toBeInTheDocument();
    expect(screen.queryByAltText(/shanoir/i)).not.toBeInTheDocument();
  });

  it('shows the Shanoir logo and examination ID instead of the example selector', () => {
    renderFromShanoir();
    expect(screen.getByAltText(/shanoir/i)).toBeInTheDocument();
    expect(screen.getByText(/examination id: 42/i)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Input' })).not.toBeInTheDocument();
  });
});

describe('PatientView — top bar when opened from a host app', () => {
  // A host-app client whose request never finishes: these tests only look at the top bar,
  // not at the loading itself (see useHostAppData.test.js for that)
  const pendingClient = {
    getSession: () => new Promise(() => {}),
    downloadFile: () => new Promise(() => {}),
  };

  const renderFromHostApp = (appName) =>
    render(
      <MemoryRouter>
        <HostAppSessionContext.Provider value={{ client: pendingClient, appName }}>
          <PatientView />
        </HostAppSessionContext.Provider>
      </MemoryRouter>
    );

  it('shows the NeuXelec logo next to the app name when opened from NeuXelec', () => {
    renderFromHostApp('NeuXelec');
    expect(screen.getByAltText('NeuXelec logo')).toBeInTheDocument();
    // The logo is an icon without the name in it, so the name stays
    expect(screen.getByText('Opened from NeuXelec')).toBeInTheDocument();
  });

  it('shows only the app name when opened from any other host app', () => {
    renderFromHostApp('My Host App');
    expect(screen.getByText('Opened from My Host App')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /logo/i })).not.toBeInTheDocument();
  });
});

describe('PatientView — Save Scene', () => {
  const saveButton = () => screen.queryByRole('button', { name: 'Save Scene' });
  const dropImage = async () => {
    const file = makeFile('sub-01_T1w.nii');
    await act(async () => {
      await FileDropZone.mock.lastCall[0].onFiles([
        { file, path: 'study/sub-01/anat/sub-01_T1w.nii' },
      ]);
    });
    return file;
  };

  it('is disabled until files are loaded, and hidden while the banner is collapsed', async () => {
    renderPatientView();
    expect(saveButton()).toBeDisabled();
    await dropImage();
    expect(saveButton()).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse banner' }));
    expect(saveButton()).toBeNull();
  });

  it('asks for a name and downloads the scene', async () => {
    downloadTextFile.mockClear();
    renderPatientView();
    const file = await dropImage();
    // what the real NiiViewer hands over
    NiiViewer.mock.lastCall[0].getImagingSceneRef.current = () => ({
      images: [{ files: [file], settings: { opacity: 0.5 } }],
    });
    await userEvent.click(saveButton());
    expect(screen.getByLabelText('Name')).toHaveValue('sub-01_T1w');
    await userEvent.keyboard('Onset{Enter}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const [content, fileName, mimeType] = downloadTextFile.mock.lastCall;
    expect([fileName, mimeType]).toEqual(['Onset.videpe.json', 'application/json']);
    expect(JSON.parse(content)).toMatchObject({
      name: 'Onset',
      files: {
        recording: null,
        imaging: [{ path: 'sub-01/anat/sub-01_T1w.nii', settings: { opacity: 0.5 } }],
      },
      view: { eegPanelSize: 50, panelsSwapped: false },
    });
  });

  const dropRecording = async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'EDF',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    renderPatientView();
    await act(async () => {
      await FileDropZone.mock.lastCall[0].onFiles([{ file: makeFile('a.edf'), path: 'a.edf' }]);
    });
  };
  const saveAndRead = async () => {
    await userEvent.click(saveButton());
    await userEvent.keyboard('{Enter}');
    return JSON.parse(downloadTextFile.mock.lastCall[0]);
  };

  it("saves the EEG panel's view", async () => {
    await dropRecording();
    const view = { recording: { startTime: 5 }, topography: { enabled: true } };
    EegViewer.mock.lastCall[0].getEegSceneRef.current = () => view;
    expect(await saveAndRead()).toMatchObject({ files: { recording: 'a.edf' }, view });
  });

  it('lists every kind of file, by its path in the dropped folder', async () => {
    checkEegFiles.mockReturnValue({
      formatName: 'BrainVision',
      complete: true,
      missing: [],
      warning: null,
    });
    detectAndLoadEEG.mockResolvedValue({ channelNames: ['A'], fs: 1, tMax: 100 });
    renderPatientView();
    const electrodes = new File(['name\tx\ty\tz\nA\t1\t2\t3\n'], 'cap.tsv');
    const files = {
      'eeg/rec.eeg': makeFile('rec.eeg'),
      'eeg/rec.vhdr': makeFile('rec.vhdr'),
      'eeg/cap.tsv': electrodes,
      'esi/filters.mat': makeFile('filters.mat'),
      'anat/t1.nii': makeFile('t1.nii'),
      'anat/cortex.gii': makeFile('cortex.gii'),
    };
    await act(async () => {
      await FileDropZone.mock.lastCall[0].onFiles(
        Object.entries(files).map(([path, file]) => ({ file, path }))
      );
    });
    // what the real NiiViewer hands over: the files of the layers it was given
    const { layers, getImagingSceneRef } = NiiViewer.mock.lastCall[0];
    getImagingSceneRef.current = () => ({
      images: layers.map((layer) => ({ files: layer.files, settings: {} })),
    });
    expect((await saveAndRead()).files).toEqual({
      recording: 'eeg/rec.vhdr',
      electrodes: 'eeg/cap.tsv',
      inverseSolution: 'esi/filters.mat',
      montage: null,
      imaging: [
        { path: 'anat/t1.nii', settings: {} },
        { path: 'anat/cortex.gii', settings: {} },
      ],
    });
  });

  it('saves the montage as a file with the name of the scene', async () => {
    await dropRecording();
    const montage = { text: '<Montage/>' };
    EegViewer.mock.lastCall[0].getEegSceneRef.current = () => ({ recording: {}, montage });
    downloadTextFile.mockClear();
    await userEvent.click(saveButton());
    await userEvent.keyboard('Onset{Enter}');
    expect(downloadTextFile.mock.calls.map(([, fileName]) => fileName)).toEqual([
      'Onset.videpe.json',
      'Onset.mtg',
    ]);
    expect(downloadTextFile.mock.lastCall[0]).toBe('<Montage/>');
    const scene = JSON.parse(downloadTextFile.mock.calls[0][0]);
    expect(scene.files.montage).toEqual({ path: 'Onset.mtg' });
    expect(scene.view).not.toHaveProperty('montage');
  });

  it('saves whether the electrodes and ESI are on, also before they can be shown', async () => {
    await dropRecording();
    act(() => EegViewer.mock.lastCall[0].onEsiEnabledChange(true));
    const { view } = await saveAndRead();
    expect(view.electrodes).toEqual({ enabled: false });
    expect(view.esi).toEqual({ enabled: true });
  });

  it("saves the imaging panel's view with the electrodes' and ESI's settings", async () => {
    await dropRecording();
    await dropImage();
    act(() => EegViewer.mock.lastCall[0].onElectrodeRenderChange(true));
    NiiViewer.mock.lastCall[0].getImagingSceneRef.current = () => ({
      images: [],
      imaging: { sliceType: 'axial' },
      electrodes: { nodeScale: 2 },
    });
    expect((await saveAndRead()).view).toMatchObject({
      imaging: { sliceType: 'axial' },
      electrodes: { enabled: true, nodeScale: 2 },
      esi: { enabled: false },
    });
  });

  it("isn't there when opened from another app, which has no files to open again", () => {
    render(
      <HostAppSessionContext.Provider
        value={{ client: { getSession: () => new Promise(() => {}) }, appName: 'NeuXelec' }}
      >
        <MemoryRouter>
          <PatientView />
        </MemoryRouter>
      </HostAppSessionContext.Provider>
    );
    expect(saveButton()).toBeNull();
  });
});
