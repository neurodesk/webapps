import { isElectrodePositionHeader } from '@/loaders/parseElectrodePositionTsv';
import { isEegIntakeFile } from '@/utils/launchFiles';

// Decides which viewer gets each dropped or picked file (loose, or from a folder or zip), for
// every drop zone (see useFileIntake):
//   - EEG: strict, by name (the EEG formats are a closed list), plus any .tsv whose header
//     holds electrode positions.
//   - Skipped: known non-images (sidecars, text, documents), so a BIDS folder doesn't give an
//     error toast per sidecar.
//   - Imaging: everything else. NiiVue reads far more than the formats VIDEPE lists, and a file
//     it can't read gets its own error toast, without breaking the other files.
// Unlike sortFileNamesByViewer (for launches, which only have names), this one can read the files:
// only .tsv and .json files are opened, as their names don't tell what they hold.

// Extensions of files that are never images (lowercase)
const SKIPPED_EXTENSIONS = [
  // recording sidecars, and EEG formats VIDEPE can't read (EEGLAB, MNE-Python FIF, Neuroscan)
  '.vmrk',
  '.display', // BrainVision Analyzer's display settings (e.g. rec.vhdr.display)
  '.flt', // BrainVision Analyzer's filter settings (e.g. rec.vhdr.flt)
  '.tsv.gz', // BIDS physiological recordings
  '.set',
  '.fdt',
  '.fif',
  '.cnt',
  // diffusion gradient tables
  '.bval',
  '.bvec',
  // text and documents
  '.txt',
  '.md',
  '.pdf',
  '.docx',
  '.xlsx',
  '.csv',
  '.html',
];
// BIDS top-level files without an extension (lowercase)
const SKIPPED_NAMES = ['readme', 'changes', 'license'];

// Bytes read from a .tsv to find its header line: far more than any header needs
const TSV_HEADER_BYTES = 4096;

// An electrode-position .tsv, by its header (e.g. positions.tsv), not a BIDS sidecar
async function isElectrodePositionTsv(file) {
  const start = await file.slice(0, TSV_HEADER_BYTES).text();
  return isElectrodePositionHeader(start.split('\n')[0]);
}

// A NiiVue connectome (nodes + edges), not a BIDS sidecar .json
async function isConnectomeJson(file) {
  try {
    const content = JSON.parse(await file.text());
    return content !== null && typeof content === 'object' && 'nodes' in content;
  } catch {
    return false; // not valid JSON: NiiVue couldn't load it either
  }
}

/**
 * Whether a file is known by its name never to be an image (sidecars, text, documents). Also
 * used by the BIDS index (indexBidsFiles), which sorts by name only.
 *
 * @param {string} fileName - e.g. 'sub-01_ses-1_events.vmrk' (case-insensitive).
 * @returns {boolean}
 */
export function isKnownNonImage(fileName) {
  const name = fileName.toLowerCase();
  return SKIPPED_NAMES.includes(name) || SKIPPED_EXTENSIONS.some((ext) => name.endsWith(ext));
}

// Which viewer gets one file: 'eeg', 'imaging' or 'skipped'
async function getViewer(file) {
  const name = file.name.toLowerCase();
  if (isEegIntakeFile(name)) return 'eeg';
  if (name.endsWith('.tsv')) return (await isElectrodePositionTsv(file)) ? 'eeg' : 'skipped';
  if (name.endsWith('.json')) return (await isConnectomeJson(file)) ? 'imaging' : 'skipped';
  if (isKnownNonImage(name)) return 'skipped';
  return 'imaging';
}

/**
 * Sorts dropped or picked files by the viewer that opens them. See the overview above.
 *
 * @param {File[]} files
 * @returns {Promise<{ eegFiles: File[], imagingFiles: File[], skippedFiles: File[] }>} every
 *   file in exactly one group, each in the original order:
 *   - `eegFiles`: for the EEG intake (recording, electrode positions, inverse solutions,
 *     montages).
 *   - `imagingFiles`: for the imaging viewer (volumes, meshes, connectomes, and anything else
 *     NiiVue may read).
 *   - `skippedFiles`: known non-images (e.g. BIDS sidecars, the BrainVision .vmrk, a README).
 */
export async function sortDroppedFiles(files) {
  const viewers = await Promise.all(files.map(getViewer)); // the .tsv/.json reads run in parallel
  return {
    eegFiles: files.filter((_, i) => viewers[i] === 'eeg'),
    imagingFiles: files.filter((_, i) => viewers[i] === 'imaging'),
    skippedFiles: files.filter((_, i) => viewers[i] === 'skipped'),
  };
}
