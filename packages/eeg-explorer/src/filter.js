// Zero-phase Butterworth IIR + notch filtering backed by @neurodesk/math-fit/filter.
import {
  designButterworthSos,
  designNotchSection,
  computeSosFiltZi,
  defaultSosPadlen,
  sosFilt,
  sosFiltFilt,
} from '@neurodesk/math-fit/filter';

export {
  designButterworthSos,
  designNotchSection,
  computeSosFiltZi,
  defaultSosPadlen,
  sosFilt,
  sosFiltFilt,
};

/**
 * Design combined Butterworth + optional notch (fundamental + harmonics below min(0.475*fs, lp*1.25))
 * into one unified SOS cascade for a single zero-phase sosfiltfilt pass.
 */
export function designEegFilterCascade({
  order = 4,
  highpassHz = 0.5,
  lowpassHz = 70,
  notchHz = 0,
  notchQ = 30,
  notchHarmonics = true,
  fs,
}) {
  const sos = designButterworthSos({ order, highpassHz, lowpassHz, fs });
  const appliedNotchFreqs = [];
  const warnings = [];

  if (Number.isFinite(notchHz) && notchHz > 0) {
    const nyq = 0.5 * fs;
    const nyqLimit = 0.95 * nyq;
    const maxFreq = lowpassHz > 0 ? Math.min(nyqLimit, lowpassHz * 1.25) : nyqLimit;
    if (notchHz >= nyqLimit) {
      warnings.push(
        `Skipped ${notchHz} Hz notch filter because it is too close to or above Nyquist (${nyq.toFixed(1)} Hz).`,
      );
    } else if (notchHz >= maxFreq) {
      warnings.push(
        `Skipped ${notchHz} Hz notch filter because it lies above the active ${lowpassHz.toFixed(1)} Hz low-pass passband.`,
      );
    } else {
      for (let h = 1; h <= 5; h += 1) {
        const f = notchHz * h;
        if (f >= maxFreq) break;
        sos.push(designNotchSection(f, notchQ, fs));
        appliedNotchFreqs.push(f);
        if (!notchHarmonics) break;
      }
    }
  }

  return { sos, appliedNotchFreqs, warnings };
}
