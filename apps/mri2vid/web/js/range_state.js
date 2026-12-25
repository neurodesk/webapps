// Slice-range reset when switching volumes so a range typed for a larger volume
// cannot silently truncate or disable encoding for a newly loaded volume, while
// re-reading the same series (e.g. changing 4D mosaic reduction) keeps the
// user's typed slice bounds intact.

export function shouldResetSliceRange(previousSource, nextSource, { keepRange = false } = {}) {
  if (keepRange) return false;
  if (previousSource && nextSource && previousSource === nextSource) return false;
  return true;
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
