const QUANT_MAP_PATTERN = /(?:^|[^a-z0-9])(t1[_-]?map|t2[_-]?map|r1[_-]?map|r2[_-]?map)(?:[^a-z0-9]|$)/i;
const IR_PATTERN = /(?:^|[^a-z0-9])(se[_-]?ir|ir[_-]?\d+|ti[_-]?\d+)(?:[^a-z0-9]|$)/i;
const TE_PATTERN = /(?:^|[^a-z0-9])(t2[_-]?se|mese|te[_-]?\d+)(?:[^a-z0-9]|$)/i;
const ADC_PATTERN = /(?:^|[^a-z0-9])(adc|md|tracew|apparent[_-]?diffusion)(?:[^a-z0-9]|$)/i;
const PET_PATTERN = /(?:^|[^a-z0-9])(pet|nema|suv|fdg)(?:[^a-z0-9]|$)/i;
const T1_REF_PATTERN = /(?:^|[^a-z0-9])(mprage|t1w?|t1[_-]?3d|imagetemplate)(?:[^a-z0-9]|$)/i;
const DWI_PATTERN = /(?:^|[^a-z0-9])(dwi|diff|dti)(?:[^a-z0-9]|$)/i;

export const SERIES_ROLES = ['reference', 'ir', 'te', 'adc', 'pet', 'contrast'];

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
export function classifySeries(name, sidecar = null, phantomId = '120E') {
  const stem = stripNiftiExtension(name);
  const fullLabel = sidecar?.SeriesDescription ? `${stem} ${sidecar.SeriesDescription}` : stem;

  if (String(phantomId).toUpperCase() === 'PET' || PET_PATTERN.test(fullLabel) || sidecar?.Modality === 'PT') {
    return {
      role: 'pet',
      paramMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (ADC_PATTERN.test(fullLabel)) {
    return {
      role: 'adc',
      paramMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  // Quantitative parametric T1/T2 maps are not raw multi-TI/TE acquisitions.
  if (QUANT_MAP_PATTERN.test(fullLabel)) {
    return {
      role: 'contrast',
      paramMs: null,
      paramSource: 'none',
      ambiguous: false,
    };
  }

  if (IR_PATTERN.test(fullLabel) || (sidecar && sidecar.InversionTime != null && !T1_REF_PATTERN.test(stem))) {
    const param = extractNumericParam(fullLabel, 'ir', sidecar);
    return {
      role: 'ir',
      paramMs: param.value,
      paramSource: param.source,
      ambiguous: param.ambiguous,
    };
  }

  if (TE_PATTERN.test(fullLabel)) {
    const param = extractNumericParam(fullLabel, 'te', sidecar);
    return {
      role: 'te',
      paramMs: param.value,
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
          paramSource: entry.paramSource ?? 'manual',
          ambiguous: Boolean(entry.ambiguous),
        }
      : classifySeries(entry.relativePath || entry.name, entry.sidecar || null, phantomId);
    return {
      id: entry.id ?? `series-${index}`,
      name: entry.name,
      relativePath: entry.relativePath || entry.name,
      sidecar: entry.sidecar || null,
      dims: entry.dims || null,
      pixdim: entry.pixdim || null,
      role: classified.role,
      paramMs: classified.paramMs,
      paramSource: classified.paramSource,
      ambiguous: classified.ambiguous,
      isReference: false,
    };
  });

  // Select the registration reference without mutating an IR/TE series's contrast role.
  const reference =
    items.find((item) => item.role === (isPet ? 'pet' : 'reference')) ||
    items.find((item) => item.role === 'contrast') ||
    items.find((item) => item.role === 'te') ||
    items.find((item) => item.role === 'ir') ||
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
  const warnings = [];

  for (const s of [...irSeries, ...teSeries]) {
    if (s.dims && s.dims[3] > 1) {
      warnings.push(`${s.name}: 4D volume (${s.dims[3]} frames) has a single ${s.role === 'ir' ? 'TI' : 'TE'}; per-frame ROI stats will be exported, but 4D relaxometry fitting is skipped until per-frame times are provided.`);
    }
    if (s.paramMs == null || !Number.isFinite(s.paramMs)) {
      warnings.push(`${s.name}: missing ${s.role === 'ir' ? 'TI' : 'TE'} (ms); set it in the series table before fitting.`);
    } else if (s.ambiguous) {
      warnings.push(`${s.name}: inferred ${s.role === 'ir' ? 'TI' : 'TE'} = ${s.paramMs} ms from trailing digits; confirm in Series roles to include in fitting.`);
    }
  }
  if (adcSeries.length > 1) {
    warnings.push(`Multiple ADC series loaded (${adcSeries.length}); temperature calibration uses the first ADC series (${adcSeries[0].name}).`);
  }

  return {
    phantom: String(phantomId).toUpperCase(),
    items,
    reference,
    referenceId: reference?.id ?? null,
    irSeries,
    teSeries,
    adcSeries,
    warnings,
  };
}
