import { useId, useRef, useState, useSyncExternalStore } from 'react';
import { Upload, FileCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import { getDroppedEntries, expandDroppedFiles } from '@/loaders/expandDroppedFiles';
import { cn } from '@/utils/utils';

// How long a drop is read before the spinner shows, in ms, so a small drop doesn't make it flash
const SPINNER_DELAY = 200;
// How often the progress is updated on screen, in ms
const PROGRESS_INTERVAL = 100;

// --- State shared by all drop zones ---
// The variables below are outside the component, so all zones share them, like a noticeboard.
// Example with zones A, B, C and D, and a large folder dropped on A:
// 1. Zone A sets isReadingDrop: all zones now ignore drops and clicks.
// 2. Zone A shows its spinner and puts its id on the board: spinnerZoneId = A.
// 3. Zone A calls all listeners, so every zone looks at the board again. B, C and D see an id that
//    isn't theirs and dim; A sees its own id and doesn't.
// 4. Zone A is done and clears both: all zones are back to normal.

// true while any zone reads a drop
let isReadingDrop = false;

// The id of the zone that shows the spinner, or null
let spinnerZoneId = null;
// One per zone: React doesn't notice when a variable changes, so calling these makes it look again
const spinnerListeners = new Set();
const getSpinnerZoneId = () => spinnerZoneId;
const setSpinnerZoneId = (id) => {
  spinnerZoneId = id;
  spinnerListeners.forEach((listener) => listener());
};
const subscribeToSpinner = (listener) => {
  spinnerListeners.add(listener);
  return () => spinnerListeners.delete(listener); // called by React when the zone is removed
};

// What the zone says while a drop is read (see expandDroppedFiles' onProgress)
function getProgressText({ step, count, total, name }) {
  if (step === 'unpacking') return `Unpacking ${name}`;
  // A fixed locale, like the rest of the (English) interface: 8,024
  if (step === 'finding') return `Looking for files: ${count.toLocaleString('en')} found`;
  return `Reading files: ${count.toLocaleString('en')} of ${total.toLocaleString('en')}`;
}

export const FileDropZone = ({
  onFiles,
  accepted_formats,
  inputKind,
  label,
  description, // a string, or { label, value }[] rows shown as two aligned columns
  pendingFiles,
  hint,
  className,
  compact = false,
  children, // extra content rendered alongside the label — currently only used in compact mode (e.g. status LEDs)
}) => {
  const resolvedInputKind = inputKind ?? (accepted_formats ? 'dataset' : 'image');
  const inputIdPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const inputRef = useRef(null); // hidden file input: opened by clicking the zone (picks files)
  const folderInputRef = useRef(null); // hidden folder input: opened by the "choose a folder" button

  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [isReading, setIsReading] = useState(false); // this zone is reading a drop
  const [progress, setProgress] = useState(null); // of that drop, or null until the spinner shows

  // Dimmed while another zone shows the spinner (see the shared state at the top)
  const [zoneId] = useState(() => Symbol('drop zone')); // unique for each zone, made once
  const currentSpinnerZoneId = useSyncExternalStore(subscribeToSpinner, getSpinnerZoneId);
  const isDimmed = currentSpinnerZoneId !== null && currentSpinnerZoneId !== zoneId;

  const handleDragOver = (e) => {
    e.preventDefault();
    if (isReadingDrop) {
      e.dataTransfer.dropEffect = 'none'; // the "can't drop here" cursor
      return;
    }
    setIsDraggingOver(true);
  };

  const handleDragLeave = (e) => {
    // Also fires when moving onto the text or icon inside the zone, which isn't leaving it
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setIsDraggingOver(false);
  };

  // Expands dropped/picked files, folders and zips, then hands them to onFiles in one call
  const handleSources = async (sources) => {
    if (isReadingDrop) return;
    isReadingDrop = true; // blocks all zones
    setIsReading(true); // this zone's own look
    // Progress comes in per file, thousands for a dataset: only the latest is shown now and then
    let latest = { step: 'finding', count: 0 };
    const startTime = performance.now();
    const timer = setInterval(() => {
      if (performance.now() - startTime < SPINNER_DELAY) return;
      setProgress(latest);
      setSpinnerZoneId(zoneId); // dims the other zones
    }, PROGRESS_INTERVAL);
    const onProgress = (newProgress) => {
      latest = newProgress;
    };
    const { items, errors } = await expandDroppedFiles(sources, { onProgress }).finally(() => {
      clearInterval(timer);
      setIsReading(false);
      setProgress(null);
      setSpinnerZoneId(null);
      isReadingDrop = false;
    });
    // one toast.error per error, naming it (test: the message contains e.g. 'broken.zip')
    errors.forEach((err) => {
      toast.error(`Couldn't open ${err.name}:\n${err.message}`);
    });
    // pass { file, path } items: the path in the drop tells the intake where each file came from
    // (e.g. which BIDS subject and folder)
    if (items.length > 0) onFiles(items);
  };

  const handleDrop = (e) => {
    // Prevent default browser behavior (e.g., opening the file in a new tab)
    e.preventDefault();
    // Reset drag state. (Even if no files are dropped, we want to reset the visual state of the drop zone.)
    setIsDraggingOver(false);
    // Grab the dropped files/folders now, before the browser clears dataTransfer when this handler
    // returns; handleSources reads and unzips them afterwards (async, so no await needed here)
    handleSources(getDroppedEntries(e.dataTransfer));
  };

  const handleInputChange = (e) => {
    // Picked files (or a picked folder's files) go through handleSources too, so picked zips are
    // unpacked as well. Array.from copies the FileList, which is array-like, into a real array.
    handleSources(Array.from(e.target.files));
    // Clear the input after reading it: change only fires when the selection changes, so picking
    // the same file again (e.g. electrodes.tsv after fixing it) would otherwise do nothing
    e.target.value = '';
  };

  const hasPending = pendingFiles && pendingFiles.length > 0;

  return (
    <div
      data-drop-target=""
      className={cn(
        'border-2 transition-[color,background-color,border-color,opacity]',
        isDimmed ? 'cursor-not-allowed' : isReading ? 'cursor-progress' : 'cursor-pointer group', // group for linking hover styles to children (=<Upload> icon)
        compact
          ? 'rounded-sm flex flex-row items-center gap-2 px-3 py-1.5 mx-1 overflow-hidden' // overflow-hidden clips the icon/label at the border so nothing bleeds past it when the panel is narrow
          : 'rounded-xl flex-1 flex flex-col items-center text-center justify-center gap-3 p-2',
        isDraggingOver
          ? 'border-solid border-primary bg-primary/10'
          : isReading
            ? 'border-solid border-primary bg-background' // solid: no place to drop now
            : hasPending
              ? 'border-dashed border-alert bg-background'
              : cn(
                  'border-dashed border-border bg-background',
                  !isDimmed && 'hover:border-primary/70'
                ),
        // The compact zone dims its border and label only, so its children (status LEDs) stay readable
        isDimmed && (compact ? 'border-border/40' : 'opacity-40'),
        className
      )}
      onClick={() => !isReadingDrop && inputRef.current?.click()} // Trigger file dialog on click in the <input> element below. (?.) is to safely do nothing if inputRef.current is null (e.g., before the component mounts).
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {compact ? (
        <>
          {/* children (e.g. status LEDs) stay pinned to the left at their natural size —
              wrapping the icon+label in their own centered flex-1 keeps them centered in
              the remaining space instead of being centered together with children. */}
          {children}
          <div
            className={cn(
              'flex-1 min-w-0 flex items-center justify-center gap-2 transition-opacity',
              isDimmed && 'opacity-40'
            )}
          >
            {progress ? (
              <div data-testid="drop-loading-spinner" className="shrink-0">
                <LoadingSpinner className="h-4 w-4 border-2" />
              </div>
            ) : (
              <Upload
                className={cn(
                  'h-4 w-4 shrink-0 group-hover:text-primary transition-colors',
                  isDraggingOver
                    ? 'text-primary'
                    : 'text-[color-mix(in_srgb,var(--c-border),var(--c-foreground)_40%)]'
                )}
              />
            )}
            {/* The label is the main instruction (e.g., "Drop additional files").
                min-w-0 + truncate let it shrink and ellipsize within the centered area instead of
                overflowing past the border / over the divider + LED labels when the panel is narrow.
                title exposes the full text on hover so nothing is lost when it's truncated. */}
            <p
              className="text-xs font-medium text-foreground min-w-0 truncate tabular-nums"
              title={progress ? undefined : label}
            >
              {progress ? getProgressText(progress) : label}
            </p>
          </div>
        </>
      ) : progress ? (
        <>
          <div data-testid="drop-loading-spinner">
            <LoadingSpinner />
          </div>
          {/* tabular-nums: the text doesn't shift while the number counts up */}
          <p className="text-sm font-medium text-foreground tabular-nums">
            {getProgressText(progress)}
          </p>
        </>
      ) : (
        <>
          <Upload
            className={cn(
              'h-10 w-10 group-hover:text-primary transition-colors',
              isDraggingOver
                ? 'text-primary'
                : 'text-[color-mix(in_srgb,var(--c-border),var(--c-foreground)_40%)]'
            )}
          />
          {/* The label is the main instruction (e.g., "Drop EEG files").
              whitespace-pre-wrap lets callers use '\n' and '\t' while still wrapping long lines. */}
          <p className="text-sm font-medium text-foreground whitespace-pre-wrap">{label}</p>
          {/* The description provides format details, either as text (e.g., "BrainVision: .vhdr + .eeg";
              whitespace-pre-wrap lets callers use '\n' and '\t' while still wrapping long lines) or as
              { label, value } rows, shown as two aligned columns: labels right-aligned, values left-aligned. */}
          {Array.isArray(description) ? (
            <dl className="grid grid-cols-[auto_auto] gap-x-3 text-xs text-foreground/50">
              {description.map(({ label: rowLabel, value }) => (
                <div key={rowLabel} className="contents">
                  <dt className="text-right">{rowLabel}</dt>
                  <dd className="text-left">{value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-xs text-foreground/50 whitespace-pre-wrap">{description}</p>
          )}
          {/* If there are pending files that are not yet complete, show them here with a checkmark. */}
          {hasPending && (
            <div className="flex flex-col items-left gap-1">
              {pendingFiles.map((f) => (
                <span
                  key={f.name}
                  className="flex items-center gap-1 text-xs font-semibold text-green-600 dark:text-green-400"
                >
                  <FileCheck className="h-4 w-4 shrink-0" />
                  {f.name}
                </span>
              ))}
            </div>
          )}
          {/* The hint is only shown when there are pending files that are not yet complete, providing specific feedback on what's missing. */}
          {hint && (
            <p className="text-xs text-alert font-bold text-center px-4 whitespace-pre-line">
              {hint}
            </p>
          )}
          <p className="text-xs text-foreground/50">
            Drag & Drop files, folders or zips / Click to Browse or{' '}
            {/* A browser picker can pick files or a folder, never both: clicking the zone picks
                files (zips included), this button opens the folder picker instead */}
            <button
              type="button"
              className={cn(
                'underline',
                isDimmed ? 'cursor-not-allowed' : 'hover:text-primary cursor-pointer'
              )}
              onClick={(e) => {
                e.stopPropagation(); // don't also trigger the zone's click (the file picker)
                if (!isReadingDrop) folderInputRef.current?.click();
              }}
            >
              choose a folder
            </button>
          </p>
        </>
      )}
      {/* Hidden file input, opened by clicking the zone */}
      <input
        id={`videpe-${resolvedInputKind}-files-${inputIdPrefix}`}
        ref={inputRef}
        type="file"
        multiple
        data-neurodesk-input={resolvedInputKind}
        accept={resolvedInputKind === 'image' ? undefined : accepted_formats}
        className="hidden"
        onChange={handleInputChange}
        onClick={(e) => e.stopPropagation()} // see the folder input below
      />
      {/* Hidden folder input, opened by the "choose a folder" button:
          - type="file" + webkitdirectory="": the browser's picker selects a folder instead of
            files, and gives all files inside it (subfolders too), each with webkitRelativePath set
          - multiple: a folder gives many files (MDN's webkitdirectory examples set it too)
          - no accept: a folder picker can't filter by file type
          - onChange: the same handler as the file input (handleSources sorts out the rest)
          - onClick: both inputs sit inside the zone, so the click that opens one bubbles up to the
            zone, whose onClick then opens the file input instead (the browser shows one picker) */}
      <input
        id={`videpe-${resolvedInputKind}-folder-${inputIdPrefix}`}
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        data-neurodesk-input={resolvedInputKind}
        className="hidden"
        onChange={handleInputChange}
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
};
