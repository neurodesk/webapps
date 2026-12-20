import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePerformanceMode } from '@/hooks/usePerformanceMode';

// NiiVue's setHighResolutionCapable values: 0 = use the browser's pixel ratio, -1 = force 1
const BROWSER_RATIO = 0;
const RATIO_ONE = -1;

// Controllable matchMedia stand-in, with separate listeners for the width query and the
// pixel-ratio (resolution) query. setNarrow() and setRatio() fire their 'change' events —
// mimicking the window crossing the width breakpoint, or the browser zoom/monitor changing.
function mockMatchMedia(isNarrow) {
  const widthListeners = new Set();
  const ratioListeners = new Set();
  const listenersFor = (query) => (query.includes('resolution') ? ratioListeners : widthListeners);
  window.matchMedia = vi.fn((query) => ({
    matches: query.includes('max-width') ? isNarrow : false,
    addEventListener: (_type, cb) => listenersFor(query).add(cb),
    removeEventListener: (_type, cb) => listenersFor(query).delete(cb),
  }));
  const setNarrow = (next) => {
    isNarrow = next;
    act(() => widthListeners.forEach((cb) => cb({ matches: next })));
  };
  const setRatio = (next) => {
    vi.stubGlobal('devicePixelRatio', next);
    act(() => [...ratioListeners].forEach((cb) => cb({ matches: false })));
  };
  return { widthListeners, ratioListeners, setNarrow, setRatio };
}

describe('usePerformanceMode', () => {
  const originalMatchMedia = window.matchMedia;
  let nvRef;

  beforeEach(() => {
    nvRef = { current: { setHighResolutionCapable: vi.fn() } };
    vi.stubGlobal('devicePixelRatio', 2); // a HiDPI screen, where performance mode has an effect
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    vi.unstubAllGlobals();
  });

  it('starts off on a wide window and renders at the browser pixel ratio', () => {
    mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    expect(result.current.isPerformanceMode).toBe(false);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(BROWSER_RATIO);
  });

  it('starts on when the window is already narrow', () => {
    mockMatchMedia(true);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    expect(result.current.isPerformanceMode).toBe(true);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(RATIO_ONE);
  });

  it('follows a scene, but stays on in a narrow window', () => {
    const { setNarrow } = mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    act(() => result.current.setScenePerformanceMode(true));
    expect(result.current.isPerformanceMode).toBe(true);
    // On because of the scene, so widening the window again doesn't turn it off
    setNarrow(true);
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(true);

    setNarrow(true);
    act(() => result.current.setScenePerformanceMode(false));
    expect(result.current.isPerformanceMode).toBe(true);
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(false);
  });

  it('toggles on and off by hand', () => {
    mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    act(() => result.current.handlePerformanceModeToggle());
    expect(result.current.isPerformanceMode).toBe(true);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(RATIO_ONE);
    act(() => result.current.handlePerformanceModeToggle());
    expect(result.current.isPerformanceMode).toBe(false);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(BROWSER_RATIO);
  });

  it('turns on when the window is resized narrow, and back off when it widens again', () => {
    const { setNarrow } = mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    setNarrow(true);
    expect(result.current.isPerformanceMode).toBe(true);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(RATIO_ONE);
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(false);
    expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(BROWSER_RATIO);
  });

  it('turns off when a window that loaded narrow is widened', () => {
    const { setNarrow } = mockMatchMedia(true);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(false);
  });

  it('stays on after widening when the user had turned it on before narrowing', () => {
    const { setNarrow } = mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    act(() => result.current.handlePerformanceModeToggle());
    setNarrow(true);
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(true);
  });

  it("keeps the user's own choice made while narrow when the window widens", () => {
    const { setNarrow } = mockMatchMedia(false);
    const { result } = renderHook(() => usePerformanceMode({ nvRef }));
    setNarrow(true);
    // Off, then on again by hand — the final "on" is now the user's choice, not the auto-enable
    act(() => result.current.handlePerformanceModeToggle());
    act(() => result.current.handlePerformanceModeToggle());
    setNarrow(false);
    expect(result.current.isPerformanceMode).toBe(true);
  });

  describe('capped at the browser pixel ratio', () => {
    it('keeps the browser ratio when it is already below 1 (zoomed out)', () => {
      vi.stubGlobal('devicePixelRatio', 0.8);
      mockMatchMedia(true);
      renderHook(() => usePerformanceMode({ nvRef }));
      expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(BROWSER_RATIO);
    });

    it('switches to ratio 1 when the browser ratio rises above 1 while on', () => {
      vi.stubGlobal('devicePixelRatio', 0.8);
      const { setRatio } = mockMatchMedia(true);
      renderHook(() => usePerformanceMode({ nvRef }));
      setRatio(1.5);
      expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(RATIO_ONE);
      setRatio(0.8);
      expect(nvRef.current.setHighResolutionCapable).toHaveBeenLastCalledWith(BROWSER_RATIO);
    });

    it('only watches the pixel ratio while on', () => {
      const { ratioListeners } = mockMatchMedia(false);
      const { result } = renderHook(() => usePerformanceMode({ nvRef }));
      expect(ratioListeners.size).toBe(0);
      act(() => result.current.handlePerformanceModeToggle());
      expect(ratioListeners.size).toBe(1);
      act(() => result.current.handlePerformanceModeToggle());
      expect(ratioListeners.size).toBe(0);
    });
  });

  it('stops listening for window and pixel-ratio changes on unmount', () => {
    const { widthListeners, ratioListeners } = mockMatchMedia(true);
    const { unmount } = renderHook(() => usePerformanceMode({ nvRef }));
    expect(widthListeners.size).toBe(1);
    expect(ratioListeners.size).toBe(1);
    unmount();
    expect(widthListeners.size).toBe(0);
    expect(ratioListeners.size).toBe(0);
  });
});
