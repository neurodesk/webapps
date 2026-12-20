import { getEegFormatName } from '@/loaders/eegFormatRegistry';
import { isDatasetImagingFile } from '@/utils/imagingFormats';
import {
  isEegRecordingFile,
  isElectrodePositionFile,
  isInverseSolutionFile,
  isMontageFile,
} from '@/utils/launchFiles';
import { isKnownNonImage } from '@/utils/sortDroppedFiles';

// Indexes a dropped BIDS dataset (raw sub-*/[ses-*/]<datatype>/ plus derivatives/ and
// sourcedata/), from the paths of the dropped files only, so the selection screen can offer
// what to load:
//   - indexBidsFiles: every usable file, with its subject, session, datatype folder and source
//     (raw, sourcedata or derivatives), the recordings and images among them, and the subjects
//     and sessions.
//   - getSessionDefaults: a session's recordings and images; getCompanionDefaults: what a
//     recording comes with (electrodes, inverse solution, montage). Both say what's pre-selected.
//     Derivatives come first: they're usually the processed version (e.g. coregistered
//     electrodes), but the user sees and can change the choice.
//   - needsSelection: whether the drop offers a choice at all, else everything loads directly.
// A folder that isn't a BIDS dataset, or loose files, can offer a choice too (e.g. two recordings, or
// a scene). Their files are then one group, without subjects, sessions or derivatives.
// Sorting is by name only: no file is read.

// BIDS datatype folders (the folder right above the files), from the spec's schema:
// https://github.com/bids-standard/bids-specification/blob/master/src/schema/objects/datatypes.yaml
// ('phenotype' is left out: it's a dataset-level folder, never under sub-*). Plus 'seeg', which isn't
// in the spec (it should be ieeg) but is often used.
const DATATYPES = [
  'anat',
  'beh',
  'dwi',
  'eeg',
  'emg',
  'fmap',
  'func',
  'ieeg',
  'meg',
  'micr',
  'motion',
  'mrs',
  'nirs',
  'perf',
  'pet',
  'seeg',
];

// A VIDEPE scene file: which files to load and how to show them (lowercase)
export const SCENE_EXTENSION = '.videpe.json';

// Above these, a folder opens the selection screen rather than loading all its images at once
const MAX_DIRECT_IMAGES = 4;
const MAX_DIRECT_IMAGING_BYTES = 500 * 1024 * 1024; // e.g. 4 × 2 GB would likely crash the tab

/**
 * Reads the key-value entities of a BIDS file name (the part before the first dot).
 *
 * @param {string} name - e.g. 'sub-01_ses-1_task-rest_ieeg.vhdr'.
 * @returns {Object<string, string>} e.g. { sub: '01', ses: '1', task: 'rest' }; the suffix
 *   ('ieeg') and extensions are left out.
 */
export function parseEntities(name) {
  const entities = {};
  for (const part of name.split('.')[0].split('_')) {
    const match = part.match(/^([a-zA-Z0-9]+)-(.+)$/);
    if (match) entities[match[1]] = match[2]; // if there is a match, split the key (e.g. 'sub') from the value (e.g. '01')
  }
  return entities;
}

// What a file is for, by name: 'recording', 'electrodes', 'inverseSolution', 'montage', 'imaging',
// or null for files that aren't offered (sidecars, tables, text, photos, transforms, ...)
function getKind(name) {
  if (isEegRecordingFile(name)) return 'recording';
  if (isElectrodePositionFile(name)) return 'electrodes';
  if (isInverseSolutionFile(name)) return 'inverseSolution';
  if (isMontageFile(name)) return 'montage';
  if (isDatasetImagingFile(name)) return 'imaging';
  // Without an extension: DICOM (see isDicomName), unless it's a README or the like
  return isDicomName(name) && !isKnownNonImage(name) ? 'imaging' : null;
}

// The dataset root inside the drop: the folder of the top-most dataset_description.json, else
// everything before the first sub-*, derivatives or sourcedata folder ('' when the drop is the
// root itself)
function findRoot(paths) {
  const descriptions = paths
    .map((path) => path.split('/'))
    .filter((segments) => segments.at(-1) === 'dataset_description.json')
    .sort((a, b) => a.length - b.length);
  if (descriptions.length > 0) return descriptions[0].slice(0, -1).join('/');

  for (const path of paths) {
    const folders = path.split('/').slice(0, -1);
    const start = folders.findIndex(
      (f) => f.startsWith('sub-') || f === 'derivatives' || f === 'sourcedata'
    );
    if (start !== -1) return folders.slice(0, start).join('/');
  }
  return '';
}

// 'raw', 'sourcedata' (the original data before conversion to BIDS, e.g. DICOM), 'derivatives'
// (sub-* right below it) or 'derivatives/<pipeline>'
function getSource(folders) {
  if (folders[0] === 'sourcedata') return 'sourcedata';
  if (folders[0] !== 'derivatives') return 'raw';
  return folders[1] && !folders[1].startsWith('sub-') ? `derivatives/${folders[1]}` : 'derivatives';
}

// DICOM by name: .dcm, or no extension at all (scanner exports like IM000001). The loader
// checks an extensionless file's contents before converting it.
export const isDicomName = (name) => /\.dcm$/i.test(name) || !name.includes('.');

// The value of the nearest folder named <key>-<value> (e.g. sub-01 → '01'), or null
function findFolderEntity(folders, key) {
  const folder = folders.findLast((f) => f.startsWith(`${key}-`));
  return folder ? folder.slice(key.length + 1) : null;
}

/**
 * Leaves out the files of a large dataset that the selection screen never uses (sidecars, tables,
 * FreeSurfer labels, ...) and the zips inside it, so they don't have to be read. Only with files of
 * more than one subject: the screen always opens then. Anything else can load directly, where every
 * file counts.
 *
 * @template {{ path: string }} T
 * @param {T[]} files - by their path in the drop.
 * @returns {T[]}
 */
export function skipUnusedFiles(files) {
  const used = [];
  const subjects = new Set();
  for (const file of files) {
    const folders = file.path.split('/');
    const name = folders.pop().toLowerCase();
    const kind = getKind(name);
    const subject = findFolderEntity(folders, 'sub');
    if (kind && subject) subjects.add(subject);
    const isUsed =
      kind ||
      name.endsWith(SCENE_EXTENSION) ||
      // A zip dropped next to the dataset. Those inside are usually archived results, and all of
      // them would have to be unpacked to see what they hold
      (name.endsWith('.zip') && folders.length === 0) ||
      name === 'dataset_description.json'; // marks the dataset's root (see findRoot)
    if (isUsed) used.push(file);
  }
  return subjects.size > 1 ? used : files;
}

// Plain string order (not localeCompare), so the order doesn't depend on the browser's locale
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Derivatives first, then raw, then sourcedata (the originals, usually also converted in raw)
const SOURCE_RANK = { raw: 1, sourcedata: 2 };
const compareSource = (a, b) => (SOURCE_RANK[a.source] ?? 0) - (SOURCE_RANK[b.source] ?? 0);

// Derivatives first, then by path (or id, for recordings and images)
const compareDerivativesFirst = (a, b) =>
  compareSource(a, b) || compareText(a.path ?? a.id, b.path ?? b.id);

// Subject and session labels by their numbers (19 before 123), with a fixed locale so the
// order is the same in every browser
const compareLabel = new Intl.Collator('en', { numeric: true }).compare;

// null (no session) first, then by label
const compareSession = (a, b) => compareLabel(a ?? '', b ?? '');

// Every .mat can be an inverse solution, but derivatives also hold other .mat files (leadfields,
// ICA mixing matrices): only *_inversefilters.mat is pre-selected, the rest has to be picked
const isInverseFiltersFile = (file) => /_inversefilters\.mat$/i.test(file.path);

/**
 * Indexes dropped files as a BIDS dataset. See the overview above.
 *
 * @param {{ file: File, path: string }[]} items - as the drop zones hand them on.
 * @returns {{ root: string, isBids: boolean, files: Object[], recordings: Object[],
 *   images: Object[], scenes: Object[], sceneMontages: Object[], sessions: Object[] }}
 *   - `root`: the dataset folder's path in the drop ('' when the drop is the root's contents).
 *   - `isBids`: whether the drop has a sub-* folder (BIDS-named loose files aren't enough). If not,
 *     all files are in one group: subject, session and modality are null, and `source` is the
 *     file's folder.
 *   - `files`: the usable files with a subject, each { path (relative to the root), item,
 *     subject, session, modality, source, entities, kind }. Dataset-level files (README,
 *     participants.tsv, code/) and sidecars are left out.
 *   - `recordings`: each { id, subject, session, modality, source, label, items }, with all its
 *     parts in `items` (e.g. BrainVision .vhdr + .eeg), sorted by subject, session and path.
 *   - `images`: each { id, subject, session, modality, source, label, items }: one per image
 *     file, or per folder of DICOM files (a series, labelled e.g. 'T1 (DICOM, 176 files)'),
 *     sorted like the recordings.
 *   - `scenes`: each { id, label, subject, session, item }: the *.videpe.json scene files (not in
 *     `files`), labelled by their name without extension; subject and session null for a scene
 *     outside sub-* folders. Those come first, then by subject, session and path.
 *   - `sceneMontages`: each { path, item, source }: the montage files Save Scene made, with
 *     the name of a scene in the same folder. Not in `files`, so only scenes use them.
 *   - `sessions`: each { id, subject, session }, one per session of each subject (session null
 *     for a subject without sessions), sorted by number.
 */
export function indexBidsFiles(items) {
  const root = findRoot(items.map((item) => item.path));
  const prefix = root ? `${root}/` : '';

  // A sub-* folder, not just sub- in a name: loose files with BIDS names are a plain drop
  const isBids = items.some(
    ({ file, path }) =>
      getKind(file.name) &&
      path
        .split('/')
        .slice(0, -1)
        .some((folder) => folder.startsWith('sub-'))
  );

  const files = [];
  const scenes = [];
  const sceneMontages = [];
  const toRootPath = (path) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);
  const scenePaths = new Set(
    items
      .map((item) => toRootPath(item.path).toLowerCase())
      .filter((path) => path.endsWith(SCENE_EXTENSION))
  );
  for (const item of items) {
    const path = toRootPath(item.path);
    const folders = path.split('/').slice(0, -1);
    const name = item.file.name;
    const entities = parseEntities(name);
    // The folders first: they're where the file was put, and a file name copied from another
    // subject isn't always renamed. The name only for files without such folders (flat pipelines)
    const entityOf = (key) => findFolderEntity(folders, key) ?? entities[key] ?? null;
    const subject = isBids ? entityOf('sub') : null;
    const session = isBids ? entityOf('ses') : null;

    // Scenes are listed apart, also without a subject (e.g. one for the whole dataset)
    if (name.toLowerCase().endsWith(SCENE_EXTENSION)) {
      const label = name.slice(0, -SCENE_EXTENSION.length);
      scenes.push({ id: path, label, subject, session, item });
      continue;
    }

    // A montage next to the scene it was saved with. Also without a subject, like the scene
    const source = isBids ? getSource(folders) : folders.join('/') || 'Loose files';
    const scenePath = path.toLowerCase().replace(/\.[^.]+$/, SCENE_EXTENSION);
    if (isMontageFile(name) && scenePaths.has(scenePath)) {
      sceneMontages.push({ path, item, source });
      continue;
    }

    // Not BIDS: electrode positions can be in a .tsv with any name
    const isOtherTsv = !isBids && name.toLowerCase().endsWith('.tsv');
    const kind = getKind(name) ?? (isOtherTsv ? 'electrodes' : null);
    if ((isBids && !subject) || !kind) continue;
    // DICOM is only found in the original data: elsewhere a file without extension is a pipeline's
    if (kind === 'imaging' && !name.includes('.') && source.startsWith('derivatives')) continue;
    files.push({
      path,
      item,
      subject,
      session,
      modality: (isBids && folders.findLast((f) => DATATYPES.includes(f))) || null,
      source,
      entities,
      kind,
    });
  }

  // A recording's parts share their folder and name without extension
  const recordingsById = new Map();
  for (const file of files.filter((f) => f.kind === 'recording')) {
    const id = file.path.slice(0, file.path.lastIndexOf('.'));
    if (!recordingsById.has(id)) {
      // Subject and session are shown by the screen itself, so the label is the rest (task, run...)
      const label = Object.entries(file.entities)
        .filter(([key]) => key !== 'sub' && key !== 'ses')
        .map(([key, value]) => `${key}-${value}`)
        .join('_');
      recordingsById.set(id, {
        id,
        subject: file.subject,
        session: file.session,
        modality: file.modality,
        source: file.source,
        label: (isBids && label) || id.split('/').pop(),
        items: [],
      });
    }
    recordingsById.get(id).items.push(file.item);
  }
  const compareSubjectSessionId = (a, b) =>
    compareLabel(a.subject ?? '', b.subject ?? '') ||
    compareSession(a.session, b.session) ||
    compareText(a.id, b.id);
  const recordings = [...recordingsById.values()].sort(compareSubjectSessionId);

  // One image per file, except DICOM: a series is a folder of files (one per slice) that loads
  // as one volume, so its files in one folder make one image, labelled by that folder
  const imagesById = new Map();
  const dicomIds = new Set();
  for (const file of files.filter((f) => f.kind === 'imaging')) {
    const isDicom = isDicomName(file.item.file.name) && file.path.includes('/');
    const id = isDicom ? file.path.slice(0, file.path.lastIndexOf('/')) : file.path;
    if (isDicom) dicomIds.add(id);
    if (!imagesById.has(id)) {
      imagesById.set(id, {
        id,
        subject: file.subject,
        session: file.session,
        modality: file.modality,
        source: file.source,
        items: [],
      });
    }
    imagesById.get(id).items.push(file.item);
  }
  const imageLabel = (image) => {
    if (!dicomIds.has(image.id)) return image.items[0].file.name;
    const count = image.items.length;
    return `${image.id.split('/').pop()} (DICOM, ${count} ${count === 1 ? 'file' : 'files'})`;
  };
  const images = [...imagesById.values()]
    .map((image) => ({ ...image, label: imageLabel(image) }))
    .sort(compareSubjectSessionId);

  // One entry per subject and session (what the screen's top half lists); a subject without
  // sessions gets one entry, and session-less files of a subject with sessions belong to each
  const sessionsBySubject = new Map();
  for (const file of files) {
    if (!sessionsBySubject.has(file.subject)) sessionsBySubject.set(file.subject, new Set());
    if (file.session !== null) sessionsBySubject.get(file.subject).add(file.session);
  }
  const sessions = [...sessionsBySubject.entries()]
    .flatMap(([subject, subjectSessions]) =>
      subjectSessions.size > 0
        ? [...subjectSessions].map((session) => ({ subject, session }))
        : [{ subject, session: null }]
    )
    .sort((a, b) => compareLabel(a.subject, b.subject) || compareSession(a.session, b.session))
    .map((s) => ({ id: `${s.subject ?? ''}/${s.session ?? ''}`, ...s }));

  // Scenes without a subject (for the whole dataset) first, then by subject, session and path
  scenes.sort(
    (a, b) =>
      compareLabel(a.subject ?? '', b.subject ?? '') ||
      compareSession(a.session, b.session) ||
      compareText(a.id, b.id)
  );

  return { root, isBids, files, recordings, images, scenes, sceneMontages, sessions };
}

// Whether a file (or recording) belongs with a session or recording: same subject, and the same
// session and datatype folder when both have one (a session-less anat/ or a montage without a
// datatype folder fits all)
function belongsTo(target, file, { matchModality }) {
  const fits = (a, b) => a === null || b === null || a === b;
  return (
    file.subject === target.subject &&
    fits(file.session, target.session) &&
    (!matchModality || fits(file.modality, target.modality))
  );
}

/**
 * What the selection screen offers for one subject and session, and what it pre-selects.
 *
 * @param {ReturnType<typeof indexBidsFiles>} index
 * @param {Object} session - one of index.sessions.
 * @returns {{ recording, imaging }}
 *   - `recording`: { candidates, selected }: the session's recordings (and the subject's
 *     session-less ones), derivatives first, the first one selected (null without recordings).
 *   - `imaging`: [{ image, checked }]: the session's images (and the subject's session-less
 *     ones), derivatives first and sourcedata last. None is checked: a folder often holds more
 *     than you want to load at once (e.g. several atlases), so only a scene checks images.
 */
export function getSessionDefaults(index, session) {
  const candidates = index.recordings
    .filter((r) => belongsTo(session, r, { matchModality: false }))
    .sort((a, b) => compareSource(a, b) || compareText(a.id, b.id));

  const images = index.images
    .filter((image) => belongsTo(session, image, { matchModality: false }))
    .sort(compareDerivativesFirst);

  return {
    recording: { candidates, selected: candidates[0] ?? null },
    imaging: images.map((image) => ({ image, checked: false })),
  };
}

/**
 * What the selection screen offers with one recording, and what it pre-selects.
 *
 * @param {ReturnType<typeof indexBidsFiles>} index
 * @param {Object|null} recording - one of index.recordings, or null for none (no companions).
 * @param {Object|null} [session] - one of index.sessions, for a drop without any recordings (e.g.
 *   two inverse solutions for the recording that's already loaded): its files are offered then.
 * @returns {{ electrodes, inverseSolution, montage }} each as { candidates, selected }: the files
 *   of the recording's subject, session and datatype folder, derivatives first, the first one
 *   selected (or null). For the inverse solution *_inversefilters.mat first, and only such a
 *   file selected; for electrodes likewise .elc and *_electrodes.tsv. In a folder that isn't BIDS
 *   nothing tells which files belong together but their folder: the files next to the recording come
 *   first, and those next to another recording aren't selected.
 */
export function getCompanionDefaults(index, recording, session = null) {
  // What the files should belong to. A session has no datatype folder, so all its files fit
  const target =
    recording ??
    (session && index.recordings.length === 0
      ? { ...session, modality: null, source: null }
      : null);
  const isNextTo = (other, file) => file.source === other.source; // source = folder here
  const isNextToOther = (file) =>
    !index.isBids &&
    !isNextTo(target, file) &&
    index.recordings.some((other) => isNextTo(other, file));
  // False (0) sorts before true (1)
  const compareNextToFirst = (a, b) =>
    index.isBids ? 0 : Number(!isNextTo(target, a)) - Number(!isNextTo(target, b));

  // Preferred files come first and only they are pre-selected; the others can still be picked
  const companion = (kind, { isPreferred = () => true } = {}) => {
    const candidates = target
      ? index.files
          .filter((f) => f.kind === kind && belongsTo(target, f, { matchModality: true }))
          .sort(
            (a, b) =>
              Number(!isPreferred(a)) - Number(!isPreferred(b)) ||
              compareNextToFirst(a, b) ||
              compareDerivativesFirst(a, b)
          )
      : [];
    const selected = candidates.find((file) => isPreferred(file) && !isNextToOther(file)) ?? null;
    return { candidates, selected };
  };

  return {
    // In a folder that isn't BIDS, a .tsv can be any table: only a file named as electrodes is
    electrodes: companion('electrodes', {
      isPreferred: (file) => isElectrodePositionFile(file.item.file.name),
    }),
    inverseSolution: companion('inverseSolution', { isPreferred: isInverseFiltersFile }),
    montage: companion('montage'),
  };
}

// Whether there's more than one file of a kind that only one can be loaded of: recordings, electrode
// positions, inverse solutions or montages
function hasCompetingFiles({ files }) {
  const namesOf = (kind) => files.filter((f) => f.kind === kind).map((f) => f.item.file.name);

  // By extension, as a BrainVision recording has two files (.vhdr + .eeg), whose names can differ
  const recordingNames = namesOf('recording');
  const formats = new Set(recordingNames.map(getEegFormatName));
  const extensions = new Set(recordingNames.map((name) => name.split('.').pop().toLowerCase()));
  if (formats.size > 1 || extensions.size < recordingNames.length) return true;

  // Outside BIDS any .tsv can hold positions, but most are other tables: only those named as such
  return (
    namesOf('electrodes').filter(isElectrodePositionFile).length > 1 ||
    namesOf('inverseSolution').length > 1 ||
    namesOf('montage').length > 1
  );
}

// Whether a folder holds more images (in number or size) than are sensible to load at once. A DICOM
// series counts as one image. Loose images don't count: those were picked one by one
function hasTooManyImages({ images }) {
  const folderImages = images.filter((image) => image.items[0].path.includes('/'));
  const bytes = folderImages
    .flatMap((image) => image.items)
    .reduce((sum, item) => sum + item.file.size, 0);
  return folderImages.length > MAX_DIRECT_IMAGES || bytes > MAX_DIRECT_IMAGING_BYTES;
}

/**
 * Whether a drop offers a choice, so the selection screen opens instead of loading everything. Any
 * drop does when it holds competing files (see hasCompetingFiles), a scene and data, or a folder
 * with too many images (see hasTooManyImages). A BIDS drop also does when it holds more than one
 * subject or session, or files under derivatives/ or sourcedata/.
 *
 * @param {ReturnType<typeof indexBidsFiles>} index
 * @returns {boolean}
 */
export function needsSelection(index) {
  const { files, scenes } = index;
  if (hasCompetingFiles(index) || hasTooManyImages(index)) return true;
  if (!index.isBids) return scenes.length > 0 && files.length > 0;

  const subjects = new Set(files.map((f) => f.subject));
  // Session-less files (e.g. an anat/ shared by all sessions) don't make a second session
  const sessions = new Set(
    files.filter((f) => f.session !== null).map((f) => `${f.subject}/${f.session}`)
  );

  return (
    scenes.length > 0 ||
    subjects.size > 1 ||
    sessions.size > 1 ||
    files.some((f) => f.source !== 'raw')
  );
}
