import { TYPE_ORDER } from '@/utils/channelTypes';
import { getCompanionDefaults, getSessionDefaults } from '@/utils/indexBidsFiles';

// A VIDEPE scene file (*.videpe.json): which files of a BIDS dataset to load, and how to show
// them. Paths are relative to the dataset root. Format, version 1:
//   {
//     "videpe": "scene", "version": 1, "name": "...",
//     "files": {
//       "recording": "<path>" | null, "electrodes": "<path>" | null,
//       "inverseSolution": "<path>" | null,
//       "montage": { "path": "<path>" } | { "template": "<template id>" } | null,
//       "imaging": [{ "path": "<path>", "settings": { "colormap": "gray", "cal_min": 0.2, ... } }]
//     },
//     "view": {
//       "recording": { "startTime": 40, "windowSize": 10, "timeStep": 5, "snapshotTime": 42.5,
//         "range": 50, "visibleChannelCount": 20, "firstVisibleChannel": 1, "stacked": false,
//         "badChannels": ["T3"], "channelTypes": { "EOG": "other" },
//         "globalFilters": {
//           "eeg": { "highPass": 0.5, "lowPass": 70, "notch": 50, "notchHarmonics": false }, ...
//         } },
//       "topography": {
//         "enabled": true, "tab": "mesh",
//         "camera": { "azimuth": 110, "elevation": 10, "zoom": 1 },
//         "window": { "x": 10, "y": 10, "width": 25, "height": 40, "maximized": false }
//       },
//       "electrodes": { "enabled": true, "electrodeDisplayMode": "voltage" },
//       "esi": { "enabled": true, "isEsiVolume": true, "position": 2, "cal_min": 0.3, ... },
//       "imaging": {
//         "sliceType": "multiplanar", "radiologicalConvention": false,
//         "camera": { "azimuth": 110, "elevation": 10, "zoom": 1 }, "crosshair": [12, -30, 8],
//         "slicePanZoom": [0, 0, 0, 1], "clipPlane": [0, 180, 0],
//         "performanceMode": false, "canvasExpanded": false
//       },
//       "maximizedPanel": "eeg", "eegPanelSize": 60, "panelsSwapped": false
//     }
//   }
// - Times are in seconds from the start of the recording. `snapshotTime` is the clicked time
//   point that the topography, the 3D electrodes' voltages and the ESI are all computed for. It
//   can lie outside the window.
// - `range` is the Range (µV) under the plot: 50 shows -50 to 50 µV per channel. Left out, the
//   range is fitted to the data.
// - `visibleChannelCount` is how many channels fit in the plot area at once. A smaller screen
//   may show fewer. `firstVisibleChannel` is the one at the top, counted from 1 in the list as
//   shown (so in the montage's order); 2.5 is scrolled halfway the second one. `stacked` overlays
//   all channels in one plot.
// - `badChannels` uses the recording's own channel names. `globalFilters` is in Hz per channel type
//   (eeg, seeg, other); what's left out is off. Both are here because montage files can't hold
//   them. The rest of a montage (rows, channel types, rows' own filters) stays in its file, to
//   keep scenes small. A row's filter that differs from the global one is its own.
// - `channelTypes` (eeg, seeg or other, by the recording's own channel names) is for types that
//   were changed without a montage file. It goes before the types in the montage.
// - `settings`, `electrodes` and `esi` use the layer cards' setting names (see layerState.js).
//   The electrodes and ESI layers are under `view` because they're made from the EEG, not files.
//   `expanded` opens a layer's card; only one can be open.
// - The images' cards are in the order of `files`. The ESI volume can be between them: `position` is
//   its card's place, counted from 1 at the top. Left out, it comes after the images.
// - `imaging`: `sliceType` is axial, coronal, sagittal, multiplanar or 3d. `camera` is the 3D view's
//   angles (degrees) and zoom, `crosshair` its position in mm. `slicePanZoom` is the slices' shift
//   in mm (x, y, z) and zoom. `clipPlane` is its depth, azimuth and elevation; left out, it's off.
// - The topography and `imaging` each have a `camera`. With only one of them, both views use it.
// - The topography's `tab` is mesh or matrix. Left out, it's the matrix for a mostly SEEG recording,
//   else the mesh. Without EEG channels it's always the matrix.
// - The topography's `window` is the place of its top-left corner and its size, in % of VIDEPE's
//   width and height. It's kept on screen and above the window's minimum size.
// - `maximizedPanel` is eeg or imaging. Left out, both panels are shown. `eegPanelSize` is the EEG
//   panel's share of the two in %, from 25 to 75 (left out: 50), also when `panelsSwapped` puts it
//   on the right.
// - A montage `template` is the id of a bundled one (see MONTAGE_TEMPLATES) or 'average' for Common
//   Average Reference. Save Scene writes any other montage to a .mtg file with the scene's name, and
//   puts only its file name in `path`: the scene takes the file that's in its own folder.
// Unknown keys are ignored, so a newer version still loads what this one understands.

/**
 * Reads a scene file's text.
 *
 * @param {string} text - the file's contents.
 * @returns {{ name: string, files: Object, view: Object }} with every file slot present (null or
 *   [] when the scene leaves it out).
 * @throws {Error} when the text isn't a VIDEPE scene (not JSON, or no "videpe": "scene" with a
 *   version of 1 or higher). The message says what's wrong, with the place of a JSON error as
 *   the browser reports it (usually its line and column).
 */
export function parseScene(text) {
  const invalid = (reason) => new Error(`Not a valid VIDEPE scene file: ${reason}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw invalid(err.message);
  }
  if (data?.videpe !== 'scene') throw invalid('"videpe": "scene" is missing');
  if (!Number.isInteger(data.version) || data.version < 1) {
    throw invalid('"version" must be a whole number of 1 or higher');
  }

  // A value of the wrong type (scenes can be edited by hand) counts as left out
  const textOrNull = (value) => (typeof value === 'string' ? value : null);
  const files = data.files ?? {};
  const { montage } = files;
  return {
    name: textOrNull(data.name) ?? '',
    files: {
      recording: textOrNull(files.recording),
      electrodes: textOrNull(files.electrodes),
      inverseSolution: textOrNull(files.inverseSolution),
      montage: textOrNull(montage?.path) || textOrNull(montage?.template) ? montage : null,
      imaging: Array.isArray(files.imaging)
        ? files.imaging.filter((image) => typeof image?.path === 'string')
        : [],
    },
    view: data.view ?? {},
  };
}

/**
 * Reads the scene files of a drop, so the selection screen can show their names and files.
 *
 * A scene in index.scenes describes the file, without its contents:
 *   {
 *     id: 'derivatives/videpe/sub-01/ses-1/sub-01_ses-1_desc-onset.videpe.json', // path in the dataset
 *     label: 'sub-01_ses-1_desc-onset', // file name without .videpe.json
 *     subject: '01', // from its folder, else its file name; null for a dataset-wide scene
 *     session: '1', // likewise; null without a session
 *     item: { file: File, path: string }, // the dropped file
 *   }
 * This adds what's in the file:
 *   {
 *     ...,
 *     content: { name, files, view }, // see parseScene; null for a broken or unreadable file
 *     error: null, // why there's no content, as text to show the user
 *   }
 *
 * @param {ReturnType<import('@/utils/indexBidsFiles').indexBidsFiles>} index
 * @returns {Promise<Object>} a copy of the index, with `content` and `error` added to each
 *   of its scenes.
 */
export async function readScenes(index) {
  const scenes = await Promise.all(
    index.scenes.map(async (scene) => {
      try {
        return { ...scene, content: parseScene(await scene.item.file.text()), error: null };
      } catch (err) {
        return { ...scene, content: null, error: err.message };
      }
    })
  );
  return { ...index, scenes };
}

// Whether a dropped file's root-relative path and a scene's path name the same file. On their
// ending, so a scene still finds its files when the root is found elsewhere in the drop, or only
// part of the dataset is dropped
const isSamePath = (indexPath, scenePath) =>
  indexPath === scenePath ||
  indexPath.endsWith(`/${scenePath}`) ||
  scenePath.endsWith(`/${indexPath}`);

const folderOf = (path) => path.split('/').slice(0, -1).join('/');

/**
 * The session whose files the selection screen shows for a scene: the scene's own (from its
 * folder or name), else that of the first of its files that has one, else its subject's first.
 *
 * @param {ReturnType<import('@/utils/indexBidsFiles').indexBidsFiles>} index
 * @param {Object} scene - one of the scenes readScenes returns.
 * @returns {Object | null} one of index.sessions, or null for a dataset-wide scene whose files
 *   weren't dropped.
 */
export function findSceneSession(index, scene) {
  const findSession = ({ subject, session }) =>
    index.sessions.find((s) => s.subject === subject && s.session === session);
  const own = findSession(scene);
  if (own) return own;

  // The recording first, then the images. A scene of one subject can't move to another's session
  const { recording, imaging } = scene.content?.files ?? { recording: null, imaging: [] };
  const entries = [
    recording && index.files.find((f) => isSamePath(f.path, recording)),
    ...imaging.map(({ path }) => index.images.find((image) => isSamePath(image.id, path))),
  ].filter((entry) => entry && (scene.subject === null || entry.subject === scene.subject));
  const ofFiles = entries.map(findSession).find(Boolean);
  if (ofFiles) return ofFiles;

  // Else a subject's first session, e.g. for an image shared by all sessions
  const subject = scene.subject ?? entries[0]?.subject;
  return index.sessions.find((s) => s.subject === subject) ?? null;
}

/**
 * What the selection screen shows for a scene: the scene's files selected, the session's other
 * files still on offer, and the paths the drop doesn't hold.
 *
 * @param {ReturnType<import('@/utils/indexBidsFiles').indexBidsFiles>} index
 * @param {ReturnType<typeof parseScene>} scene
 * @param {Object} session - one of index.sessions, whose other files are offered next to the
 *   scene's.
 * @param {string} [scenePath] - the scene file's own path in the dataset (its id). When several
 *   files fit a path in the scene, the one in the scene's folder is taken, else the first.
 * @returns {{ recording, companions, imaging, missing, ambiguous }}
 *   - `recording`, `companions`, `imaging`: as getSessionDefaults and getCompanionDefaults
 *     return them, with the scene's choices selected. A scene file outside the session's
 *     candidates is added to them. A montage template is one of the montage candidates too:
 *     { path, source, template }, with its id as `template` and no `item`, as it has no file.
 *   - `missing`: the scene's paths the drop doesn't hold, in the scene's order.
 *   - `ambiguous`: each { path, count }, the scene's paths that several files fit (`count`), where
 *     the first was taken. E.g. a file that was dropped on its own, as only its name is saved.
 */
export function getSceneDefaults(index, scene, session, scenePath = '') {
  const { files } = scene;
  const missing = [];
  const ambiguous = [];
  // Looks a scene path up in a list of indexed entries, and notes it as missing if it isn't there,
  // or as ambiguous if several fit
  const find = (filePath, entries, getPath) => {
    if (!filePath) return null;
    const matches = entries.filter((entry) => isSamePath(getPath(entry), filePath));
    const found =
      matches.find((entry) => getPath(entry) === filePath) ??
      matches.find((entry) => folderOf(getPath(entry)) === folderOf(scenePath));
    if (found) return found;
    // Nothing tells which one is meant: the first is taken, but the user should check it
    if (matches.length > 1) ambiguous.push({ path: filePath, count: matches.length });
    if (matches.length === 0) missing.push(filePath);
    return matches[0] ?? null;
  };
  const withCandidate = (candidates, entry) =>
    !entry || candidates.includes(entry) ? candidates : [...candidates, entry];

  const sessionDefaults = getSessionDefaults(index, session);

  // The recording: found through its file (e.g. the .vhdr), then the recording holding it
  const recordingFile = find(files.recording, index.files, (f) => f.path);
  const recording =
    index.recordings.find((r) => recordingFile && r.items.includes(recordingFile.item)) ?? null;

  // Companions belong to a recording: without one none is selected, though a missing path is
  // still noted
  const companionDefaults = getCompanionDefaults(index, recording);
  const companion = (key, filePath) => {
    const file = find(filePath, [...index.files, ...index.sceneMontages], (f) => f.path);
    const selected = recording ? file : null;
    return { candidates: withCandidate(companionDefaults[key].candidates, selected), selected };
  };
  const companions = {
    electrodes: companion('electrodes', files.electrodes),
    inverseSolution: companion('inverseSolution', files.inverseSolution),
    montage: companion('montage', files.montage?.path ?? null),
  };
  const templateId = files.montage?.template;
  if (recording && templateId && !files.montage.path) {
    const template = {
      path: `template:${templateId}`,
      source: 'VIDEPE templates',
      template: templateId,
    };
    companions.montage = {
      candidates: [...companions.montage.candidates, template],
      selected: template,
    };
  }

  // Images by their id, so a DICOM series is found by its folder
  const sceneImages = files.imaging
    .map(({ path }) => find(path, index.images, (image) => image.id))
    .filter(Boolean);
  const offered = sessionDefaults.imaging.map(({ image }) => image);
  const imaging = [...offered, ...sceneImages.filter((image) => !offered.includes(image))].map(
    (image) => ({ image, checked: sceneImages.includes(image) })
  );

  return {
    recording: {
      candidates: withCandidate(sessionDefaults.recording.candidates, recording),
      selected: recording,
    },
    companions,
    imaging,
    missing,
    ambiguous,
  };
}

/**
 * The scene's images among the picked files, so they load with the scene's settings.
 *
 * @param {ReturnType<typeof parseScene> | null} scene - null when no scene was picked.
 * @param {{ file: File, path: string }[]} items - the picked files.
 * @returns {{ files: File[], settings: Object }[]} one per image, in the scene's order, with
 *   all its files (a DICOM series has many). Images that weren't picked are left out.
 */
export function getSceneImages(scene, items) {
  if (!scene) return [];
  return scene.files.imaging
    .map(({ path, settings }) => ({
      // A DICOM series is listed by its folder
      files: items
        .filter((item) => isSamePath(item.path, path) || isSamePath(folderOf(item.path), path))
        .map((item) => item.file),
      settings,
    }))
    .filter(({ files }) => files.length > 0);
}

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBoolean = (value) => typeof value === 'boolean';
const isNumberList = (value, length) =>
  Array.isArray(value) && value.length === length && value.every(Number.isFinite);
const isZoom = (value) => Number.isFinite(value) && value >= 0.1 && value <= 10; // NiiVue's limits for the slices
// A window's place and size in % of the screen. useFloatingWindow keeps it on screen
const isWindow = (value) =>
  Number.isFinite(value?.x) &&
  Number.isFinite(value.y) &&
  Number.isFinite(value.width) &&
  value.width > 0 &&
  Number.isFinite(value.height) &&
  value.height > 0;
const isCamera = (value) =>
  Number.isFinite(value?.azimuth) && Number.isFinite(value?.elevation) && isZoom(value.zoom);

const SLICE_TYPE_NAMES = ['axial', 'coronal', 'sagittal', 'multiplanar', '3d'];

// What view.imaging can hold, and which values are usable
const IMAGING_VIEW_CHECKS = {
  sliceType: (value) => SLICE_TYPE_NAMES.includes(value),
  radiologicalConvention: isBoolean,
  camera: isCamera,
  crosshair: (value) => isNumberList(value, 3),
  slicePanZoom: (value) => isNumberList(value, 4) && isZoom(value[3]),
  clipPlane: (value) => isNumberList(value, 3),
  performanceMode: isBoolean,
  canvasExpanded: isBoolean,
};

// The first usable one of these cameras: a view's own, else the other view's. The two views turn
// together while they're linked, so they should start out the same too
const pickCamera = (...cameras) => cameras.find(isCamera);

/**
 * How a scene shows the Neuroimaging panel (see useSceneImagingView).
 *
 * @param {ReturnType<typeof parseScene> | null} scene - null when no scene was picked.
 * @returns {Object | null} the usable part of the scene's view.imaging, with the topography's
 *   camera when it has none of its own; {} when there's nothing, null without a scene.
 */
export function getImagingView(scene) {
  if (!scene) return null;
  const { imaging, topography } = scene.view;
  const usable = Object.fromEntries(
    Object.entries(isPlainObject(imaging) ? imaging : {}).filter(([key, value]) =>
      IMAGING_VIEW_CHECKS[key]?.(value)
    )
  );
  const camera = pickCamera(usable.camera, topography?.camera);
  return camera ? { ...usable, camera } : usable;
}

/**
 * How a scene shows its recording: the settings around the EEG plot, and whether the topography
 * is open. Only checked for being usable values here; EegViewer keeps them within the recording.
 *
 * @param {ReturnType<typeof parseScene> | null} scene - null when no scene was picked.
 * @param {{ file: File, path: string }[]} items - the picked files.
 * @returns {{ startTime: number|null, windowSize: number|null, timeStep: number|null,
 *   snapshotTime: number|null, range: number|null, visibleChannelCount: number|null,
 *   firstVisibleChannel: number|null, stacked: boolean, badChannels: string[],
 *   channelTypes: Object, globalFilters: Object|null, topographyEnabled: boolean,
 *   topographyTab: 'mesh'|'matrix'|null, topographyCamera: Object|null,
 *   topographyWindow: Object|null, electrodes: Object, esi: Object, esiPosition: number|null
 *   } | null} times in seconds, the range in µV and the window in % of the screen, null for what
 *   the scene leaves out. The global filters are as saved (see toGlobalFilters), and so are the
 *   layer settings in `electrodes` and `esi` (see cleanLayerSettings), next to their `enabled`.
 *   Null as a whole when the scene's recording isn't picked: its times mean nothing for another one.
 */
export function getRecordingView(scene, items) {
  const recordingPath = scene?.files.recording;
  if (!recordingPath || !items.some((item) => isSamePath(item.path, recordingPath))) return null;
  const secondsOrNull = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
  const positiveOrNull = (value) => (Number.isFinite(value) && value > 0 ? value : null);
  const layerView = (value) => ({
    ...(isPlainObject(value) ? value : {}),
    enabled: value?.enabled === true,
  });
  const { recording, topography, electrodes, esi, imaging } = scene.view;
  const channelCount = recording?.visibleChannelCount;
  const firstChannel = recording?.firstVisibleChannel;
  const { x, y, width, height, maximized } = topography?.window ?? {};
  return {
    startTime: secondsOrNull(recording?.startTime),
    windowSize: secondsOrNull(recording?.windowSize),
    timeStep: positiveOrNull(recording?.timeStep),
    snapshotTime: secondsOrNull(recording?.snapshotTime),
    range: positiveOrNull(recording?.range),
    visibleChannelCount: Number.isInteger(channelCount) ? positiveOrNull(channelCount) : null,
    firstVisibleChannel: Number.isFinite(firstChannel) && firstChannel >= 1 ? firstChannel : null,
    stacked: recording?.stacked === true,
    badChannels: Array.isArray(recording?.badChannels)
      ? recording.badChannels.filter((name) => typeof name === 'string')
      : [],
    // Also as the app shows them, e.g. "SEEG". Unknown types are left out
    channelTypes: isPlainObject(recording?.channelTypes)
      ? Object.fromEntries(
          Object.entries(recording.channelTypes)
            .map(([name, type]) => [name, String(type).toLowerCase()])
            .filter(([, type]) => TYPE_ORDER.includes(type))
        )
      : {},
    globalFilters: isPlainObject(recording?.globalFilters) ? recording.globalFilters : null,
    topographyEnabled: topography?.enabled === true,
    topographyTab: ['mesh', 'matrix'].includes(topography?.tab) ? topography.tab : null,
    topographyCamera: pickCamera(topography?.camera, imaging?.camera) ?? null,
    topographyWindow: isWindow(topography?.window)
      ? { x, y, width, height, maximized: maximized === true }
      : null,
    electrodes: layerView(electrodes),
    esi: layerView(esi),
    esiPosition: Number.isInteger(esi?.position) ? positiveOrNull(esi.position) : null,
  };
}

/**
 * How a scene divides the screen between the EEG and imaging panels, for SplitPane.
 *
 * @param {ReturnType<typeof parseScene>} scene
 * @param {{ file: File, path: string }[]} items - the picked files.
 * @returns {{ maximized: null | 'left' | 'right', leftPercent: number|null, swapped: boolean }} the
 *   EEG panel is SplitPane's left one, also when they're swapped. `maximized` is null for both
 *   panels, also when the files of the scene's maximized panel weren't picked: an empty panel
 *   would hide the other one. `leftPercent` is null for the default size.
 */
export function getPanelLayout(scene, items) {
  const recordingView = getRecordingView(scene, items);
  const hasImaging =
    getSceneImages(scene, items).length > 0 ||
    Boolean(recordingView?.electrodes.enabled || recordingView?.esi.enabled);
  const { maximizedPanel, eegPanelSize, panelsSwapped } = scene.view;
  let maximized = null;
  if (maximizedPanel === 'eeg' && recordingView) maximized = 'left';
  if (maximizedPanel === 'imaging' && hasImaging) maximized = 'right';
  return {
    maximized,
    leftPercent: Number.isFinite(eegPanelSize) ? eegPanelSize : null,
    swapped: panelsSwapped === true,
  };
}
