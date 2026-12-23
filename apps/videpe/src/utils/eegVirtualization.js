// Pure row-windowing math for virtualizing high-channel-count unstacked EEG plots.
// Keeps the mounted uPlot/canvas count bounded to the visible rows plus a small overscan
// buffer (preserving OVERDRAW bleed at viewport edges) while maintaining full scroll height.

export const DEFAULT_OVERSCAN_ROWS = 2;

/**
 * Computes the inclusive `[startIndex, endIndex]` slice of channel rows to mount for the
 * current scroll position and viewport geometry.
 *
 * @param {object} params
 * @param {number} params.scrollTop - current scroll offset of the channel scroll container (px)
 * @param {number} params.viewportHeight - visible height of the scroll container (px)
 * @param {number} params.rowHeight - height of a single channel row (px)
 * @param {number} params.rowCount - total number of display rows
 * @param {number} [params.overscan=DEFAULT_OVERSCAN_ROWS] - extra rows mounted above and below
 *   the viewport for smooth scrolling and OVERDRAW peak bleed
 * @returns {{ startIndex: number, endIndex: number, totalHeight: number, mountedCount: number }}
 */
export function computeVirtualRowWindow({
  scrollTop,
  viewportHeight,
  rowHeight,
  rowCount,
  overscan = DEFAULT_OVERSCAN_ROWS,
}) {
  if (rowCount <= 0 || rowHeight <= 0 || viewportHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      totalHeight: 0,
      mountedCount: 0,
    };
  }

  const totalHeight = rowCount * rowHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.max(0, Math.min(Number.isFinite(scrollTop) ? scrollTop : 0, maxScrollTop));
  const firstVisible = Math.floor(clampedScrollTop / rowHeight);
  const lastVisible = Math.min(
    rowCount - 1,
    Math.floor((clampedScrollTop + viewportHeight - 1) / rowHeight)
  );
  const safeOverscan = Math.max(0, Math.floor(overscan));
  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(rowCount - 1, lastVisible + safeOverscan);

  return {
    startIndex,
    endIndex,
    totalHeight,
    mountedCount: endIndex - startIndex + 1,
  };
}
