import { useLayoutEffect, useRef } from 'react';

/**
 * Scrolls the channel list to where a scene has it. The rows' height is only known once the plot
 * area is measured, and changes again with e.g. the montage or a resize, so the position is set
 * again each time, until the user scrolls or clicks in the list.
 *
 * @param {Object} params
 * @param {React.RefObject<HTMLElement>} params.containerRef - the scrolling element.
 * @param {number|null} params.firstVisibleChannel - the row at the top, counted from 1; 2.5 is
 *   halfway the second one. Null without a scene. Only its value on mount is used.
 * @param {number} params.rowHeight - px per row, 0 while there are no rows to scroll (not measured
 *   yet, or stacked).
 * @param {number} params.rowCount - how many rows there are.
 */
export function useSceneChannelScroll({
  containerRef,
  firstVisibleChannel,
  rowHeight,
  rowCount,
  onScrollApplied,
}) {
  const heldChannelRef = useRef(firstVisibleChannel); // null once the user takes over

  // The user takes over: by wheel, or by pressing on the list, its scrollbar or a touchscreen
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const release = () => {
      heldChannelRef.current = null;
    };
    container.addEventListener('wheel', release, { passive: true });
    container.addEventListener('pointerdown', release);
    return () => {
      container.removeEventListener('wheel', release);
      container.removeEventListener('pointerdown', release);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    // No scene position (any more), or no rows to scroll to
    if (!heldChannelRef.current || rowHeight === 0) return;
    // The browser stops at the end of the list by itself
    const targetScrollTop = (heldChannelRef.current - 1) * rowHeight;
    containerRef.current.scrollTop = targetScrollTop;
    onScrollApplied?.(containerRef.current.scrollTop);
  }, [containerRef, rowHeight, rowCount, onScrollApplied]);
}
