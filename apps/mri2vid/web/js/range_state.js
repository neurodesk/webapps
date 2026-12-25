// Slice-range reset when switching volumes so a range typed for a larger volume
// cannot silently truncate or disable encoding for a newly loaded volume.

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
