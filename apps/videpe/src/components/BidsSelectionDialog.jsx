import { Activity, Bookmark, Brain, ChevronRight, Folder, FolderOpen, User } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { COLUMN_BREAKPOINT } from '@/components/SplitPane';
import { TrafficLightButtons } from '@/components/TrafficLightButtons';
import { WindowResizeHandles } from '@/components/WindowResizeHandles';
import { useFloatingWindow } from '@/hooks/useFloatingWindow';
import { MONTAGE_TEMPLATES } from '@/hooks/useMontageTemplates';
import { usePointerDrag } from '@/hooks/usePointerDrag';
import { useDoubleClickToDefault } from '@/hooks/useSingleAndDoubleClick';
import { getCompanionDefaults, getSessionDefaults } from '@/utils/indexBidsFiles';
import { findSceneSession, getSceneDefaults } from '@/utils/videpeScene';

// The selection screen for a drop that offers a choice, usually a BIDS dataset (see needsSelection).
// Left: a saved scene, or which subject and session (one patient at a time). Right: the files (a
// recording or none, its companions, the images), the EEG files pre-selected by getSessionDefaults
// and getCompanionDefaults (derivatives first), or all by getSceneDefaults for a scene, and
// changeable.
// A drop that isn't a BIDS dataset has one group, "All files", instead of subjects.
// Load hands the picked { file, path } items back, to go through the usual routing.

// The window opens in the middle of the screen, with at least this margin around it (all in px)
const DEFAULT_SIZE = { width: 800, height: 704 };
const MIN_SIZE = { width: 500, height: 350 };
const SCREEN_MARGIN = 16;
function getWindowLayout() {
  const width = Math.min(DEFAULT_SIZE.width, window.innerWidth - 2 * SCREEN_MARGIN);
  const height = Math.min(DEFAULT_SIZE.height, window.innerHeight - 2 * SCREEN_MARGIN);
  return {
    defaultPosition: {
      x: Math.round((window.innerWidth - width) / 2),
      y: Math.round((window.innerHeight - height) / 2),
    },
    defaultSize: { width, height },
    minSize: MIN_SIZE,
  };
}

// The companions of a recording, in the order they're shown
const COMPANIONS = [
  { key: 'electrodes', label: 'Electrodes' },
  { key: 'inverseSolution', label: 'Inverse solution' },
  { key: 'montage', label: 'Montage' },
];

const MB = 1024 * 1024;
const GB = 1024 * MB;

// e.g. 512 KB, 40 MB, 2.1 GB: rough on purpose, to compare sizes at a glance
function formatFileSize(bytes) {
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < GB) return `${Math.round(bytes / MB)} MB`;
  return `${(bytes / GB).toFixed(1)} GB`;
}

const totalSize = (items) => items.reduce((sum, item) => sum + item.file.size, 0);

// The recording's format by extension (BrainVision has two: .vhdr header + .eeg data)
function getFormatLabel(recording) {
  const name = recording.items[0].file.name.toLowerCase();
  const extension = name.slice(name.lastIndexOf('.') + 1);
  return extension === 'vhdr' || extension === 'eeg' ? 'BrainVision' : extension.toUpperCase();
}

// 'sub-01', or 'All files' in a folder that isn't BIDS
const subjectLabel = (subject) => (subject === null ? 'All files' : `sub-${subject}`);

// 'sub-01 · ses-1', or 'sub-01' without a session
const subjectSessionLabel = ({ subject, session }) =>
  session ? `${subjectLabel(subject)} · ses-${session}` : subjectLabel(subject);

// A companion's name in its dropdown: its file name, or a montage template's name
const TEMPLATE_NAMES = {
  average: 'CAR (Common Average Reference)',
  ...Object.fromEntries(MONTAGE_TEMPLATES.map(({ id, name }) => [id, name])),
};
const companionName = ({ item, template }) =>
  item?.file.name ?? TEMPLATE_NAMES[template] ?? template;

// 'derivatives/freesurfer · anat', or the source alone for files without a datatype folder
const sourceLabel = ({ source, modality }) => (modality ? `${source} · ${modality}` : source);

// What a scene is called in the list: the name in the file, else its file name without the
// subject and session, which the headings above it already show:
// 'sub-01_ses-1_task-rest_desc-onset' → 'task-rest_desc-onset'
function sceneShortLabel(scene) {
  if (scene.content?.name) return scene.content.name;
  const rest = scene.label
    .split('_')
    .filter((part) => !/^(sub|ses)-/.test(part))
    .join('_');
  return rest || scene.label;
}

// A folder in the recordings or the imaging list. With the list's name in it, as one folder can hold
// both recordings and images
const folderKey = (list, heading) => `${list}/${heading}`;

// Only the folders of pre-selected files start open, so long folders (e.g. many spike runs) stay
// out of the way
const getOpenFolders = (recording, imaging) =>
  new Set([
    ...(recording ? [folderKey('recording', sourceLabel(recording))] : []),
    ...imaging.filter((i) => i.checked).map((i) => folderKey('imaging', sourceLabel(i.image))),
  ]);

// The right pane's defaults for a session: its recordings (the first selected), that
// recording's companions, and its images
function getSessionSelection(index, session) {
  const { recording, imaging } = getSessionDefaults(index, session);
  return {
    session,
    scene: null,
    recordings: recording.candidates,
    recording: recording.selected,
    companions: getCompanionDefaults(index, recording.selected, session),
    imaging,
    missing: [], // paths of the scene's files that weren't dropped
    ambiguous: [], // { path, count }: paths in the scene that several files fit
    openFolders: getOpenFolders(recording.selected, imaging),
  };
}

// The same for a scene: the scene's files selected. A scene that can't be read selects nothing
function getSceneSelection(index, scene, session) {
  if (!scene.content) {
    return {
      session,
      scene,
      recordings: [],
      recording: null,
      companions: getCompanionDefaults(index, null),
      imaging: [],
      missing: [],
      ambiguous: [],
      openFolders: getOpenFolders(null, []),
    };
  }
  const { recording, companions, imaging, missing, ambiguous } = getSceneDefaults(
    index,
    scene.content,
    session,
    scene.id
  );
  return {
    session,
    scene,
    recordings: recording.candidates,
    recording: recording.selected,
    companions,
    imaging,
    missing,
    ambiguous,
    openFolders: getOpenFolders(recording.selected, imaging),
  };
}

// The sticky header row at the top of a scrollable list, as in the montage editor's lists
const HEADER_ROW_CLASS =
  'sticky top-0 z-10 px-3 py-1 text-xs font-medium text-heading border-b-2 border-border bg-background';

// A group heading in the scenes list ('sub-01 · ses-1'): small muted text, so it reads as a
// label above the scenes rather than something to pick
const SCENE_HEADING_CLASS = 'px-1 truncate text-xs text-foreground/60';

// A section header inside a list (RECORDING, IMAGING): an icon and small bold capitals over a
// thin divider, so the sections stand apart from the folder headings inside them
function SectionHeader({ icon: Icon, children }) {
  return (
    // A div: index.css's `p { margin: 0 }` would override the mb-1
    <div className="flex items-center gap-1.5 mb-1 pb-0.5 border-b border-border text-xs font-semibold text-heading">
      <Icon size={14} className="shrink-0" />
      {children}
    </div>
  );
}

// A clickable row (subject, session, recording, image): the light primary tint of the outline
// buttons on hover, and a stronger tint while selected, so the selection is easy to find.
// Higher on touchscreens, to tap the right one
const rowClass = (isSelected) =>
  `flex items-center gap-2 px-1 pointer-coarse:py-1.5 rounded cursor-pointer [&>input]:shrink-0 ${
    isSelected ? 'bg-primary/15' : 'hover:bg-primary/10'
  }`;

// A file's name in its row: cut off with … (its path is the tooltip), or wrapped in a narrow pane
const FILE_NAME_CLASS = 'flex-1 min-w-0 truncate @max-md:whitespace-normal @max-md:wrap-anywhere';

// A folder heading: the part that tells folders apart (pipeline name, or 'raw') in front, the
// rest muted after it, e.g. "spike_trials  derivatives · eeg"
function FolderLabel({ source, modality }) {
  const isPipeline = source.startsWith('derivatives/');
  const name = isPipeline ? source.slice('derivatives/'.length) : source; // 'raw', 'derivatives'
  const rest = [isPipeline && 'derivatives', modality].filter(Boolean).join(' · ');
  return (
    <>
      <span className="min-w-0 font-medium wrap-anywhere">{name}</span>
      {rest && <span className="text-foreground/50">{rest}</span>}
    </>
  );
}

// A folder's checkbox, between its arrow and icon as in Windows. Placed over the button, as a button
// can't hold a checkbox. left: the button's padding, the arrow (12px) and the gap after it
const FOLDER_CHECKBOX_CLASS =
  'absolute left-[calc(0.5rem+12px)] top-1/2 -translate-y-1/2 size-[13px] cursor-pointer';

// A folder's heading with its number of files; a click opens or closes it. It lights up when it holds
// a selected file, so it's still clear where the selection is when the folder is closed.
// hasCheckbox: leaves room for a checkbox after the arrow (see FOLDER_CHECKBOX_CLASS)
function FolderButton({ heading, folder, count, isOpen, hasSelection, hasCheckbox, onToggle }) {
  const FolderIcon = isOpen ? FolderOpen : Folder;
  return (
    <button
      type="button"
      aria-expanded={isOpen}
      aria-label={`${heading} (${count})`}
      title={heading}
      className={`flex items-center gap-1 px-1 pointer-coarse:py-1.5 text-xs text-left cursor-pointer hover:text-heading ${
        hasSelection ? 'text-primary' : 'text-foreground/80'
      }`}
      onClick={onToggle}
    >
      <ChevronRight
        size={12}
        className={`shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`}
      />
      {hasCheckbox && <span className="w-[13px] shrink-0" />}
      <FolderIcon size={14} className="shrink-0" />
      <FolderLabel source={folder.source} modality={folder.modality} />
      <span className="text-foreground/50">({count})</span>
    </button>
  );
}

// Groups items under a heading, keeping their order (they come sorted already)
function groupBy(items, getHeading) {
  const groups = new Map();
  for (const item of items) {
    const heading = getHeading(item);
    if (!groups.has(heading)) groups.set(heading, []);
    groups.get(heading).push(item);
  }
  return [...groups.entries()];
}

/**
 * @param {Object} props
 * @param {ReturnType<import('@/utils/indexBidsFiles').indexBidsFiles>} props.index - the drop,
 *   in short (indexBidsFiles has the full description):
 *   - `root`: the dataset folder, e.g. 'BIDS_SEEG_and_EEG'; shown in the title bar.
 *   - `sessions`: [{ id, subject, session }], sorted by number, session null for a subject
 *     without sessions; the left pane.
 *   - `recordings`: [{ id, subject, session, modality, source, label, items }], with all parts
 *     in `items` (e.g. .vhdr + .eeg); only used through getSessionDefaults.
 *   - `images`: [{ id, subject, session, modality, source, label, items }], one per image
 *     file or per folder of DICOM files; only used through getSessionDefaults.
 *   - `scenes`: [{ id, label, subject, session, item, content }], the *.videpe.json files, read by
 *     readScenes (`content` is null for a broken one); the left pane, above the subjects.
 *   - `files`: [{ path, item, subject, session, modality, source, entities, kind }], kind e.g.
 *     recording, electrodes, imaging; only used through getSessionDefaults and
 *     getCompanionDefaults.
 * @param {Object | null} [props.initialSelection] - what to start with: the selection that onLoad got
 *   for this same index. Default: the first scene, else the first session.
 * @param {(items: { file: File, path: string }[], scene: Object | null,
 *   montageTemplate: string | null, selection: Object) => void} props.onLoad - the picked items, the selected scene's
 *   content (see parseScene) for its view and imaging settings, and the id of its montage
 *   template, while that's selected. And the whole selection, for initialSelection later.
 * @param {() => void} props.onCancel - closes without loading anything.
 */
export function BidsSelectionDialog({ index, initialSelection = null, onLoad, onCancel }) {
  const titleId = useId();
  const [windowLayout] = useState(getWindowLayout);
  const { isMaximized, toggleMaximize, windowProps, handleDragStart, handleResizeStart } =
    useFloatingWindow(windowLayout);
  // One state object, so a new session replaces the recording, companions and images at once
  // Starts with the first scene, if there is one: that's likely why the folder was dropped
  const [selection, setSelection] = useState(() => {
    if (initialSelection) return initialSelection;
    const [firstScene] = index.scenes;
    const [firstSession] = index.sessions;
    return firstScene
      ? getSceneSelection(index, firstScene, findSceneSession(index, firstScene) ?? firstSession)
      : getSessionSelection(index, firstSession);
  });
  const { session, scene, recordings, recording, companions, imaging, openFolders } = selection;
  const { missing, ambiguous } = selection; // what to warn about in a scene
  const isBrokenScene = scene !== null && !scene.content;
  // The scene's name after the subject and session, or on its own without a subject
  const filesHeading = [
    (!scene || session.subject !== null) && subjectSessionLabel(session),
    scene && sceneShortLabel(scene),
  ]
    .filter(Boolean)
    .join(' · ');
  const subjectsTitle = index.isBids ? 'Subjects' : 'Files';

  // Escape cancels, like the red X
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  // Dragging the divider resizes the left pane (its height when the panes are stacked); the other
  // one takes the rest. Writes to the DOM directly, so a long file list isn't re-rendered on every
  // move
  const leftPaneRef = useRef(null);
  // The selected scene or session can be far down the list when the screen is opened again
  useEffect(() => {
    leftPaneRef.current.querySelector('input:checked')?.scrollIntoView?.({ block: 'center' });
  }, []);
  const startPaneDrag = useCallback(({ clientX: startX, clientY: startY }) => {
    const { width, height } = leftPaneRef.current.getBoundingClientRect();
    // The same breakpoint as the sm: and max-sm: classes below
    const isStacked = window.matchMedia(`(max-width: ${COLUMN_BREAKPOINT - 1}px)`).matches;
    return {
      onMove: ({ clientX, clientY }) => {
        if (isStacked) leftPaneRef.current.style.height = `${height + clientY - startY}px`;
        else leftPaneRef.current.style.width = `${width + clientX - startX}px`;
      },
    };
  }, []);
  const { handleDragStart: handlePaneDragStart, isDragging: isPaneResizing } =
    usePointerDrag(startPaneDrag);
  // A double click or double tap removes the dragged size, so the default from the classes applies
  const handlePaneReset = useDoubleClickToDefault((size) => {
    leftPaneRef.current.style.width = size;
    leftPaneRef.current.style.height = size;
  }, '');

  // Another session (or subject) resets the whole bottom half to that session's defaults
  const chooseSession = (next) => setSelection(getSessionSelection(index, next));

  // A scene takes the place of the subject and session (one radio choice across both lists).
  // Without a session of its own or of its files, the session that was shown stays.
  const chooseScene = (next) =>
    setSelection((current) =>
      getSceneSelection(index, next, findSceneSession(index, next) ?? current.session)
    );

  // Another recording (or none) resets the companions to that recording's; images stay as set
  const chooseRecording = (next) =>
    setSelection((current) => ({
      ...current,
      recording: next,
      companions: getCompanionDefaults(index, next),
    }));

  const chooseCompanion = (key, path) =>
    setSelection((current) => ({
      ...current,
      companions: {
        ...current.companions,
        [key]: {
          ...current.companions[key],
          selected: current.companions[key].candidates.find((f) => f.path === path) ?? null,
        },
      },
    }));

  // Opens or closes one folder (a folderKey)
  const toggleFolder = (key) =>
    setSelection((current) => {
      const open = new Set(current.openFolders);
      if (open.has(key)) open.delete(key);
      else open.add(key);
      return { ...current, openFolders: open };
    });

  // Selects or deselects all images of one folder (e.g. 'raw · anat')
  const checkImagingFolder = (heading, checked) =>
    setSelection((current) => ({
      ...current,
      imaging: current.imaging.map((entry) =>
        sourceLabel(entry.image) === heading ? { ...entry, checked } : entry
      ),
    }));

  const toggleImage = (image) =>
    setSelection((current) => ({
      ...current,
      imaging: current.imaging.map((entry) =>
        entry.image === image ? { ...entry, checked: !entry.checked } : entry
      ),
    }));

  // A scene's radio row, without indent so the name gets the pane's full width. The file name is
  // part of the accessible name (two scenes can share a name), and its path is the tooltip
  const renderSceneRow = (s) => (
    <label key={s.id} className={rowClass(scene === s)} title={s.id}>
      <input
        type="radio"
        name={`${titleId}-scene`}
        aria-label={s.content?.name ? `${s.content.name} (${s.label})` : s.label}
        checked={scene === s}
        onChange={() => chooseScene(s)}
      />
      <span className="min-w-0 truncate">{sceneShortLabel(s)}</span>
    </label>
  );

  // All files of the checked images (a DICOM series has many)
  const checkedImageItems = imaging.filter((i) => i.checked).flatMap((i) => i.image.items);
  const pickedItems = [
    ...(recording?.items ?? []),
    ...COMPANIONS.map(({ key }) => companions[key].selected?.item).filter(Boolean),
    ...checkedImageItems,
  ];

  // What Load will load, next to the Load button: the EEG files (recording + companions) and
  // images, and their total size, so it's clear what's asked of VIDEPE. Empty groups are left out
  const fileCount = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const eegCount = pickedItems.length - checkedImageItems.length;
  const loadSummary =
    pickedItems.length === 0
      ? 'Nothing selected'
      : [
          eegCount > 0 && `EEG: ${fileCount(eegCount)}`,
          checkedImageItems.length > 0 && `Imaging: ${fileCount(checkedImageItems.length)}`,
          formatFileSize(totalSize(pickedItems)),
        ]
          .filter(Boolean)
          .join(' · ');

  return (
    <div className="fixed inset-0 z-[70] bg-background/70">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...windowProps}
        className={`${windowProps.className} overflow-hidden`}
      >
        {/* Title bar, like the editor windows (drag to move); the dataset folder on the right */}
        <div
          className="flex items-center gap-2 px-2 py-1 border-b border-border bg-surface shrink-0 select-none cursor-grab touch-none"
          onMouseDown={handleDragStart}
          onTouchStart={handleDragStart}
        >
          <span id={titleId} className="shrink-0 text-sm font-medium text-heading">
            Choose what to load
          </span>
          <span className="ml-auto text-xs text-foreground truncate">{index.root}</span>
          <TrafficLightButtons
            onMaximize={toggleMaximize}
            isMaximized={isMaximized}
            onClose={onCancel}
          />
        </div>

        {/* Hidden while maximized, as the window fills the screen then */}
        {!isMaximized && (
          <WindowResizeHandles testIdPrefix="bids-selection" onResizeStart={handleResizeStart} />
        )}

        {/* Body, like the montage and filter editors: the window is surface grey, and each
            scrollable list is a background-coloured block inset by grey padding (the padding is
            its border), with a sticky header row at its top. Side by side, so the selected
            subject sits right next to its files, and a long subject list gets the full height.
            On a narrow screen (below sm) the panes are stacked, like the montage editor's.
            pointer-coarse:px-3: as wide as the side handles on touchscreens, so those don't cover
            the lists */}
        <div className="flex-1 min-h-0 flex max-sm:flex-col p-2 pointer-coarse:px-3">
          {/* Left: the scenes (if any) above the subjects, one radio choice across both. However far
              the divider is dragged, each pane keeps about a quarter of the space. Stacked, the two
              lists scroll as one, as they'd be too low to scroll each on their own.
              The ! sizes ignore a size dragged in the other layout (e.g. before turning a phone) */}
          <div
            ref={leftPaneRef}
            className="shrink-0 flex flex-col gap-2 sm:w-60 sm:min-w-[25%] sm:max-w-[75%] sm:h-auto! sm:min-h-0 max-sm:w-auto! max-sm:h-[40%] max-sm:min-h-[25%] max-sm:max-h-[75%] max-sm:overflow-auto"
          >
            {/* Scenes, on top so they're found without searching: those for the whole dataset
              first, then one group per subject and session under a 'sub-01 · ses-1' heading.
              No indents, so the scene names get the full width */}
            {index.scenes.length > 0 && (
              <div
                role="radiogroup"
                aria-label="Scenes"
                className="shrink-0 sm:max-h-[40%] sm:overflow-auto bg-background text-sm"
              >
                <p className={`${HEADER_ROW_CLASS} flex items-end gap-1.5`}>
                  <Bookmark size={14} className="shrink-0" />
                  Scenes
                </p>
                <div className="px-3 py-1">
                  {index.scenes.filter((s) => s.subject === null).map((s) => renderSceneRow(s))}
                  {groupBy(
                    index.scenes.filter((s) => s.subject !== null),
                    subjectSessionLabel
                  ).map(([heading, group]) => (
                    <div key={heading} className="mt-1">
                      <div className={SCENE_HEADING_CLASS} title={heading}>
                        {heading}
                      </div>
                      {group.map((s) => renderSceneRow(s))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Subjects: a radio per subject, and for a subject with sessions a radio per session
            below it: only the selected subject has a checked session, its first when the
            subject is clicked. None is checked while a scene is selected */}
            <div
              role="radiogroup"
              aria-label={subjectsTitle}
              className="sm:flex-1 sm:min-h-0 sm:overflow-auto max-sm:grow max-sm:shrink-0 bg-background text-sm"
            >
              <p className={`${HEADER_ROW_CLASS} flex items-end gap-1.5`}>
                {index.isBids ? (
                  <User size={14} className="shrink-0" />
                ) : (
                  <Folder size={14} className="shrink-0" />
                )}
                {subjectsTitle}
              </p>
              <div className="px-3 py-1">
                {groupBy(index.sessions, (s) => s.subject).map(([subject, subjectSessions]) => {
                  const hasSessions = subjectSessions[0].session !== null;
                  const isSubjectSelected = !scene && session.subject === subject;
                  return (
                    <div key={subject} className="mt-1">
                      <label className={rowClass(isSubjectSelected && !hasSessions)}>
                        <input
                          type="radio"
                          name={`${titleId}-subject`}
                          aria-label={subjectLabel(subject)}
                          checked={isSubjectSelected}
                          onChange={() => chooseSession(subjectSessions[0])}
                        />
                        {/* Truncated in the narrow pane, with the full name as a tooltip */}
                        <span className="min-w-0 truncate" title={subjectLabel(subject)}>
                          {subjectLabel(subject)}
                        </span>
                      </label>
                      {/* Its own radio group, indented to line up with the subject name */}
                      {hasSessions &&
                        subjectSessions.map((s) => (
                          <label key={s.id} className={`ml-6 ${rowClass(!scene && session === s)}`}>
                            <input
                              type="radio"
                              name={`${titleId}-session-${subject}`}
                              aria-label={subjectSessionLabel(s)}
                              checked={!scene && session === s}
                              onChange={() => chooseSession(s)}
                            />
                            <span className="min-w-0 truncate" title={`ses-${s.session}`}>
                              ses-{s.session}
                            </span>
                          </label>
                        ))}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Divider, same look as SplitPane's: a vertical bar, or a horizontal one when stacked */}
          <div
            className={`sm:w-1.5 sm:pointer-coarse:w-4 sm:mx-1 sm:cursor-col-resize max-sm:h-1.5 max-sm:pointer-coarse:h-4 max-sm:my-1 max-sm:cursor-row-resize shrink-0 rounded-sm transition-colors select-none touch-none ${isPaneResizing ? 'bg-primary' : 'bg-border hover:bg-secondary'}`}
            title="Drag to resize the panes, double-click to reset"
            onMouseDown={handlePaneDragStart}
            onTouchStart={handlePaneDragStart}
            onClick={handlePaneReset}
          />

          {/* Right: that session's files, headed by the subject and session. A container, so its
              rows adapt to the pane's own width, also after dragging the divider: when it's narrow
              (@max-md, below 28rem) names wrap instead of being cut off, with smaller indents */}
          <div className="@container flex-1 min-w-0 min-h-0 overflow-auto bg-background text-sm">
            <p data-testid="bids-files-heading" className={HEADER_ROW_CLASS}>
              {filesHeading}
            </p>
            {isBrokenScene && (
              <div role="alert" className="px-3 py-2 text-xs text-error break-words">
                {scene.error}
                <div className="mt-1 break-all text-foreground/60">{scene.id}</div>
              </div>
            )}
            {!isBrokenScene && (
              <div className="px-3 py-2">
                {/* The scene's files that weren't dropped, before anything loads; the rest can
                  still be loaded */}
                {missing.length > 0 && (
                  <div data-testid="bids-scene-missing" className="text-xs text-error">
                    Missing files:
                    <ul className="ml-4 list-disc">
                      {missing.map((path) => (
                        <li key={path} className="break-all">
                          {path}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {/* The scene's paths that fit several files, e.g. only a file name: the first one is
                  selected, which can be the wrong one */}
                {ambiguous.length > 0 && (
                  <div data-testid="bids-scene-ambiguous" className="text-xs text-alert">
                    Several files fit, verify if the correct one is selected:
                    <ul className="ml-4 list-disc">
                      {ambiguous.map(({ path, count }) => (
                        <li key={path} className="break-all">
                          {path} ({count} files)
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Recording: one at most, grouped by source and datatype folder, or None */}
                <div data-testid="bids-recording" className="mt-2">
                  <SectionHeader icon={Activity}>Recording</SectionHeader>
                  {recordings.length === 0 ? (
                    <span className="pl-3 text-xs">— none found</span>
                  ) : (
                    <div
                      role="radiogroup"
                      aria-label="Recording"
                      // Stacked, only the pane itself scrolls: a list that scrolls inside it would
                      // fill most of a phone's screen
                      className="sm:max-h-56 sm:overflow-auto"
                    >
                      {/* None first, so it's easy to find above a long list of recordings */}
                      <label className={rowClass(recording === null)}>
                        <input
                          type="radio"
                          name={`${titleId}-recording`}
                          checked={recording === null}
                          onChange={() => chooseRecording(null)}
                        />
                        <span>None</span>
                      </label>
                      {/* One collapsible folder per source and datatype folder, with its count */}
                      {groupBy(recordings, sourceLabel).map(([heading, group]) => {
                        const key = folderKey('recording', heading);
                        const isOpen = openFolders.has(key);
                        return (
                          <div key={heading} className="mt-1">
                            <div className={isOpen ? 'mb-1' : ''}>
                              <FolderButton
                                heading={heading}
                                folder={group[0]}
                                count={group.length}
                                isOpen={isOpen}
                                hasSelection={group.includes(recording)}
                                onToggle={() => toggleFolder(key)}
                              />
                            </div>
                            {/* Indented past the chevron and folder icon; the format and size are
                              muted, so the recording names stand out */}
                            {isOpen &&
                              group.map((r) => (
                                <label
                                  key={r.id}
                                  className={`ml-8 @max-md:ml-4 ${rowClass(recording === r)}`}
                                  title={r.id}
                                >
                                  <input
                                    type="radio"
                                    name={`${titleId}-recording`}
                                    checked={recording === r}
                                    onChange={() => chooseRecording(r)}
                                  />
                                  <span className={FILE_NAME_CLASS}>{r.label}</span>{' '}
                                  <span className="w-20 shrink-0 text-xs text-foreground/50">
                                    {getFormatLabel(r)}
                                  </span>{' '}
                                  <span className="w-12 shrink-0 text-xs text-right text-foreground/50">
                                    {formatFileSize(totalSize(r.items))}
                                  </span>
                                </label>
                              ))}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Companions of the chosen recording, indented under the recording list with a
                line on the left to show they belong to it. A dropdown with "None" (even for one
                candidate, so it can be left out), its options grouped by source, or "none found".
                Without a recording only when there are any: the drop has no recordings then */}
                  {(recording ||
                    COMPANIONS.some(({ key }) => companions[key].candidates.length > 0)) && (
                    <div className="flex flex-col gap-1 mt-2 ml-3 pl-3 border-l border-border">
                      {COMPANIONS.map(({ key, label }) => {
                        const { candidates, selected } = companions[key];
                        return (
                          <div
                            key={key}
                            data-testid={`bids-companion-${key}`}
                            className="flex items-center gap-2"
                          >
                            <span className="w-32 @max-md:w-24 shrink-0 text-xs text-heading">
                              {label}
                            </span>
                            {candidates.length === 0 && (
                              <span className="text-xs">— none found</span>
                            )}
                            {candidates.length > 0 && (
                              <select
                                aria-label={label}
                                className="flex-1 min-w-0 text-xs bg-surface border border-border rounded px-1"
                                value={selected?.path ?? ''}
                                title={selected?.path}
                                onChange={(e) => chooseCompanion(key, e.target.value)}
                              >
                                {groupBy(candidates, (f) => f.source).map(([source, files]) => (
                                  <optgroup key={source} label={source}>
                                    {files.map((f) => (
                                      <option key={f.path} value={f.path}>
                                        {companionName(f)}
                                      </option>
                                    ))}
                                  </optgroup>
                                ))}
                                <option value="">None</option>
                              </select>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Imaging: checkboxes in the same collapsible folders */}
                {imaging.length > 0 && (
                  <div data-testid="bids-imaging" className="mt-3">
                    <SectionHeader icon={Brain}>Imaging</SectionHeader>
                    {groupBy(imaging, ({ image }) => sourceLabel(image)).map(([heading, group]) => {
                      const key = folderKey('imaging', heading);
                      const isOpen = openFolders.has(key);
                      const hasSelection = group.some((i) => i.checked);
                      const isAllSelected = group.every((i) => i.checked);
                      return (
                        <div key={heading} className="mt-1">
                          <div className={`relative ${isOpen ? 'mb-1' : ''}`}>
                            <FolderButton
                              heading={heading}
                              folder={group[0].image}
                              count={group.length}
                              isOpen={isOpen}
                              hasSelection={hasSelection}
                              hasCheckbox
                              onToggle={() => toggleFolder(key)}
                            />
                            {/* Selects all images of the folder, or none when all are selected */}
                            <input
                              type="checkbox"
                              aria-label={`Select all images in ${heading}`}
                              title={isAllSelected ? 'Deselect all' : 'Select all'}
                              className={FOLDER_CHECKBOX_CLASS}
                              checked={isAllSelected}
                              // A dash when only some are selected, which HTML has no attribute for
                              ref={(box) => {
                                if (box) box.indeterminate = hasSelection && !isAllSelected;
                              }}
                              onChange={(e) => checkImagingFolder(heading, e.target.checked)}
                            />
                          </div>
                          {/* One row per image; a DICOM series is one row for all its files */}
                          {isOpen &&
                            group.map(({ image, checked }) => (
                              <label
                                key={image.id}
                                className={`ml-8 @max-md:ml-6 ${rowClass(checked)}`}
                                title={image.id}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleImage(image)}
                                />
                                <span className={FILE_NAME_CLASS}>{image.label}</span>{' '}
                                <span className="w-12 shrink-0 text-xs text-right text-foreground/50">
                                  {formatFileSize(totalSize(image.items))}
                                </span>
                              </label>
                            ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer: a summary of what Load will load, Cancel and Load */}
        <div className="shrink-0 flex items-center justify-end gap-2 px-3 py-2 border-t border-border bg-surface">
          <span data-testid="bids-load-summary" className="min-w-0 mr-auto text-xs">
            {loadSummary}
          </span>
          <button type="button" className="button button-outline" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="button"
            disabled={pickedItems.length === 0}
            onClick={() =>
              onLoad(
                pickedItems,
                scene?.content ?? null,
                companions.montage.selected?.template ?? null,
                selection
              )
            }
          >
            Load
          </button>
        </div>
      </div>
    </div>
  );
}
