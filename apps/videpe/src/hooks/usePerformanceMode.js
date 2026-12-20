import { useState, useEffect, useRef, useCallback } from 'react';
import { COLUMN_BREAKPOINT } from '@/components/SplitPane';

// Same breakpoint where the panels stack vertically — below it, assume a small, low-power device
const NARROW_QUERY = `(max-width: ${COLUMN_BREAKPOINT - 1}px)`;

// NiiVue's setHighResolutionCapable values: 0 = draw at the browser's pixel ratio (its default),
// -1 = draw at ratio 1, one dot per CSS pixel
const BROWSER_RATIO = 0;
const RATIO_ONE = -1;

// Performance mode draws at ratio 1, capped at the browser's own ratio: browser zoom below
// 100% drops the ratio under 1, and forcing it back up to 1 would draw MORE dots, not fewer.
const getPerformanceModeRatio = () => (window.devicePixelRatio > 1 ? RATIO_ONE : BROWSER_RATIO);

/**
 * Performance mode for the imaging viewer: renders at CSS-pixel resolution instead of the
 * screen's full device-pixel density (NiiVue's setHighResolutionCapable). On a 2× screen that's
 * 4× fewer pixels, which matters most for 3D volume rendering, whose cost grows with pixel count.
 *
 * Turns itself on when the window becomes narrow (or loads narrow), and back off when it widens
 * again — unless the user toggled it in the meantime, then their choice wins.
 *
 * @param {Object} params
 * @param {React.RefObject} params.nvRef - the imaging viewer's NiiVue instance.
 * @returns {Object}
 *   - `isPerformanceMode` (boolean)
 *   - `handlePerformanceModeToggle` (Function) — the user's manual on/off toggle.
 *   - `setScenePerformanceMode` (Function) — sets a scene's choice (a boolean). Off doesn't apply in a
 *     narrow window, as that turns it on by itself.
 */
export function usePerformanceMode({ nvRef }) {
  // window.matchMedia checks a CSS media query from JS — `.matches` is true while the window is
  // narrower than the breakpoint. Starts on when the page loads in a narrow window.
  const [isPerformanceMode, setIsPerformanceMode] = useState(
    () => window.matchMedia(NARROW_QUERY).matches
  );
  // Whether narrowing the window turned it on, so widening should turn it off again.
  // Loading narrow counts as narrowing.
  const wasAutoEnabledRef = useRef(isPerformanceMode);

  // Re-subscribes on every change so the handler sees the current state when narrowing
  useEffect(() => {
    const narrowWindowQuery = window.matchMedia(NARROW_QUERY); // is the window narrower than 640px?
    // handler has two cases: 1. window became narrow 2. window became wide
    const handleNarrowWindowChange = (event) => {
      if (event.matches) {
        wasAutoEnabledRef.current = !isPerformanceMode; // already on = the user's choice, leave it
        setIsPerformanceMode(true);
      } else if (wasAutoEnabledRef.current) {
        wasAutoEnabledRef.current = false;
        setIsPerformanceMode(false);
      }
    };
    // ask browser to call handler whenever the answer flips, not on every pixel of resizing
    narrowWindowQuery.addEventListener('change', handleNarrowWindowChange);
    return () => narrowWindowQuery.removeEventListener('change', handleNarrowWindowChange);
  }, [isPerformanceMode]);

  // Applies the ratio to nv (NiiVue instance) — on mount too, since nv is long-lived and outlives this component
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv) return;
    if (!isPerformanceMode) {
      nv.setHighResolutionCapable(BROWSER_RATIO);
      return;
    }
    nv.setHighResolutionCapable(getPerformanceModeRatio());
    // The browser's ratio changes when you zoom or drag the window to another monitor, so redo
    // the choice above on every change (it only flips when the ratio crosses 1).
    // The browser can only report "the ratio is no longer X", so after each change we start
    // watching again with the new ratio as X.
    let ratioQuery;
    // Runs when the ratio changed: stop the old watch, redo the choice, watch the new ratio
    const handleRatioChange = () => {
      ratioQuery.removeEventListener('change', handleRatioChange);
      nv.setHighResolutionCapable(getPerformanceModeRatio());
      watchRatio();
    };
    // Asks the browser to call handleRatioChange once the ratio is no longer the current one
    const watchRatio = () => {
      ratioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      ratioQuery.addEventListener('change', handleRatioChange);
    };
    watchRatio();
    return () => ratioQuery.removeEventListener('change', handleRatioChange);
  }, [nvRef, isPerformanceMode]);

  const handlePerformanceModeToggle = () => {
    wasAutoEnabledRef.current = false; // the user's choice wins over the next auto-disable
    setIsPerformanceMode((prev) => !prev);
  };

  const setScenePerformanceMode = useCallback((enabled) => {
    const isNarrow = window.matchMedia(NARROW_QUERY).matches;
    wasAutoEnabledRef.current = !enabled && isNarrow;
    setIsPerformanceMode(enabled || isNarrow);
  }, []);

  return { isPerformanceMode, handlePerformanceModeToggle, setScenePerformanceMode };
}
