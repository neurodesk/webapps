const vocabulary = new Set(`T1 T1W T2 T2W FLAIR MPRAGE MP2RAGE SPACE CISS DWI DTI EPI BOLD GRE TSE FSE SE IR
  SPGR BRAVO TOF SWI ASL MRA TRA SAG COR AX 3D 2D PRE POST GAD B0 AP PA RL LR ISO FL3D VIBE HASTE STIR PD ME
  ORIG ND DIS2D DIS3D`.split(/\s+/));

export function isSequenceToken(token) {
  return vocabulary.has(token.toUpperCase()) || /^\d{1,2}(?:\.\d{1,3})?mm$/i.test(token);
}

// These validated physical measurements are not free text, even when a short
// numeric identifier coincides with one of the numbers. Reject impossible ranges
// so an identifier cannot hide inside a physics field.
const PHYSICS_RANGES = {
  FlipAngle: v => v >= 0 && v <= 360,
  RepetitionTime: v => v > 0 && v <= 100,
  EchoTime: v => v >= 0 && v <= 10,
  EchoTime1: v => v >= 0 && v <= 10,
  EchoTime2: v => v >= 0 && v <= 10,
  InversionTime: v => v >= 0 && v <= 30,
  MagneticFieldStrength: v => v > 0 && v <= 30,
  SliceThickness: v => v > 0 && v <= 50,
  SpacingBetweenSlices: v => v > 0 && v <= 100,
  SeriesNumber: v => Number.isInteger(v) && v >= 0 && v <= 9999,
  EchoNumber: v => Number.isInteger(v) && v >= 1 && v <= 64,
  NumberOfAverages: v => v > 0 && v <= 1024,
  MultibandAccelerationFactor: v => v > 0 && v <= 64,
  ParallelReductionFactorInPlane: v => v > 0 && v <= 64,
  PartialFourier: v => v > 0 && v <= 1,
  EchoTrainLength: v => Number.isInteger(v) && v >= 1 && v <= 1024,
};

export function isValidOrientation(value) {
  if (!Array.isArray(value) || value.length !== 6 || !value.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1.01)) {
    return false;
  }
  const norm1 = value[0] ** 2 + value[1] ** 2 + value[2] ** 2;
  const norm2 = value[3] ** 2 + value[4] ** 2 + value[5] ** 2;
  return Math.abs(norm1 - 1) <= 0.05 && Math.abs(norm2 - 1) <= 0.05;
}

export function isValidPixelSpacing(value) {
  return Array.isArray(value) && value.length === 2
    && value.every(v => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 50);
}

export function isPhysicsValue(key, value) {
  if (key === 'ImageOrientationPatientDICOM') return isValidOrientation(value);
  if (key === 'PixelSpacing') return isValidPixelSpacing(value);
  return Object.hasOwn(PHYSICS_RANGES, key) && typeof value === 'number' && Number.isFinite(value) && PHYSICS_RANGES[key](value);
}
