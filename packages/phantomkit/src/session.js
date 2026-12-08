const VENDOR_T1_PATTERN = /(?:^|[^a-z0-9])(t1[_-]?map|vendor[_-]?t1|scanner[_-]?t1)(?:[^a-z0-9]|$)/i;
const VENDOR_T2_PATTERN = /(?:^|[^a-z0-9])(t2[_-]?map|vendor[_-]?t2|scanner[_-]?t2)(?:[^a-z0-9]|$)/i;
const VENDOR_ADC_PATTERN = /(?:^|[^a-z0-9])(vendor[_-]?adc|scanner[_-]?adc)(?:[^a-z0-9]|$)/i;
const DERIVED_DIFF_PATTERN = /(?:^|[^a-z0-9])(tracew|colfa|color[_-]?fa)(?:[^a-z0-9]|$)/i;
const OTHER_QUANT_PATTERN = /(?:^|[^a-z0-9])(r1[_-]?map|r2[_-]?map)(?:[^a-z0-9]|$)/i;
const IR_PATTERN = /(?:^|[^a-z0-9])(se[_-]?ir|ir[_-]?\d+|ti[_-]?\d+)(?:[^a-z0-9]|$)/i;
const TE_PATTERN = /(?:^|[^a-z0-9])(t2[_-]?se|mese|te[_-]?\d+)(?:[^a-z0-9]|$)/i;
const ADC_PATTERN = /(?:^|[^a-z0-9])(adc|md|apparent[_-]?diffusion)(?:[^a-z0-9]|$)/i;
const FA_PATTERN = /(?:^|[^a-z0-9])(fractional[_-]?anisotropy|(?:dti|dwi|tensor)[_-]?fa|fa[_-]?map)(?:[^a-z0-9]|$)|(?:^|[_-])fa$/i;
const FLIP_ANGLE_PATTERN = /(?:^|[^a-z0-9])(vfa|fa[_-]?\d+)(?:[^a-z0-9]|$)/i;
const PET_PATTERN = /(?:^|[^a-z0-9])(pet|nema|suv|fdg)(?:[^a-z0-9]|$)/i;
const T1_REF_PATTERN = /(?:^|[^a-z0-9])(mprage|t1w?|t1[_-]?3d|imagetemplate)(?:[^a-z0-9]|$)/i;
const DWI_PATTERN = /(?:^|[^a-z0-9])(dwi|diff|dti)(?:[^a-z0-9]|$)/i;

function isDerivedSidecar(sidecar) {
  const imageType = sidecar?.ImageType;
  if (Array.isArray(imageType)) {
    return imageType.some((token) => String(token).toUpperCase() === 'DERIVED');
  }
  if (typeof imageType === 'string') {
    return /\bDERIVED\b/i.test(imageType);
  }
  return false;
}

export const SERIES_ROLES = [
  'reference',
  'ir',
  'te',
  'adc',
  'fa',
  'dwi',
  'vendor_adc',
  'vendor_t1',
  'vendor_t2',
  'pet',
  'contrast',
  'derived',
];

export function stripNiftiExtension(name) {
  return String(name || '')
    .replace(/\.nii\.gz$/i, '')
    .replace(/\.nii$/i, '');
}

/**
 * Convert a DICOM/BIDS sidecar time value (typically in seconds) to milliseconds.
 * BIDS InversionTime and EchoTime are stored in seconds (e.g. 0.5 -> 500 ms, 0.08 -> 80 ms).
 * Values > 10 are treated as already in milliseconds.
 */
export function normalizeTimeToMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return num <= 10 ? Math.round(num * 1000 * 1000) / 1000 : num;
}

/**
 * Parse a comma/whitespace-separated string or numeric array of per-frame TI/TE values (ms).
 * When fromSidecar is true, applies one consistent unit rule to the entire array (BIDS stores
 * seconds; if max <= 20 the whole array is converted s -> ms, otherwise kept in ms) so mixed
 * arrays like [0.5, 11] s never split units. Manual user entry is always in milliseconds.
 */
export function parsePerFrameTimesMs(input, { fromSidecar = false } = {}) {
  if (input == null) {
    return null;
  }
  const rawList = Array.isArray(input)
    ? input
    : String(input)
        .trim()
        .split(/[\s,;]+/)
        .filter(Boolean);
  if (rawList.length < 2) {
    return null;
  }
  const nums = rawList.map((token) => Number(token));
  if (nums.some((v) => !Number.isFinite(v) || v <= 0)) {
    return null;
  }
  if (fromSidecar) {
    const isSeconds = Math.max(...nums) <= 20;
    return isSeconds ? nums.map((v) => Math.round(v * 1000 * 1000) / 1000) : nums;
  }
  return nums;
}

export function extractPerFrameTimesMs(sidecar, kind) {
  if (!sidecar || typeof sidecar !== 'object') {
    return null;
  }
  const candidates =
    kind === 'ir'
      ? [sidecar.InversionTimes, sidecar.InversionTime]
      : kind === 'te'
        ? [sidecar.EchoTimes, sidecar.EchoTime]
        : [];
  for (const val of candidates) {
    if (Array.isArray(val) && val.length >= 2) {
      const parsed = parsePerFrameTimesMs(val, { fromSidecar: true });
      if (parsed) {
        return parsed;
      }
    }
  }
  return null;
}

export function extractScanDate(sidecar = null) {
  if (!sidecar || typeof sidecar !== 'object') {
    return null;
  }
  const raw = sidecar.AcquisitionDate || sidecar.StudyDate || sidecar.SeriesDate || sidecar.AcquisitionDateTime;
  if (!raw) {
    return null;
  }
  const str = String(raw).trim();
  const compact = str.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) {
    return `${compact[1]}-${compact[2]}-${compact[3]}`;
  }
  const iso = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : null;
}

/**
 * Extract inversion time (TI, ms) or echo time (TE, ms) from sidecar JSON or combined filename + description.
 * Prefers dcm2niix/BIDS sidecars when present, falling back to upstream PhantomKit token regexes.
 */
export function extractNumericParam(label, kind, sidecar = null) {
  if (kind === 'ir') {
    if (sidecar && sidecar.InversionTime != null) {
      const ms = normalizeTimeToMs(sidecar.InversionTime);
      if (ms !== null) {
        return { value: ms, source: 'sidecar', ambiguous: false };
      }
    }
    const tokenMatch = String(label).match(/(?:TI|IR)[_-]?(\d+(?:\.\d+)?)/i);
    if (tokenMatch) {
      return { value: Number(tokenMatch[1]), source: 'filename', ambiguous: false };
    }
    const numbers = String(label).match(/\d+/g);
    if (numbers && numbers.length) {
      return { value: Number(numbers[numbers.length - 1]), source: 'filename-fallback', ambiguous: true };
    }
    return { value: null, source: 'missing', ambiguous: true };
  }

  if (kind === 'te') {
    if (sidecar && sidecar.EchoTime != null) {
      const ms = normalizeTimeToMs(sidecar.EchoTime);
      if (ms !== null) {
        return { value: ms, source: 'sidecar', ambiguous: false };
      }
    }
    const tokenMatch = String(label).match(/TE[_-]?(\d+(?:\.\d+)?)/i);
    if (tokenMatch) {
      return { value: Number(tokenMatch[1]), source: 'filename', ambiguous: false };
    }
    const numbers = String(label).match(/\d+/g);
    if (numbers && numbers.length) {
      return { value: Number(numbers[numbers.length - 1]), source: 'filename-fallback', ambiguous: true };
    }
    return { value: null, source: 'missing', ambiguous: true };
  }

  return { value: null, source: 'none', ambiguous: false };
}

/**
 * Classify a single series into a PhantomKit workflow role.
 */
export function classifySeries(name, sidecar = null, phantomId = '120E', options = {}) {
  const stem = stripNiftiExtension(name);
  const fullLabel = sidecar?.SeriesDescription ? `${stem} ${sidecar.SeriesDescription}` : stem;
  const bvals = options?.bvals || null;
  const dims = options?.dims || null;
  const nFrames = Array.isArray(dims) ? Math.max(1, dims[3] || 1) : null;
  const is4d = nFrames === null ? true : nFrames > 1;
  const derivedSidecar = isDerivedSidecar(sidecar);

  if (String(phantomId).toUpperCase() === 'PET' || PET_PATTERN.test(fullLabel) || sidecar?.Modality === 'PT') {
    return {
      role: 'pet',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  // Explicit vendor / parametric maps take priority over raw DWI bval detection.
  if (VENDOR_ADC_PATTERN.test(fullLabel)) {
    return {
      role: 'vendor_adc',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (VENDOR_T1_PATTERN.test(fullLabel)) {
    return {
      role: 'vendor_t1',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (VENDOR_T2_PATTERN.test(fullLabel)) {
    return {
      role: 'vendor_t2',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (DERIVED_DIFF_PATTERN.test(fullLabel)) {
    return {
      role: 'derived',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (ADC_PATTERN.test(fullLabel)) {
    return {
      role: 'adc',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (FA_PATTERN.test(fullLabel) && !FLIP_ANGLE_PATTERN.test(fullLabel)) {
    return {
      role: 'fa',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (OTHER_QUANT_PATTERN.test(fullLabel)) {
    return {
      role: 'derived',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  // Raw 4D DWI with non-zero (b > 10) and b0 (b <= 10) bvals, excluding DERIVED scanner outputs.
  if (
    Array.isArray(bvals) &&
    bvals.length >= 2 &&
    bvals.some((b) => b > 10) &&
    bvals.some((b) => b <= 10) &&
    !derivedSidecar
  ) {
    return {
      role: 'dwi',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'bval',
      ambiguous: false,
    };
  }

  if (derivedSidecar) {
    return {
      role: 'derived',
      paramMs: null,
      paramTimesMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  const irPerFrameRaw = is4d ? extractPerFrameTimesMs(sidecar, 'ir') : null;
  const irPerFrame = irPerFrameRaw && (nFrames === null || irPerFrameRaw.length === nFrames) ? irPerFrameRaw : null;
  if (IR_PATTERN.test(fullLabel) || irPerFrame || (sidecar && sidecar.InversionTime != null && !Array.isArray(sidecar.InversionTime) && !T1_REF_PATTERN.test(stem))) {
    const param = irPerFrame
      ? { value: irPerFrame[0], source: 'sidecar-array', ambiguous: false }
      : extractNumericParam(fullLabel, 'ir', sidecar);
    return {
      role: 'ir',
      paramMs: param.value,
      paramTimesMs: irPerFrame,
      paramSource: param.source,
      ambiguous: param.ambiguous,
    };
  }

  const tePerFrameRaw = is4d ? extractPerFrameTimesMs(sidecar, 'te') : null;
  const tePerFrame = tePerFrameRaw && (nFrames === null || tePerFrameRaw.length === nFrames) ? tePerFrameRaw : null;
  if (TE_PATTERN.test(fullLabel) || tePerFrame) {
    const param = tePerFrame
      ? { value: tePerFrame[0], source: 'sidecar-array', ambiguous: false }
      : extractNumericParam(fullLabel, 'te', sidecar);
    return {
      role: 'te',
      paramMs: param.value,
      paramTimesMs: tePerFrame,
      paramSource: param.source,
      ambiguous: param.ambiguous,
    };
  }

  if (T1_REF_PATTERN.test(fullLabel)) {
    return {
      role: 'reference',
      paramMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (DWI_PATTERN.test(fullLabel)) {
    return {
      role: 'contrast',
      paramMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  return {
    role: 'contrast',
    paramMs: null,
    paramSource: 'none',
    ambiguous: false,
  };
}

/**
 * Build a complete session plan from an array of loaded series descriptors.
 * Keeps registration reference selection (plan.reference) distinct from contrast role
 * so sessions containing only IR or TE series never lose a fitting point.
 */
export function buildSessionPlan(seriesList, phantomId = '120E') {
  const isPet = String(phantomId).toUpperCase() === 'PET';
  const items = seriesList.map((entry, index) => {
    const classified = entry.role
      ? {
          role: entry.role,
          paramMs: entry.paramMs ?? null,
          paramTimesMs: Array.isArray(entry.paramTimesMs) ? entry.paramTimesMs : null,
          paramSource: entry.paramSource ?? 'manual',
          ambiguous: Boolean(entry.ambiguous),
        }
      : classifySeries(entry.relativePath || entry.name, entry.sidecar || null, phantomId, {
          bvals: entry.bvals || null,
          dims: entry.dims || null,
        });
    return {
      id: entry.id ?? `series-${index}`,
      name: entry.name,
      relativePath: entry.relativePath || entry.name,
      sidecar: entry.sidecar || null,
      bvals: entry.bvals || null,
      bvecs: entry.bvecs || null,
      dims: entry.dims || null,
      pixdim: entry.pixdim || null,
      role: classified.role,
      paramMs: classified.paramMs,
      paramTimesMs: classified.paramTimesMs ?? null,
      paramSource: classified.paramSource,
      ambiguous: classified.ambiguous,
      isReference: false,
    };
  });

  // Select the registration reference without mutating an IR/TE series's contrast role
  // and without picking scanner-DERIVED / TRACEW / ColFA maps over real acquisitions.
  const reference =
    items.find((item) => item.role === (isPet ? 'pet' : 'reference')) ||
    items.find((item) => item.role === 'contrast') ||
    items.find((item) => item.role === 'te') ||
    items.find((item) => item.role === 'ir') ||
    items.find((item) => item.role === 'dwi') ||
    items.find((item) => item.role === 'adc') ||
    items.find((item) => item.role !== 'derived') ||
    items[0] ||
    null;
  if (reference) {
    reference.isReference = true;
  }

  const irSeries = items
    .filter((item) => item.role === 'ir')
    .sort((a, b) => (a.paramMs ?? Infinity) - (b.paramMs ?? Infinity));
  const teSeries = items
    .filter((item) => item.role === 'te')
    .sort((a, b) => (a.paramMs ?? Infinity) - (b.paramMs ?? Infinity));
  const adcSeries = items.filter((item) => item.role === 'adc');
  const faSeries = items.filter((item) => item.role === 'fa');
  const dwiSeries = items.filter((item) => item.role === 'dwi');
  const vendorSeries = items.filter((item) => item.role === 'vendor_adc' || item.role === 'vendor_t1' || item.role === 'vendor_t2');
  const scanDate = items.map((item) => extractScanDate(item.sidecar)).find(Boolean) || null;
  const warnings = [];

  for (const s of [...irSeries, ...teSeries]) {
    const nFrames = s.dims?.[3] || 1;
    if (nFrames > 1) {
      const hasValidPerFrame = Array.isArray(s.paramTimesMs) && s.paramTimesMs.length === nFrames && s.paramTimesMs.every((v) => Number.isFinite(v) && v > 0);
      if (!hasValidPerFrame) {
        warnings.push(
          `${s.name}: 4D volume (${nFrames} frames) needs ${nFrames} comma-separated ${s.role === 'ir' ? 'TI' : 'TE'} values (ms) in Series roles to run relaxometry fitting; per-frame ROI stats will still be exported.`,
        );
      }
      continue;
    }
    if (s.paramMs == null || !Number.isFinite(s.paramMs)) {
      warnings.push(`${s.name}: missing ${s.role === 'ir' ? 'TI' : 'TE'} (ms); set it in the series table before fitting.`);
    } else if (s.ambiguous) {
      warnings.push(
        `${s.name}: inferred ${s.role === 'ir' ? 'TI' : 'TE'} = ${s.paramMs} ms from trailing digits; confirm in Series roles to include in fitting.`,
      );
    }
  }
  for (const s of dwiSeries) {
    if (!Array.isArray(s.bvals) || s.bvals.length < 2) {
      warnings.push(`${s.name}: marked as raw DWI without a matching .bval sidecar; pair a .bval file to compute ADC/FA.`);
    }
  }
  if (adcSeries.length > 1) {
    warnings.push(
      `Multiple ADC series loaded (${adcSeries.length}); temperature calibration uses the first ADC series (${adcSeries[0].name}).`,
    );
  }

  return {
    phantom: String(phantomId).toUpperCase(),
    items,
    reference,
    referenceId: reference?.id ?? null,
    irSeries,
    teSeries,
    adcSeries,
    faSeries,
    dwiSeries,
    vendorSeries,
    scanDate,
    warnings,
  };
}
