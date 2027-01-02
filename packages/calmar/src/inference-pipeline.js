// Shared 3D sliding-window inference pipeline backed by @neurodesk/onnx-inference.
export {
  runInferencePipeline,
  zScoreNormalize,
  zeroPadToPatchMultiple,
  unpadVolume,
  computeGaussianWeightMap3D,
  computePatchPositions3D,
  extractPatch3D,
  flipPatch3D,
  accumulatePatch3D,
  sigmoid,
  connectedComponents3D,
  removeSmallComponents,
  TTA_AXES,
} from '@neurodesk/onnx-inference/sliding-window';
