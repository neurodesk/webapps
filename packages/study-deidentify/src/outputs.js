import { decodeNiftiBuffer, parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { compressNiftiGzip, sanitizeGradients, scrubNifti, scrubSidecar } from './scrub.js';
import { ResidualIdentifierError, scanResidual } from './ledger.js';
import { sanitizePath } from './plan.js';
import { parseSidecarJson } from './sidecar-json.js';

export { ResidualIdentifierError };

const encoder = new TextEncoder();
const textFile = (path, text) => ({ path, bytes: encoder.encode(text) });

const ROI_SUFFIX = /_ROI(?:\d+|_\d+)?$/i;
const TILT_SUFFIX = /_Tilt(?:_\d+)?$/i;
const EQ_SUFFIX = /(?:_Tilt)?_Eq(?:_\d+)?$/i;

function hasSidecarValue(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object' && !Array.isArray(value)) return Object.keys(value).length > 0;
  return true;
}

function hasSidecar(volume) {
  return hasSidecarValue(volume?.json) || hasSidecarValue(volume?.sidecar);
}

/**
 * Filter dcm2niix companion outputs after all sidecars have been harvested:
 * - drop `_ROI` overlay masks when main image(s) exist (overlays may carry burned-in text)
 * - refuse `_Eq` and `_Tilt_Eq` interpolated outputs with `UNEQUAL_SLICE_SPACING`
 * - for gantry-tilted CT without `_Eq`, export the tilt-corrected `_Tilt` volume under the clean base name
 */
export function selectExportVolumes(volumes, modality = 'MR') {
  const notes = [];
  const nonRoi = volumes.filter(v => !ROI_SUFFIX.test(v.suffix ?? ''));
  let active = nonRoi.length ? nonRoi : volumes;
  if (nonRoi.length && nonRoi.length < volumes.length) notes.push('dropped-roi-overlay');
  if (active.some(v => EQ_SUFFIX.test(v.suffix ?? ''))) {
    throw Object.assign(new Error('Missing or unequal slices in source series.'), { code: 'UNEQUAL_SLICE_SPACING' });
  }
  if (String(modality ?? '').trim().toUpperCase() === 'CT' && active.some(v => TILT_SUFFIX.test(v.suffix ?? ''))) {
    const tiltByBase = new Map();
    for (const v of active) {
      const suffix = v.suffix ?? '';
      if (!TILT_SUFFIX.test(suffix)) continue;
      const base = suffix.replace(TILT_SUFFIX, '');
      tiltByBase.set(base, (tiltByBase.get(base) ?? 0) + 1);
    }
    const unambiguous = new Set([...tiltByBase].filter(([, count]) => count === 1).map(([base]) => base));
    if (unambiguous.size) {
      const baseBySuffix = new Map();
      for (const v of active) {
        const suffix = v.suffix ?? '';
        if (unambiguous.has(suffix) && hasSidecar(v)) baseBySuffix.set(suffix, v);
      }
      active = active.flatMap(v => {
        const suffix = v.suffix ?? '';
        if (TILT_SUFFIX.test(suffix)) {
          const base = suffix.replace(TILT_SUFFIX, '');
          if (!unambiguous.has(base)) return [v];
          const fallback = !hasSidecar(v) ? baseBySuffix.get(base) : null;
          const next = { ...v, suffix: base };
          if (fallback) {
            if (hasSidecarValue(fallback.json)) next.json = fallback.json;
            if (hasSidecarValue(fallback.sidecar)) next.sidecar = fallback.sidecar;
          }
          return [next];
        }
        if (unambiguous.has(suffix)) return [];
        return [v];
      });
      notes.push('used-tilt-corrected-image');
    }
  }
  return { volumes: active, notes };
}

function outputBase(item, suffix) {
  const match = /^(?:_e([1-9]\d*))?(_ph)?$/.exec(suffix);
  if (!match) throw Object.assign(new Error('Unsupported converter suffix.'), { code: 'UNSUPPORTED_SUFFIX' });
  const entities = [match[1] && 'echo-' + match[1], match[2] && 'part-phase'].filter(Boolean);
  const base = item.basePath ?? (item.outputPath ?? item.path).replace(/\.nii(?:\.gz)?$/, '');
  if (!entities.length) return sanitizePath(base);
  const pos = item.suffix && base.endsWith('_' + item.suffix) ? base.length - item.suffix.length - 1 : base.length;
  return sanitizePath(base.slice(0, pos) + '_' + entities.join('_') + base.slice(pos));
}

// The caller supplies only the final image. A failure in any companion blocks the entire series.
export async function seriesOutputs(item, volume, options = {}) {
  const { policy, ledger, uidMapper, signal } = options;
  signal?.throwIfAborted();
  const base = outputBase(item, volume.suffix ?? '');
  const decoded = await decodeNiftiBuffer(volume.nifti ?? volume.bytes ?? volume.image?.bytes);
  const image = scrubNifti(decoded, policy);
  const compressed = await compressNiftiGzip(image);
  signal?.throwIfAborted();
  const json = volume.json ?? volume.sidecar ?? {};
  let parsedJson = json;
  if (typeof json === 'string') {
    const info = parseSidecarJson(json);
    if (info.hasDuplicates || !info.value || typeof info.value !== 'object' || Array.isArray(info.value)) {
      throw new Error('Invalid sidecar JSON.');
    }
    parsedJson = info.value;
  }
  const scrubbed = scrubSidecar(parsedJson, policy, {
    researchId: item.participant, allowPatientIdAsCode: options.allowPatientIdAsCode, item, dicomDates: item.series?.dicomDates, ledger, uidMapper,
  });
  // A date-only timestamp can duplicate the acquisition date. Keep the date in
  // the approved DA field only, so the scanner never needs a *Time exception.
  if (scrubbed.sidecar.AcquisitionDateTime === scrubbed.sidecar.AcquisitionDate) {
    delete scrubbed.sidecar.AcquisitionDateTime;
  }
  const files = [
    { path: base + '.nii.gz', bytes: compressed },
    textFile(base + '.json', JSON.stringify(scrubbed.sidecar, null, 2) + '\n'),
  ];
  const rawGradientFiles = [];
  if (volume.bval != null || volume.bvec != null) {
    const { dims } = parseNiftiHeader(new DataView(image.buffer, image.byteOffset, image.byteLength));
    const count = dims.slice(4, dims[0] + 1).reduce((a, b) => a * b, 1);
    if (volume.bval != null) rawGradientFiles.push({ path: base + '.bval', text: String(volume.bval) });
    if (volume.bvec != null) rawGradientFiles.push({ path: base + '.bvec', text: String(volume.bvec) });
    const { bval, bvec } = sanitizeGradients(volume.bval, volume.bvec, count);
    files.push(textFile(base + '.bval', bval), textFile(base + '.bvec', bvec));
  }
  const scanDates = scrubbed.sidecar.AcquisitionDateTime
    ? { ...scrubbed.keptDates, AcquisitionDateTime: scrubbed.sidecar.AcquisitionDateTime }
    : scrubbed.keptDates;
  for (const file of [...rawGradientFiles, ...files]) {
    const matches = scanResidual(file, ledger, { policy, keptDates: scanDates, uncompressed: image });
    if (matches.length) throw new ResidualIdentifierError(matches.map(m => m.field));
  }
  return { files, rawGradientFiles, ...scrubbed };
}

export function datasetFiles(items, { layout = 'bids', datasetName, ledger } = {}) {
  if (layout === 'flat') return [];
  const subjects = [...new Set(items.map(item => 'sub-' + item.participant))];
  const description = { Name: datasetName || 'De-identified study', BIDSVersion: '1.10.0', DatasetType: 'raw' };
  const files = [
    textFile('dataset_description.json', JSON.stringify(description, null, 2) + '\n'),
    textFile('participants.tsv', ['participant_id', ...subjects].join('\n') + '\n'),
  ];
  for (const file of files) {
    const matches = scanResidual(file, ledger);
    if (matches.length) throw new ResidualIdentifierError(matches.map(m => m.field));
  }
  return files;
}
