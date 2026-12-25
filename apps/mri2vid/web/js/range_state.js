// Slice-range reset when switching volumes so a range typed for a larger volume
// cannot silently truncate or disable encoding for a newly loaded volume, while
// re-reading the same series (e.g. changing 4D mosaic reduction) keeps the
// user's typed slice bounds intact.

export function shouldResetSliceRange(loadedSource, nextSource, { keepRange = false } = {}) {
  if (loadedSource && nextSource && loadedSource === nextSource) return false;
  // Never preserve the previous volume's typed bounds for a different series,
  // even when keepRange is set (e.g. changing 4D reduction during an in-flight load).
  return !keepRange || loadedSource !== nextSource;
}

export function bindMosaicReduceChange(selectEl, getSelectedId, reloadSource) {
  if (!selectEl) return;
  selectEl.addEventListener('change', () => {
    const id = getSelectedId();
    if (id) reloadSource(id, { keepRange: true });
  });
}

export function resetSliceRange(startInput, endInput, previewState = null) {
  if (startInput) startInput.value = '';
  if (endInput) endInput.value = '';
  if (previewState) previewState.idx = 0;
}

export function loadedVolumeStatus({ label, dims, channels, rangeError = false }) {
  if (rangeError) return null;
  const [x, y, z] = dims;
  return `Loaded ${label} · ${x}×${y}×${z}${channels === 3 ? ' RGB' : ''}`;
}

export function failedLoadStatus({ aborted = false, message = '' } = {}) {
  if (aborted) return { text: 'Loading cancelled', isError: false };
  return { text: `Could not load: ${message}`, isError: true };
}
