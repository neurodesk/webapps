// Pure session-state transitions for primary and optional scan slots.
// Replacing or clearing an already-loaded primary scan drops the previous patient's
// optional lesion/pathological maps and resets the CT flag so they cannot carry over.

export const OPTIONAL_SLOTS = Object.freeze(['lesion', 'pathological']);

export function createSessionState() {
  return {
    inputs: { primary: null, lesion: null, pathological: null },
    ct: false,
  };
}

export function populatedOptionalSlots(inputs) {
  return OPTIONAL_SLOTS.filter((slot) => inputs[slot] !== null && inputs[slot] !== undefined);
}

export function commitSlotState(state, slot, file) {
  const clearedOptional = slot === 'primary' && state.inputs.primary !== null;
  const clearedSlots = clearedOptional ? populatedOptionalSlots(state.inputs) : [];
  const inputs = clearedOptional
    ? { primary: file, lesion: null, pathological: null }
    : { ...state.inputs, [slot]: file };
  const ct = clearedOptional ? false : state.ct;
  return {
    state: { inputs, ct },
    clearedOptional,
    clearedSlots,
  };
}

export function clearPrimaryState(state = null) {
  const clearedSlots = state ? populatedOptionalSlots(state.inputs) : [];
  return {
    state: createSessionState(),
    clearedSlots,
  };
}

/**
 * Resets only the optional slots that held a file (so empty inputs never emit spurious
 * `nd-files` events), while always resetting the CT flag.
 */
export function applyOptionalReset(slots, { resetSlot, resetCt } = {}) {
  for (const slot of slots) resetSlot?.(slot);
  resetCt?.();
}
