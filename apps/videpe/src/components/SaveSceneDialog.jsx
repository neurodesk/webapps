import { useEffect, useId, useState } from 'react';
import { TrafficLightButtons } from '@/components/TrafficLightButtons';
import { getMontageFileName, getSceneFileName } from '@/utils/buildVidepeScene';

// A file name stands out from the text around it. break-all: a long name without spaces would
// widen the window
const FILE_NAME_CLASS = 'font-mono font-semibold text-heading break-all';

/**
 * Asks for the name of the scene to save.
 *
 * @param {Object} props
 * @param {string} props.defaultName - the name it starts with, selected so typing replaces it.
 * @param {boolean} [props.hasMontageFile] - a montage file is saved along with the scene.
 * @param {(name: string) => void} props.onSave - with the typed name, never an unusable one.
 * @param {() => void} props.onCancel - Cancel, the red X or Escape.
 */
export function SaveSceneDialog({ defaultName, hasMontageFile = false, onSave, onCancel }) {
  const titleId = useId();
  const nameId = useId();
  const [name, setName] = useState(defaultName);
  const fileName = getSceneFileName(name); // null when the name can't be used

  // Escape cancels, like the red X
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-background/70">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex flex-col w-[28rem] max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-surface shadow-lg overflow-hidden"
        onSubmit={(e) => {
          e.preventDefault(); // no page reload
          if (fileName) onSave(name.trim());
        }}
      >
        <div className="flex items-center justify-between px-2 py-1 border-b border-border select-none">
          <span id={titleId} className="text-sm font-medium text-heading">
            Save scene
          </span>
          <TrafficLightButtons onClose={onCancel} />
        </div>

        <div className="flex flex-col gap-2 px-3 py-3 text-xs">
          <div className="flex items-center gap-2">
            <label htmlFor={nameId} className="text-heading">
              Name
            </label>
            <input
              id={nameId}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              onFocus={(e) => e.target.select()}
              className="flex-1 min-w-0 border border-border rounded px-2 py-1 text-sm bg-background text-foreground"
            />
          </div>
          <div>
            <p>{hasMontageFile ? 'Saved files:' : 'Saved file:'}</p>
            <ul className="ml-4 list-disc">
              {/* Labels of the same width, so the file names line up */}
              <li>
                <div className="flex">
                  <span className="w-16 shrink-0">Scene:</span>
                  <span className={FILE_NAME_CLASS}>{fileName ?? '-'}</span>
                </div>
              </li>
              {hasMontageFile && (
                <li>
                  <div className="flex">
                    <span className="w-16 shrink-0">Montage:</span>
                    <span className={FILE_NAME_CLASS}>{getMontageFileName(name) ?? '-'}</span>
                  </div>
                </li>
              )}
            </ul>
          </div>
          <p>
            {hasMontageFile
              ? 'Put both downloaded files in your dataset, in the same folder, e.g. in derivatives/videpe, '
              : 'Put the downloaded file in your dataset, e.g. in derivatives/videpe, '}
            and drop the dataset folder to open the scene.
          </p>
        </div>

        <div className="flex justify-end gap-2 px-3 py-2 border-t border-border">
          <button type="button" className="button button-outline" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="button" disabled={!fileName}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
