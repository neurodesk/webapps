import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, within } from '@testing-library/react';
import { BidsSelectionDialog } from '@/components/BidsSelectionDialog';
import { indexBidsFiles } from '@/utils/indexBidsFiles';
import { readScenes } from '@/utils/videpeScene';

const MB = 1024 * 1024;

// A dropped { file, path } item, as the drop zones hand it on. `size` (bytes) is set without
// allocating the data.
const item = (path, size = MB) => {
  const file = new File(['x'], path.split('/').pop());
  Object.defineProperty(file, 'size', { value: size });
  return { file, path };
};

// sub-01 has two sessions, raw and derivative recordings, electrodes and images; sub-02 has
// only a recording; sub-03 only an image
const STUDY = [
  item('study/dataset_description.json'),
  item('study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.vhdr', 0.1 * MB),
  item('study/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.eeg', 40 * MB),
  item('study/sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv'),
  item('study/sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz', 21 * MB),
  item('study/sub-01/ses-2/ieeg/sub-01_ses-2_task-sleep_ieeg.trc', 900 * MB),
  item('study/sub-02/eeg/sub-02_task-rest_eeg.edf', 20 * MB),
  item('study/sub-03/anat/sub-03_T1w.nii.gz', 15 * MB),
  item(
    'study/derivatives/prep/sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_desc-clean_ieeg.edf',
    30 * MB
  ),
  item('study/derivatives/loc/sub-01/ses-1/ieeg/sub-01_ses-1_space-T1w_electrodes.tsv'),
  item('study/derivatives/freesurfer/sub-01/anat/T1.mgz', 16 * MB),
  item('study/derivatives/freesurfer/sub-01/anat/lh.pial', 9 * MB),
  item('study/derivatives/videpe/sub-01/sub-01_bipolar.mtg'),
];

function setup(items = STUDY, index = indexBidsFiles(items)) {
  const onLoad = vi.fn();
  const onCancel = vi.fn();
  render(<BidsSelectionDialog index={index} onLoad={onLoad} onCancel={onCancel} />);
  return { onLoad, onCancel };
}

const loadedNames = (onLoad) => onLoad.mock.calls[0][0].map((i) => i.file.name).sort();
const subjects = () => screen.getByRole('radiogroup', { name: /subjects/i });
const recordings = () => screen.getByRole('radiogroup', { name: /recording/i });
const chooseSession = (name) => fireEvent.click(within(subjects()).getByRole('radio', { name }));
const imageBox = (name) => screen.getByRole('checkbox', { name: new RegExp(name) });
const load = () => fireEvent.click(screen.getByRole('button', { name: 'Load' }));
// A recording folder's collapsible heading, e.g. 'raw · ieeg'
const folderButton = (heading) =>
  within(recordings()).getByRole('button', { name: new RegExp(`^${heading}`) });
const openFolder = (heading) => fireEvent.click(folderButton(heading));
// The same for the imaging folders, e.g. 'raw · anat'
const imagingFolderButton = (heading) =>
  within(screen.getByTestId('bids-imaging')).getByRole('button', {
    name: new RegExp(`^${heading}`),
  });
// The checkbox next to an imaging folder, and those of the images themselves
const folderBox = (heading) =>
  screen.getByRole('checkbox', { name: `Select all images in ${heading}` });
const imageBoxes = () =>
  screen
    .queryAllByRole('checkbox')
    .filter((box) => !box.getAttribute('aria-label')?.startsWith('Select all'));
const openImagingFolder = (heading) => fireEvent.click(imagingFolderButton(heading));

describe('BidsSelectionDialog — subjects and sessions', () => {
  it('is a dialog titled with the dataset folder', () => {
    setup();
    expect(screen.getByRole('dialog', { name: /choose what to load/i })).toHaveTextContent('study');
  });

  it('has a radio per subject, and per session below it, including a subject with only images', () => {
    setup();
    expect(
      within(subjects())
        .getAllByRole('radio')
        .map((r) => r.getAttribute('aria-label'))
    ).toEqual(['sub-01', 'sub-01 · ses-1', 'sub-01 · ses-2', 'sub-02', 'sub-03']);
  });

  it('selects the first subject and its first session by default', () => {
    setup();
    expect(within(subjects()).getByRole('radio', { name: 'sub-01' })).toBeChecked();
    expect(within(subjects()).getByRole('radio', { name: 'sub-01 · ses-1' })).toBeChecked();
  });

  it('selects the subject too when one of its sessions is clicked', () => {
    setup();
    chooseSession('sub-02');
    chooseSession('sub-01 · ses-2');
    expect(within(subjects()).getByRole('radio', { name: 'sub-01' })).toBeChecked();
    expect(within(recordings()).getByRole('radio', { name: /task-sleep/ })).toBeChecked();
  });

  it('checks no session of a subject that is not selected', () => {
    setup();
    chooseSession('sub-02');
    expect(within(subjects()).getByRole('radio', { name: 'sub-01 · ses-1' })).not.toBeChecked();
    expect(within(subjects()).getByRole('radio', { name: 'sub-01 · ses-2' })).not.toBeChecked();
  });

  it('selects the first session when a subject with sessions is clicked', () => {
    setup();
    chooseSession('sub-01 · ses-2');
    chooseSession('sub-02');
    chooseSession('sub-01');
    expect(within(subjects()).getByRole('radio', { name: 'sub-01 · ses-1' })).toBeChecked();
  });
});

describe('BidsSelectionDialog — scenes', () => {
  const sceneItem = (path, content) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    return { file: new File([text], path.split('/').pop()), path };
  };
  const scene = (name, files, view) => ({ videpe: 'scene', version: 1, name, files, view });

  // A scene for the whole dataset (about sub-02), three for sub-01 ses-1 (one without a name, one
  // with files that weren't dropped) and a broken one for sub-02
  const WITH_SCENES = [
    ...STUDY,
    sceneItem(
      'study/derivatives/videpe/overview.videpe.json',
      scene('Dataset overview', { recording: 'sub-02/eeg/sub-02_task-rest_eeg.edf' })
    ),
    sceneItem(
      'study/derivatives/videpe/sub-01/ses-1/sub-01_ses-1_task-rest_desc-onset.videpe.json',
      scene(
        'Seizure onset',
        {
          recording: 'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.vhdr', // raw, not the default
          electrodes: 'sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv',
          montage: { template: 'LongBipolar_10-20' },
          imaging: [{ path: 'sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz' }],
        },
        { recording: { startTime: 12 } }
      )
    ),
    sceneItem(
      'study/derivatives/videpe/sub-01/ses-1/sub-01_ses-1_desc-sleep.videpe.json',
      scene('', { recording: null })
    ),
    sceneItem(
      'study/derivatives/videpe/sub-01/ses-1/sub-01_ses-1_desc-partial.videpe.json',
      scene('Partial', {
        recording: 'sub-01/ses-1/ieeg/sub-01_ses-1_task-rest_ieeg.vhdr',
        imaging: [{ path: 'sub-01/ses-1/anat/sub-01_ses-1_FLAIR.nii.gz' }],
      })
    ),
    sceneItem('study/derivatives/videpe/sub-02/sub-02_desc-broken.videpe.json', '{ not json'),
  ];
  const setupScenes = async () => setup(null, await readScenes(indexBidsFiles(WITH_SCENES)));
  const scenes = () => screen.getByRole('radiogroup', { name: /scenes/i });
  const sceneRadio = (name) => within(scenes()).getByRole('radio', { name });
  const chooseScene = (name) => fireEvent.click(sceneRadio(name));

  it('lists the scenes by name above the subjects, under one heading per subject and session', async () => {
    await setupScenes();
    // The file name goes along in the accessible name, as two scenes can have the same name
    expect(
      within(scenes())
        .getAllByRole('radio')
        .map((r) => r.getAttribute('aria-label'))
    ).toEqual([
      'Dataset overview (overview)',
      'Partial (sub-01_ses-1_desc-partial)',
      'sub-01_ses-1_desc-sleep',
      'Seizure onset (sub-01_ses-1_task-rest_desc-onset)',
      'sub-02_desc-broken',
    ]);
    expect(within(scenes()).getByText('Seizure onset')).toBeInTheDocument();
    // Without a name: the file name, less the subject and session that the heading shows
    expect(within(scenes()).getByText('desc-sleep')).toBeInTheDocument();
    expect(within(scenes()).getByText('sub-01 · ses-1')).toBeInTheDocument();
    expect(within(scenes()).getByText('sub-02')).toBeInTheDocument();
  });

  it('has no scenes list for a drop without scenes', () => {
    setup();
    expect(screen.queryByRole('radiogroup', { name: /scenes/i })).not.toBeInTheDocument();
  });

  it('starts with the first scene selected, not with a subject', async () => {
    await setupScenes();
    expect(sceneRadio(/Dataset overview/)).toBeChecked();
    expect(within(subjects()).queryAllByRole('radio', { checked: true })).toEqual([]);
    // The scene is about sub-02, so that's shown instead of the first subject
    expect(screen.getByTestId('bids-files-heading')).toHaveTextContent('sub-02 · Dataset overview');
  });

  it("selects a scene instead of a subject, with the scene's files selected", async () => {
    await setupScenes();
    chooseSession('sub-02');
    chooseScene(/Seizure onset/);
    expect(sceneRadio(/Seizure onset/)).toBeChecked();
    expect(within(subjects()).queryAllByRole('radio', { checked: true })).toEqual([]);
    expect(within(recordings()).getByRole('radio', { name: /BrainVision/ })).toBeChecked();
    expect(screen.getByRole('combobox', { name: /electrodes/i })).toHaveValue(
      'sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv'
    );
    const montage = screen.getByRole('combobox', { name: /montage/i });
    expect(montage.selectedOptions[0]).toHaveTextContent('Long. Bipolar (10-20)');
    // The folder of the scene's image is open, the session's other images are still on offer
    expect(imageBox('sub-01_ses-1_T1w')).toBeChecked();
    expect(imagingFolderButton('derivatives/freesurfer · anat')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    openImagingFolder('derivatives/freesurfer · anat');
    expect(imageBox('T1.mgz')).not.toBeChecked();
    expect(screen.queryByTestId('bids-scene-missing')).not.toBeInTheDocument();
  });

  it("shows the subject of a dataset-wide scene's files", async () => {
    await setupScenes();
    chooseSession('sub-01 · ses-1');
    chooseScene(/Dataset overview/);
    expect(screen.getByTestId('bids-files-heading')).toHaveTextContent('sub-02 · Dataset overview');
    expect(within(recordings()).getByRole('radio', { name: /sub-02|task-rest/ })).toBeChecked();
  });

  it('lists the files of a scene that were not dropped, and loads the rest', async () => {
    const { onLoad } = await setupScenes();
    chooseScene(/Partial/);
    expect(screen.getByTestId('bids-scene-missing')).toHaveTextContent(
      'sub-01/ses-1/anat/sub-01_ses-1_FLAIR.nii.gz'
    );
    load();
    expect(loadedNames(onLoad)).toEqual([
      'sub-01_ses-1_task-rest_ieeg.eeg',
      'sub-01_ses-1_task-rest_ieeg.vhdr',
    ]);
  });

  it('warns when several files fit a path in the scene', async () => {
    const copies = [
      item('study/derivatives/prep/sub-02/eeg/sub-02_electrodes.tsv'),
      item('study/sub-02/eeg/sub-02_electrodes.tsv'),
      item('study/sub-02/eeg/sub-02_task-rest_eeg.edf'),
      sceneItem(
        'study/derivatives/videpe/sub-02/sub-02_short.videpe.json',
        scene('Short path', {
          recording: 'sub-02/eeg/sub-02_task-rest_eeg.edf',
          electrodes: 'sub-02_electrodes.tsv', // only its name, as for a file dropped on its own
        })
      ),
    ];
    setup(null, await readScenes(indexBidsFiles(copies)));
    expect(screen.getByTestId('bids-scene-ambiguous')).toHaveTextContent(
      'sub-02_electrodes.tsv (2 files)'
    );
    chooseSession('sub-02');
    expect(screen.queryByTestId('bids-scene-ambiguous')).not.toBeInTheDocument();
  });

  it('shows an error instead of files for a scene that cannot be read', async () => {
    await setupScenes();
    chooseScene('sub-02_desc-broken');
    expect(screen.getByRole('alert')).toHaveTextContent(/not a valid VIDEPE scene/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/sub-02_desc-broken\.videpe\.json/);
    expect(screen.getByRole('alert')).toHaveTextContent(/line 1 column \d/); // where the error is
    expect(screen.queryByTestId('bids-recording')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load' })).toBeDisabled();
  });

  it('un-checks the scene when a subject is chosen again', async () => {
    await setupScenes();
    chooseScene(/Partial/);
    chooseSession('sub-01');
    expect(within(scenes()).queryAllByRole('radio', { checked: true })).toEqual([]);
    expect(within(subjects()).getByRole('radio', { name: 'sub-01 · ses-1' })).toBeChecked();
    expect(screen.queryByTestId('bids-scene-missing')).not.toBeInTheDocument();
  });

  it('hands the scene and montage template on with the files, and null without a scene', async () => {
    const { onLoad } = await setupScenes();
    chooseSession('sub-01 · ses-1');
    load();
    chooseScene(/Seizure onset/);
    load();
    expect(onLoad.mock.calls[0].slice(1, 3)).toEqual([null, null]);
    const [, scene, montageTemplate] = onLoad.mock.calls[1];
    expect(scene.view).toEqual({ recording: { startTime: 12 } });
    expect(montageTemplate).toBe('LongBipolar_10-20');
  });

  it('leaves the montage template out when another montage is chosen', async () => {
    const { onLoad } = await setupScenes();
    chooseScene(/Seizure onset/);
    fireEvent.change(screen.getByRole('combobox', { name: /montage/i }), { target: { value: '' } });
    load();
    expect(onLoad.mock.calls[0][2]).toBeNull();
  });
});

describe('BidsSelectionDialog — opened again', () => {
  it('starts with the selection it handed over on Load', () => {
    const index = indexBidsFiles(STUDY);
    const onLoad = vi.fn();
    const { unmount } = render(
      <BidsSelectionDialog index={index} onLoad={onLoad} onCancel={vi.fn()} />
    );
    chooseSession(/sub-03/);
    fireEvent.click(imagingFolderButton('raw · anat'));
    fireEvent.click(imageBox('sub-03_T1w'));
    load();
    unmount();

    const selection = onLoad.mock.calls[0][3];
    render(
      <BidsSelectionDialog
        index={index}
        initialSelection={selection}
        onLoad={onLoad}
        onCancel={vi.fn()}
      />
    );
    expect(within(subjects()).getByRole('radio', { name: /sub-03/ })).toBeChecked();
    expect(imageBox('sub-03_T1w')).toBeChecked();
  });
});

describe('BidsSelectionDialog — recording', () => {
  it("lists None first (easy to find among many recordings), then the session's recordings by source, with format and size", () => {
    setup();
    expect(screen.getByTitle('derivatives/prep · ieeg')).toBeInTheDocument();
    expect(screen.getByTitle('raw · ieeg')).toBeInTheDocument();
    openFolder('raw · ieeg');
    const radios = within(recordings()).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios[0]).toHaveAccessibleName('None');
    expect(radios[1]).toHaveAccessibleName(/task-rest_desc-clean.*EDF.*30 MB/);
    expect(radios[2]).toHaveAccessibleName(/task-rest.*BrainVision.*40 MB/);
  });

  it('selects the derivative recording by default', () => {
    setup();
    expect(within(recordings()).getByRole('radio', { name: /desc-clean/ })).toBeChecked();
  });

  it("shows another session's recordings when it is chosen", () => {
    setup();
    chooseSession('sub-01 · ses-2');
    expect(
      within(recordings()).getByRole('radio', { name: /task-sleep.*TRC.*900 MB/ })
    ).toBeChecked();
  });

  it('opens only the folder of the selected recording; the others show their count', () => {
    setup();
    expect(folderButton('derivatives/prep · ieeg')).toHaveAttribute('aria-expanded', 'true');
    expect(folderButton('raw · ieeg')).toHaveAttribute('aria-expanded', 'false');
    expect(folderButton('raw · ieeg')).toHaveTextContent('(1)');
    expect(
      within(recordings()).queryByRole('radio', { name: /BrainVision/ })
    ).not.toBeInTheDocument();
  });

  it('opens and closes a folder on click', () => {
    setup();
    openFolder('raw · ieeg');
    expect(within(recordings()).getByRole('radio', { name: /BrainVision/ })).toBeInTheDocument();
    openFolder('derivatives/prep · ieeg');
    expect(
      within(recordings()).queryByRole('radio', { name: /desc-clean/ })
    ).not.toBeInTheDocument();
  });

  it('says "none found" for a subject without recordings', () => {
    setup();
    chooseSession('sub-03');
    expect(screen.queryByRole('radiogroup', { name: /recording/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('bids-recording')).toHaveTextContent(/none found/i);
  });
});

describe('BidsSelectionDialog — companions', () => {
  it('offers several electrode files in a dropdown grouped by source, the derivative one selected', () => {
    setup();
    const electrodes = screen.getByRole('combobox', { name: /electrodes/i });
    expect(
      within(electrodes)
        .getAllByRole('group')
        .map((g) => g.getAttribute('label'))
    ).toEqual(['derivatives/loc', 'raw']);
    expect(
      within(electrodes)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['sub-01_ses-1_space-T1w_electrodes.tsv', 'sub-01_ses-1_electrodes.tsv', 'None']);
    expect(electrodes).toHaveValue(
      'derivatives/loc/sub-01/ses-1/ieeg/sub-01_ses-1_space-T1w_electrodes.tsv'
    );
  });

  it('offers a single candidate in a dropdown too, so it can be left out with "None"', () => {
    setup();
    const montage = screen.getByRole('combobox', { name: /montage/i });
    expect(
      within(montage)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['sub-01_bipolar.mtg', 'None']);
    expect(within(montage).getByRole('group')).toHaveAttribute('label', 'derivatives/videpe');
  });

  it('shows "none found" for a companion without candidates', () => {
    setup();
    expect(screen.getByTestId('bids-companion-inverseSolution')).toHaveTextContent(/none found/i);
  });

  it('hides the companions when no recording is chosen', () => {
    setup();
    fireEvent.click(within(recordings()).getByRole('radio', { name: 'None' }));
    expect(screen.queryByTestId('bids-companion-electrodes')).not.toBeInTheDocument();
  });
});

describe('BidsSelectionDialog — imaging', () => {
  it('lists the image folders closed, with their count', () => {
    setup();
    expect(imagingFolderButton('derivatives/freesurfer · anat')).toHaveTextContent('(2)');
    expect(imagingFolderButton('raw · anat')).toHaveTextContent('(1)');
    expect(imageBoxes()).toHaveLength(0);
  });

  it('opens and closes an image folder on click, with the images and their sizes, none checked', () => {
    setup();
    openImagingFolder('derivatives/freesurfer · anat');
    expect(imageBox('T1.mgz')).not.toBeChecked();
    expect(imageBox('lh.pial')).not.toBeChecked();
    expect(screen.getByText('16 MB')).toBeInTheDocument();
    openImagingFolder('derivatives/freesurfer · anat');
    expect(imageBoxes()).toHaveLength(0);
  });

  it('keeps the checked images of a closed folder, and highlights that folder', () => {
    const { onLoad } = setup();
    const folder = imagingFolderButton('raw · anat');
    expect(folder).not.toHaveClass('text-primary');
    openImagingFolder('raw · anat');
    fireEvent.click(imageBox('sub-01_ses-1_T1w'));
    openImagingFolder('raw · anat'); // closes it
    expect(folder).toHaveClass('text-primary');
    load();
    expect(loadedNames(onLoad)).toContain('sub-01_ses-1_T1w.nii.gz');
  });

  it('selects and deselects all images of a folder with its checkbox, also while closed', () => {
    const { onLoad } = setup();
    fireEvent.click(folderBox('derivatives/freesurfer · anat'));
    expect(folderBox('derivatives/freesurfer · anat')).toBeChecked();
    expect(folderBox('raw · anat')).not.toBeChecked();
    load();
    expect(loadedNames(onLoad)).toEqual(expect.arrayContaining(['T1.mgz', 'lh.pial']));
    expect(loadedNames(onLoad)).not.toContain('sub-01_ses-1_T1w.nii.gz');

    openImagingFolder('derivatives/freesurfer · anat');
    expect(imageBoxes().map((box) => box.checked)).toEqual([true, true]);
    fireEvent.click(folderBox('derivatives/freesurfer · anat'));
    expect(imageBoxes().map((box) => box.checked)).toEqual([false, false]);
  });

  it('shows a dash when only some images of a folder are selected, and then selects the rest', () => {
    setup();
    openImagingFolder('derivatives/freesurfer · anat');
    fireEvent.click(imageBox('T1.mgz'));
    expect(folderBox('derivatives/freesurfer · anat')).toBePartiallyChecked();
    fireEvent.click(folderBox('derivatives/freesurfer · anat'));
    expect(imageBoxes().map((box) => box.checked)).toEqual([true, true]);
    expect(folderBox('derivatives/freesurfer · anat')).not.toBePartiallyChecked();
  });

  it('opens a folder with both recordings and images per list', () => {
    setup([item('study/sub-01/eeg/sub-01_eeg.edf'), item('study/sub-01/eeg/sub-01_T1w.nii.gz')]);
    expect(folderButton('raw · eeg')).toHaveAttribute('aria-expanded', 'true');
    expect(imagingFolderButton('raw · eeg')).toHaveAttribute('aria-expanded', 'false');
    openImagingFolder('raw · eeg');
    expect(folderButton('raw · eeg')).toHaveAttribute('aria-expanded', 'true');
  });

  it('sums up in the footer what Load will load: EEG and imaging files, and their total size', () => {
    setup();
    openImagingFolder('derivatives/freesurfer · anat');
    fireEvent.click(imageBox('T1.mgz'));
    fireEvent.click(imageBox('lh.pial'));
    // EEG: the cleaned recording (30 MB) + electrodes + montage (1 MB each); imaging: 16 + 9 MB
    expect(screen.getByTestId('bids-load-summary')).toHaveTextContent(
      'EEG: 3 files · Imaging: 2 files · 57 MB'
    );
    fireEvent.click(imageBox('lh.pial'));
    expect(screen.getByTestId('bids-load-summary')).toHaveTextContent(
      'EEG: 3 files · Imaging: 1 file · 48 MB'
    );
  });

  it('says so in the footer when nothing is chosen', () => {
    setup();
    chooseSession('sub-02');
    fireEvent.click(within(recordings()).getByRole('radio', { name: 'None' }));
    expect(screen.getByTestId('bids-load-summary')).toHaveTextContent('Nothing selected');
  });

  it('offers a DICOM series as one checkbox, and loads all its files', () => {
    const { onLoad } = setup([
      item('study/sub-01/anat/sub-01_T1w.nii.gz', 20 * MB),
      ...['IM0001.dcm', 'IM0002.dcm', 'IM0003.dcm'].map((name) =>
        item(`study/sourcedata/sub-01/anat/T1_MPRAGE/${name}`, 2 * MB)
      ),
    ]);
    openImagingFolder('sourcedata · anat');
    expect(imageBoxes()).toHaveLength(1);
    const series = imageBox('T1_MPRAGE \\(DICOM, 3 files\\)');
    expect(screen.getByText('6 MB')).toBeInTheDocument();
    fireEvent.click(series);
    load();
    expect(loadedNames(onLoad)).toEqual(['IM0001.dcm', 'IM0002.dcm', 'IM0003.dcm']);
  });

  it("shows only the chosen subject's images", () => {
    setup();
    chooseSession('sub-03');
    openImagingFolder('raw · anat');
    expect(imageBoxes()).toHaveLength(1);
    expect(imageBox('sub-03_T1w')).toBeInTheDocument();
  });
});

describe('BidsSelectionDialog — loading and cancelling', () => {
  it('loads the recording, the selected companions and the checked images', () => {
    const { onLoad } = setup();
    openImagingFolder('derivatives/freesurfer · anat');
    fireEvent.click(imageBox('T1.mgz'));
    load();
    expect(loadedNames(onLoad)).toEqual(
      [
        'sub-01_ses-1_task-rest_desc-clean_ieeg.edf',
        'sub-01_ses-1_space-T1w_electrodes.tsv',
        'sub-01_bipolar.mtg',
        'T1.mgz',
      ].sort()
    );
    // the paths go along, for the scenes later
    expect(onLoad.mock.calls[0][0][0].path).toMatch(/^study\//);
  });

  it('loads all parts of a BrainVision recording', () => {
    const { onLoad } = setup();
    openFolder('raw · ieeg');
    fireEvent.click(within(recordings()).getByRole('radio', { name: /BrainVision/ }));
    load();
    expect(loadedNames(onLoad)).toEqual(
      expect.arrayContaining([
        'sub-01_ses-1_task-rest_ieeg.eeg',
        'sub-01_ses-1_task-rest_ieeg.vhdr',
      ])
    );
  });

  it('follows the changes: another electrode file, no montage, an image (un)checked', () => {
    const { onLoad } = setup();
    fireEvent.change(screen.getByRole('combobox', { name: /electrodes/i }), {
      target: { value: 'sub-01/ses-1/ieeg/sub-01_ses-1_electrodes.tsv' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: /montage/i }), { target: { value: '' } });
    openImagingFolder('derivatives/freesurfer · anat');
    fireEvent.click(imageBox('T1.mgz'));
    fireEvent.click(imageBox('lh.pial'));
    fireEvent.click(imageBox('lh.pial'));
    load();
    const names = loadedNames(onLoad);
    expect(names).toContain('sub-01_ses-1_electrodes.tsv');
    expect(names).not.toContain('sub-01_ses-1_space-T1w_electrodes.tsv');
    expect(names).not.toContain('sub-01_bipolar.mtg');
    expect(names).not.toContain('lh.pial');
    expect(names).toContain('T1.mgz');
  });

  it('loads only images for a subject without recordings', () => {
    const { onLoad } = setup();
    chooseSession('sub-03');
    openImagingFolder('raw · anat');
    fireEvent.click(imageBox('sub-03_T1w'));
    load();
    expect(loadedNames(onLoad)).toEqual(['sub-03_T1w.nii.gz']);
  });

  it('disables Load while nothing is chosen', () => {
    setup();
    chooseSession('sub-02');
    fireEvent.click(within(recordings()).getByRole('radio', { name: 'None' }));
    expect(screen.getByRole('button', { name: 'Load' })).toBeDisabled();
  });

  it('cancels with the Cancel button, the close button and Escape', () => {
    const { onCancel } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(3);
  });
});

describe('BidsSelectionDialog — a folder with a scene that is not a BIDS dataset', () => {
  const setupFolder = async () => {
    const scene = {
      videpe: 'scene',
      version: 1,
      name: 'Onset',
      files: { recording: 'case/night.edf', imaging: [{ path: 'case/T1.nii' }] },
    };
    const items = [
      item('case/night.edf'),
      item('case/T1.nii'),
      item('case/T2.nii'),
      { file: new File([JSON.stringify(scene)], 'a.videpe.json'), path: 'case/a.videpe.json' },
    ];
    return setup(items, await readScenes(indexBidsFiles(items)));
  };

  it('starts with the scene selected, and loads only its files', async () => {
    const { onLoad } = await setupFolder();
    expect(screen.getByRole('radio', { name: /Onset/ })).toBeChecked();
    expect(screen.getByTestId('bids-files-heading')).toHaveTextContent(/^Onset$/);
    load();
    expect(loadedNames(onLoad)).toEqual(['T1.nii', 'night.edf']);
    expect(onLoad.mock.calls[0][1].name).toBe('Onset');
  });

  it('offers all files instead of subjects', async () => {
    const { onLoad } = await setupFolder();
    expect(screen.queryByRole('radiogroup', { name: /subjects/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'All files' }));
    openImagingFolder('case');
    fireEvent.click(imageBox('T2.nii'));
    load();
    expect(loadedNames(onLoad)).toEqual(['T2.nii', 'night.edf']);
  });
});

describe('BidsSelectionDialog — competing files outside a BIDS dataset', () => {
  it('offers all files as one group, with the recordings per folder', () => {
    const { onLoad } = setup([
      item('patient/anat/T1.nii'),
      item('patient/eeg/rest.edf'),
      item('patient/seeg/night.edf'),
    ]);
    expect(screen.getByRole('radio', { name: 'All files' })).toBeChecked();
    expect(within(recordings()).getByRole('radio', { name: /rest/ })).toBeChecked();
    openFolder('patient/seeg');
    fireEvent.click(within(recordings()).getByRole('radio', { name: /night/ }));
    load();
    expect(loadedNames(onLoad)).toEqual(['night.edf']);
  });

  it('offers competing files without a recording, e.g. for the recording already loaded', () => {
    const { onLoad } = setup([item('a_inversefilters.mat'), item('b_inversefilters.mat')]);
    fireEvent.change(screen.getByRole('combobox', { name: /inverse solution/i }), {
      target: { value: 'b_inversefilters.mat' },
    });
    load();
    expect(loadedNames(onLoad)).toEqual(['b_inversefilters.mat']);
  });

  it('offers loose files', () => {
    setup([item('rest.edf'), item('sleep.edf')]);
    expect(folderButton('Loose files')).toHaveTextContent('(2)');
  });
});

describe('BidsSelectionDialog — the window', () => {
  const { innerWidth, innerHeight } = window; // 1024 × 768 in jsdom
  const setScreen = (width, height) =>
    Object.assign(window, { innerWidth: width, innerHeight: height });
  afterEach(() => setScreen(innerWidth, innerHeight));
  const place = () => {
    const { left, top, width, height } = screen.getByRole('dialog').style;
    return { left, top, width, height };
  };

  it('opens in the middle of the screen, with a margin on a small one', () => {
    setScreen(1600, 1000);
    setup();
    expect(place()).toEqual({ left: '400px', top: '148px', width: '800px', height: '704px' });
    cleanup();
    setScreen(700, 600);
    setup();
    expect(place()).toEqual({ left: '16px', top: '16px', width: '668px', height: '568px' });
  });

  it('can be resized by its edges and corners, and moved by its title bar', () => {
    setScreen(1600, 1000);
    setup();
    fireEvent.mouseDown(screen.getByTestId('bids-selection-resize-se'), { clientX: 0, clientY: 0 });
    fireEvent.mouseMove(window, { clientX: 200, clientY: 50 });
    fireEvent.mouseUp(window);
    expect(place()).toMatchObject({ width: '1000px', height: '754px' });

    fireEvent.mouseDown(screen.getByText('Choose what to load'), { clientX: 0, clientY: 0 });
    fireEvent.mouseMove(window, { clientX: -100, clientY: 20 });
    fireEvent.mouseUp(window);
    expect(place()).toMatchObject({ left: '300px', top: '168px' });
  });

  it('can be maximized and restored, keeping the selection', () => {
    setup();
    chooseSession('sub-02');
    fireEvent.click(screen.getByRole('button', { name: 'Maximize' }));
    expect(screen.getByRole('dialog')).toHaveClass('inset-0');
    expect(screen.queryByTestId('bids-selection-resize-se')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(screen.getByTestId('bids-selection-resize-se')).toBeInTheDocument();
    expect(within(subjects()).getByRole('radio', { name: 'sub-02' })).toBeChecked();
  });

  it('opens maximized on a phone', () => {
    setScreen(390, 800);
    setup();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument();
  });
});

describe('BidsSelectionDialog — resizing the panes', () => {
  // The left pane is 240 × 200 px at the start (jsdom has no layout, so that's mocked)
  const setupPanes = () => {
    setup();
    const divider = screen.getByTitle(/drag to resize/i);
    const leftPane = divider.previousElementSibling;
    vi.spyOn(leftPane, 'getBoundingClientRect').mockReturnValue({ width: 240, height: 200 });
    return { divider, leftPane };
  };

  it('has a divider between the subjects and the files', () => {
    const { divider, leftPane } = setupPanes();
    expect(leftPane).toContainElement(subjects());
    expect(divider.nextElementSibling).toContainElement(recordings());
  });

  it('makes the left pane wider or narrower by the dragged distance', () => {
    const { divider, leftPane } = setupPanes();
    fireEvent.mouseDown(divider, { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 600 });
    expect(leftPane.style.width).toBe('340px');
    fireEvent.mouseMove(window, { clientX: 450 });
    fireEvent.mouseUp(window);
    expect(leftPane.style.width).toBe('190px');
  });

  it('can be dragged by touch', () => {
    const { divider, leftPane } = setupPanes();
    fireEvent.touchStart(divider, { touches: [{ clientX: 500, clientY: 0 }] });
    fireEvent.touchMove(window, { touches: [{ clientX: 560, clientY: 0 }] });
    fireEvent.touchEnd(window);
    expect(leftPane.style.width).toBe('300px');
  });

  it('highlights the divider while it is dragged', () => {
    const { divider } = setupPanes();
    fireEvent.mouseDown(divider, { clientX: 500 });
    expect(divider).toHaveClass('bg-primary');
    fireEvent.mouseUp(window);
    expect(divider).not.toHaveClass('bg-primary');
  });

  it('keeps the dragged width when another subject is chosen', () => {
    const { divider, leftPane } = setupPanes();
    fireEvent.mouseDown(divider, { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 600 });
    fireEvent.mouseUp(window);
    chooseSession('sub-02');
    expect(leftPane.style.width).toBe('340px');
  });

  it('goes back to the default width on a double click', () => {
    const { divider, leftPane } = setupPanes();
    fireEvent.mouseDown(divider, { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 600 });
    fireEvent.mouseUp(window);
    // two clicks, which a double tap also sends
    fireEvent.click(divider);
    fireEvent.click(divider);
    expect(leftPane.style.width).toBe('');
  });

  // Below 640 px the subjects are above the files, so the divider changes the height instead
  describe('on a narrow screen, with the panes stacked', () => {
    const originalMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = () => ({ matches: true });
    });
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it('makes the top pane higher or lower by the dragged distance', () => {
      const { divider, leftPane } = setupPanes();
      fireEvent.touchStart(divider, { touches: [{ clientX: 100, clientY: 300 }] });
      fireEvent.touchMove(window, { touches: [{ clientX: 150, clientY: 340 }] });
      fireEvent.touchEnd(window);
      expect(leftPane.style.height).toBe('240px');
      expect(leftPane.style.width).toBe('');
    });

    it('goes back to the default height on a double tap', () => {
      const { divider, leftPane } = setupPanes();
      fireEvent.touchStart(divider, { touches: [{ clientX: 100, clientY: 300 }] });
      fireEvent.touchMove(window, { touches: [{ clientX: 100, clientY: 340 }] });
      fireEvent.touchEnd(window);
      fireEvent.click(divider);
      fireEvent.click(divider);
      expect(leftPane.style.height).toBe('');
    });
  });
});
