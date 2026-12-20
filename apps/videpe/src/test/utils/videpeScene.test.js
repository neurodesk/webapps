import { describe, it, expect } from 'vitest';
import { indexBidsFiles } from '@/utils/indexBidsFiles';
import {
  findSceneSession,
  getSceneDefaults,
  getImagingView,
  getPanelLayout,
  getRecordingView,
  getSceneImages,
  parseScene,
  readScenes,
} from '@/utils/videpeScene';

// A dropped { file, path } item, as the drop zones hand it on
const item = (path) => ({ file: new File(['x'], path.split('/').pop()), path });
const items = (...paths) => paths.map(item);

const scene = (files, extra = {}) =>
  JSON.stringify({ videpe: 'scene', version: 1, name: 'test', files, ...extra });

describe('parseScene', () => {
  it('reads the name, files and view of a scene file', () => {
    const parsed = parseScene(
      scene(
        {
          recording: 'sub-01/eeg/sub-01_task-rest_eeg.vhdr',
          electrodes: 'sub-01/eeg/sub-01_electrodes.tsv',
          inverseSolution: null,
          montage: { template: 'LongBipolar_10-20' },
          imaging: [{ path: 'sub-01/anat/sub-01_T1w.nii', settings: { colormap: 'gray' } }],
        },
        { view: { recording: { startTime: 12.5 } } }
      )
    );
    expect(parsed).toEqual({
      name: 'test',
      files: {
        recording: 'sub-01/eeg/sub-01_task-rest_eeg.vhdr',
        electrodes: 'sub-01/eeg/sub-01_electrodes.tsv',
        inverseSolution: null,
        montage: { template: 'LongBipolar_10-20' },
        imaging: [{ path: 'sub-01/anat/sub-01_T1w.nii', settings: { colormap: 'gray' } }],
      },
      view: { recording: { startTime: 12.5 } },
    });
  });

  it('fills in what a scene leaves out, so every file slot is there', () => {
    expect(parseScene(scene({ recording: 'sub-01/eeg/a.edf' }))).toEqual({
      name: 'test',
      files: {
        recording: 'sub-01/eeg/a.edf',
        electrodes: null,
        inverseSolution: null,
        montage: null,
        imaging: [],
      },
      view: {},
    });
  });

  it('ignores keys it does not know, so a newer version still loads what it can', () => {
    const parsed = parseScene(
      JSON.stringify({ videpe: 'scene', version: 2, files: {}, extra: 1, view: { future: true } })
    );
    expect(parsed.files.recording).toBeNull();
    expect(parsed).not.toHaveProperty('extra');
  });

  it('rejects a file that is not a VIDEPE scene', () => {
    expect(() => parseScene('{ not json')).toThrow(/not a valid VIDEPE scene/i);
    expect(() => parseScene(JSON.stringify({ Name: 'BIDS sidecar' }))).toThrow(
      /not a valid VIDEPE scene/i
    );
    expect(() => parseScene(JSON.stringify({ videpe: 'scene', version: 0 }))).toThrow(
      /not a valid VIDEPE scene/i
    );
  });

  it('says where the JSON error is', () => {
    // A missing comma after line 2
    expect(() => parseScene('{\n  "videpe": "scene"\n  "version": 1\n}')).toThrow(
      /line 3 column 3/
    );
  });

  it('says what is missing in a JSON file that is not a scene', () => {
    expect(() => parseScene(JSON.stringify({ Name: 'BIDS sidecar' }))).toThrow(/"videpe": "scene"/);
    expect(() => parseScene(JSON.stringify({ videpe: 'scene' }))).toThrow(/"version"/);
  });

  it('treats values of the wrong type as left out', () => {
    const parsed = parseScene(
      scene(
        { recording: 5, electrodes: {}, montage: { path: 7 }, imaging: [{ path: 1 }, null] },
        { name: { en: 'test' }, view: null }
      )
    );
    expect(parsed).toEqual({
      name: '',
      files: {
        recording: null,
        electrodes: null,
        inverseSolution: null,
        montage: null,
        imaging: [],
      },
      view: {},
    });
  });
});

describe('readScenes', () => {
  it("adds each scene's parsed contents to the index, null for a file that is not a scene", async () => {
    const sceneItem = (path, text) => ({ file: new File([text], path.split('/').pop()), path });
    const index = indexBidsFiles([
      item('study/sub-01/eeg/sub-01_task-rest_eeg.edf'),
      sceneItem('study/derivatives/videpe/a.videpe.json', scene({ recording: 'sub-01/eeg/a.edf' })),
      sceneItem('study/derivatives/videpe/b.videpe.json', '{ not json'),
    ]);
    const read = await readScenes(index);
    expect(read.scenes.map((s) => [s.label, s.content?.files.recording ?? null])).toEqual([
      ['a', 'sub-01/eeg/a.edf'],
      ['b', null],
    ]);
    expect(read.scenes[1].content).toBeNull();
    expect(read.scenes[1].error).toMatch(/line 1 column 3/);
    expect(read.scenes[0].error).toBeNull();
    expect(read.recordings).toBe(index.recordings); // the rest of the index stays as it was
  });
});

describe('findSceneSession', () => {
  const index = indexBidsFiles(
    items(
      'study/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.edf',
      'study/sub-01/ses-2/eeg/sub-01_ses-2_task-rest_eeg.edf',
      'study/sub-02/eeg/sub-02_task-rest_eeg.edf',
      'study/sub-02/anat/sub-02_T1w.nii'
    )
  );
  const find = (subject, session, files) =>
    findSceneSession(index, { subject, session, content: files && parseScene(scene(files)) })?.id ??
    null;
  const idOf = (subject, session) =>
    index.sessions.find((s) => s.subject === subject && s.session === session).id;

  it("takes the scene's own subject and session", () => {
    expect(find('01', '2', { recording: null })).toBe(idOf('01', '2'));
  });

  it('takes the session of its files when the scene itself has none', () => {
    expect(find('01', null, { recording: 'sub-01/ses-2/eeg/sub-01_ses-2_task-rest_eeg.edf' })).toBe(
      idOf('01', '2')
    );
    expect(find(null, null, { recording: 'sub-02/eeg/sub-02_task-rest_eeg.edf' })).toBe(
      idOf('02', null)
    );
    expect(find(null, null, { imaging: [{ path: 'sub-02/anat/sub-02_T1w.nii' }] })).toBe(
      idOf('02', null)
    );
  });

  it("falls back to its subject's first session, else none", () => {
    expect(find('01', null, { recording: 'not/dropped.edf' })).toBe(idOf('01', '1'));
    expect(find('01', null, null)).toBe(idOf('01', '1')); // a scene that can't be read
    expect(find(null, null, null)).toBeNull();
  });
});

describe('getSceneDefaults', () => {
  const DATASET = items(
    'study/dataset_description.json',
    'study/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr',
    'study/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.eeg',
    'study/sub-01/ses-1/eeg/sub-01_ses-1_electrodes.tsv',
    'study/sub-01/ses-1/anat/sub-01_ses-1_T1w.nii',
    'study/sub-01/ses-1/anat/sub-01_ses-1_FLAIR.nii',
    'study/derivatives/prep/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_desc-clean_eeg.edf',
    'study/derivatives/loc/sub-01/ses-1/eeg/sub-01_ses-1_space-T1w_electrodes.tsv',
    'study/derivatives/src/sub-01/ses-1/eeg/sub-01_ses-1_inversefilters.mat',
    'study/derivatives/fs/sub-01/anat/T1.mgz'
  );
  const index = indexBidsFiles(DATASET);
  const ses1 = index.sessions[0];
  const defaultsFor = (files) => getSceneDefaults(index, parseScene(scene(files)), ses1);

  it("selects the scene's recording and companions instead of the defaults", () => {
    const defaults = defaultsFor({
      recording: 'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr', // raw, not the derivative
      electrodes: 'sub-01/ses-1/eeg/sub-01_ses-1_electrodes.tsv',
      inverseSolution: null,
      montage: null,
    });
    expect(defaults.recording.selected.id).toBe('sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg');
    // The session's other recordings stay on offer
    expect(defaults.recording.candidates).toHaveLength(2);
    expect(defaults.companions.electrodes.selected.path).toBe(
      'sub-01/ses-1/eeg/sub-01_ses-1_electrodes.tsv'
    );
    // null in the scene means none, even when a candidate exists
    expect(defaults.companions.inverseSolution.candidates).toHaveLength(1);
    expect(defaults.companions.inverseSolution.selected).toBeNull();
    expect(defaults.missing).toEqual([]);
  });

  it("checks the scene's images and offers the session's other images unchecked", () => {
    const defaults = defaultsFor({
      recording: null,
      imaging: [{ path: 'derivatives/fs/sub-01/anat/T1.mgz' }],
    });
    expect(defaults.recording.selected).toBeNull();
    expect(defaults.imaging.map((i) => [i.image.id, i.checked])).toEqual([
      ['derivatives/fs/sub-01/anat/T1.mgz', true],
      ['sub-01/ses-1/anat/sub-01_ses-1_FLAIR.nii', false],
      ['sub-01/ses-1/anat/sub-01_ses-1_T1w.nii', false], // the default would check it
    ]);
  });

  it('matches paths on their ending, so a scene finds its files when only part of the dataset is dropped', () => {
    // Only the session folder dropped: the index path starts at ses-1/, the scene's at sub-01/
    const defaults = getSceneDefaults(
      indexBidsFiles(items('ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr')),
      parseScene(scene({ recording: 'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr' })),
      { id: '01/1', subject: '01', session: '1' }
    );
    expect(defaults.recording.selected).not.toBeNull();
  });

  // Saved scenes name their montage only by its file name, as they don't know where it's put
  it("takes the file in the scene's own folder when more have its name", () => {
    const folders = ['derivatives/videpe', 'derivatives/videpe/sub-02'];
    const twoMontages = indexBidsFiles(
      items(
        'study/dataset_description.json',
        'study/sub-02/eeg/sub-02_task-rest_eeg.edf',
        ...folders.flatMap((folder) => [
          `study/${folder}/Onset.mtg`,
          `study/${folder}/Onset.videpe.json`,
        ])
      )
    );
    const content = parseScene(
      scene({
        recording: 'sub-02/eeg/sub-02_task-rest_eeg.edf',
        montage: { path: 'Onset.mtg' },
      })
    );
    for (const folder of folders) {
      const { companions } = getSceneDefaults(
        twoMontages,
        content,
        twoMontages.sessions[0],
        `${folder}/Onset.videpe.json`
      );
      expect(companions.montage.selected.path).toBe(`${folder}/Onset.mtg`);
    }
  });

  it('notes a path that several files fit, when nothing tells which one is meant', () => {
    const copies = indexBidsFiles(
      items(
        'study/dataset_description.json',
        'study/derivatives/prep/sub-02/eeg/sub-02_electrodes.tsv',
        'study/sub-02/eeg/sub-02_electrodes.tsv',
        'study/sub-02/eeg/sub-02_task-rest_eeg.edf'
      )
    );
    const defaultsWith = (electrodes, scenePath) =>
      getSceneDefaults(
        copies,
        parseScene(scene({ recording: 'sub-02/eeg/sub-02_task-rest_eeg.edf', electrodes })),
        copies.sessions[0],
        scenePath
      );
    // Only the name, as it's saved for a file that was dropped on its own
    const defaults = defaultsWith('sub-02_electrodes.tsv');
    expect(defaults.ambiguous).toEqual([{ path: 'sub-02_electrodes.tsv', count: 2 }]);
    expect(defaults.companions.electrodes.selected).not.toBeNull();
    // Clear which one: its full path, or the one next to the scene
    expect(defaultsWith('sub-02/eeg/sub-02_electrodes.tsv').ambiguous).toEqual([]);
    expect(defaultsWith('sub-02_electrodes.tsv', 'sub-02/eeg/x.videpe.json').ambiguous).toEqual([]);
  });

  it('lists the paths the drop does not hold as missing, and loads the rest', () => {
    const defaults = defaultsFor({
      recording: 'sub-01/ses-1/eeg/sub-01_ses-1_task-sleep_eeg.vhdr',
      electrodes: 'derivatives/loc/sub-01/ses-1/eeg/sub-01_ses-1_space-T1w_electrodes.tsv',
      montage: { path: 'derivatives/videpe/sub-01/bipolar.mtg' },
      imaging: [{ path: 'sub-01/ses-1/anat/sub-01_ses-1_T2w.nii' }],
    });
    expect(defaults.missing).toEqual([
      'sub-01/ses-1/eeg/sub-01_ses-1_task-sleep_eeg.vhdr',
      'derivatives/videpe/sub-01/bipolar.mtg',
      'sub-01/ses-1/anat/sub-01_ses-1_T2w.nii',
    ]);
    // Without its recording, the scene's electrodes aren't offered (they belong to a recording)
    expect(defaults.recording.selected).toBeNull();
  });

  it('offers and selects a montage template next to the montage files', () => {
    const defaults = defaultsFor({
      recording: 'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr',
      montage: { template: 'LongBipolar_10-20' },
    });
    const { candidates, selected } = defaults.companions.montage;
    expect(selected.template).toBe('LongBipolar_10-20');
    expect(candidates).toContain(selected);
    expect(defaults.missing).toEqual([]);
  });
});

describe('getSceneImages', () => {
  it("pairs each of the scene's images with its picked files, in the scene's order", () => {
    const picked = items(
      'study/sub-01/eeg/sub-01_eeg.edf',
      'study/sub-01/anat/sub-01_T1w.nii',
      'study/sub-01/anat/sub-01_T2w.nii',
      'study/sourcedata/sub-01/anat/MPRAGE/IM1.dcm',
      'study/sourcedata/sub-01/anat/MPRAGE/IM2.dcm'
    );
    const content = parseScene(
      scene({
        imaging: [
          { path: 'sourcedata/sub-01/anat/MPRAGE', settings: { opacity: 0.5 } }, // a DICOM folder
          { path: 'sub-01/anat/sub-01_FLAIR.nii' }, // not picked
          { path: 'sub-01/anat/sub-01_T1w.nii', settings: { colormap: 'gray' } },
        ],
      })
    );
    expect(
      getSceneImages(content, picked).map(({ files, settings }) => [
        files.map((f) => f.name),
        settings,
      ])
    ).toEqual([
      [['IM1.dcm', 'IM2.dcm'], { opacity: 0.5 }],
      [['sub-01_T1w.nii'], { colormap: 'gray' }],
    ]);
  });

  it('is empty without a scene', () => {
    expect(getSceneImages(null, items('sub-01/anat/sub-01_T1w.nii'))).toEqual([]);
  });
});

describe('getImagingView', () => {
  const viewFor = (imaging) => getImagingView(parseScene(scene({}, { view: { imaging } })));

  it('reads how the Neuroimaging panel shows its layers', () => {
    const imaging = {
      sliceType: 'multiplanar',
      radiologicalConvention: true,
      camera: { azimuth: 200, elevation: -15, zoom: 1.4 },
      crosshair: [12, -30.5, 8],
      slicePanZoom: [1, 2, 3, 2.5],
      clipPlane: [0.2, 180, 0],
      performanceMode: false,
      canvasExpanded: true,
    };
    expect(viewFor(imaging)).toEqual(imaging);
  });

  it('leaves out unusable values', () => {
    expect(
      viewFor({
        sliceType: 'oblique', // not valid
        radiologicalConvention: 'yes', // not boolean
        camera: { azimuth: 200, elevation: -15 }, // no zoom
        crosshair: [12, -30.5], // no z
        slicePanZoom: [1, 2, 3, 0], // zoom 0
        clipPlane: [0, 180, '0'], // invalid number
        performanceMode: 1, // not boolean
        canvasExpanded: null, // not boolean
        unknown: true, // nonexisting
      })
    ).toEqual({});
    expect(viewFor('3d')).toEqual({});
    expect(viewFor(undefined)).toEqual({});
  });

  it('is null without a scene', () => {
    expect(getImagingView(null)).toBeNull();
  });
});

describe('getPanelLayout', () => {
  const recording = 'sub-01/eeg/sub-01_eeg.edf';
  const image = 'sub-01/anat/sub-01_T1w.nii';
  const layoutFor = (view, picked = [recording, image]) => {
    const files = { recording, imaging: [{ path: image }] };
    return getPanelLayout(parseScene(scene(files, { view })), items(...picked));
  };
  const maximizedFor = (view, picked) => layoutFor(view, picked).maximized;

  it("gives the EEG panel's share of the screen and whether the panels are swapped", () => {
    expect(layoutFor({ eegPanelSize: 60, panelsSwapped: true })).toEqual({
      maximized: null,
      leftPercent: 60,
      swapped: true,
    });
    const defaults = { maximized: null, leftPercent: null, swapped: false };
    expect(layoutFor({})).toEqual(defaults);
    expect(layoutFor({ eegPanelSize: '60', panelsSwapped: 1 })).toEqual(defaults);
  });

  it("gives the maximized panel's side, or null", () => {
    expect(maximizedFor({ maximizedPanel: 'eeg' })).toBe('left');
    expect(maximizedFor({ maximizedPanel: 'imaging' })).toBe('right');
    expect(maximizedFor({ maximizedPanel: 'topography' })).toBeNull();
    expect(maximizedFor({})).toBeNull();
  });

  it("is null for a panel whose files weren't picked, as that would hide the other one", () => {
    expect(maximizedFor({ maximizedPanel: 'eeg' }, [image])).toBeNull();
    expect(maximizedFor({ maximizedPanel: 'imaging' }, [recording])).toBeNull();
    // the electrodes and ESI are shown in the imaging panel too
    const esi = { enabled: true };
    expect(maximizedFor({ maximizedPanel: 'imaging', esi }, [recording])).toBe('right');
  });
});

describe('the two 3D cameras', () => {
  const recording = 'sub-01/eeg/sub-01_eeg.edf';
  const IMAGING_CAMERA = { azimuth: 200, elevation: -15, zoom: 1.4 };
  const TOPOGRAPHY_CAMERA = { azimuth: 30, elevation: 60, zoom: 1.2 };
  // The camera each panel gets for a scene with these two
  const camerasFor = (imagingCamera, topographyCamera) => {
    const view = { imaging: { camera: imagingCamera }, topography: { camera: topographyCamera } };
    const parsed = parseScene(scene({ recording }, { view }));
    return [
      getImagingView(parsed).camera,
      getRecordingView(parsed, items(recording)).topographyCamera,
    ];
  };

  it('are each used when the scene has both', () => {
    expect(camerasFor(IMAGING_CAMERA, TOPOGRAPHY_CAMERA)).toEqual([
      IMAGING_CAMERA,
      TOPOGRAPHY_CAMERA,
    ]);
  });

  it('follow the other one when missing or unusable', () => {
    expect(camerasFor(IMAGING_CAMERA, undefined)).toEqual([IMAGING_CAMERA, IMAGING_CAMERA]);
    expect(camerasFor({ azimuth: 200 }, TOPOGRAPHY_CAMERA)).toEqual([
      TOPOGRAPHY_CAMERA,
      TOPOGRAPHY_CAMERA,
    ]);
  });

  it('are left out when the scene has neither', () => {
    expect(camerasFor(undefined, undefined)).toEqual([undefined, null]);
  });
});

describe("getRecordingView's ESI position", () => {
  const recording = 'sub-01/eeg/sub-01_eeg.edf';
  const positionFor = (position) => {
    const parsed = parseScene(scene({ recording }, { view: { esi: { enabled: true, position } } }));
    return getRecordingView(parsed, items(recording)).esiPosition;
  };

  it('is a card number, counted from 1', () => {
    expect(positionFor(2)).toBe(2);
    expect([0, -1, 1.5, '2', undefined].map(positionFor)).toEqual([null, null, null, null, null]);
  });
});

describe("getRecordingView's topography window", () => {
  const recording = 'sub-01/eeg/sub-01_eeg.edf';
  const windowFor = (window) => {
    const parsed = parseScene(scene({ recording }, { view: { topography: { window } } }));
    return getRecordingView(parsed, items(recording)).topographyWindow;
  };
  const WINDOW = { x: 10, y: 20, width: 30, height: 40 };

  it('is its place and size, and whether it is maximized', () => {
    expect(windowFor(WINDOW)).toEqual({ ...WINDOW, maximized: false });
    expect(windowFor({ ...WINDOW, maximized: true })).toEqual({ ...WINDOW, maximized: true });
  });

  it('is left out when a part is missing or unusable', () => {
    expect(windowFor(undefined)).toBeNull();
    expect(windowFor({ ...WINDOW, width: undefined })).toBeNull();
    expect(windowFor({ ...WINDOW, height: 0 })).toBeNull();
    expect(windowFor({ ...WINDOW, x: '10' })).toBeNull();
  });
});

describe('getRecordingView', () => {
  const picked = items('study/sub-01/eeg/sub-01_task-rest_eeg.vhdr');
  const viewFor = (view, recording = 'sub-01/eeg/sub-01_task-rest_eeg.vhdr') =>
    getRecordingView(parseScene(scene({ recording }, { view })), picked);

  it("reads the recording's plot settings and whether the topography is shown", () => {
    expect(
      viewFor({
        recording: {
          startTime: 40,
          windowSize: 10,
          timeStep: 2,
          snapshotTime: 42.5,
          range: 50,
          visibleChannelCount: 8,
          firstVisibleChannel: 3.5,
          stacked: true,
          badChannels: ['Fp1', 'T3'],
          channelTypes: { Fp1: 'SEEG', T3: 'other', T4: 'muscle', T5: 1 }, // upper or lower case
          globalFilters: { eeg: { highPass: 0.5 } },
        },
        topography: { enabled: true, tab: 'matrix' },
        electrodes: { enabled: true, nodeScale: 2 },
        esi: { enabled: true, isEsiVolume: false },
      })
    ).toEqual({
      startTime: 40,
      windowSize: 10,
      timeStep: 2,
      snapshotTime: 42.5,
      range: 50,
      visibleChannelCount: 8,
      firstVisibleChannel: 3.5,
      stacked: true,
      badChannels: ['Fp1', 'T3'],
      channelTypes: { Fp1: 'seeg', T3: 'other' },
      globalFilters: { eeg: { highPass: 0.5 } },
      topographyEnabled: true,
      topographyTab: 'matrix',
      topographyCamera: null,
      topographyWindow: null,
      esiPosition: null,
      electrodes: { enabled: true, nodeScale: 2 },
      esi: { enabled: true, isEsiVolume: false },
    });
  });

  it('leaves out what is missing or not a usable value', () => {
    const empty = {
      startTime: null,
      windowSize: null,
      timeStep: null,
      snapshotTime: null,
      range: null,
      visibleChannelCount: null,
      firstVisibleChannel: null,
      stacked: false,
      badChannels: [],
      channelTypes: {},
      globalFilters: null,
      topographyEnabled: false,
      topographyTab: null,
      topographyCamera: null,
      topographyWindow: null,
      esiPosition: null,
      electrodes: { enabled: false },
      esi: { enabled: false },
    };
    expect(viewFor({})).toEqual(empty);
    expect(viewFor({ recording: null, topography: null })).toEqual(empty);
    expect(
      viewFor({
        recording: {
          startTime: -1,
          windowSize: '10',
          timeStep: 0,
          snapshotTime: null,
          range: 0,
          visibleChannelCount: 2.5,
          firstVisibleChannel: 0,
          stacked: 'yes',
          badChannels: 'Fp1',
          channelTypes: 'SEEG',
          globalFilters: [0.5, 70],
        },
        topography: { enabled: 'yes', tab: 'connectome' },
        electrodes: { enabled: 1 },
        esi: 'volume',
      })
    ).toEqual(empty);
  });

  it("is null without a scene, or when another recording than the scene's is picked", () => {
    expect(getRecordingView(null, picked)).toBeNull();
    expect(viewFor({ recording: { startTime: 40 } }, 'sub-02/eeg/other.edf')).toBeNull();
    expect(viewFor({ recording: { startTime: 40 } }, null)).toBeNull();
  });
});
