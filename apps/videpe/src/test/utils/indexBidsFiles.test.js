import { describe, it, expect } from 'vitest';
import {
  parseEntities,
  indexBidsFiles,
  needsSelection,
  getSessionDefaults,
  getCompanionDefaults,
} from '@/utils/indexBidsFiles';

// A dropped { file, path } item, as the drop zones hand it on. `size` (bytes) is set without
// allocating the data.
const item = (path, size = 1) => {
  const file = new File(['x'], path.split('/').pop());
  Object.defineProperty(file, 'size', { value: size });
  return { file, path };
};
const items = (...paths) => paths.map((path) => item(path));

const paths = (indexedFiles) => indexedFiles.map((f) => f.path);
const findRecording = (index, id) => index.recordings.find((r) => r.id === id);
const findSession = (index, subject, session) =>
  index.sessions.find((s) => s.subject === subject && s.session === session);

// A two-subject BIDS root, dropped as the folder `study`: raw data, derivatives with a
// pipeline folder (loc, freesurfer) and without one (derivatives/sub-02/...)
const STUDY = items(
  'study/dataset_description.json',
  'study/participants.tsv',
  'study/README',
  'study/code/convert.py',
  // sub-01, session 1: an iEEG recording (BrainVision: header, data, markers) and a CT
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.vhdr',
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.eeg',
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.vmrk',
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.json',
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_channels.tsv',
  'study/sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv',
  'study/sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz',
  'study/sub-01/ses-1/anat/sub-01_ses-1_T1w.json',
  'study/sub-01/ses-1/func/sub-01_ses-1_task-rest_bold.nii.gz',
  // sub-01, session 2: a second recording, with its own electrodes
  'study/sub-01/ses-2/ieeg/sub-01_ses-2_task-sleep_ieeg.edf',
  'study/sub-01/ses-2/ieeg/sub-01_ses-2_electrodes.tsv',
  // sub-02: a scalp EEG recording
  'study/sub-02/eeg/sub-02_task-rest_eeg.edf',
  'study/sub-02/eeg/sub-02_electrodes.tsv',
  'study/sub-02/anat/sub-02_T1w.nii.gz',
  // derivatives with a pipeline folder
  'study/derivatives/loc/sub-01/ses-1/ieeg/sub-01_ses-1_space-T1w_electrodes.tsv',
  'study/derivatives/loc/sub-01/ses-1/anat/sub-01_ses-1_space-T1w_CT.nii.gz',
  'study/derivatives/freesurfer/sub-01/anat/T1.mgz', // no sub- in the name, no session
  'study/derivatives/freesurfer/sub-01/anat/lh.pial',
  'study/derivatives/videpe/sub-01/sub-01_bipolar.mtg', // no modality folder
  // derivatives without a pipeline folder
  'study/derivatives/sub-02/eeg/sub-02_desc-eloreta_inversefilters.mat'
);

describe('parseEntities', () => {
  it('reads the key-value entities from a BIDS file name', () => {
    expect(parseEntities('sub-01_ses-1_task-rest_run-2_ieeg.vhdr')).toEqual({
      sub: '01',
      ses: '1',
      task: 'rest',
      run: '2',
    });
  });

  it('ignores the suffix and every extension', () => {
    expect(parseEntities('sub-01_space-T1w_CT.nii.gz')).toEqual({ sub: '01', space: 'T1w' });
  });

  it('returns no entities for a name without any', () => {
    expect(parseEntities('T1.mgz')).toEqual({});
    expect(parseEntities('lh.pial')).toEqual({});
  });
});

describe('indexBidsFiles — paths, subjects and sources', () => {
  it('makes paths relative to the BIDS root (the folder with dataset_description.json)', () => {
    const index = indexBidsFiles(STUDY);
    expect(index.root).toBe('study');
    expect(paths(index.files)).toContain('sub-02/eeg/sub-02_task-rest_eeg.edf');
    expect(paths(index.files)).toContain('derivatives/freesurfer/sub-01/anat/T1.mgz');
  });

  it('finds the root without dataset_description.json, from the first sub-* or derivatives folder', () => {
    const index = indexBidsFiles(
      items(
        'zipped.zip/study/sub-01/eeg/sub-01_task-rest_eeg.edf',
        'zipped.zip/study/derivatives/x/sub-01/anat/T1.mgz'
      )
    );
    expect(paths(index.files)).toEqual([
      'sub-01/eeg/sub-01_task-rest_eeg.edf',
      'derivatives/x/sub-01/anat/T1.mgz',
    ]);
  });

  it('takes subject and session from the folders, or else from the file name', () => {
    const index = indexBidsFiles(STUDY);
    const t1 = index.files.find((f) => f.path.endsWith('freesurfer/sub-01/anat/T1.mgz'));
    expect(t1).toMatchObject({ subject: '01', session: null, modality: 'anat' });
    const ct = index.files.find((f) => f.path.endsWith('_CT.nii.gz'));
    expect(ct).toMatchObject({ subject: '01', session: '1', modality: 'anat' });
  });

  it('trusts the folders over a file name that disagrees with them', () => {
    const index = indexBidsFiles(
      items(
        'sub-19/ieeg/sub-19_task-rest_ieeg.edf',
        // Copied from sub-19 and not renamed: it belongs to sub-123 ses-1, where it was put
        'derivatives/prep/sub-123/ses-1/anat/sub-19_ses-1_T1w.nii.gz'
      )
    );
    expect(index.files[1]).toMatchObject({ subject: '123', session: '1' });
    expect(index.sessions.map((s) => s.id)).toEqual(['19/', '123/1']);
  });

  it('takes subject and session from the file name when there are no such folders', () => {
    const index = indexBidsFiles(
      items('sub-01/ieeg/sub-01_ieeg.edf', 'derivatives/prep/sub-01_ses-2_inversefilters.mat')
    );
    expect(index.files[1]).toMatchObject({ subject: '01', session: '2' });
  });

  it('labels each file raw, derivatives/<pipeline>, or derivatives without a pipeline folder', () => {
    const index = indexBidsFiles(STUDY);
    const sourceOf = (end) => index.files.find((f) => f.path.endsWith(end)).source;
    expect(sourceOf('sub-02_task-rest_eeg.edf')).toBe('raw');
    expect(sourceOf('freesurfer/sub-01/anat/T1.mgz')).toBe('derivatives/freesurfer');
    expect(sourceOf('sub-02_desc-eloreta_inversefilters.mat')).toBe('derivatives');
  });

  it('labels the original data under sourcedata/ as sourcedata, not raw', () => {
    const index = indexBidsFiles(
      items('sub-01/anat/sub-01_T1w.nii.gz', 'sourcedata/sub-01/anat/T1_MPRAGE/IM0001.dcm')
    );
    expect(index.files.map((f) => f.source)).toEqual(['raw', 'sourcedata']);
  });

  it('leaves out dataset-level files without a subject (README, code/, participants.tsv)', () => {
    const index = indexBidsFiles(STUDY);
    expect(paths(index.files)).not.toContain('README');
    expect(paths(index.files)).not.toContain('code/convert.py');
    expect(paths(index.files)).not.toContain('participants.tsv');
  });

  it('recognises a BIDS drop by its sub-* folders, and a loose drop as not BIDS', () => {
    expect(indexBidsFiles(STUDY).isBids).toBe(true);
    expect(indexBidsFiles(items('rec.edf', 'T1.nii.gz')).isBids).toBe(false);
  });

  it('does not take loose files with BIDS names for a BIDS drop (no sub-* folder)', () => {
    const loose = items('sub-19_T1w.nii', 'sub-20_T1w.nii');
    expect(indexBidsFiles(loose).isBids).toBe(false);
    expect(needsSelection(indexBidsFiles(loose))).toBe(false);
  });
});

describe('indexBidsFiles — recordings', () => {
  it('lists every recording once, with all its parts (BrainVision header + data)', () => {
    const index = indexBidsFiles(STUDY);
    expect(index.recordings.map((r) => r.id)).toEqual([
      'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg',
      'sub-01/ses-2/ieeg/sub-01_ses-2_task-sleep_ieeg',
      'sub-02/eeg/sub-02_task-rest_eeg',
    ]);
    const rest = findRecording(index, 'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg');
    expect(rest.items.map((i) => i.file.name).sort()).toEqual([
      'sub-01_ses-1_task-rest_ieeg.eeg',
      'sub-01_ses-1_task-rest_ieeg.vhdr',
    ]);
  });

  it('describes a recording by subject, session, modality, source and a short label', () => {
    const index = indexBidsFiles(STUDY);
    expect(findRecording(index, 'sub-01/ses-2/ieeg/sub-01_ses-2_task-sleep_ieeg')).toMatchObject({
      subject: '01',
      session: '2',
      modality: 'ieeg',
      source: 'raw',
      label: 'task-sleep',
    });
    expect(findRecording(index, 'sub-02/eeg/sub-02_task-rest_eeg')).toMatchObject({
      subject: '02',
      session: null,
      modality: 'eeg',
      label: 'task-rest',
    });
  });

  it('sorts subjects and sessions by number, so sub-19 comes before sub-123', () => {
    const index = indexBidsFiles(
      items(
        'sub-123/eeg/sub-123_task-rest_eeg.edf',
        'sub-19/ses-10/eeg/sub-19_ses-10_task-rest_eeg.edf',
        'sub-19/ses-2/eeg/sub-19_ses-2_task-rest_eeg.edf'
      )
    );
    expect(index.recordings.map((r) => `${r.subject}/${r.session}`)).toEqual([
      '19/2',
      '19/10',
      '123/null',
    ]);
  });

  it('labels a recording without entities by its file name without extension', () => {
    const index = indexBidsFiles(items('sub-01/eeg/recording.vhdr', 'sub-01/eeg/recording.eeg'));
    expect(index.recordings[0].label).toBe('recording');
  });
});

describe('indexBidsFiles — subjects and sessions', () => {
  const sessionIds = (index) => index.sessions.map((s) => `${s.subject}/${s.session}`);

  it('lists every session of every subject; files without a session belong to all of them', () => {
    expect(sessionIds(indexBidsFiles(STUDY))).toEqual(['01/1', '01/2', '02/null']);
  });

  it('lists a subject with only images, and sorts subjects by number', () => {
    const index = indexBidsFiles(
      items('sub-123/eeg/sub-123_task-rest_eeg.edf', 'sub-19/anat/sub-19_T1w.nii.gz')
    );
    expect(sessionIds(index)).toEqual(['19/null', '123/null']);
  });
});

describe('getCompanionDefaults', () => {
  const index = indexBidsFiles(STUDY);
  const rest = findRecording(index, 'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg');

  it('offers the electrode files of the same subject, session and modality, derivatives first', () => {
    const { electrodes } = getCompanionDefaults(index, rest);
    expect(paths(electrodes.candidates)).toEqual([
      'derivatives/loc/sub-01/ses-1/ieeg/sub-01_ses-1_space-T1w_electrodes.tsv',
      'sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv',
    ]);
    expect(electrodes.selected).toBe(electrodes.candidates[0]);
  });

  it("doesn't mix up eeg/ and seeg/, though seeg/ isn't an official BIDS folder", () => {
    const subject = indexBidsFiles(
      items(
        'sub-01/eeg/rest.edf',
        'sub-01/eeg/cap.elc',
        'sub-01/seeg/night.edf',
        'sub-01/seeg/shafts.elc'
      )
    );
    const { electrodes } = getCompanionDefaults(
      subject,
      findRecording(subject, 'sub-01/seeg/night')
    );
    expect(paths(electrodes.candidates)).toEqual(['sub-01/seeg/shafts.elc']);
  });

  // E.g. two inverse solutions for the recording that's already loaded
  it("offers a session's files for a drop without any recordings", () => {
    const loose = indexBidsFiles(items('a_inversefilters.mat', 'b_inversefilters.mat'));
    const { inverseSolution } = getCompanionDefaults(loose, null, loose.sessions[0]);
    expect(paths(inverseSolution.candidates)).toEqual([
      'a_inversefilters.mat',
      'b_inversefilters.mat',
    ]);
    expect(inverseSolution.selected.path).toBe('a_inversefilters.mat');
  });

  it('offers nothing without a recording when the drop does have recordings', () => {
    const { electrodes } = getCompanionDefaults(index, null, index.sessions[0]);
    expect(electrodes).toEqual({ candidates: [], selected: null });
  });

  describe('in a folder that is not BIDS', () => {
    const electrodesFor = (recordingId, ...filePaths) => {
      const folder = indexBidsFiles(items(...filePaths));
      const { electrodes } = getCompanionDefaults(folder, findRecording(folder, recordingId));
      return { candidates: paths(electrodes.candidates), selected: electrodes.selected?.path };
    };

    it('puts the files next to the recording first, and selects one of those', () => {
      expect(
        electrodesFor(
          'p1/seeg/night',
          'p1/eeg/rest.edf',
          'p1/eeg/cap.elc',
          'p1/seeg/night.edf',
          'p1/seeg/shafts.elc'
        )
      ).toEqual({
        candidates: ['p1/seeg/shafts.elc', 'p1/eeg/cap.elc'],
        selected: 'p1/seeg/shafts.elc',
      });
    });

    it("offers the files next to another recording, but doesn't select them", () => {
      expect(
        electrodesFor('p1/seeg/night', 'p1/eeg/rest.edf', 'p1/eeg/cap.elc', 'p1/seeg/night.edf')
      ).toEqual({ candidates: ['p1/eeg/cap.elc'], selected: undefined });
    });

    it('selects a file from a folder without recordings', () => {
      expect(
        electrodesFor('p1/eeg/rest', 'p1/eeg/rest.edf', 'p1/electrodes/cap.elc').selected
      ).toBe('p1/electrodes/cap.elc');
    });
  });

  it('offers a file without a modality folder, or without a session, to every matching recording', () => {
    const { montage } = getCompanionDefaults(index, rest);
    expect(paths(montage.candidates)).toEqual(['derivatives/videpe/sub-01/sub-01_bipolar.mtg']);
  });

  it('does not offer files of another subject, another session or another modality', () => {
    const sleep = findRecording(index, 'sub-01/ses-2/ieeg/sub-01_ses-2_task-sleep_ieeg');
    const { electrodes, inverseSolution } = getCompanionDefaults(index, sleep);
    expect(paths(electrodes.candidates)).toEqual(['sub-01/ses-2/ieeg/sub-01_ses-2_electrodes.tsv']);
    expect(inverseSolution.candidates).toEqual([]); // sub-02's .mat is not offered
    expect(inverseSolution.selected).toBeNull();
  });

  it('offers the inverse solution from derivatives without a pipeline folder', () => {
    const eeg = findRecording(index, 'sub-02/eeg/sub-02_task-rest_eeg');
    const { inverseSolution } = getCompanionDefaults(index, eeg);
    expect(paths(inverseSolution.candidates)).toEqual([
      'derivatives/sub-02/eeg/sub-02_desc-eloreta_inversefilters.mat',
    ]);
  });

  it('offers every .mat as inverse solution, *_inversefilters.mat first and pre-selected', () => {
    const mats = indexBidsFiles(
      items(
        'sub-01/eeg/sub-01_task-rest_eeg.edf',
        'sub-01/eeg/sub-01_inversefilters.mat',
        'derivatives/src/sub-01/eeg/sub-01_leadfield.mat',
        'derivatives/src/sub-01/eeg/sub-01_meth-eloreta_inversefilters.mat',
        'derivatives/ica/sub-01/eeg/sub-01_desc-infomax_mixing.mat'
      )
    );
    const { inverseSolution } = getCompanionDefaults(mats, mats.recordings[0]);
    expect(paths(inverseSolution.candidates)).toEqual([
      'derivatives/src/sub-01/eeg/sub-01_meth-eloreta_inversefilters.mat',
      'sub-01/eeg/sub-01_inversefilters.mat',
      'derivatives/ica/sub-01/eeg/sub-01_desc-infomax_mixing.mat',
      'derivatives/src/sub-01/eeg/sub-01_leadfield.mat',
    ]);
    expect(inverseSolution.selected).toBe(inverseSolution.candidates[0]);
  });

  it('lists a .mat with another name, but does not pre-select it', () => {
    const mats = indexBidsFiles(
      items('sub-01/eeg/sub-01_task-rest_eeg.edf', 'sub-01/eeg/my_inverse.mat')
    );
    const { inverseSolution } = getCompanionDefaults(mats, mats.recordings[0]);
    expect(paths(inverseSolution.candidates)).toEqual(['sub-01/eeg/my_inverse.mat']);
    expect(inverseSolution.selected).toBeNull();
  });

  it('never offers sidecars or the BrainVision marker file', () => {
    const companions = getCompanionDefaults(index, rest);
    const { imaging } = getSessionDefaults(index, findSession(index, '01', '1'));
    const offered = [
      ...companions.electrodes.candidates,
      ...companions.inverseSolution.candidates,
      ...companions.montage.candidates,
      ...imaging.map((i) => ({ path: i.image.id })),
    ].map((f) => f.path);
    expect(offered.some((p) => /\.(json|vmrk)$|_channels\.tsv$/.test(p))).toBe(false);
  });
});

describe('indexBidsFiles — photos', () => {
  it('leaves out .jpg and .png figures, which loose drops do load', () => {
    const index = indexBidsFiles(
      items(
        'sub-01/anat/sub-01_T1w.nii.gz',
        'derivatives/src/sub-01/eeg/sub-01_leadfield.jpg',
        'derivatives/spk/sub-01/eeg/sub-01_task-avgspk_topo.png',
        'sub-01/anat/photo.JPEG'
      )
    );
    expect(paths(index.files)).toEqual(['sub-01/anat/sub-01_T1w.nii.gz']);
  });
});

describe('indexBidsFiles — which files are images', () => {
  const imageNames = (...filePaths) =>
    indexBidsFiles(items(...filePaths)).images.map((image) => image.id.split('/').pop());

  it.each([
    'sub-01_T1w.nii',
    'sub-01_T1w.nii.gz',
    'T1.mgz',
    'ct.nrrd',
    'ct.MHA',
    'fod.mif',
    'lh.pial',
    'rh.white',
    'sub-01_hemi-L_pial.surf.gii',
    'cortex.stl',
    'cortex.vtk',
    'tracts.trk',
    'tracts.tck',
    'network.jcon',
    // less common
    'fod.mif.gz',
    'tracts.trk.gz',
    'bundles.tt',
    'bundles.tract',
    'brain.vmr',
    'brain.v16',
    'brain.srf',
    'pet.v',
    'cortex.dfs',
    'cortex.nv',
    'cortex.off',
    'cortex.byu',
    'cortex.wrl',
    'cortex.x3d',
    'cortex.fsm',
  ])('offers %s', (name) => {
    expect(imageNames(`derivatives/prep/sub-01/anat/${name}`)).toEqual([name]);
  });

  it.each([
    // FreeSurfer and fMRIPrep files that only make sense with another file, or aren't images
    'lh.aparc.annot',
    'lh.cortex.label',
    'lh.curv',
    'aseg.stats',
    'talairach.xfm',
    'sub-01_from-T1w_to-MNI_xfm.h5',
    'recon-all.log',
    // values per vertex, without a surface
    'sub-01_hemi-L_thickness.shape.gii',
    'sub-01_hemi-L_aparc.label.gii',
    'sub-01_hemi-L_bold.func.gii',
    // CIFTI: ends in .nii, but isn't a volume
    'sub-01_bold.dtseries.nii',
    'sub-01_aparc.dlabel.nii',
    // the header of an image in a second file, while VIDEPE loads one file per image
    'ct.hdr',
    'ct.mhd',
    'epi+orig.HEAD',
    // NiiVue reads these, but they're often something else
    'eyetracking.asc',
    'features.npy',
    // a file without extension is only DICOM in the original data
    'build-stamp',
  ])('leaves out %s', (name) => {
    expect(imageNames(`derivatives/prep/sub-01/anat/${name}`)).toEqual([]);
  });

  it('leaves out a README next to the images', () => {
    expect(imageNames('sub-01/anat/sub-01_T1w.nii', 'sub-01/anat/README')).toEqual([
      'sub-01_T1w.nii',
    ]);
  });
});

describe('indexBidsFiles — images', () => {
  it('lists each image file as one image, labelled by its file name', () => {
    const index = indexBidsFiles(items('sub-01/anat/sub-01_T1w.nii.gz'));
    expect(index.images).toEqual([
      expect.objectContaining({
        id: 'sub-01/anat/sub-01_T1w.nii.gz',
        label: 'sub-01_T1w.nii.gz',
        subject: '01',
        session: null,
        modality: 'anat',
        source: 'raw',
        items: [expect.objectContaining({ path: 'sub-01/anat/sub-01_T1w.nii.gz' })],
      }),
    ]);
  });

  it('lists a folder of DICOM files (.dcm or without extension) as one image with all its files', () => {
    const index = indexBidsFiles(
      items(
        'sourcedata/sub-01/anat/T1_MPRAGE/IM0001.dcm',
        'sourcedata/sub-01/anat/T1_MPRAGE/IM0002.DCM',
        'sourcedata/sub-01/anat/T1_MPRAGE/IM0003',
        'sourcedata/sub-01/anat/FLAIR/IM0001.dcm'
      )
    );
    expect(index.images.map((i) => [i.id, i.label, i.items.length])).toEqual([
      ['sourcedata/sub-01/anat/FLAIR', 'FLAIR (DICOM, 1 file)', 1],
      ['sourcedata/sub-01/anat/T1_MPRAGE', 'T1_MPRAGE (DICOM, 3 files)', 3],
    ]);
  });

  it('keeps a DICOM series apart from the other images in its folder', () => {
    const index = indexBidsFiles(
      items('sub-01/anat/sub-01_T1w.nii.gz', 'sub-01/anat/IM0001.dcm', 'sub-01/anat/IM0002.dcm')
    );
    expect(index.images.map((i) => i.label)).toEqual([
      'anat (DICOM, 2 files)',
      'sub-01_T1w.nii.gz',
    ]);
  });
});

describe('indexBidsFiles — scenes', () => {
  it('lists every *.videpe.json as a scene with its subject and session, apart from the files', () => {
    const index = indexBidsFiles(
      items(
        'study/dataset_description.json',
        'study/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.edf',
        'study/derivatives/videpe/sub-01/ses-1/sub-01_ses-1_task-rest_desc-onset.videpe.json',
        'study/derivatives/videpe/overview.VIDEPE.json' // any case, and without a subject
      )
    );
    expect(index.scenes).toEqual([
      expect.objectContaining({
        id: 'derivatives/videpe/overview.VIDEPE.json',
        label: 'overview',
        subject: null,
        session: null,
      }),
      expect.objectContaining({
        id: 'derivatives/videpe/sub-01/ses-1/sub-01_ses-1_task-rest_desc-onset.videpe.json',
        label: 'sub-01_ses-1_task-rest_desc-onset',
        subject: '01',
        session: '1',
        item: expect.objectContaining({ path: expect.stringMatching(/desc-onset\.videpe\.json$/) }),
      }),
    ]);
    expect(paths(index.files)).toEqual(['sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.edf']);
  });

  it('lists no scenes for a drop without scene files', () => {
    expect(indexBidsFiles(STUDY).scenes).toEqual([]);
  });
});

describe('indexBidsFiles — montages saved with a scene', () => {
  const saved = (folder) => [
    `study/${folder}/Onset.videpe.json`,
    `study/${folder}/Onset.mtg`,
    `study/${folder}/sub-01_other.mtg`,
  ];
  const recording = 'study/sub-01/eeg/sub-01_task-rest_eeg.edf';

  it('are listed apart, also without a subject, so the files are only offered with the scene', () => {
    for (const folder of ['derivatives/videpe/sub-01', 'derivatives/videpe']) {
      const index = indexBidsFiles(items(recording, ...saved(folder)));
      expect(paths(index.sceneMontages)).toEqual([`${folder}/Onset.mtg`]);
      expect(index.sessions).toHaveLength(1);
      const { montage } = getCompanionDefaults(index, index.recordings[0]);
      expect(paths(montage.candidates)).toEqual([`${folder}/sub-01_other.mtg`]);
    }
  });

  it("don't count as files to open a scene with", () => {
    const index = indexBidsFiles(items('Onset.videpe.json', 'Onset.mtg'));
    expect(index.files).toEqual([]);
    expect(needsSelection(index)).toBe(false);
  });
});

describe('getSessionDefaults — recordings', () => {
  it('offers the recordings of the subject and session, derivatives first, the first one selected', () => {
    const index = indexBidsFiles(
      items(
        'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.vhdr',
        'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.eeg',
        'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.edf',
        'derivatives/prep/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_desc-cleaned_eeg.edf',
        'sub-01/ses-2/eeg/sub-01_ses-2_task-rest_eeg.edf'
      )
    );
    const { recording } = getSessionDefaults(index, findSession(index, '01', '1'));
    expect(recording.candidates.map((r) => r.id)).toEqual([
      'derivatives/prep/sub-01/ses-1/eeg/sub-01_ses-1_task-rest_desc-cleaned_eeg',
      'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg',
      'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg',
    ]);
    expect(recording.selected).toBe(recording.candidates[0]);
  });

  it('offers no recording for a subject with only images', () => {
    const index = indexBidsFiles(
      items('sub-01/eeg/sub-01_task-rest_eeg.edf', 'sub-02/anat/sub-02_T1w.nii.gz')
    );
    const { recording, imaging } = getSessionDefaults(index, findSession(index, '02', null));
    expect(recording).toEqual({ candidates: [], selected: null });
    expect(imaging.map((i) => i.image.id)).toEqual(['sub-02/anat/sub-02_T1w.nii.gz']);
  });
});

describe('getSessionDefaults — imaging', () => {
  const index = indexBidsFiles(STUDY);
  const ses1 = findSession(index, '01', '1');

  it('offers the images of the same subject and session (or without a session), derivatives first', () => {
    const { imaging } = getSessionDefaults(index, ses1);
    expect(imaging.map((i) => i.image.id)).toEqual([
      'derivatives/freesurfer/sub-01/anat/T1.mgz',
      'derivatives/freesurfer/sub-01/anat/lh.pial',
      'derivatives/loc/sub-01/ses-1/anat/sub-01_ses-1_space-T1w_CT.nii.gz',
      'sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz',
      'sub-01/ses-1/func/sub-01_ses-1_task-rest_bold.nii.gz',
    ]);
  });

  // An anat/ folder often holds more than you want to load at once, e.g. several atlases
  it('checks no images', () => {
    const { imaging } = getSessionDefaults(index, ses1);
    expect(imaging.filter((i) => i.checked)).toEqual([]);
  });

  it('offers the sourcedata/ images after the raw ones', () => {
    const withSource = indexBidsFiles(
      items(
        'sourcedata/sub-01/anat/T1_MPRAGE/IM0001.dcm',
        'sub-01/anat/sub-01_T1w.nii.gz',
        'derivatives/fs/sub-01/anat/T1.mgz'
      )
    );
    const { imaging } = getSessionDefaults(withSource, findSession(withSource, '01', null));
    expect(imaging.map((i) => i.image.id)).toEqual([
      'derivatives/fs/sub-01/anat/T1.mgz',
      'sub-01/anat/sub-01_T1w.nii.gz',
      'sourcedata/sub-01/anat/T1_MPRAGE',
    ]);
  });

  it('does not offer images of another subject or session', () => {
    const { imaging } = getSessionDefaults(index, findSession(index, '02', null));
    expect(imaging.map((i) => i.image.id)).toEqual(['sub-02/anat/sub-02_T1w.nii.gz']);
  });
});

describe('needsSelection', () => {
  // One subject, one recording, raw data only: loads straight away
  const SIMPLE = [
    'sub-01/eeg/sub-01_task-rest_eeg.vhdr',
    'sub-01/eeg/sub-01_task-rest_eeg.eeg',
    'sub-01/eeg/sub-01_electrodes.tsv',
    'sub-01/anat/sub-01_T1w.nii.gz',
  ];

  it('is false for one subject with one recording and raw data only', () => {
    expect(needsSelection(indexBidsFiles(items(...SIMPLE)))).toBe(false);
  });

  // Only one of each can be loaded, so the user picks: in a dataset, in any other folder, and for
  // loose files
  describe.each([
    ['a BIDS dataset', 'sub-01/eeg/', 'sub-01/ieeg/'],
    ['another folder', 'patient/eeg/', 'patient/seeg/'],
    ['loose files', '', ''],
  ])('with competing files in %s', (_, folder, otherFolder) => {
    const isOpenedFor = (...names) =>
      needsSelection(
        indexBidsFiles(items(`${folder}rest.edf`, ...names.map((name) => `${otherFolder}${name}`)))
      );

    it.each([
      ['two recordings', ['sleep.edf']],
      ['two recordings of different formats', ['sleep.vhdr', 'sleep.eeg']],
      ['two electrode files', ['cap.elc', 'rest_electrodes.tsv']],
      ['two inverse solutions', ['a_inversefilters.mat', 'leadfield.mat']],
      ['two montages', ['bipolar.mtg', 'average.mtg']],
    ])('is true for %s', (__, names) => {
      expect(isOpenedFor(...names)).toBe(true);
    });

    it('is false for one of each, with an image', () => {
      expect(isOpenedFor('cap.elc', 'filters.mat', 'bipolar.mtg', 'T1.nii')).toBe(false);
    });

    it('does not count other tables as electrode files', () => {
      expect(isOpenedFor('cap.elc', 'rest_events.tsv', 'rest_channels.tsv')).toBe(false);
    });
  });

  it('is false for the two files of one BrainVision recording, also when their names differ', () => {
    expect(needsSelection(indexBidsFiles(items('rest.vhdr', 'rest.eeg')))).toBe(false);
    expect(needsSelection(indexBidsFiles(items('rest.vhdr', 'data.eeg')))).toBe(false);
    expect(needsSelection(indexBidsFiles(items('a.vhdr', 'a.eeg', 'b.vhdr', 'b.eeg')))).toBe(true);
  });

  it('is true for more than one subject, even when only one has a recording', () => {
    const index = indexBidsFiles(items(...SIMPLE, 'sub-02/anat/sub-02_T1w.nii.gz'));
    expect(needsSelection(index)).toBe(true);
  });

  it('is true for more than one session of one subject', () => {
    const index = indexBidsFiles(
      items(
        'sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.edf',
        'sub-01/ses-2/anat/sub-01_ses-2_T1w.nii.gz'
      )
    );
    expect(needsSelection(index)).toBe(true);
  });

  it('is false for one session next to session-less files (e.g. anat/ shared by all sessions)', () => {
    const index = indexBidsFiles(
      items('sub-01/ses-1/eeg/sub-01_ses-1_task-rest_eeg.edf', 'sub-01/anat/sub-01_T1w.nii.gz')
    );
    expect(needsSelection(index)).toBe(false);
  });

  it('is true when there are files under derivatives/', () => {
    const index = indexBidsFiles(items(...SIMPLE, 'derivatives/freesurfer/sub-01/anat/T1.mgz'));
    expect(needsSelection(index)).toBe(true);
  });

  it('is true for more than 4 images, and false for exactly 4', () => {
    const images = (n) =>
      Array.from({ length: n }, (_, i) => `sub-01/anat/sub-01_run-${i}_T1w.nii.gz`);
    expect(needsSelection(indexBidsFiles(items(...SIMPLE.slice(0, 3), ...images(4))))).toBe(false);
    expect(needsSelection(indexBidsFiles(items(...SIMPLE.slice(0, 3), ...images(5))))).toBe(true);
  });

  it('counts a DICOM series as one image, not one per file', () => {
    const slices = Array.from({ length: 10 }, (_, i) => `sub-01/anat/dicom/IM${i}.dcm`);
    expect(needsSelection(indexBidsFiles(items(...SIMPLE, ...slices)))).toBe(false);
  });

  it('is true when there are files under sourcedata/', () => {
    const index = indexBidsFiles(items(...SIMPLE, 'sourcedata/sub-01/anat/T1/IM0001.dcm'));
    expect(needsSelection(index)).toBe(true);
  });

  it('is true for images adding up to more than 500 MB, and false at exactly 500 MB', () => {
    const MB = 1024 * 1024;
    const withImages = (...sizes) =>
      indexBidsFiles([
        ...items(...SIMPLE.slice(0, 3)),
        ...sizes.map((size, i) => item(`sub-01/anat/sub-01_run-${i}_T1w.nii.gz`, size)),
      ]);
    expect(needsSelection(withImages(250 * MB, 250 * MB))).toBe(false);
    expect(needsSelection(withImages(250 * MB, 250 * MB + 1))).toBe(true);
  });

  it('has the same image limits for a folder that is not a BIDS dataset', () => {
    const MB = 1024 * 1024;
    const withImages = (...sizes) =>
      indexBidsFiles([
        item('patient/eeg/rest.edf'),
        ...sizes.map((size, i) => item(`patient/anat/atlas${i}.nii`, size)),
      ]);
    expect(needsSelection(withImages(1, 1, 1, 1))).toBe(false);
    expect(needsSelection(withImages(1, 1, 1, 1, 1))).toBe(true);
    expect(needsSelection(withImages(500 * MB))).toBe(false);
    expect(needsSelection(withImages(500 * MB, 1))).toBe(true);
  });

  it('is false for many or large loose images: those were picked one by one', () => {
    const loose = [
      ...items('a.edf', '1.nii', '2.nii', '3.nii', '4.nii'),
      item('5.nii', 3 * 1024 ** 3),
    ];
    expect(needsSelection(indexBidsFiles(loose))).toBe(false);
  });

  it('is true for a BIDS drop with a scene file, even when it holds nothing else to choose', () => {
    const index = indexBidsFiles(items(...SIMPLE, 'sub-01/sub-01_desc-onset.videpe.json'));
    expect(needsSelection(index)).toBe(true);
  });

  it('is true for the whole two-subject study', () => {
    expect(needsSelection(indexBidsFiles(STUDY))).toBe(true);
  });
});

describe('indexBidsFiles — a folder with a scene that is not a BIDS dataset', () => {
  const FOLDER = items(
    'case/night 1.vhdr',
    'case/night 1.eeg',
    'case/positions.tsv',
    'case/images/sub-01_T1w.nii',
    'case/images/sub-02_T1w.nii',
    'case/onset.videpe.json'
  );

  it('opens the selection screen, unlike the same folder without the scene', () => {
    expect(needsSelection(indexBidsFiles(FOLDER))).toBe(true);
    expect(needsSelection(indexBidsFiles(FOLDER.slice(0, -1)))).toBe(false);
    expect(needsSelection(indexBidsFiles(FOLDER.slice(-1)))).toBe(false); // nothing to select
  });

  it('takes all files as one group, also with subjects in their names', () => {
    const index = indexBidsFiles(FOLDER);
    expect(index.sessions).toEqual([{ id: '/', subject: null, session: null }]);
    expect(index.scenes[0].subject).toBeNull();

    const { recording, imaging } = getSessionDefaults(index, index.sessions[0]);
    expect(recording.selected.label).toBe('night 1');
    expect(recording.selected.source).toBe('case');
    expect(imaging.map(({ image, checked }) => [image.label, checked])).toEqual([
      ['sub-01_T1w.nii', false],
      ['sub-02_T1w.nii', false],
    ]);
  });

  it('offers any .tsv as electrode positions, without selecting it by default', () => {
    const index = indexBidsFiles(FOLDER);
    const { electrodes } = getCompanionDefaults(index, index.recordings[0]);
    expect(paths(electrodes.candidates)).toEqual(['case/positions.tsv']);
    expect(electrodes.selected).toBeNull();
  });
});
