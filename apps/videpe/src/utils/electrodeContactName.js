// Matches a channel name (prefix/suffix already stripped, original case kept) shaped like an
// electrode-contact label: one-or-more letters of either case, an optional trailing apostrophe
// (stereo-EEG "primed" group notation), then digits. e.g. "B1", "t12", "b'7". Pure-digit names
// ("12") don't match — there's no leading letter group to anchor on.
const CONTACT_NAME_PATTERN = /^([a-zA-Z]+'?)(\d+)$/;

// Parses a channel name into its electrode group and number-within-that-group, if it has that
// shape. Extracted from intracranialDetection.js so eegTopographyUtils.js can import it without
// forming a circular module dependency.
export function parseElectrodeContactName(name) {
  const stripped = name.replace(/^(eeg|meg)\s+/i, '').replace(/-.*$/, '');
  const match = stripped.match(CONTACT_NAME_PATTERN);
  if (!match) return null;
  return {
    group: match[1].toLowerCase(),
    groupLabel: match[1],
    numberInGroup: parseInt(match[2], 10),
  };
}
