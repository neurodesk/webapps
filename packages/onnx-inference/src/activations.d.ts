export function sigmoid(logits: ArrayLike<number>): Float32Array;
export function sigmoidChannels(logits: ArrayLike<number>, channelCount: number): Float32Array;
export function softmaxChannels(logits: ArrayLike<number>, channelCount: number): Float32Array;
export function softmaxClass(
  logits: ArrayLike<number>,
  channelCount: number,
  voxelCount: number,
  cls: number,
): Float32Array;
export function argmaxLabelsFromChannels(
  probabilities: ArrayLike<number>,
  channelCount: number,
  labels?: readonly number[],
): Uint8Array;
export function splitLabelsByClassMap(
  labels: ArrayLike<number>,
  classMap?: readonly { stage?: string; name?: string; labels?: readonly number[]; sourceLabels?: readonly number[] }[],
): Record<string, Uint8Array>;
export function checkLogits(logits: ArrayLike<number>): void;
