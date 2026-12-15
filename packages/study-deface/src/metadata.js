const vocabulary = new Set(`T1 T1W T2 T2W FLAIR MPRAGE MP2RAGE SPACE CISS DWI DTI EPI BOLD GRE TSE FSE SE IR
  SPGR BRAVO TOF SWI ASL MRA TRA SAG COR AX 3D 2D PRE POST GAD B0 AP PA RL LR ISO FL3D VIBE HASTE STIR PD ME
  ORIG ND DIS2D DIS3D`.split(/\s+/));

export function isSequenceToken(token) {
  return vocabulary.has(token.toUpperCase()) || /^\d{1,2}(?:\.\d{1,3})?mm$/i.test(token);
}

// These validated measurements are not free text, even when an accession
// number coincides with one of the numeric components.
export function isPhysicsValue(key, value) {
  if (key === 'ImageOrientationPatientDICOM') {
    return Array.isArray(value) && value.length === 6 && value.every(Number.isFinite);
  }
  return ['FlipAngle', 'RepetitionTime', 'EchoTime'].includes(key) && Number.isFinite(value);
}
