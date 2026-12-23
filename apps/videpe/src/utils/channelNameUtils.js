// Pure channel-name normalization and duplicate detection helpers (DOM- and NiiVue-free so Web Workers can import them).

// Strips recording-type prefixes ("EEG ", "MEG ") and dash reference suffixes ("-Ref", "-A1", etc.)
// so that "EEG Fp1-Ref" normalises to "fp1" for lookup. Does not touch spaces within the
// remaining name — some formats (e.g. sEEG contact labels like "R latOrbG1") use a space
// as part of the label itself, not as a suffix separator.
export function normalizeChannelName(name) {
  return name
    .replace(/^(eeg|meg)\s+/i, '') // remove leading "EEG " / "MEG " prefix
    .replace(/-.*$/, '') // remove dash suffix (e.g. -Ref, -A1)
    .toLowerCase();
}

/**
 * Finds channel names that occur more than once (after normalizeChannelName) — used to
 * reject a recording or inverse-solution file outright at load time rather than silently
 * mishandle duplicate names downstream.
 *
 * @param {string[]} channelNames
 * @returns {string[]} the (normalized) names that occur more than once, deduplicated —
 *   empty when every name is unique
 */
export function findDuplicateChannelNames(channelNames) {
  const seen = new Set();
  const duplicates = new Set();
  for (const name of channelNames) {
    const normalized = normalizeChannelName(name);
    if (seen.has(normalized)) duplicates.add(normalized);
    seen.add(normalized);
  }
  return [...duplicates];
}
