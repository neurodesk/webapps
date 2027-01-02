export const TTA_AXES: number[][];

export function zeroPadToPatchMultiple(
  data: Float32Array,
  dims: readonly number[],
  patchSize: number | readonly number[],
  paddingMode?: 'multiple' | 'minimum',
): { data: Float32Array; dims: [number, number, number] };

export function centerPadToPatchSize(
  data: Float32Array,
  dims: readonly number[],
  patchSize: number | readonly number[],
): {
  data: Float32Array;
  dims: [number, number, number];
  padBelow: number[];
  padAbove: number[];
};

export function unpadVolume<T extends ArrayBufferView = Uint8Array>(
  data: ArrayLike<number>,
  dims: readonly number[],
  tgtDims: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;

export function unpadVolumeFromOffset<T extends ArrayBufferView = Uint8Array>(
  data: { subarray(begin?: number, end?: number): ArrayLike<number> },
  dims: readonly number[],
  tgtDims: readonly number[],
  padBelow?: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;

export function computeGaussianWeightMap2D(height: number, width: number, sigma?: number): Float32Array;
export function computeGaussianWeightMap3D(dim0: number, dim1: number, dim2: number, sigma?: number): Float32Array;
export function computeGaussianWeightMap3DFortran(d0: number, d1: number, d2: number, sigma?: number): Float32Array;
export function computeScaledGaussianWeightMap3D(dim0: number, dim1: number, dim2: number, sigmaScale?: number): Float32Array;
export function computeTilePositions2D(
  height: number,
  width: number,
  patchHeight: number,
  patchWidth: number,
  overlap?: number,
): Array<{ x: number; y: number }>;
export function computePatchPositions3D(
  volumeDims: readonly number[],
  patchDims: readonly number[],
  overlap?: number,
): [number, number, number][];
export function extractPatch3D(
  volume: ArrayLike<number>,
  volumeDims: readonly number[],
  position: readonly number[],
  patchDims: readonly number[],
): Float32Array;
export function extractPatch3DFortran(
  volume: Float32Array,
  volumeDims: readonly number[],
  position: readonly number[],
  patchDims: readonly number[],
): Float32Array;
export function flipPatch3D(data: ArrayLike<number>, dims: readonly number[], axes: readonly number[]): Float32Array;
export function flipChannelMajorPatch3D(
  data: Float32Array,
  dims: readonly number[],
  channelCount: number,
  axes: readonly number[],
): Float32Array;
export function accumulatePatch3D(
  probAccum: Float32Array,
  weightAccum: Float32Array,
  volumeDims: readonly number[],
  position: readonly number[],
  output: ArrayLike<number>,
  weights: ArrayLike<number>,
  patchDims: readonly number[],
  updateWeights?: boolean,
): void;
export function accumulatePatch3DFortran(
  accum: Float32Array,
  weightsAccum: Float32Array,
  volumeDims: readonly number[],
  position: readonly number[],
  output: ArrayLike<number>,
  weights: ArrayLike<number>,
  patchDims: readonly number[],
): void;
export function accumulateChannelMajorPatch3D(
  channelAccums: Float32Array[],
  weightAccum: Float32Array,
  volumeDims: readonly number[],
  position: readonly number[],
  probabilities: Float32Array,
  weights: ArrayLike<number>,
  patchDims: readonly number[],
): void;
export function summarizeChannelMajorPatch(
  logits: ArrayLike<number>,
  probabilities: ArrayLike<number>,
  patch: ArrayLike<number>,
  patchVoxels: number,
  channelCount: number,
  threshold: number,
  pos: readonly number[],
): {
  pos: readonly number[];
  inMin: number;
  inMax: number;
  inMean: number;
  channels: Array<{
    channel: number;
    oMin: number;
    oMax: number;
    pMin: number;
    pMax: number;
    pMean: number;
    pAbove: number;
  }>;
};

export function runInferencePipeline(
  input: { data: Float32Array; dims: readonly number[]; patchSize: readonly number[] },
  runPatch: (patch: Float32Array, patchDims: number[]) => Promise<Float32Array> | Float32Array,
  options?: Record<string, unknown>,
): Promise<{
  labels: Uint8Array;
  preCleanupLabels: Uint8Array;
  dims: [number, number, number];
  probStats: { min: number; max: number; mean: number; voxelsAboveThreshold: number };
}>;

export function runRegionInferencePipeline(
  input: { data: Float32Array; dims: readonly number[]; patchSize: readonly number[] },
  runPatch: (patch: Float32Array, patchDims: number[]) => Promise<Float32Array> | Float32Array,
  options?: Record<string, unknown>,
): Promise<{
  regions: Array<Record<string, unknown>>;
  dims: [number, number, number];
  probStats: Array<Record<string, unknown>>;
}>;

export function runMulticlassInferencePipeline(
  input: { data: Float32Array; dims: readonly number[]; patchSize: readonly number[] },
  runPatch: (patch: Float32Array, patchDims: number[]) => Promise<Float32Array> | Float32Array,
  options?: Record<string, unknown>,
): Promise<{
  labels: Uint8Array;
  dims: [number, number, number];
  probStats: Array<Record<string, unknown>>;
}>;

export function runSigmoidLabelInferencePipeline(
  input: { data: Float32Array; dims: readonly number[]; patchSize: readonly number[] },
  runPatch: (patch: Float32Array, patchDims: number[]) => Promise<Float32Array> | Float32Array,
  options?: Record<string, unknown>,
): Promise<{
  labels: Uint8Array;
  dims: [number, number, number];
  probStats: Array<Record<string, unknown>>;
}>;

export function windowStarts(
  size: number,
  patch: number,
  step?: number,
  options?: { round?: (value: number) => number },
): number[];
export function windows(
  shape: readonly number[],
  patch: readonly number[],
  step?: number,
  options?: { round?: (value: number) => number },
): [number, number, number][];
export function gaussianWeights(
  patch: readonly number[],
  options?: { f16Scale?: number; scale?: number; sigmaScale?: number },
): Float32Array;
export function mirrorCombinations(axes: readonly number[]): number[][];
export function flipChannelTile3D(
  tile: Float32Array,
  channels: number,
  patch: readonly number[],
  axes: readonly number[],
): Float32Array;
export function nonzeroMask(channels: readonly ArrayLike<number>[], shape: readonly number[]): Uint8Array;
export function padCenteredChannels(
  image: Float32Array,
  channels: number,
  shape: readonly number[],
  minimum: readonly number[],
): { image: Float32Array; shape: number[]; before: number[] };

export {
  zScoreNormalize,
} from './normalize.js';
export {
  sigmoid,
  sigmoidChannels,
  softmaxChannels,
  argmaxLabelsFromChannels,
  splitLabelsByClassMap,
} from './activations.js';
export {
  connectedComponents3D,
  removeSmallComponents,
  keepLargestComponent,
} from '@neurodesk/image-ops/connected-components';
