// Heuristic detection of intracranial (sEEG/ECoG) recordings from channel naming,
// as opposed to scalp EEG. See the implementation plan for the full rationale.

import { matchChannelsToPositions } from './eegTopographyUtils';
import { parseElectrodeContactName } from './electrodeContactName';

export { parseElectrodeContactName };

// No implanted depth/strip/grid electrode carries more contacts than this under a single
// group letter — depth electrodes top out around 18, strips around 12, and even a large
// 8x8 ECoG grid is 64. A group larger than that is a scalp system's sequential channel
// numbering (e.g. EGI's E1-E208), not a real electrode.
const MAX_PLAUSIBLE_CONTACTS_PER_GROUP = 64;

// Heuristic intracranial detector — see the implementation plan for the full
// rationale behind electrodeContactShapeRatio vs. fsaverage1005MatchRatio.
export function detectIsIntracranial(channelNames, fsaverage1005Electrodes) {
  if (!channelNames || channelNames.length === 0) return false;

  const parsed = channelNames.map(parseElectrodeContactName);
  const hasPrimedGroup = parsed.some((p) => p?.group.includes("'"));
  if (hasPrimedGroup) return true;

  const electrodeContactShapeRatio = parsed.filter(Boolean).length / channelNames.length;
  const fsaverage1005MatchRatio =
    matchChannelsToPositions(channelNames, fsaverage1005Electrodes).matched.length /
    channelNames.length;

  // Neither ratio clears its threshold, so this doesn't look like an intracranial recording
  // regardless of group sizes — no need to check further.
  if (electrodeContactShapeRatio < 0.8 || fsaverage1005MatchRatio >= 0.3) return false;

  // When the ratios above lean toward intracranial, also count the group sizes.
  // If a single letter-number group has more than MAX_PLAUSIBLE_CONTACTS_PER_GROUP (default 64)
  // then it is likely a surface EEG recording, as intracranial electrodes typically don't
  // have that many contacts.
  const groupSizes = new Map();
  for (const p of parsed) {
    if (!p) continue;
    groupSizes.set(p.group, (groupSizes.get(p.group) ?? 0) + 1);
  }
  const maxGroupSize = Math.max(...groupSizes.values());

  return maxGroupSize <= MAX_PLAUSIBLE_CONTACTS_PER_GROUP;
}
