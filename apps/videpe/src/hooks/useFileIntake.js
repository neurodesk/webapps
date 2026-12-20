import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { indexBidsFiles, needsSelection } from '@/utils/indexBidsFiles';
import {
  getImagingView,
  getPanelLayout,
  getRecordingView,
  getSceneImages,
  readScenes,
} from '@/utils/videpeScene';
import { isEegRecordingFile } from '@/utils/launchFiles';
import { sortDroppedFiles } from '@/utils/sortDroppedFiles';

/**
 * One intake for every drop zone: whatever is dropped or picked (on either panel) is sorted by
 * the viewer that opens it, so a folder or zip with EEG and imaging files ends up in both.
 *
 * @param {Object} options
 * @param {boolean} options.isEegLoaded - a recording is shown; a new recording is then skipped.
 * @param {(files: File[]) => Promise} options.handleEegFiles - useEegFileIntake's handler
 *   (recording, electrode positions, inverse solutions, montages).
 * @param {(templateId: string) => void} options.handleMontageTemplate - applies a bundled montage
 *   template, for a scene that names one (from useEegFileIntake).
 * @param {(files: File[], sceneImages: Object[]) => Promise} options.loadImagingFiles - loads
 *   imaging into the empty Neuroimaging panel. `sceneImages`: the images among the files that a
 *   scene lists, with their settings (see getSceneImages).
 * @param {{ current: ((files: File[]) => Promise) | null }} options.appendImagingFilesRef - set by
 *   NiiViewer to its own handler, which adds layers to the ones already shown. Takes the same
 *   arguments as loadImagingFiles.
 * @param {boolean} options.isImagingLoaded - NiiViewer is shown, so imaging is appended.
 * @returns {Object}
 *   - `handleFiles(items)`: the onFiles for every drop zone, taking the zone's { file, path }
 *     items (path = where the file was in the drop); resolves once both viewers have finished
 *     loading, or once the selection screen is opened.
 *   - `selectionScreen`: what the selection screen (BidsSelectionDialog) shows, as
 *     { id, index, initialSelection, isReopened }: a number per time it opens, the BIDS index, the
 *     selection to start with (null: the defaults), and whether it's open for the last dropped folder
 *     (reset both viewers before handleSelectionLoad then). Null while it's closed.
 *   - `recordingView`: how the scene shows the recording it loaded (see getRecordingView), or null
 *     for a recording loaded without a scene; for EegViewer.
 *   - `clearRecordingView()`: for when the recording is reset.
 *   - `imagingView`: how the last opened scene shows the Neuroimaging panel (see getImagingView), or
 *     null; for NiiViewer.
 *   - `clearImagingView()`: for when that panel is reset.
 *   - `panelLayout`: how the last opened scene divides the screen (see getPanelLayout), or null
 *     before any scene; for SplitPane.
 *   - `getFilePath(file)`: a dropped file's path, relative to the dataset's root, for saving a
 *     scene. Just its name for a file that wasn't dropped or picked in a drop zone.
 *   - `hasFolder`: whether there's a last dropped folder (or zip) to choose from again.
 *   - `reopenFolder()`: opens the selection screen for it, as it was last loaded.
 *   - `handleSelectionLoad(items, scene, montageTemplate, selection)` / `handleSelectionCancel()`: the
 *     screen's Load (see BidsSelectionDialog's onLoad) and Cancel.
 */
export function useFileIntake({
  isEegLoaded,
  handleEegFiles,
  handleMontageTemplate,
  loadImagingFiles,
  appendImagingFilesRef,
  isImagingLoaded,
}) {
  // The selection screen, while it's open. isReopened: for the last dropped folder, not a new drop
  const [selectionScreen, setSelectionScreen] = useState(null); // { id, index, initialSelection, isReopened }
  const screenCountRef = useRef(0);
  const openScreen = (screen) => {
    screenCountRef.current += 1;
    setSelectionScreen({ id: screenCountRef.current, ...screen });
  };
  // The last dropped folder that offers a choice: { index, selection }, with the selection that was
  // loaded last (null: none yet). Kept on a reset, so another recording is quickly picked
  const [folder, setFolder] = useState(null);
  const [recordingView, setRecordingView] = useState(null);
  const [imagingView, setImagingView] = useState(null);
  const [panelLayout, setPanelLayout] = useState(null);

  // Where each dropped file was in its dataset: a File only knows its own name
  const filePathsRef = useRef(new WeakMap());
  const getFilePath = useCallback((file) => filePathsRef.current.get(file) ?? file.name, []);

  // Loads the EEG files. A recording's view is set before it loads, as EegViewer starts with it,
  // and dropped again if it fails, so a later recording doesn't get it
  const loadEegFiles = async (files, view) => {
    const hasRecording = files.some((file) => isEegRecordingFile(file.name));
    if (hasRecording) setRecordingView(view);
    const isLoaded = await handleEegFiles(files);
    if (hasRecording && !isLoaded) setRecordingView(null);
  };

  // Sends the items to the viewers that open them; the scene they were picked through (if any)
  // gives its images their settings and its recording its time position
  const loadItems = async (items, scene = null) => {
    // The viewers only need the Files; the paths were for choosing what to load (BIDS)
    const files = items.map((item) => item.file);

    // Split by viewer: EEG intake files, imaging files, and known non-images (see sortDroppedFiles)
    const { eegFiles, imagingFiles, skippedFiles } = await sortDroppedFiles(files);

    // With a recording loaded, a new one is skipped (replacing it needs a reset first);
    // electrodes, inverse solutions and montages still go through
    const skippedRecordings = isEegLoaded
      ? eegFiles.filter((file) => isEegRecordingFile(file.name))
      : [];
    const eegToLoad = eegFiles.filter((file) => !skippedRecordings.includes(file));

    // Images loaded without a scene don't get the view of an earlier one
    if (scene || imagingFiles.length > 0) setImagingView(getImagingView(scene));
    if (scene) setPanelLayout(getPanelLayout(scene, items));

    // Both viewers load at the same time; their promises are awaited at the end
    const loads = [];

    // handleEegFiles keeps the last of each companion type and waits for a recording's missing files
    if (eegToLoad.length > 0) loads.push(loadEegFiles(eegToLoad, getRecordingView(scene, items)));

    // Tell the user why the recording didn't load, and how to load it instead
    if (skippedRecordings.length > 0) {
      const warning = `EEG recording already loaded: reset the EEG panel to load another.\nSkipped:\n${skippedRecordings
        .map((file) => `- ${file.name}`)
        .join('\n')}`;

      toast(warning, { icon: '⚠️' });
    }

    // Imaging is added to what's already shown (NiiViewer's own handler), or loaded fresh
    if (imagingFiles.length > 0) {
      const sceneImages = getSceneImages(scene, items);
      loads.push(
        isImagingLoaded
          ? appendImagingFilesRef.current?.(imagingFiles, sceneImages)
          : loadImagingFiles(imagingFiles, sceneImages)
      );
    }

    // Summary of where the files went, only when it adds something: for a mixed drop (e.g. a
    // folder with EEG and imaging), or when nothing could be opened (else the drop does nothing)
    const usedGroups = [eegToLoad, imagingFiles, skippedFiles].filter((g) => g.length > 0).length;
    const nothingOpened = eegToLoad.length === 0 && imagingFiles.length === 0;
    if (usedGroups > 1 || (nothingOpened && skippedFiles.length > 0)) {
      const eegText = eegToLoad.length > 0 ? `- EEG: ${eegToLoad.length}` : '';
      const imagingText = imagingFiles.length > 0 ? `- Neuroimaging: ${imagingFiles.length}` : '';
      const skippedText = skippedFiles.length > 0 ? `- Skipped: ${skippedFiles.length}` : '';
      // filter(Boolean) drops the empty parts, so they don't become blank lines
      toast(['Files:', eegText, imagingText, skippedText].filter(Boolean).join('\n'));
    }

    // Resolve once both viewers are done (callers and tests check the result afterwards)
    await Promise.all(loads);
  };

  // A drop that offers a choice opens the selection screen: files that only one can be loaded of
  // (e.g. two recordings), a scene, a folder with many images, or a BIDS dataset with several
  // subjects or sessions or with derivatives. Everything else loads straight away
  const handleFiles = async (items) => {
    const index = indexBidsFiles(items);
    const isFolder = items.some(({ path }) => path.includes('/')); // or a zip
    const prefix = index.root ? `${index.root}/` : '';
    for (const { file, path } of items) {
      const isInRoot = path.startsWith(prefix);
      filePathsRef.current.set(file, isInRoot ? path.slice(prefix.length) : path);
    }
    if (needsSelection(index)) {
      // The scene files are read first (they're tiny), so the screen can show their names
      const readIndex = await readScenes(index);
      if (isFolder) setFolder({ index: readIndex, selection: null });
      openScreen({ index: readIndex, initialSelection: null, isReopened: false });
      return;
    }
    if (index.scenes.length > 0 && index.files.length === 0) {
      toast('A scene only lists its files: drop the folder with the scene and its data.', {
        icon: '⚠️',
      });
      return;
    }
    if (isFolder) setFolder(null); // nothing to choose in this one
    await loadItems(items);
  };

  const reopenFolder = () =>
    openScreen({ index: folder.index, initialSelection: folder.selection, isReopened: true });

  // Items that replace what's loaded ({ items, scene }), loaded once the viewers are empty: an effect
  // runs after the render with the reset, and an effect event sees that render's values (nothing loaded)
  const [replacement, setReplacement] = useState(null);
  const loadReplacement = useEffectEvent(({ items, scene }) => loadItems(items, scene));
  useEffect(() => {
    // loadItems sets state only after its first await, which the rule doesn't see
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (replacement) loadReplacement(replacement);
  }, [replacement]);

  // The selection screen's Load: closes it and loads the picked items. From the last dropped folder
  // they replace what's loaded (the caller resets the viewers first); from a new drop they're added
  // to it, like any drop
  const handleSelectionLoad = async (items, scene, montageTemplate, selection) => {
    setSelectionScreen(null);
    if (folder && folder.index === selectionScreen?.index) setFolder({ ...folder, selection });
    // Before the recording, like a montage file: EegViewer applies it once it shows the recording
    if (montageTemplate) handleMontageTemplate(montageTemplate);
    if (selectionScreen?.isReopened) setReplacement({ items, scene });
    else await loadItems(items, scene);
  };

  const handleSelectionCancel = () => setSelectionScreen(null);

  const clearRecordingView = () => setRecordingView(null);
  const clearImagingView = () => setImagingView(null);

  return {
    handleFiles,
    selectionScreen,
    hasFolder: folder !== null,
    reopenFolder,
    recordingView,
    clearRecordingView,
    imagingView,
    clearImagingView,
    panelLayout,
    getFilePath,
    handleSelectionLoad,
    handleSelectionCancel,
  };
}
