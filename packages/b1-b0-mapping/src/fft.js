// Pure-JS Float64 1D and 3D FFT/IFFT backed by @neurodesk/math-fit/fft.
import { fft as fftScaled, fftn } from '@neurodesk/math-fit/fft';

export function fft1d(re, im, inverse = false) {
  fftScaled(re, im, inverse);
}

/**
 * In-place 3D FFT/IFFT over an array stored in x-fastest order: idx = x + nx * (y + ny * z).
 * Inverse is normalized by 1 / (nx * ny * nz).
 */
export function fft3d(re, im, nx, ny, nz, inverse = false) {
  fftn(re, im, [nx, ny, nz], inverse);
  if (inverse) {
    const inv = 1 / (nx * ny * nz);
    for (let i = 0; i < re.length; i += 1) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}
