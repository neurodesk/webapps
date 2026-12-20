import { Maximize2, Minimize2, ArrowLeftRight, X } from 'lucide-react';

// Even size so the icon's inset in the w-4 circle (16px or 18px, depending on the root font
// size) is a whole pixel on each side: an odd size leaves a half-pixel inset that renders the
// X off-centre and lets Maximize2's arrow corners touch the circle edge.
const ICON_SIZE = 12;

const btn =
  'inline-flex items-center justify-center w-4 h-4 rounded-full border-none cursor-pointer transition-all text-foreground/50 hover:text-black/70 bg-border';

/**
 * macOS-style traffic light button row.
 *
 * Each button is optional — pass the handler to show it, omit to hide it.
 *   green  (onSwap)     — swap / rearrange panels
 *   yellow (onMaximize) — maximize / restore
 *   red    (onClose)    — close / reset
 *
 * @param {function}  [onSwap]      - Called when the green button is clicked. Omit to hide the button.
 * @param {boolean}   [isSwapped]   - Whether the panels are currently swapped; drives the aria-pressed state.
 * @param {function}  [onMaximize]  - Called when the yellow button is clicked. Omit to hide the button.
 * @param {boolean}   [isMaximized] - Whether the panel is currently maximized; switches the icon (Maximize2 ↔ Minimize2) and drives aria-pressed.
 * @param {string}    [maximizeHint] - Extra tooltip text for the yellow button, e.g. "or double-click the header".
 * @param {function}  [onClose]     - Called when the red button is clicked. Omit to hide the button.
 * @param {string}    [closeTitle]  - Tooltip and aria-label for the red button. Defaults to "Close".
 */
export function TrafficLightButtons({
  onSwap,
  isSwapped,
  onMaximize,
  isMaximized,
  maximizeHint,
  onClose,
  closeTitle = 'Close',
}) {
  const maximizeLabel = isMaximized ? 'Restore' : 'Maximize';
  return (
    <div className="flex items-center gap-1.5">
      {onSwap && (
        <button
          type="button"
          className={`${btn} hover:bg-[#28C840]`}
          onClick={onSwap}
          title="Swap panels"
          aria-label="Swap panels"
          aria-pressed={isSwapped}
        >
          <ArrowLeftRight size={ICON_SIZE} />
        </button>
      )}
      {onMaximize && (
        <button
          type="button"
          className={`${btn} hover:bg-[#FFBD2E]`}
          onClick={onMaximize}
          title={maximizeHint ? `${maximizeLabel} (${maximizeHint})` : maximizeLabel}
          aria-label={maximizeLabel}
          aria-pressed={isMaximized}
        >
          {isMaximized ? <Minimize2 size={ICON_SIZE} /> : <Maximize2 size={ICON_SIZE} />}
        </button>
      )}
      {onClose && (
        <button
          type="button"
          className={`${btn} hover:bg-[#FF5F57]`}
          onClick={onClose}
          title={closeTitle}
          aria-label={closeTitle}
        >
          <X size={ICON_SIZE} />
        </button>
      )}
    </div>
  );
}
