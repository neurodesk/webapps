const vocabulary = new Set(`T1 T1W T2 T2W FLAIR MPRAGE MP2RAGE SPACE CISS DWI DTI EPI BOLD GRE TSE FSE SE IR
  SPGR BRAVO TOF SWI ASL MRA TRA SAG COR AX 3D 2D PRE POST GAD B0 AP PA RL LR ISO FL3D VIBE HASTE STIR PD ME
  ORIG ND DIS2D DIS3D CT CTA CTP NCCT HEAD BRAIN BONE SOFT THIN THICK HELICAL HELIX AXIAL CORONAL SAGITTAL
  PET FDG SPECT NM AC NAC`.split(/\s+/));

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
  KVP: v => v > 0 && v <= 500,
  KilovoltagePeak: v => v > 0 && v <= 500,
  XRayTubeCurrent: v => v >= 0 && v <= 5000,
  ExposureTime: v => v >= 0 && v <= 60000,
  Exposure: v => v >= 0 && v <= 10000,
  XRayExposure: v => v >= 0 && v <= 10000,
  GantryDetectorTilt: v => v >= -90 && v <= 90,
  TableHeight: v => v >= -2000 && v <= 2000,
  ReconstructionDiameter: v => v > 0 && v <= 2000,
  DataCollectionDiameter: v => v > 0 && v <= 2000,
  DistanceSourceToDetector: v => v > 0 && v <= 5000,
  DistanceSourceToPatient: v => v > 0 && v <= 5000,
  SpiralPitchFactor: v => v > 0 && v <= 20,
  SingleCollimationWidth: v => v > 0 && v <= 500,
  TotalCollimationWidth: v => v > 0 && v <= 1000,
  RescaleSlope: v => v > 0 && v <= 1000,
  RescaleIntercept: v => v >= -10000 && v <= 10000,
  DecayFactor: v => v > 0 && v <= 1000,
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
const manufacturer = value => typeof value === 'string' && /^(?:Siemens(?:\s+Healthineers)?|GE\s+(?:MEDICAL\s+SYSTEMS|Healthcare)|Philips(?:\s+(?:Medical\s+Systems|Healthcare))?|Toshiba(?:\s+MEC)?|Canon(?:\s+Medical\s+Systems)?|Bruker(?:\s+BioSpin)?|Hitachi(?:\s+Medical\s+Corporation)?|Fujifilm(?:\s+Healthcare)?|United\s+Imaging(?:\s+Healthcare)?|UIH|Esaote|Varian|Agilent|Neusoft|Aspect(?:\s+Imaging)?|Hyperfine|FONAR|Time\s+Medical|Neurodesk)$/i.test(value.trim());
const KNOWN_MODELS = new Set([
  'PRISMA', 'PRISMA_FIT', 'PRISMA FIT', 'MAGNETOM PRISMA', 'MAGNETOM PRISMA_FIT', 'MAGNETOM PRISMA FIT',
  'SKYRA', 'SKYRA_FIT', 'MAGNETOM SKYRA', 'TRIO', 'TRIOTIM', 'MAGNETOM TRIO', 'MAGNETOM TRIOTIM',
  'AVANTO', 'AVANTO_FIT', 'MAGNETOM AVANTO', 'MAGNETOM AVANTO_FIT', 'AERA', 'MAGNETOM AERA',
  'VIDA', 'VIDA_FIT', 'MAGNETOM VIDA', 'SOLA', 'SOLA_FIT', 'MAGNETOM SOLA',
  'VERIO', 'MAGNETOM VERIO', 'ESPREE', 'MAGNETOM ESPREE', 'SYMPHONY', 'MAGNETOM SYMPHONY',
  'SONATA', 'MAGNETOM SONATA', 'ALLEGRA', 'MAGNETOM ALLEGRA', 'TERRA', 'TERRA.X', 'MAGNETOM TERRA', 'MAGNETOM TERRA.X',
  'CIMA.X', 'MAGNETOM CIMA.X', 'ALTEA', 'MAGNETOM ALTEA', 'LUMINA', 'MAGNETOM LUMINA',
  'FREE.MAX', 'MAGNETOM FREE.MAX', 'FREE.STAR', 'MAGNETOM FREE.STAR', 'AMIRA', 'MAGNETOM AMIRA',
  'SEMPRA', 'MAGNETOM SEMPRA', 'SPECTRA', 'MAGNETOM SPECTRA', 'BIOGRAPH MMR', 'BIOGRAPH_MMR',
  'SIGNA', 'SIGNA PREMIER', 'SIGNA ARCHITECT', 'SIGNA ARTIST', 'SIGNA EXPLORER', 'SIGNA HDXT', 'SIGNA EXCITE',
  'SIGNA HERO', 'SIGNA VOYAGER', 'SIGNA PIONEER', 'SIGNA CREATOR', 'SIGNA PET/MR', 'SIGNA 7.0T',
  'DISCOVERY MR750', 'DISCOVERY MR750W', 'DISCOVERY MR450', 'OPTIMA MR450W', 'OPTIMA MR360', 'BRIVO MR355',
  'GENESIS_SIGNA', 'GENESIS SIGNA',
  'INGENIA', 'INGENIA ELITION', 'INGENIA ELITION X', 'INGENIA AMBITION', 'INGENIA AMBITION X', 'INGENIA OMEGA',
  'INGENIA CX', 'ACHIEVA', 'ACHIEVA DSTREAM', 'INTERA', 'INTERA ACHIEVA', 'PANORAMA HFO', 'PRODIVA 1.5T',
  'MR 5300', 'MR 7700', 'GYROSCAN INTERA', 'GYROSCAN NT',
  'VANTAGE GALAN 3T', 'VANTAGE ORIAN', 'VANTAGE TITAN', 'VANTAGE ELAN', 'VANTAGE FORTIAN', 'VANTAGE', 'EXCELART VANTAGE',
  'UMR 790', 'UMR 890', 'UMR 880', 'UMR 780', 'UMR 770', 'UMR 680', 'UMR 580', 'UMR 570', 'UMR OMEGA',
  'BIOSPEC', 'PHARMASCAN', 'CLINSCAN', 'SWOOP', 'ECHELON', 'OASIS', 'APERTO', 'AIRIS', 'G-SCAN', 'O-SCAN',
  'SOMATOM', 'SOMATOM DEFINITION', 'SOMATOM DEFINITION AS', 'SOMATOM DEFINITION AS+', 'SOMATOM DEFINITION FLASH',
  'SOMATOM DEFINITION EDGE', 'SOMATOM FORCE', 'SOMATOM DRIVE', 'SOMATOM PERSPECTIVE', 'SOMATOM EMOTION',
  'SOMATOM SENSATION', 'SOMATOM GO.TOP', 'SOMATOM GO.NOW', 'SOMATOM GO.ALL', 'SOMATOM GO.UP',
  'SOMATOM X.CITE', 'SOMATOM X.CEED', 'NAEOTOM ALPHA', 'BIOGRAPH', 'BIOGRAPH MCT', 'BIOGRAPH VISION',
  'BIOGRAPH HORIZON', 'BIOGRAPH TRUEPOINT', 'SYMBIA',
  'LIGHTSPEED', 'LIGHTSPEED VCT', 'LIGHTSPEED16', 'LIGHTSPEED PRO 16', 'LIGHTSPEED PLUS', 'BRIGHTSPEED',
  'OPTIMA CT660', 'OPTIMA CT540', 'OPTIMA CT520', 'REVOLUTION CT', 'REVOLUTION EVO', 'REVOLUTION APEX',
  'REVOLUTION HD', 'REVOLUTION ACT', 'DISCOVERY CT750 HD', 'DISCOVERY ST', 'DISCOVERY STE',
  'DISCOVERY 690', 'DISCOVERY 710', 'DISCOVERY MI', 'DISCOVERY NM/CT 670',
  'BRILLIANCE 16', 'BRILLIANCE 40', 'BRILLIANCE 64', 'ICT 256', 'BRILLIANCE ICT',
  'INGENUITY CT', 'INGENUITY CORE', 'IQON SPECTRAL CT', 'INCISIVE CT', 'VEREOS PET/CT', 'GEMINI TF',
  'AQUILION', 'AQUILION ONE', 'AQUILION PRIME', 'AQUILION PRIME SP', 'AQUILION 64', 'AQUILION 16',
  'AQUILION PRECISION', 'AQUILION LIGHTNING', 'ALEXION', 'CELESTEION',
]);
const modelName = value => typeof value === 'string' && KNOWN_MODELS.has(value.trim().replace(/\s+/g, ' ').toUpperCase());
const conversionSoftware = value => typeof value === 'string' && /^(?:dcm2niix|dcm2nii|dicm2nii|mrconvert|mri_convert|heudiconv|dcmstack|nibabel|SimpleITK|ITK|SPM|FSL|AFNI|FreeSurfer|niimath|StudyDeidentify|StudyDeface)$/i.test(value.trim());
const softwareVersion = value => typeof value === 'string' && /^v?\d+(?:\.\d+){1,3}(?:-(?:rc|alpha|beta|dev)\.?\d{1,4})?$/i.test(value.trim());
const csEnumList = allowed => value => {
  if (typeof value !== 'string' || !value || value.length > 64) return false;
  const parts = value.split('\\');
  return parts.length <= 8 && parts.every(part => allowed.has(part.toUpperCase()));
};
const SCANNING_SEQUENCES = new Set(['SE', 'IR', 'GR', 'EP', 'RM', 'NONE']);
const SEQUENCE_VARIANTS = new Set(['SK', 'MTC', 'SS', 'TRSS', 'SP', 'MP', 'OSP', 'NONE']);
const SCAN_OPTIONS = new Set([
  'PER', 'RG', 'CG', 'PPG', 'FC', 'PFF', 'PFP', 'SP', 'FS', 'IR', 'CT', 'SFS', 'SAT1', 'SAT2', 'SAT3',
  'NPW', 'VB', 'EDR', 'ZIP', 'ZIP2', 'ZIP4', 'ZIP512', 'ACC', 'ASSET', 'ARC', 'SENSE', 'GRAPPA', 'CS',
  'CAIPIRINHA', 'SMS', 'MB', 'EPI', 'FAST', 'GEMS', 'FILTERED', 'SEQ', 'TRF', 'MP', 'NONE',
  'HELICAL_CT', 'AXIAL_CT', 'SCOUT_CT', 'CINE_CT', 'CARDIAC_CT',
]);
const IMAGE_TYPE_TERMS = new Set([
  'ORIGINAL', 'DERIVED', 'PRIMARY', 'SECONDARY', 'M', 'P', 'R', 'I', 'MAGNITUDE', 'PHASE', 'REAL', 'IMAGINARY',
  'ND', 'NORM', 'DIS2D', 'DIS3D', 'FM', 'MFSPLIT', 'MOSAIC', 'RETRO', 'PROSPECTIVE', 'DIFFUSION', 'TRACEW',
  'ADC', 'FA', 'TENSOR', 'B0', 'NONE', 'MIXED', 'OTHER', 'SINGLE', 'MULTI', 'AXIAL', 'LOCALIZER', 'REFORMATTED',
  'MPR', 'PROJECTION', 'CSA', 'SH', 'S', 'C', 'T1', 'T2', 'FLAIR', 'MPRAGE', 'REST', 'BOLD', 'ASL', 'PERFUSION',
  'ANGIO', 'TOF', 'MIP', 'SWI', 'QSM', 'GRE', 'SE', 'FSE', 'TSE', 'EPI', 'IR', 'FL2D', 'FL3D', 'NON_PARALLEL',
  'PARALLEL', 'ADD', 'SUB', 'MEAN', 'STD', 'T1_MAP', 'T2_MAP', 'B1', 'FIELD_MAP', 'UNIFIED', 'WATER', 'FAT',
  'IN_PHASE', 'OUT_PHASE', 'OPPOSED', 'COMP', 'GADO', 'STILL', 'DYNAMIC', 'CARDIAC', 'CINE', 'TAGGING',
  'VELOCITY', 'FLOW', 'RESAMPLED', 'DUMMY', 'SPEC', 'MRS', 'FMRI', 'DTI', 'DWI', 'PWI', 'DCE', 'DSC', 'MRA',
  'MRV', 'MTC', 'CEST', '3D', '2D', 'FFE', 'TFE', 'BTFE', 'SSFP', 'SPGR', 'MP2RAGE', 'INV1', 'INV2', 'UNI',
  'DEN', 'HE', 'M_FFE', 'M_SE', 'M_IR', 'M_B1', 'P_FFE', 'P_SE', 'T2_STAR', 'B1_MAP',
  'HELIX', 'HELICAL', 'VOLUME', 'RECON', 'CT', 'PET', 'NM', 'SPECT', 'CORONAL', 'SAGITTAL', 'AC', 'NAC',
  'ATTENUATION', 'STATIC', 'GATED', 'WHOLEBODY', 'HEAD', 'BRAIN', 'SOFT', 'BONE', 'LUNG', 'STANDARD',
]);
const enumOf = (...values) => value => values.includes(value);
const boundedPhysicsFields = [
  'MagneticFieldStrength', 'ImagingFrequency', 'EchoTime', 'EchoTime1', 'EchoTime2', 'EchoNumber',
  'RepetitionTime', 'InversionTime', 'FlipAngle', 'SliceThickness', 'SpacingBetweenSlices', 'SeriesNumber',
  'NumberOfAverages', 'MultibandAccelerationFactor', 'EffectiveEchoSpacing', 'TotalReadoutTime',
  'ParallelReductionFactorInPlane', 'PartialFourier', 'BandwidthPerPixelPhaseEncode', 'PixelBandwidth',
  'AcquisitionMatrixPE', 'ReconMatrixPE', 'BaseResolution', 'PercentPhaseFOV', 'PhaseResolution',
  'DwellTime', 'DelayTime', 'AcquisitionDuration', 'WaterFatShift', 'SAR', 'EchoTrainLength',
  'KVP', 'KilovoltagePeak', 'XRayTubeCurrent', 'ExposureTime', 'Exposure', 'XRayExposure',
  'GantryDetectorTilt', 'TableHeight', 'ReconstructionDiameter', 'DataCollectionDiameter',
  'DistanceSourceToDetector', 'DistanceSourceToPatient', 'SpiralPitchFactor',
  'SingleCollimationWidth', 'TotalCollimationWidth', 'RescaleSlope', 'RescaleIntercept', 'DecayFactor',
];
export const TECHNICAL_FIELDS = Object.freeze({
  ...Object.fromEntries(boundedPhysicsFields.map(key => [key, value => isPhysicsValue(key, value)])),
  Modality: enumOf('MR', 'CT', 'PT', 'NM'),
  MRAcquisitionType: enumOf('2D', '3D'),
  PhaseEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  SliceEncodingDirection: enumOf('i', 'i-', 'j', 'j-', 'k', 'k-'),
  InPlanePhaseEncodingDirectionDICOM: enumOf('ROW', 'COL'),
  Manufacturer: manufacturer, ManufacturersModelName: modelName, ManufacturerModelName: modelName,
  ScanningSequence: csEnumList(SCANNING_SEQUENCES), SequenceVariant: csEnumList(SEQUENCE_VARIANTS), ScanOptions: csEnumList(SCAN_OPTIONS),
  ConversionSoftware: conversionSoftware, ConversionSoftwareVersion: softwareVersion,
  ImageType: value => Array.isArray(value) && value.length <= 32 && value.every(v => typeof v === 'string' && IMAGE_TYPE_TERMS.has(v.toUpperCase())),
  ImageOrientationPatientDICOM: isValidOrientation, PixelSpacing: isValidPixelSpacing,
  SliceTiming: isValidSliceTiming, VolumeTiming: isValidVolumeTiming,
  NonlinearGradientCorrection: value => typeof value === 'boolean',
});
