export function connectedComponents3D(
  binaryMask: ArrayLike<number>,
  dims: readonly number[],
): { labels: Int32Array; numComponents: number };
export function keepLargestComponent6(
  mask: ArrayLike<number>,
  shape: readonly number[],
  targetValue?: number,
): Uint8Array;
export function keepLargestComponent<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  binaryMask: ArrayLike<number>,
  dims: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;
export function removeSmallComponents<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  binaryMask: ArrayLike<number>,
  dims: readonly number[],
  minSize: number,
  OutputCtor?: new (length: number) => T,
): T;
export function keepLargestComponentAndFill<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  binaryMask: ArrayLike<number>,
  dims: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;
export function perLabelLargestComponent<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  labelVolume: ArrayLike<number>,
  dims: readonly number[],
  maxLabel: number,
  OutputCtor?: new (length: number) => T,
): T;
export function countLabels(labelVolume: ArrayLike<number>, maxLabel: number): Int32Array;
export function getDetectedLabels(counts: ArrayLike<number>): number[];
