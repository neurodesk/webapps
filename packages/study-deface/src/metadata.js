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
  ImagingFrequency: v => v > 0 && v <= 2000,
  SliceThickness: v => v > 0 && v <= 50,
  SpacingBetweenSlices: v => v > 0 && v <= 100,
  SeriesNumber: v => Number.isInteger(v) && v >= 0 && v <= 9999,
  EchoNumber: v => Number.isInteger(v) && v >= 1 && v <= 64,
  NumberOfAverages: v => v > 0 && v <= 1024,
  MultibandAccelerationFactor: v => v > 0 && v <= 64,
  EffectiveEchoSpacing: v => v > 0 && v <= 1,
  TotalReadoutTime: v => v > 0 && v <= 10,
  ParallelReductionFactorInPlane: v => v > 0 && v <= 64,
  PartialFourier: v => v > 0 && v <= 1,
  BandwidthPerPixelPhaseEncode: v => v > 0 && v <= 10000,
  PixelBandwidth: v => v > 0 && v <= 50000,
  AcquisitionMatrixPE: v => Number.isInteger(v) && v > 0 && v <= 4096,
  ReconMatrixPE: v => Number.isInteger(v) && v > 0 && v <= 4096,
  BaseResolution: v => Number.isInteger(v) && v > 0 && v <= 4096,
  PercentPhaseFOV: v => v > 0 && v <= 200,
  PhaseResolution: v => v > 0 && v <= 2,
  DwellTime: v => v > 0 && v <= 1,
  DelayTime: v => v >= 0 && v <= 60,
  AcquisitionDuration: v => v > 0 && v <= 7200,
  WaterFatShift: v => v > 0 && v <= 1000,
  SAR: v => v >= 0 && v <= 20,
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

export function isValidSliceTiming(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 1024
    && value.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100);
}

export function isValidVolumeTiming(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 65536
    && value.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 7200);
}

export function isPhysicsValue(key, value) {
  if (key === 'ImageOrientationPatientDICOM') return isValidOrientation(value);
  if (key === 'PixelSpacing') return isValidPixelSpacing(value);
  if (key === 'SliceTiming') return isValidSliceTiming(value);
  if (key === 'VolumeTiming') return isValidVolumeTiming(value);
  return Object.hasOwn(PHYSICS_RANGES, key) && typeof value === 'number' && Number.isFinite(value) && PHYSICS_RANGES[key](value);
}

export const finite = value => typeof value === 'number' && Number.isFinite(value);
export const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._+()/:-]{0,63}$/.test(value);
const enumOf = (...values) => value => values.includes(value);
const vector = size => value => Array.isArray(value) && (size ? value.length === size : value.length <= 65536)
  && value.length > 0 && value.every(finite);
const numericFields = [
  'MagneticFieldStrength', 'ImagingFrequency', 'EchoTime', 'EchoTime1', 'EchoTime2', 'EchoNumber',
  'RepetitionTime', 'InversionTime', 'FlipAngle', 'SliceThickness', 'SpacingBetweenSlices', 'SeriesNumber',
  'NumberOfAverages', 'MultibandAccelerationFactor', 'EffectiveEchoSpacing', 'TotalReadoutTime',
  'ParallelReductionFactorInPlane', 'PartialFourier', 'BandwidthPerPixelPhaseEncode', 'PixelBandwidth',
  'AcquisitionMatrixPE', 'ReconMatrixPE', 'BaseResolution', 'PercentPhaseFOV', 'PhaseResolution',
  'DwellTime', 'DelayTime', 'AcquisitionDuration', 'WaterFatShift', 'SAR', 'EchoTrainLength',
];
export const TECHNICAL_FIELDS = Object.freeze({
  ...Object.fromEntries(numericFields.map(key => [key, finite])),
  Modality: enumOf('MR', 'CT', 'PT', 'NM'),
  MRAcquisitionType: enumOf('2D', '3D'),
  PhaseEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  SliceEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  InPlanePhaseEncodingDirectionDICOM: enumOf('ROW', 'COL'),
  Manufacturer: token, ManufacturersModelName: token, ManufacturerModelName: token,
  ScanningSequence: token, SequenceVariant: token, ScanOptions: token,
  ConversionSoftware: token, ConversionSoftwareVersion: token,
  ImageType: value => Array.isArray(value) && value.length <= 32 && value.every(token),
  ImageOrientationPatientDICOM: vector(6), PixelSpacing: vector(2), SliceTiming: vector(), VolumeTiming: vector(),
  NonlinearGradientCorrection: value => typeof value === 'boolean',
});
