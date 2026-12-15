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
