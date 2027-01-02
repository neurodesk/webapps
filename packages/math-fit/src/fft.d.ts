/** In-place 1D complex FFT of `re`/`im` (any length). The inverse is unscaled. */
export function fft1d(re: Float64Array, im: Float64Array, inverse?: boolean): void;

/** The smallest power of two that is at least `n`. */
export function nextPowerOfTwo(n: number): number;

/** The largest power of two that is at most `n`. */
export function floorPowerOfTwo(n: number): number;

export function isPowerOfTwo(n: number): boolean;

/**
 * In-place n-dimensional complex FFT of an array of `shape`, first axis fastest
 * ([width, height] for a row-major image). Any lengths; the inverse is unscaled.
 */
export function fftn(re: Float64Array, im: Float64Array, shape: readonly number[], inverse?: boolean): void;

/** In-place radix-2 Cooley-Tukey FFT; inverse is scaled by 1/N. */
export function fftRadix2(re: Float64Array, im: Float64Array, inverse?: boolean): void;

/** In-place 1D complex FFT (any length); inverse is scaled by 1/N. */
export function fft(re: Float64Array, im: Float64Array, inverse?: boolean): void;

/** Instantaneous amplitude envelope of a real signal via the analytic signal. */
export function computeHilbertEnvelope(x: ArrayLike<number>): Float64Array;
