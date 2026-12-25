import { loadEegBrainVision } from '@/loaders/loadEegBrainVision';
import { loadEegEdf } from '@/loaders/loadEegEdf';
import { loadEegTrc } from '@/loaders/loadEegTrc';
import { loadEegXdf } from '@/loaders/loadEegXdf';

// This module defines supported EEG formats and provides a function to detect and load them.

// File extensions routed to their respective handlers in PatientView and EegViewer.
// Exported so both components share the same truth without duplicating the lists.
export const ELEC_POS_EXTENSIONS = ['.elc', '.tsv'];
export const INV_SOLUTIONS_EXTENSIONS = ['.mat'];
// AnyWave (XML) and Cartool (text) montages both use .mtg — parseMontageText tells them apart
export const MONTAGE_EXTENSIONS = ['.mtg'];

const baseName = (filename) => filename.slice(0, filename.lastIndexOf('.'));

/**
 * Extracts the referenced binary data filename (basename) from a BrainVision .vhdr header's
 * [Common Infos] DataFile entry, expanding BrainVision's `$b` placeholder to `headerBaseName`
 * when provided, or returns null when absent.
 */
export function parseVhdrDataFile(text, headerBaseName = null) {
  let section = '';
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      section = line.slice(1, -1);
      continue;
    }
    if (section !== 'Common Infos') continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    if (key.toLowerCase() === 'datafile') {
      const value = line.slice(eqIndex + 1).trim();
      if (!value) return null;
      let leaf = value.split(/[\\/]/).pop()?.trim() ?? '';
      if (leaf && headerBaseName) {
        leaf = leaf.replaceAll('$b', headerBaseName);
      }
      return leaf || null;
    }
  }
  return null;
}

// Builds the format entry for a recording stored in one file (e.g. .edf, .trc): the file's
// extension is the only thing that differs, so nothing has to be renamed per format
function singleFileFormat({ name, extension, load }) {
  const prefix = extension.slice(1).toUpperCase(); // '.trc' → 'TRC', for error messages
  const findFile = (files) => files.find((f) => f.name.toLowerCase().endsWith(extension));

  return {
    name,
    extensions: [extension],
    partialDetect: (files) => Boolean(findFile(files)),
    validate: (files) => {
      const missing = findFile(files) ? [] : [extension];
      const warning = null; // no relevant warning: a single file can't mismatch another one
      return { complete: missing.length === 0, missing, warning };
    },
    // load assumes validation has passed and the file is present, finds it, and loads it
    load: (files) => {
      const file = findFile(files);
      if (!file) throw new Error(`${prefix}: missing ${extension} data file`);
      return load(file);
    },
  };
}

// EEG_FORMATS is an array of supported EEG formats. Each format has:
// - name: a human-readable name for the format
// - extensions: file extensions recognized as belonging to this format
// - partialDetect(files): true if any of the format's files are present (used for accumulation UX)
// - validate(files): returns { complete, missing[], warning } — complete only when all files present and names match
// - load(files): loads the EEG data from the given files and returns a recording provider
//   { channelNames, fs, tMax, getChunk }
const EEG_FORMATS = [
  {
    name: 'BrainVision Core Data Format (BVCDF)',
    extensions: ['.vhdr', '.eeg'],
    partialDetect: (files) =>
      files.some((f) => {
        const name = f.name.toLowerCase();
        return name.endsWith('.vhdr') || name.endsWith('.eeg');
      }),
    validate: (files) => {
      const vhdr = files.find((f) => f.name.toLowerCase().endsWith('.vhdr'));
      const eeg = files.find((f) => f.name.toLowerCase().endsWith('.eeg'));
      const missing = [...(!vhdr ? ['.vhdr'] : []), ...(!eeg ? ['.eeg'] : [])];
      // When both files are present, warn if their base names differ — likely a recording mismatch
      const warning =
        vhdr && eeg && baseName(vhdr.name) !== baseName(eeg.name)
          ? `Name mismatch — header (.hdr) and data (.eeg) may belong to different recordings.\nDrop the correct matching file to replace.`
          : null;
      return { complete: missing.length === 0 && !warning, missing, warning };
    },
    // load assumes validation has passed and both .vhdr and .eeg files are present, finds them, and loads the data using loadEegBrainVision
    load: (files) => {
      const header = files.find((f) => f.name.toLowerCase().endsWith('.vhdr'));
      const data = files.find((f) => f.name.toLowerCase().endsWith('.eeg'));
      if (!header) throw new Error('BrainVision: missing .vhdr header file');
      if (!data) throw new Error('BrainVision: missing .eeg data file');
      return loadEegBrainVision(header, data);
    },
  },
  singleFileFormat({ name: 'European Data Format (EDF)', extension: '.edf', load: loadEegEdf }),
  singleFileFormat({ name: 'Micromed EEG Trace (TRC)', extension: '.trc', load: loadEegTrc }),
  singleFileFormat({ name: 'Extensible Data Format (XDF)', extension: '.xdf', load: loadEegXdf }),
  // Future EEG formats: add an entry here.
];

// Extensions recognized by any supported EEG recording format — used to reject files
// that don't belong in the EEG panel at all (e.g. imaging volumes) before they're held
// as pending, rather than relying solely on partialDetect after the fact.
export const EEG_FORMAT_EXTENSIONS = EEG_FORMATS.flatMap((f) => f.extensions);

/**
 * Names the EEG format a file belongs to, by its extension — e.g. to tell whether files dropped
 * at different times can belong to the same recording.
 *
 * @param {string} fileName - e.g. 'sub01.vhdr' (case-insensitive).
 * @returns {string|null} the format's name, or null if no supported format uses that extension.
 */
export function getEegFormatName(fileName) {
  const name = fileName.toLowerCase();
  return EEG_FORMATS.find((f) => f.extensions.some((ext) => name.endsWith(ext)))?.name ?? null;
}

// Every supported EEG format's name and extensions, e.g. { name: 'BrainVision', extensions:
// ['.vhdr', '.eeg'] } — for telling the user what VIDEPE can load (dropzone, messages), so a new
// format above shows up there automatically.
export const SUPPORTED_EEG_FORMATS = EEG_FORMATS.map(({ name, extensions }) => ({
  name,
  extensions,
}));

// The same as one line of text, e.g. 'BrainVision (.vhdr + .eeg), …' — for error messages
export const SUPPORTED_EEG_FORMATS_TEXT = SUPPORTED_EEG_FORMATS.map(
  (f) => `${f.name} (${f.extensions.join(' + ')})`
).join(', ');

/**
 * Checks files against all known formats, including partial matches, so the EEG intake can
 * hold an incomplete set as pending and tell the user which files are still missing. The
 * first format whose partialDetect matches is validated; later formats are not tried.
 *
 * @param {File[]} files - the files dropped or accumulated so far.
 * @returns {{ formatName: string|null, complete: boolean, missing: string[]|null, warning: string|null }}
 *   formatName is null (and missing/warning are null) if no format recognizes any of the files.
 *   complete is true only when all required files are present and no warning was raised.
 *   missing lists the extensions still needed (e.g. ['.eeg']).
 *   warning describes a problem that blocks loading even when no files are missing (e.g. a base-name mismatch).
 */
export function checkEegFiles(files) {
  const format = EEG_FORMATS.find((f) => f.partialDetect(files));
  if (!format) return { formatName: null, complete: false, missing: null, warning: null };
  const { complete, missing, warning } = format.validate(files);
  return { formatName: format.name, complete, missing, warning };
}

/**
 * Resolves a synchronous checkEegFiles() warning by inspecting header metadata when available.
 * For BrainVision pairs with differing base names (e.g. test_units.vhdr + test.eeg), accepts the
 * pair when the .vhdr [Common Infos] DataFile field names the supplied .eeg file.
 */
export async function resolveEegFileCheck(files, initialCheck = checkEegFiles(files)) {
  if (initialCheck.complete || !initialCheck.warning) return initialCheck;
  const vhdr = files.find((f) => f.name.toLowerCase().endsWith('.vhdr'));
  const eeg = files.find((f) => f.name.toLowerCase().endsWith('.eeg'));
  if (!vhdr || !eeg || typeof vhdr.text !== 'function') return initialCheck;
  try {
    const referenced = parseVhdrDataFile(await vhdr.text(), baseName(vhdr.name));
    if (referenced && referenced.toLowerCase() === eeg.name.toLowerCase()) {
      return { ...initialCheck, complete: true, warning: null };
    }
    if (referenced) {
      return {
        ...initialCheck,
        warning: `Name mismatch — header (.vhdr) expects "${referenced}" rather than "${eeg.name}".\nDrop the correct matching file to replace.`,
      };
    }
  } catch {
    // Keep the synchronous mismatch warning if the header text cannot be read
  }
  return initialCheck;
}

/**
 * Loads an EEG recording with the first format whose validate() reports a complete file set.
 * Call checkEegFiles first if you need to tell the user what's missing; this function only
 * reports that no format matched.
 *
 * @param {File[]} files - the recording's files (e.g. a BrainVision .vhdr + .eeg pair).
 * @returns {Promise<{ channelNames: string[], fs: number, tMax: number, getChunk: Function }>}
 *   the recording provider returned by the matching format's load().
 * @throws {Error} synchronously if no format has a complete file set; the message lists the
 *   supported formats and their extensions.
 */
export function detectAndLoadEEG(files) {
  // find the first format that has all required files present
  const format = EEG_FORMATS.find((f) => f.validate(files).complete);
  if (format) {
    return format.load(files);
  }
  // Allow BrainVision pairs whose base names differ when .vhdr DataFile names the .eeg file
  const vhdr = files.find((f) => f.name.toLowerCase().endsWith('.vhdr'));
  const eeg = files.find((f) => f.name.toLowerCase().endsWith('.eeg'));
  if (vhdr && eeg) {
    return (async () => {
      const resolved = await resolveEegFileCheck(files);
      if (!resolved.complete) {
        throw new Error(
          resolved.warning ?? `Unrecognized EEG format. Supported: ${SUPPORTED_EEG_FORMATS_TEXT}`
        );
      }
      return loadEegBrainVision(vhdr, eeg);
    })();
  }
  // if no format matches, throw an error listing the supported formats
  throw new Error(`Unrecognized EEG format. Supported: ${SUPPORTED_EEG_FORMATS_TEXT}`);
}
