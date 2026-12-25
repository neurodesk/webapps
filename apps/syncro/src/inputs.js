// Pure session-state transitions for primary and optional scan slots.
// Replacing or clearing an already-loaded primary scan drops the previous patient's
// optional lesion/pathological maps and resets the CT flag so they cannot carry over.

export function createSessionState() {
  return {
    inputs: { primary: null, lesion: null, pathological: null },
    ct: false,
  };
}

export function commitSlotState(state, slot, file) {
  const clearedOptional = slot === 'primary' && state.inputs.primary !== null;
  const inputs = clearedOptional
    ? { primary: file, lesion: null, pathological: null }
    : { ...state.inputs, [slot]: file };
  const ct = clearedOptional ? false : state.ct;
  return {
    state: { inputs, ct },
    clearedOptional,
  };
}

export function clearPrimaryState() {
  return createSessionState();
}
