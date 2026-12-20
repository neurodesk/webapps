// A double-click on these is ignored: controls with their own click behaviour, and text meant to be selectable.
// To exclude any other element, such as a drag handle, add data-no-double-click to it.
const NOT_EMPTY_SPACE = 'button, a, input, select, textarea, .select-text, [data-no-double-click]';

// closest() checks the target and its parents, so an icon inside a button counts as the button
const isEmptySpace = (target) => !target.closest(NOT_EMPTY_SPACE);

/**
 * Props that run `action` on a double-click on an element's empty space — the shortcut for a
 * collapse/maximize button, like double-clicking a window's title bar. Spread them on the element.
 * A double-click on a button, link, input or selectable text inside it does nothing extra.
 *
 * @param {() => void} action - what the double-click does (e.g. toggle collapse).
 * @returns {{ onDoubleClick: Function, onMouseDown: Function }}
 */
export function emptySpaceDoubleClickProps(action) {
  return {
    onDoubleClick: (e) => {
      if (isEmptySpace(e.target)) action();
    },
    // A double-click normally also highlights the word under the cursor (e.g. "EEG" in a header).
    // That highlight happens on the second mouse press (e.detail = click count), so cancel it there.
    onMouseDown: (e) => {
      if (e.detail > 1 && isEmptySpace(e.target)) e.preventDefault();
    },
  };
}
