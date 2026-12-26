// Tagged-union spatial calibration provenance for 2D dental radiographs & photos.
// Every calibrated measurement must carry its source and magnification basis;
// when kind === 'none', millimetres are never synthesized.

export const CALIBRATION_KINDS = [
  'dicom-pixel-spacing',
  'dicom-imager-spacing',
  'ruler',
  'known-object',
  'manual-px-per-mm',
  'none',
];

export function uncalibrated(note = 'Uncalibrated image; measurements are in pixels.', extra = null) {
  return Object.freeze({
    kind: 'none',
    pixelsPerMm: null,
    mmPerPixel: null,
    magnificationFactor: 1,
    plane: null,
    note,
    ...(extra || {}),
  });
}

function makeCalibrated({ kind, pixelsPerMm, magnificationFactor = 1, plane = null, note = '', referencePx = null, referenceMm = null }) {
  if (!CALIBRATION_KINDS.includes(kind) || kind === 'none') {
    throw new RangeError(`Invalid calibrated kind: ${kind}`);
  }
  if (!Number.isFinite(pixelsPerMm) || pixelsPerMm <= 0) {
    throw new RangeError(`pixelsPerMm must be a positive finite number, got ${pixelsPerMm}`);
  }
  if (!Number.isFinite(magnificationFactor) || magnificationFactor <= 0) {
    throw new RangeError(`magnificationFactor must be positive, got ${magnificationFactor}`);
  }
  const effectivePxPerMm = pixelsPerMm * magnificationFactor;
  return Object.freeze({
    kind,
    pixelsPerMm: effectivePxPerMm,
    rawPixelsPerMm: pixelsPerMm,
    mmPerPixel: 1 / effectivePxPerMm,
    magnificationFactor,
    plane,
    referencePx,
    referenceMm,
    note,
  });
}

export function calibrationFromPixelsPerMm(pixelsPerMm, { plane = 'image plane', note = 'Manual spatial scale' } = {}) {
  if (!Number.isFinite(pixelsPerMm) || pixelsPerMm <= 0) {
    return uncalibrated();
  }
  return makeCalibrated({
    kind: 'manual-px-per-mm',
    pixelsPerMm,
    magnificationFactor: 1,
    plane,
    note,
  });
}

export function calibrationFromRuler(p1, p2, knownMm, { kind = 'ruler', plane = 'object plane', label = 'Calibration ruler' } = {}) {
  const dx = Number(p2.x) - Number(p1.x);
  const dy = Number(p2.y) - Number(p1.y);
  const pxLen = Math.hypot(dx, dy);
  if (!Number.isFinite(pxLen) || pxLen <= 1e-6) {
    throw new RangeError('Calibration reference endpoints must be distinct (non-zero pixel length)');
  }
  if (!Number.isFinite(knownMm) || knownMm <= 0) {
    throw new RangeError(`Known reference length must be positive mm, got ${knownMm}`);
  }
  return makeCalibrated({
    kind,
    pixelsPerMm: pxLen / knownMm,
    magnificationFactor: 1,
    plane,
    referencePx: pxLen,
    referenceMm: knownMm,
    note: `${label}: ${knownMm} mm over ${pxLen.toFixed(2)} px`,
  });
}

export function calibrationFromDicomMeta(meta = {}) {
  // Prefer PixelSpacing (0028,0030) when explicitly calibrated or present on object plane.
  const pixelSpacing = Array.isArray(meta.pixelSpacing) ? meta.pixelSpacing : null;
  const imagerSpacing = Array.isArray(meta.imagerPixelSpacing) ? meta.imagerPixelSpacing : null;
  const mag = Number.isFinite(meta.magnificationFactor) && meta.magnificationFactor > 0
    ? meta.magnificationFactor
    : 1;

  if (pixelSpacing && pixelSpacing.length >= 2 && pixelSpacing[0] > 0 && pixelSpacing[1] > 0) {
    const relDiff = Math.abs(pixelSpacing[0] - pixelSpacing[1]) / Math.max(pixelSpacing[0], pixelSpacing[1]);
    if (relDiff > 0.01) {
      return uncalibrated(
        `DICOM PixelSpacing is anisotropic (${pixelSpacing[0].toFixed(4)}×${pixelSpacing[1].toFixed(4)} mm/px); isotropic 2D calibration withheld.`,
        {
          anisotropic: true,
          rowMmPerPx: pixelSpacing[0],
          colMmPerPx: pixelSpacing[1],
          plane: meta.calibrationType ? `DICOM PixelSpacing (${meta.calibrationType})` : 'DICOM PixelSpacing (unverified plane)',
        },
      );
    }
    const meanMmPerPx = 0.5 * (pixelSpacing[0] + pixelSpacing[1]);
    return makeCalibrated({
      kind: 'dicom-pixel-spacing',
      pixelsPerMm: 1 / meanMmPerPx,
      magnificationFactor: 1,
      plane: meta.calibrationType ? `DICOM PixelSpacing (${meta.calibrationType})` : 'DICOM PixelSpacing (unverified plane)',
      note: `DICOM PixelSpacing ${pixelSpacing[0].toFixed(4)}×${pixelSpacing[1].toFixed(4)} mm/px`,
    });
  }

  if (imagerSpacing && imagerSpacing.length >= 2 && imagerSpacing[0] > 0 && imagerSpacing[1] > 0) {
    const relDiff = Math.abs(imagerSpacing[0] - imagerSpacing[1]) / Math.max(imagerSpacing[0], imagerSpacing[1]);
    if (relDiff > 0.01) {
      return uncalibrated(
        `DICOM ImagerPixelSpacing is anisotropic (${imagerSpacing[0].toFixed(4)}×${imagerSpacing[1].toFixed(4)} mm/px); isotropic 2D calibration withheld.`,
        {
          anisotropic: true,
          rowMmPerPx: imagerSpacing[0] / mag,
          colMmPerPx: imagerSpacing[1] / mag,
          magnificationFactor: mag,
          plane: mag !== 1 ? 'object plane (magnification-corrected)' : 'detector plane (uncorrected)',
        },
      );
    }
    const meanMmPerPx = 0.5 * (imagerSpacing[0] + imagerSpacing[1]);
    return makeCalibrated({
      kind: 'dicom-imager-spacing',
      pixelsPerMm: 1 / meanMmPerPx,
      magnificationFactor: mag,
      plane: mag !== 1 ? 'object plane (magnification-corrected)' : 'detector plane (uncorrected)',
      note: `DICOM ImagerPixelSpacing ${imagerSpacing[0].toFixed(4)}×${imagerSpacing[1].toFixed(4)} mm/px (mag ${mag.toFixed(3)})`,
    });
  }

  return uncalibrated('No DICOM pixel spacing tags found; set a ruler or scale to report millimetres.');
}

export function isCalibrated(cal) {
  return Boolean(cal && cal.kind !== 'none' && Number.isFinite(cal.pixelsPerMm) && cal.pixelsPerMm > 0);
}

export function isAnisotropicCalibration(cal) {
  return Boolean(
    cal?.anisotropic
      && Number.isFinite(cal.rowMmPerPx) && cal.rowMmPerPx > 0
      && Number.isFinite(cal.colMmPerPx) && cal.colMmPerPx > 0,
  );
}

export function calibrationWithAnisotropicRatio({
  calibration,
  dicomCalibration = null,
  rulerP1 = null,
  rulerP2 = null,
  knownMm = null,
} = {}) {
  if (!isAnisotropicCalibration(dicomCalibration)) return calibration;
  const aspect = dicomCalibration.rowMmPerPx / dicomCalibration.colMmPerPx;
  if (rulerP1 && rulerP2 && Number.isFinite(knownMm) && knownMm > 0) {
    const dx = Number(rulerP2.x) - Number(rulerP1.x);
    const dy = Number(rulerP2.y) - Number(rulerP1.y);
    const colEquivLen = Math.hypot(dx, dy * aspect);
    if (!Number.isFinite(colEquivLen) || colEquivLen <= 1e-6) {
      throw new RangeError('Calibration reference endpoints must be distinct (non-zero pixel length)');
    }
    const colMmPerPx = knownMm / colEquivLen;
    const rowMmPerPx = colMmPerPx * aspect;
    return Object.freeze({
      ...calibration,
      pixelsPerMm: 1 / colMmPerPx,
      rawPixelsPerMm: 1 / colMmPerPx,
      mmPerPixel: colMmPerPx,
      anisotropic: true,
      rowMmPerPx,
      colMmPerPx,
      aspectRatio: aspect,
      note: `${calibration.note}; preserving DICOM row/col ratio (${rowMmPerPx.toFixed(4)}×${colMmPerPx.toFixed(4)} mm/px)`,
    });
  }
  if (isCalibrated(calibration)) {
    const colMmPerPx = 1 / calibration.pixelsPerMm;
    const rowMmPerPx = colMmPerPx * aspect;
    return Object.freeze({
      ...calibration,
      anisotropic: true,
      rowMmPerPx,
      colMmPerPx,
      aspectRatio: aspect,
      note: `${calibration.note}; preserving DICOM row/col ratio (${rowMmPerPx.toFixed(4)}×${colMmPerPx.toFixed(4)} mm/px)`,
    });
  }
  return dicomCalibration;
}

export function pxToMm(px, cal) {
  if (!Number.isFinite(px)) return null;
  if (!isCalibrated(cal)) return null;
  return px / cal.pixelsPerMm;
}

export function mmToPx(mm, cal) {
  if (!Number.isFinite(mm)) return null;
  if (!isCalibrated(cal)) return null;
  return mm * cal.pixelsPerMm;
}

export function formatLength(px, cal, decimals = 2) {
  if (!Number.isFinite(px)) return '—';
  if (isCalibrated(cal)) {
    return `${(px / cal.pixelsPerMm).toFixed(decimals)} mm`;
  }
  return `${px.toFixed(1)} px`;
}
