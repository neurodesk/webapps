import { describe, it, expect } from 'vitest';
import {
  buildScene,
  getDefaultSceneName,
  getMontageFileName,
  getSceneFileName,
} from '@/utils/buildVidepeScene';
import { indexBidsFiles } from '@/utils/indexBidsFiles';
import {
  getImagingView,
  getPanelLayout,
  getRecordingView,
  getSceneDefaults,
  getSceneImages,
  parseScene,
} from '@/utils/videpeScene';

const ROOT = 'sub-01/';
const file = (path) => Object.assign(new File(['x'], path.split('/').pop()), { testPath: path });
const getFilePath = (f) => f.testPath;

const recording = file(`${ROOT}eeg/sub-01_task-rest_eeg.vhdr`);
const electrodes = file(`${ROOT}eeg/sub-01_electrodes.tsv`);
const t1 = file(`${ROOT}anat/sub-01_T1w.nii`);
const slices = ['IM1.dcm', 'IM2.dcm'].map((name) => file(`${ROOT}dicom/T2/${name}`));

const LAYOUT = { maximized: null, leftPercent: 50, swapped: false };
const build = (files, view = {}) =>
  buildScene({
    name: 'Onset',
    files: { images: [], ...files },
    view: { panelLayout: LAYOUT, ...view },
    getFilePath,
  });

describe('buildScene', () => {
  it('lists the loaded files by their path, and the images with their settings', () => {
    const images = [{ files: [t1], settings: { colormap: 'gray' } }];
    expect(build({ recording, electrodes, images })).toEqual({
      videpe: 'scene',
      version: 1,
      name: 'Onset',
      files: {
        recording: 'sub-01/eeg/sub-01_task-rest_eeg.vhdr',
        electrodes: 'sub-01/eeg/sub-01_electrodes.tsv',
        inverseSolution: null,
        montage: null,
        imaging: [{ path: 'sub-01/anat/sub-01_T1w.nii', settings: { colormap: 'gray' } }],
      },
      view: { eegPanelSize: 50, panelsSwapped: false },
    });
  });

  it('gives back the same recording view and panels when it is read', () => {
    const view = {
      recording: { startTime: 40, windowSize: 10, badChannels: ['T3'], stacked: false },
      topography: { enabled: true, tab: 'matrix' },
      panelLayout: { maximized: 'left', leftPercent: 62.5, swapped: true },
    };
    const scene = parseScene(JSON.stringify(build({ recording }, view)));
    const items = [{ file: recording, path: `study/${recording.testPath}` }];
    expect(getRecordingView(scene, items)).toMatchObject({
      ...view.recording,
      topographyEnabled: true,
      topographyTab: 'matrix',
    });
    expect(getPanelLayout(scene, items)).toEqual(view.panelLayout);
  });

  it('gives back the same imaging view, electrodes and ESI when it is read', () => {
    const view = {
      electrodes: { enabled: true, electrodeDisplayMode: 'voltage' },
      esi: { enabled: true, isEsiVolume: true, position: 2, cal_min: 0.3 },
      imaging: {
        sliceType: 'coronal',
        radiologicalConvention: true,
        camera: { azimuth: 200, elevation: -15, zoom: 1.4 },
        crosshair: [12, -30, 8],
        slicePanZoom: [1, 2, 3, 2.5],
        clipPlane: [0.2, 180, 0],
        performanceMode: true,
        canvasExpanded: false,
      },
    };
    const scene = parseScene(JSON.stringify(build({ recording }, view)));
    const items = [{ file: recording, path: `study/${recording.testPath}` }];
    expect(getImagingView(scene)).toEqual(view.imaging);
    expect(getRecordingView(scene, items)).toMatchObject({
      electrodes: view.electrodes,
      esi: view.esi,
      esiPosition: 2,
    });
  });

  it('leaves out the maximized panel when both are shown', () => {
    expect(build({}).view).not.toHaveProperty('maximizedPanel');
    const right = { ...LAYOUT, maximized: 'right' };
    expect(build({}, { panelLayout: right }).view.maximizedPanel).toBe('imaging');
  });

  it("names the montage's template, or the file saved next to the scene", () => {
    const template = { template: 'LongBipolar_10-20' };
    expect(build({ montage: template }).files.montage).toEqual(template);
    expect(build({ montage: { text: '<Montage/>' } }).files.montage).toEqual({ path: 'Onset.mtg' });
  });

  it('lists a DICOM series once, by its folder', () => {
    const images = [
      { files: slices, settings: { opacity: 1 } },
      { files: slices, settings: { opacity: 0.5 } }, // a folder that was converted to two volumes
    ];
    expect(build({ images }).files.imaging).toEqual([
      { path: 'sub-01/dicom/T2', settings: { opacity: 1 } },
    ]);
  });

  it('lists a loose DICOM file by its own name', () => {
    const images = [{ files: [file('IM1.dcm')], settings: {} }];
    expect(build({ images }).files.imaging[0].path).toBe('IM1.dcm');
  });

  it('is found again when the dataset is dropped', () => {
    const images = [t1, slices].map((files) => ({ files: [files].flat(), settings: {} }));
    const scene = parseScene(JSON.stringify(build({ recording, electrodes, images })));
    const items = [recording, electrodes, t1, ...slices].map((f) => ({
      file: f,
      path: `study/${f.testPath}`,
    }));
    const index = indexBidsFiles(items);
    const {
      missing,
      recording: found,
      companions,
    } = getSceneDefaults(index, scene, index.sessions[0]);
    expect(missing).toEqual([]);
    expect(found.selected.items[0].file).toBe(recording);
    expect(companions.electrodes.selected.item.file).toBe(electrodes);
    expect(getSceneImages(scene, items).map((image) => image.files)).toEqual([[t1], slices]);
  });
});

describe('getDefaultSceneName', () => {
  it("is the recording's name without its suffix, else the first image's", () => {
    const images = [{ files: [t1], settings: {} }];
    expect(getDefaultSceneName({ recording, images })).toBe('sub-01_task-rest');
    expect(getDefaultSceneName({ recording: file('night 1.edf'), images })).toBe('night 1');
    expect(getDefaultSceneName({ recording: null, images })).toBe('sub-01_T1w');
  });
});

describe('getMontageFileName', () => {
  it("is the scene's file name with the montage extension", () => {
    expect(getMontageFileName('sub-01 onset')).toBe('sub-01_onset.mtg');
    expect(getMontageFileName('??')).toBeNull();
  });
});

describe('getSceneFileName', () => {
  it('makes a valid file name of the scene name', () => {
    expect(getSceneFileName(' sub-01 onset: left/right? ')).toBe(
      'sub-01_onset_left_right.videpe.json'
    );
    expect(getSceneFileName('sub-01_desc-onset.videpe.json')).toBe('sub-01_desc-onset.videpe.json');
  });

  it('is null when nothing usable is left', () => {
    expect(getSceneFileName('  ')).toBeNull();
    expect(getSceneFileName('??')).toBeNull();
  });
});
