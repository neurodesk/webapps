import { describe, it, expect } from 'vitest';
import { sortDroppedFiles } from '@/utils/sortDroppedFiles';

const file = (name, content = 'x') => new File([content], name);
const names = (files) => files.map((f) => f.name);

// Contents for the files that are sorted by what's inside (.tsv, .json)
const ELECTRODES_TSV = 'name\tx\ty\tz\nFp1\t-29\t84\t-7\n';
const CHANNELS_TSV = 'name\ttype\tunits\nFp1\tEEG\tuV\n';
const EVENTS_TSV = 'onset\tduration\ttrial_type\n1.0\t0.5\tspike\n';
const CONNECTOME_JSON = JSON.stringify({ name: 'net', nodes: { names: ['a'] }, edges: [] });
const SIDECAR_JSON = JSON.stringify({ SamplingFrequency: 256, PowerLineFrequency: 50 });

describe('sortDroppedFiles — EEG files (strict, by name)', () => {
  it('sends recordings and their companion files to the EEG intake', async () => {
    const files = [
      file('rec.vhdr'),
      file('rec.eeg'),
      file('rec2.edf'),
      file('cap.elc'),
      file('inverse.mat'),
      file('bipolar.mtg'),
      file('sub-01_electrodes.tsv', ELECTRODES_TSV),
    ];
    const { eegFiles, imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(names(eegFiles)).toEqual(names(files));
    expect(imagingFiles).toEqual([]);
    expect(skippedFiles).toEqual([]);
  });

  it('skips the BrainVision marker file', async () => {
    const { skippedFiles } = await sortDroppedFiles([file('rec.vmrk')]);
    expect(names(skippedFiles)).toEqual(['rec.vmrk']);
  });

  it("skips BrainVision Analyzer's display and filter files", async () => {
    const files = [file('rec.vhdr.display'), file('rec.vhdr.flt')];
    const { skippedFiles } = await sortDroppedFiles(files);
    expect(names(skippedFiles)).toEqual(names(files));
  });
});

describe('sortDroppedFiles — .tsv files, by their header', () => {
  it('sends a .tsv with name/label + x, y, z columns to the EEG intake, whatever its name', async () => {
    const files = [
      file('positions.tsv', ELECTRODES_TSV),
      file('mne_export.tsv', 'label\tx\ty\tz\nFp1\t0\t0\t0\n'),
    ];
    const { eegFiles } = await sortDroppedFiles(files);
    expect(names(eegFiles)).toEqual(['positions.tsv', 'mne_export.tsv']);
  });

  it('skips BIDS sidecar .tsv files, which have no coordinates', async () => {
    const files = [
      file('sub-01_channels.tsv', CHANNELS_TSV),
      file('sub-01_events.tsv', EVENTS_TSV),
      file('participants.tsv', 'participant_id\tage\nsub-01\t30\n'),
    ];
    const { eegFiles, imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(eegFiles).toEqual([]);
    expect(imagingFiles).toEqual([]);
    expect(names(skippedFiles)).toEqual(names(files));
  });

  it('skips an empty .tsv', async () => {
    const { skippedFiles } = await sortDroppedFiles([file('empty.tsv', '')]);
    expect(names(skippedFiles)).toEqual(['empty.tsv']);
  });
});

describe('sortDroppedFiles — .json files, by their content', () => {
  it('sends a connectome .json (with nodes) to the imaging viewer', async () => {
    const { imagingFiles } = await sortDroppedFiles([file('network.json', CONNECTOME_JSON)]);
    expect(names(imagingFiles)).toEqual(['network.json']);
  });

  it('skips a BIDS sidecar .json and a .json that is not valid JSON', async () => {
    const files = [file('sub-01_eeg.json', SIDECAR_JSON), file('broken.json', '{ not json')];
    const { imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(imagingFiles).toEqual([]);
    expect(names(skippedFiles)).toEqual(['sub-01_eeg.json', 'broken.json']);
  });

  it('sends a .jcon connectome to the imaging viewer without reading it', async () => {
    const { imagingFiles } = await sortDroppedFiles([file('network.jcon', 'not read')]);
    expect(names(imagingFiles)).toEqual(['network.jcon']);
  });
});

describe('sortDroppedFiles — photos', () => {
  it('sends .jpg and .png files to the imaging viewer (NiiVue shows them as a picture)', async () => {
    const files = [file('photo.jpg'), file('scan.JPEG'), file('figure.png')];
    const { imagingFiles } = await sortDroppedFiles(files);
    expect(names(imagingFiles)).toEqual(names(files));
  });
});

describe('sortDroppedFiles — imaging (everything else)', () => {
  it('sends listed and unlisted formats NiiVue reads to the imaging viewer', async () => {
    const files = [
      file('T1w.nii.gz'),
      file('brain.mgz'),
      file('volume.nrrd'),
      file('surface.stl'),
      file('tracts.trk'),
      file('lh.pial'), // FreeSurfer surface: no extension to match on
    ];
    const { imagingFiles } = await sortDroppedFiles(files);
    expect(names(imagingFiles)).toEqual(names(files));
  });

  it('also sends unknown files to the imaging viewer (NiiVue reports the ones it cannot read)', async () => {
    const { imagingFiles } = await sortDroppedFiles([file('mystery.xyz')]);
    expect(names(imagingFiles)).toEqual(['mystery.xyz']);
  });
});

describe('sortDroppedFiles — known non-images', () => {
  it('skips diffusion sidecars, text, documents and BIDS top-level files', async () => {
    const files = [
      file('dwi.bval'),
      file('dwi.bvec'),
      file('notes.txt'),
      file('README'),
      file('README.md'),
      file('CHANGES'),
      file('LICENSE'),
      file('report.pdf'),
      file('report.docx'),
      file('table.xlsx'),
      file('table.csv'),
      file('page.html'),
      file('sub-01_physio.tsv.gz'),
    ];
    const { eegFiles, imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(eegFiles).toEqual([]);
    expect(imagingFiles).toEqual([]);
    expect(names(skippedFiles)).toEqual(names(files));
  });

  it('skips EEG formats VIDEPE cannot read, rather than sending them to NiiVue', async () => {
    const files = [file('rec.set'), file('rec.fdt'), file('rec.fif'), file('rec.cnt')];
    const { imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(imagingFiles).toEqual([]);
    expect(names(skippedFiles)).toEqual(names(files));
  });

  it('matches extensions and names in any case', async () => {
    const files = [file('REPORT.PDF'), file('readme'), file('Rec.VMRK')];
    const { skippedFiles } = await sortDroppedFiles(files);
    expect(names(skippedFiles)).toEqual(names(files));
  });
});

describe('sortDroppedFiles — a mixed drop', () => {
  it('puts every file in exactly one group, keeping the drop order within each group', async () => {
    const files = [
      file('sub-01_T1w.nii.gz'),
      file('sub-01_eeg.vhdr'),
      file('sub-01_eeg.json', SIDECAR_JSON),
      file('sub-01_eeg.eeg'),
      file('sub-01_electrodes.tsv', ELECTRODES_TSV),
      file('sub-01_channels.tsv', CHANNELS_TSV),
      file('sub-01_eeg.vmrk'),
      file('sub-01_T2w.nii.gz'),
    ];
    const { eegFiles, imagingFiles, skippedFiles } = await sortDroppedFiles(files);
    expect(names(eegFiles)).toEqual(['sub-01_eeg.vhdr', 'sub-01_eeg.eeg', 'sub-01_electrodes.tsv']);
    expect(names(imagingFiles)).toEqual(['sub-01_T1w.nii.gz', 'sub-01_T2w.nii.gz']);
    expect(names(skippedFiles)).toEqual([
      'sub-01_eeg.json',
      'sub-01_channels.tsv',
      'sub-01_eeg.vmrk',
    ]);
  });

  it('returns three empty groups for an empty drop', async () => {
    expect(await sortDroppedFiles([])).toEqual({
      eegFiles: [],
      imagingFiles: [],
      skippedFiles: [],
    });
  });
});
