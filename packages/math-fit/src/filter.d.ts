export type SosSection = [number, number, number, number, number, number];

export function designButterworthSos(options: {
  order?: number;
  highpassHz?: number;
  lowpassHz?: number;
  fs: number;
}): SosSection[];

export function designButterworthLowpass(order: number, cutHz: number, fs: number): SosSection[];
export function designButterworthBandpass(order: number, lowHz: number, highHz: number, fs: number): SosSection[];

export function designNotchSection(f0Hz: number, qFactor: number, fs: number): SosSection;
export function designIirNotch(f0: number, Q: number, fs: number): { b: [number, number, number]; a: [number, number, number] };

export function biquadZi(b: readonly number[], a: readonly number[]): [number, number];
export function computeSosFiltZi(sos: readonly SosSection[]): [number, number][];
export function sosfiltZi(sos: readonly SosSection[]): [number, number][];
export function defaultSosPadlen(sos: readonly SosSection[]): number;

export function sosFilt(
  sos: readonly SosSection[],
  x: ArrayLike<number>,
  ziScaled?: readonly [number, number][] | null,
): Float64Array;

export function sosfilt(
  sos: readonly SosSection[],
  x: ArrayLike<number>,
  ziScaled?: readonly [number, number][] | null,
): Float64Array;

export function sosFiltFilt(
  sos: readonly SosSection[],
  x: ArrayLike<number>,
  opts?: { padlen?: number | null },
): Float64Array;

export function sosfiltfilt(
  sos: readonly SosSection[],
  x: ArrayLike<number>,
  padlen?: number | null,
): Float64Array;

export function biquadFiltfilt(b: readonly number[], a: readonly number[], x: ArrayLike<number>): Float64Array;
