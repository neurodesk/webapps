import { useState, useCallback } from 'react';
import toast from 'react-hot-toast';
import {
  detectAndLoadEEG,
  checkEegFiles,
  resolveEegFileCheck,
  ELEC_POS_EXTENSIONS,
  INV_SOLUTIONS_EXTENSIONS,
  MONTAGE_EXTENSIONS,
  EEG_FORMAT_EXTENSIONS,
  SUPPORTED_EEG_FORMATS_TEXT,
  getEegFormatName,
} from '../loaders/eegFormatRegistry';
import { EEG_LOADING_TOAST_ID } from '../utils/eegViewerUtils';
import { parseElectrodePositionFile } from '../loaders/parseElectrodePositionFile';
import { parseMontageText } from '../loaders/parseMontageText';
import { findDuplicateChannelNames } from '../utils/eegTopographyUtils';

/**
 * Owns the EEG-recording file-drop intake pipeline:
 * - all dropped/selected files accumulate until the minimum required files for a specific
 *   EEG format to load (see loaders/eegFormat.js) are present.
 * - electrode-position files and inverse solutions are split out first and routed separately,
 *   they are not required for the EegViewer to load, and can be loaded later, after EegViewer initalisation as well.
 *
 * Inverse solutions are handed off to onInverseSolutionFile (owned by useEsiMontage) rather than parsed here.
 * Custom electrode positions are owned here rather than in EegViewer, since they can be
 * dropped at the initial EEG dropzone before EegViewer even exists, and need to stay in
 * sync across the several places that can supply/replace them (this dropzone,
 * EegViewer's own persistent dropzone, and the topography popup's "use custom
 * positions" button) — all three call handleElecPosFile.
 * Montage files are owned here for the same reason: one can be dropped before EegViewer
 * exists. This hook only parses them; EegViewer applies each new one to the recording.
 *
 * @param {Object} params
 * @param {(eeg: object) => void} params.setEeg
 *   Called with the fully loaded EEG recording once a complete set of files for a known
 *   format (e.g. BrainVision's .vhdr + .eeg) has been detected and parsed. This is the
 *   same setter PatientView uses for its own `eeg` state — this hook doesn't keep its
 *   own copy of the recording, it just reports the result upward.
 * @param {(loading: boolean) => void} params.setIsLoading
 *   Called with `true` while an EEG recording is being parsed, and `false` once that
 *   finishes (whether it succeeded or failed), so the caller can show a loading state.
 * @param {(file: File) => Promise<void>} params.onInverseSolutionFile
 *   Called with an inverse-solution (.mat) file whenever one is dropped here. Owned by
 *   useEsiMontage — this hook only detects that such a file was dropped and hands it
 *   off; it doesn't parse inverse-solution files itself.
 * @returns {Object} The current intake state, plus the functions needed to drive it:
 *   - `pendingEegFiles` (File[]) — files collected so far that don't yet complete a
 *     recognized EEG format; shown to the user as a checklist while more are awaited.
 *   - `eegHint` (string|null) — a message explaining what's still missing or mismatched
 *     about the pending files, or `null` if there's nothing to report.
 *   - `customElectrodes` (Array<{label, x, y, z}>) — the currently active custom
 *     electrode positions, or an empty array if none have been loaded.
 *   - `recordingFile` (File|null) — the loaded recording's file (its header, e.g. the .vhdr, when
 *     it has several), or `null` when there's none or it wasn't loaded from files here (a demo).
 *   - `customElecPosFile` (File|null) — the file that produced `customElectrodes`.
 *   - `customElecPosFileName` (string|null) — the filename (without extension) of the
 *     electrode-position file that produced `customElectrodes`, or `null` if none.
 *   - `droppedMontage` ({fileName, rows, channelTypes}|null) — the last montage file
 *     dropped, parsed (see parseMontageText) but still in the file's own channel spelling,
 *     or `null` if none. A new object per drop, so EegViewer can tell a new drop apart.
 *     `{ templateId }` instead for a bundled template (see handleMontageTemplate).
 *   - `handleElecPosFile` (file: File) => Promise<void> — parses a single
 *     electrode-position file and, if valid, makes it the active custom electrode set.
 *   - `handleMontageFile` (file: File) => Promise<void> — parses a single montage file
 *     and, if valid, makes it the `droppedMontage`.
 *   - `handleMontageTemplate` (templateId: string) => void — makes a bundled montage template
 *     the `droppedMontage`, for a scene that names one.
 *   - `handleEegFiles` (newFiles: FileList|File[]) => Promise<void> — the main entry
 *     point: routes one drop/selection's worth of files (EEG recording files, electrode
 *     positions, inverse solutions, montages, or any mix) to the right handling logic.
 *   - `resetIntake` () => void — clears all state owned by this hook (pending files,
 *     hint, custom electrodes) back to its initial empty state.
 */
export function useEegFileIntake({ setEeg, setIsLoading, onInverseSolutionFile }) {
  const [pendingEegFiles, setPendingEegFiles] = useState([]);
  const [eegHint, setEegHint] = useState(null);
  const [customElectrodes, setCustomElectrodes] = useState([]); // [{label,x,y,z}]
  const [customElecPosFile, setCustomElecPosFile] = useState(null);
  const [recordingFile, setRecordingFile] = useState(null);
  const [droppedMontage, setDroppedMontage] = useState(null); // {fileName, rows, channelTypes} or {templateId}

  /**
   * Parses one electrode-position file and, if it contains any usable positions, makes it
   * the active custom electrode set (replacing whatever was active before, if anything).
   * Shows a toast confirming success or reporting a parse error — this is the only
   * feedback the compact dropzone gives, so silently ignoring a bad file isn't an option.
   *
   * @param {File} file - the dropped/selected .elc or .tsv electrode-position file.
   * @returns {Promise<void>} Resolves once parsing finishes and state/toast have been
   *   updated. Doesn't return a value — callers read the result back via this hook's
   *   `customElectrodes`/`customElecPosFileName` return values, not via this promise.
   */
  const handleElecPosFile = useCallback(async (file) => {
    try {
      const { electrodes } = await parseElectrodePositionFile(file);
      if (!electrodes.length) return; // ignore empty or unparseable files
      setCustomElectrodes(electrodes);
      setCustomElecPosFile(file);
      // Confirm the load — this dropzone shows no state of its own in compact mode, so
      // without this the file appears to vanish and the user can't tell it was accepted.
      toast.success(`Loaded ${electrodes.length} electrode positions from ${file.name}`);
    } catch (err) {
      toast.error(err.message);
    }
  }, []);

  /**
   * Parses one montage file (AnyWave or Cartool .mtg) and, if valid, makes it the
   * `droppedMontage` for EegViewer to apply. Parsed here rather than in EegViewer so an
   * invalid file is reported right away, even when no recording is loaded yet.
   *
   * @param {File} file - the dropped/selected .mtg file.
   * @returns {Promise<void>} Resolves once parsing finishes and state/toast have been updated.
   */
  const handleMontageFile = useCallback(async (file) => {
    try {
      const { rows, channelTypes } = parseMontageText(await file.text());
      setDroppedMontage({ fileName: file.name, rows, channelTypes });
    } catch (err) {
      // Leaves the previous montage as it was, same as the montage editor's Load button
      toast.error(`Error loading montage file:\n${err.message}`);
    }
  }, []);

  /**
   * Makes a bundled montage template the `droppedMontage`. Only its id is passed on: the
   * template's rows depend on how the recording names its channels, which EegViewer works out.
   *
   * @param {string} templateId - an id from MONTAGE_TEMPLATES, e.g. 'LongBipolar_10-20'.
   */
  const handleMontageTemplate = useCallback((templateId) => {
    setDroppedMontage({ templateId });
  }, []);

  /**
   * Processes a batch of files dropped/selected at the EEG dropzone. Electrode-position,
   * inverse-solution and montage files are split out and routed to their own handlers first;
   * anything left is checked against known EEG recording formats. If the accumulated
   * files (this batch plus whatever was already pending from an earlier drop) complete
   * a format, the recording is parsed and loaded; if only part of a format is present,
   * the files are held as "pending" so a later drop can complete them; unrecognized
   * files are rejected with a toast. Pending files always belong to one format: a drop of
   * another format clears them (the newest drop wins), and a drop that itself mixes formats
   * has its recording files ignored — both with a toast.
   *
   * @param {FileList|File[]} newFiles - the files from this single drop/selection. Not
   *   the full accumulated set — that's tracked internally via `pendingEegFiles`.
   * @returns {Promise<boolean>} Resolves once this batch has been fully routed/processed, to
   *   `true` if an EEG recording was loaded (`setEeg` was called) and `false` otherwise —
   *   e.g. the batch had no recording files, the files are incomplete or unrecognized, or
   *   parsing failed. Callers that wait for EegViewer to render the recording (see
   *   useShanoirData) use this to avoid waiting for a viewer that will never appear.
   *   The reason for a `false` is shown through toasts and this hook's `pendingEegFiles`
   *   and `eegHint` return values.
   */
  const handleEegFiles = useCallback(
    async (newFiles) => {
      let isEegSet = false; // flag to return that indicates whether setEEG is called
      const allFiles = Array.from(newFiles);
      // Detect and handle electrode position files
      const elecPosFiles = allFiles.filter((f) =>
        ELEC_POS_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(ext))
      );
      if (elecPosFiles.length > 0) {
        await handleElecPosFile(elecPosFiles[elecPosFiles.length - 1]); // keep only the last if multiple were dropped at once
        if (elecPosFiles.length > 1) {
          toast('Multiple electrode position files loaded => using the latest.', {
            icon: '⚠️',
          });
        }
      }
      // Detect and handle inverse filter files
      const invFiltFiles = allFiles.filter((f) =>
        INV_SOLUTIONS_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(ext))
      );
      if (invFiltFiles.length > 0) {
        await onInverseSolutionFile(invFiltFiles[invFiltFiles.length - 1]); // keep only the last if multiple were dropped at once
        if (invFiltFiles.length > 1) {
          toast('Multiple inverse solution files loaded => using the latest.', {
            icon: '⚠️',
          });
        }
      }

      // Detect and handle montage files
      const montageFiles = allFiles.filter((f) =>
        MONTAGE_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(ext))
      );
      if (montageFiles.length > 0) {
        await handleMontageFile(montageFiles[montageFiles.length - 1]); // keep only the last if multiple were dropped at once
        if (montageFiles.length > 1) {
          toast('Multiple montage files loaded => using the latest.', { icon: '⚠️' });
        }
      }

      // Exclude electrode position, inverse filter and montage files from EEG format detection — they are handled separately above. The remaining files are checked for EEG formats.
      const remainingFiles = allFiles.filter(
        (f) => !elecPosFiles.includes(f) && !invFiltFiles.includes(f) && !montageFiles.includes(f)
      );
      // Anything left whose extension doesn't belong to a supported EEG format (e.g. an
      // imaging volume meant for the Neuroimaging panel) is rejected outright
      const eegFiles = remainingFiles.filter((f) =>
        EEG_FORMAT_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(ext))
      );
      const unsupportedFiles = remainingFiles.filter((f) => !eegFiles.includes(f));
      if (unsupportedFiles.length > 0) {
        toast.error(
          `Unsupported file${unsupportedFiles.length > 1 ? 's' : ''}: ${unsupportedFiles
            .map((f) => f.name)
            .join(', ')}\nDrop imaging files in the Neuroimaging panel instead.`
        );
      }

      if (eegFiles.length === 0) return isEegSet; // pure electrode-position/inv-filter/montage/unsupported drop — nothing else to do

      // All files of one recording belong to the same format. A drop with files of several
      // formats (e.g. .vhdr + .edf) is ambiguous — which recording is meant? — so its recording
      // files are ignored (electrode positions/inverse solutions above are still handled).
      const dropFormats = new Set(eegFiles.map((f) => getEegFormatName(f.name)));
      if (dropFormats.size > 1) {
        toast.error(
          `Can't combine ${[...dropFormats].join(' and ')} files in one drop.\nDrop one recording at a time.`
        );
        return isEegSet;
      }

      // Pending files of another format can never complete this recording: the newest drop
      // wins, so clear them (and say so) instead of mixing both formats in one pending list
      const [dropFormat] = dropFormats;
      const otherFormatFiles = pendingEegFiles.filter(
        (f) => getEegFormatName(f.name) !== dropFormat
      );
      if (otherFormatFiles.length > 0) {
        toast(
          `Cleared ${otherFormatFiles.map((f) => f.name).join(', ')}: can't be combined with a ${dropFormat} recording.`,
          { icon: '⚠️' }
        );
      }

      // Merge (the still compatible) pending files with the new files
      const merged = [...pendingEegFiles.filter((f) => !otherFormatFiles.includes(f)), ...eegFiles];
      // Then keep only the last file for each extension by creating a map of extension to file.
      // This way, if a user drops a new .vhdr file, it will replace the previous .vhdr in the pending state, while still keeping any .eeg file that was dropped before.
      const byExtension = new Map();
      for (const file of merged) {
        const ext = file.name.toLowerCase().match(/(\.[^.]+)$/)?.[1];
        // for each file with a recognized extension, store it in the Map keyed by that extension.
        // If a .vhdr was already in the map and another .vhdr comes along, .set() overwrites the old entry
        if (ext) byExtension.set(ext, file);
      }
      // Pull File objects back out of the map
      const deduped = [...byExtension.values()];
      // Check the accumulated files against known EEG formats to determine if we can load or if we need to wait for more files.
      let { formatName, complete, missing, warning } = checkEegFiles(deduped);
      if (!complete && warning && formatName) {
        ({ formatName, complete, missing, warning } = await resolveEegFileCheck(deduped, {
          formatName,
          complete,
          missing,
          warning,
        }));
      }

      if (complete) {
        // All required files present — clear pending state and load.
        // Show the loading toast from the drop: reading a large recording's header can take
        // seconds (e.g. indexing an XDF file), before EegViewer mounts and takes over the toast
        // (same id) to turn it into its success message.
        setPendingEegFiles([]);
        setEegHint(null);
        setIsLoading(true);
        toast.loading('Loading EEG data…', { id: EEG_LOADING_TOAST_ID });
        try {
          const parsed = await detectAndLoadEEG(deduped);
          // Reject outright rather than accept and silently mishandle — channelSettings,
          // ESI's channel matching, etc. all assume every channel name is unique.
          const duplicateChannelNames = findDuplicateChannelNames(parsed.channelNames);
          if (duplicateChannelNames.length > 0) {
            throw new Error(
              `Duplicate channel name(s): ${duplicateChannelNames.join(', ')}. Each channel must have a unique name.`
            );
          }
          setEeg(parsed);
          // The header comes first in its format's extensions (.vhdr before .eeg)
          const extensionRank = (file) =>
            EEG_FORMAT_EXTENSIONS.findIndex((ext) => file.name.toLowerCase().endsWith(ext));
          setRecordingFile(deduped.toSorted((a, b) => extensionRank(a) - extensionRank(b))[0]);
          isEegSet = true; // flip flag as EEG has been set
        } catch (err) {
          // replaces the loading toast (same id), so it doesn't keep spinning
          toast.error(`Error loading EEG:\n${err.message}`, { id: EEG_LOADING_TOAST_ID });
        } finally {
          setIsLoading(false);
        }
      } else if (formatName) {
        // Partial match or name mismatch — hold files and show what's wrong
        setPendingEegFiles(deduped);
        setEegHint(warning ?? `${formatName} also requires: ${missing.join(', ')}`);
      } else {
        // No recognized format at all
        setPendingEegFiles([]);
        setEegHint(null);
        toast.error(`Unrecognized EEG format.\nSupported: ${SUPPORTED_EEG_FORMATS_TEXT}`);
      }
      return isEegSet;
    },
    [
      pendingEegFiles,
      handleElecPosFile,
      handleMontageFile,
      onInverseSolutionFile,
      setEeg,
      setIsLoading,
    ]
  );

  /**
   * Clears the pending-file queue, the hint, the custom electrode positions, the montage and the
   * recording's file —
   * returning this hook's state to what it was before any files were dropped. Does not
   * touch the loaded `eeg` recording itself: that state is owned by the caller
   * (PatientView), since it's shared with useEsiMontage, so the caller is responsible
   * for clearing it (via its own `setEeg(null)`) alongside calling this.
   *
   * @returns {void} No return value — this only produces the state reset as a side effect.
   */
  const resetIntake = useCallback(() => {
    setPendingEegFiles([]);
    setEegHint(null);
    setCustomElectrodes([]);
    setCustomElecPosFile(null);
    setRecordingFile(null);
    setDroppedMontage(null);
  }, []);

  return {
    pendingEegFiles,
    eegHint,
    recordingFile,
    customElectrodes,
    customElecPosFile,
    // strip the file extension (everything from the last dot onward)
    customElecPosFileName: customElecPosFile?.name.replace(/\.[^.]+$/, '') ?? null, // start with a dot \. and 1 or more chars that are not do [^.] till the string end $
    droppedMontage,
    handleElecPosFile,
    handleMontageFile,
    handleMontageTemplate,
    handleEegFiles,
    resetIntake,
  };
}
