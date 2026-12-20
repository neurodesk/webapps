import { useRef, useState, useCallback } from 'react';
import { usePointerDrag } from './usePointerDrag';

// The window's opening layout, fitted to the screen: shrunk to fit and moved fully on screen,
// and maximized when the screen is smaller than the minimum size (e.g. a phone), so the title
// bar's buttons are never off screen
function fitToScreen({ defaultPosition, defaultSize, minSize, openingLayout }) {
  const screen = { width: window.innerWidth, height: window.innerHeight };
  let wantedPosition = defaultPosition;
  let wantedSize = defaultSize;
  // A scene's layout, from % of the screen to px
  if (openingLayout) {
    const { x, y, width, height } = openingLayout;
    const toPx = (percent, total) => Math.round((percent / 100) * total);
    wantedPosition = { x: toPx(x, screen.width), y: toPx(y, screen.height) };
    wantedSize = {
      width: Math.max(minSize.width, toPx(width, screen.width)),
      height: Math.max(minSize.height, toPx(height, screen.height)),
    };
  }
  const size = {
    width: Math.min(wantedSize.width, screen.width),
    height: Math.min(wantedSize.height, screen.height),
  };
  return {
    isMaximized:
      Boolean(openingLayout?.maximized) ||
      screen.width < minSize.width ||
      screen.height < minSize.height,
    position: {
      x: Math.max(0, Math.min(wantedPosition.x, screen.width - size.width)),
      y: Math.max(0, Math.min(wantedPosition.y, screen.height - size.height)),
    },
    size,
  };
}

// px to % of the screen. Two decimals are less than a pixel on any screen
const toPercent = (px, total) => Math.round((px / total) * 10000) / 100;

/**
 * Position, size and maximize state of a floating window, with dragging by its title bar and
 * resizing by its edges and corners (see WindowResizeHandles). Opens fitted to the screen.
 *
 * @param {Object} options
 * @param {{x: number, y: number}} options.defaultPosition - px, the window's top-left corner on open.
 * @param {{width: number, height: number}} options.defaultSize - px, the window's size on open.
 * @param {{width: number, height: number}} options.minSize - px, resizing stops here.
 * @param {{x: number, y: number, width: number, height: number, maximized: boolean}|null}
 *   [options.openingLayout] - where a scene has the window, in % of the screen, instead of the
 *   defaults. Only read on open.
 * @returns {Object}
 *   - `isMaximized` (boolean) and `toggleMaximize` (Function) — for the title bar's maximize button.
 *   - `windowProps` ({className, style}) — spread onto the window's outer element.
 *   - `getLayout` (Function) — the window's current place, as an `openingLayout` for saving a scene.
 *   - `handleDragStart` (Function) — attach to the title bar's `onMouseDown` and `onTouchStart`
 *     (and give it touch-none, so dragging it doesn't scroll the page).
 *   - `handleResizeStart` (Function) — `(event, direction)`, for WindowResizeHandles' `onResizeStart`.
 */
export function useFloatingWindow({ defaultPosition, defaultSize, minSize, openingLayout = null }) {
  const dragOffset = useRef(null);
  const [opening] = useState(() =>
    fitToScreen({ defaultPosition, defaultSize, minSize, openingLayout })
  );
  const [isMaximized, setIsMaximized] = useState(opening.isMaximized);
  const [position, setPosition] = useState(opening.position);
  const [size, setSize] = useState(opening.size);

  const toggleMaximize = useCallback(() => setIsMaximized((v) => !v), []);

  // Drag the floating window by its title bar. Position is clamped to the viewport so the
  // window (and its title bar drag handle) can never be dragged out of view and get stranded.
  // Mouse/touch handling is in usePointerDrag.
  const startMove = useCallback(
    ({ clientX, clientY }) => {
      dragOffset.current = { x: clientX - position.x, y: clientY - position.y };
      return {
        onMove: ({ clientX, clientY }) => {
          const maxX = Math.max(0, window.innerWidth - size.width);
          const maxY = Math.max(0, window.innerHeight - size.height);
          setPosition({
            x: Math.min(Math.max(clientX - dragOffset.current.x, 0), maxX),
            y: Math.min(Math.max(clientY - dragOffset.current.y, 0), maxY),
          });
        },
      };
    },
    [position, size]
  );
  const { handleDragStart } = usePointerDrag(startMove);

  // Resize the floating window by dragging an edge or corner. direction is a combination of
  // 'n'/'s'/'e'/'w' identifying which edges move; dragging n/w also shifts position so the
  // opposite edge stays anchored in place, matching how OS window resizing behaves. Stops at the
  // edges of the screen, like dragging.
  const startResize = useCallback(
    ({ clientX: startX, clientY: startY }, direction) => {
      const startWidth = size.width;
      const startHeight = size.height;
      const startPosition = position;

      return {
        onMove: ({ clientX, clientY }) => {
          const dx = clientX - startX;
          const dy = clientY - startY;
          const nextSize = { width: startWidth, height: startHeight };
          const nextPosition = { ...startPosition };

          // `room`: the size at which the dragged edge reaches the edge of the screen
          const fitWidth = (width, room) => Math.max(minSize.width, Math.min(width, room));
          const fitHeight = (height, room) => Math.max(minSize.height, Math.min(height, room));

          if (direction.includes('e')) {
            nextSize.width = fitWidth(startWidth + dx, window.innerWidth - startPosition.x);
          }
          if (direction.includes('s')) {
            nextSize.height = fitHeight(startHeight + dy, window.innerHeight - startPosition.y);
          }
          if (direction.includes('w')) {
            nextSize.width = fitWidth(startWidth - dx, startPosition.x + startWidth);
            nextPosition.x = startPosition.x + (startWidth - nextSize.width);
          }
          if (direction.includes('n')) {
            nextSize.height = fitHeight(startHeight - dy, startPosition.y + startHeight);
            nextPosition.y = startPosition.y + (startHeight - nextSize.height);
          }

          setSize(nextSize);
          setPosition(nextPosition);
        },
      };
    },
    [size, position, minSize.width, minSize.height]
  );
  const { handleDragStart: handleResizeStart } = usePointerDrag(startResize);

  const windowProps = isMaximized
    ? { className: 'fixed inset-0 z-50 flex flex-col bg-surface', style: { boxShadow: 'none' } }
    : {
        className: 'fixed z-50 flex flex-col rounded-lg border border-border bg-surface',
        style: {
          left: position.x,
          top: position.y,
          width: size.width,
          height: size.height,
          boxShadow: 'var(--c-shadow)',
        },
      };

  const getLayout = () => ({
    x: toPercent(position.x, window.innerWidth),
    y: toPercent(position.y, window.innerHeight),
    width: toPercent(size.width, window.innerWidth),
    height: toPercent(size.height, window.innerHeight),
    maximized: isMaximized,
  });

  return {
    isMaximized,
    toggleMaximize,
    windowProps,
    getLayout,
    handleDragStart,
    handleResizeStart,
  };
}
