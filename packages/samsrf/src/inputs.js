/** FreeSurfer and BIDS hemisphere tokens in a file's base name. */
export function hemisphereOf(path) {
  const name = path.split(/[\\/]/).pop();
  const bids = /(?:^|_)hemi-([LR])(?:_|\.)/i.exec(name);
  if (bids) return bids[1].toLowerCase() === 'r' ? 'rh' : 'lh';
  return /(?:^|[._-])(lh|rh|bi)(?=[._-]|$)/i.exec(name)?.[1].toLowerCase() ?? 'srf';
}

/** Refuse mixed hemispheres before any files are averaged or template coordinates flipped. */
export function resolveHemisphere(names, { hemisphere, required = false } = {}) {
  if (hemisphere !== undefined && !['lh', 'rh', 'bi', 'srf', 'vol'].includes(hemisphere)) {
    throw new Error('Hemisphere must be lh, rh, bi, srf or vol.');
  }
  if (hemisphere === 'vol') {
    if (required) {
      throw new Error('Connective fields need a cortical surface hemisphere (lh or rh), not volumetric data.');
    }
    return 'vol';
  }
  const sides = new Set(names.filter(Boolean).map(hemisphereOf).filter(side => side !== 'srf'));
  if (hemisphere && hemisphere !== 'srf') sides.add(hemisphere);
  if (sides.size > 1) throw new Error('Inputs name different hemispheres. Load runs, labels, template and surfaces from one hemisphere.');
  const side = hemisphere ?? sides.values().next().value ?? 'srf';
  if (required && side !== 'lh' && side !== 'rh') {
    throw new Error('Connective fields need a known hemisphere: use lh/rh or hemi-L/hemi-R file names, or --hemisphere lh/rh.');
  }
  return side;
}

/** Whether a file name or path is a NIfTI image (.nii or .nii.gz). */
export function isNiftiFile(path) {
  return /\.nii(\.gz)?$/i.test(String(path ?? '').split(/[\\/]/).pop());
}

/** MATLAB dir order, independent of browser locale. Explicit CLI run order is preserved. */
export function compareRunNames(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Whether a model's Hrf requests concurrent 5-parameter HRF fitting ("Inf", "Infinity", any case, or Infinity). */
export function isFitHrf(hrf) {
  if (hrf === Infinity) return true;
  if (typeof hrf !== 'string') return false;
  return /^inf(?:inity)?$/i.test(hrf.trim());
}

/**
 * SamSrf reads an Hrf that starts with hrf_ (any case, as the engine's model parser does) as the name
 * of a subject's old-school HRF fit, hrf_*.mat holding fP; any other non-empty string (except Inf/Infinity)
 * is a vertex-wise HRF map.
 */
export function isSubjectHrf(hrf) {
  return typeof hrf === 'string' && /^hrf_/i.test(hrf);
}

/** Whether a model's Hrf field names a vertex-wise HRF fit map (non-empty string, neither hrf_* nor Inf/Infinity). */
export function isVertexHrf(hrf) {
  return typeof hrf === 'string' && hrf.trim() !== '' && !isFitHrf(hrf) && !isSubjectHrf(hrf);
}

/** Whether a file name (or path) is a subject HRF fit: hrf_*.mat. */
export function isSubjectHrfFile(path) {
  const name = path.split(/[\\/]/).pop();
  return /\.mat$/i.test(name) && isSubjectHrf(name);
}

/** The Hrf a model gives to name a subject HRF fit file: its base name without .mat. */
export function subjectHrfName(path) {
  return path.split(/[\\/]/).pop().replace(/\.mat$/i, '');
}

/** Whether a SamSrf map row name refers to raw R^2 (`R^2`, `R2`, `R²`). */
export function isRawR2Name(name) {
  return /^(r\^?2|r²)$/i.test(String(name ?? '').trim());
}

/** Whether a SamSrf map row name refers to normalized nR^2 (`nR^2`, `nR2`, `nR²`). */
export function isNormalizedR2Name(name) {
  return /^(nr\^?2|nr²)$/i.test(String(name ?? '').trim());
}

/** Resolves the canonical raw R^2 row name from a list/iterable (preferring exact `'R^2'`). */
export function findRawR2Name(names) {
  const list = [...(names ?? [])];
  if (list.includes('R^2')) return 'R^2';
  return list.find((name) => isRawR2Name(name)) ?? null;
}

/** Resolves the canonical normalized nR^2 row name from a list/iterable (preferring exact `'nR^2'`). */
export function findNormalizedR2Name(names) {
  const list = [...(names ?? [])];
  if (list.includes('nR^2')) return 'nR^2';
  return list.find((name) => isNormalizedR2Name(name)) ?? null;
}

/**
 * Resolves the quality row used for MATLAB-matching display/inspector/seed thresholding:
 * normalized `nR^2` when present, else raw `R^2`, else `null`. Independent of insertion order.
 */
export function findThresholdR2Name(names) {
  const list = [...(names ?? [])];
  return findNormalizedR2Name(list) ?? findRawR2Name(list);
}

/** Display label (`"nR²"` or `"R²"`) for a resolved threshold row name, or `null` when absent. */
export function thresholdR2Label(name) {
  if (!name) return null;
  if (isNormalizedR2Name(name)) return 'nR²';
  if (isRawR2Name(name)) return 'R²';
  return String(name);
}
