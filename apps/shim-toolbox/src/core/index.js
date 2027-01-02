// @neurodesk/shim-toolbox: Browser-native B0 shimming optimization engine (GPL-3.0-only).

export {
  GYROMAGNETIC_RATIO,
  SHIM_CS,
  CHANNEL_LABELS_BY_ORDER,
  CHANNEL_UNITS_BY_ORDER,
  SCANNER_PRESETS,
  channelsPerOrder,
  getChannelMetadata,
  lpmv,
  sphericalHarmonics,
  getScalingFactors,
  getAxisFlip,
  computeSphericalHarmonicsBasis,
  parseBoundPair,
  parseCoefSumMax,
  extractBidsScannerMetadata,
  resolveScannerBounds,
} from "./spherical-harmonics.js";

export {
  invertAffine4x4,
  multiplyAffine4x4,
  gridsMatch,
  generateMeshgrid,
  extendVolumeToKernelSize,
  resampleVolume,
  euclideanDistanceTransform3D,
  modifyBinaryMask,
  resampleMaskForSlices,
  defineSlices,
} from "./shim-geometry.js";

export {
  thinQrReduce,
  jacobiSvd,
  svdLeastSquares,
  solveBoxConstrainedReduced,
  projectBoxAndL1,
  projectFeasibleZero,
  solveGoldfarbIdnani,
  verifyConstrainedSolution,
  optimizeShimGroup,
} from "./optimizers.js";

export {
  RAD_PER_SEC_TO_HZ,
  MAX_CUSTOM_COIL_CHANNELS,
  MAX_COIL_MAP_ELEMENTS,
  computeFieldMetrics,
  buildDefaultShimMask,
  parseCustomCoilConstraints,
  runB0Shimming,
  formatSlicewiseCoilTxt,
  formatPerCoilTxtFiles,
  formatSliceMetricsTsv,
  formatShimJson,
} from "./sequencer.js";
